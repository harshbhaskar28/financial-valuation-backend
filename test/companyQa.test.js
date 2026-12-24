const test = require('node:test');
const assert = require('node:assert/strict');

delete process.env.CACHE_DIR;
const app = require('../server');
const { answerCompanyQuestion } = require('../src/companyQa');
const { setFetch } = require('../src/http');
const { cache } = require('../src/cache');
const { fakeFetch } = require('./fixtures');

const keys = ['ALPHA_VANTAGE_API_KEY', 'ANTHROPIC_API_KEY', 'GROQ_API_KEY', 'GEMINI_API_KEY', 'OPENROUTER_API_KEY', 'AI_PROVIDER'];
const clearKeys = () => keys.forEach(key => delete process.env[key]);
const revenue = 'Revenue increased in fiscal 2025 primarily driven by stronger demand for subscription services from enterprise customers.';
const capex = 'Capital expenditures for property and equipment were primarily related to data center construction during fiscal 2025.';
const tenK = `<html><body>
  <p>Item 7. Management’s Discussion and Analysis of Financial Condition</p>
  <p>Results of Operations</p><p>${revenue}</p>
  ${Array.from({ length: 8 }, (_, i) => `<p>Operating segment ${i} includes the activities described separately in the report, which management regularly reviews for performance.</p>`).join('')}
  <p>Item 8. Financial Statements and Supplementary Data</p>
  <p>Notes to Consolidated Financial Statements</p><p>${capex}</p>
  <p>Item 9. Changes in and Disagreements with Accountants</p>
</body></html>`;
const submissions = { name: 'Test Co', filings: { recent: {
  form: ['10-K'], accessionNumber: ['0000000001-26-000002'], filingDate: ['2026-02-01'],
  reportDate: ['2025-12-31'], primaryDocument: ['annual.htm']
} } };
const context = {
  dcfAssumptions: { wacc: 10, terminalGrowth: 2.5 },
  dcfResults: { npvPerShareExitMultiple: 65, evExitMultiple: 550, equityValueExitMultiple: 500, tvExitMultiple: 700 },
  comps: [{ ticker: 'PEER', evEbitda: 12, pe: 30 }]
};

let server;
let base;
let fetchImpl;
test.before(() => new Promise(resolve => {
  server = app.listen(0, () => {
    base = `http://127.0.0.1:${server.address().port}`;
    resolve();
  });
}));
test.after(() => server.close());
test.beforeEach(() => setup());
test.afterEach(clearKeys);

function setup(...overrides) {
  clearKeys();
  cache.clear();
  fetchImpl = fakeFetch([
    ...overrides,
    [/\/submissions\//, () => ({ body: submissions })],
    [/annual\.htm$/, () => ({ body: tenK })]
  ]);
  setFetch(fetchImpl);
}

async function ask(question, extras = {}) {
  const response = await globalThis.fetch(`${base}/api/ai-analysis`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ task: 'qa', ticker: 'test', question, ...extras })
  });
  assert.equal(response.status, 200);
  return response.json();
}

function freeProvider(makeAnswer) {
  return [/api\.groq\.com/, (_url, options) => {
    const prompt = JSON.parse(options.body).messages.at(-1).content;
    const evidence = JSON.parse(prompt.split('Evidence Catalog: ')[1].split('\nQuestion: ')[0]);
    return { body: { model: 'free-model', choices: [{ message: { content: JSON.stringify(makeAnswer(evidence, prompt)) } }] } };
  }];
}

test('free Q&A cites catalog entries, drops invented IDs and forwards four history turns', async () => {
  setup(freeProvider((evidence, prompt) => {
    const filing = evidence.find(entry => entry.excerpt.includes(revenue));
    const dcf = evidence.find(entry => entry.label === 'DCF assumptions');
    const peer = evidence.find(entry => entry.label === 'Comps analysis: PEER');
    assert.ok(filing && dcf && peer);
    assert.match(prompt, /question four/);
    assert.doesNotMatch(prompt, /old turn/);
    return {
      answer: `Subscription demand drove revenue growth [${filing.id}]. WACC is 10% [${dcf.id}] and PEER trades at 12× EV/EBITDA [${peer.id}] [S999].`,
      citationIds: [filing.id, peer.id, 'S999'], citedMetrics: ['WACC', 'EV/EBITDA'], grounded: true, ungroundedReason: null
    };
  }));
  process.env.GROQ_API_KEY = 'fake';
  const { task, ticker, provider, model, result } = await ask('What drove revenue growth? What are the DCF WACC and PEER comps?', {
    modelContext: context,
    history: ['old turn', 'question one', 'question two', 'question three', 'question four'].map(content => ({ role: 'user', content }))
  });
  assert.deepEqual({ task, ticker, provider, model }, { task: 'qa', ticker: 'TEST', provider: 'groq', model: 'free-model' });
  assert.equal(result.grounded, true);
  assert.equal(result.ungroundedReason, null);
  assert.doesNotMatch(result.answer, /S999/);
  assert.deepEqual(result.citations.map(c => c.sourceType), ['sec_filing', 'model_output', 'model_output']);
  assert.equal(result.citations[0].url, 'https://www.sec.gov/Archives/edgar/data/1/000000000126000002/annual.htm');
  assert.match(result.citations[1].excerpt, /EV\/EBITDA: 12×/);
  assert.match(result.citations[2].excerpt, /WACC: 10%/);
  assert.ok(result.sourcesChecked.includes('SEC 10-K · 2025-12-31'));
});

test('Groq citation IDs are recovered when all are valid but inline markers are missing', async () => {
  const answer = 'Subscription demand drove revenue growth.';
  let ids;
  setup(freeProvider((evidence, prompt) => {
    assert.match(prompt, /each factual claim in the answer string is immediately followed by exact inline/);
    ids = evidence.slice(0, 2).map(({ id }) => id);
    return { answer, citationIds: [...ids, ids[0]], citedMetrics: ['Revenue'], grounded: true, ungroundedReason: null };
  }));
  process.env.GROQ_API_KEY = 'fake';
  const { provider, result } = await ask('Why did revenue increase?');
  assert.equal(provider, 'groq');
  assert.equal(ids.length, 2);
  assert.equal(result.grounded, true);
  assert.equal(result.answer, `${answer} ${ids.map(id => `[${id}]`).join('')}`);
  assert.deepEqual(result.citations.map(({ id }) => id), ids);
});

test('recovery refuses missing IDs, unknown IDs, empty answers and abstentions', async () => {
  for (const { answer, listedIds, grounded = true } of [
    { answer: 'Unsupported claim.', listedIds: () => [] },
    { answer: 'Unsupported claim.', listedIds: id => [id, 'S999'] },
    { answer: 'Unsupported claim. [S999]' },
    { answer: '   ' },
    { answer: 'Unsupported claim.', grounded: false }
  ]) {
    setup(freeProvider(([{ id }]) => ({
      answer, citationIds: listedIds ? listedIds(id) : [id], citedMetrics: [], grounded, ungroundedReason: null
    })));
    process.env.GROQ_API_KEY = 'fake';
    const { result } = await ask('What happened?');
    assert.equal(result.grounded, false);
    assert.deepEqual(result.citations, []);
  }
});

test('an LLM claim with only nonexistent citations is replaced with a refusal', async () => {
  setup(freeProvider(() => ({
    answer: 'There was a secret acquisition [S999].', citationIds: ['S999'], citedMetrics: ['Acquisition'],
    grounded: true, ungroundedReason: null
  })));
  process.env.GROQ_API_KEY = 'fake';
  const { result } = await ask('What acquisition will the company announce?');
  assert.equal(result.grounded, false);
  assert.match(result.ungroundedReason, /valid inline/);
  assert.doesNotMatch(result.answer, /secret acquisition/);
  assert.deepEqual(result.citations, []);
  assert.deepEqual(result.citedMetrics, []);
});

test('an LLM abstention does not return its unsupported statements as facts', async () => {
  setup(freeProvider(() => ({
    answer: 'A secret acquisition might happen [S1].', citationIds: ['S1'], citedMetrics: [],
    grounded: false, ungroundedReason: 'No source reports it.'
  })));
  process.env.GROQ_API_KEY = 'fake';
  const { result } = await ask('What acquisition will the company announce?');
  assert.equal(result.grounded, false);
  assert.doesNotMatch(result.answer, /secret acquisition/);
  assert.deepEqual(result.citations, []);
});

test('keyless Q&A quotes relevant MD&A and footnotes', async () => {
  const body = await answerCompanyQuestion({ ticker: 'TEST', question: 'Why did revenue increase?' });
  assert.equal(body.provider, 'local');
  assert.equal(body.fallback, true);
  assert.equal(body.fallbackReasons[0].code, 'AI_NOT_CONFIGURED');
  assert.equal(body.result.grounded, true);
  assert.ok(body.result.answer.includes(revenue));
  assert.match(body.result.citations[0].detail, /MD&A/);
  assert.ok(body.result.answer.includes(`[${body.result.citations[0].id}]`));

  const { result } = await ask('What capital expenditures were related to data center construction?');
  assert.equal(result.grounded, true);
  assert.ok(result.answer.includes(capex));
  assert.match(result.citations[0].detail, /Footnotes/);
  assert.equal(fetchImpl.calls.filter(c => c.url.endsWith('annual.htm')).length, 1);
  assert.equal(fetchImpl.calls.filter(c => c.url.includes('chat/completions')).length, 0);
});

test('keyless Q&A cites actual DCF output and Comps instead of labeling them as reported data', async () => {
  const { result: dcf } = await ask('What is the DCF implied share price?', { modelContext: context });
  assert.equal(dcf.grounded, true);
  assert.match(dcf.answer, /Implied share price: USD 65/);
  assert.deepEqual(dcf.citedMetrics, ['Implied share price']);
  assert.equal(dcf.citations[0].sourceType, 'model_output');
  const { result: comps } = await ask('What is the PEER comps EV/EBITDA?', { modelContext: context });
  assert.equal(comps.grounded, true);
  assert.match(comps.answer, /EV\/EBITDA: 12×/);
  assert.equal(comps.citations[0].sourceType, 'model_output');
});

test('keyless Q&A refuses to extrapolate when only unrelated or partial evidence matches', async () => {
  const { result } = await ask('What will revenue be after the secret acquisition?');
  assert.equal(result.grounded, false);
  assert.match(result.answer, /available SEC filings, financial statements, market data, and model outputs/);
  assert.ok(result.ungroundedReason);
  assert.deepEqual(result.citations, []);
  assert.deepEqual(result.citedMetrics, []);
});

test('Q&A still cites financial data if the provider and SEC document fail', async () => {
  setup([/annual\.htm$/, () => ({ status: 429 })], [/api\.groq\.com/, () => ({ status: 429 })]);
  process.env.GROQ_API_KEY = 'fake';
  const { provider, fallbackReasons, result } = await ask('What was LTM revenue?');
  assert.equal(provider, 'local');
  assert.equal(fallbackReasons[0].provider, 'groq');
  assert.equal(result.grounded, true);
  assert.match(result.answer, /Revenue: USD 460/);
  assert.equal(result.citations[0].sourceType, 'financials');
  assert.doesNotMatch(result.sourcesChecked.join(', '), /SEC 10-K/);
});

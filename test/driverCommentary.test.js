const test = require('node:test');
const assert = require('node:assert');

delete process.env.CACHE_DIR;

const app = require('../server');
const { setFetch } = require('../src/http');
const { cache } = require('../src/cache');
const { parseFiling, selectExcerpts, latestFilings, explainsMovement } = require('../src/filings');
const { companyFacts, fakeFetch } = require('./fixtures');

// dotenv may have loaded a developer's real keys when the app was required
delete process.env.ALPHA_VANTAGE_API_KEY;
const AI_VARS = ['ANTHROPIC_API_KEY', 'GROQ_API_KEY', 'GEMINI_API_KEY', 'OPENROUTER_API_KEY', 'AI_PROVIDER'];
const clearAiVars = () => AI_VARS.forEach(name => delete process.env[name]);
clearAiVars();

const REVENUE = 'Revenue increased $100 million or 28% in fiscal 2025, primarily driven by higher unit volumes and pricing in our core subscription products.';
const WORKING_CAPITAL = 'Accounts receivable increased in fiscal 2025 compared to the prior year primarily due to the timing of billings to our largest enterprise customers.';
const POLICY = 'Inventories are valued at the lower of cost or net realizable value, which requires judgment about expected demand and about disposition methods.';
const FOOTNOTE = 'Capital expenditures for property and equipment were primarily related to data center construction during the fiscal year ended December 31, 2025.';
const QUARTER = 'Revenue increased $40 million or 40% in the first quarter of 2026, primarily driven by continued demand for our subscription products and services.';

const p = text => `<div><span>${text}</span></div>`;
const filler = Array.from({ length: 8 }, (_, i) => p(`Our segment ${i} performance reflects the items described elsewhere in this report, which management reviews on a regular basis.`)).join('');

const tenK = `<html><ix:header><ix:hidden>Revenue increased in hidden XBRL metadata that must never be quoted by anything at all here.</ix:hidden></ix:header><body>
<table><tr><td>Item 7.</td><td>Management&#8217;s Discussion and Analysis of Financial Condition</td></tr><tr><td>Item 8.</td><td>Financial Statements and Supplementary Data</td></tr></table>
${p('Item 7. Management&#8217;s Discussion and Analysis of Financial Condition')}
${p('Results of Operations')}${p(REVENUE)}${filler}
${p('Liquidity')}${p(WORKING_CAPITAL.split(' to our ')[0])}${p('Table of Contents')}${p(`to our ${WORKING_CAPITAL.split(' to our ')[1]}`)}${p(POLICY)}
${p('Item 8. Financial Statements and Supplementary Data')}
${p('Notes to Consolidated Financial Statements')}${p('Property and Equipment')}${p(FOOTNOTE)}
${p('Item 9. Changes in and Disagreements with Accountants')}
</body></html>`;

const tenQ = `<html><body>${p('Item 2. Management&#8217;s Discussion and Analysis of Financial Condition')}
${p(QUARTER)}${filler}${p('Item 3. Quantitative and Qualitative Disclosures About Market Risk')}</body></html>`;

const submissions = {
  name: 'Test Co',
  filings: {
    recent: {
      form: ['8-K', '10-Q', '10-K', '10-Q'],
      accessionNumber: ['0000000001-26-000004', '0000000001-26-000003', '0000000001-26-000002', '0000000001-25-000001'],
      filingDate: ['2026-05-02', '2026-05-01', '2026-02-01', '2025-11-01'],
      reportDate: ['2026-05-02', '2026-03-31', '2025-12-31', '2025-09-30'],
      primaryDocument: ['e.htm', 'q.htm', 'k.htm', 'old.htm']
    }
  }
};

// The shared fixture plus a prior fiscal year and a first quarter of the next one
function facts() {
  const data = companyFacts();
  const gaap = data.facts['us-gaap'];
  const push = (tag, start, end, val, form) => {
    gaap[tag] ??= { units: { USD: [] } };
    gaap[tag].units.USD.push({ ...(start && { start }), end, val, form, filed: '2026-05-01' });
  };
  const flows = {
    Revenues: [360, 100, 140],
    CostOfRevenue: [220, 60, 80],
    SellingGeneralAndAdministrativeExpense: [36, 10, 12],
    OperatingIncomeLoss: [90, 20, 40],
    NetIncomeLoss: [60, 15, 30],
    DepreciationDepletionAndAmortization: [18, 5, 6],
    NetCashProvidedByUsedInOperatingActivities: [100, 30, 45],
    PaymentsToAcquirePropertyPlantAndEquipment: [24, 8, 12],
    IncreaseDecreaseInAccountsReceivable: [-2, 4, 9],
    IncreaseDecreaseInAccountsPayable: [1, 1, 3]
  };
  for (const [tag, [prior, , quarter]] of Object.entries(flows)) {
    push(tag, '2024-01-01', '2024-12-31', prior, '10-K');
    push(tag, '2026-01-01', '2026-03-31', quarter, '10-Q');
  }
  push('IncreaseDecreaseInAccountsReceivable', '2025-01-01', '2025-12-31', 7, '10-K');
  push('IncreaseDecreaseInAccountsPayable', '2025-01-01', '2025-12-31', 5, '10-K');
  push('IncreaseDecreaseInAccountsReceivable', '2025-01-01', '2025-03-31', 4, '10-Q');
  for (const [end, receivable, payable] of [['2024-12-31', 50, 30], ['2025-03-31', 52, 31], ['2025-12-31', 70, 40], ['2026-03-31', 75, 42]]) {
    push('AccountsReceivableNetCurrent', null, end, receivable, '10-Q');
    push('AccountsPayableCurrent', null, end, payable, '10-Q');
  }
  return data;
}

const routes = (...extra) => [
  ...extra,
  [/companyfacts/, () => ({ body: facts() })],
  [/submissions/, () => ({ body: submissions })],
  [/k\.htm$/, () => ({ body: tenK })],
  [/q\.htm$/, () => ({ body: tenQ })]
];

let server;
let base;
let fetch;

test.before(() => new Promise(resolve => {
  server = app.listen(0, () => {
    base = `http://127.0.0.1:${server.address().port}`;
    resolve();
  });
}));
test.after(() => server.close());
test.beforeEach(() => useFetch());
test.afterEach(clearAiVars);

function useFetch(...overrides) {
  cache.clear();
  fetch = fakeFetch(routes(...overrides));
  setFetch(fetch);
}

async function call(path, body) {
  const response = await globalThis.fetch(base + path, body === undefined ? undefined : {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
  return { status: response.status, body: await response.json() };
}

const driver = (body, key) => body.drivers.find(d => d.key === key);
const line = (lines, key) => lines.find(l => l.key === key);
const anthropic = body => [/anthropic/, () => ({ body })];
const aiCalls = () => fetch.calls.filter(c => c.url.includes('anthropic'));

test('reports dollar changes rather than percentages when cash flow turns negative', async () => {
  useFetch([/companyfacts/, () => {
    const data = facts();
    const cashFlows = data.facts['us-gaap'].NetCashProvidedByUsedInOperatingActivities.units.USD;
    cashFlows.find(item => item.form === '10-K' && item.end === '2025-12-31').val = -50;
    return { body: data };
  }]);
  const { status, body } = await call('/api/driver-commentary/test');
  assert.equal(status, 200);
  const cashFlow = line(driver(body, 'fcf').metrics, 'operatingCashFlow').annual;
  assert.deepEqual(cashFlow, { current: -50, prior: 100, change: -150, changePct: null });
  assert.match(body.categories.capexAndFcf.bullets.map(bullet => bullet.text).join(' '), /operating cash flow decreased \$150 to -\$50 \(prior: \$100\)/);
  assert.equal(body.categories.capexAndFcf.metricBadge, null);
  assert.equal(body.categories.capexAndFcf.impact, 'negative');
});

test('keyless commentary covers every driver with filing attribution', async () => {
  const { status, body } = await call('/api/driver-commentary/test');
  assert.equal(status, 200);
  assert.equal(body.mode, 'filing-excerpts');
  assert.deepEqual(body.periods, {
    annual: { end: '2025-12-31', priorEnd: '2024-12-31' },
    interim: { end: '2026-03-31', priorEnd: '2025-03-31' },
    ltm: { end: '2026-03-31' }
  });
  assert.deepEqual(body.drivers.map(d => d.key), ['revenue', 'cost', 'margin', 'workingCapital', 'capex', 'fcf']);
  assert.deepEqual(body.sources.map(s => s.id), ['10-K', '10-Q', 'xbrl']);
  assert.equal(body.sources[0].url, 'https://www.sec.gov/Archives/edgar/data/1/000000000126000002/k.htm');
  assert.deepEqual(body.warnings, []);
  assert.equal(aiCalls().length, 0);

  const revenue = driver(body, 'revenue');
  assert.deepEqual(revenue.excerpts.map(e => [e.sourceId, e.section, e.heading, e.text]), [
    ['10-K', 'mdna', 'Results of Operations', REVENUE],
    ['10-Q', 'mdna', 'Item 2. Management’s Discussion and Analysis of Financial Condition', QUARTER]
  ]);
  assert.deepEqual(revenue.citations, revenue.excerpts.map(e => e.id));
  assert.match(revenue.commentary, /revenue increased 27\.8% to \$460 \(prior: \$360\)/);
  assert.ok(revenue.commentary.includes(`10-Q MD&A: “${QUARTER}”`));

  // Sentences split by a page break are rejoined, and policy text is never quoted as an explanation
  const workingCapital = driver(body, 'workingCapital');
  assert.equal(workingCapital.excerpts[0].text, WORKING_CAPITAL);
  assert.ok(!workingCapital.commentary.includes(POLICY));
  assert.equal(driver(body, 'capex').excerpts[0].section, 'footnotes');
  assert.match(driver(body, 'fcf').commentary, /No explanatory passage/);
  assert.ok(!JSON.stringify(body).includes('hidden XBRL'));
});

test('the response matches the frontend summary view contract', async () => {
  const { body } = await call('/api/driver-commentary/TEST');
  assert.deepEqual([body.provider, body.fallback, body.label], ['sec-edgar', true, 'SEC filing excerpts and reported figures (not AI-generated)']);
  assert.equal(body.headline, 'FY ended 2025-12-31 vs. 2024-12-31 · Revenue +27.8% YoY · FCF +31.6% YoY');
  assert.deepEqual(Object.keys(body.categories), ['revenue', 'costAndMargin', 'workingCapital', 'capexAndFcf']);
  assert.deepEqual(Object.values(body.categories).map(c => [c.title, c.metricBadge, c.impact]), [
    ['Revenue', '+27.8%', 'positive'],
    ['Cost & Margin', '-174 bps', 'negative'],
    ['Working Capital', '$2 use', 'negative'],
    ['CapEx & FCF', '+31.6%', 'positive']
  ]);
  for (const bullet of Object.values(body.categories).flatMap(c => c.bullets)) {
    assert.ok(bullet.text && ['10-K', '10-Q', 'SEC Filing', 'financials'].includes(bullet.sourceType));
    assert.ok(bullet.sourceLabel && bullet.url.startsWith('https://'));
  }
  assert.deepEqual(body.categories.revenue.bullets.map(b => b.sourceType), ['financials', 'financials', '10-K', '10-Q']);
  assert.deepEqual(body.categories.revenue.bullets[2], {
    text: `“${REVENUE}”`,
    sourceType: '10-K',
    sourceLabel: '10-K MD&A, period ended 2025-12-31',
    url: body.sources[0].url
  });
  assert.deepEqual(body.sources.map(s => s.sourceType), ['10-K', '10-Q', 'financials']);
});

test('P&L runs to EBITDA and the FCF bridge reconciles', async () => {
  const { body } = await call('/api/driver-commentary/TEST');
  assert.equal(body.pnl.at(-1).key, 'ebitda');
  assert.deepEqual(line(body.pnl, 'ebitda').annual, { current: 130, prior: 108, change: 22, changePct: (22 / 108) * 100 });
  assert.deepEqual([line(body.pnl, 'ebitda').interim.current, line(body.pnl, 'ebitda').interim.prior, line(body.pnl, 'ebitda').ltm], [46, 25, 151]);

  // A rise in receivables uses cash and a rise in payables provides it
  assert.deepEqual(body.workingCapitalMovements.annual, { receivables: -7, accountsPayable: 5 });
  for (const column of ['annual', 'interim']) {
    const value = key => line(body.fcfBridge, key)[column].current ?? 0;
    assert.equal(
      value('netIncome') + value('depreciationAndAmortization') + value('stockBasedCompensation')
        + value('changeInWorkingCapital') + value('otherOperating'),
      value('operatingCashFlow')
    );
    assert.equal(value('operatingCashFlow') - value('capitalExpenditure'), value('freeCashFlow'));
  }
  const metrics = driver(body, 'workingCapital').metrics;
  assert.deepEqual([line(metrics, 'tradeWorkingCapital').annual.current, line(metrics, 'tradeWorkingCapital').annual.prior], [30, 20]);
  assert.equal(line(driver(body, 'margin').metrics, 'ebitdaMargin').annual.changePct, null);
});

test('a reported net working capital total is not added to its components', async () => {
  const data = facts();
  data.facts['us-gaap'].IncreaseDecreaseInOperatingCapital = { units: { USD: [{ start: '2025-01-01', end: '2025-12-31', val: 11, form: '10-K', filed: '2026-02-01' }] } };
  useFetch([/companyfacts/, () => ({ body: data })]);
  const { body } = await call('/api/driver-commentary/TEST');
  assert.equal(line(body.fcfBridge, 'changeInWorkingCapital').annual.current, -11);
});

test('a 10-Q older than the 10-K is ignored', () => {
  const recent = { ...submissions.filings.recent, form: ['8-K', '8-K', '10-K', '10-Q'] };
  assert.deepEqual(latestFilings({ filings: { recent } }, 1).map(f => f.form), ['10-K']);
});

test('a movement without a stated reason is not treated as an explanation', () => {
  assert.equal(explainsMovement('Revenue increased 28% to $460 in fiscal 2025 compared to $360 in fiscal 2024.'), false);
  assert.equal(explainsMovement(REVENUE), true);
});

test('filings without recognisable MD&A headings are read whole', () => {
  const parsed = parseFiling(`<body>${p(REVENUE)}</body>`, '10-K');
  assert.equal(parsed.wholeDocument, true);
  assert.equal(selectExcerpts(parsed).revenue[0].section, 'filing-body');
});

test('an exhibit list that matches the MD&A heading is not mistaken for MD&A', () => {
  const exhibit = p('The schedules listed in the exhibit index have been omitted because they are not applicable or are shown elsewhere in this report.');
  const parsed = parseFiling(`<body>${p(REVENUE)}${p('Management&#8217;s Discussion and Analysis - Summary of Operating Segments')}${exhibit.repeat(8)}</body>`, '10-K');
  assert.equal(parsed.wholeDocument, true);
  assert.equal(selectExcerpts(parsed).revenue[0].text, REVENUE);
});

test('unreadable filings leave the figures and a warning', async () => {
  useFetch([/\.htm$/, () => ({ status: 500 })]);
  const { status, body } = await call('/api/driver-commentary/TEST');
  assert.equal(status, 200);
  assert.equal(body.warnings.length, 2);
  assert.match(body.warnings[0], /Could not read the 10-K/);
  assert.match(driver(body, 'revenue').commentary, /revenue increased.*No explanatory passage/);
  assert.equal(Date.parse(body.cache.expiresAt) - Date.parse(body.cache.fetchedAt), 5 * 60 * 1000);

  useFetch([/submissions/, () => ({ status: 500 })]);
  const missing = (await call('/api/driver-commentary/TEST')).body;
  assert.deepEqual(missing.sources.map(s => s.id), ['xbrl']);
  assert.match(missing.warnings[0], /No 10-K or 10-Q/);
});

test('unknown tickers and filers without US GAAP data are 404s', async () => {
  assert.equal((await call('/api/driver-commentary/ZZZZ')).body.code, 'NOT_FOUND');
  useFetch([/companyfacts/, () => ({ body: { facts: {} } })]);
  const { status, body } = await call('/api/driver-commentary/TEST');
  assert.deepEqual([status, body.code], [404, 'NO_XBRL_FINANCIALS']);
  assert.equal((await call('/api/driver-commentary/bad%26ticker')).status, 400);
});

test('with a key, AI commentary replaces the excerpts text and only cites real excerpts', async () => {
  process.env.ANTHROPIC_API_KEY = 'k';
  const written = { key: 'revenue', commentary: 'Volume and price.', citations: ['made-up'] };
  useFetch(anthropic({ content: [{ type: 'tool_use', input: { drivers: [written] } }] }));
  const { body } = await call('/api/driver-commentary/TEST');
  assert.equal(body.mode, 'ai');
  assert.deepEqual(
    [driver(body, 'revenue').commentary, driver(body, 'revenue').citations, driver(body, 'revenue').generatedBy],
    ['Volume and price.', [], 'ai']
  );
  assert.equal(driver(body, 'cost').generatedBy, 'filing-excerpts');
  assert.deepEqual([body.provider, body.fallback, body.label], ['anthropic', false, null]);
  assert.deepEqual(body.categories.revenue.bullets, [
    { text: 'Volume and price.', sourceType: 'other', sourceLabel: 'AI commentary (no filing excerpt cited)' }
  ]);
  await call('/api/driver-commentary/TEST');
  assert.equal(aiCalls().length, 1);

  assert.equal((await call('/api/driver-commentary/TEST?ai=false')).body.mode, 'filing-excerpts');
  const task = (await call('/api/ai-analysis', { task: 'driverCommentary', ticker: 'test' })).body;
  assert.deepEqual([task.task, task.ticker, task.provider, task.result.mode], ['driverCommentary', 'TEST', 'anthropic', 'ai']);
});

test('refreshed financials rewrite the same AI cache entry', async () => {
  process.env.ANTHROPIC_API_KEY = 'k';
  useFetch(anthropic({ content: [{ type: 'tool_use', input: { drivers: [{ key: 'revenue', commentary: 'Volume.', citations: [] }] } }] }));
  const keys = () => [...cache.entries.keys()].filter(key => key.startsWith('drivers-ai:'));
  await call('/api/driver-commentary/TEST');
  const [first] = keys();

  cache.entries.get('drivers:TEST').expiresAt = 0;
  await new Promise(resolve => setTimeout(resolve, 5));
  const { body } = await call('/api/driver-commentary/TEST');
  assert.equal(body.mode, 'ai');
  assert.equal(aiCalls().length, 2);
  assert.deepEqual(keys(), [first]);
  assert.equal(cache.entries.get(first).value.financialsAt, body.cache.fetchedAt);
});

const chat = drivers => ({ model: 'free-model', choices: [{ message: { content: JSON.stringify({ drivers }) }, finish_reason: 'stop' }] });

test('a free provider writes the commentary from a compact prompt without an Anthropic key', async () => {
  process.env.GROQ_API_KEY = 'g';
  useFetch([/api\.groq\.com/, () => ({ body: chat([{ key: 'revenue', commentary: 'Volume.' }]) })]);
  const { body } = await call('/api/driver-commentary/TEST');
  assert.deepEqual([body.mode, body.provider, body.model, body.fallback, body.label], ['ai', 'groq', 'free-model', false, null]);
  assert.equal(driver(body, 'revenue').commentary, 'Volume.');
  assert.equal(aiCalls().length, 0);
  const sent = JSON.parse(fetch.calls.find(c => c.url.includes('groq')).options.body);
  assert.ok(sent.messages[1].content.includes(REVENUE));
  assert.ok(!sent.messages[1].content.includes(POLICY));

  const task = (await call('/api/ai-analysis', { task: 'driverCommentary', ticker: 'TEST' })).body;
  assert.deepEqual([task.provider, task.model], ['groq', 'free-model']);
});

test('a failing or unusable provider passes to the next one', async () => {
  process.env.GROQ_API_KEY = 'g';
  process.env.GEMINI_API_KEY = 'm';
  process.env.ANTHROPIC_API_KEY = 'k';
  useFetch(
    [/api\.groq\.com/, () => ({ status: 429, body: { error: { message: 'slow down' } } })],
    [/generativelanguage/, () => ({ body: chat([]) })],
    anthropic({ content: [{ type: 'tool_use', input: { drivers: [{ key: 'revenue', commentary: 'Volume.', citations: [] }] } }] })
  );
  const { body } = await call('/api/driver-commentary/TEST');
  assert.deepEqual([body.mode, body.provider, body.warnings], ['ai', 'anthropic', []]);

  delete process.env.ANTHROPIC_API_KEY;
  cache.clear();
  const fallback = (await call('/api/driver-commentary/TEST')).body;
  assert.deepEqual([fallback.mode, fallback.provider, fallback.fallback], ['filing-excerpts', 'sec-edgar', true]);
  assert.deepEqual(fallback.warnings, ['AI commentary unavailable (AI_RATE_LIMITED); showing filing excerpts']);
});

test('AI failures and a missing key fall back to filing commentary', async () => {
  const keyless = await call('/api/ai-analysis', { task: 'driverCommentary', ticker: 'TEST' });
  assert.equal(keyless.status, 200);
  assert.deepEqual([keyless.body.provider, keyless.body.model, keyless.body.result.mode], ['sec-edgar', null, 'filing-excerpts']);

  process.env.ANTHROPIC_API_KEY = 'k';
  useFetch([/anthropic/, () => ({ status: 429, body: { type: 'error', error: { type: 'rate_limit_error' } } })]);
  const { status, body } = await call('/api/driver-commentary/TEST');
  assert.equal(status, 200);
  assert.equal(body.mode, 'filing-excerpts');
  assert.deepEqual(body.warnings, ['AI commentary unavailable (AI_RATE_LIMITED); showing filing excerpts']);
  assert.deepEqual([body.provider, body.fallback], ['sec-edgar', true]);

  const ids = (await call('/api/driver-commentary/TEST?ai=false')).body.drivers[0].citations;
  const written = { key: 'revenue', commentary: 'Volume and price.', citations: ids };
  useFetch(anthropic({ content: [{ type: 'tool_use', input: { drivers: [written] } }] }));
  const cited = (await call('/api/driver-commentary/TEST')).body.categories.revenue.bullets[0];
  assert.deepEqual([cited.sourceType, cited.sourceLabel], ['SEC Filing', '10-K and 10-Q']);
});

const test = require('node:test');
const assert = require('node:assert');

delete process.env.ALPHA_VANTAGE_API_KEY;
delete process.env.ANTHROPIC_API_KEY;
delete process.env.CACHE_DIR;

const AI_VARS = ['ANTHROPIC_API_KEY', 'GROQ_API_KEY', 'GEMINI_API_KEY', 'OPENROUTER_API_KEY', 'AI_PROVIDER'];
const clearAiVars = () => AI_VARS.forEach(name => delete process.env[name]);

const app = require('../server');
const { setFetch } = require('../src/http');
const { cache } = require('../src/cache');
const { getAnalystTargets } = require('../src/providers/yahoo');
const { fakeFetch } = require('./fixtures');

// dotenv may have loaded a developer's real keys when the app was required
delete process.env.ALPHA_VANTAGE_API_KEY;
clearAiVars();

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
test.afterEach(() => {
  delete process.env.ALPHA_VANTAGE_API_KEY;
  clearAiVars();
});

function useFetch(overrides) {
  cache.clear();
  fetch = fakeFetch(overrides);
  setFetch(fetch);
}

async function call(path, body) {
  const response = await globalThis.fetch(base + path, body === undefined ? undefined : {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body)
  });
  return { status: response.status, body: await response.json() };
}

test('health check is unchanged', async () => {
  assert.deepEqual((await call('/')).body, { status: 'Backend is running!' });
});

test('company aggregates quote, profile and statements, then caches them', async () => {
  const { status, body } = await call('/api/company/test');
  assert.equal(status, 200);
  assert.equal(body.ticker, 'TEST');
  assert.equal(body.profile.sector, 'Technology');
  assert.equal(body.quote.price, 50);
  assert.equal(body.quote.beta, 2);
  assert.equal(body.quote.marketCap, 5050);
  assert.equal(body.quote.enterpriseValue, 5050 + 195 - 55);
  assert.equal(body.financials.source, 'sec-edgar');
  assert.equal(body.financials.ltm.incomeStatement.revenue, 460);
  assert.equal(body.cache.financials.hit, false);

  const upstream = fetch.calls.length;
  const again = await call('/api/company/TEST');
  assert.equal(again.body.cache.financials.hit, true);
  assert.equal(fetch.calls.length, upstream);
});

test('company degrades with warnings when the quote source fails', async () => {
  useFetch([[/finance\/chart/, () => ({ status: 500 })]]);
  const { status, body } = await call('/api/company/TEST');
  assert.equal(status, 200);
  assert.equal(body.quote.price, null);
  assert.ok(body.warnings.includes('Live quote unavailable'));
});

test('unknown and invalid tickers', async () => {
  assert.equal((await call('/api/company/ZZZZ')).status, 404);
  assert.equal((await call('/api/company/bad%26ticker')).status, 400);
  assert.equal((await call('/api/income-statement/ZZZZ')).status, 404);
});

test('legacy statement endpoints keep their array shape', async () => {
  const income = (await call('/api/income-statement/TEST')).body;
  assert.equal(income[0].date, '2025-12-31');
  assert.equal(income[0].revenue, 460);
  assert.equal(income[0].sellingGeneralAndAdministrativeExpenses, 40);
  assert.equal(income[0].researchAndDevelopmentExpenses, null);
  assert.ok(income[0].missingFields.includes('researchAndDevelopmentExpenses'));
  assert.equal(income[0].operatingIncome, 110);
  const balance = (await call('/api/balance-sheet/TEST')).body[0];
  assert.equal(balance.cashAndCashEquivalents, 55);
  assert.equal(balance.totalCurrentAssets, null);
  assert.equal(balance.dataAvailable, true);
  const cash = (await call('/api/cash-flow/TEST')).body[0];
  assert.deepEqual([cash.operatingCashFlow, cash.capitalExpenditure, cash.freeCashFlow], [132, 32, 100]);
});

test('legacy profile reports the live price', async () => {
  const [profile] = (await call('/api/profile/TEST')).body;
  assert.equal(profile.companyName, 'Test Co');
  assert.equal(profile.price, 50);
  assert.equal(profile.mktCap, 5050);
});

test('Alpha Vantage rate limits fall back to keyless sources', async () => {
  process.env.ALPHA_VANTAGE_API_KEY = 'k';
  useFetch([[/alphavantage/, () => ({ body: { Information: 'rate limit' } })]]);
  const { body } = await call('/api/company/TEST');
  assert.equal(body.financials.source, 'sec-edgar');
  assert.equal(body.quote.source, 'yahoo');
});

test('GLOBAL_QUOTE backs up Yahoo for the spot price', async () => {
  process.env.ALPHA_VANTAGE_API_KEY = 'k';
  useFetch([
    [/finance\/chart/, () => ({ status: 500 })],
    [/GLOBAL_QUOTE/, () => ({ body: { 'Global Quote': { '05. price': '48.5' } } })],
    [/alphavantage/, () => ({ body: {} })]
  ]);
  const [profile] = (await call('/api/profile/TEST')).body;
  assert.equal(profile.price, 48.5);
});

test('network errors never leak the API key', async () => {
  process.env.ALPHA_VANTAGE_API_KEY = 'secret-key';
  useFetch([[/./, url => { throw new Error(`failed ${url}`); }]]);
  const { status, body } = await call('/api/income-statement/TEST');
  assert.equal(status, 502);
  assert.ok(!JSON.stringify(body).includes('secret-key'));
});

test('search uses Yahoo and falls back to the SEC directory', async () => {
  assert.equal((await call('/api/search?q=test')).body.source, 'yahoo');
  useFetch([[/finance\/search/, () => ({ status: 500 })]]);
  const { body } = await call('/api/search?q=peer');
  assert.equal(body.source, 'sec-edgar');
  assert.equal(body.results[0].symbol, 'PEER');
  assert.deepEqual((await call('/api/search?q=nomatch')).body.results, []);
  assert.equal((await call('/api/search')).status, 400);
});

test('peers are curated first, then recommended', async () => {
  const curated = (await call('/api/peers/AAPL?limit=2')).body;
  assert.equal(curated.source, 'curated');
  assert.deepEqual(curated.peers.map(p => p.symbol), ['MSFT', 'GOOGL']);
  const recommended = (await call('/api/peers/TEST')).body;
  assert.equal(recommended.source, 'yahoo');
  assert.deepEqual(recommended.peers, [{ symbol: 'PEER', name: 'Peer Inc' }]);
});

test('macro walks the source chain down to a flagged static rate', async () => {
  const live = (await call('/api/macro')).body;
  assert.deepEqual([live.source, live.riskFreeRate], ['us-treasury', 0.044]);
  useFetch([[/treasury|stlouisfed/, () => ({ status: 500 })]]);
  assert.equal((await call('/api/macro')).body.source, 'yahoo');
  useFetch([[/./, () => ({ status: 500 })]]);
  const fallback = (await call('/api/macro')).body;
  assert.deepEqual([fallback.source, fallback.isFallback], ['static-fallback', true]);
});

test('AI endpoint returns 503 without a key', async () => {
  for (const body of [{ task: 'scenarios', ticker: 'TEST' }, { messages: [] }]) {
    const response = await call('/api/ai-analysis', body);
    assert.equal(response.status, 503);
    assert.equal(response.body.code, 'AI_NOT_CONFIGURED');
  }
  assert.equal(fetch.calls.length, 0);
});

test('AI endpoint validates requests', async () => {
  assert.equal((await call('/api/ai-analysis', {})).status, 400);
  assert.equal((await call('/api/ai-analysis', { task: 'toString', ticker: 'TEST' })).status, 400);
  assert.equal((await call('/api/ai-analysis', { task: 'qa', ticker: 'TEST' })).status, 400);
  assert.equal((await call('/api/ai-analysis', '{bad')).status, 400);
});

test('AI passthrough forwards the body and upstream status', async () => {
  process.env.ANTHROPIC_API_KEY = 'k';
  useFetch([[/anthropic/, () => ({ body: { content: [{ type: 'text', text: 'hi' }] } })]]);
  const request = { model: 'm', max_tokens: 1, messages: [{ role: 'user', content: 'x' }] };
  const response = await call('/api/ai-analysis', request);
  assert.equal(response.body.content[0].text, 'hi');
  assert.deepEqual(JSON.parse(fetch.calls[0].options.body), request);
});

test('AI tasks return the structured tool result', async () => {
  process.env.ANTHROPIC_API_KEY = 'k';
  useFetch([[/anthropic/, () => ({ body: { content: [{ type: 'tool_use', input: {
    answer: 'yes [S1]', citedMetrics: [], citationIds: ['S1'], grounded: true, ungroundedReason: null
  } }] } })]]);
  const { body } = await call('/api/ai-analysis', { task: 'qa', ticker: 'test', question: 'Growing?' });
  assert.equal(body.result.answer, 'yes [S1]');
  assert.deepEqual(body.result.citedMetrics, []);
  assert.equal(body.result.citations[0].id, 'S1');
  assert.equal(body.result.grounded, true);
  assert.equal(body.ticker, 'TEST');
  assert.equal(body.provider, 'anthropic');
  const sent = JSON.parse(fetch.calls.at(-1).options.body);
  assert.equal(sent.tool_choice.name, 'submit_analysis');
  assert.match(sent.messages[0].content, /Growing\?/);
});

test('Anthropic errors are never returned as success', async () => {
  process.env.ANTHROPIC_API_KEY = 'k';
  const cases = [
    [401, 'authentication_error', 'invalid x-api-key', 502, 'AI_AUTH_ERROR'],
    [403, 'permission_error', 'forbidden', 502, 'AI_AUTH_ERROR'],
    [400, 'invalid_request_error', 'Your credit balance is too low', 402, 'AI_BILLING_ERROR'],
    [402, 'billing_error', 'payment required', 402, 'AI_BILLING_ERROR'],
    [429, 'rate_limit_error', 'slow down', 429, 'AI_RATE_LIMITED'],
    [400, 'invalid_request_error', 'max_tokens required', 400, 'AI_INVALID_REQUEST'],
    [529, 'overloaded_error', 'overloaded', 502, 'AI_UPSTREAM_ERROR']
  ];
  for (const [upstream, type, message, status, code] of cases) {
    useFetch([[/anthropic/, () => ({ status: upstream, body: { type: 'error', error: { type, message } } })]]);
    for (const request of [{ task: 'scenarios', ticker: 'TEST' }, { messages: [] }]) {
      const response = await call('/api/ai-analysis', request);
      assert.equal(response.status, status);
      assert.deepEqual(response.body, { error: message, code, details: { provider: 'anthropic', upstreamStatus: upstream, type } });
    }
  }
});

for (const [name, tags] of Object.entries({
  balanceSheet: ['CashAndCashEquivalentsAtCarryingValue', 'LongTermDebtNoncurrent', 'LongTermDebtCurrent', 'CommercialPaper', 'StockholdersEquity'],
  cashFlow: ['NetCashProvidedByUsedInOperatingActivities', 'PaymentsToAcquirePropertyPlantAndEquipment']
})) {
  test(`a missing ${name} is flagged instead of zero-filled`, async () => {
    const facts = require('./fixtures').companyFacts();
    for (const tag of tags) delete facts.facts['us-gaap'][tag];
    useFetch([[/companyfacts/, () => ({ body: facts })]]);

    const { body } = await call('/api/company/TEST');
    assert.deepEqual(body.financials.missingStatements, [name]);
    assert.deepEqual(body.financials.ltm.missingStatements, [name]);
    assert.deepEqual(body.financials.annual[0].missingStatements, [name]);
    assert.ok(body.warnings.includes(`Missing statements: ${name}`));

    const endpoint = name === 'balanceSheet' ? 'balance-sheet' : 'cash-flow';
    const [row] = (await call(`/api/${endpoint}/TEST`)).body;
    assert.equal(row.dataAvailable, false);
    assert.equal(row[name === 'balanceSheet' ? 'totalDebt' : 'freeCashFlow'], null);
  });
}

test('reported zeros stay zero', async () => {
  const facts = require('./fixtures').companyFacts();
  for (const fact of facts.facts['us-gaap'].PaymentsToAcquirePropertyPlantAndEquipment.units.USD) fact.val = 0;
  useFetch([[/companyfacts/, () => ({ body: facts })]]);
  const [row] = (await call('/api/cash-flow/TEST')).body;
  assert.deepEqual([row.capitalExpenditure, row.dataAvailable], [0, true]);
});

test('share count falls back to Yahoo when EDGAR has no consolidated figure', async () => {
  const { companyFacts } = require('./fixtures');
  const facts = companyFacts();
  delete facts.facts['us-gaap'].WeightedAverageNumberOfDilutedSharesOutstanding;
  delete facts.facts.dei;
  const series = type => ({ meta: { type: [type] }, [type]: [{ asOfDate: '2025-12-31', currencyCode: 'USD', reportedValue: { raw: 200 } }] });
  useFetch([
    [/companyfacts/, () => ({ body: facts })],
    [/fundamentals-timeseries/, () => ({ body: { timeseries: { result: [series('annualOrdinarySharesNumber'), series('quarterlyOrdinarySharesNumber')] } } })]
  ]);
  const { body } = await call('/api/company/TEST');
  assert.equal(body.financials.source, 'sec-edgar');
  assert.equal(body.quote.marketCap, 10000);
});

test('a rate limit keeps the Alpha Vantage statements already fetched', async t => {
  process.env.ALPHA_VANTAGE_API_KEY = 'k';
  t.after(() => delete process.env.ALPHA_VANTAGE_API_KEY);
  useFetch([
    [/INCOME_STATEMENT/, () => ({ body: { annualReports: [{ fiscalDateEnding: '2025-12-31', totalRevenue: '9' }] } })],
    [/alphavantage/, () => ({ body: { Note: 'rate limit' } })],
    [/company_tickers|fundamentals-timeseries/, () => ({ status: 500 })]
  ]);
  const { body } = await call('/api/company/TEST');
  assert.equal(body.financials.source, 'alpha-vantage');
  assert.equal(body.financials.annual[0].incomeStatement.revenue, 9);
  assert.deepEqual(body.financials.missingStatements, ['balanceSheet', 'cashFlow']);
  const { fetchedAt, expiresAt } = body.cache.financials;
  assert.equal(Date.parse(expiresAt) - Date.parse(fetchedAt), 5 * 60 * 1000);
});

test('a partial refresh does not replace complete cached statements', async t => {
  process.env.ALPHA_VANTAGE_API_KEY = 'k';
  t.after(() => {
    delete process.env.ALPHA_VANTAGE_API_KEY;
    cache.now = Date.now;
  });
  const report = body => () => ({ body: { annualReports: [{ fiscalDateEnding: '2025-12-31', ...body }] } });
  const down = [/company_tickers|fundamentals-timeseries/, () => ({ status: 500 })];
  useFetch([
    [/INCOME_STATEMENT/, report({ totalRevenue: '9' })],
    [/BALANCE_SHEET/, report({ totalAssets: '20' })],
    [/CASH_FLOW/, report({ operatingCashflow: '4' })],
    down
  ]);
  await call('/api/company/TEST');

  cache.now = () => Date.now() + 13 * 60 * 60 * 1000;
  setFetch(fakeFetch([
    [/INCOME_STATEMENT/, report({ totalRevenue: '10' })],
    [/alphavantage/, () => ({ body: { Note: 'rate limit' } })],
    down
  ]));
  for (let attempt = 0; attempt < 2; attempt++) {
    const { body } = await call('/api/company/TEST');
    assert.equal(body.cache.financials.stale, true);
    assert.equal(body.financials.annual[0].incomeStatement.revenue, 9);
    assert.deepEqual(body.financials.missingStatements, []);
  }
});

const memo = {
  summary: 's', bullThesis: ['b'], bearThesis: ['c'], moat: 'm', risks: ['r'], valuationTakeaway: 'v'
};
const chatReply = content => () => ({ body: { model: 'free-model', choices: [{ message: { content }, finish_reason: 'stop' }] } });
const creditError = () => ({
  status: 400,
  body: { type: 'error', error: { type: 'invalid_request_error', message: 'Your credit balance is too low' } }
});

test('company exposes analyst consensus targets and caches them', async () => {
  const { body } = await call('/api/company/TEST');
  assert.deepEqual(body.analystConsensus, {
    mean: 60, median: 62, high: 75, low: 40, analystCount: 12, currency: 'USD', source: 'yahoo',
    asOf: body.cache.analystConsensus.fetchedAt, recommendation: null, estimates: null
  });
  assert.deepEqual(body.analystConsensusMeta, {
    status: 'available', source: 'yahoo', checkedAt: body.analystConsensus.asOf
  });
  assert.equal(body.cache.analystConsensus.hit, false);
  const request = fetch.calls.find(c => c.url.includes('quoteSummary'));
  assert.match(request.url, /crumb=crumb/);
  assert.equal(new URL(request.url).searchParams.get('modules'), 'financialData,recommendationTrend,earningsTrend');
  assert.equal(request.options.headers.Cookie, 'A3=cookie');
  assert.equal((await call('/api/company/TEST')).body.cache.analystConsensus.hit, true);
});

test('an expired Yahoo crumb is renewed once', async () => {
  let attempts = 0;
  useFetch([[/quoteSummary/, () => (attempts++
    ? { body: { quoteSummary: { result: [{ financialData: { targetMeanPrice: { raw: 55 } } }] } } }
    : { status: 401 })]]);
  const { body } = await call('/api/company/TEST');
  assert.equal(body.analystConsensus.mean, 55);
  assert.equal(body.analystConsensus.analystCount, null);
  assert.equal(attempts, 2);
});

test('Yahoo consensus tries query2 when query1 fails', async () => {
  useFetch([[/query1\.finance\.yahoo\.com\/v10/, () => ({ status: 429 })]]);
  const { body } = await call('/api/company/TEST');
  assert.equal(body.analystConsensus.mean, 60);
  assert.ok(fetch.calls.some(({ url }) => url.includes('query2.finance.yahoo.com/v10/finance/quoteSummary')));
  assert.ok(!fetch.calls.some(({ url }) => url.includes('/analysis/') || url.includes('finviz.com')));
});

test('Yahoo analysis page supplies estimates even when analyst targets are missing', async () => {
  const payload = { quoteSummary: { result: [{
    earningsTrend: { trend: [{ period: '0y', endDate: '2027-12-31', earningsEstimate: { avg: { raw: -1 } } }] }
  }] } };
  useFetch([
    [/\/v10\/finance\/quoteSummary/, () => ({ status: 500 })],
    [/finance\.yahoo\.com\/quote\/TEST\/analysis\//, () => ({
      body: `<script type="application/json" data-url="https://query1.finance.yahoo.com/v10/finance/quoteSummary/TEST">${JSON.stringify({ body: JSON.stringify(payload) })}</script>`
    })]
  ]);
  const { body } = await call('/api/company/TEST');
  assert.equal(body.analystConsensus.mean, null);
  assert.equal(body.analystConsensus.estimates.currentYear.eps.avg, -1);
  assert.equal(body.analystConsensusMeta.status, 'available');
  assert.ok(body.warnings.includes('Analyst price targets unavailable'));
  assert.ok(!fetch.calls.some(({ url, options }) => url.includes('/analysis/') && options.headers.Cookie));
  assert.ok(!fetch.calls.some(({ url }) => url.includes('finviz.com')));
  const memo = await call('/api/ai-analysis', { task: 'memo', ticker: 'TEST' });
  assert.match(memo.body.result.valuationTakeaway, /targets are unavailable/);
});

test('company supplements Yahoo estimates with an Alpha Vantage target without replacing a Yahoo median', async () => {
  process.env.ALPHA_VANTAGE_API_KEY = 'k';
  let financialData = {
    targetHighPrice: { raw: 70 }, targetLowPrice: { raw: 40 }, numberOfAnalystOpinions: { raw: 12 }
  };
  const overrides = [
    [/quoteSummary/, () => ({ body: { quoteSummary: { result: [{
      financialData,
      earningsTrend: { trend: [{ period: '0y', earningsEstimate: { avg: { raw: -1 } } }] }
    }] } } })],
    [/OVERVIEW/, () => ({ body: { Name: 'Test Co', AnalystTargetPrice: '57.5' } })],
    [/alphavantage/, () => ({ body: {} })]
  ];
  useFetch(overrides);
  const { body } = await call('/api/company/TEST');
  assert.equal(body.analystConsensus.mean, 57.5);
  assert.equal(body.analystConsensus.source, 'yahoo');
  assert.equal(body.analystConsensus.targetSource, 'alpha-vantage');
  assert.equal(body.analystConsensus.targetAsOf, body.cache.profile.fetchedAt);
  assert.deepEqual([body.analystConsensus.high, body.analystConsensus.low, body.analystConsensus.analystCount], [null, null, null]);
  assert.equal(body.analystConsensus.estimates.currentYear.eps.avg, -1);
  assert.ok(!body.warnings.includes('Analyst price targets unavailable'));

  financialData = { ...financialData, targetMedianPrice: { raw: 60 } };
  useFetch(overrides);
  const median = (await call('/api/company/TEST')).body.analystConsensus;
  assert.equal(median.mean, null);
  assert.equal(median.median, 60);
  assert.deepEqual([median.high, median.low, median.analystCount], [70, 40, 12]);
  assert.equal(median.targetSource, undefined);
});

test('company keeps Yahoo estimate currencies independent of the USD ADR quote', async () => {
  useFetch([[/quoteSummary/, () => ({ body: { quoteSummary: { result: [{
    financialData: { financialCurrency: 'TWD', targetMeanPrice: { raw: 60 } },
    earningsTrend: { trend: [
      { period: '0y', earningsEstimate: { avg: { raw: 10 }, earningsCurrency: 'USD' },
        revenueEstimate: { avg: { raw: 3500 }, revenueCurrency: 'TWD' } },
      { period: '+1y', revenueEstimate: { avg: { raw: 4000 } } }
    ] }
  }] } } })]]);
  const { body } = await call('/api/company/TEST');
  const { currency, estimates } = body.analystConsensus;
  assert.equal(currency, 'USD');
  assert.equal(estimates.currentYear.eps.currency, 'USD');
  assert.equal(estimates.currentYear.revenue.currency, 'TWD');
  assert.equal(estimates.nextYear.revenue.currency, 'TWD');
});

test('Finviz supplies consensus after the Yahoo API and analysis page fail', async () => {
  useFetch([
    [/quoteSummary|\/analysis\//, () => ({ status: 500 })],
    [/finviz\.com\/quote\.ashx\?t=TEST/, () => ({
      body: '<tr><td>Target Price</td><td>57.50</td><td>Recom</td><td>2.25</td><td>EPS next Y</td><td>-1.10</td></tr>'
    })]
  ]);
  const { body } = await call('/api/company/TEST');
  assert.equal(body.analystConsensus.mean, 57.5);
  assert.equal(body.analystConsensus.recommendation.mean, 2.25);
  assert.equal(body.analystConsensus.estimates.nextYear.eps.avg, -1.10);
  assert.deepEqual(body.analystConsensusMeta, {
    status: 'available', source: 'finviz', checkedAt: body.analystConsensus.asOf
  });
});

test('Finviz uses a hyphen for a dotted ticker', async () => {
  const url = 'https://finviz.com/quote.ashx?t=BRK-B';
  useFetch([
    [/quoteSummary|\/analysis\//, () => ({ status: 500 })],
    [/finviz\.com\/quote\.ashx\?t=BRK-B$/, () => ({ body: '<tr><td>Target Price</td><td>500</td></tr>' })]
  ]);
  const data = await getAnalystTargets('BRK.B');
  assert.equal(data?.mean, 500);
  assert.equal(fetch.calls.find(request => request.url.includes('finviz.com'))?.url, url);
});

test('analyst targets fall back to the Alpha Vantage mean, else null with a warning', async () => {
  useFetch([[/quoteSummary/, () => ({ status: 500 })]]);
  const missing = (await call('/api/company/TEST')).body;
  assert.equal(missing.analystConsensus, null);
  assert.ok(missing.warnings.includes('Analyst price targets unavailable'));
  assert.deepEqual(missing.analystConsensusMeta, {
    status: 'unavailable', source: 'none',
    checkedAt: new Date(missing.analystConsensusMeta.checkedAt).toISOString()
  });

  process.env.ALPHA_VANTAGE_API_KEY = 'k';
  useFetch([
    [/quoteSummary/, () => ({ status: 500 })],
    [/OVERVIEW/, () => ({ body: { Name: 'Test Co', AnalystTargetPrice: '57.5' } })],
    [/alphavantage/, () => ({ body: {} })]
  ]);
  const { body } = await call('/api/company/TEST');
  assert.deepEqual(body.analystConsensus, {
    mean: 57.5, median: null, high: null, low: null, analystCount: null, currency: 'USD', source: 'alpha-vantage',
    asOf: body.cache.profile.fetchedAt, recommendation: null, estimates: null
  });
  assert.deepEqual(body.analystConsensusMeta, {
    status: 'available', source: 'alpha-vantage', checkedAt: body.analystConsensus.asOf
  });
});

for (const [variable, provider, host] of [
  ['GROQ_API_KEY', 'groq', 'api.groq.com'],
  ['GEMINI_API_KEY', 'gemini', 'generativelanguage.googleapis.com'],
  ['OPENROUTER_API_KEY', 'openrouter', 'openrouter.ai']
]) {
  test(`${provider} answers structured tasks and raw messages`, async () => {
    process.env[variable] = 'free-key';
    useFetch([[/chat\/completions/, chatReply(`\`\`\`json\n${JSON.stringify(memo)}\n\`\`\``)]]);
    const task = (await call('/api/ai-analysis', { task: 'memo', ticker: 'TEST', model: 'claude-x' })).body;
    assert.deepEqual([task.provider, task.model, task.fallback], [provider, 'free-model', undefined]);
    assert.deepEqual(task.result, memo);
    const sent = fetch.calls.at(-1);
    assert.equal(new URL(sent.url).host, host);
    assert.equal(sent.options.headers.Authorization, 'Bearer free-key');
    assert.notEqual(JSON.parse(sent.options.body).model, 'claude-x');

    const raw = await call('/api/ai-analysis', {
      model: 'claude-x', max_tokens: 1000, system: 'sys', messages: [{ role: 'user', content: [{ type: 'text', text: 'q' }] }]
    });
    assert.equal(raw.body.provider, provider);
    assert.equal(raw.body.content[0].type, 'text');
    assert.deepEqual(JSON.parse(fetch.calls.at(-1).options.body).messages, [
      { role: 'system', content: 'sys' }, { role: 'user', content: 'q' }
    ]);
  });
}

test('memo prompts ground valuation in optional workspace context on Groq and Anthropic', async () => {
  process.env.GROQ_API_KEY = 'g';
  process.env.ANTHROPIC_API_KEY = 'a';
  useFetch([
    [/api\.groq\.com/, chatReply(JSON.stringify(memo))],
    [/anthropic/, () => ({ body: { content: [{ type: 'tool_use', input: memo }] } })]
  ]);
  const modelContext = {
    impliedPerShare: 40, currentPrice: 50, upsidePct: -20, activeApproaches: ['DCF'], wacc: 9.5,
    terminalGrowth: 2.5, exitMultiple: 12
  };
  for (const provider of ['groq', 'anthropic']) {
    process.env.AI_PROVIDER = provider;
    const { status, body } = await call('/api/ai-analysis', {
      task: 'memo', ticker: 'TEST', modelContext: { ...modelContext, ignored: 'unrelated input' }
    });
    assert.equal(status, 200);
    assert.equal(body.provider, provider);
    const prompt = JSON.parse(fetch.calls.at(-1).options.body).messages.at(-1).content;
    const [before, context] = prompt.split('Workspace model context (JSON):\n');
    assert.deepEqual(JSON.parse(context.split('\n')[0]), modelContext);
    assert.match(before, /anchor valuationTakeaway on its model-implied value per share versus its current market price/);
    assert.match(before, /Use "model-implied value", never "price target"/);
    assert.match(before, /Do not give investment advice/);
    assert.match(before, /Quote figures verbatim/);
    assert.match(before, /trailing P\/E \(LTM P\/E for LTM EPS\), never forward P\/E/);
    assert.match(prompt, /Company data \(JSON\)/);
  }

  for (const emptyContext of [undefined, {}, { impliedPerShare: '40', activeApproaches: [null] }]) {
    const { status } = await call('/api/ai-analysis', { task: 'memo', ticker: 'TEST', modelContext: emptyContext });
    assert.equal(status, 200);
    const prompt = JSON.parse(fetch.calls.at(-1).options.body).messages.at(-1).content;
    assert.doesNotMatch(prompt, /Workspace model context \(JSON\)/);
  }
});

test('providers are tried in order, and AI_PROVIDER moves one to the front', async () => {
  process.env.ANTHROPIC_API_KEY = 'a';
  process.env.GROQ_API_KEY = 'g';
  process.env.GEMINI_API_KEY = 'm';
  useFetch([
    [/api\.groq\.com/, () => ({ status: 429, body: { error: { message: 'slow down, check billing' } } })],
    [/generativelanguage/, chatReply(JSON.stringify(memo))],
    [/anthropic/, () => ({ body: { content: [{ type: 'tool_use', input: memo }] } })]
  ]);
  assert.equal((await call('/api/ai-analysis', { task: 'memo', ticker: 'TEST' })).body.provider, 'gemini');
  process.env.AI_PROVIDER = 'anthropic';
  assert.equal((await call('/api/ai-analysis', { task: 'memo', ticker: 'TEST' })).body.provider, 'anthropic');
});

test('memo falls back to a labeled local summary and qa handles unavailable evidence without any key', async () => {
  const { status, body } = await call('/api/ai-analysis', { task: 'memo', ticker: 'TEST' });
  assert.equal(status, 200);
  assert.deepEqual([body.provider, body.fallback], ['local', true]);
  assert.equal(body.fallbackReasons[0].code, 'AI_NOT_CONFIGURED');
  assert.match(body.result.summary, /not AI-generated.*revenue USD 460/);
  assert.match(body.result.summary, /EBIT margin 23\.9%/);
  assert.match(body.result.valuationTakeaway, /USD 60\.00, 20\.0% versus the current price of USD 50\.00/);
  assert.match(body.result.valuationTakeaway, /12 analysts/);
  for (const key of ['bullThesis', 'bearThesis', 'risks']) assert.ok(body.result[key].length);

  const answer = (await call('/api/ai-analysis', { task: 'qa', ticker: 'TEST', question: 'Why?' })).body;
  assert.match(answer.result.answer, /do not contain enough information/);
  assert.equal(answer.result.grounded, false);
  assert.deepEqual(answer.result.citedMetrics, []);
  assert.deepEqual(answer.result.citations, []);
  assert.equal(fetch.calls.filter(c => /anthropic|chat\/completions/.test(c.url)).length, 0);
});

test('the local summary reports why every configured provider failed', async () => {
  process.env.ANTHROPIC_API_KEY = 'a';
  process.env.GROQ_API_KEY = 'g';
  process.env.OPENROUTER_API_KEY = 'o';
  useFetch([
    [/anthropic/, creditError],
    [/api\.groq\.com/, chatReply('{"summary":"incomplete"}')],
    [/openrouter/, url => { throw new Error(`failed ${url} o`); }]
  ]);
  const { body } = await call('/api/ai-analysis', { task: 'memo', ticker: 'TEST' });
  assert.equal(body.provider, 'local');
  assert.deepEqual(body.fallbackReasons.map(r => [r.provider, r.code]), [
    ['groq', 'AI_UPSTREAM_ERROR'], ['openrouter', 'UPSTREAM_ERROR'], ['anthropic', 'AI_BILLING_ERROR']
  ]);
});

test('the local summary copes with missing statements, quote and targets', async () => {
  useFetch([[/companyfacts|fundamentals-timeseries|quoteSummary/, () => ({ status: 500 })]]);
  const { status, body } = await call('/api/ai-analysis', { task: 'memo', ticker: 'TEST' });
  assert.equal(status, 200);
  assert.match(body.result.summary, /financial statements are unavailable/);
  assert.match(body.result.valuationTakeaway, /targets are unavailable/);
  assert.doesNotMatch(JSON.stringify(body.result), /undefined|NaN/);
});

test('a rate-limited Yahoo crumb request is not cached', async () => {
  // Expire the session left by earlier tests
  useFetch([[/quoteSummary/, () => ({ status: 401 })]]);
  await call('/api/company/TEST');
  useFetch([[/quoteSummary/, () => ({ status: 401 })], [/getcrumb/, () => ({ status: 429 })]]);
  assert.equal((await call('/api/company/TEST')).body.analystConsensus, null);
  useFetch();
  assert.equal((await call('/api/company/TEST')).body.analystConsensus.mean, 60);
});

test('inconsistent scenarios from a free provider are rejected', async () => {
  process.env.GROQ_API_KEY = 'g';
  const scenario = (probability, overrides) => ({
    revenueGrowth: [1, 2, 3, 4, 5], ebitdaMargin: 20, wacc: 9, terminalGrowth: 2, exitMultiple: 10,
    probability, rationale: 'r', ...overrides
  });
  const status = async (bull, base, bear) => {
    useFetch([[/chat\/completions/, chatReply(JSON.stringify({ bull, base, bear }))]]);
    return (await call('/api/ai-analysis', { task: 'scenarios', ticker: 'TEST' })).status;
  };
  assert.equal(await status(scenario(0.25), scenario(0.5), scenario(0.25)), 200);
  assert.equal(await status(scenario(0.5), scenario(0.5), scenario(0.5)), 502);
  assert.equal(await status(scenario(1.2), scenario(-0.2), scenario(0)), 502);
  assert.equal(await status(scenario(0.25, { terminalGrowth: 9 }), scenario(0.5), scenario(0.25)), 502);
});

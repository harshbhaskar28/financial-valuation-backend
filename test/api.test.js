const test = require('node:test');
const assert = require('node:assert');

delete process.env.ALPHA_VANTAGE_API_KEY;
delete process.env.ANTHROPIC_API_KEY;
delete process.env.CACHE_DIR;

const app = require('../server');
const { setFetch } = require('../src/http');
const { cache } = require('../src/cache');
const { fakeFetch } = require('./fixtures');

// dotenv may have loaded a developer's real keys when the app was required
delete process.env.ALPHA_VANTAGE_API_KEY;
delete process.env.ANTHROPIC_API_KEY;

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
  delete process.env.ANTHROPIC_API_KEY;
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
  for (const body of [{ task: 'memo', ticker: 'TEST' }, { messages: [] }]) {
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
  useFetch([[/anthropic/, () => ({ body: { content: [{ type: 'tool_use', input: { answer: 'yes', citedMetrics: [] } }] } })]]);
  const { body } = await call('/api/ai-analysis', { task: 'qa', ticker: 'test', question: 'Growing?' });
  assert.deepEqual(body.result, { answer: 'yes', citedMetrics: [] });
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
    for (const request of [{ task: 'memo', ticker: 'TEST' }, { messages: [] }]) {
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

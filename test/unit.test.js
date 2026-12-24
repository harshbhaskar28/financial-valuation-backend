const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { TtlCache } = require('../src/cache');
const { buildPeriod, computeLtm } = require('../src/statements');
const { parseCompanyFacts } = require('../src/providers/sec');
const { parseTimeseries, computeBeta } = require('../src/providers/yahoo');
const { mapReport } = require('../src/providers/alphaVantage');
const { parseTreasuryCsv } = require('../src/macro');
const { buildQuote } = require('../src/company');
const { companyFacts } = require('./fixtures');

const now = Date.parse('2026-03-01');

test('cache serves hits until the TTL expires', async () => {
  let time = 0;
  let loads = 0;
  const cache = new TtlCache({ now: () => time });
  const load = async () => ++loads;
  assert.equal((await cache.wrap('k', 100, load)).meta.hit, false);
  const hit = await cache.wrap('k', 100, load);
  assert.deepEqual([hit.value, hit.meta.hit], [1, true]);
  time = 101;
  assert.equal((await cache.wrap('k', 100, load)).value, 2);
});

test('cache coalesces concurrent misses and serves stale data on failure', async () => {
  let time = 0;
  let loads = 0;
  const cache = new TtlCache({ now: () => time });
  const load = async () => ++loads;
  await Promise.all([cache.wrap('k', 10, load), cache.wrap('k', 10, load)]);
  assert.equal(loads, 1);
  time = 11;
  const stale = await cache.wrap('k', 10, async () => { throw new Error('down'); });
  assert.deepEqual([stale.value, stale.meta.stale], [1, true]);
  await assert.rejects(cache.wrap('other', 10, async () => { throw new Error('down'); }), /down/);
});

test('cache persists to disk and evicts the oldest entry', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cache-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  await new TtlCache({ dir }).wrap('k', 10000, async () => 'saved');
  const reloaded = await new TtlCache({ dir }).wrap('k', 10000, async () => 'reloaded');
  assert.equal(reloaded.value, 'saved');

  const small = new TtlCache({ maxEntries: 1 });
  await small.wrap('a', 1000, async () => 1);
  await small.wrap('b', 1000, async () => 2);
  assert.deepEqual([...small.entries.keys()], ['b']);
});

test('SEC facts derive Q4 and discrete quarterly cash flow', () => {
  const { annual, quarterly } = parseCompanyFacts(companyFacts(), { now });
  assert.equal(annual[0].incomeStatement.revenue, 460);
  assert.equal(annual[0].incomeStatement.ebitda, 130);
  assert.deepEqual(quarterly.map(q => q.incomeStatement.revenue), [130, 120, 110, 100]);
  assert.deepEqual(quarterly.map(q => q.cashFlow.operatingCashFlow), [36, 34, 32, 30]);
  assert.equal(quarterly[0].cashFlow.freeCashFlow, 28);
  assert.equal(quarterly[0].balanceSheet.totalDebt, 195);
  assert.equal(quarterly[0].incomeStatement.sellingGeneralAndAdministrativeExpenses, 10);
  assert.equal(quarterly[0].incomeStatement.eps, 0.24);
});

test('SEC bank facts map to annual, quarterly and LTM statements', () => {
  const facts = companyFacts();
  const gaap = facts.facts['us-gaap'];
  const scale = (concept, factor) => ({
    units: { USD: concept.units.USD.map(fact => ({ ...fact, val: fact.val * factor })) }
  });
  const income = [
    ['netInterestIncome', 'InterestIncomeExpenseNet', 7],
    ['noninterestIncome', 'NoninterestIncome', 3],
    ['noninterestExpense', 'NoninterestExpense', 6],
    ['provisionForCreditLosses', 'ProvisionForLoanLeaseAndOtherLosses', 2],
    ['netIncomeToCommon', 'NetIncomeLossAvailableToCommonStockholdersBasic', 1]
  ];
  const balance = [
    ['goodwill', 'Goodwill', 2],
    ['intangibleAssets', 'IntangibleAssetsNetExcludingGoodwill', 1],
    ['deposits', 'Deposits', 11],
    ['preferredStock', 'PreferredStockValueOutstanding', 3]
  ];
  for (const [, tag, factor] of income) gaap[tag] = scale(gaap.Revenues, factor);
  for (const [, tag, factor] of balance) gaap[tag] = scale(gaap.CashAndCashEquivalentsAtCarryingValue, factor);
  gaap.PreferredStockIncludingAdditionalPaidInCapitalNetOfDiscount = gaap.PreferredStockValueOutstanding;
  gaap.PreferredStockValueOutstanding = {
    units: { USD: gaap.PreferredStockValueOutstanding.units.USD.filter(fact => fact.end !== '2025-12-31') }
  };

  const { annual, quarterly } = parseCompanyFacts(facts, { now });
  const ltm = computeLtm(quarterly, annual);
  for (const [field, , factor] of income) {
    assert.equal(annual[0].incomeStatement[field], 460 * factor, field);
    assert.equal(quarterly[0].incomeStatement[field], 130 * factor, field);
    assert.equal(ltm.incomeStatement[field], 460 * factor, field);
  }
  for (const [field, , factor] of balance) {
    assert.equal(annual[0].balanceSheet[field], 55 * factor, field);
    assert.equal(quarterly[1].balanceSheet[field], 50 * factor, field);
    assert.equal(ltm.balanceSheet[field], 55 * factor, field);
  }
});

test('unreported bank facts remain null and LTM does not sum incomplete flows', () => {
  const facts = companyFacts();
  const gaap = facts.facts['us-gaap'];
  gaap.NetInterestIncome = {
    units: { USD: gaap.Revenues.units.USD.filter(fact => fact.end !== '2025-06-30') }
  };
  const { annual, quarterly } = parseCompanyFacts(facts, { now });
  assert.equal(annual[0].incomeStatement.netInterestIncome, 460);
  assert.equal(quarterly[2].incomeStatement.netInterestIncome, null);
  const ltm = computeLtm(quarterly, annual);
  assert.equal(ltm.incomeStatement.netInterestIncome, null);
  assert.equal(ltm.incomeStatement.netIncomeToCommon, null);
  assert.equal(ltm.balanceSheet.intangibleAssets, null);
  assert.equal(ltm.balanceSheet.deposits, null);
});

test('LTM sums flows and takes the latest balance sheet', () => {
  const ltm = computeLtm(parseCompanyFacts(companyFacts(), { now }).quarterly);
  assert.equal(ltm.period, 'LTM');
  assert.equal(ltm.incomeStatement.revenue, 460);
  assert.equal(ltm.incomeStatement.eps.toFixed(2), '0.78');
  assert.equal(ltm.incomeStatement.dilutedShares, 100);
  assert.equal(ltm.cashFlow.operatingCashFlow, 132);
  assert.equal(ltm.balanceSheet.cashAndCashEquivalents, 55);
});

test('LTM needs four consecutive quarters', () => {
  const { quarterly } = parseCompanyFacts(companyFacts(), { now });
  assert.equal(computeLtm(quarterly.slice(0, 3)), null);
  const gapped = [...quarterly.slice(0, 3), { ...quarterly[3], date: '2024-03-31' }];
  assert.equal(computeLtm(gapped), null);
});

test('SEC share data is restated for splits after the filing', () => {
  const { annual } = parseCompanyFacts(companyFacts(), { now, splits: [{ date: '2026-02-01', ratio: 10 }] });
  assert.equal(annual[0].incomeStatement.dilutedShares, 1000);
  assert.equal(annual[0].incomeStatement.eps, 0.078);
});

test('stale or non-US-GAAP SEC data is rejected', () => {
  assert.equal(parseCompanyFacts(companyFacts(), { now: Date.parse('2030-01-01') }), null);
  assert.equal(parseCompanyFacts({ facts: {} }), null);
});

test('missing values stay null', () => {
  const period = buildPeriod('2025-12-31', 'FY', { revenue: 10 });
  assert.equal(period.incomeStatement.ebit, null);
  assert.equal(period.balanceSheet.totalDebt, null);
  assert.equal(period.cashFlow.freeCashFlow, null);
});

test('Alpha Vantage SG&A maps from sellingGeneralAndAdministrative', () => {
  const raw = mapReport({ sellingGeneralAndAdministrative: '7', sellingAndMarketingExpenses: '99', operatingIncome: 'None' });
  assert.equal(raw.sellingGeneralAndAdministrativeExpenses, 7);
  assert.equal(raw.ebit, null);
});

test('Yahoo time series normalizes signs and short-term investments', () => {
  const series = (type, raw) => ({ meta: { type: [type] }, [type]: [{ asOfDate: '2025-12-31', currencyCode: 'TWD', reportedValue: { raw } }] });
  const { periods, currency } = parseTimeseries([
    series('annualOperatingRevenue', 100),
    series('annualCapitalExpenditure', -10),
    series('annualOperatingCashFlow', 30),
    series('annualCashAndCashEquivalents', 5),
    series('annualCashCashEquivalentsAndShortTermInvestments', 8)
  ], 'annual');
  assert.equal(currency, 'TWD');
  assert.equal(periods[0].incomeStatement.revenue, 100);
  assert.equal(periods[0].cashFlow.freeCashFlow, 20);
  assert.equal(periods[0].balanceSheet.shortTermInvestments, 3);
});

test('beta is the regression slope against the market', () => {
  const months = Array.from({ length: 30 }, (_, i) => [`m${i}`, i % 2 ? 0.02 : -0.01]);
  assert.equal(computeBeta(new Map(months.map(([m, r]) => [m, r * 1.5])), new Map(months)), 1.5);
  assert.equal(computeBeta(new Map(months.slice(0, 5)), new Map(months)), null);
});

test('Treasury CSV picks the newest 10 year yield', () => {
  const result = parseTreasuryCsv('Date,"10 Yr"\n01/02/2026,4.10\n02/02/2026,4.40');
  assert.deepEqual([result.tenYearTreasuryYield, result.riskFreeRate, result.asOf], [4.4, 0.044, '2026-02-02']);
  assert.equal(parseTreasuryCsv('Date,"2 Yr"\n01/02/2026,4.10'), null);
});

test('market values are withheld when they would be wrong', () => {
  const quote = { price: 10, currency: 'USD' };
  const financials = (extra = {}) => ({
    currency: 'USD',
    sharesOutstanding: { value: 100 },
    quarterly: [{ incomeStatement: { dilutedShares: 100 }, balanceSheet: { totalDebt: 50, cashAndCashEquivalents: 20 } }],
    ...extra
  });
  assert.equal(buildQuote(quote, null, financials()).enterpriseValue, 1030);
  assert.equal(buildQuote(quote, { industry: 'Banks - Diversified' }, financials()).enterpriseValue, null);
  assert.equal(buildQuote(quote, null, financials({ currency: 'TWD' })).marketCap, null);
  const noDiluted = financials({ quarterly: [{ incomeStatement: { dilutedShares: null }, balanceSheet: {} }] });
  assert.equal(buildQuote(quote, null, noDiluted).marketCap, null);
  const otherClass = financials({ annual: [{ incomeStatement: { netIncome: 5000 }, balanceSheet: {} }] });
  assert.equal(buildQuote(quote, null, otherClass).sharesOutstanding, null);
});

test('Alpha Vantage reported total debt wins over a component sum', () => {
  assert.equal(mapReport({}, { longTermDebt: '80', shortLongTermDebtTotal: '100' }).totalDebt, 100);
  assert.equal(mapReport({}, { shortTermDebt: '20', longTermDebt: '80', shortLongTermDebtTotal: 'None' }).totalDebt, 100);
});

test('EPS is only derived from period-average diluted shares', () => {
  const eps = extra => buildPeriod('2025-12-31', 'FY', { netIncome: 100, dilutedShares: 50, ...extra }).incomeStatement.eps;
  assert.equal(eps(), null);
  assert.equal(eps({ sharesArePeriodAverage: true }), 2);
  assert.equal(mapReport({ netIncome: '100' }, { commonStockSharesOutstanding: '50' }).sharesArePeriodAverage, undefined);
});

test('LTM EPS needs all four trailing quarters', () => {
  const period = (date, eps) => buildPeriod(date, 'Q', { eps, netIncome: 1 });
  const quarters = fourth => [
    period('2026-03-31', 3), period('2025-12-31', fourth), period('2025-09-30', 2),
    period('2025-06-30', 2), period('2025-03-31', 1)
  ];
  assert.equal(computeLtm(quarters(1)).incomeStatement.eps, 8);
  assert.equal(computeLtm(quarters(null)).incomeStatement.eps, null);
});

test('a Q4 with only a full-year share average gets no derived EPS', () => {
  const facts = companyFacts();
  const shares = facts.facts['us-gaap'].WeightedAverageNumberOfDilutedSharesOutstanding.units.shares;
  shares.splice(shares.findIndex(f => f.start === '2025-10-01'), 1);
  shares.find(f => f.form === '10-K').end = '2025-12-31';
  const { quarterly } = parseCompanyFacts(facts, { now });
  assert.equal(quarterly[0].incomeStatement.eps, null);
  assert.equal(computeLtm(quarterly).incomeStatement.eps, null);
});

test('reported EBIT is preferred over operating income', () => {
  assert.equal(mapReport({ ebit: '12', operatingIncome: '10' }).ebit, 12);
  assert.equal(mapReport({ ebit: 'None', operatingIncome: '10' }).ebit, 10);
  const series = (type, raw) => ({ meta: { type: [type] }, [type]: [{ asOfDate: '2025-12-31', reportedValue: { raw } }] });
  const ebit = list => parseTimeseries(list, 'annual').periods[0].incomeStatement.ebit;
  assert.equal(ebit([series('annualOperatingIncome', 10), series('annualEBIT', 12)]), 12);
  assert.equal(ebit([series('annualOperatingIncome', 10)]), 10);
});

test('EBIT is not derived from interest expense alone', () => {
  const ebit = extra => buildPeriod('2025-12-31', 'FY', { costOfRevenue: 5, interestExpense: 3, ...extra }).incomeStatement.ebit;
  assert.equal(ebit(), null);
  assert.equal(ebit({ incomeBeforeTax: 10 }), 13);
});

test('minority interest is deducted once when deriving liabilities', () => {
  const liabilities = equityTags => {
    const facts = companyFacts();
    const gaap = facts.facts['us-gaap'];
    const instant = val => ({ units: { USD: [{ end: '2025-12-31', val, form: '10-K', filed: '2026-02-01' }] } });
    delete gaap.StockholdersEquity;
    gaap.LiabilitiesAndStockholdersEquity = instant(1000);
    gaap.MinorityInterest = instant(50);
    for (const [tag, val] of Object.entries(equityTags)) gaap[tag] = instant(val);
    return parseCompanyFacts(facts, { now }).annual[0].balanceSheet.totalLiabilities;
  };
  assert.equal(liabilities({ StockholdersEquityIncludingPortionAttributableToNoncontrollingInterest: 400 }), 600);
  assert.equal(liabilities({ StockholdersEquity: 350 }), 600);
});

test('LTM EPS uses the annual figure only when both end on the same date', () => {
  const period = (date, eps) => buildPeriod(date, 'Q', { eps, netIncome: 1 });
  const quarters = [
    period('2025-12-31', null), period('2025-09-30', 2), period('2025-06-30', 2), period('2025-03-31', 1)
  ];
  const eps = annual => computeLtm(quarters, annual).incomeStatement.eps;
  assert.equal(eps([period('2025-12-31', 7)]), 7);
  assert.equal(eps([period('2025-12-31', null)]), null);
  assert.equal(eps([period('2024-12-31', 7)]), null);
});

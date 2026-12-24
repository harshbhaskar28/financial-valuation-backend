const { getJson, getText, fetchRaw } = require('../http');
const { buildPeriod } = require('../statements');

const BASE = 'https://query1.finance.yahoo.com';
const options = { headers: { 'User-Agent': 'Mozilla/5.0' } };
const symbolFor = ticker => encodeURIComponent(ticker.replace(/\.([AB])$/, '-$1'));

async function chart(ticker, query) {
  const data = await getJson(`${BASE}/v8/finance/chart/${symbolFor(ticker)}?${query}`, options);
  return data?.chart?.result?.[0] || null;
}

async function getQuote(ticker) {
  const result = await chart(ticker, 'range=1d&interval=1d');
  const meta = result?.meta;
  if (!meta?.regularMarketPrice) return null;
  const previousClose = meta.chartPreviousClose ?? meta.previousClose ?? null;
  return {
    price: meta.regularMarketPrice,
    previousClose,
    change: previousClose ? meta.regularMarketPrice - previousClose : null,
    changePercent: previousClose ? (meta.regularMarketPrice / previousClose - 1) * 100 : null,
    currency: meta.currency || null,
    asOf: meta.regularMarketTime ? new Date(meta.regularMarketTime * 1000).toISOString() : null,
    fiftyTwoWeekHigh: meta.fiftyTwoWeekHigh ?? null,
    fiftyTwoWeekLow: meta.fiftyTwoWeekLow ?? null,
    name: meta.longName || meta.shortName || null,
    exchange: meta.fullExchangeName || meta.exchangeName || null,
    source: 'yahoo'
  };
}

const monthlyReturns = result => {
  const closes = result?.indicators?.adjclose?.[0]?.adjclose || [];
  const returns = new Map();
  for (let i = 1; i < closes.length; i++) {
    if (closes[i] > 0 && closes[i - 1] > 0) {
      returns.set(new Date(result.timestamp[i] * 1000).toISOString().slice(0, 7), closes[i] / closes[i - 1] - 1);
    }
  }
  return returns;
};

// Slope of monthly stock returns against monthly market returns
function computeBeta(stock, market) {
  const pairs = [...stock].filter(([month]) => market.has(month)).map(([month, r]) => [r, market.get(month)]);
  if (pairs.length < 24) return null;
  const mean = i => pairs.reduce((sum, p) => sum + p[i], 0) / pairs.length;
  const [stockMean, marketMean] = [mean(0), mean(1)];
  let covariance = 0;
  let variance = 0;
  for (const [s, m] of pairs) {
    covariance += (s - stockMean) * (m - marketMean);
    variance += (m - marketMean) ** 2;
  }
  return variance ? Math.round((covariance / variance) * 1000) / 1000 : null;
}

async function getBeta(ticker) {
  const query = 'range=5y&interval=1mo';
  const [stock, market] = await Promise.all([chart(ticker, query), chart('^GSPC', query)]);
  return computeBeta(monthlyReturns(stock), monthlyReturns(market));
}

async function getSplits(ticker) {
  const result = await chart(ticker, 'range=15y&interval=3mo&events=split');
  return Object.values(result?.events?.splits || {})
    .filter(s => s.numerator > 0 && s.denominator > 0)
    .map(s => ({ date: new Date(s.date * 1000).toISOString().slice(0, 10), ratio: s.numerator / s.denominator }));
}

async function search(query, limit = 10) {
  const data = await getJson(`${BASE}/v1/finance/search?q=${encodeURIComponent(query)}&quotesCount=${limit}&newsCount=0`, options);
  return (data?.quotes || [])
    .filter(q => q.symbol && ['EQUITY', 'ETF'].includes(q.quoteType))
    .map(q => ({
      symbol: q.symbol,
      name: q.longname || q.shortname || q.symbol,
      exchange: q.exchDisp || q.exchange || null,
      type: q.quoteType,
      sector: q.sector || null,
      industry: q.industry || null
    }));
}

async function getRecommended(ticker) {
  const data = await getJson(`${BASE}/v6/finance/recommendationsbysymbol/${symbolFor(ticker)}`, options);
  return (data?.finance?.result?.[0]?.recommendedSymbols || []).map(r => r.symbol);
}

// quoteSummary rejects requests without a session cookie and the matching crumb
let session = null;

async function openSession() {
  // fc.yahoo.com answers 404 but still sets the cookie
  const response = await fetchRaw('https://fc.yahoo.com', { ...options, timeout: 10000 });
  const cookie = response.headers?.get('set-cookie')?.split(';')[0];
  if (!cookie) throw new Error('Yahoo did not set a session cookie');
  const headers = { ...options.headers, Cookie: cookie };
  const crumb = (await getText(`${BASE}/v1/test/getcrumb`, { headers })).trim();
  return { headers, crumb };
}

async function quoteSummary(ticker, module) {
  for (let attempt = 0; ; attempt++) {
    // A failed handshake must not stay cached
    const current = session ??= openSession().catch(error => {
      session = null;
      throw error;
    });
    try {
      const { headers, crumb } = await current;
      const data = await getJson(
        `${BASE}/v10/finance/quoteSummary/${symbolFor(ticker)}?modules=${module}&crumb=${encodeURIComponent(crumb)}`,
        { headers }
      );
      return data?.quoteSummary?.result?.[0]?.[module] || null;
    } catch (error) {
      if (error.status === 404 || error.status === 429) throw error;
      // The crumb may have expired
      if (session === current) session = null;
      if (attempt) throw error;
    }
  }
}

async function getAnalystTargets(ticker) {
  const data = await quoteSummary(ticker, 'financialData');
  const mean = data?.targetMeanPrice?.raw;
  if (!mean) return null;
  return {
    mean,
    median: data.targetMedianPrice?.raw ?? null,
    high: data.targetHighPrice?.raw ?? null,
    low: data.targetLowPrice?.raw ?? null,
    analystCount: data.numberOfAnalystOpinions?.raw ?? null
  };
}

const FIELDS = {
  revenue: ['TotalRevenue', 'OperatingRevenue'],
  costOfRevenue: ['CostOfRevenue'],
  grossProfit: ['GrossProfit'],
  researchAndDevelopmentExpenses: ['ResearchAndDevelopment'],
  sellingGeneralAndAdministrativeExpenses: ['SellingGeneralAndAdministration'],
  operatingExpenses: ['OperatingExpense'],
  ebit: ['EBIT', 'OperatingIncome'],
  ebitda: ['EBITDA'],
  depreciationAndAmortization: ['DepreciationAndAmortization', 'ReconciledDepreciation'],
  interestExpense: ['InterestExpense'],
  incomeBeforeTax: ['PretaxIncome'],
  incomeTaxExpense: ['TaxProvision'],
  netIncome: ['NetIncome'],
  eps: ['DilutedEPS'],
  dilutedShares: ['DilutedAverageShares', 'OrdinarySharesNumber'],
  cashAndCashEquivalents: ['CashAndCashEquivalents'],
  cashAndInvestments: ['CashCashEquivalentsAndShortTermInvestments'],
  accountsReceivable: ['AccountsReceivable'],
  inventory: ['Inventory'],
  totalCurrentAssets: ['CurrentAssets'],
  totalAssets: ['TotalAssets'],
  accountsPayable: ['AccountsPayable'],
  shortTermDebt: ['CurrentDebt'],
  longTermDebt: ['LongTermDebt'],
  totalDebt: ['TotalDebt'],
  totalCurrentLiabilities: ['CurrentLiabilities'],
  totalLiabilities: ['TotalLiabilitiesNetMinorityInterest'],
  preferredStock: ['PreferredStock'],
  minorityInterest: ['MinorityInterest'],
  totalEquity: ['StockholdersEquity'],
  operatingCashFlow: ['OperatingCashFlow'],
  capitalExpenditure: ['CapitalExpenditure'],
  stockBasedCompensation: ['StockBasedCompensation'],
  dividendsPaid: ['CashDividendsPaid'],
  shareRepurchases: ['RepurchaseOfCapitalStock']
};

const OUTFLOWS = ['dividendsPaid', 'shareRepurchases'];

function parseTimeseries(results, prefix) {
  const values = new Map();
  let currency = null;
  for (const series of results) {
    const type = series.meta?.type?.[0];
    if (!type?.startsWith(prefix)) continue;
    for (const point of series[type] || []) {
      if (!point) continue;
      if (!values.has(point.asOfDate)) values.set(point.asOfDate, {});
      values.get(point.asOfDate)[type.slice(prefix.length)] = point.reportedValue?.raw;
      currency = point.currencyCode || currency;
    }
  }
  const periods = [...values.keys()].sort().reverse().map(date => {
    const row = values.get(date);
    const raw = {};
    for (const [field, keys] of Object.entries(FIELDS)) {
      raw[field] = keys.map(k => row[k]).find(v => v !== undefined) ?? null;
    }
    raw.sharesArePeriodAverage = row.DilutedAverageShares !== undefined;
    for (const field of OUTFLOWS) {
      if (raw[field] !== null) raw[field] = Math.abs(raw[field]);
    }
    if (raw.cashAndInvestments !== null && raw.cashAndCashEquivalents !== null) {
      raw.shortTermInvestments = raw.cashAndInvestments - raw.cashAndCashEquivalents;
    }
    return buildPeriod(date, prefix === 'annual' ? 'FY' : 'Q', raw);
  });
  return { periods, currency };
}

async function getFinancials(ticker) {
  const names = [...new Set(Object.values(FIELDS).flat())];
  const types = ['annual', 'quarterly'].flatMap(prefix => names.map(n => prefix + n));
  const data = await getJson(
    `${BASE}/ws/fundamentals-timeseries/v1/finance/timeseries/${symbolFor(ticker)}?type=${types.join(',')}&period1=946684800&period2=${Math.floor(Date.now() / 1000)}`,
    options
  );
  const results = data?.timeseries?.result || [];
  const annual = parseTimeseries(results, 'annual');
  if (!annual.periods.length) return null;
  return {
    source: 'yahoo',
    currency: annual.currency,
    annual: annual.periods,
    quarterly: parseTimeseries(results, 'quarterly').periods
  };
}

module.exports = { getAnalystTargets, getQuote, getBeta, computeBeta, getSplits, search, getRecommended, getFinancials, parseTimeseries };

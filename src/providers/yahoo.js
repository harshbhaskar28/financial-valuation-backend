const { getJson, getText, fetchRaw } = require('../http');
const { buildPeriod, isNumber } = require('../statements');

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
const sessions = new Map();
const summaryHosts = [BASE, 'https://query2.finance.yahoo.com'];
const consensusOptions = { ...options, timeout: 3000, size: 2 * 1024 * 1024 };
const modules = 'financialData,recommendationTrend,earningsTrend';

class InvalidSession extends Error {}

async function openSession(host) {
  // fc.yahoo.com answers 404 but still sets the cookie
  const response = await fetchRaw('https://fc.yahoo.com', consensusOptions);
  const cookie = response.headers?.get('set-cookie')?.split(';')[0];
  if (!cookie) throw new InvalidSession();
  const headers = { ...options.headers, Cookie: cookie };
  const reply = await fetchRaw(`${host}/v1/test/getcrumb`, { ...consensusOptions, headers });
  if (reply.status === 401 || reply.status === 403) throw new InvalidSession();
  if (!reply.ok) throw new Error('Yahoo crumb request failed');
  const crumb = (await reply.text()).trim();
  if (!/^[\w./+=-]+$/.test(crumb)) throw new InvalidSession();
  return { headers, crumb };
}

async function quoteSummary(host, ticker) {
  for (let attempt = 0; attempt < 2; attempt++) {
    let current = sessions.get(host);
    if (!current) {
      current = openSession(host);
      sessions.set(host, current);
    }
    let connected = false;
    try {
      const { headers, crumb } = await current;
      connected = true;
      const response = await fetchRaw(
        `${host}/v10/finance/quoteSummary/${symbolFor(ticker)}?modules=${modules}&crumb=${encodeURIComponent(crumb)}`,
        { ...consensusOptions, headers }
      );
      if (response.status === 401 || response.status === 403) throw new InvalidSession();
      if (!response.ok) return null;
      const data = await response.json();
      if (['Unauthorized', 'Forbidden'].includes(data?.quoteSummary?.error?.code ?? data?.finance?.error?.code)) {
        throw new InvalidSession();
      }
      return parseQuoteSummary(data);
    } catch (error) {
      const retry = error instanceof InvalidSession;
      if ((!connected || retry) && sessions.get(host) === current) sessions.delete(host);
      if (!retry) return null;
    }
  }
  return null;
}

const finite = value => isNumber(value) ? value : null;
const positive = value => isNumber(value) && value > 0 ? value : null;
const count = value => Number.isInteger(value) && value >= 0 ? value : null;
const ratingKeys = ['strongBuy', 'buy', 'hold', 'sell', 'strongSell'];
const asArray = value => Array.isArray(value) ? value : [];
const hasValues = value => Object.values(value).some(field => field !== null);

function recommendation(key, mean, trend) {
  const counts = Object.fromEntries(ratingKeys.map(rating => [rating, count(trend?.[rating])]));
  return key !== null || mean !== null || hasValues(counts) ? { key, mean, counts } : null;
}

const currencyCode = value => typeof value === 'string' && /^[A-Z]{3}$/.test(value) ? value : null;

function estimate(data, providerCurrency, fallbackCurrency) {
  const currency = currencyCode(providerCurrency) ?? currencyCode(data?.currency)
    ?? currencyCode(data?.estimateCurrency) ?? fallbackCurrency;
  return {
    avg: finite(data?.avg?.raw),
    low: finite(data?.low?.raw),
    high: finite(data?.high?.raw),
    analystCount: count(data?.numberOfAnalysts?.raw),
    ...(currency ? { currency } : {})
  };
}

function annualEstimate(earningsTrend, period, financialCurrency) {
  const entry = asArray(earningsTrend?.trend).find(row => row?.period === period);
  if (!entry) return null;
  const currency = currencyCode(entry.estimateCurrency) ?? currencyCode(earningsTrend.estimateCurrency)
    ?? currencyCode(financialCurrency);
  const eps = estimate(entry.earningsEstimate, entry.earningsEstimate?.earningsCurrency, currency);
  const revenue = estimate(entry.revenueEstimate, entry.revenueEstimate?.revenueCurrency, currency);
  return [...Object.values(eps), ...Object.values(revenue)].some(isNumber)
    ? { period, endDate: entry.endDate ?? null, eps, revenue }
    : null;
}

function parseQuoteSummary(payload) {
  const data = payload?.quoteSummary?.result?.[0];
  const financial = data?.financialData;
  const mean = positive(financial?.targetMeanPrice?.raw);
  const median = positive(financial?.targetMedianPrice?.raw);
  const currentYear = annualEstimate(data?.earningsTrend, '0y', financial?.financialCurrency);
  const nextYear = annualEstimate(data?.earningsTrend, '+1y', financial?.financialCurrency);
  if (mean === null && median === null && !currentYear && !nextYear) return null;
  return {
    mean,
    median,
    high: positive(financial?.targetHighPrice?.raw),
    low: positive(financial?.targetLowPrice?.raw),
    analystCount: count(financial?.numberOfAnalystOpinions?.raw),
    source: 'yahoo',
    recommendation: recommendation(
      typeof financial?.recommendationKey === 'string' ? financial.recommendationKey : null,
      finite(financial?.recommendationMean?.raw),
      asArray(data?.recommendationTrend?.trend).find(row => row?.period === '0m')
    ),
    estimates: currentYear || nextYear ? { currentYear, nextYear } : null
  };
}

function parseAnalysisPage(html) {
  for (const [, attrs, body] of (typeof html === 'string' ? html : '').matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)) {
    if (!/\stype\s*=\s*(["'])application\/json\1/i.test(attrs)
      || !/\sdata-url\s*=\s*(["'])[^"']*\/quoteSummary\//i.test(attrs)) continue;
    try {
      const data = parseQuoteSummary(JSON.parse(JSON.parse(body).body));
      if (data) return data;
    } catch {
      continue;
    }
  }
  return null;
}

function parseFinviz(html) {
  const labels = new Set(['Target Price', 'Recom', 'EPS next Y']);
  const values = new Map();
  const text = cell => cell.replace(/<[^>]*>/g, '').replace(/&minus;|−/g, '-').trim();
  for (const [, row] of (typeof html === 'string' ? html : '').matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr\s*>/gi)) {
    const cells = Array.from(row.matchAll(/<td\b[^>]*>([\s\S]*?)<\/td\s*>/gi), ([, cell]) => text(cell));
    for (let index = 0; index < cells.length - 1; index++) {
      const label = cells[index];
      const value = cells[index + 1].replace(/,/g, '');
      if (labels.has(label) && !values.has(label) && /^-?\d+(?:\.\d+)?$/.test(value)) {
        values.set(label, Number(value));
      }
    }
  }
  const mean = positive(values.get('Target Price'));
  const eps = finite(values.get('EPS next Y'));
  if (mean === null && eps === null) return null;
  return {
    mean,
    median: null,
    high: null,
    low: null,
    analystCount: null,
    source: 'finviz',
    recommendation: recommendation(null, positive(values.get('Recom'))),
    estimates: eps === null ? null : {
      currentYear: null,
      nextYear: { period: '+1y', endDate: null, eps: { ...estimate(), avg: eps }, revenue: estimate() }
    }
  };
}

const finvizQuoteUrl = ticker => `https://finviz.com/quote.ashx?t=${encodeURIComponent(ticker.replace(/\./g, '-'))}`;

async function getAnalystTargets(ticker) {
  for (const host of summaryHosts) {
    const data = await quoteSummary(host, ticker);
    if (data) return data;
  }
  for (const [url, parse] of [
    [`https://finance.yahoo.com/quote/${symbolFor(ticker)}/analysis/`, parseAnalysisPage],
    [finvizQuoteUrl(ticker), parseFinviz]
  ]) {
    const html = await getText(url, consensusOptions).catch(() => null);
    const data = parse(html);
    if (data) return data;
  }
  return null;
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

module.exports = {
  getAnalystTargets, getQuote, getBeta, computeBeta, getSplits, search, getRecommended, getFinancials,
  parseTimeseries, parseQuoteSummary, parseAnalysisPage, parseFinviz, finvizQuoteUrl
};

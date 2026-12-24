const { getJson } = require('../http');
const { ApiError } = require('../errors');
const { buildPeriod, add } = require('../statements');

const configured = () => !!process.env.ALPHA_VANTAGE_API_KEY;

async function query(params) {
  if (!configured()) return null;
  const search = new URLSearchParams({ ...params, apikey: process.env.ALPHA_VANTAGE_API_KEY });
  const data = await getJson(`https://www.alphavantage.co/query?${search}`);
  if (data.Note || data.Information) {
    throw new ApiError(429, 'RATE_LIMITED', 'Alpha Vantage rate limit reached');
  }
  if (data['Error Message']) throw new ApiError(404, 'NOT_FOUND', 'Alpha Vantage has no data for this symbol');
  return data;
}

const num = value => {
  const parsed = parseFloat(value);
  return Number.isFinite(parsed) ? parsed : null;
};

function mapReport(income = {}, balance = {}, cash = {}) {
  return {
    revenue: num(income.totalRevenue),
    costOfRevenue: num(income.costOfRevenue),
    grossProfit: num(income.grossProfit),
    researchAndDevelopmentExpenses: num(income.researchAndDevelopment),
    sellingGeneralAndAdministrativeExpenses: num(income.sellingGeneralAndAdministrative),
    operatingExpenses: num(income.operatingExpenses),
    ebit: num(income.ebit) ?? num(income.operatingIncome),
    ebitda: num(income.ebitda),
    depreciationAndAmortization: num(income.depreciationAndAmortization) ?? num(cash.depreciationDepletionAndAmortization),
    interestExpense: num(income.interestExpense),
    incomeBeforeTax: num(income.incomeBeforeTax),
    incomeTaxExpense: num(income.incomeTaxExpense),
    netIncome: num(income.netIncome),
    dilutedShares: num(balance.commonStockSharesOutstanding),
    cashAndCashEquivalents: num(balance.cashAndCashEquivalentsAtCarryingValue),
    shortTermInvestments: num(balance.shortTermInvestments),
    accountsReceivable: num(balance.currentNetReceivables),
    inventory: num(balance.inventory),
    totalCurrentAssets: num(balance.totalCurrentAssets),
    totalAssets: num(balance.totalAssets),
    accountsPayable: num(balance.currentAccountsPayable),
    shortTermDebt: num(balance.shortTermDebt),
    longTermDebt: num(balance.longTermDebtNoncurrent) ?? num(balance.longTermDebt),
    totalDebt: num(balance.shortLongTermDebtTotal)
      ?? add(num(balance.shortTermDebt), num(balance.longTermDebtNoncurrent) ?? num(balance.longTermDebt)),
    totalCurrentLiabilities: num(balance.totalCurrentLiabilities),
    totalLiabilities: num(balance.totalLiabilities),
    totalEquity: num(balance.totalShareholderEquity),
    operatingCashFlow: num(cash.operatingCashflow),
    capitalExpenditure: num(cash.capitalExpenditures),
    stockBasedCompensation: null,
    dividendsPaid: num(cash.dividendPayout),
    shareRepurchases: num(cash.paymentsForRepurchaseOfCommonStock)
  };
}

function mergeReports(statements, key, period, limit) {
  const [income, balance, cash] = [0, 1, 2].map(i => new Map((statements[i]?.[key] || []).map(r => [r.fiscalDateEnding, r])));
  return [...income.keys()].sort().reverse().slice(0, limit)
    .map(date => buildPeriod(date, period, mapReport(income.get(date), balance.get(date), cash.get(date))));
}

async function getFinancials(symbol) {
  if (!configured()) return null;
  const statements = [];
  let partial = false;
  for (const fn of ['INCOME_STATEMENT', 'BALANCE_SHEET', 'CASH_FLOW']) {
    try {
      statements.push(await query({ function: fn, symbol }));
    } catch (error) {
      if (!statements.length || error.status !== 429) throw error;
      partial = true;
      break;
    }
  }
  const annual = mergeReports(statements, 'annualReports', 'FY', 10);
  if (!annual.length) return null;
  return {
    source: 'alpha-vantage',
    partial,
    currency: statements[0].annualReports[0].reportedCurrency || null,
    annual,
    quarterly: mergeReports(statements, 'quarterlyReports', 'Q', 12)
  };
}

async function getOverview(symbol) {
  const data = await query({ function: 'OVERVIEW', symbol });
  if (!data?.Name) return null;
  return {
    name: data.Name,
    exchange: data.Exchange || null,
    sector: data.Sector || null,
    industry: data.Industry || null,
    description: data.Description || null,
    currency: data.Currency || null,
    marketCap: num(data.MarketCapitalization),
    sharesOutstanding: num(data.SharesOutstanding),
    beta: num(data.Beta),
    analystTargetPrice: num(data.AnalystTargetPrice),
    fiftyTwoWeekHigh: num(data['52WeekHigh']),
    fiftyTwoWeekLow: num(data['52WeekLow'])
  };
}

async function getQuote(symbol) {
  const data = await query({ function: 'GLOBAL_QUOTE', symbol });
  const quote = data?.['Global Quote'];
  const price = num(quote?.['05. price']);
  if (!price) return null;
  return {
    price,
    previousClose: num(quote['08. previous close']),
    change: num(quote['09. change']),
    changePercent: num(quote['10. change percent']),
    currency: null,
    asOf: quote['07. latest trading day'] || null,
    fiftyTwoWeekHigh: null,
    fiftyTwoWeekLow: null,
    name: null,
    exchange: null,
    source: 'alpha-vantage'
  };
}

async function search(keywords) {
  const data = await query({ function: 'SYMBOL_SEARCH', keywords });
  return (data?.bestMatches || []).map(m => ({
    symbol: m['1. symbol'],
    name: m['2. name'],
    exchange: m['4. region'] || null,
    type: m['3. type'] === 'ETF' ? 'ETF' : 'EQUITY',
    sector: null,
    industry: null
  }));
}

module.exports = { configured, getFinancials, getOverview, getQuote, search, mapReport };

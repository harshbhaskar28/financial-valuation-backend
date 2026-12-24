const SECTIONS = {
  incomeStatement: [
    'revenue', 'costOfRevenue', 'grossProfit', 'researchAndDevelopmentExpenses',
    'sellingGeneralAndAdministrativeExpenses', 'operatingExpenses', 'ebit', 'ebitda',
    'depreciationAndAmortization', 'interestExpense', 'incomeBeforeTax', 'incomeTaxExpense',
    'netIncome', 'eps', 'dilutedShares'
  ],
  balanceSheet: [
    'cashAndCashEquivalents', 'shortTermInvestments', 'accountsReceivable', 'inventory',
    'totalCurrentAssets', 'totalAssets', 'accountsPayable', 'shortTermDebt', 'longTermDebt',
    'totalDebt', 'totalCurrentLiabilities', 'totalLiabilities', 'preferredStock',
    'minorityInterest', 'totalEquity'
  ],
  cashFlow: [
    'operatingCashFlow', 'capitalExpenditure', 'freeCashFlow', 'depreciationAndAmortization',
    'stockBasedCompensation', 'dividendsPaid', 'shareRepurchases'
  ]
};

const isNumber = value => typeof value === 'number' && Number.isFinite(value);
const add = (...values) => (values.some(isNumber) ? values.filter(isNumber).reduce((a, b) => a + b, 0) : null);
const subtract = (a, b) => (isNumber(a) && isNumber(b) ? a - b : null);

// Builds one period from a flat map of raw values, deriving what the source left out
function buildPeriod(date, period, raw) {
  const v = { ...raw };
  v.grossProfit ??= subtract(v.revenue, v.costOfRevenue);
  v.costOfRevenue ??= subtract(v.revenue, v.grossProfit);
  v.operatingExpenses ??= subtract(v.grossProfit, v.ebit);
  if (!isNumber(v.ebit) && isNumber(v.costOfRevenue)) {
    v.ebit = isNumber(v.interestExpense) ? add(v.incomeBeforeTax, v.interestExpense) : null;
  }
  if (!isNumber(v.ebitda) && isNumber(v.ebit) && isNumber(v.depreciationAndAmortization)) {
    v.ebitda = v.ebit + v.depreciationAndAmortization;
  }
  if (!isNumber(v.eps) && isNumber(v.netIncome) && v.dilutedShares > 0) {
    v.eps = v.netIncome / v.dilutedShares;
  }
  v.totalDebt ??= add(v.shortTermDebt, v.longTermDebt);
  if (isNumber(v.capitalExpenditure)) v.capitalExpenditure = Math.abs(v.capitalExpenditure);
  v.freeCashFlow = subtract(v.operatingCashFlow, v.capitalExpenditure);

  const result = { date, period };
  for (const [section, fields] of Object.entries(SECTIONS)) {
    result[section] = Object.fromEntries(fields.map(f => [f, isNumber(v[f]) ? v[f] : null]));
  }
  return result;
}

// Trailing twelve months from the four latest consecutive quarters (newest first)
function computeLtm(quarterly) {
  const quarters = quarterly.slice(0, 4);
  if (quarters.length < 4) return null;
  const span = (Date.parse(quarters[0].date) - Date.parse(quarters[3].date)) / 86400000;
  if (span < 240 || span > 310) return null;

  const sum = section => Object.fromEntries(SECTIONS[section].map(field => {
    const values = quarters.map(q => q[section][field]);
    return [field, values.every(isNumber) ? add(...values) : null];
  }));

  const incomeStatement = sum('incomeStatement');
  incomeStatement.dilutedShares = quarters[0].incomeStatement.dilutedShares;
  return {
    date: quarters[0].date,
    period: 'LTM',
    incomeStatement,
    balanceSheet: { ...quarters[0].balanceSheet },
    cashFlow: sum('cashFlow')
  };
}

module.exports = { SECTIONS, buildPeriod, computeLtm, isNumber, add, subtract };

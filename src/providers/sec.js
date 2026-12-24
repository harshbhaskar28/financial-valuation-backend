const { getJson } = require('../http');
const { cache, TTL } = require('../cache');
const { buildPeriod, add, subtract, isNumber } = require('../statements');

const headers = () => ({
  'User-Agent': process.env.SEC_USER_AGENT
    || 'financial-valuation-backend admin@financial-valuation-backend.app'
});

const FLOWS = {
  revenue: ['Revenues', 'RevenuesNetOfInterestExpense', 'RevenueFromContractWithCustomerExcludingAssessedTax', 'RevenueFromContractWithCustomerIncludingAssessedTax', 'SalesRevenueNet'],
  costOfRevenue: ['CostOfGoodsAndServicesSold', 'CostOfRevenue', 'CostOfGoodsSold'],
  grossProfit: ['GrossProfit'],
  researchAndDevelopmentExpenses: ['ResearchAndDevelopmentExpense', 'ResearchAndDevelopmentExpenseExcludingAcquiredInProcessCost'],
  sellingGeneralAndAdministrativeExpenses: ['SellingGeneralAndAdministrativeExpense'],
  sellingAndMarketing: ['SellingAndMarketingExpense'],
  generalAndAdministrative: ['GeneralAndAdministrativeExpense'],
  operatingExpenses: ['OperatingExpenses'],
  ebit: ['OperatingIncomeLoss'],
  interestExpense: ['InterestExpense', 'InterestExpenseNonoperating', 'InterestExpenseDebt', 'InterestAndDebtExpense', 'InterestExpenseOperating'],
  incomeBeforeTax: ['IncomeLossFromContinuingOperationsBeforeIncomeTaxesExtraordinaryItemsNoncontrollingInterest', 'IncomeLossFromContinuingOperationsBeforeIncomeTaxesMinorityInterestAndIncomeLossFromEquityMethodInvestments'],
  incomeTaxExpense: ['IncomeTaxExpenseBenefit'],
  netIncome: ['NetIncomeLoss', 'ProfitLoss'],
  netInterestIncome: ['InterestIncomeExpenseNet', 'NetInterestIncome'],
  noninterestIncome: ['NoninterestIncome'],
  noninterestExpense: ['NoninterestExpense'],
  provisionForCreditLosses: ['ProvisionForLoanLeaseAndOtherLosses', 'ProvisionForLoanAndLeaseLosses', 'ProvisionForCreditLosses', 'ProvisionForLoanLossesExpensed'],
  loanCreditLossExpense: ['FinancingReceivableExcludingAccruedInterestCreditLossExpenseReversal'],
  offBalanceSheetCreditLossExpense: ['OffBalanceSheetCreditLossLiabilityCreditLossExpenseReversal'],
  netIncomeToCommon: ['NetIncomeLossAvailableToCommonStockholdersBasic', 'NetIncomeLossAvailableToCommonStockholdersDiluted'],
  depreciationAndAmortization: ['DepreciationDepletionAndAmortization', 'DepreciationAmortizationAndAccretionNet', 'DepreciationAndAmortization'],
  depreciation: ['Depreciation'],
  amortization: ['AmortizationOfIntangibleAssets'],
  operatingCashFlow: ['NetCashProvidedByUsedInOperatingActivities', 'NetCashProvidedByUsedInOperatingActivitiesContinuingOperations'],
  capitalExpenditure: ['PaymentsToAcquirePropertyPlantAndEquipment', 'PaymentsToAcquireProductiveAssets'],
  stockBasedCompensation: ['ShareBasedCompensation'],
  dividendsPaid: ['PaymentsOfDividends', 'PaymentsOfDividendsCommonStock'],
  shareRepurchases: ['PaymentsForRepurchaseOfCommonStock']
};

// Averages and per-share values cannot be derived by subtracting year-to-date figures
const PER_SHARE = {
  eps: ['EarningsPerShareDiluted'],
  dilutedShares: ['WeightedAverageNumberOfDilutedSharesOutstanding']
};

const INSTANTS = {
  cashAndCashEquivalents: ['CashAndCashEquivalentsAtCarryingValue', 'CashAndDueFromBanks', 'CashCashEquivalentsRestrictedCashAndRestrictedCashEquivalents'],
  shortTermInvestments: ['ShortTermInvestments', 'MarketableSecuritiesCurrent', 'AvailableForSaleSecuritiesDebtSecuritiesCurrent'],
  accountsReceivable: ['AccountsReceivableNetCurrent'],
  inventory: ['InventoryNet'],
  totalCurrentAssets: ['AssetsCurrent'],
  totalAssets: ['Assets'],
  accountsPayable: ['AccountsPayableCurrent'],
  debtCurrent: ['DebtCurrent'],
  longTermDebtCurrent: ['LongTermDebtCurrent', 'LongTermDebtAndCapitalLeaseObligationsCurrent'],
  shortTermBorrowings: ['ShortTermBorrowings'],
  commercialPaper: ['CommercialPaper'],
  longTermDebtNoncurrent: ['LongTermDebtNoncurrent', 'LongTermDebtAndCapitalLeaseObligations'],
  longTermDebtTotal: ['LongTermDebt', 'LongTermDebtAndCapitalLeaseObligationsIncludingCurrentMaturities'],
  totalCurrentLiabilities: ['LiabilitiesCurrent'],
  totalLiabilities: ['Liabilities'],
  preferredStock: ['PreferredStockValue', 'PreferredStockValueOutstanding', 'PreferredStockIncludingAdditionalPaidInCapital', 'PreferredStockIncludingAdditionalPaidInCapitalNetOfDiscount'],
  minorityInterest: ['MinorityInterest'],
  totalEquity: ['StockholdersEquity', 'StockholdersEquityIncludingPortionAttributableToNoncontrollingInterest'],
  equityWithNoncontrolling: ['StockholdersEquityIncludingPortionAttributableToNoncontrollingInterest'],
  liabilitiesAndEquity: ['LiabilitiesAndStockholdersEquity'],
  goodwill: ['Goodwill'],
  intangibleAssets: ['IntangibleAssetsNetExcludingGoodwill', 'OtherIntangibleAssetsNet'],
  finiteLivedIntangibles: ['FiniteLivedIntangibleAssetsNet'],
  indefiniteLivedIntangibles: ['IndefiniteLivedIntangibleAssetsExcludingGoodwill'],
  deposits: ['Deposits']
};

const days = (from, to) => (Date.parse(to) - Date.parse(from)) / 86400000;
const isQuarter = fact => fact.start && days(fact.start, fact.end) >= 75 && days(fact.start, fact.end) <= 125;
const isYear = fact => fact.start && days(fact.start, fact.end) >= 350 && days(fact.start, fact.end) <= 380;

// Latest filing wins, so restatements replace originally reported figures
function latestFacts(concept, unit) {
  const byPeriod = new Map();
  for (const fact of concept?.units?.[unit] || []) {
    const key = `${fact.start || ''}|${fact.end}`;
    const current = byPeriod.get(key);
    if (!current || fact.filed >= current.filed) byPeriod.set(key, fact);
  }
  return [...byPeriod.values()];
}

// Filings made before a split still report pre-split share counts
function splitFactor(fact, splits) {
  return splits.reduce((factor, split) => (fact.filed < split.date ? factor * split.ratio : factor), 1);
}

function indexFacts(gaap, tags, unit) {
  return tags.map(tag => {
    const facts = latestFacts(gaap[tag], unit);
    const byEnd = new Map();
    for (const fact of facts) {
      if (!byEnd.has(fact.end)) byEnd.set(fact.end, []);
      byEnd.get(fact.end).push(fact);
    }
    return { facts, byEnd };
  });
}

function annualValue({ byEnd }, end) {
  return byEnd.get(end)?.find(isYear)?.val;
}

function discreteQuarterValue({ facts, byEnd }, end) {
  const atEnd = byEnd.get(end) || [];
  const direct = atEnd.find(isQuarter);
  if (direct) return direct.val;
  for (const cumulative of atEnd.filter(f => f.start)) {
    const prior = facts.find(f => f.start === cumulative.start
      && days(f.end, end) >= 75 && days(f.end, end) <= 125);
    if (prior) return cumulative.val - prior.val;
  }
  return undefined;
}

const firstDefined = (indexes, read) => {
  for (const index of indexes) {
    const value = read(index);
    if (value !== undefined) return value;
  }
  return null;
};

function periodEnds(gaap, matches) {
  const ends = new Set();
  for (const tag of [...FLOWS.netIncome, ...FLOWS.revenue]) {
    for (const fact of latestFacts(gaap[tag], 'USD')) {
      if (matches(fact)) ends.add(fact.end);
    }
  }
  return [...ends].sort().reverse();
}

function parseCompanyFacts(payload, { splits = [], maxAnnual = 10, maxQuarterly = 12, now = Date.now() } = {}) {
  const gaap = payload?.facts?.['us-gaap'];
  if (!gaap) return null;

  const index = (map, unit) => Object.fromEntries(
    Object.entries(map).map(([field, tags]) => [field, indexFacts(gaap, tags, unit)])
  );
  const flows = index(FLOWS, 'USD');
  const instants = index(INSTANTS, 'USD');
  const perShare = {
    eps: indexFacts(gaap, PER_SHARE.eps, 'USD/shares'),
    dilutedShares: indexFacts(gaap, PER_SHARE.dilutedShares, 'shares')
  };

  const perShareValue = (field, end, matchers) => {
    for (const matches of matchers) {
      for (const { byEnd } of perShare[field]) {
        const fact = byEnd.get(end)?.find(matches);
        if (!fact) continue;
        const factor = splitFactor(fact, splits);
        return field === 'eps' ? fact.val / factor : fact.val * factor;
      }
    }
    return null;
  };

  const assemble = (end, period) => {
    const raw = {};
    for (const [field, indexes] of Object.entries(flows)) {
      raw[field] = firstDefined(indexes, i => (period === 'FY' ? annualValue(i, end) : discreteQuarterValue(i, end)));
    }
    for (const [field, indexes] of Object.entries(instants)) {
      raw[field] = firstDefined(indexes, i => i.byEnd.get(end)?.find(f => !f.start)?.val);
    }

    raw.sellingGeneralAndAdministrativeExpenses ??= isNumber(raw.sellingAndMarketing) && isNumber(raw.generalAndAdministrative)
      ? raw.sellingAndMarketing + raw.generalAndAdministrative : null;
    raw.depreciationAndAmortization ??= add(raw.depreciation, raw.amortization);
    raw.provisionForCreditLosses ??= add(raw.loanCreditLossExpense, raw.offBalanceSheetCreditLossExpense);
    raw.intangibleAssets ??= add(raw.finiteLivedIntangibles, raw.indefiniteLivedIntangibles);

    raw.shortTermDebt = raw.debtCurrent ?? add(raw.longTermDebtCurrent, raw.shortTermBorrowings ?? raw.commercialPaper);
    raw.longTermDebt = raw.longTermDebtNoncurrent
      ?? (isNumber(raw.longTermDebtTotal) ? subtract(raw.longTermDebtTotal, raw.longTermDebtCurrent ?? 0) : null);
    raw.totalLiabilities ??= isNumber(raw.equityWithNoncontrolling)
      ? subtract(raw.liabilitiesAndEquity, raw.equityWithNoncontrolling)
      : subtract(subtract(raw.liabilitiesAndEquity, raw.totalEquity), raw.minorityInterest ?? 0);

    const samePeriod = period === 'FY' ? isYear : isQuarter;
    raw.eps = perShareValue('eps', end, [samePeriod]);
    const averageShares = perShareValue('dilutedShares', end, [samePeriod]);
    raw.sharesArePeriodAverage = averageShares !== null;
    raw.dilutedShares = averageShares
      ?? (period === 'FY' ? null : perShareValue('dilutedShares', end, [f => f.start]));
    return buildPeriod(end, period === 'FY' ? 'FY' : 'Q', raw);
  };

  const annualEnds = periodEnds(gaap, f => isYear(f) && /^10-K/.test(f.form));
  // Filers that moved to IFRS leave only old us-gaap data behind
  if (!annualEnds.length || days(annualEnds[0], new Date(now).toISOString()) > 550) return null;
  const quarterEnds = periodEnds(gaap, f => /^10-[QK]/.test(f.form) && f.start
    && (isQuarter(f) || isYear(f)));

  return {
    source: 'sec-edgar',
    currency: 'USD',
    annual: annualEnds.slice(0, maxAnnual).map(end => assemble(end, 'FY')),
    quarterly: quarterEnds.slice(0, maxQuarterly).map(end => assemble(end, 'Q'))
      .filter(q => q.incomeStatement.netIncome !== null || q.incomeStatement.revenue !== null)
  };
}

function latestSharesOutstanding(payload) {
  const facts = payload?.facts?.dei?.EntityCommonStockSharesOutstanding?.units?.shares || [];
  const latest = facts.reduce((best, f) => (!best || f.end > best.end ? f : best), null);
  return latest ? { value: latest.val, asOf: latest.end, filed: latest.filed } : null;
}

async function getDirectory() {
  const { value } = await cache.wrap('sec:tickers', TTL.reference, async () => {
    const data = await getJson('https://www.sec.gov/files/company_tickers.json', { headers: headers() });
    return Object.values(data).map(c => ({ cik: c.cik_str, symbol: c.ticker, name: c.title }));
  });
  return value;
}

async function findCompany(ticker) {
  const symbol = ticker.replace(/\./g, '-');
  return (await getDirectory()).find(c => c.symbol === symbol) || null;
}

async function getCompanyFacts(cik) {
  const id = String(cik).padStart(10, '0');
  return getJson(`https://data.sec.gov/api/xbrl/companyfacts/CIK${id}.json`, { headers: headers(), timeout: 30000 });
}

async function getFinancials(ticker, { splits } = {}) {
  const company = await findCompany(ticker);
  if (!company) return null;
  const facts = await getCompanyFacts(company.cik);
  const financials = parseCompanyFacts(facts, { splits });
  return financials && { ...financials, sharesOutstanding: latestSharesOutstanding(facts) };
}

async function getSubmissions(cik) {
  const id = String(cik).padStart(10, '0');
  return getJson(`https://data.sec.gov/submissions/CIK${id}.json`, { headers: headers() });
}

async function getProfile(ticker) {
  const company = await findCompany(ticker);
  if (!company) return null;
  const data = await getSubmissions(company.cik);
  return {
    name: data.name,
    exchange: data.exchanges?.[0] || null,
    industry: data.sicDescription || null,
    cik: company.cik
  };
}

module.exports = {
  parseCompanyFacts, latestSharesOutstanding, getDirectory, findCompany, getFinancials, getProfile,
  headers, getCompanyFacts, getSubmissions, indexFacts, annualValue, discreteQuarterValue, firstDefined
};

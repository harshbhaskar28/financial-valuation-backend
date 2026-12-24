const { isNumber, subtract } = require('./statements');

const LABEL = 'Local rules-based valuation summary (not AI-generated)';

const ratio = (a, b) => (isNumber(a) && isNumber(b) && b > 0 ? a / b : null);
const percent = value => (isNumber(value) ? `${(value * 100).toFixed(1)}%` : 'n/a');
const multiple = value => (isNumber(value) ? `${value.toFixed(1)}x` : 'n/a');

function money(value, currency) {
  if (!isNumber(value)) return 'n/a';
  const [divisor, suffix] = [[1e12, 'T'], [1e9, 'B'], [1e6, 'M'], [1, '']].find(([d]) => Math.abs(value) >= d) || [1, ''];
  return `${currency ? `${currency} ` : ''}${(value / divisor).toFixed(suffix ? 1 : 2)}${suffix}`;
}

function metrics({ quote, financials, analystConsensus }) {
  const [latest, prior] = financials.annual;
  const basis = financials.ltm || latest || null;
  const income = basis?.incomeStatement || {};
  const balance = basis?.balanceSheet || {};
  const freeCashFlow = basis?.cashFlow.freeCashFlow ?? null;
  // Price-based ratios are meaningless when the shares and statements use different currencies
  const comparable = !financials.currency || !quote.currency || financials.currency === quote.currency;
  const marketCap = comparable ? quote.marketCap : null;
  const netDebt = subtract(balance.totalDebt, isNumber(balance.cashAndCashEquivalents)
    ? balance.cashAndCashEquivalents + (balance.shortTermInvestments || 0) : null);
  const upside = target => (isNumber(target) && quote.price > 0 ? target / quote.price - 1 : null);
  return {
    basis: basis ? (basis.period === 'LTM' ? `LTM to ${basis.date}` : `FY ending ${basis.date}`) : null,
    revenue: income.revenue ?? null,
    revenueGrowth: isNumber(latest?.incomeStatement.revenue) && prior?.incomeStatement.revenue > 0
      ? latest.incomeStatement.revenue / prior.incomeStatement.revenue - 1 : null,
    operatingMargin: ratio(income.ebit, income.revenue),
    netMargin: ratio(income.netIncome, income.revenue),
    freeCashFlow,
    netDebt,
    leverage: isNumber(netDebt) && netDebt > 0 ? ratio(netDebt, income.ebitda) : null,
    pe: ratio(marketCap, income.netIncome),
    evEbitda: ratio(quote.enterpriseValue, income.ebitda),
    evSales: ratio(quote.enterpriseValue, income.revenue),
    fcfYield: ratio(freeCashFlow, marketCap),
    upsideMean: upside(analystConsensus?.mean),
    upsideMedian: upside(analystConsensus?.median)
  };
}

function consensusSentence({ quote, analystConsensus: consensus }, m) {
  if (!consensus) return 'Analyst consensus price targets are unavailable.';
  const price = value => money(value, consensus.currency);
  const detail = [
    isNumber(consensus.median) && `median ${price(consensus.median)} (${percent(m.upsideMedian)})`,
    isNumber(consensus.low) && isNumber(consensus.high) && `range ${price(consensus.low)} to ${price(consensus.high)}`,
    isNumber(consensus.analystCount) && `${consensus.analystCount} analysts`
  ].filter(Boolean).join(', ');
  const move = isNumber(m.upsideMean) ? `, ${percent(m.upsideMean)} versus the current price of ${money(quote.price, quote.currency)}` : '';
  return `Analyst consensus mean target is ${price(consensus.mean)}${move}${detail ? `; ${detail}` : ''}.`;
}

function signals(m) {
  const bull = [];
  const bear = [];
  const when = (value, test, list, text) => { if (isNumber(value) && test(value)) list.push(text); };
  when(m.revenueGrowth, v => v >= 0.05, bull, `Revenue grew ${percent(m.revenueGrowth)} in the latest fiscal year.`);
  when(m.revenueGrowth, v => v < 0, bear, `Revenue changed ${percent(m.revenueGrowth)} in the latest fiscal year.`);
  when(m.operatingMargin, v => v >= 0.15, bull, `Operating margin is ${percent(m.operatingMargin)}.`);
  when(m.operatingMargin, v => v < 0.05, bear, `Operating margin is only ${percent(m.operatingMargin)}.`);
  when(m.freeCashFlow, v => v > 0, bull, 'Free cash flow is positive.');
  when(m.freeCashFlow, v => v <= 0, bear, 'Free cash flow is not positive.');
  when(m.netDebt, v => v < 0, bull, 'Cash and short-term investments exceed total debt.');
  when(m.leverage, v => v > 3, bear, `Net debt is ${multiple(m.leverage)} EBITDA.`);
  when(m.upsideMean, v => v >= 0.1, bull, `The mean analyst target implies ${percent(m.upsideMean)} upside.`);
  when(m.upsideMean, v => v <= -0.1, bear, `The mean analyst target implies ${percent(m.upsideMean)} downside.`);
  return { bull, bear };
}

function describe(company) {
  const m = metrics(company);
  const currency = company.financials.currency;
  const name = company.profile.name;
  const operations = m.basis
    ? `${name} (${company.ticker}), ${m.basis}: revenue ${money(m.revenue, currency)}, annual revenue growth ${percent(m.revenueGrowth)}, `
      + `operating margin ${percent(m.operatingMargin)}, net margin ${percent(m.netMargin)}, free cash flow ${money(m.freeCashFlow, currency)}, `
      + `net debt ${money(m.netDebt, currency)}.`
    : `${name} (${company.ticker}): financial statements are unavailable.`;
  const valuation = `Current multiples: P/E ${multiple(m.pe)}, EV/EBITDA ${multiple(m.evEbitda)}, EV/Sales ${multiple(m.evSales)}, `
    + `free cash flow yield ${percent(m.fcfYield)}. ${consensusSentence(company, m)}`;
  return { m, operations, valuation };
}

function memo(company) {
  const { m, operations, valuation } = describe(company);
  const { bull, bear } = signals(m);
  return {
    summary: `${LABEL}. ${operations}`,
    bullThesis: bull.length ? bull : ['No positive screening rule was triggered by the available data.'],
    bearThesis: bear.length ? bear : ['No negative screening rule was triggered by the available data.'],
    moat: 'Not assessed: judging a competitive moat needs qualitative analysis that this rules-based summary does not perform.',
    risks: [
      ...bear,
      ...company.warnings,
      'Qualitative risks (competition, regulation, management) are not assessed by this rules-based summary.'
    ],
    valuationTakeaway: valuation
  };
}

function qa(company) {
  const { m, operations, valuation } = describe(company);
  return {
    answer: `${LABEL}. No AI model was available, so your question was not interpreted. Key reported figures: ${operations} ${valuation}`,
    citedMetrics: Object.entries({
      'Revenue growth': [m.revenueGrowth, percent],
      'Operating margin': [m.operatingMargin, percent],
      'P/E': [m.pe, multiple],
      'EV/EBITDA': [m.evEbitda, multiple],
      'FCF yield': [m.fcfYield, percent]
    }).filter(([, [value]]) => isNumber(value)).map(([label, [value, format]]) => `${label}: ${format(value)}`)
  };
}

module.exports = { LABEL, builders: { memo, qa } };

const { cache, TTL } = require('./cache');
const { getText } = require('./http');
const yahoo = require('./providers/yahoo');

const FALLBACK_TEN_YEAR = 4.25;

const rate = (percent, asOf, source) => ({
  tenYearTreasuryYield: percent,
  riskFreeRate: Math.round(percent * 100) / 10000,
  asOf,
  source,
  isFallback: false
});

function parseTreasuryCsv(csv) {
  const [header, ...rows] = csv.trim().split('\n').map(line => line.split(',').map(c => c.replace(/"/g, '').trim()));
  const column = header.indexOf('10 Yr');
  if (column < 0) return null;
  const latest = rows
    .map(row => ({ date: new Date(`${row[0]} UTC`), value: parseFloat(row[column]) }))
    .filter(r => !Number.isNaN(r.date.getTime()) && Number.isFinite(r.value))
    .sort((a, b) => b.date - a.date)[0];
  return latest ? rate(latest.value, latest.date.toISOString().slice(0, 10), 'us-treasury') : null;
}

async function fromTreasury() {
  const year = new Date().getUTCFullYear();
  // Early January has no rows for the new year yet
  for (const y of [year, year - 1]) {
    const result = parseTreasuryCsv(await getText(
      `https://home.treasury.gov/resource-center/data-chart-center/interest-rates/daily-treasury-rates.csv/${y}/all?type=daily_treasury_yield_curve&field_tdr_date_value=${y}&page&_format=csv`
    ));
    if (result) return result;
  }
  return null;
}

async function fromFred() {
  const csv = await getText('https://fred.stlouisfed.org/graph/fredgraph.csv?id=DGS10');
  const last = csv.trim().split('\n').reverse().map(l => l.split(',')).find(([, v]) => Number.isFinite(parseFloat(v)));
  return last ? rate(parseFloat(last[1]), last[0], 'fred') : null;
}

async function fromYahoo() {
  const quote = await yahoo.getQuote('^TNX');
  return quote ? rate(quote.price, quote.asOf?.slice(0, 10) ?? null, 'yahoo') : null;
}

async function getMacro() {
  try {
    return await cache.wrap('macro', TTL.macro, async () => {
      for (const source of [fromTreasury, fromFred, fromYahoo]) {
        const result = await source().catch(() => null);
        if (result) return result;
      }
      throw new Error('All risk-free rate sources failed');
    });
  } catch {
    return { value: { ...rate(FALLBACK_TEN_YEAR, null, 'static-fallback'), isFallback: true }, meta: null };
  }
}

module.exports = { getMacro, parseTreasuryCsv, FALLBACK_TEN_YEAR };

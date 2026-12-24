const { cache, TTL } = require('./cache');
const { firstSuccessful } = require('./http');
const alphaVantage = require('./providers/alphaVantage');
const sec = require('./providers/sec');
const yahoo = require('./providers/yahoo');

function rankDirectory(directory, query, limit) {
  const q = query.toLowerCase();
  const score = c => {
    const symbol = c.symbol.toLowerCase();
    const name = c.name.toLowerCase();
    if (symbol === q) return 0;
    if (symbol.startsWith(q)) return 1;
    if (name.startsWith(q)) return 2;
    return name.includes(q) ? 3 : null;
  };
  return directory
    .map(c => [score(c), c])
    .filter(([s]) => s !== null)
    .sort((a, b) => a[0] - b[0])
    .slice(0, limit)
    .map(([, c]) => ({ symbol: c.symbol, name: c.name, exchange: null, type: 'EQUITY', sector: null, industry: null }));
}

function searchCompanies(query, limit) {
  const found = (source, results) => (results?.length ? { source, results: results.slice(0, limit) } : null);
  return cache.wrap(`search:${limit}:${query.toLowerCase()}`, TTL.search, async () => {
    return firstSuccessful([
      async () => found('yahoo', await yahoo.search(query, limit)),
      async () => found('alpha-vantage', alphaVantage.configured() ? await alphaVantage.search(query) : null),
      async () => ({ source: 'sec-edgar', results: rankDirectory(await sec.getDirectory(), query, limit) })
    ], 'matches');
  });
}

module.exports = { searchCompanies, rankDirectory };

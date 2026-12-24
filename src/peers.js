const { cache, TTL } = require('./cache');
const sec = require('./providers/sec');
const yahoo = require('./providers/yahoo');

const GROUPS = [
  ['Consumer technology platforms', ['AAPL', 'MSFT', 'GOOGL', 'AMZN', 'META']],
  ['Semiconductors', ['NVDA', 'AMD', 'AVGO', 'INTC', 'QCOM', 'TXN', 'MU']],
  ['Enterprise software', ['CRM', 'ORCL', 'ADBE', 'NOW', 'INTU', 'WDAY']],
  ['Streaming and media', ['NFLX', 'DIS', 'WBD', 'CMCSA', 'ROKU']],
  ['Automakers', ['TSLA', 'GM', 'F', 'TM', 'RIVN']],
  ['Big-box and online retail', ['WMT', 'COST', 'TGT', 'DG', 'BJ']],
  ['Money-center banks', ['JPM', 'BAC', 'WFC', 'C', 'GS', 'MS']],
  ['Payments', ['V', 'MA', 'AXP', 'PYPL']],
  ['Pharmaceuticals', ['LLY', 'JNJ', 'MRK', 'PFE', 'ABBV', 'BMY']],
  ['Managed care', ['UNH', 'ELV', 'CI', 'HUM', 'CNC']],
  ['Integrated energy', ['XOM', 'CVX', 'SHEL', 'BP', 'COP']],
  ['Beverages and staples', ['KO', 'PEP', 'KDP', 'MNST', 'MDLZ']],
  ['Aerospace and defense', ['BA', 'LMT', 'RTX', 'NOC', 'GD']],
  ['Telecom', ['T', 'VZ', 'TMUS']],
  ['Restaurants', ['MCD', 'SBUX', 'CMG', 'YUM', 'QSR']]
];

function curatedPeers(ticker) {
  const symbol = ticker === 'GOOG' ? 'GOOGL' : ticker;
  const group = GROUPS.find(([, members]) => members.includes(symbol));
  return group && { source: 'curated', group: group[0], symbols: group[1].filter(s => s !== symbol) };
}

function getPeers(ticker, limit) {
  return cache.wrap(`peers:${ticker}:${limit}`, TTL.reference, async () => {
    let match = curatedPeers(ticker);
    if (!match) {
      const symbols = await yahoo.getRecommended(ticker).catch(error => {
        if (error.status === 404) return [];
        throw error;
      });
      match = { source: symbols.length ? 'yahoo' : null, group: null, symbols };
    }
    const directory = await sec.getDirectory().catch(() => []);
    const names = new Map(directory.map(c => [c.symbol, c.name]));
    return {
      source: match.source,
      group: match.group,
      peers: match.symbols.slice(0, limit).map(symbol => ({ symbol, name: names.get(symbol) || null }))
    };
  });
}

module.exports = { getPeers, curatedPeers };

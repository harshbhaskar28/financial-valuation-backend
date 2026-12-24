const { cache, TTL } = require('./cache');
const { ApiError } = require('./errors');
const { firstSuccessful } = require('./http');
const { computeLtm, isNumber, absentStatements, SECTIONS } = require('./statements');
const alphaVantage = require('./providers/alphaVantage');
const sec = require('./providers/sec');
const yahoo = require('./providers/yahoo');

const optional = promise => promise.catch(() => null);

const isComplete = financials => Boolean(financials) && !financials.partial
  && !absentStatements([...financials.annual, ...financials.quarterly]).length;

function getQuote(ticker) {
  return cache.wrap(`quote:${ticker}`, TTL.quote, () => firstSuccessful([
    () => yahoo.getQuote(ticker),
    () => alphaVantage.getQuote(ticker)
  ], `quote for ${ticker}`));
}

function getFinancials(ticker) {
  const key = `financials:${ticker}`;
  return cache.wrap(key, value => (value.partial ? TTL.partial : TTL.financials), async () => {
    // A rate-limited Alpha Vantage bundle is kept only if no other source has the statements
    let partial = null;
    const financials = await firstSuccessful([
      async () => {
        const result = await alphaVantage.getFinancials(ticker);
        if (!result?.partial) return result;
        partial = result;
        return null;
      },
      async () => sec.getFinancials(ticker, { splits: await optional(yahoo.getSplits(ticker)) || [] }),
      () => yahoo.getFinancials(ticker)
    ], `financial statements for ${ticker}`).catch(error => {
      if (!partial) throw error;
      // Failing the reload makes the cache serve the complete entry it already holds
      if (isComplete(cache.read(key)?.value)) {
        throw new ApiError(429, 'RATE_LIMITED', `Only partial statements available for ${ticker}`);
      }
      return partial;
    });
    // Filers with several share classes (e.g. Visa) report no consolidated share count to EDGAR
    if (financials.source === 'sec-edgar' && !financials.quarterly[0]?.incomeStatement.dilutedShares) {
      const fallback = await optional(yahoo.getFinancials(ticker));
      const value = fallback?.quarterly[0]?.incomeStatement.dilutedShares;
      if (value) financials.sharesOutstanding = { value, source: 'yahoo' };
    }
    return { ...financials, ltm: computeLtm(financials.quarterly, financials.annual) };
  });
}

function getProfile(ticker) {
  return cache.wrap(`profile:${ticker}`, TTL.profile, async () => {
    const [overview, match, filer, beta] = await Promise.all([
      optional(alphaVantage.getOverview(ticker)),
      optional(yahoo.search(ticker.replace('.', '-'), 5).then(results => results.find(r => r.symbol === ticker.replace('.', '-')))),
      optional(sec.getProfile(ticker)),
      optional(yahoo.getBeta(ticker))
    ]);
    if (!overview && !match && !filer) {
      throw new ApiError(404, 'NOT_FOUND', `No company profile found for ${ticker}`);
    }
    return {
      name: overview?.name || match?.name || filer?.name,
      exchange: overview?.exchange || match?.exchange || filer?.exchange || null,
      sector: overview?.sector || match?.sector || null,
      industry: overview?.industry || match?.industry || filer?.industry || null,
      description: overview?.description || null,
      cik: filer?.cik || null,
      beta: overview?.beta ?? beta,
      analystTargetPrice: overview?.analystTargetPrice ?? null,
      marketCap: overview?.marketCap ?? null,
      sharesOutstanding: overview?.sharesOutstanding ?? null,
      fiftyTwoWeekHigh: overview?.fiftyTwoWeekHigh ?? null,
      fiftyTwoWeekLow: overview?.fiftyTwoWeekLow ?? null
    };
  });
}

function getAnalystTargets(ticker) {
  return cache.wrap(`consensus:${ticker}`, TTL.targets, async () => {
    const data = await yahoo.getAnalystTargets(ticker);
    if (!data) throw new ApiError(502, 'UPSTREAM_ERROR', 'Analyst consensus unavailable');
    return data;
  });
}

function buildConsensus(targets, profile, currency) {
  const mean = profile?.value.analystTargetPrice;
  if (targets) {
    const consensus = { ...targets.value, currency, asOf: targets.meta.fetchedAt };
    if (consensus.mean == null && consensus.median == null && mean > 0) {
      return {
        ...consensus, mean, high: null, low: null, analystCount: null,
        targetSource: 'alpha-vantage', targetAsOf: profile.meta.fetchedAt
      };
    }
    return consensus;
  }
  if (!(mean > 0)) return null;
  return {
    mean, median: null, high: null, low: null, analystCount: null, currency, source: 'alpha-vantage',
    asOf: profile.meta.fetchedAt, recommendation: null, estimates: null
  };
}

// The cover-page count misses share classes for some filers, so it must agree with diluted shares
function sharesOutstanding(profile, financials) {
  if (profile?.sharesOutstanding) return profile.sharesOutstanding;
  const diluted = [financials?.quarterly?.[0], financials?.annual?.[0]]
    .map(p => p?.incomeStatement.dilutedShares).find(isNumber) ?? null;
  const cover = financials?.sharesOutstanding?.value;
  if (financials?.sharesOutstanding?.source === 'yahoo') return cover;
  if (cover && diluted && Math.abs(cover / diluted - 1) < 0.2) return cover;
  return diluted;
}

function buildQuote(quote, profile, financials) {
  let shares = sharesOutstanding(profile, financials);
  // A market cap below one year of earnings means the count is for a different share class
  const earnings = (financials?.ltm || financials?.annual?.[0])?.incomeStatement.netIncome;
  if (shares && quote && financials?.currency === quote.currency && earnings > quote.price * shares) shares = null;
  const sameCurrency = !financials?.currency || !quote?.currency || financials.currency === quote.currency;
  const marketCap = quote && shares && sameCurrency ? quote.price * shares : profile?.marketCap ?? null;
  const balance = (financials?.quarterly?.[0] || financials?.annual?.[0])?.balanceSheet;
  // Debt is operating funding for banks and insurers, so enterprise value is meaningless
  const lender = /bank|insurance|capital markets/i.test(profile?.industry || '');
  const enterpriseValue = !lender && sameCurrency && marketCap && balance && isNumber(balance.totalDebt) && isNumber(balance.cashAndCashEquivalents)
    ? marketCap + balance.totalDebt + (balance.preferredStock || 0) + (balance.minorityInterest || 0)
      - balance.cashAndCashEquivalents - (balance.shortTermInvestments || 0)
    : null;
  return {
    price: quote?.price ?? null,
    previousClose: quote?.previousClose ?? null,
    change: quote?.change ?? null,
    changePercent: quote?.changePercent ?? null,
    currency: quote?.currency ?? null,
    asOf: quote?.asOf ?? null,
    fiftyTwoWeekHigh: quote?.fiftyTwoWeekHigh ?? profile?.fiftyTwoWeekHigh ?? null,
    fiftyTwoWeekLow: quote?.fiftyTwoWeekLow ?? profile?.fiftyTwoWeekLow ?? null,
    beta: profile?.beta ?? null,
    sharesOutstanding: shares,
    marketCap,
    enterpriseValue,
    source: quote?.source ?? null
  };
}

async function getCompany(ticker) {
  const [targets, parts] = await Promise.all([
    optional(getAnalystTargets(ticker)),
    Promise.allSettled([getQuote(ticker), getProfile(ticker), getFinancials(ticker)])
  ]);
  const [quote, profile, financials] = parts.map(p => (p.status === 'fulfilled' ? p.value : null));

  if (!quote && !financials) {
    const errors = parts.filter(p => p.status === 'rejected').map(p => p.reason);
    throw errors.find(e => e.status && e.status !== 404) || new ApiError(404, 'NOT_FOUND', `Unknown ticker ${ticker}`);
  }

  const warnings = [];
  if (!quote) warnings.push('Live quote unavailable');
  if (!profile) warnings.push('Company profile unavailable');
  if (!financials) warnings.push('Financial statements unavailable');
  else if (!financials.value.ltm) warnings.push('LTM unavailable: four consecutive quarters not reported');
  if (quote?.value.currency && financials?.value.currency && quote.value.currency !== financials.value.currency) {
    warnings.push(`Statements are in ${financials.value.currency} but the share price is in ${quote.value.currency}`);
  }

  const data = financials?.value;
  const missingStatements = data ? absentStatements([...data.annual, ...data.quarterly]) : Object.keys(SECTIONS);
  if (data && missingStatements.length) warnings.push(`Missing statements: ${missingStatements.join(', ')}`);
  const market = buildQuote(quote?.value, profile?.value, data);
  if (market.price && !market.sharesOutstanding) warnings.push('Shares outstanding unavailable');
  else if (market.marketCap && data && !market.enterpriseValue) warnings.push('Enterprise value not computed: lender, or debt or cash not reported');
  const analystConsensus = buildConsensus(targets, profile, market.currency);
  if (analystConsensus?.mean == null && analystConsensus?.median == null) warnings.push('Analyst price targets unavailable');
  return {
    ticker,
    analystConsensus,
    analystConsensusMeta: {
      status: analystConsensus ? 'available' : 'unavailable',
      source: analystConsensus?.source ?? 'none',
      checkedAt: analystConsensus?.asOf ?? new Date().toISOString()
    },
    profile: {
      name: profile?.value.name || quote?.value.name || ticker,
      exchange: profile?.value.exchange || quote?.value.exchange || null,
      sector: profile?.value.sector ?? null,
      industry: profile?.value.industry ?? null,
      description: profile?.value.description ?? null,
      cik: profile?.value.cik ?? null
    },
    quote: market,
    financials: {
      source: data?.source ?? null,
      currency: data?.currency ?? null,
      missingStatements,
      annual: data?.annual ?? [],
      quarterly: data?.quarterly ?? [],
      ltm: data?.ltm ?? null
    },
    warnings,
    cache: {
      quote: quote?.meta ?? null,
      profile: profile?.meta ?? null,
      financials: financials?.meta ?? null,
      analystConsensus: targets?.meta ?? null
    }
  };
}

module.exports = { getCompany, getQuote, getFinancials, getProfile, buildQuote };

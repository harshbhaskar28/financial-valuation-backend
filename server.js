const express = require('express');
const cors = require('cors');
require('dotenv').config();

const { ApiError, normalizeTicker } = require('./src/errors');
const { getCompany, getQuote, getFinancials, getProfile, buildQuote } = require('./src/company');
const { searchCompanies } = require('./src/search');
const { getPeers } = require('./src/peers');
const { getMacro } = require('./src/macro');
const { runTask, runMessages } = require('./src/ai');
const { getDriverCommentary } = require('./src/driverCommentary');

const app = express();
const PORT = process.env.PORT || 3001;

app.use(cors());
app.use(express.json({ limit: '1mb' }));

const clampLimit = (value, fallback, max) => Math.min(Math.max(parseInt(value, 10) || fallback, 1), max);

// Health check endpoint
app.get('/', (req, res) => {
  res.json({ status: 'Backend is running!' });
});

// Test endpoint to check if API keys are loaded
app.get('/test-keys', (req, res) => {
  res.json({
    alpha_vantage_key_exists: !!process.env.ALPHA_VANTAGE_API_KEY,
    alpha_vantage_key_length: process.env.ALPHA_VANTAGE_API_KEY ? process.env.ALPHA_VANTAGE_API_KEY.length : 0,
    anthropic_key_exists: !!process.env.ANTHROPIC_API_KEY,
    anthropic_key_length: process.env.ANTHROPIC_API_KEY ? process.env.ANTHROPIC_API_KEY.length : 0,
    groq_key_exists: !!process.env.GROQ_API_KEY,
    gemini_key_exists: !!process.env.GEMINI_API_KEY,
    openrouter_key_exists: !!process.env.OPENROUTER_API_KEY
  });
});

app.get('/api/company/:ticker', async (req, res) => {
  res.json(await getCompany(normalizeTicker(req.params.ticker)));
});

app.get('/api/search', async (req, res) => {
  const query = typeof req.query.q === 'string' ? req.query.q.trim() : '';
  if (!query || query.length > 80) {
    throw new ApiError(400, 'INVALID_REQUEST', 'Query parameter "q" must be 1-80 characters');
  }
  const { value, meta } = await searchCompanies(query, clampLimit(req.query.limit, 10, 25));
  res.json({ query, ...value, cache: meta });
});

app.get('/api/peers/:ticker', async (req, res) => {
  const ticker = normalizeTicker(req.params.ticker);
  const { value, meta } = await getPeers(ticker, clampLimit(req.query.limit, 6, 10));
  res.json({ ticker, ...value, cache: meta });
});

app.get('/api/macro', async (req, res) => {
  const { value, meta } = await getMacro();
  res.json({ ...value, cache: meta });
});

// Filing-backed P&L and FCF driver commentary; works without any API key
app.get('/api/driver-commentary/:ticker', async (req, res) => {
  const ticker = normalizeTicker(req.params.ticker);
  res.json(await getDriverCommentary(ticker, { ai: req.query.ai !== 'false' }));
});

// Legacy FMP-style arrays: newest first, five years, unreported values as null
const legacyStatement = (section, pick) => async (req, res) => {
  const { value } = await getFinancials(normalizeTicker(req.params.ticker));
  res.json(value.annual.slice(0, 5).map(period => {
    const fields = pick(period[section]);
    return {
      date: period.date,
      ...fields,
      dataAvailable: !period.missingStatements.includes(section),
      missingFields: Object.keys(fields).filter(key => fields[key] === null)
    };
  }));
};

app.get('/api/income-statement/:ticker', legacyStatement('incomeStatement', s => ({ ...s, operatingIncome: s.ebit })));
app.get('/api/balance-sheet/:ticker', legacyStatement('balanceSheet', s => s));
app.get('/api/cash-flow/:ticker', legacyStatement('cashFlow', s => s));

// Company profile endpoint
app.get('/api/profile/:ticker', async (req, res) => {
  const ticker = normalizeTicker(req.params.ticker);
  const [quote, profile, financials] = (await Promise.allSettled(
    [getQuote(ticker), getProfile(ticker), getFinancials(ticker)]
  )).map(p => (p.status === 'fulfilled' ? p.value.value : p.reason));
  if (quote instanceof Error) throw quote;
  const info = profile instanceof Error ? null : profile;
  const market = buildQuote(quote, info, financials instanceof Error ? null : financials);
  res.json([{
    symbol: ticker,
    companyName: info?.name || quote.name || ticker,
    price: market.price,
    industry: info?.industry ?? null,
    sector: info?.sector ?? null,
    mktCap: market.marketCap,
    beta: market.beta,
    sharesOutstanding: market.sharesOutstanding,
    fiftyTwoWeekHigh: market.fiftyTwoWeekHigh,
    fiftyTwoWeekLow: market.fiftyTwoWeekLow,
    currency: market.currency
  }]);
});

// AI endpoint: structured tasks, or raw Messages API passthrough
app.post('/api/ai-analysis', async (req, res) => {
  const body = req.body || {};
  if (body.messages) {
    return res.json(await runMessages(body));
  }
  if (body.task === 'driverCommentary') {
    const ticker = normalizeTicker(body.ticker);
    const result = await getDriverCommentary(ticker, { ai: body.ai !== false, model: body.model });
    return res.json({
      task: body.task,
      ticker,
      provider: result.provider,
      model: result.model,
      result
    });
  }
  res.json(await runTask(body));
});

app.use((req, res) => {
  res.status(404).json({ error: 'Not found', code: 'NOT_FOUND' });
});

app.use((error, req, res, next) => {
  if (res.headersSent) return next(error);
  const status = error.status || 500;
  if (status === 500) console.error(error);
  res.status(status).json({
    error: status === 500 ? 'Internal server error' : error.message,
    code: error.code || (status === 500 ? 'INTERNAL_ERROR' : 'INVALID_REQUEST'),
    ...(error.details && { details: error.details })
  });
});

if (require.main === module) {
  app.listen(PORT, () => {
    console.log(`Server running on port ${PORT}`);
  });
}

module.exports = app;

class ApiError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const TICKER_PATTERN = /^[A-Z0-9^][A-Z0-9.\-=]{0,14}$/;

function normalizeTicker(raw) {
  const ticker = String(raw || '').trim().toUpperCase();
  if (!TICKER_PATTERN.test(ticker)) {
    throw new ApiError(400, 'INVALID_TICKER', 'Invalid ticker symbol');
  }
  return ticker;
}

module.exports = { ApiError, normalizeTicker };

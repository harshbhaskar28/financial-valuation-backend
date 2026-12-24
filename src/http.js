const fetch = require('node-fetch');
const { ApiError } = require('./errors');

let fetchImpl = fetch;

function setFetch(impl) {
  fetchImpl = impl || fetch;
}

async function request(url, { timeout = 15000, ...options } = {}) {
  const host = new URL(url).host;
  let response;
  try {
    response = await fetchImpl(url, { timeout, ...options });
  } catch {
    // node-fetch errors embed the full URL, which may contain an API key
    throw new ApiError(502, 'UPSTREAM_UNREACHABLE', `Could not reach ${host}`);
  }
  if (response.status === 404) throw new ApiError(404, 'NOT_FOUND', `No data found at ${host}`);
  if (response.status === 429) throw new ApiError(429, 'RATE_LIMITED', `Rate limited by ${host}`);
  if (!response.ok) throw new ApiError(502, 'UPSTREAM_ERROR', `${host} responded ${response.status}`);
  return response;
}

async function getJson(url, options) {
  const response = await request(url, options);
  try {
    return await response.json();
  } catch {
    throw new ApiError(502, 'UPSTREAM_ERROR', `Invalid JSON from ${new URL(url).host}`);
  }
}

async function getText(url, options) {
  return (await request(url, options)).text();
}

// Tries each provider in order and returns the first non-empty result
async function firstSuccessful(attempts, what) {
  const errors = [];
  for (const attempt of attempts) {
    try {
      const result = await attempt();
      if (result) return result;
    } catch (error) {
      errors.push(error);
    }
  }
  const failure = errors.find(e => e.status === 429)
    || errors.find(e => e.status !== 404);
  if (failure) throw failure;
  throw new ApiError(404, 'NOT_FOUND', `No ${what} found`);
}

module.exports = { setFetch, fetchRaw: (url, options) => fetchImpl(url, options), getJson, getText, firstSuccessful };

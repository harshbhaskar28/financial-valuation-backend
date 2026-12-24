const { fetchRaw } = require('./http');
const { ApiError } = require('./errors');

const ANTHROPIC_DEFAULT_MODEL = 'claude-sonnet-4-6';

// Free-tier providers with OpenAI-compatible chat APIs, in the order they are tried.
// maxTokens keeps each request inside the free limits (Groq counts it against 8K tokens per minute).
const FREE_PROVIDERS = {
  groq: {
    label: 'Groq',
    url: 'https://api.groq.com/openai/v1/chat/completions',
    keyVar: 'GROQ_API_KEY',
    modelVar: 'GROQ_MODEL',
    model: 'openai/gpt-oss-120b',
    maxTokens: 3000,
    extra: model => (model.startsWith('openai/gpt-oss') ? { reasoning_effort: 'low' } : {})
  },
  gemini: {
    label: 'Google Gemini',
    url: 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions',
    keyVar: 'GEMINI_API_KEY',
    modelVar: 'GEMINI_MODEL',
    model: 'gemini-3.8-flash',
    maxTokens: 8000,
    extra: () => ({ reasoning_effort: 'low' })
  },
  openrouter: {
    label: 'OpenRouter',
    url: 'https://openrouter.ai/api/v1/chat/completions',
    keyVar: 'OPENROUTER_API_KEY',
    modelVar: 'OPENROUTER_MODEL',
    model: 'openrouter/free',
    maxTokens: 6000,
    extra: () => ({})
  }
};

const KEY_VARS = { ...Object.fromEntries(Object.entries(FREE_PROVIDERS).map(([id, p]) => [id, p.keyVar])), anthropic: 'ANTHROPIC_API_KEY' };

// AI_PROVIDER moves one provider to the front; the others remain as backups
function configuredProviders() {
  const preferred = String(process.env.AI_PROVIDER || '').trim().toLowerCase();
  return Object.keys(KEY_VARS)
    .filter(id => process.env[KEY_VARS[id]])
    .sort((a, b) => Number(b === preferred) - Number(a === preferred));
}

const notConfigured = () => new ApiError(503, 'AI_NOT_CONFIGURED',
  `AI analysis is unavailable: set one of ${Object.values(KEY_VARS).join(', ')}`);

// Auth failures are a server misconfiguration, so they are not reported as the caller's 401
function providerError(provider, upstreamStatus, { type = null, message } = {}) {
  const label = FREE_PROVIDERS[provider]?.label || 'Anthropic';
  const text = message || `${label} request failed`;
  let status = 502;
  let code = 'AI_UPSTREAM_ERROR';
  if (upstreamStatus === 401 || upstreamStatus === 403 || /api key not valid|valid api key/i.test(text)) code = 'AI_AUTH_ERROR';
  // Free-tier quota messages mention billing, so a 429 from those providers is a rate limit
  else if (upstreamStatus === 429 && provider !== 'anthropic') [status, code] = [429, 'AI_RATE_LIMITED'];
  else if (upstreamStatus === 402 || type === 'billing_error' || /credit balance|billing/i.test(text)) [status, code] = [402, 'AI_BILLING_ERROR'];
  else if (upstreamStatus === 429) [status, code] = [429, 'AI_RATE_LIMITED'];
  else if (upstreamStatus === 400 || upstreamStatus === 413) [status, code] = [upstreamStatus, 'AI_INVALID_REQUEST'];
  const error = new ApiError(status, code, text);
  error.details = { provider, upstreamStatus, type };
  return error;
}

async function post(provider, url, headers, body, timeout) {
  try {
    const response = await fetchRaw(url, {
      method: 'POST',
      timeout,
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body)
    });
    return { response, data: await response.json() };
  } catch {
    const label = FREE_PROVIDERS[provider]?.label || 'Anthropic';
    throw new ApiError(502, 'UPSTREAM_ERROR', `Could not get a response from ${label}`);
  }
}

async function callAnthropic(body) {
  if (!process.env.ANTHROPIC_API_KEY) throw notConfigured();
  const { response, data } = await post('anthropic', 'https://api.anthropic.com/v1/messages', {
    'x-api-key': process.env.ANTHROPIC_API_KEY,
    'anthropic-version': '2023-06-01'
  }, body, 90000);
  if (!response.ok || data.type === 'error') throw providerError('anthropic', response.status, data.error);
  return data;
}

async function callFree(id, { messages, maxTokens, json = false, temperature }) {
  const provider = FREE_PROVIDERS[id];
  const model = process.env[provider.modelVar] || provider.model;
  const { response, data } = await post(id, provider.url, { Authorization: `Bearer ${process.env[provider.keyVar]}` }, {
    model,
    messages,
    max_tokens: maxTokens ?? provider.maxTokens,
    ...(json && { response_format: { type: 'json_object' } }),
    ...(typeof temperature === 'number' && { temperature }),
    ...provider.extra(model)
  }, 60000);
  const failure = (Array.isArray(data) ? data[0] : data)?.error;
  if (!response.ok || failure) {
    throw providerError(id, response.ok ? failure.code : response.status, { type: failure?.type, message: failure?.message });
  }
  const choice = data.choices?.[0];
  const text = choice?.message?.content;
  if (typeof text !== 'string' || !text.trim()) throw providerError(id, response.status, { message: `${provider.label} returned no text` });
  return { text, model: data.model || model, truncated: choice.finish_reason === 'length' };
}

module.exports = {
  ANTHROPIC_DEFAULT_MODEL, FREE_PROVIDERS, configuredProviders, notConfigured, providerError, callAnthropic, callFree
};

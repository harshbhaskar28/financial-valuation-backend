const { fetchRaw } = require('./http');
const { ApiError, normalizeTicker } = require('./errors');
const { getCompany } = require('./company');
const { curatedPeers } = require('./peers');

const DEFAULT_MODEL = 'claude-sonnet-4-6';

const string = { type: 'string' };
const number = { type: 'number' };
const strings = { type: 'array', items: string };
const object = properties => ({ type: 'object', properties, required: Object.keys(properties) });

const scenario = object({
  revenueGrowth: { type: 'array', items: number, minItems: 5, maxItems: 5, description: 'Percent per forecast year' },
  ebitdaMargin: { ...number, description: 'Percent' },
  wacc: { ...number, description: 'Percent' },
  terminalGrowth: { ...number, description: 'Percent, below wacc' },
  exitMultiple: { ...number, description: 'EV/EBITDA' },
  probability: { ...number, description: 'Between 0 and 1; the three scenarios sum to 1' },
  rationale: string
});

const TASKS = {
  scenarios: {
    instruction: 'Propose Bull, Base and Bear five-year DCF assumptions.',
    schema: object({ bull: scenario, base: scenario, bear: scenario })
  },
  memo: {
    instruction: 'Write an investment memo.',
    schema: object({
      summary: string, bullThesis: strings, bearThesis: strings, moat: string,
      risks: strings, valuationTakeaway: string
    })
  },
  peers: {
    instruction: 'Recommend comparable public companies and explain each choice.',
    schema: object({ peers: { type: 'array', items: object({ symbol: string, rationale: string }) } })
  },
  qa: {
    instruction: 'Answer the question using only the supplied data; say so if the data cannot answer it.',
    schema: object({ answer: string, citedMetrics: strings })
  }
};

async function callAnthropic(body) {
  if (!process.env.ANTHROPIC_API_KEY) {
    throw new ApiError(503, 'AI_NOT_CONFIGURED', 'AI analysis is unavailable: ANTHROPIC_API_KEY is not set');
  }
  let response;
  let data;
  try {
    response = await fetchRaw('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      timeout: 90000,
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': process.env.ANTHROPIC_API_KEY,
        'anthropic-version': '2023-06-01'
      },
      body: JSON.stringify(body)
    });
    data = await response.json();
  } catch {
    throw new ApiError(502, 'UPSTREAM_ERROR', 'Could not get a response from Anthropic');
  }
  if (!response.ok || data.type === 'error') throw anthropicError(response.status, data.error);
  return data;
}

// Auth failures are a server misconfiguration, so they are not reported as the caller's 401
function anthropicError(upstreamStatus, { type = null, message = 'Anthropic request failed' } = {}) {
  let status = 502;
  let code = 'AI_UPSTREAM_ERROR';
  if (upstreamStatus === 401 || upstreamStatus === 403) code = 'AI_AUTH_ERROR';
  else if (upstreamStatus === 402 || type === 'billing_error' || /credit balance|billing/i.test(message)) [status, code] = [402, 'AI_BILLING_ERROR'];
  else if (upstreamStatus === 429) [status, code] = [429, 'AI_RATE_LIMITED'];
  else if (upstreamStatus === 400 || upstreamStatus === 413) [status, code] = [upstreamStatus, 'AI_INVALID_REQUEST'];
  const error = new ApiError(status, code, message);
  error.details = { provider: 'anthropic', upstreamStatus, type };
  return error;
}

function summarize(company) {
  const { ticker, profile, quote, financials } = company;
  return {
    ticker,
    profile: { ...profile, description: profile.description?.slice(0, 600) ?? null },
    quote,
    currency: financials.currency,
    annual: financials.annual.slice(0, 5),
    ltm: financials.ltm
  };
}

async function runTask({ task, ticker, question, model }) {
  const definition = Object.hasOwn(TASKS, task) ? TASKS[task] : null;
  if (!definition) {
    throw new ApiError(400, 'INVALID_REQUEST', `Send "messages", or "task" set to one of: ${[...Object.keys(TASKS), 'driverCommentary'].join(', ')}`);
  }
  const symbol = normalizeTicker(ticker);
  if (task === 'qa' && !(typeof question === 'string' && question.trim())) {
    throw new ApiError(400, 'INVALID_REQUEST', '"question" is required for task "qa"');
  }
  if (!process.env.ANTHROPIC_API_KEY) await callAnthropic();

  const company = await getCompany(symbol);
  const extra = [
    task === 'qa' ? `Question: ${question.trim().slice(0, 2000)}` : '',
    task === 'peers' && curatedPeers(symbol) ? `Candidate peers: ${curatedPeers(symbol).symbols.join(', ')}` : ''
  ].filter(Boolean).join('\n');
  const usedModel = model || process.env.ANTHROPIC_MODEL || DEFAULT_MODEL;

  const data = await callAnthropic({
    model: usedModel,
    max_tokens: 4000,
    system: 'You are an equity research analyst. Base every figure on the supplied data.',
    tools: [{ name: 'submit_analysis', description: 'Return the analysis', input_schema: definition.schema }],
    tool_choice: { type: 'tool', name: 'submit_analysis' },
    messages: [{
      role: 'user',
      content: `${definition.instruction}\n${extra}\nCompany data (JSON):\n${JSON.stringify(summarize(company))}`
    }]
  });

  const result = data.content?.find(block => block.type === 'tool_use')?.input;
  if (!result || data.stop_reason === 'max_tokens') {
    throw new ApiError(502, 'AI_UPSTREAM_ERROR', 'Anthropic returned no structured result');
  }
  return { task, ticker: symbol, provider: 'anthropic', model: usedModel, result };
}

module.exports = { runTask, callAnthropic, TASKS, DEFAULT_MODEL };

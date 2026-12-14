import OpenAI from 'openai';
import { performance } from 'node:perf_hooks';

let cached = null;

function getClient(config) {
  const key = `${config.baseUrl}|${config.apiKey}`;
  if (!cached || cached.key !== key) {
    cached = {
      key,
      client: new OpenAI({
        apiKey: config.apiKey,
        baseURL: config.baseUrl,
        maxRetries: 0,
      }),
    };
  }
  return cached.client;
}

export function harnessModelAvailable(config) {
  return Boolean(config.apiKey && config.model);
}

export async function harnessChat({
  messages,
  tools = null,
  config,
  forceFinal = false,
  timeoutMs = null,
  responseFormat = null,
}) {
  if (!harnessModelAvailable(config)) {
    throw new Error('HARNESS_UNAVAILABLE: MIMO_API_KEY missing');
  }
  const started = performance.now();
  const body = {
    model: config.model,
    messages,
    temperature: forceFinal ? 0.2 : 0.3,
    max_tokens: forceFinal ? 900 : 700,
    thinking: { type: 'disabled' },
  };
  if (responseFormat) body.response_format = responseFormat;
  if (tools && tools.length > 0 && !forceFinal) {
    body.tools = tools;
    body.tool_choice = 'auto';
  }
  const response = await getClient(config).chat.completions.create(body, {
    timeout: timeoutMs ?? config.modelTimeoutMs,
  });
  const choice = response.choices?.[0];
  const message = choice?.message ?? { role: 'assistant', content: '' };
  return {
    message,
    usage: response.usage ?? null,
    model: response.model ?? config.model,
    latency_ms: Math.round(performance.now() - started),
  };
}

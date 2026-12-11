const BASE = (process.env.MIMO_BASE_URL || 'https://api.xiaomimimo.com/v1').replace(/\/+$/u, '');
const ENDPOINT = process.env.MIMO_ASR_ENDPOINT || `${BASE}/chat/completions`;
const KEY = process.env.MIMO_ASR_KEY || process.env.MIMO_API_KEY || '';
const MODEL = process.env.MIMO_ASR_MODEL || 'mimo-v2.5-asr';
const LANGUAGE = process.env.MIMO_ASR_LANGUAGE || 'auto';
const MAX_BASE64_BYTES = 10 * 1024 * 1024;

export function asrEnabled() {
  return Boolean(KEY);
}

export function getAsrConfig() {
  return {
    enabled: asrEnabled(),
    endpoint: ENDPOINT,
    model: MODEL,
    language: LANGUAGE,
  };
}

function mimeFor(format) {
  if (format === 'mp3') return 'audio/mpeg';
  return 'audio/wav';
}

function normalizeFormat(format) {
  const value = String(format ?? '').toLowerCase().replace(/^\./u, '');
  if (value === 'mp3' || value === 'mpeg') return 'mp3';
  return 'wav';
}

export async function transcribeAudio({
  buffer,
  format = 'wav',
  language = LANGUAGE,
  timeoutMs = 60000,
} = {}) {
  if (!KEY) throw new Error('ASR_NOT_CONFIGURED: MIMO_ASR_KEY / MIMO_API_KEY missing');
  if (!buffer || buffer.length === 0) throw new Error('ASR_EMPTY_AUDIO');
  const normalizedFormat = normalizeFormat(format);
  const base64 = Buffer.from(buffer).toString('base64');
  if (Buffer.byteLength(base64, 'utf8') > MAX_BASE64_BYTES) {
    throw new Error('ASR_AUDIO_TOO_LARGE: base64 audio exceeds 10MB');
  }

  const started = Date.now();
  const response = await fetch(ENDPOINT, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'api-key': KEY,
      authorization: `Bearer ${KEY}`,
    },
    body: JSON.stringify({
      model: MODEL,
      messages: [
        {
          role: 'user',
          content: [
            {
              type: 'input_audio',
              input_audio: { data: `data:${mimeFor(normalizedFormat)};base64,${base64}` },
            },
          ],
        },
      ],
      asr_options: { language: ['auto', 'zh', 'en'].includes(language) ? language : 'auto' },
    }),
    signal: AbortSignal.timeout(timeoutMs),
  });

  const body = await response.json().catch(() => null);
  if (!response.ok) {
    const message = body?.error?.message ?? body?.message ?? `MiMo ASR HTTP ${response.status}`;
    throw new Error(`ASR_FAILED: ${message}`);
  }
  const text = String(
    body?.choices?.[0]?.message?.content ??
      body?.choices?.[0]?.text ??
      body?.text ??
      '',
  ).trim();
  if (!text) throw new Error('ASR_EMPTY_RESULT');
  return {
    text,
    model: body?.model ?? MODEL,
    usage: body?.usage ?? {},
    latency_ms: Date.now() - started,
  };
}

export { MODEL as ASR_MODEL, LANGUAGE as ASR_LANGUAGE };

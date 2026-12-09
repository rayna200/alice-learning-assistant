const required = [
  'LLM_MODE',
  'MIMO_BASE_URL',
  'MIMO_CHAT_MODEL_FAST',
  'MIMO_CHAT_MODEL_STRONG',
  'MIMO_API_KEY',
];

const redacted = (name) => {
  const value = process.env[name];
  if (!value) return 'EMPTY';
  if (/KEY|TOKEN|SECRET/.test(name)) {
    return `SET (len=${value.length}, prefix=${value.slice(0, 3)}***)`;
  }
  return value;
};

console.log('--- env summary ---');
for (const name of required) {
  console.log(`${name}: ${redacted(name)}`);
}
for (const name of ['MIMO_ASR_KEY', 'MIMO_ASR_ENDPOINT', 'MIMO_ASR_MODEL', 'DEEPSEEK_API_KEY', 'BREEZE_API_KEY', 'BREEZE_VOICE_ID']) {
  console.log(`${name}: ${process.env[name] ? 'SET' : 'EMPTY'}`);
}

const base = (process.env.MIMO_BASE_URL || 'https://api.xiaomimimo.com/v1').replace(/\/$/, '');
const key = process.env.MIMO_API_KEY;
const fast = process.env.MIMO_CHAT_MODEL_FAST || 'mimo-v2.6-flash';

if (!key) {
  console.log('\nMIMO_API_KEY is empty; fill .env first.');
  process.exit(1);
}

async function request(path, init) {
  const started = Date.now();
  const res = await fetch(`${base}${path}`, {
    ...init,
    signal: AbortSignal.timeout(30000),
  });
  const text = await res.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }
  return { status: res.status, ok: res.ok, body, ms: Date.now() - started };
}

function headers(style) {
  const h = { 'content-type': 'application/json' };
  if (style === 'bearer') h.authorization = `Bearer ${key}`;
  else h['api-key'] = key;
  return h;
}

async function tryAuthStyle(path, init) {
  let result = await request(path, { ...init, headers: headers('bearer') });
  if (result.status === 401 || result.status === 403) {
    console.log('Bearer auth rejected; retrying with api-key header…');
    result = await request(path, { ...init, headers: headers('api-key') });
  }
  return result;
}

console.log('\n--- GET /models ---');
let models = await tryAuthStyle('/models', { method: 'GET' });
console.log(`status=${models.status} ${models.ms}ms`);
if (models.ok) {
  const ids = (models.body?.data ?? models.body?.models ?? [])
    .map((item) => item.id ?? item.name)
    .filter(Boolean);
  console.log('models:', ids.slice(0, 20).join(', ') || '(empty list)');
} else {
  console.log('model list unavailable:', typeof models.body === 'string' ? models.body.slice(0, 200) : models.body?.error?.message ?? models.body);
}

console.log('\n--- POST /chat/completions ---');
const chat = await tryAuthStyle('/chat/completions', {
  method: 'POST',
  body: JSON.stringify({
    model: fast,
    messages: [
      { role: 'system', content: '你是一个简洁的中文助教。' },
      { role: 'user', content: '用一句话解释 RAG。' },
    ],
    max_completion_tokens: 64,
    thinking: { type: 'disabled' },
  }),
});
console.log(`status=${chat.status} ${chat.ms}ms`);
if (chat.ok) {
  const choice = chat.body?.choices?.[0]?.message?.content;
  console.log('model:', chat.body?.model ?? fast);
  console.log('content:', String(choice ?? '').slice(0, 200));
  console.log('usage:', JSON.stringify(chat.body?.usage ?? {}));
} else {
  console.log('error:', typeof chat.body === 'string' ? chat.body.slice(0, 300) : chat.body?.error?.message ?? chat.body);
  process.exitCode = 1;
}

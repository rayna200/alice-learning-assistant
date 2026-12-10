const base = process.env.AGENT_BASE ?? 'http://127.0.0.1:8787';

async function json(path, init) {
  const res = await fetch(base + path, init);
  const body = await res.json();
  if (!res.ok) throw new Error(`${path} -> ${res.status}: ${JSON.stringify(body)}`);
  return body;
}

const conv = await json('/api/conversations', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ title: 'stream smoke', topic: 'RAG' }),
});
const unit = await json(`/api/conversations/${conv.id}/units`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ node_id: 'context-and-rag' }),
});

const started = Date.now();
const res = await fetch(`${base}/api/units/${unit.id}/turns/stream`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ text: '什么是 RAG？' }),
});
console.log('stream status:', res.status, res.headers.get('content-type'));
if (!res.ok || !res.body) throw new Error('stream failed to start');

const reader = res.body.getReader();
const decoder = new TextDecoder();
let buffer = '';
let text = '';
let firstDeltaMs = null;
let done = null;

while (true) {
  const { done: finished, value } = await reader.read();
  if (finished) break;
  buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n');
  const frames = buffer.split('\n\n');
  buffer = frames.pop() ?? '';
  for (const frame of frames) {
    let event = 'message';
    let data = '';
    for (const line of frame.split('\n')) {
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) data += line.slice(5).trim();
    }
    if (!data) continue;
    const payload = JSON.parse(data);
    if (event === 'start') {
      console.log('start:', payload.phase, `${Date.now() - started}ms`);
    } else if (event === 'delta') {
      if (firstDeltaMs === null) firstDeltaMs = Date.now() - started;
      text += payload.text ?? '';
    } else if (event === 'done') {
      done = payload;
    } else if (event === 'error') {
      throw new Error(payload.message ?? 'stream error');
    }
  }
}

const totalMs = Date.now() - started;
console.log('first delta:', firstDeltaMs, 'ms');
console.log('done:', totalMs, 'ms');
console.log('text chars:', text.length);
console.log('done answer chars:', done?.answer?.length ?? null);
console.log('phase:', done?.phase, 'llm:', JSON.stringify(done?.llm ?? {}));
console.log('text snippet:', text.slice(0, 120));

const checks = [
  ['sse content type', String(res.headers.get('content-type')).includes('text/event-stream')],
  ['first delta before done', firstDeltaMs !== null && firstDeltaMs < totalMs],
  ['delta text received', text.length > 20],
  ['done received', Boolean(done)],
  ['done answer matches stream', (done?.answer ?? '').trim() === text.trim()],
];
let failed = false;
for (const [name, ok] of checks) {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}`);
  if (!ok) failed = true;
}
if (failed) process.exitCode = 1;

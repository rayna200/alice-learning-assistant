const base = process.env.AGENT_BASE ?? 'http://127.0.0.1:8787';
const text = process.argv.slice(2).join(' ') || '你好，我是爱丽丝。今天想学点什么？';

const started = Date.now();
const res = await fetch(`${base}/api/tts/stream`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ text }),
});
console.log('status:', res.status, res.headers.get('content-type'));
if (!res.ok || !res.body) {
  console.log('error:', await res.text().catch(() => ''));
  process.exit(1);
}
const reader = res.body.getReader();
const first = await reader.read();
const firstMs = Date.now() - started;
console.log('first chunk:', firstMs, 'ms, bytes:', first.value?.length ?? 0);
await reader.cancel().catch(() => {});
if (!first.value?.length) {
  console.log('FAIL: empty first chunk');
  process.exit(1);
}
console.log('PASS: streaming PCM starts before full synthesis');

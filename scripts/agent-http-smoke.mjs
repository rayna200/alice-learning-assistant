const base = process.env.AGENT_BASE ?? 'http://127.0.0.1:8787';

async function json(path, init) {
  const res = await fetch(base + path, init);
  const body = await res.json();
  if (!res.ok) throw new Error(`${path} -> ${res.status}: ${JSON.stringify(body)}`);
  return body;
}

const health = await json('/api/health');
console.log('health:', health);

const html = await fetch(base + '/agent');
console.log('console:', html.status, (await html.text()).includes('爱丽丝') ? 'contains 爱丽丝' : 'missing 爱丽丝');

const conv = await json('/api/conversations', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ title: 'HTTP smoke', topic: 'RAG' }),
});
console.log('conversation:', conv.id);

const unit = await json(`/api/conversations/${conv.id}/units`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ node_id: 'context-and-rag' }),
});
console.log('unit:', unit.id);

const turn = await json(`/api/units/${unit.id}/turns`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ text: '什么是 RAG？' }),
});
console.log('turn:', turn.phase, turn.affect, turn.budget.elapsed_ms, 'ms');
console.log('llm:', JSON.stringify(turn.llm ?? { mode: 'mock' }));
console.log('answer:', turn.answer.slice(0, 80));
console.log('tools:', turn.trace.steps.map((s) => s.tool).join(', '));

const state = await json(`/api/conversations/${conv.id}/state`);
console.log('state:', { units: state.units.length, turns: state.turns.length, memory: state.memory.length, plan: state.plan.length });

const checks = [
  ['health ok', health.ok === true],
  ['console served', html.status === 200],
  ['unit created', Boolean(unit.id)],
  ['turn completed', turn.phase === 'explain' && turn.trace.steps.length >= 1],
  ['state persisted', state.turns.length === 1],
];
let failed = false;
for (const [name, ok] of checks) {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}`);
  if (!ok) failed = true;
}
if (failed) process.exitCode = 1;

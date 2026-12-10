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

const commandTurn = await json(`/api/units/${unit.id}/turns`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ text: '跳过这一段' }),
});
console.log('command:', commandTurn.phase, JSON.stringify(commandTurn.command ?? {}));

const state = await json(`/api/conversations/${conv.id}/state`);
console.log('state:', {
  units: state.units.length,
  turns: state.turns.length,
  messages: state.messages.length,
  memory: state.memory.length,
  plan: state.plan.length,
});
console.log('intents:', state.turns.map((t) => t.intent).join(', '));
console.log('message roles:', state.messages.map((m) => m.role).join(', '));
console.log('unit teaching_mode:', state.units[0]?.teaching_mode);

const list = await json('/api/conversations');
const listed = list.conversations.find((item) => item.id === conv.id);
console.log('conversation list:', list.conversations.length, 'listed messages:', listed?.message_count);

const checks = [
  ['health ok', health.ok === true],
  ['console served', html.status === 200],
  ['unit created', Boolean(unit.id)],
  ['turn completed', turn.phase === 'explain' && turn.trace.steps.length >= 1],
  ['command branch', commandTurn.phase === 'command'],
  ['turn intents persisted', state.turns.some((t) => t.intent === 'explain') && state.turns.some((t) => t.intent === 'command')],
  ['teaching_mode not overwritten', state.units[0]?.teaching_mode === 'explain'],
  ['state persisted', state.turns.length === 2],
  ['messages persisted', state.messages.length === 4],
  ['messages paired user/assistant', state.messages.every((m, i) => m.role === (i % 2 === 0 ? 'user' : 'assistant'))],
  ['conversation list exposes message count', listed?.message_count === 4],
];
let failed = false;
for (const [name, ok] of checks) {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}`);
  if (!ok) failed = true;
}
if (failed) process.exitCode = 1;

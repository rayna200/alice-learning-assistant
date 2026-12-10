import { resolve } from 'node:path';
import {
  freshDb,
  createConversation,
  createUnit,
  getUnitContext,
  getState,
  listConversations,
} from '../server/db.mjs';
import { runTurn } from '../server/agent.mjs';

const dbPath = resolve('data/agent-smoke.db');
const db = freshDb(dbPath);

const conversationId = createConversation(db, {
  title: 'Smoke: AI/Agent 学习',
  topic: 'RAG 与 Agent 循环',
});
const unitId = createUnit(db, { conversationId, nodeId: 'context-and-rag' });
const ctx = getUnitContext(db, unitId);

console.log('conversation:', conversationId);
console.log('unit:', unitId);
console.log('profile summary:', ctx.profile.history_summary);
console.log('plan items:', ctx.plan.length);
console.log('');

const prompts = [
  '什么是 RAG？',
  '看看今天的计划',
  '我上次卡在哪？',
  '考考我',
  '跳过这一段',
];

for (const prompt of prompts) {
  const result = await runTurn(db, { unitId, userText: prompt, mode: 'text' });
  console.log(`USER: ${prompt}`);
  console.log(`PHASE: ${result.phase} | AFFECT: ${result.affect} | LLM: ${result.llm?.mode ?? 'mock'} | ${result.budget.elapsed_ms}ms | steps=${result.budget.steps}`);
  console.log(`PREFACE: ${result.preface}`);
  console.log(`ANSWER: ${result.answer.replace(/\n/g, ' ')}`);
  console.log(`TOOLS: ${result.trace.steps.map((s) => `${s.tool}:${s.status}:${s.latency_ms}ms`).join(', ') || 'fast-path'}`);
  console.log(`CITATIONS: ${result.citations.length}`);
  console.log('');
}

const state = getState(db, conversationId);
const finalCtx = getUnitContext(db, unitId);
const conversations = listConversations(db);
console.log('turns persisted:', state.turns.length);
console.log('messages persisted:', state.messages.length);
console.log('recent turns in context:', finalCtx.recentTurns.length);
console.log('conversation list:', conversations.length);
console.log('memory rows:', state.memory.length);
console.log('plan rows:', state.plan.length);

const checks = [
  ['conversation created', Boolean(conversationId)],
  ['unit created', Boolean(unitId)],
  ['5 turns persisted', state.turns.length === 5],
  ['10 messages persisted', state.messages.length === 10],
  ['messages paired user/assistant', state.messages.every((message, index) => message.role === (index % 2 === 0 ? 'user' : 'assistant'))],
  ['recent turns loaded for context', finalCtx.recentTurns.length === 5],
  ['conversation list exposes message count', conversations.find((item) => item.id === conversationId)?.message_count === 10],
  ['memory written', state.memory.length > 0],
  ['plan present', state.plan.length > 0],
];
let failed = false;
for (const [name, ok] of checks) {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}`);
  if (!ok) failed = true;
}
if (failed) process.exitCode = 1;

db.close();

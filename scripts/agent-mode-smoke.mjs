import { resolve } from 'node:path';
import {
  freshDb,
  createConversation,
  createUnit,
  updateUnitMode,
  getUnit,
  addPlanItem,
  updatePlanItem,
  deletePlanItem,
} from '../server/db.mjs';
import { runTurn } from '../server/agent.mjs';

const dbPath = resolve('data/agent-mode-smoke.db');
const db = freshDb(dbPath);
const conversationId = createConversation(db, { title: 'Mode smoke' });
const unitId = createUnit(db, { conversationId, nodeId: 'context-and-rag' });

updateUnitMode(db, unitId, 'quiz');
const started = await runTurn(db, { unitId, userText: '开始测验' });

const added = addPlanItem(db, {
  date: '2026-12-15',
  activity: '测试计划项',
  targetMinutes: 15,
  nodeId: 'context-and-rag',
});
const updated = updatePlanItem(db, added.id, {
  activity: '测试计划项（已改）',
  target_minutes: 25,
  status: 'done',
});
const deleted = deletePlanItem(db, added.id);

const unit = getUnit(db, unitId);
const checks = [
  ['quiz mode is persisted', unit.teaching_mode === 'quiz'],
  ['no KB material fails closed', started.phase === 'quiz' && started.agent.action === 'error'],
  ['no fixture quiz fallback', started.answer.includes('出题失败') || started.answer.includes('知识库')],
  ['no active question on failure', started.active_question === null],
  ['plan item adds', Boolean(added.id)],
  ['plan item updates', updated?.activity === '测试计划项（已改）' && updated.target_minutes === 25 && updated.status === 'done'],
  ['plan item deletes', deleted === true],
];

let failedCheck = false;
for (const [name, ok] of checks) {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}`);
  if (!ok) failedCheck = true;
}
if (failedCheck) process.exitCode = 1;

db.close();

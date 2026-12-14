import test from 'node:test';
import assert from 'node:assert/strict';
import {
  IDLE_PROACTIVE_MS,
  PROACTIVE_COOLDOWN_MS,
  pickProactiveHint,
  shouldTriggerProactive,
} from '../client/src/agent/proactive.mjs';

test('proactive hint prefers today plan, then plan request, then weak point', () => {
  const today = '2026-12-15';
  const planHint = pickProactiveHint({
    plan: [
      { date: today, activity: '读 Agent 循环 3.1', target_minutes: 20, status: 'planned' },
      { date: today, activity: '复习错题', target_minutes: 20, status: 'planned' },
      { date: today, activity: '已完成的任务', target_minutes: 20, status: 'done' },
      { date: '2026-12-14', activity: '昨天的任务', target_minutes: 20, status: 'planned' },
    ],
    planRequests: [{ change: { activity: '复习：业务运用' } }],
    weakPoints: ['chunk 切分'],
    today,
  });
  assert.equal(planHint.kind, 'plan');
  assert.match(planHint.text, /今天还有 2 项计划没做/);
  assert.match(planHint.text, /读 Agent 循环 3\.1/);
  assert.notEqual(planHint.speech, '');

  const requestHint = pickProactiveHint({
    plan: [{ date: today, activity: '完成任务', status: 'done' }],
    planRequests: [{ change: { activity: '复习：业务运用（3/5）', target_minutes: 10 } }],
    weakPoints: ['chunk 切分'],
    today,
  });
  assert.equal(requestHint.kind, 'plan_request');
  assert.match(requestHint.text, /计划调整建议/);

  const weakHint = pickProactiveHint({
    plan: [],
    planRequests: [],
    weakPoints: ['chunk 切分'],
    today,
  });
  assert.equal(weakHint.kind, 'weak_point');
  assert.match(weakHint.text, /上次卡在「chunk 切分」/);

  assert.equal(pickProactiveHint({ plan: [], planRequests: [], weakPoints: [], today }), null);
});

test('proactive trigger respects idle duration, activity gates and cooldown', () => {
  const base = {
    enabled: true,
    visible: true,
    busy: false,
    listening: false,
    speaking: false,
    prompted: false,
    now: 1_000_000,
    lastActivityAt: 1_000_000 - IDLE_PROACTIVE_MS,
    lastProactiveAt: 0,
  };
  assert.equal(shouldTriggerProactive(base), true);
  assert.equal(shouldTriggerProactive({ ...base, enabled: false }), false);
  assert.equal(shouldTriggerProactive({ ...base, visible: false }), false);
  assert.equal(shouldTriggerProactive({ ...base, busy: true }), false);
  assert.equal(shouldTriggerProactive({ ...base, listening: true }), false);
  assert.equal(shouldTriggerProactive({ ...base, speaking: true }), false);
  assert.equal(shouldTriggerProactive({ ...base, prompted: true }), false);
  assert.equal(
    shouldTriggerProactive({ ...base, lastActivityAt: base.now - IDLE_PROACTIVE_MS + 1 }),
    false,
  );
  assert.equal(
    shouldTriggerProactive({
      ...base,
      lastProactiveAt: base.now - PROACTIVE_COOLDOWN_MS + 1,
    }),
    false,
  );
  assert.equal(
    shouldTriggerProactive({
      ...base,
      lastProactiveAt: base.now - PROACTIVE_COOLDOWN_MS,
    }),
    true,
  );
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { buildTurnOutcomePlan } from './turn-plan.mjs';

test('turn plan maps quiz outcome to VRM expression and motion', () => {
  const base = { text: 'a', speech: 'a', citations: [] };

  const happy = buildTurnOutcomePlan({ ...base, phaseAffect: 'curious', quizBand: 'full' });
  assert.equal(happy.affect, 'happy');
  assert.deepEqual(happy.motion, { name: 'nod', intensity: 1, duration_ms: 900 });
  assert.ok(happy.expression.happy > 0);

  for (const band of ['half', 'off_topic', 'skipped']) {
    const wrong = buildTurnOutcomePlan({ ...base, phaseAffect: 'curious', quizBand: band });
    assert.equal(wrong.affect, 'thinking');
    assert.equal(wrong.motion?.name, 'tilt_head');
    assert.ok(wrong.expression.surprised > 0);
  }

  const idle = buildTurnOutcomePlan({ ...base, phaseAffect: 'thinking', quizBand: null });
  assert.equal(idle.motion, null);
  assert.equal(idle.affect, 'thinking');
});

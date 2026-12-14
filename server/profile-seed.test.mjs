import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb, getPreferences } from './db.mjs';

test('fresh database does not seed stale Q/K/V memory', () => {
  const db = openDb(':memory:');
  try {
    assert.equal(getPreferences(db).proactive_enabled, true);
    const profile = db
      .prepare('SELECT weak_points_json, history_summary FROM learner_profile WHERE id = 1')
      .get();
    assert.equal(profile.weak_points_json, '[]');
    assert.equal(profile.history_summary, '');

    const memory = db
      .prepare("SELECT summary, weak_points_json FROM memory_summaries WHERE scope = 'profile' AND scope_id = '1'")
      .get();
    assert.equal(memory.summary, '');
    assert.equal(memory.weak_points_json, '[]');
  } finally {
    db.close();
  }
});

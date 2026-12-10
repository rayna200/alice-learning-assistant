import { resolve } from 'node:path';
import { openDb } from '../server/db.mjs';
import { setMaterialRole, softDeleteMaterial } from '../server/kb/store.mjs';

const apply = process.argv.includes('--apply');
const dbPath = resolve(process.env.AGENT_DB || 'data/agent-skeleton.db');
const db = openDb(dbPath);

const explicitDeletes = db
  .prepare(
    `SELECT id, title, status, error_code
     FROM materials
     WHERE deleted_at IS NULL
       AND (
         status = 'failed'
         OR title IN ('rag-sample', '43-落地总览-废弃', '_check1', '_check2', '_check3', '_check4', 'index_20261103_172611')
       )
     ORDER BY title`,
  )
  .all();

const duplicateCopies = db
  .prepare(
    `SELECT m.id, m.title, m.collection_id, m.created_at
     FROM materials m
     JOIN (
       SELECT collection_id, title, MIN(created_at) AS keep_at
       FROM materials
       WHERE deleted_at IS NULL AND collection_id IS NOT NULL
       GROUP BY collection_id, title
       HAVING COUNT(*) > 1
     ) d
       ON d.collection_id = m.collection_id
      AND d.title = m.title
      AND m.created_at > d.keep_at
     WHERE m.deleted_at IS NULL
     ORDER BY m.collection_id, m.title, m.created_at`,
  )
  .all();

const artifacts = db
  .prepare(
    `SELECT id, title FROM materials
     WHERE deleted_at IS NULL AND title IN ('_FACT_AUDIT', '_PLAN')`,
  )
  .all();

console.log(
  JSON.stringify(
    {
      mode: apply ? 'apply' : 'dry-run',
      explicit_deletes: explicitDeletes,
      duplicate_copies: duplicateCopies,
      artifacts,
    },
    null,
    2,
  ),
);

if (!apply) {
  console.log('\n未修改数据库；确认后加 --apply。');
  process.exit(0);
}

for (const item of [...explicitDeletes, ...duplicateCopies]) {
  softDeleteMaterial(db, item.id);
  console.log('DELETE', item.title, item.id);
}
for (const item of artifacts) {
  setMaterialRole(db, item.id, 'artifact');
  console.log('ARTIFACT', item.title, item.id);
}

db.prepare(
  `DELETE FROM collections
   WHERE NOT EXISTS (
     SELECT 1 FROM materials m
     WHERE m.collection_id = collections.id AND m.deleted_at IS NULL
   )`,
).run();

const active = db
  .prepare(
    `SELECT COUNT(*) AS n,
            SUM(CASE WHEN role <> 'artifact' THEN 1 ELSE 0 END) AS searchable
     FROM materials WHERE deleted_at IS NULL`,
  )
  .get();
console.log('ACTIVE', active);

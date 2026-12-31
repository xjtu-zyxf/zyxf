import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { app } from '../src/index.js';
import { signToken } from '../src/auth.js';
import { rebuildFolderSizes } from '../src/folderSizes.js';

const WORKER_DIR = join(dirname(fileURLToPath(import.meta.url)), '..');
const SCHEMA_SQL = readFileSync(join(WORKER_DIR, 'schema.sql'), 'utf8');
const MIGRATION_003 = readFileSync(join(WORKER_DIR, 'migrations', '003_folder_sizes.sql'), 'utf8');
const JWT_SECRET = 'test-secret-folder-sizes-0123456789';

function createD1(sqlite, sqlLog = []) {
  function makeStmt(sql, params = []) {
    return {
      bind(...values) {
        return makeStmt(sql, values);
      },
      async all() {
        const rows = sqlite.prepare(sql).all(...params);
        return { results: rows.map((row) => ({ ...row })), success: true, meta: {} };
      },
      async first() {
        const row = sqlite.prepare(sql).get(...params);
        return row ? { ...row } : null;
      },
      async run() {
        const info = sqlite.prepare(sql).run(...params);
        return {
          success: true,
          results: [],
          meta: { changes: Number(info.changes), last_row_id: Number(info.lastInsertRowid) },
        };
      },
    };
  }

  return {
    prepare(sql) {
      sqlLog.push(sql);
      return makeStmt(sql);
    },
    async batch(statements) {
      sqlite.exec('BEGIN');
      try {
        const results = [];
        for (const stmt of statements) results.push(await stmt.run());
        sqlite.exec('COMMIT');
        return results;
      } catch (err) {
        sqlite.exec('ROLLBACK');
        throw err;
      }
    },
    async exec(sql) {
      sqlite.exec(sql);
    },
  };
}

function seedLibrary(sqlite) {
  sqlite.exec(`
    INSERT INTO users (id, role, display_name, token_epoch, created_at, updated_at)
    VALUES ('usr_test', 'doc_admin', 'Tester', 0, 1, 1);
    INSERT INTO folders (id, name, parent_id, created_at, sort_order) VALUES
      (1, 'A', NULL, 1, 1),
      (2, 'B', 1, 1, 2),
      (3, 'C', 2, 1, 3),
      (4, 'D', NULL, 1, 4),
      (5, 'E', 4, 1, 5);
    INSERT INTO files (id, folder_id, name, oss_key, size, mime_type, ext, uploader, created_at, sort_order) VALUES
      (10, 3, 'c.pdf', 'zyxf/A/B/C/c.pdf', 30, 'application/pdf', 'pdf', 'tester', 1, 10),
      (11, 2, 'b.pdf', 'zyxf/A/B/b.pdf', 20, 'application/pdf', 'pdf', 'tester', 1, 11),
      (12, 1, 'a.pdf', 'zyxf/A/a.pdf', 10, 'application/pdf', 'pdf', 'tester', 1, 12),
      (13, 4, 'd.pdf', 'zyxf/D/d.pdf', 40, 'application/pdf', 'pdf', 'tester', 1, 13),
      (14, 5, 'e.pdf', 'zyxf/D/E/e.pdf', 5, 'application/pdf', 'pdf', 'tester', 1, 14),
      (15, NULL, 'root.pdf', 'zyxf/root.pdf', 100, 'application/pdf', 'pdf', 'tester', 1, 15);
  `);
}

function readSizes(sqlite) {
  return Object.fromEntries(
    sqlite.prepare('SELECT folder_id, size FROM folder_sizes ORDER BY folder_id').all()
      .map((row) => [row.folder_id, row.size])
  );
}

function makeEnv(db, extra = {}) {
  return {
    JWT_SECRET,
    JWT_EXPIRES_IN: '7d',
    CORS_ORIGIN: '*',
    DB: db,
    BUCKET: {
      async put() { return { size: 12 }; },
      async get() { return { body: new Uint8Array(0), httpMetadata: {}, customMetadata: {} }; },
      async delete() {},
      async list() { return { objects: [], truncated: false }; },
    },
    ...extra,
  };
}

async function makeAdminToken() {
  return await signToken(
    { sub: 'usr_test', id: 'usr_test', role: 'doc_admin', token_epoch: 0 },
    JWT_SECRET
  );
}

describe('folder_sizes persisted folder subtree sizes', () => {
  test('003 migration backfills nested folder totals and is idempotent', () => {
    const sqlite = new DatabaseSync(':memory:');
    sqlite.exec('PRAGMA foreign_keys = ON');
    sqlite.exec(`
      CREATE TABLE folders (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL,
        parent_id INTEGER,
        created_at INTEGER NOT NULL,
        sort_order INTEGER NOT NULL DEFAULT 0,
        FOREIGN KEY (parent_id) REFERENCES folders(id) ON DELETE CASCADE
      );
      CREATE TABLE files (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        folder_id INTEGER,
        name TEXT NOT NULL,
        oss_key TEXT NOT NULL UNIQUE,
        size INTEGER NOT NULL,
        FOREIGN KEY (folder_id) REFERENCES folders(id) ON DELETE CASCADE
      );
      INSERT INTO folders (id, name, parent_id, created_at, sort_order) VALUES
        (1, 'A', NULL, 1, 1),
        (2, 'B', 1, 1, 2),
        (3, 'C', 2, 1, 3),
        (4, 'D', NULL, 1, 4),
        (5, 'E', 4, 1, 5);
      INSERT INTO files (folder_id, name, oss_key, size) VALUES
        (3, 'c.pdf', 'c.pdf', 30),
        (2, 'b.pdf', 'b.pdf', 20),
        (1, 'a.pdf', 'a.pdf', 10),
        (4, 'd.pdf', 'd.pdf', 40),
        (5, 'e.pdf', 'e.pdf', 5),
        (NULL, 'root.pdf', 'root.pdf', 100);
    `);

    sqlite.exec(MIGRATION_003);
    assert.deepEqual(readSizes(sqlite), { 1: 60, 2: 50, 3: 30, 4: 45, 5: 5 });

    sqlite.exec(MIGRATION_003);
    assert.deepEqual(readSizes(sqlite), { 1: 60, 2: 50, 3: 30, 4: 45, 5: 5 });
  });

  test('folder contents reads persisted sizes without recursive CTE', async () => {
    const sqlite = new DatabaseSync(':memory:');
    sqlite.exec('PRAGMA foreign_keys = ON');
    sqlite.exec(SCHEMA_SQL);
    seedLibrary(sqlite);
    const sqlLog = [];
    const db = createD1(sqlite, sqlLog);
    await rebuildFolderSizes(db);

    sqlLog.length = 0;
    const res = await app.request('/api/folders/0/contents?sort=size&order=desc', {}, makeEnv(db));
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.deepEqual(body.folders.map((f) => [f.name, f.size]), [['A', 60], ['D', 45]]);
    assert.deepEqual(body.files.map((f) => f.name), ['root.pdf']);
    assert.ok(!sqlLog.some((sql) => sql.includes('WITH RECURSIVE')));

    const childRes = await app.request('/api/folders/1/contents', {}, makeEnv(db));
    assert.equal(childRes.status, 200);
    const childBody = await childRes.json();
    assert.deepEqual(childBody.folders.map((f) => [f.name, f.size]), [['B', 50]]);
  });

  test('upload, move and delete update persisted folder sizes', async () => {
    const sqlite = new DatabaseSync(':memory:');
    sqlite.exec('PRAGMA foreign_keys = ON');
    sqlite.exec(SCHEMA_SQL);
    seedLibrary(sqlite);
    const db = createD1(sqlite);
    await rebuildFolderSizes(db);
    const deletedR2 = [];
    const env = makeEnv(db, {
      BUCKET: {
        async put() { return { size: 12 }; },
        async get() { return { body: new Uint8Array(0), httpMetadata: {}, customMetadata: {} }; },
        async delete(keyOrKeys) {
          if (Array.isArray(keyOrKeys)) deletedR2.push(...keyOrKeys);
          else deletedR2.push(keyOrKeys);
        },
        async list() { return { objects: [], truncated: false }; },
      },
    });
    const token = await makeAdminToken();
    const authHeaders = { Authorization: `Bearer ${token}` };

    // 上传到 C：C +12 → B/A 同步增加，且使用不可变 UUID 对象键
    const uploadRes = await app.request(
      '/api/files/upload?filename=new.pdf&folder_id=3&size=12',
      { method: 'PUT', headers: authHeaders, body: new Uint8Array(12) },
      env
    );
    assert.equal(uploadRes.status, 201);
    const uploaded = await uploadRes.json();
    assert.match(uploaded.oss_key, /^zyxf\/obj\/[0-9a-f-]{36}\.pdf$/);
    assert.deepEqual(readSizes(sqlite), { 1: 72, 2: 62, 3: 42, 4: 45, 5: 5 });

    // 文件从 B 移到 D：B/A 减少 20，D 增加 20，旧语义 oss_key 原地保留不搬迁
    const moveFileRes = await app.request(
      '/api/files/11',
      {
        method: 'PATCH',
        headers: { ...authHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'b.pdf', folder_id: 4 }),
      },
      env
    );
    assert.equal(moveFileRes.status, 200);
    const movedFile = await moveFileRes.json();
    assert.equal(movedFile.oss_key, 'zyxf/A/B/b.pdf');
    assert.deepEqual(readSizes(sqlite), { 1: 52, 2: 42, 3: 42, 4: 65, 5: 5 });

    // 文件夹 E 从 D 移到 A：E 的 5 从 D 移到 A
    const moveFolderRes = await app.request(
      '/api/folders/5',
      {
        method: 'PATCH',
        headers: { ...authHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ parent_id: 1 }),
      },
      env
    );
    assert.equal(moveFolderRes.status, 200);
    assert.deepEqual(readSizes(sqlite), { 1: 57, 2: 42, 3: 42, 4: 60, 5: 5 });

    // 删除文件后同步更新并删除 R2 对象
    const delFileRes = await app.request(
      '/api/files/10',
      { method: 'DELETE', headers: authHeaders },
      env
    );
    assert.equal(delFileRes.status, 200);
    assert.deepEqual(readSizes(sqlite), { 1: 27, 2: 12, 3: 12, 4: 60, 5: 5 });
    assert.ok(deletedR2.includes('zyxf/A/B/C/c.pdf'));

    // 删除文件夹 B 及其子树 C 后，只剩余存续文件夹且祖先 A 已扣减，同时删除子树 R2 对象
    const delFolderRes = await app.request(
      '/api/folders/2',
      { method: 'DELETE', headers: authHeaders },
      env
    );
    assert.equal(delFolderRes.status, 200);
    assert.deepEqual(readSizes(sqlite), { 1: 15, 4: 60, 5: 5 });
    assert.ok(deletedR2.includes(uploaded.oss_key));
  });
});

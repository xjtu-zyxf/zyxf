import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { app } from '../src/index.js';
import { signToken } from '../src/auth.js';
import { createAccountMergeIntent } from '../src/accountMerge.js';

const WORKER_DIR = join(dirname(fileURLToPath(import.meta.url)), '..');
const SCHEMA_SQL = readFileSync(join(WORKER_DIR, 'schema.sql'), 'utf8');
const JWT_SECRET = 'test-secret-account-merge-0123456789';

function createD1(sqlite) {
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

function createDb() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec('PRAGMA foreign_keys = ON');
  sqlite.exec(SCHEMA_SQL);
  return { sqlite, db: createD1(sqlite) };
}

function makeEnv(db) {
  return { JWT_SECRET, JWT_EXPIRES_IN: '7d', CORS_ORIGIN: '*', DB: db };
}

async function tokenFor(userId, role = 'user', epoch = 0) {
  return await signToken({ sub: userId, id: userId, role, token_epoch: epoch }, JWT_SECRET);
}

function seedMergeScenario(sqlite) {
  sqlite.exec(`
    INSERT INTO users (id, role, display_name, avatar_url, email, token_epoch, created_at, updated_at) VALUES
      ('usr_target', 'user', 'Alice', NULL, NULL, 0, 1, 1),
      ('usr_source', 'super_admin', 'Bob', NULL, 'bob@example.com', 2, 1, 1),
      ('usr_other', 'user', 'Carol', NULL, NULL, 0, 1, 1);
    INSERT INTO user_identities (user_id, provider, provider_uid, login, display_name, created_at, updated_at) VALUES
      ('usr_target', 'qq', 'qq-target', 'alice_qq', 'Alice QQ', 1, 1),
      ('usr_source', 'github', 'gh-source', 'bob_gh', 'Bob GH', 1, 1),
      ('usr_other', 'qq', 'qq-other', 'carol_qq', 'Carol QQ', 1, 1);
    INSERT INTO user_org_roles (user_id, department_id, position, is_primary, created_at, updated_at) VALUES
      ('usr_target', 'office', 'member', 1, 1, 1),
      ('usr_source', 'office', 'member', 1, 1, 1),
      ('usr_source', 'ops', 'head', 0, 1, 1);
  `);
  const sourceIdentity = sqlite.prepare(
    "SELECT id FROM user_identities WHERE user_id = 'usr_source' AND provider = 'github'"
  ).get();
  return sourceIdentity.id;
}

describe('confirmed account merge', () => {
  test('preview requires target session; confirm atomically merges identities, roles, org titles and deletes source', async () => {
    const { sqlite, db } = createDb();
    const identityId = seedMergeScenario(sqlite);
    const env = makeEnv(db);
    const targetToken = await tokenFor('usr_target', 'user', 0);
    const otherToken = await tokenFor('usr_other', 'user', 0);
    const sourceToken = await tokenFor('usr_source', 'super_admin', 2);
    const ticket = await createAccountMergeIntent(db, {
      targetUserId: 'usr_target',
      sourceUserId: 'usr_source',
      identityId,
      provider: 'github',
    });

    const unauth = await app.request(`/api/auth/merge/${ticket}`, {}, env);
    assert.equal(unauth.status, 401);

    const forbidden = await app.request(
      `/api/auth/merge/${ticket}`,
      { headers: { Authorization: `Bearer ${otherToken}` } },
      env
    );
    assert.equal(forbidden.status, 403);

    const previewRes = await app.request(
      `/api/auth/merge/${ticket}`,
      { headers: { Authorization: `Bearer ${targetToken}` } },
      env
    );
    assert.equal(previewRes.status, 200);
    const preview = (await previewRes.json()).merge;
    assert.equal(preview.provider, 'github');
    assert.equal(preview.target.display_name, 'Alice');
    assert.equal(preview.source.display_name, 'Bob');
    assert.equal(preview.source.role, 'super_admin');
    assert.deepEqual(preview.source.identities.map((identity) => identity.provider), ['github']);

    const forbiddenConfirm = await app.request(
      `/api/auth/merge/${ticket}`,
      { method: 'POST', headers: { Authorization: `Bearer ${otherToken}` } },
      env
    );
    assert.equal(forbiddenConfirm.status, 403);

    const confirmRes = await app.request(
      `/api/auth/merge/${ticket}`,
      { method: 'POST', headers: { Authorization: `Bearer ${targetToken}` } },
      env
    );
    assert.equal(confirmRes.status, 200);
    const { auth_code: authCode } = await confirmRes.json();
    assert.ok(authCode);

    const exchangeRes = await app.request(
      '/api/auth/oauth/exchange',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ auth_code: authCode }),
      },
      env
    );
    assert.equal(exchangeRes.status, 200);
    const { token: newToken, user: mergedUser } = await exchangeRes.json();
    assert.equal(mergedUser.id, 'usr_target');
    assert.equal(mergedUser.role, 'super_admin');
    assert.equal(
      sqlite.prepare("SELECT token_epoch FROM users WHERE id = 'usr_target'").get().token_epoch,
      1
    );
    assert.equal(mergedUser.display_name, 'Alice');
    assert.equal(mergedUser.email, 'bob@example.com');
    assert.deepEqual(
      mergedUser.identities.map((identity) => identity.provider).sort(),
      ['github', 'qq']
    );
    assert.deepEqual(
      mergedUser.org_roles.map((role) => [role.department_id, role.position, Boolean(role.is_primary)]),
      [['office', 'member', true], ['ops', 'head', false]]
    );

    assert.equal(
      sqlite.prepare("SELECT COUNT(*) AS n FROM users WHERE id = 'usr_source'").get().n,
      0
    );
    assert.equal(
      sqlite.prepare("SELECT COUNT(*) AS n FROM user_identities WHERE user_id = 'usr_source'").get().n,
      0
    );
    const audit = sqlite.prepare("SELECT actor_id, action, target_user_id FROM admin_audit_logs WHERE action = 'account.merge'").get();
    assert.deepEqual({ ...audit }, { actor_id: 'usr_target', action: 'account.merge', target_user_id: 'usr_source' });

    // old target/source tokens are invalid, and the ticket is single-use
    for (const staleToken of [targetToken, sourceToken]) {
      const stale = await app.request(
        '/api/auth/identities',
        { headers: { Authorization: `Bearer ${staleToken}` } },
        env
      );
      assert.equal(stale.status, 401);
    }
    const replay = await app.request(
      `/api/auth/merge/${ticket}`,
      { method: 'POST', headers: { Authorization: `Bearer ${newToken}` } },
      env
    );
    assert.equal(replay.status, 404);
  });

  test('rejects merge when the two accounts have different identities for the same provider', async () => {
    const { sqlite, db } = createDb();
    sqlite.exec(`
      INSERT INTO users (id, role, display_name, token_epoch, created_at, updated_at) VALUES
        ('usr_target', 'user', 'Alice', 0, 1, 1),
        ('usr_source', 'user', 'Bob', 0, 1, 1);
      INSERT INTO user_identities (user_id, provider, provider_uid, login, created_at, updated_at) VALUES
        ('usr_target', 'github', 'gh-target', 'alice_gh', 1, 1),
        ('usr_source', 'github', 'gh-source', 'bob_gh', 1, 1),
        ('usr_source', 'qq', 'qq-source', 'bob_qq', 1, 1);
    `);
    const sourceQq = sqlite.prepare(
      "SELECT id FROM user_identities WHERE user_id = 'usr_source' AND provider = 'qq'"
    ).get();
    const env = makeEnv(db);
    const targetToken = await tokenFor('usr_target', 'user', 0);
    const ticket = await createAccountMergeIntent(db, {
      targetUserId: 'usr_target',
      sourceUserId: 'usr_source',
      identityId: sourceQq.id,
      provider: 'qq',
    });

    for (const method of ['GET', 'POST']) {
      const res = await app.request(
        `/api/auth/merge/${ticket}`,
        { method, headers: { Authorization: `Bearer ${targetToken}` } },
        env
      );
      assert.equal(res.status, 409);
    }
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM users WHERE id = 'usr_source'").get().n, 1);
  });

  test('rejects expired tickets and tickets whose source identity no longer belongs to the source account', async () => {
    const { sqlite, db } = createDb();
    const identityId = seedMergeScenario(sqlite);
    const env = makeEnv(db);
    const targetToken = await tokenFor('usr_target', 'user', 0);
    const expired = await createAccountMergeIntent(db, {
      targetUserId: 'usr_target',
      sourceUserId: 'usr_source',
      identityId,
      provider: 'github',
      ttlMs: -1,
    });
    const expiredRes = await app.request(
      `/api/auth/merge/${expired}`,
      { headers: { Authorization: `Bearer ${targetToken}` } },
      env
    );
    assert.equal(expiredRes.status, 404);

    const stale = await createAccountMergeIntent(db, {
      targetUserId: 'usr_target',
      sourceUserId: 'usr_source',
      identityId,
      provider: 'github',
    });
    sqlite.exec("UPDATE user_identities SET user_id = 'usr_other' WHERE id = " + Number(identityId));
    const staleRes = await app.request(
      `/api/auth/merge/${stale}`,
      { method: 'POST', headers: { Authorization: `Bearer ${targetToken}` } },
      env
    );
    assert.equal(staleRes.status, 404);
  });
});

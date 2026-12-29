import { dbAll, dbBatch, dbGet, dbRun } from './db.js';
import { ACCOUNT_MERGE_TICKET_TTL_MS } from './constants.js';
import { randomBase64Url, sha256Hex } from './oauth/crypto.js';
import { createExchangeCode, getUserPublicProfile } from './oauth/users.js';

const ROLE_RANK = { user: 0, doc_admin: 1, super_admin: 2 };

function mergeError(status, code, message) {
  const err = new Error(message);
  err.status = status;
  err.code = code;
  return err;
}

function invalidTicketError() {
  return mergeError(404, 'account_merge_invalid', '合并请求已失效，请重新发起绑定');
}

export async function createAccountMergeIntent(
  db,
  { targetUserId, sourceUserId, identityId, provider, now = Date.now(), ttlMs = ACCOUNT_MERGE_TICKET_TTL_MS }
) {
  if (!targetUserId || !sourceUserId || targetUserId === sourceUserId || !identityId || !provider) {
    throw new Error('Invalid account merge intent');
  }
  const raw = randomBase64Url(32);
  const codeHash = await sha256Hex(raw);
  await dbRun(
    db,
    `INSERT INTO account_merge_intents
      (code_hash, target_user_id, source_user_id, identity_id, provider, expires_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    codeHash,
    targetUserId,
    sourceUserId,
    identityId,
    provider,
    now + ttlMs,
    now
  );
  return raw;
}

function summarizeUser(user, identities) {
  const primary = identities[0] || null;
  return {
    display_name: user.display_name || primary?.display_name || primary?.login || null,
    avatar_url: user.avatar_url || primary?.avatar_url || null,
    role: user.role,
    identities: identities.map((identity) => ({
      provider: identity.provider,
      login: identity.login || null,
      display_name: identity.display_name || null,
      avatar_url: identity.avatar_url || null,
    })),
  };
}

async function buildMergeContext(db, userId, rawTicket, now) {
  if (typeof rawTicket !== 'string' || rawTicket.length < 16) throw invalidTicketError();
  const codeHash = await sha256Hex(rawTicket);
  const intent = await dbGet(
    db,
    `SELECT code_hash, target_user_id, source_user_id, identity_id, provider, expires_at, created_at
     FROM account_merge_intents
     WHERE code_hash = ? AND expires_at > ?`,
    codeHash,
    now
  );
  if (!intent) throw invalidTicketError();
  if (intent.target_user_id !== userId) {
    throw mergeError(403, 'account_merge_forbidden', '当前登录账户无权确认该合并请求');
  }

  const identity = await dbGet(
    db,
    'SELECT id, user_id, provider FROM user_identities WHERE id = ?',
    intent.identity_id
  );
  if (
    !identity ||
    identity.user_id !== intent.source_user_id ||
    identity.provider !== intent.provider
  ) {
    throw invalidTicketError();
  }

  const target = await dbGet(
    db,
    'SELECT id, role, display_name, avatar_url, email, token_epoch FROM users WHERE id = ?',
    intent.target_user_id
  );
  const source = await dbGet(
    db,
    'SELECT id, role, display_name, avatar_url, email, token_epoch FROM users WHERE id = ?',
    intent.source_user_id
  );
  if (!target || !source || target.id === source.id) throw invalidTicketError();

  const targetIdentities = await dbAll(
    db,
    `SELECT provider, login, display_name, avatar_url
     FROM user_identities WHERE user_id = ? ORDER BY created_at ASC, id ASC`,
    target.id
  );
  const sourceIdentities = await dbAll(
    db,
    `SELECT provider, login, display_name, avatar_url
     FROM user_identities WHERE user_id = ? ORDER BY created_at ASC, id ASC`,
    source.id
  );
  const targetProviders = new Set(targetIdentities.map((identityRow) => identityRow.provider));
  if (sourceIdentities.some((identityRow) => targetProviders.has(identityRow.provider))) {
    throw mergeError(
      409,
      'account_merge_provider_conflict',
      '两个账户都绑定了同一登录方式，请先解绑其中一个后再试'
    );
  }

  return { codeHash, intent, target, source, targetIdentities, sourceIdentities };
}

export async function previewAccountMerge(db, userId, rawTicket, now = Date.now()) {
  const context = await buildMergeContext(db, userId, rawTicket, now);
  return {
    provider: context.intent.provider,
    expires_at: context.intent.expires_at,
    target: summarizeUser(context.target, context.targetIdentities),
    source: summarizeUser(context.source, context.sourceIdentities),
  };
}

function appendOrgRoleMergeStatements(statements, targetRoles, sourceRoles, now, targetUserId) {
  const roleKey = (role) => `${role.department_id}\u0000${role.position}`;
  const finalRoles = [];
  const byKey = new Map();
  for (const role of targetRoles) {
    const item = {
      ...role,
      origin: 'target',
      originalPrimary: Boolean(role.is_primary),
      is_primary: Boolean(role.is_primary),
    };
    byKey.set(roleKey(role), item);
    finalRoles.push(item);
  }
  for (const role of sourceRoles) {
    const existing = byKey.get(roleKey(role));
    if (existing) {
      if (role.is_primary) existing.is_primary = true;
      continue;
    }
    const item = {
      ...role,
      origin: 'source',
      originalPrimary: Boolean(role.is_primary),
      is_primary: Boolean(role.is_primary),
    };
    byKey.set(roleKey(role), item);
    finalRoles.push(item);
  }
  if (finalRoles.length === 0) return;

  const primaryRole = finalRoles.find((role) => role.is_primary) || finalRoles[0];
  for (const role of finalRoles) {
    const desiredPrimary = role === primaryRole ? 1 : 0;
    if (role.origin === 'source') {
      statements.push({
        sql: 'UPDATE user_org_roles SET user_id = ?, is_primary = ?, updated_at = ? WHERE id = ?',
        params: [targetUserId, desiredPrimary, now, role.id],
      });
    } else if (Boolean(role.originalPrimary) !== Boolean(desiredPrimary)) {
      statements.push({
        sql: 'UPDATE user_org_roles SET is_primary = ?, updated_at = ? WHERE id = ?',
        params: [desiredPrimary, now, role.id],
      });
    }
  }
}

export async function confirmAccountMerge(db, userId, rawTicket, now = Date.now()) {
  const context = await buildMergeContext(db, userId, rawTicket, now);
  const consumed = await dbGet(
    db,
    'DELETE FROM account_merge_intents WHERE code_hash = ? AND expires_at > ? RETURNING code_hash',
    context.codeHash,
    now
  );
  if (!consumed) throw invalidTicketError();

  const targetRoles = await dbAll(
    db,
    'SELECT id, department_id, position, is_primary FROM user_org_roles WHERE user_id = ? ORDER BY id ASC',
    context.target.id
  );
  const sourceRoles = await dbAll(
    db,
    'SELECT id, department_id, position, is_primary FROM user_org_roles WHERE user_id = ? ORDER BY id ASC',
    context.source.id
  );

  const sourceRank = ROLE_RANK[context.source.role] ?? 0;
  const targetRank = ROLE_RANK[context.target.role] ?? 0;
  const mergedRole = sourceRank > targetRank ? context.source.role : context.target.role;
  const statements = [
    {
      sql: 'UPDATE user_identities SET user_id = ?, updated_at = ? WHERE user_id = ?',
      params: [context.target.id, now, context.source.id],
    },
  ];
  appendOrgRoleMergeStatements(statements, targetRoles, sourceRoles, now, context.target.id);
  statements.push({
    sql: `UPDATE users
          SET role = ?, display_name = ?, avatar_url = ?, email = ?, token_epoch = ?, updated_at = ?
          WHERE id = ?`,
    params: [
      mergedRole,
      context.target.display_name || context.source.display_name || null,
      context.target.avatar_url || context.source.avatar_url || null,
      context.target.email || context.source.email || null,
      (context.target.token_epoch || 0) + 1,
      now,
      context.target.id,
    ],
  });
  statements.push({
    sql: `INSERT INTO admin_audit_logs (actor_id, action, target_user_id, detail_json, created_at)
          VALUES (?, 'account.merge', ?, ?, ?)`,
    params: [
      context.target.id,
      context.source.id,
      JSON.stringify({
        provider: context.intent.provider,
        source_user_id: context.source.id,
        source_display_name: context.source.display_name || null,
        merged_role: mergedRole,
        moved_providers: context.sourceIdentities.map((identityRow) => identityRow.provider),
      }),
      now,
    ],
  });
  statements.push({
    sql: 'DELETE FROM users WHERE id = ?',
    params: [context.source.id],
  });
  await dbBatch(db, statements);

  const authCode = await createExchangeCode(db, context.target.id);
  return {
    authCode,
    user: await getUserPublicProfile(db, context.target.id),
  };
}

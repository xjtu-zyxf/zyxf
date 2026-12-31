import { dbAll, dbBatch } from './db.js';

/**
 * 重建所有文件夹的后代文件累计大小（供批量对账 syncBucketToD1 与初始化调用，不在高频读写路径使用）。
 */
export async function rebuildFolderSizes(db) {
  const selectSql = `
    WITH RECURSIVE sub(root_id, id) AS (
      SELECT id AS root_id, id FROM folders
      UNION ALL
      SELECT s.root_id, f.id FROM folders f JOIN sub s ON f.parent_id = s.id
    )
    SELECT s.root_id AS folder_id, COALESCE(SUM(fl.size), 0) AS size
    FROM sub s
    LEFT JOIN files fl ON fl.folder_id = s.id
    GROUP BY s.root_id
  `;
  return await dbBatch(db, [
    { sql: 'DELETE FROM folder_sizes' },
    { sql: `INSERT INTO folder_sizes (folder_id, size) ${selectSql}` },
  ]);
}

/**
 * 沿 parent_id 向上获取祖先链 ID 列表（含 folderId 自身），单条递归 CTE 避免串行 N+1。
 */
export async function getAncestorFolderIds(db, folderId) {
  if (folderId === null || folderId === undefined) return [];
  const rows = await dbAll(
    db,
    `WITH RECURSIVE anc(id, parent_id, depth) AS (
       SELECT id, parent_id, 0 FROM folders WHERE id = ?
       UNION ALL
       SELECT f.id, f.parent_id, anc.depth + 1
       FROM folders f
       JOIN anc ON f.id = anc.parent_id
       WHERE anc.depth < 64
     )
     SELECT id FROM anc ORDER BY depth ASC`,
    folderId
  );
  const seen = new Set();
  const ids = [];
  for (const r of rows) {
    if (r?.id !== undefined && r?.id !== null && !seen.has(r.id)) {
      seen.add(r.id);
      ids.push(r.id);
    }
  }
  return ids;
}

/**
 * 计算移动前/后两条祖先链的差集，跳过公共祖先以减少无谓写入。
 */
export function diffAncestorSets(fromIds, toIds) {
  const fromSet = new Set(fromIds);
  const toSet = new Set(toIds);
  return {
    removeIds: fromIds.filter((id) => !toSet.has(id)),
    addIds: toIds.filter((id) => !fromSet.has(id)),
  };
}

/**
 * 生成增量更新 folder_sizes 的 UPSERT 语句（可与主写入放进同一个 dbBatch 原子执行）。
 */
export function buildFolderSizeDeltaStatements(ids, delta) {
  const d = Number(delta) || 0;
  if (!d || !Array.isArray(ids) || !ids.length) return [];
  return ids.map((id) => ({
    sql: `INSERT INTO folder_sizes (folder_id, size) VALUES (?, MAX(0, ?))
          ON CONFLICT(folder_id) DO UPDATE SET size = MAX(0, size + ?)`,
    params: [id, d, d],
  }));
}

/**
 * 生成使用 SQL 子查询读取当前文件/文件夹大小的原子增减语句（避免并发删除/移动双扣）。
 */
export function buildFileSizeDeltaFromQueryStatements(ids, fileId, sign) {
  if (!Array.isArray(ids) || !ids.length) return [];
  const op = sign < 0 ? '-' : '+';
  const initVal = sign < 0 ? '0' : `COALESCE((SELECT size FROM files WHERE id = ?), 0)`;
  return ids.map((id) => ({
    sql: `INSERT INTO folder_sizes (folder_id, size) VALUES (?, ${initVal})
          ON CONFLICT(folder_id) DO UPDATE SET size = MAX(0, size ${op} COALESCE((SELECT size FROM files WHERE id = ?), 0))`,
    params: sign < 0 ? [id, fileId] : [id, fileId, fileId],
  }));
}

export function buildFolderSizeDeltaFromSubtreeStatements(ids, subtreeFolderId, sign) {
  if (!Array.isArray(ids) || !ids.length) return [];
  const op = sign < 0 ? '-' : '+';
  const initVal = sign < 0 ? '0' : `COALESCE((SELECT size FROM folder_sizes WHERE folder_id = ?), 0)`;
  return ids.map((id) => ({
    sql: `INSERT INTO folder_sizes (folder_id, size) VALUES (?, ${initVal})
          ON CONFLICT(folder_id) DO UPDATE SET size = MAX(0, size ${op} COALESCE((SELECT size FROM folder_sizes WHERE folder_id = ?), 0))`,
    params: sign < 0 ? [id, subtreeFolderId] : [id, subtreeFolderId, subtreeFolderId],
  }));
}

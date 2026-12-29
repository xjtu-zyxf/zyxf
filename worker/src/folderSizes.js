import { dbBatch } from './db.js';

/**
 * 重建所有文件夹的后代文件累计大小（仅供结构性写入后调用，不在读路径使用）。
 * 写入路径在同一批语句中更新汇总表，读路径只做普通 JOIN。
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

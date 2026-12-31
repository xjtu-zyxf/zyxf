import { Hono } from 'hono';
import { requireAdmin } from '../auth.js';
import { dbAll, dbBatch, dbRun } from '../db.js';
import { getContentType } from '../extPolicy.js';
import { getImmutableObjectPrefix, listStorageObjects } from '../storage.js';
import { invalidateLibraryCaches } from '../cache.js';
import { rebuildFolderSizes } from '../folderSizes.js';

const app = new Hono();
const BATCH_CHUNK_SIZE = 100;

async function runInBatches(db, statements) {
  for (let i = 0; i < statements.length; i += BATCH_CHUNK_SIZE) {
    await dbBatch(db, statements.slice(i, i + BATCH_CHUNK_SIZE));
  }
}

export async function syncBucketToD1(env) {
  const prefix = env.R2_KEY_PREFIX || 'zyxf/';
  const immutablePrefix = getImmutableObjectPrefix(prefix);
  const [objects, dbFiles, dbFolders] = await Promise.all([
    listStorageObjects(env, prefix),
    dbAll(env.DB, 'SELECT id, folder_id, name, oss_key FROM files'),
    dbAll(env.DB, 'SELECT id, parent_id, name FROM folders'),
  ]);

  const existingKeys = new Set(dbFiles.map((f) => f.oss_key));
  const storageKeys = new Set(objects.map((o) => o.key).filter((k) => !k.endsWith('/')));

  // 在内存中构建 (parent_id, name) -> id 映射，消灭逐文件逐层 SELECT 往返。
  const folderMap = new Map();
  for (const f of dbFolders) {
    folderMap.set(`${f.parent_id ?? 'root'}\0${f.name}`, f.id);
  }

  let addedFiles = 0;
  let addedFolders = 0;
  let removedFiles = 0;
  const removedFolderPaths = [];
  const fileInsertStatements = [];
  const now = Date.now();

  // 1. 查找存储有但 DB 没有的文件（跳过不可变 UUID 对象前缀 obj/）
  for (const obj of objects) {
    if (obj.key.endsWith('/')) continue; // 占位符跳过
    if (existingKeys.has(obj.key)) continue;
    if (obj.key.startsWith(immutablePrefix)) continue;

    const relativeKey = obj.key.startsWith(prefix) ? obj.key.slice(prefix.length) : obj.key;
    const segments = relativeKey.split('/').filter(Boolean);
    const filename = segments.pop();
    if (!filename) continue;

    let parentId = null;
    for (const seg of segments) {
      const mapKey = `${parentId ?? 'root'}\0${seg}`;
      let fid = folderMap.get(mapKey);
      if (fid === undefined) {
        const r = await dbRun(
          env.DB,
          'INSERT INTO folders (name, parent_id, created_at, sort_order) VALUES (?, ?, ?, 0)',
          seg,
          parentId,
          now
        );
        fid = r.lastInsertRowid;
        folderMap.set(mapKey, fid);
        addedFolders += 1;
      }
      parentId = fid;
    }

    const extMatch = filename.match(/\.([a-zA-Z0-9]+)$/);
    const ext = extMatch ? extMatch[1].toLowerCase() : '';
    fileInsertStatements.push({
      sql: `INSERT INTO files (folder_id, name, oss_key, size, mime_type, ext, uploader, created_at, sort_order)
            VALUES (?, ?, ?, ?, ?, ?, 'sync', ?, 0)`,
      params: [parentId, filename, obj.key, obj.size || 0, getContentType(ext), ext, now],
    });
    addedFiles += 1;
  }

  if (fileInsertStatements.length > 0) {
    await runInBatches(env.DB, fileInsertStatements);
  }

  // 2. 查找 DB 有但存储已删除的文件（删除失联记录）
  const deleteStatements = [];
  for (const f of dbFiles) {
    if (!storageKeys.has(f.oss_key)) {
      deleteStatements.push({ sql: 'DELETE FROM files WHERE id = ?', params: [f.id] });
      removedFiles += 1;
    }
  }
  if (deleteStatements.length > 0) {
    await runInBatches(env.DB, deleteStatements);
  }

  if (addedFolders > 0 || addedFiles > 0 || removedFiles > 0) {
    await rebuildFolderSizes(env.DB);
  }

  return {
    scanned: objects.length,
    added: {
      folders: addedFolders,
      files: addedFiles,
    },
    removed: {
      files: removedFiles,
      folders: removedFolderPaths.length,
      folder_paths: removedFolderPaths,
    },
    repaired_files: 0,
  };
}

app.post('/', requireAdmin, async (c) => {
  const result = await syncBucketToD1(c.env);
  await invalidateLibraryCaches(c);
  return c.json(result);
});

export default app;

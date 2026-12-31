import { Hono } from 'hono';
import { dbAll, dbGet, dbRun, dbBatch } from '../db.js';
import { requireAdmin } from '../auth.js';
import { readEdgeCache, respondWithEdgeCache, invalidateLibraryCaches } from '../cache.js';
import { TREE_CACHE_TTL_SEC } from '../constants.js';
import {
  buildFolderSizeDeltaFromSubtreeStatements,
  diffAncestorSets,
  getAncestorFolderIds,
} from '../folderSizes.js';
import { deleteStorageObjects } from '../storage.js';
import { logWarn } from '../logger.js';

const app = new Hono();

// 获取整棵目录树（供前端侧边栏与完整导航使用，格式与 Node 版 getFolderTreePayload 一致）
app.get('/tree', async (c) => {
  const cached = await readEdgeCache(c, '/api/folders/tree');
  if (cached) return cached;

  const [folders, files] = await Promise.all([
    dbAll(c.env.DB, 'SELECT id, name, parent_id, sort_order FROM folders'),
    dbAll(c.env.DB, 'SELECT id, name, ext, size, folder_id, sort_order FROM files'),
  ]);

  const cellCompare = (a, b) => {
    const soA = typeof a.sort_order === 'number' ? a.sort_order : 0;
    const soB = typeof b.sort_order === 'number' ? b.sort_order : 0;
    if (soA !== soB) return soA - soB;
    const an = String(a.name || '').toLowerCase();
    const bn = String(b.name || '').toLowerCase();
    if (an < bn) return -1;
    if (an > bn) return 1;
    return (a.id || 0) - (b.id || 0);
  };

  const childrenOf = new Map();
  for (const f of folders) {
    const pid = f.parent_id ?? null;
    if (!childrenOf.has(pid)) childrenOf.set(pid, []);
    childrenOf.get(pid).push(f);
  }

  const filesOf = new Map();
  for (const f of files) {
    const fid = f.folder_id ?? null;
    if (!filesOf.has(fid)) filesOf.set(fid, []);
    filesOf.get(fid).push(f);
  }

  const nodeFiles = (f) => ({
    id: f.id,
    name: f.name,
    ext: f.ext,
    size: f.size,
    folder_id: f.folder_id,
  });

  const build = (parentId) => {
    const rows = (childrenOf.get(parentId) || []).slice().sort(cellCompare);
    return rows.map((f) => ({
      id: f.id,
      name: f.name,
      children: build(f.id),
      files: (filesOf.get(f.id) || []).slice().sort(cellCompare).map(nodeFiles),
    }));
  };

  const rootFiles = (filesOf.get(null) || []).slice().sort(cellCompare).map(nodeFiles);
  return respondWithEdgeCache(c, '/api/folders/tree', { tree: build(null), files: rootFiles }, TREE_CACHE_TTL_SEC);
});

// 加载指定目录内容（供 GET /api/folders/:id/contents 与 Worker 首屏预热共用，保证排序与 items 契约一致）
export async function loadFolderContents(db, folderId, sort = 'manual', orderRaw = 'asc') {
  let folder = null;
  const breadcrumbs = [];

  if (folderId !== null) {
    // 单条递归查询同时取目标目录与完整祖先面包屑，避免深目录串行 N+1 往返。
    const chainRows = await dbAll(
      db,
      `WITH RECURSIVE anc(id, name, parent_id, sort_order, depth) AS (
         SELECT id, name, parent_id, sort_order, 0 FROM folders WHERE id = ?
         UNION ALL
         SELECT f.id, f.name, f.parent_id, f.sort_order, anc.depth + 1
         FROM folders f
         JOIN anc ON f.id = anc.parent_id
         WHERE anc.depth < 64
       )
       SELECT id, name, parent_id, sort_order, depth FROM anc ORDER BY depth DESC`,
      folderId
    );
    if (!chainRows.length) return null;
    folder = chainRows[chainRows.length - 1];
    const seen = new Set();
    for (const row of chainRows) {
      if (!seen.has(row.id)) {
        seen.add(row.id);
        breadcrumbs.push({ id: row.id, name: row.name });
      }
    }
  }

  const order = String(orderRaw || 'asc').toLowerCase() === 'desc' ? 'DESC' : 'ASC';

  const isSizeSort = sort === 'size';
  const isNameSort = sort === 'name';
  const isManualSort = sort === 'manual';

  let folderOrderSql = 'f.sort_order ASC, f.id ASC';
  let fileOrderSql = 'sort_order ASC, id ASC';

  if (isNameSort) {
    folderOrderSql = `f.name COLLATE NOCASE ${order}, f.id ASC`;
    fileOrderSql = `name COLLATE NOCASE ${order}, id ASC`;
  } else if (sort === 'created_at') {
    folderOrderSql = `f.created_at ${order}, f.id ASC`;
    fileOrderSql = `created_at ${order}, id ASC`;
  } else if (isSizeSort) {
    folderOrderSql = 'f.name COLLATE NOCASE ASC, f.id ASC';
    fileOrderSql = `size ${order}, id ASC`;
  }

  const parentClause = folderId === null ? 'f.parent_id IS NULL' : 'f.parent_id = ?';
  const fileClause = folderId === null ? 'folder_id IS NULL' : 'folder_id = ?';
  const queryArgs = folderId === null ? [] : [folderId];

  const [folderRows, fileRows] = await Promise.all([
    dbAll(
      db,
      `SELECT f.id, f.name, f.parent_id, f.sort_order, f.created_at, COALESCE(fs.size, 0) AS size
       FROM folders f
       LEFT JOIN folder_sizes fs ON fs.folder_id = f.id
       WHERE ${parentClause}
       ORDER BY ${folderOrderSql}`,
      ...queryArgs
    ),
    dbAll(
      db,
      `SELECT id, folder_id, name, oss_key, size, mime_type, ext, uploader, created_at, sort_order FROM files WHERE ${fileClause} ORDER BY ${fileOrderSql}`,
      ...queryArgs
    ),
  ]);

  const folders = folderRows.map((f) => ({ ...f, type: 'folder' }));
  if (isSizeSort) {
    folders.sort((a, b) => {
      const diff = a.size - b.size;
      if (diff !== 0) return order === 'DESC' ? -diff : diff;
      return String(a.name || '').localeCompare(String(b.name || ''), 'zh');
    });
  }
  const files = fileRows.map((f) => ({ ...f, type: 'file' }));

  return {
    folder: folder
      ? { id: folder.id, name: folder.name, parent_id: folder.parent_id ?? null }
      : { id: 0, name: '根目录', parent_id: null },
    breadcrumb: breadcrumbs,
    breadcrumbs,
    folders,
    files,
    ...(isManualSort
      ? {
          items: [...folders, ...files].sort(
            (a, b) => (a.sort_order || 0) - (b.sort_order || 0) || (a.id || 0) - (b.id || 0)
          ),
        }
      : {}),
    total: folders.length + files.length,
  };
}

// 获取指定目录下的内容（子目录、文件、面包屑）
app.get('/:id/contents', async (c) => {
  const rawId = c.req.param('id');
  const folderId = rawId === '0' || rawId === 'null' ? null : parseInt(rawId, 10);
  if (folderId !== null && Number.isNaN(folderId)) {
    return c.json({ error: '无效的文件夹 ID' }, 400);
  }

  const sort = c.req.query('sort') || 'manual';
  const order = c.req.query('order') || 'asc';
  const cachePath = `/api/folders/${folderId ?? 0}/contents?sort=${encodeURIComponent(sort)}&order=${encodeURIComponent(order)}`;
  const cached = await readEdgeCache(c, cachePath);
  if (cached) return cached;

  const payload = await loadFolderContents(c.env.DB, folderId, sort, order);
  if (!payload) return c.json({ error: '文件夹不存在' }, 404);
  return respondWithEdgeCache(c, cachePath, payload, TREE_CACHE_TTL_SEC);
});

// 创建文件夹
app.post('/', requireAdmin, async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const name = String(body.name || '').trim();
  const parentId = body.parent_id === undefined || body.parent_id === null || body.parent_id === 0 ? null : parseInt(body.parent_id, 10);

  if (!name) return c.json({ error: '文件夹名称不能为空' }, 400);
  if (/[/\\]/.test(name)) return c.json({ error: '文件夹名称不能包含路径分隔符' }, 400);

  const [parent, dup] = await Promise.all([
    parentId !== null ? dbGet(c.env.DB, 'SELECT id FROM folders WHERE id = ?', parentId) : Promise.resolve({ id: null }),
    parentId === null
      ? dbGet(c.env.DB, 'SELECT id FROM folders WHERE parent_id IS NULL AND name = ?', name)
      : dbGet(c.env.DB, 'SELECT id FROM folders WHERE parent_id = ? AND name = ?', parentId, name),
  ]);

  if (parentId !== null && !parent) return c.json({ error: '父级文件夹不存在' }, 404);
  if (dup) return c.json({ error: '同级目录下已存在同名文件夹' }, 409);

  const now = Date.now();
  const res = await dbRun(
    c.env.DB,
    'INSERT INTO folders (name, parent_id, created_at, sort_order) VALUES (?, ?, ?, 0)',
    name,
    parentId,
    now
  );

  const newId = res.lastInsertRowid;
  await dbRun(c.env.DB, 'INSERT OR IGNORE INTO folder_sizes (folder_id, size) VALUES (?, 0)', newId);
  await invalidateLibraryCaches(c);

  return c.json({ id: newId, name, parent_id: parentId, created_at: now, sort_order: 0 }, 201);
});

// 重命名或移动文件夹（R2 对象键不可变，移动文件夹零 R2 拷贝）
app.patch('/:id', requireAdmin, async (c) => {
  const id = parseInt(c.req.param('id'), 10);
  if (Number.isNaN(id)) return c.json({ error: '无效的文件夹 ID' }, 400);

  const folder = await dbGet(c.env.DB, 'SELECT id, name, parent_id FROM folders WHERE id = ?', id);
  if (!folder) return c.json({ error: '文件夹不存在' }, 404);

  const body = await c.req.json().catch(() => ({}));
  const newName = body.name !== undefined ? String(body.name).trim() : folder.name;
  const newParentId = body.parent_id !== undefined
    ? (body.parent_id === null || body.parent_id === 0 ? null : parseInt(body.parent_id, 10))
    : folder.parent_id;

  if (!newName) return c.json({ error: '名称不能为空' }, 400);
  if (/[/\\]/.test(newName)) return c.json({ error: '文件夹名称不能包含路径分隔符' }, 400);

  const parentChanged = newParentId !== folder.parent_id;

  // 防环检测（仅在变更父目录时执行，单条递归查询）
  let newAncestors = [];
  if (parentChanged) {
    if (newParentId === id) return c.json({ error: '不能将文件夹移动到自己内部' }, 400);
    if (newParentId !== null) {
      newAncestors = await getAncestorFolderIds(c.env.DB, newParentId);
      if (!newAncestors.length) return c.json({ error: '目标父文件夹不存在' }, 404);
      if (newAncestors.includes(id)) return c.json({ error: '不能将文件夹移动到其子文件夹中' }, 400);
    }
  }

  // 查重
  const dup = newParentId === null
    ? await dbGet(c.env.DB, 'SELECT id FROM folders WHERE parent_id IS NULL AND name = ? AND id != ?', newName, id)
    : await dbGet(c.env.DB, 'SELECT id FROM folders WHERE parent_id = ? AND name = ? AND id != ?', newParentId, newName, id);

  if (dup) return c.json({ error: '同级目录下已存在同名文件夹' }, 409);

  if (parentChanged) {
    const oldAncestors = folder.parent_id !== null ? await getAncestorFolderIds(c.env.DB, folder.parent_id) : [];
    const { removeIds, addIds } = diffAncestorSets(oldAncestors, newAncestors);
    await dbBatch(c.env.DB, [
      ...buildFolderSizeDeltaFromSubtreeStatements(removeIds, id, -1),
      ...buildFolderSizeDeltaFromSubtreeStatements(addIds, id, 1),
      { sql: 'UPDATE folders SET name = ?, parent_id = ? WHERE id = ?', params: [newName, newParentId, id] },
    ]);
  } else {
    await dbRun(c.env.DB, 'UPDATE folders SET name = ? WHERE id = ?', newName, id);
  }

  await invalidateLibraryCaches(c);

  return c.json({ id, name: newName, parent_id: newParentId });
});

// 重新排序
app.post('/reorder', requireAdmin, async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const order = Array.isArray(body.order) ? body.order : [];

  if (order.length === 0) return c.json({ ok: true });

  const statements = [];
  order.forEach((item, index) => {
    if (item.type === 'folder') {
      statements.push({ sql: 'UPDATE folders SET sort_order = ? WHERE id = ?', params: [index, item.id] });
    } else if (item.type === 'file') {
      statements.push({ sql: 'UPDATE files SET sort_order = ? WHERE id = ?', params: [index, item.id] });
    }
  });

  if (statements.length > 0) {
    await dbBatch(c.env.DB, statements);
  }
  await invalidateLibraryCaches(c);

  return c.json({ ok: true });
});

// 删除文件夹（同时清理子树下所有 R2 存储对象，并在同一事务中扣减祖先 folder_sizes）
app.delete('/:id', requireAdmin, async (c) => {
  const id = parseInt(c.req.param('id'), 10);
  if (Number.isNaN(id)) return c.json({ error: '无效的文件夹 ID' }, 400);

  const folder = await dbGet(c.env.DB, 'SELECT id, name, parent_id FROM folders WHERE id = ?', id);
  if (!folder) return c.json({ error: '文件夹不存在' }, 404);

  const [descendantFiles, parentAncestors] = await Promise.all([
    dbAll(
      c.env.DB,
      `WITH RECURSIVE sub(id) AS (
         SELECT id FROM folders WHERE id = ?
         UNION ALL
         SELECT f.id FROM folders f JOIN sub s ON f.parent_id = s.id
       )
       SELECT oss_key FROM files WHERE folder_id IN (SELECT id FROM sub)`,
      id
    ),
    folder.parent_id !== null ? getAncestorFolderIds(c.env.DB, folder.parent_id) : Promise.resolve([]),
  ]);

  const keysToDelete = descendantFiles.map((row) => row.oss_key).filter(Boolean);
  if (keysToDelete.length > 0) {
    await deleteStorageObjects(keysToDelete, c.env).catch((delErr) => {
      logWarn('r2.folder_delete_failed', c, delErr, { folder_id: id, count: keysToDelete.length });
    });
  }

  // 先按持久化子树大小扣减父祖先链，再删除文件夹（子目录与子 folder_sizes 随外键级联删除）
  await dbBatch(c.env.DB, [
    ...buildFolderSizeDeltaFromSubtreeStatements(parentAncestors, id, -1),
    { sql: 'DELETE FROM folders WHERE id = ?', params: [id] },
  ]);
  await invalidateLibraryCaches(c);

  return c.json({ ok: true, removed: id });
});

export default app;

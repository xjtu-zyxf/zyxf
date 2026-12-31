import { Hono } from 'hono';
import { dbAll } from '../db.js';
import { matchScore } from '../searchMatch.js';
import { logError } from '../logger.js';
import { readEdgeJson, writeEdgeJson } from '../cache.js';
import { AI_SEARCH_MAX_RESULTS, MAX_QUERY_LEN, PATH_PENALTY, TREE_CACHE_TTL_SEC } from '../constants.js';

const app = new Hono();
const SEARCH_INDEX_CACHE_PATH = '/__internal/search_index';

async function loadSearchIndex(c) {
  const cached = await readEdgeJson(c, SEARCH_INDEX_CACHE_PATH);
  if (cached && Array.isArray(cached.folders) && Array.isArray(cached.files)) {
    return cached;
  }
  const [folders, files] = await Promise.all([
    dbAll(c.env.DB, 'SELECT id, name, parent_id, created_at FROM folders'),
    dbAll(c.env.DB, 'SELECT id, name, folder_id, size, ext, created_at FROM files'),
  ]);
  const snapshot = { folders, files };
  await writeEdgeJson(c, SEARCH_INDEX_CACHE_PATH, snapshot, TREE_CACHE_TTL_SEC);
  return snapshot;
}

function buildFolderPaths(folders) {
  const byId = new Map(folders.map((f) => [f.id, f]));
  const paths = new Map();
  for (const folder of folders) {
    const parts = [];
    const visited = new Set();
    let cur = folder;
    while (cur && !visited.has(cur.id)) {
      visited.add(cur.id);
      parts.unshift(cur.name);
      cur = cur.parent_id ? byId.get(cur.parent_id) : undefined;
    }
    paths.set(folder.id, parts.join('/'));
  }
  return paths;
}

function rank(items, limit) {
  const sorted = items
    .filter(Boolean)
    .sort((a, b) => b.score - a.score || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return {
    items: sorted.slice(0, limit).map(({ score, ...item }) => item),
    total: sorted.length,
  };
}

app.get('/', async (c) => {
  const rawQ = c.req.query('q') || '';
  const query = rawQ.trim().toLowerCase().slice(0, MAX_QUERY_LEN);

  if (!query) {
    return c.json({ folders: [], files: [], truncated: false, total: 0 });
  }

  const { folders, files } = await loadSearchIndex(c);

  const folderPaths = buildFolderPaths(folders);

  // 匹配文件夹
  const matchedFolders = rank(
    folders.map((f) => {
      const score = matchScore(query, f.name);
      return score == null ? null : { ...f, type: 'folder', score };
    }),
    20
  );

  // 匹配文件（先名称匹配，后文件夹路径命中）
  const matchedFiles = rank(
    files.map((file) => {
      const nameScore = matchScore(query, file.name);
      if (nameScore != null) {
        return {
          ...file,
          type: 'file',
          score: nameScore,
          folder_path: folderPaths.get(file.folder_id) || '',
        };
      }
      const p = folderPaths.get(file.folder_id);
      if (p) {
        const pathScore = matchScore(query, p);
        if (pathScore != null) {
          return {
            ...file,
            type: 'file',
            score: pathScore - PATH_PENALTY,
            folder_path: p,
          };
        }
      }
      return null;
    }),
    20
  );

  return c.json({
    folders: matchedFolders.items,
    files: matchedFiles.items,
    truncated: matchedFolders.total > 20 || matchedFiles.total > 20,
    total: matchedFolders.total + matchedFiles.total,
  });
});

// AI 搜索卡：调用 AI Search 实例做语义/混合检索，按 R2 对象键映射回 D1 文件记录。
app.get('/ai', async (c) => {
  if (!c.env.AI_SEARCH || !c.env.AI_SEARCH_INSTANCE) {
    return c.json({ error: 'AI 搜索未配置' }, 503);
  }
  const query = (c.req.query('q') || '').trim().slice(0, MAX_QUERY_LEN);
  if (!query) {
    return c.json({ files: [], total: 0 });
  }

  let result;
  try {
    result = await c.env.AI_SEARCH.get(c.env.AI_SEARCH_INSTANCE).search({
      query,
      ai_search_options: { retrieval: { max_num_results: AI_SEARCH_MAX_RESULTS } },
    });
  } catch (err) {
    logError('search.ai_failed', c, err);
    return c.json({ error: 'AI 搜索暂时不可用，请稍后再试' }, 502);
  }

  // 同一个文件可能命中多个分块：按 item.key（即 R2 对象键）去重并保留相关度顺序。
  const keys = [];
  const seen = new Set();
  for (const chunk of Array.isArray(result?.chunks) ? result.chunks : []) {
    if (keys.length >= AI_SEARCH_MAX_RESULTS) break;
    const key = chunk?.item?.key;
    if (typeof key === 'string' && key && !seen.has(key)) {
      seen.add(key);
      keys.push(key);
    }
  }
  if (!keys.length) {
    return c.json({ files: [], total: 0 });
  }

  const [folders, files] = await Promise.all([
    dbAll(c.env.DB, 'SELECT id, name, parent_id, created_at FROM folders'),
    dbAll(
      c.env.DB,
      `SELECT id, name, folder_id, size, ext, created_at, oss_key FROM files
       WHERE oss_key IN (${keys.map(() => '?').join(', ')})`,
      ...keys
    ),
  ]);
  const byKey = new Map(files.map((f) => [f.oss_key, f]));
  const folderPaths = buildFolderPaths(folders);
  const items = keys
    .map((key) => byKey.get(key))
    .filter(Boolean)
    .map(({ oss_key: _ossKey, ...file }) => ({
      ...file,
      type: 'file',
      folder_path: folderPaths.get(file.folder_id) || '',
    }));

  return c.json({ files: items, total: items.length });
});

export default app;

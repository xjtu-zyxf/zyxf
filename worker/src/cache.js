/**
 * Cloudflare Cache API 封装（按边缘 POP 缓存高频只读响应并在写路径通过版本号一键逻辑失效）。
 * - 边缘缓存 TTL：目录树 / 目录内容 / 搜索快照 60s，统计面板与热力图 30s；
 * - 回传给浏览器固定 `Cache-Control: no-cache`，确保写操作失效后客户端刷新立即可见。
 */

import { logWarn } from './logger.js';

const LIBRARY_VERSION_PATH = '/__internal/library_version';
const LIBRARY_VERSION_TTL_SEC = 31_536_000;
const LEGACY_INVALIDATION_PATHS = [
  '/api/folders/tree',
  '/api/folders/0/contents?sort=manual&order=asc',
  '/api/stats?range=7',
  '/api/stats?range=30',
  '/api/stats?range=90',
  '/api/stats/heatmap?days=365',
];

function getDefaultCache() {
  return typeof caches !== 'undefined' && caches?.default ? caches.default : null;
}

function buildCacheUrl(reqUrl, cachePath) {
  const origin = new URL(reqUrl).origin;
  return new URL(cachePath, origin).toString();
}

function appendVersion(cachePath, version) {
  if (!version || version === '0') return cachePath;
  const sep = cachePath.includes('?') ? '&' : '?';
  return `${cachePath}${sep}__v=${encodeURIComponent(version)}`;
}

function runWaitUntil(c, promise) {
  try {
    c.executionCtx.waitUntil(promise);
    return true;
  } catch {
    return false;
  }
}

async function readLibraryVersion(c, cache) {
  try {
    const res = await cache.match(buildCacheUrl(c.req.url, LIBRARY_VERSION_PATH));
    if (!res) return '0';
    const text = (await res.text()).trim();
    return text || '0';
  } catch {
    return '0';
  }
}

export async function readEdgeCache(c, cachePath) {
  const cache = getDefaultCache();
  if (!cache || c.req.method !== 'GET') return null;

  const version = await readLibraryVersion(c, cache);
  const key = buildCacheUrl(c.req.url, appendVersion(cachePath, version));
  const hit = await cache.match(key);
  if (!hit) return null;

  const body = await hit.arrayBuffer();
  c.header('Cache-Control', 'no-cache');
  c.header('X-Cache', 'HIT');
  return c.body(body, 200, { 'Content-Type': 'application/json; charset=utf-8' });
}

export async function respondWithEdgeCache(c, cachePath, payload, ttlSec) {
  const cache = getDefaultCache();
  if (cache && c.req.method === 'GET') {
    const version = await readLibraryVersion(c, cache);
    const key = buildCacheUrl(c.req.url, appendVersion(cachePath, version));
    const edgeRes = new Response(JSON.stringify(payload), {
      status: 200,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': `public, max-age=${ttlSec}`,
      },
    });
    const putPromise = cache.put(key, edgeRes).catch((err) => {
      logWarn('cache.put_failed', c, err, { cachePath });
    });
    if (!runWaitUntil(c, putPromise)) {
      await putPromise;
    }
  }

  c.header('Cache-Control', 'no-cache');
  c.header('X-Cache', 'MISS');
  return c.json(payload);
}

export async function readEdgeJson(c, cachePath) {
  const cache = getDefaultCache();
  if (!cache || c.req.method !== 'GET') return null;

  const version = await readLibraryVersion(c, cache);
  const key = buildCacheUrl(c.req.url, appendVersion(cachePath, version));
  const hit = await cache.match(key);
  if (!hit) return null;
  try {
    return await hit.json();
  } catch {
    return null;
  }
}

export async function writeEdgeJson(c, cachePath, payload, ttlSec) {
  const cache = getDefaultCache();
  if (!cache || c.req.method !== 'GET') return;

  const version = await readLibraryVersion(c, cache);
  const key = buildCacheUrl(c.req.url, appendVersion(cachePath, version));
  const edgeRes = new Response(JSON.stringify(payload), {
    status: 200,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': `public, max-age=${ttlSec}`,
    },
  });
  const putPromise = cache.put(key, edgeRes).catch((err) => {
    logWarn('cache.put_failed', c, err, { cachePath });
  });
  if (!runWaitUntil(c, putPromise)) {
    await putPromise;
  }
}

export async function invalidateLibraryCaches(c) {
  const cache = getDefaultCache();
  if (!cache) return;

  const reqUrl = c.req.url;
  const nextVersion = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const versionRes = new Response(nextVersion, {
    status: 200,
    headers: {
      'content-type': 'text/plain; charset=utf-8',
      'cache-control': `public, max-age=${LIBRARY_VERSION_TTL_SEC}`,
    },
  });

  const work = Promise.all([
    cache.put(buildCacheUrl(reqUrl, LIBRARY_VERSION_PATH), versionRes).catch(() => false),
    ...LEGACY_INVALIDATION_PATHS.map((path) => cache.delete(buildCacheUrl(reqUrl, path)).catch(() => false)),
  ]);
  if (!runWaitUntil(c, work)) {
    await work;
  }
}

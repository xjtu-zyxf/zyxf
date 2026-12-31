/**
 * Cloudflare R2 存储封装（全部通过 Worker 原生 env.BUCKET 绑定访问，无需 S3 API 密钥）。
 */

export function getPublicBase(env) {
  return (env.R2_PUBLIC_BASE || '').trim().replace(/\/+$/, '');
}

export function encodeKey(key) {
  return String(key).split('/').map(encodeURIComponent).join('/');
}

/**
 * 不可变对象存储前缀（如 `zyxf/obj/`）。
 * 新上传文件均落在此前缀下，以 UUID 作为永久句柄，与 D1 中的展示名和目录结构解耦；
 * syncBucketToD1 跳过该前缀的新增发现，但仍校验已入库记录是否存在。
 */
export function getImmutableObjectPrefix(prefix = 'zyxf/') {
  const cleanPrefix = (prefix || '').replace(/^\/+|\/+$/g, '');
  return cleanPrefix ? `${cleanPrefix}/obj/` : 'obj/';
}

export function buildImmutableObjectKey(ext = '', prefix = 'zyxf/') {
  const cleanExt = String(ext || '').replace(/[^a-zA-Z0-9]/g, '').toLowerCase();
  const suffix = cleanExt ? `.${cleanExt}` : '';
  return `${getImmutableObjectPrefix(prefix)}${crypto.randomUUID()}${suffix}`;
}

export function buildFileDownloadUrl(key, env, fileId) {
  const base = getPublicBase(env);
  if (!base) {
    return fileId ? `/api/files/${fileId}/raw` : '';
  }
  return `${base}/${encodeKey(key)}`;
}

/**
 * 通过 Worker 原生 R2 绑定流式写入对象
 */
export async function putStorageObject(key, body, env, { contentType } = {}) {
  if (!env.BUCKET) {
    const err = new Error('未绑定 R2 存储桶');
    err.status = 503;
    throw err;
  }
  const payload = body ?? new Uint8Array(0);
  const options = contentType ? { httpMetadata: { contentType } } : undefined;
  return await env.BUCKET.put(key, payload, options);
}

/**
 * 删除单个对象
 */
export async function deleteStorageObject(key, env) {
  if (env.BUCKET && key) {
    await env.BUCKET.delete(key);
  }
}

/**
 * 批量删除对象（R2 原生单批上限 1000，这里按 500 分片；单 key 直接走字符串调用兼容测试 mock）
 */
export async function deleteStorageObjects(keys, env) {
  if (!env.BUCKET) return;
  const unique = [...new Set((Array.isArray(keys) ? keys : []).filter(Boolean))];
  if (!unique.length) return;
  if (unique.length === 1) {
    await env.BUCKET.delete(unique[0]);
    return;
  }
  const BATCH_SIZE = 500;
  for (let i = 0; i < unique.length; i += BATCH_SIZE) {
    await env.BUCKET.delete(unique.slice(i, i + BATCH_SIZE));
  }
}

/**
 * 写入空占位符对象（如文件夹）
 */
export async function putEmptyStorageObject(key, env) {
  if (env.BUCKET) {
    await env.BUCKET.put(key, new Uint8Array(0));
  }
}

/**
 * 复制对象（改名/移动时）
 */
export async function copyStorageObject(fromKey, toKey, env) {
  if (env.BUCKET) {
    const obj = await env.BUCKET.get(fromKey);
    if (!obj) throw new Error(`源对象不存在: ${fromKey}`);
    await env.BUCKET.put(toKey, obj.body, {
      httpMetadata: obj.httpMetadata,
      customMetadata: obj.customMetadata,
    });
  }
}

/**
 * 列出所有对象（支持 cursor 分页；跳过 `.preview/` 预留前缀，供后续按需转码缓存使用）
 */
export async function listStorageObjects(env, prefix = '') {
  if (!env.BUCKET) return [];
  const cleanPrefix = (prefix || '').replace(/^\/+|\/+$/g, '');
  const previewPrefix = cleanPrefix ? `${cleanPrefix}/.preview/` : '.preview/';
  const out = [];
  let cursor;
  do {
    const list = await env.BUCKET.list({
      prefix,
      ...(cursor ? { cursor } : {}),
    });
    for (const o of list.objects || []) {
      if (!o.key.startsWith(previewPrefix)) {
        out.push({
          key: o.key,
          size: o.size,
          lastModified: o.uploaded,
        });
      }
    }
    cursor = list.truncated ? list.cursor : undefined;
  } while (cursor);
  return out;
}

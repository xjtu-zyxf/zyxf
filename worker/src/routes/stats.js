import { Hono } from 'hono';
import { dbAll, dbGet } from '../db.js';
import { readEdgeCache, respondWithEdgeCache } from '../cache.js';
import {
  DAY_MS as DAY,
  STATS_CACHE_TTL_SEC,
  STATS_RECENT_LIMIT,
  STATS_TOP_DOWNLOADS_LIMIT,
  STATS_TYPE_LIMIT,
} from '../constants.js';

const app = new Hono();

const CST_OFFSET_MS = 8 * 3600 * 1000; // 东八区 UTC+8，避免 Worker 默认 UTC 导致「今日」偏移 8 小时

function startOfToday(now = Date.now()) {
  const shifted = now + CST_OFFSET_MS;
  return shifted - (shifted % DAY) - CST_OFFSET_MS;
}

function dayLabel(ts) {
  const d = new Date(ts + CST_OFFSET_MS);
  return `${d.getUTCMonth() + 1}/${d.getUTCDate()}`;
}

async function countByDay(d1, table, tsCol, todayStart, seriesStart) {
  return await dbAll(
    d1,
    `SELECT FLOOR((${tsCol} - ?) / ?) AS i, COUNT(*) AS c FROM ${table}
     WHERE ${tsCol} >= ? GROUP BY i`,
    todayStart,
    DAY,
    seriesStart
  );
}

async function dailySeries(d1, days, todayStart) {
  const seriesStart = todayStart - (days - 1) * DAY;
  const [dlByDay, upByDay] = await Promise.all([
    countByDay(d1, 'download_logs', 'downloaded_at', todayStart, seriesStart),
    countByDay(d1, 'files', 'created_at', todayStart, seriesStart),
  ]);

  const series = Array.from({ length: days }, (_, k) => {
    const start = todayStart - (days - 1 - k) * DAY;
    return { date: dayLabel(start), ts: start, downloads: 0, uploads: 0 };
  });

  for (const r of dlByDay) {
    const idx = days - 1 + r.i;
    if (series[idx]) series[idx].downloads = r.c;
  }
  for (const r of upByDay) {
    const idx = days - 1 + r.i;
    if (series[idx]) series[idx].uploads = r.c;
  }
  return series;
}

app.get('/heatmap', async (c) => {
  const days = Math.min(Math.max(parseInt(c.req.query('days'), 10) || 365, 31), 731);
  const cachePath = `/api/stats/heatmap?days=${days}`;
  const cached = await readEdgeCache(c, cachePath);
  if (cached) return cached;

  const series = await dailySeries(c.env.DB, days, startOfToday());
  return respondWithEdgeCache(c, cachePath, { days, series }, STATS_CACHE_TTL_SEC);
});

app.get('/', async (c) => {
  const range = Math.min(Math.max(parseInt(c.req.query('range'), 10) || 30, 7), 90);
  const cachePath = `/api/stats?range=${range}`;
  const cached = await readEdgeCache(c, cachePath);
  if (cached) return cached;

  const todayStart = startOfToday();
  const yesterdayStart = todayStart - DAY;
  const sevenAgo = todayStart - 6 * DAY;
  const prevSevenStart = todayStart - 13 * DAY;
  const last30Start = todayStart - 29 * DAY;

  // 条件聚合将多条全表 COUNT/SUM 合并为每张表 1 次扫描，并与列表查询并行执行。
  const [
    dlAgg,
    fileAgg,
    folderAgg,
    series,
    typeRows,
    top_downloads,
    recent_uploads,
    recent_downloads,
  ] = await Promise.all([
    dbGet(
      c.env.DB,
      `SELECT
         COUNT(*) AS total_downloads,
         SUM(CASE WHEN downloaded_at >= ? THEN 1 ELSE 0 END) AS today_downloads,
         SUM(CASE WHEN downloaded_at >= ? AND downloaded_at < ? THEN 1 ELSE 0 END) AS yesterday_downloads,
         SUM(CASE WHEN downloaded_at >= ? THEN 1 ELSE 0 END) AS downloads_7d,
         SUM(CASE WHEN downloaded_at >= ? AND downloaded_at < ? THEN 1 ELSE 0 END) AS downloads_prev_7d
       FROM download_logs`,
      todayStart,
      yesterdayStart,
      todayStart,
      sevenAgo,
      prevSevenStart,
      sevenAgo
    ),
    dbGet(
      c.env.DB,
      `SELECT
         COUNT(*) AS total_files,
         COALESCE(SUM(size), 0) AS total_size,
         SUM(CASE WHEN created_at >= ? THEN 1 ELSE 0 END) AS files_added_7d,
         COALESCE(SUM(CASE WHEN created_at >= ? THEN size ELSE 0 END), 0) AS size_added_7d,
         COUNT(DISTINCT COALESCE(NULLIF(LOWER(ext), ''), 'other')) AS type_total
       FROM files`,
      sevenAgo,
      sevenAgo
    ),
    dbGet(c.env.DB, 'SELECT COUNT(*) AS c FROM folders'),
    dailySeries(c.env.DB, range, todayStart),
    dbAll(
      c.env.DB,
      `SELECT ext, COUNT(*) AS count, COALESCE(SUM(size), 0) AS size
       FROM (SELECT COALESCE(NULLIF(LOWER(ext), ''), 'other') AS ext, size FROM files)
       GROUP BY ext ORDER BY count DESC LIMIT ${STATS_TYPE_LIMIT}`
    ),
    dbAll(
      c.env.DB,
      `SELECT dl.file_id, f.name AS file_name, COUNT(*) AS count, f.ext AS ext, f.size AS size, f.folder_id AS folder_id
       FROM download_logs dl
       JOIN files f ON f.id = dl.file_id
       WHERE dl.downloaded_at >= ?
       GROUP BY dl.file_id
       ORDER BY count DESC, f.name ASC LIMIT ${STATS_TOP_DOWNLOADS_LIMIT}`,
      last30Start
    ),
    dbAll(
      c.env.DB,
      `SELECT id, name, ext, size, folder_id, created_at FROM files ORDER BY created_at DESC LIMIT ${STATS_RECENT_LIMIT}`
    ),
    dbAll(
      c.env.DB,
      `SELECT f.id, f.name, f.ext, f.size, f.folder_id, MAX(dl.downloaded_at) AS downloaded_at
       FROM download_logs dl
       JOIN files f ON f.id = dl.file_id
       GROUP BY dl.file_id
       ORDER BY downloaded_at DESC LIMIT ${STATS_RECENT_LIMIT}`
    ),
  ]);

  const typeTotal = fileAgg?.type_total ?? 0;

  return respondWithEdgeCache(
    c,
    cachePath,
    {
      range,
      today_downloads: dlAgg?.today_downloads ?? 0,
      yesterday_downloads: dlAgg?.yesterday_downloads ?? 0,
      downloads_7d: dlAgg?.downloads_7d ?? 0,
      downloads_prev_7d: dlAgg?.downloads_prev_7d ?? 0,
      total_downloads: dlAgg?.total_downloads ?? 0,
      total_files: fileAgg?.total_files ?? 0,
      total_folders: folderAgg?.c ?? 0,
      total_size: fileAgg?.total_size ?? 0,
      files_added_7d: fileAgg?.files_added_7d ?? 0,
      size_added_7d: fileAgg?.size_added_7d ?? 0,
      series,
      type_breakdown: typeRows,
      type_total: typeTotal,
      types: {
        items: typeRows,
        total: typeTotal,
      },
      top_downloads,
      recent_uploads,
      recent_downloads,
    },
    STATS_CACHE_TTL_SEC
  );
});

export default app;

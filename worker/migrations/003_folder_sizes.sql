-- 增量迁移：新增文件夹子树大小汇总表并回填存量数据。
-- 本脚本幂等，可安全在已有 D1 上重复执行；需先执行再上线依赖 folder_sizes 的 Worker 代码。

CREATE TABLE IF NOT EXISTS folder_sizes (
  folder_id INTEGER PRIMARY KEY,
  size INTEGER NOT NULL DEFAULT 0,
  FOREIGN KEY (folder_id) REFERENCES folders(id) ON DELETE CASCADE
);

DELETE FROM folder_sizes;

INSERT INTO folder_sizes (folder_id, size)
WITH RECURSIVE sub(root_id, id) AS (
  SELECT id AS root_id, id FROM folders
  UNION ALL
  SELECT s.root_id, f.id FROM folders f JOIN sub s ON f.parent_id = s.id
)
SELECT s.root_id AS folder_id, COALESCE(SUM(fl.size), 0) AS size
FROM sub s
LEFT JOIN files fl ON fl.folder_id = s.id
GROUP BY s.root_id;

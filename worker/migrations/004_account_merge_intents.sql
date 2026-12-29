-- 增量迁移：新增确认式账户合并的一次性票据表。
-- 本脚本幂等，可安全在已有 D1 上重复执行；需先执行再上线依赖该表的 Worker 代码。

CREATE TABLE IF NOT EXISTS account_merge_intents (
  code_hash TEXT PRIMARY KEY,
  target_user_id TEXT NOT NULL,
  source_user_id TEXT NOT NULL,
  identity_id INTEGER NOT NULL,
  provider TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  FOREIGN KEY (target_user_id) REFERENCES users(id) ON DELETE CASCADE,
  FOREIGN KEY (source_user_id) REFERENCES users(id) ON DELETE CASCADE,
  FOREIGN KEY (identity_id) REFERENCES user_identities(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_account_merge_intents_exp ON account_merge_intents(expires_at);

CREATE TABLE IF NOT EXISTS shares (
  id          TEXT PRIMARY KEY,          -- 6 位分享码
  name        TEXT NOT NULL,
  mime        TEXT NOT NULL,
  size        INTEGER NOT NULL,
  parts       INTEGER NOT NULL,          -- KV 分片数量
  token       TEXT NOT NULL,             -- 上传凭证，仅创建者持有
  created_at  INTEGER NOT NULL,
  expires_at  INTEGER NOT NULL,
  max_views   INTEGER NOT NULL DEFAULT 0, -- 0 = 不限
  views       INTEGER NOT NULL DEFAULT 0,
  salt        TEXT,
  pass_hash   TEXT,
  status      TEXT NOT NULL DEFAULT 'uploading' -- uploading / active / done
);

CREATE INDEX IF NOT EXISTS idx_shares_expiry ON shares(expires_at);
CREATE INDEX IF NOT EXISTS idx_shares_status ON shares(status);

-- KV 每天「写 + 删」操作计数。免费额度 1000，这里硬限 900，留 100 缓冲。
-- 目的是让超出前主动拒绝，而不是撞上平台限制后产生任何费用风险。
CREATE TABLE IF NOT EXISTS usage (
  day   TEXT NOT NULL,
  kind  TEXT NOT NULL,
  total INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, kind)
);

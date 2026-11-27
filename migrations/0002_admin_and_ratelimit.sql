-- 应用层限流计数（WAF 之外的兜底）。D1 免费版 10 万行写/天，足够。
CREATE TABLE IF NOT EXISTS rate_limits (
  ip           TEXT NOT NULL,
  kind         TEXT NOT NULL,   -- init / meta
  window_start INTEGER NOT NULL,
  count        INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (ip, kind)
);

CREATE INDEX IF NOT EXISTS idx_rate_window ON rate_limits(window_start);

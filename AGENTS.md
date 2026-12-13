# 瞬传（temp-share）

跑在 Cloudflare 免费额度上的临时文件分享站：上传拿 6 位分享码，到期自动销毁；
支持密码、下载次数限制、阅后即焚。

## 架构

纯 Worker：`src/worker.js` + Workers Assets（`public/`）。文件按 4 MiB 分片存 KV，
元数据 / 密码哈希 / 用量与限流计数在 D1（`shares` · `usage` · `rate_limits`），
Cron 每小时清理过期 / 未完成 / 已读完的分片。

## 命令

- `npm run dev`（wrangler dev）
- `npm run check`（node --check 语法兜底，改完先跑这个）
- `npm run db:local` / `db:remote`（D1 迁移，migrations/）

## 发布

**本项目没有 GitHub Actions**（.github 是空的），`npm run deploy` 本地 wrangler 部署就是常规路径。
冒烟脚本：`test-smoke.ps1` / `test-admin.ps1`。

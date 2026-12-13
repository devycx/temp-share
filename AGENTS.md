# 瞬传（temp-share）

跑在 Cloudflare 免费额度上的临时文件分享站：上传拿 6 位分享码，到期自动销毁；
服务端支持访问密码、下载次数限制、阅后即焚（首页目前只开放密码与有效期，次数限制可在管理后台设置）。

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

## 上传口令与额度

- 创建分享（`POST /api/share/init`）需要请求头 `x-upload-key`，与服务端的 secret `UPLOAD_KEY` 比对。
  线上用 `wrangler secret put UPLOAD_KEY` 设置；没有配置时服务端会一律拒绝上传（403「上传功能未开放」），不会敞开。
  本地测试用 `wrangler.test.toml` 里 `[vars]` 的假值 `UPLOAD_KEY`。
- 每日 KV 读写次数自限是 450 次（`CFG.kvOpsPerDay`）：账户的 1000 次免费额度要与博客等其他项目共用，瞬传只占不到一半。
  创建分享时按「每分块写 1 次 + 删 1 次」预留，即 `parts * 2`。

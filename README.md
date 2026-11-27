瞬传是一个跑在 Cloudflare 免费额度上的临时文件分享站：上传拿 6 位分享码，到期自动销毁，支持密码、下载次数限制和阅后即焚。

```mermaid
flowchart LR
    U[用户浏览器] -->|上传 / 下载 / 取件| W[Cloudflare Worker<br/>src/worker.js]
    A[Workers Assets<br/>public/] -->|前端页面| U
    W -->|文件分片 4 MiB| KV[(Workers KV<br/>分片数据)]
    W -->|元数据 / 密码哈希 / 用量与限流计数| D1[(D1 SQLite<br/>shares · usage · rate_limits)]
    C[Cron 每小时] -->|清理过期 / 未完成 / 已读完| W
```

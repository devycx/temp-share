/**
 * 瞬传 · 临时文件分享
 * 架构：Cloudflare Workers + Workers KV（文件分片）+ D1（元数据）+ Workers Assets（前端）
 * 刻意不使用 R2 / Durable Objects / 付费计划，超出免费额度只会失败，不会扣费。
 */

const CFG = {
  chunkSize: 4 * 1024 * 1024,        // 4MiB，远低于 KV 单 value 25MB 上限
  maxFileSize: 200 * 1024 * 1024,    // 单文件 200MB
  maxTotalSize: 900 * 1024 * 1024,   // 总占用硬限 900MB，低于 KV 1GB 免费额度
  // 每天写+删硬限。平台给整个 Cloudflare 账户的免费额度是 1000 次/天，且要与博客等其他项目共用，
  // 瞬传只占不到一半，留足余量给其他项目。
  kvOpsPerDay: 450,
  cleanupBatch: 50,
  rateWindowMs: 60_000,
  rateInit: 10,                      // 每 IP 每分钟最多创建 10 个分享
  rateMeta: 30,                      // 每 IP 每分钟最多查询 30 次（防分享码枚举）
};

const EXPIRY_OPTIONS = new Set([3600, 86400, 604800]);
const VIEW_OPTIONS = new Set([0, 1, 5, 10]);
const ID_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const HEX = '0123456789abcdef';

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'access-control-allow-origin': '*',
    },
  });
}

function fail(message, status = 400) {
  return json({ error: message }, status);
}

function utcDay() {
  return new Date().toISOString().slice(0, 10);
}

function randomChars(chars, length) {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  let out = '';
  for (const b of bytes) out += chars[b % chars.length];
  return out;
}

function makeId() {
  return randomChars(ID_CHARS, 6);
}

function makeToken(length = 32) {
  return randomChars(HEX, length);
}

async function sha256hex(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** 恒定时间比较两段文本：各自取 SHA-256 后逐字节异或，避免 === 在首个不同字节处提前返回。 */
async function timingSafeEqual(a, b) {
  const [ha, hb] = await Promise.all([sha256hex(a), sha256hex(b)]);
  let diff = 0;
  for (let i = 0; i < ha.length; i++) diff |= ha.charCodeAt(i) ^ hb.charCodeAt(i);
  return diff === 0;
}

function clientIp(request) {
  return request.headers.get('cf-connecting-ip')
    || request.headers.get('x-forwarded-for')?.split(',')[0]?.trim()
    || 'local';
}

/** 原子预扣当天的 KV 写+删次数。扣不到就拒绝，绝不硬撞免费额度。 */
async function reserveKvOps(env, count) {
  const day = utcDay();
  await env.DB.prepare('INSERT OR IGNORE INTO usage (day, kind, total) VALUES (?, ?, 0)')
    .bind(day, 'kv').run();
  const result = await env.DB.prepare(
    'UPDATE usage SET total = total + ? WHERE day = ? AND kind = ? AND total + ? <= ?'
  ).bind(count, day, 'kv', count, CFG.kvOpsPerDay).run();
  return (result.meta?.changes ?? 0) === 1;
}

/** 每 IP 每分钟窗口限流，D1 计数，作为 WAF 之外的应用层兜底。 */
async function allowRequest(env, request, kind, limit) {
  const ip = clientIp(request);
  const windowStart = Math.floor(Date.now() / CFG.rateWindowMs) * CFG.rateWindowMs;
  const row = await env.DB.prepare(
    'SELECT window_start, count FROM rate_limits WHERE ip = ? AND kind = ?'
  ).bind(ip, kind).first();

  if (!row || row.window_start !== windowStart) {
    await env.DB.prepare(
      `INSERT INTO rate_limits (ip, kind, window_start, count) VALUES (?, ?, ?, 1)
       ON CONFLICT(ip, kind) DO UPDATE SET window_start = excluded.window_start, count = 1`
    ).bind(ip, kind, windowStart).run();
    return true;
  }
  if (row.count >= limit) return false;
  await env.DB.prepare(
    'UPDATE rate_limits SET count = count + 1 WHERE ip = ? AND kind = ?'
  ).bind(ip, kind).run();
  return true;
}

async function activeTotalSize(env) {
  const row = await env.DB.prepare(
    "SELECT COALESCE(SUM(size), 0) AS total FROM shares WHERE status = 'active' AND expires_at > ?"
  ).bind(Date.now()).first();
  return Number(row?.total ?? 0);
}

async function removeShare(env, row) {
  const deletions = [];
  for (let i = 0; i < row.parts; i++) deletions.push(env.FILES.delete(`part:${row.id}:${i}`));
  await Promise.all(deletions);
  await env.DB.prepare('DELETE FROM shares WHERE id = ?').bind(row.id).run();
}

async function getActiveShare(env, id) {
  const row = await env.DB.prepare("SELECT * FROM shares WHERE id = ? AND status = 'active'").bind(id).first();
  if (!row) return null;
  if (row.expires_at <= Date.now()) {
    await removeShare(env, row);
    return null;
  }
  return row;
}

function escapeHtml(text) {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** 取件页服务端直出：首屏就有文件信息，不依赖 JS fetch 完成。 */
async function renderSharePage(env, url, id) {
  const asset = await env.ASSETS.fetch(new URL('/share.html', url.origin));
  let html = await asset.text();
  const row = await getActiveShare(env, id);

  if (row) {
    const size = Number(row.size) >= 1024 * 1024
      ? `${(Number(row.size) / 1024 / 1024).toFixed(2)} MiB`
      : `${Math.max(1, Math.round(Number(row.size) / 1024))} KB`;
    const expiry = new Intl.DateTimeFormat('zh-CN', {
      timeZone: 'Asia/Shanghai', year: 'numeric', month: 'long', day: 'numeric',
      hour: '2-digit', minute: '2-digit', hour12: false,
    }).format(new Date(Number(row.expires_at)));
    const views = row.max_views
      ? `${Math.max(0, Number(row.max_views) - Number(row.views))} 次`
      : '';

    html = html
      .replace('TMP · SHARE', `TMP · ${id}`)
      .replace('id="fileName">—<', `id="fileName">${escapeHtml(row.name)}<`)
      .replace('id="fileSize">—<', `id="fileSize">${size}<`)
      .replace('id="fileExpiry">—<', `id="fileExpiry">${escapeHtml(expiry)}<`)
      .replace('<div class="parcel" id="parcel" hidden>', '<div class="parcel" id="parcel">')
      .replace('<p class="foot" id="foot" hidden>', '<p class="foot" id="foot">')
      .replace('<code id="directLink"></code>', `<code id="directLink">/d/${id}</code>`);
    if (views) {
      html = html.replace(
        '<span id="viewsWrap" hidden>剩余 <b id="fileViews">—</b></span>',
        `<span id="viewsWrap">剩余 <b id="fileViews">${escapeHtml(views)}</b></span>`);
    }
    if (row.pass_hash) {
      html = html.replace('<label class="field" id="pwBox" hidden>', '<label class="field" id="pwBox">');
    }
  } else {
    html = html
      .replace('TMP · SHARE', `TMP · ${id}`)
      .replace('id="fileName">—<', 'id="fileName">分享不存在或已过期<')
      .replace('<div class="parcel" id="parcel" hidden>', '<div class="parcel" id="parcel">');
  }

  const headers = new Headers(asset.headers);
  headers.set('content-type', 'text/html; charset=utf-8');
  return new Response(html, { status: asset.status, headers });
}

function adminAuthorized(env, request) {
  const expected = env.ADMIN_TOKEN;
  if (!expected) return false;
  return (request.headers.get('x-admin-token') || '') === expected;
}

/* ------------------------------ 上传 ------------------------------ */

async function handleInit(request, env) {
  if (!(await allowRequest(env, request, 'init', CFG.rateInit))) {
    return fail('操作太频繁，请稍后再试', 429);
  }

  // 上传口令：宁可拒绝，不可敞开。未配置 UPLOAD_KEY 时一律拒绝创建分享。
  // 校验放在解析请求体、空间检查和读写次数预留之前，被拒绝的请求除限流计数外没有其他副作用。
  const expectedKey = typeof env.UPLOAD_KEY === 'string' ? env.UPLOAD_KEY : '';
  if (!expectedKey) {
    console.error('未配置 UPLOAD_KEY，已拒绝创建分享。请执行 wrangler secret put UPLOAD_KEY 设置上传口令。');
    return fail('上传功能未开放', 403);
  }
  if (!(await timingSafeEqual(request.headers.get('x-upload-key') || '', expectedKey))) {
    return fail('上传口令不正确', 403);
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return fail('请求格式错误');
  }

  const name = typeof body.name === 'string' ? body.name.trim().slice(0, 200) : '';
  const mime = typeof body.mime === 'string' && body.mime.length < 120
    ? body.mime : 'application/octet-stream';
  const size = Number(body.size);
  const parts = Number(body.parts);
  const expiresIn = Number(body.expiresIn);
  const maxViews = Number(body.maxViews ?? 0);
  const password = typeof body.password === 'string' ? body.password : '';

  if (!name) return fail('缺少文件名');
  if (!Number.isInteger(size) || size <= 0 || size > CFG.maxFileSize) {
    return fail(`单文件最大 ${Math.floor(CFG.maxFileSize / 1024 / 1024)} MB`);
  }
  if (parts !== Math.ceil(size / CFG.chunkSize)) return fail('分片数量不正确');
  if (!EXPIRY_OPTIONS.has(expiresIn)) return fail('有效期不合法');
  if (!VIEW_OPTIONS.has(maxViews)) return fail('下载次数不合法');
  if (password.length > 128) return fail('密码不能超过 128 字符');

  if ((await activeTotalSize(env)) + size > CFG.maxTotalSize) {
    return fail('公共存储空间已满，请稍后再试', 503);
  }
  // 每个分块写入 1 次、删除时再删 1 次（removeShare 按分块逐个删除），故预留 parts * 2：
  // 200MB 文件 50 块预留 100 次，4MB 以内 1 块预留 2 次。
  if (!(await reserveKvOps(env, parts * 2))) {
    return fail('今日上传额度已用完，请明天再试', 503);
  }

  const token = makeToken();
  let salt = null;
  let passHash = null;
  if (password) {
    salt = makeToken(16);
    passHash = await sha256hex(`${salt}:${password}`);
  }

  const now = Date.now();
  let id = null;
  for (let attempt = 0; attempt < 8; attempt++) {
    const candidate = makeId();
    const result = await env.DB.prepare(
      `INSERT OR IGNORE INTO shares
        (id, name, mime, size, parts, token, created_at, expires_at, max_views, salt, pass_hash, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'uploading')`
    ).bind(candidate, name, mime, size, parts, token, now,
      now + expiresIn * 1000, maxViews, salt, passHash).run();
    if ((result.meta?.changes ?? 0) === 1) {
      id = candidate;
      break;
    }
  }
  if (!id) return fail('生成分享码失败，请重试', 500);

  return json({ id, parts, chunkSize: CFG.chunkSize, token });
}

async function handlePart(env, id, rawIndex, request) {
  if (!/^[A-Z0-9]{6}$/.test(id)) return fail('分享码格式错误');
  const token = request.headers.get('x-upload-token') || '';
  const row = await env.DB.prepare('SELECT token, parts, status FROM shares WHERE id = ?')
    .bind(id).first();
  if (!row || row.status !== 'uploading') return fail('分享不存在或已结束', 404);
  if (row.token !== token) return fail('无权上传此分片', 403);

  const index = Number(rawIndex);
  if (!Number.isInteger(index) || index < 0 || index >= row.parts) {
    return fail('分片序号错误');
  }

  const bytes = await request.arrayBuffer();
  if (bytes.byteLength === 0 || bytes.byteLength > CFG.chunkSize) {
    return fail('分片大小错误');
  }
  await env.FILES.put(`part:${id}:${index}`, bytes);
  return json({ ok: true, part: index });
}

async function handleFinish(env, id, request) {
  if (!/^[A-Z0-9]{6}$/.test(id)) return fail('分享码格式错误');
  const token = request.headers.get('x-upload-token') || '';
  const result = await env.DB.prepare(
    "UPDATE shares SET status = 'active' WHERE id = ? AND token = ? AND status = 'uploading'"
  ).bind(id, token).run();
  if ((result.meta?.changes ?? 0) !== 1) return fail('分享不存在或已完成', 404);
  return json({ ok: true, url: `/s/${id}` });
}

/* ------------------------------ 读取 ------------------------------ */

async function handleMeta(env, id, request) {
  if (!(await allowRequest(env, request, 'meta', CFG.rateMeta))) {
    return fail('查询太频繁，请稍后再试', 429);
  }
  const row = await getActiveShare(env, id);
  if (!row) return fail('分享不存在或已过期', 404);
  return json({
    name: row.name,
    mime: row.mime,
    size: row.size,
    expiresAt: row.expires_at,
    needPassword: Boolean(row.pass_hash),
    viewsLeft: row.max_views ? Math.max(0, row.max_views - row.views) : null,
  });
}

async function handleDownload(env, id, request, url, ctx) {
  const row = await getActiveShare(env, id);
  if (!row) return fail('分享不存在或已过期', 404);

  if (row.pass_hash) {
    const password = request.headers.get('x-password') || url.searchParams.get('password') || '';
    const supplied = await sha256hex(`${row.salt || ''}:${password}`);
    if (supplied !== row.pass_hash) return fail('密码错误', 403);
  }

  const encodedName = encodeURIComponent(row.name.replace(/[\r\n"]/g, '_'));
  const baseHeaders = {
    'content-type': row.mime || 'application/octet-stream',
    'content-disposition': `attachment; filename="${encodedName.replace(/%[0-9A-F]{2}/g, '_')}"; filename*=UTF-8''${encodedName}`,
    'accept-ranges': 'bytes',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  };

  // 解析 Range：断点续传 / 多线程下载的关键。手机下载器凭 206 + Content-Range 续传。
  let range = null;
  const rangeHeader = request.headers.get('range');
  const badRange = () => new Response(null, {
    status: 416,
    headers: { ...baseHeaders, 'content-range': `bytes */${row.size}` },
  });
  if (rangeHeader) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
    if (!match || (match[1] === '' && match[2] === '')) return badRange();
    let start;
    let end;
    if (match[1] === '') {
      const suffix = Number(match[2]);
      if (!Number.isInteger(suffix) || suffix <= 0 || suffix > row.size) return badRange();
      start = row.size - suffix;
      end = row.size - 1;
    } else {
      start = Number(match[1]);
      end = match[2] === '' ? row.size - 1 : Number(match[2]);
    }
    if (!Number.isInteger(start) || !Number.isInteger(end) || start > end || start >= row.size) return badRange();
    end = Math.min(end, row.size - 1);
    range = { start, end };
  }

  const length = range ? range.end - range.start + 1 : row.size;
  const headers = { ...baseHeaders, 'content-length': String(length) };
  if (range) headers['content-range'] = `bytes ${range.start}-${range.end}/${row.size}`;
  const status = range ? 206 : 200;

  // 手机浏览器「长按链接 → 下载」常先发 HEAD 探测文件，必须返回真实长度和文件名。
  // HEAD 不计入下载次数。
  if (request.method === 'HEAD') {
    return new Response(null, { status, headers });
  }

  const bump = await env.DB.prepare(
    'UPDATE shares SET views = views + 1 WHERE id = ? AND status = ? AND (max_views = 0 OR views < max_views)'
  ).bind(id, 'active').run();
  if ((bump.meta?.changes ?? 0) !== 1) return fail('下载次数已用完', 410);

  const burned = row.max_views > 0 && row.views + 1 >= row.max_views;
  if (burned) {
    await env.DB.prepare("UPDATE shares SET status = 'done' WHERE id = ?").bind(id).run();
  }

  // Workers 会忽略手写的 Content-Length：只有 FixedLengthStream 才会让运行时
  // 输出真实长度（手机据此显示进度，而不是 chunked 的“大小未知”）。
  // 并行预取 8 个分片，降低串行 KV 等待；定长流保证写出的字节数精确匹配。
  const firstPart = range ? Math.floor(range.start / CFG.chunkSize) : 0;
  const lastPart = range ? Math.floor(range.end / CFG.chunkSize) : row.parts - 1;
  const skip = range ? range.start % CFG.chunkSize : 0;
  const keep = range ? (range.end % CFG.chunkSize) + 1 : CFG.chunkSize;
  const PREFETCH = 8;

  const { readable, writable } = new FixedLengthStream(length);
  const writer = writable.getWriter();

  ctx.waitUntil((async () => {
    try {
      let next = firstPart;
      while (next <= lastPart) {
        const pending = [];
        for (let c = 0; c < PREFETCH && next <= lastPart; c++) {
          const index = next++;
          pending.push({
            index,
            data: env.FILES.get(`part:${id}:${index}`, 'arrayBuffer').then((value) => {
              if (!value) throw new Error('文件数据不完整，请联系分享者重新上传');
              return new Uint8Array(value);
            }),
          });
        }
        for (const item of pending) {
          let data = await item.data;
          if (range) {
            const from = item.index === firstPart ? skip : 0;
            const to = item.index === lastPart ? keep : data.byteLength;
            data = data.subarray(from, to);
          }
          await writer.write(data);
        }
      }
      await writer.close();
      if (burned) await removeShare(env, row);
    } catch (error) {
      console.error('下载流失败', id, error);
      try { await writer.abort(error); } catch { /* 流可能已关闭 */ }
    }
  })());

  return new Response(readable, { status, headers });
}

/** 首页展示的公共用量，不泄露分享列表。 */
async function handlePublicStats(env) {
  const row = await env.DB.prepare(
    "SELECT COUNT(*) AS n, COALESCE(SUM(size), 0) AS total FROM shares WHERE status = 'active' AND expires_at > ?"
  ).bind(Date.now()).first();
  return json({
    usedBytes: Number(row?.total ?? 0),
    maxBytes: CFG.maxTotalSize,
    activeShares: Number(row?.n ?? 0),
  });
}

/* ---------------------------- 管理后台 ---------------------------- */

async function handleAdminStats(env) {
  const now = Date.now();
  const active = await env.DB.prepare(
    "SELECT COUNT(*) AS n, COALESCE(SUM(size), 0) AS total FROM shares WHERE status = 'active' AND expires_at > ?"
  ).bind(now).first();
  const statuses = await env.DB.prepare(
    'SELECT status, COUNT(*) AS n FROM shares GROUP BY status'
  ).all();
  const usage = await env.DB.prepare(
    "SELECT total FROM usage WHERE day = ? AND kind = 'kv'"
  ).bind(utcDay()).first();
  return json({
    activeShares: Number(active?.n ?? 0),
    usedBytes: Number(active?.total ?? 0),
    maxBytes: CFG.maxTotalSize,
    kvOpsToday: Number(usage?.total ?? 0),
    kvOpsLimit: CFG.kvOpsPerDay,
    statuses: statuses.results ?? [],
  });
}

async function handleAdminShares(env) {
  const rows = await env.DB.prepare(
    `SELECT id, name, mime, size, parts, created_at, expires_at, max_views, views, status,
            pass_hash IS NOT NULL AS need_password
     FROM shares ORDER BY created_at DESC LIMIT 100`
  ).all();
  return json({ shares: rows.results ?? [] });
}

async function handleAdminPatch(env, id, request) {
  if (!/^[A-Z0-9]{6}$/.test(id)) return fail('分享码格式错误');
  let body;
  try {
    body = await request.json();
  } catch {
    return fail('请求格式错误');
  }
  const row = await env.DB.prepare('SELECT * FROM shares WHERE id = ?').bind(id).first();
  if (!row) return fail('分享不存在', 404);

  let expiresAt = row.expires_at;
  let maxViews = row.max_views;
  let salt = row.salt;
  let passHash = row.pass_hash;

  if (body.expiresIn !== undefined) {
    const value = Number(body.expiresIn);
    if (!EXPIRY_OPTIONS.has(value)) return fail('有效期不合法');
    expiresAt = Date.now() + value * 1000;
  }
  if (body.maxViews !== undefined) {
    const value = Number(body.maxViews);
    if (!VIEW_OPTIONS.has(value)) return fail('下载次数不合法');
    maxViews = value;
  }
  if (body.password !== undefined) {
    if (body.password === null || body.password === '') {
      salt = null;
      passHash = null;
    } else {
      const password = String(body.password);
      if (password.length > 128) return fail('密码过长');
      salt = makeToken(16);
      passHash = await sha256hex(`${salt}:${password}`);
    }
  }

  await env.DB.prepare(
    'UPDATE shares SET expires_at = ?, max_views = ?, salt = ?, pass_hash = ? WHERE id = ?'
  ).bind(expiresAt, maxViews, salt, passHash, id).run();
  return json({ ok: true, expiresAt, maxViews, needPassword: Boolean(passHash) });
}

/* ---------------------------- 定时清理 ---------------------------- */

async function cleanBatch(env, sql, binding) {
  const result = await env.DB.prepare(sql).bind(...binding).all();
  for (const row of result.results ?? []) {
    try {
      await removeShare(env, row);
    } catch (error) {
      console.error('清理失败', row.id, error);
    }
  }
}

async function handleCron(env) {
  const now = Date.now();
  await cleanBatch(env,
    "SELECT id, parts FROM shares WHERE status = 'active' AND expires_at <= ? LIMIT ?",
    [now, CFG.cleanupBatch]);
  await cleanBatch(env,
    "SELECT id, parts FROM shares WHERE status = 'uploading' AND created_at <= ? LIMIT ?",
    [now - 86400000, CFG.cleanupBatch]);
  await cleanBatch(env,
    "SELECT id, parts FROM shares WHERE status = 'done' LIMIT ?",
    [CFG.cleanupBatch]);
  await env.DB.prepare('DELETE FROM rate_limits WHERE window_start < ? LIMIT 100')
    .bind(now - 3600000).run();
}

/* ------------------------------ 路由 ------------------------------ */

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (path.startsWith('/api/admin/')) {
      if (!adminAuthorized(env, request)) return fail('未授权', 401);
      try {
        let match;
        if (path === '/api/admin/stats' && request.method === 'GET') {
          return await handleAdminStats(env);
        }
        if (path === '/api/admin/shares' && request.method === 'GET') {
          return await handleAdminShares(env);
        }
        if ((match = path.match(/^\/api\/admin\/share\/([A-Z0-9]{6})$/)) &&
            request.method === 'DELETE') {
          const row = await env.DB.prepare('SELECT id, parts FROM shares WHERE id = ?')
            .bind(match[1]).first();
          if (!row) return fail('分享不存在', 404);
          await removeShare(env, row);
          return json({ ok: true });
        }
        if ((match = path.match(/^\/api\/admin\/share\/([A-Z0-9]{6})$/)) &&
            request.method === 'PATCH') {
          return await handleAdminPatch(env, match[1], request);
        }
        return fail('接口不存在', 404);
      } catch (error) {
        return fail(`服务暂时不可用：${error?.message || '未知错误'}`, 500);
      }
    }

    if (path.startsWith('/api/')) {
      try {
        let match;
        if (path === '/api/share/init' && request.method === 'POST') {
          return await handleInit(request, env);
        }
        if ((match = path.match(/^\/api\/share\/([A-Z0-9]{6})\/part\/(\d+)$/)) &&
            request.method === 'PUT') {
          return await handlePart(env, match[1], match[2], request);
        }
        if ((match = path.match(/^\/api\/share\/([A-Z0-9]{6})\/finish$/)) &&
            request.method === 'POST') {
          return await handleFinish(env, match[1], request);
        }
        if ((match = path.match(/^\/api\/meta\/([A-Z0-9]{6})$/)) &&
            request.method === 'GET') {
          return await handleMeta(env, match[1], request);
        }
        if ((match = path.match(/^\/api\/download\/([A-Z0-9]{6})$/)) &&
            (request.method === 'GET' || request.method === 'HEAD')) {
          return await handleDownload(env, match[1], request, url, ctx);
        }
        if (path === '/api/stats' && request.method === 'GET') {
          return await handlePublicStats(env);
        }
        return fail('接口不存在', 404);
      } catch (error) {
        return fail(`服务暂时不可用：${error?.message || '未知错误'}`, 500);
      }
    }

    if (path === '/admin') {
      return Response.redirect(new URL('/admin/', url.origin).toString(), 302);
    }

    // 手机「长按链接 → 下载」用的直链：/d/XXXXXX 直接 302 到文件接口。
    const directLink = path.match(/^\/d\/([A-Z0-9]{6})\/?$/);
    if (directLink) {
      return Response.redirect(new URL(`/api/download/${directLink[1]}`, url.origin).toString(), 302);
    }

    const shortLink = path.match(/^\/s\/([A-Z0-9]{6})\/?$/);
    if (shortLink) {
      // 服务端直出文件信息，首屏完整；保留地址 /s/XXXXXX。
      // 不能 302 到 /share.html?code=…：Workers Assets 会把 .html 规范成 /share 并丢掉 query。
      return await renderSharePage(env, url, shortLink[1]);
    }

    return env.ASSETS.fetch(request);
  },

  async scheduled(_controller, env, _ctx) {
    try {
      await handleCron(env);
    } catch (error) {
      console.error('定时任务执行失败', error);
    }
  },
};

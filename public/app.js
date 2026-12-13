const $ = (id) => document.getElementById(id);
const CHUNK_SIZE = 4 * 1024 * 1024;
const MAX_FILE_SIZE = 20 * 1024 * 1024;
const UPLOAD_KEY_STORE = 'ts-upload-key';
const UPLOAD_KEY_INVALID = '上传口令不正确';

let selectedFiles = [];
let currentMeta = null;
let uploading = false;
let abortController = null;

function formatSize(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function formatTime(ms) {
  return new Date(ms).toLocaleString('zh-CN', { hour12: false });
}

function setStatus(text, isError = false) {
  const el = $('uploadStatus');
  el.textContent = text;
  el.classList.toggle('error', isError);
}

function setFetchStatus(text, isError = false) {
  const el = $('fetchStatus');
  el.textContent = text;
  el.classList.toggle('error', isError);
}

function switchTab(name) {
  document.querySelectorAll('.tab').forEach((t) => {
    t.classList.toggle('active', t.dataset.tab === name);
  });
  document.querySelectorAll('.panel').forEach((p) => {
    p.classList.toggle('active', p.id === `panel-${name}`);
  });
}

document.querySelectorAll('.tab').forEach((tab) => {
  tab.addEventListener('click', () => switchTab(tab.dataset.tab));
});

/* -------------------------- 用量静默检查 -------------------------- */

let usageCache = null;
let usageFetchedAt = 0;

async function getUsage() {
  if (usageCache && Date.now() - usageFetchedAt < 60_000) return usageCache;
  try {
    const res = await fetch('/api/stats');
    if (!res.ok) return null;
    const data = await res.json();
    usageCache = data;
    usageFetchedAt = Date.now();
    return data;
  } catch {
    return null;
  }
}

// 上传完成后让缓存失效；不恢复配额条，只用于下次拖入时的容量判断
async function loadQuota() {
  usageCache = null;
  usageFetchedAt = 0;
}

async function checkCapacity() {
  const usage = await getUsage();
  if (!usage) return;
  const incomingSize = selectedFiles.reduce((sum, f) => sum + f.size, 0);
  if (Number.isFinite(usage.usedBytes) && Number.isFinite(usage.maxBytes)
      && usage.usedBytes + incomingSize > usage.maxBytes) {
    setStatus('空间不足，请稍后再试', true);
  }
}

/* ---------------------------- 选择文件 ---------------------------- */

function pickFiles(fileList) {
  const incoming = Array.from(fileList || []);
  if (!incoming.length) return;

  const rejected = incoming.filter((f) => f.size > MAX_FILE_SIZE);
  const accepted = incoming.filter((f) => f.size <= MAX_FILE_SIZE);
  selectedFiles = accepted;

  const lines = accepted.map((f) => `${f.name} · ${formatSize(f.size)}`);
  if (rejected.length) {
    lines.push(`${rejected.length} 个文件超过 20 MB，已跳过`);
  }
  $('fileInfo').hidden = false;
  $('fileInfo').innerHTML = '';
  lines.forEach((line) => {
    const div = document.createElement('div');
    div.textContent = line;
    $('fileInfo').appendChild(div);
  });
  setStatus(rejected.length ? '部分文件超过 20 MB，已跳过' : '', rejected.length > 0);
  checkCapacity();
}

$('file').addEventListener('change', (e) => pickFiles(e.target.files));

const drop = $('drop');
['dragenter', 'dragover'].forEach((type) => {
  drop.addEventListener(type, (e) => {
    e.preventDefault();
    drop.classList.add('over');
  });
});
['dragleave', 'drop'].forEach((type) => {
  drop.addEventListener(type, (e) => {
    e.preventDefault();
    drop.classList.remove('over');
  });
});
drop.addEventListener('drop', (e) => pickFiles(e.dataTransfer.files));
drop.addEventListener('click', () => $('file').click());

/* ---------------------------- 上传口令 ---------------------------- */

// 首次创建成功后把口令存在浏览器里，下次自动回填；隐私模式下 localStorage 不可用则静默忽略。
function savedUploadKey() {
  try {
    return localStorage.getItem(UPLOAD_KEY_STORE) || '';
  } catch {
    return '';
  }
}

function rememberUploadKey(key) {
  try {
    localStorage.setItem(UPLOAD_KEY_STORE, key);
  } catch { /* 无法保存时下次手动输入即可 */ }
}

function forgetUploadKey() {
  try {
    localStorage.removeItem(UPLOAD_KEY_STORE);
  } catch { /* 本来就没存上 */ }
}

$('uploadKey').value = savedUploadKey();

/* ------------------------------ 上传 ------------------------------ */

function addResultRow(name, url) {
  const item = document.createElement('div');
  item.className = 'dialog-link';

  const row = document.createElement('div');
  row.className = 'link-row';
  const input = document.createElement('input');
  input.readOnly = true;
  input.value = url;
  const copy = document.createElement('button');
  copy.textContent = '复制';
  copy.dataset.copy = url;
  row.appendChild(input);
  row.appendChild(copy);

  if (name) {
    const label = document.createElement('div');
    label.className = 'dialog-name';
    label.textContent = name;
    item.appendChild(label);
  }
  item.appendChild(row);
  $('dialogList').appendChild(item);
}

$('dialogList').addEventListener('click', async (e) => {
  const button = e.target.closest('button[data-copy]');
  if (!button) return;
  try {
    await navigator.clipboard.writeText(button.dataset.copy);
    button.textContent = '已复制';
  } catch {
    const input = button.parentElement.querySelector('input');
    input.select();
    document.execCommand('copy');
    button.textContent = '已复制';
  }
  setTimeout(() => { button.textContent = '复制'; }, 1800);
});

$('dialogClose').addEventListener('click', () => $('resultDialog').close());
$('resultDialog').addEventListener('click', (e) => {
  if (e.target === $('resultDialog')) $('resultDialog').close();
});

async function uploadOne(file, signal) {
  const parts = Math.max(1, Math.ceil(file.size / CHUNK_SIZE));
  setStatus(`[${file.name}] 正在创建分享…`);
  const uploadKey = $('uploadKey').value.trim();

  const initRes = await fetch('/api/share/init', {
    method: 'POST',
    signal,
    headers: {
      'content-type': 'application/json',
      'x-upload-key': uploadKey,
    },
    body: JSON.stringify({
      name: file.name,
      mime: file.type || 'application/octet-stream',
      size: file.size,
      parts,
      expiresIn: Number($('expiry').value),
      // 首页已下架「可下载次数」选项，固定按不限次数提交；服务端仍完整支持次数限制
      maxViews: 0,
      password: $('password').value,
    }),
  });
  const init = await initRes.json().catch(() => ({}));
  if (!initRes.ok) {
    // 口令不对：清掉本地记住的那个，避免一直拿错的去试
    if (initRes.status === 403 && init.error === UPLOAD_KEY_INVALID) forgetUploadKey();
    throw new Error(init.error || '创建分享失败');
  }
  rememberUploadKey(uploadKey);

  for (let i = 0; i < parts; i++) {
    const slice = file.slice(i * CHUNK_SIZE, Math.min((i + 1) * CHUNK_SIZE, file.size));
    const res = await fetch(`/api/share/${init.id}/part/${i}`, {
      method: 'PUT',
      signal,
      headers: {
        'content-type': 'application/octet-stream',
        'x-upload-token': init.token,
      },
      body: slice,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `第 ${i + 1} 片上传失败`);
    $('bar').style.transform = `scaleX(${(i + 1) / parts})`;
    setStatus(`[${file.name}] 正在上传 ${i + 1} / ${parts} 片…`);
  }

  const finishRes = await fetch(`/api/share/${init.id}/finish`, {
    method: 'POST',
    signal,
    headers: { 'x-upload-token': init.token },
  });
  const finished = await finishRes.json().catch(() => ({}));
  if (!finishRes.ok) throw new Error(finished.error || '完成上传失败');

  addResultRow(file.name, new URL(`/s/${init.id}`, location.href).href);
}

$('uploadBtn').addEventListener('click', async () => {
  if (uploading) {
    abortController?.abort();
    return;
  }
  if (!selectedFiles.length) {
    setStatus('请先选择文件', true);
    return;
  }
  if (!$('uploadKey').value.trim()) {
    setStatus('请输入上传口令', true);
    $('uploadKey').focus();
    return;
  }

  uploading = true;
  abortController = new AbortController();
  const btn = $('uploadBtn');
  btn.textContent = '取消上传';
  $('dialogList').innerHTML = '';
  $('progress').hidden = false;
  $('bar').style.transform = 'scaleX(0)';

  try {
    for (let i = 0; i < selectedFiles.length; i++) {
      setStatus(`正在上传第 ${i + 1} / ${selectedFiles.length} 个文件…`);
      await uploadOne(selectedFiles[i], abortController.signal);
    }
    $('resultDialog').showModal();
    setStatus('');
    loadQuota();
  } catch (error) {
    setStatus(error.name === 'AbortError' ? '已取消上传' : (error.message || '上传失败'), true);
  } finally {
    uploading = false;
    abortController = null;
    btn.textContent = '生成分享链接';
  }
});

/* ------------------------------ 提取 ------------------------------ */

$('queryBtn').addEventListener('click', queryShare);
$('code').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') queryShare();
});

async function queryShare() {
  const code = $('code').value.trim().toUpperCase();
  if (!/^[A-Z0-9]{6}$/.test(code)) {
    setFetchStatus('请输入 6 位分享码', true);
    return;
  }
  setFetchStatus('正在查询…');
  $('meta').hidden = true;
  currentMeta = null;
  try {
    const res = await fetch(`/api/meta/${code}`);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      setFetchStatus(data.error || '查询失败', true);
      return;
    }
    currentMeta = { ...data, code };
    $('metaName').textContent = data.name;
    // 去掉自解释：提取页只保留文件名与操作按钮
    $('pwBox').hidden = !data.needPassword;
    $('fetchPassword').value = '';
    $('meta').hidden = false;
    setFetchStatus('');
  } catch (error) {
    setFetchStatus(error.message || '查询失败', true);
  }
}

$('downloadBtn').addEventListener('click', async () => {
  if (!currentMeta) {
    setFetchStatus('请先查询分享码', true);
    return;
  }
  const btn = $('downloadBtn');
  btn.disabled = true;
  try {
    const res = await fetch(`/api/download/${currentMeta.code}`, {
      headers: { 'x-password': $('fetchPassword').value },
    });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      throw new Error(data.error || '下载失败');
    }
    const blob = await res.blob();
    const disposition = res.headers.get('content-disposition') || '';
    const match = disposition.match(/filename\*=UTF-8''([^;]+)/i);
    const filename = match ? decodeURIComponent(match[1]) : currentMeta.name;
    const href = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = href;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(href), 10000);
    setFetchStatus('已开始下载');
  } catch (error) {
    setFetchStatus(error.message || '下载失败', true);
  } finally {
    btn.disabled = false;
  }
});

/* -------------------------- 短链自动填码 -------------------------- */

const sharedCode = new URLSearchParams(location.search).get('s');
if (sharedCode && /^[A-Z0-9]{6}$/i.test(sharedCode)) {
  switchTab('fetch');
  $('code').value = sharedCode.toUpperCase();
  queryShare();
}

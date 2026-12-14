const $ = (id) => document.getElementById(id);
const CHUNK_SIZE = 4 * 1024 * 1024;
const MAX_FILE_SIZE = 200 * 1024 * 1024;
const UPLOAD_KEY_STORE = 'ts-upload-key';
const UPLOAD_KEY_INVALID = '上传口令不正确';

let selectedFiles = [];
let uploading = false;
let abortController = null;

function formatSize(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function setStatus(text, isError = false) {
  const el = $('uploadStatus');
  el.textContent = text;
  el.classList.toggle('error', isError);
}

function pickFiles(fileList) {
  if (uploading) return;
  const incoming = Array.from(fileList || []);
  if (!incoming.length) return;

  selectedFiles = incoming.filter(f => f.size > 0 && f.size <= MAX_FILE_SIZE);
  const skipped = incoming.length - selectedFiles.length;
  $('fileInfo').hidden = !selectedFiles.length;
  $('fileInfo').textContent = selectedFiles.map(f => `${f.name} · ${formatSize(f.size)}`).join('\n');
  $('pickLabel').textContent = selectedFiles.length ? '重选文件' : '选择文件';
  setStatus(skipped ? `已跳过 ${skipped} 个空文件或超过 200 MB 的文件` : '', !!skipped);
  $('file').value = '';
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
  item.className = 'result-item';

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
    label.className = 'result-name';
    label.textContent = name;
    item.appendChild(label);
  }
  item.appendChild(row);
  $('results').appendChild(item);
}

$('results').addEventListener('click', async (e) => {
  const button = e.target.closest('button[data-copy]');
  if (!button) return;
  try {
    await navigator.clipboard.writeText(button.dataset.copy);
    button.textContent = '已复制';
  } catch {
    const input = button.parentElement.querySelector('input');
    input.select();
    button.textContent = document.execCommand('copy') ? '已复制' : '请手动复制';
  }
  setTimeout(() => { button.textContent = '复制'; }, 1800);
});

async function uploadOne(file, signal) {
  const parts = Math.max(1, Math.ceil(file.size / CHUNK_SIZE));
  setStatus(`[${file.name}] 准备中…`);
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
    setStatus(`[${file.name}] ${Math.round((i + 1) / parts * 100)}%`);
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
  const controls = [drop, $('uploadKey'), $('expiry'), $('password')];
  controls.forEach(el => el.disabled = true);
  abortController = new AbortController();
  const btn = $('uploadBtn');
  btn.textContent = '取消上传';
  $('results').innerHTML = '';
  $('progress').hidden = false;
  $('bar').style.transform = 'scaleX(0)';

  try {
    for (let i = 0; i < selectedFiles.length; i++) {
      await uploadOne(selectedFiles[i], abortController.signal);
    }
    selectedFiles = [];
    $('fileInfo').hidden = true;
    $('pickLabel').textContent = '选择文件';
    setStatus('');
  } catch (error) {
    setStatus(error.name === 'AbortError' ? '已取消上传' : (error.message || '上传失败'), true);
  } finally {
    uploading = false;
    controls.forEach(el => el.disabled = false);
    $('progress').hidden = true;
    abortController = null;
    btn.textContent = '分享';
  }
});

$('pickup').addEventListener('submit', event => {
  event.preventDefault();
  location.assign('/s/' + $('code').value.toUpperCase());
});

const sharedCode = new URLSearchParams(location.search).get('s');
if (/^[A-Z0-9]{6}$/i.test(sharedCode || '')) {
  location.replace('/s/' + sharedCode.toUpperCase());
}

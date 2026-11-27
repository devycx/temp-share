const $ = (id) => document.getElementById(id);
let token = sessionStorage.getItem('ts-admin-token') || '';
let shares = [];
let editingId = null;

function formatSize(bytes) {
  if (!bytes && bytes !== 0) return '—';
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function formatTime(ms) {
  return new Date(ms).toLocaleString('zh-CN', { hour12: false });
}

function setStatus(text, isError = false) {
  const el = $('adminStatus');
  el.textContent = text;
  el.classList.toggle('error', isError);
}

async function api(path, options = {}) {
  const res = await fetch(path, {
    ...options,
    headers: {
      'content-type': 'application/json',
      'x-admin-token': token,
      ...(options.headers || {}),
    },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `请求失败（${res.status}）`);
  return data;
}

function showDashboard() {
  $('loginBox').hidden = true;
  $('dashboard').hidden = false;
}

async function login() {
  token = $('token').value.trim();
  if (!token) {
    $('loginStatus').textContent = '请输入管理令牌';
    $('loginStatus').classList.add('error');
    return;
  }
  try {
    await api('/api/admin/stats');
    sessionStorage.setItem('ts-admin-token', token);
    $('loginStatus').textContent = '';
    showDashboard();
    await refresh();
  } catch (error) {
    $('loginStatus').textContent = error.message;
    $('loginStatus').classList.add('error');
  }
}

$('loginBtn').addEventListener('click', login);
$('token').addEventListener('keydown', (e) => { if (e.key === 'Enter') login(); });

async function refresh() {
  const [stats, list] = await Promise.all([
    api('/api/admin/stats'),
    api('/api/admin/shares'),
  ]);
  $('statShares').textContent = stats.activeShares;
  $('statSize').textContent = formatSize(stats.usedBytes);
  $('statOps').textContent = `${stats.kvOpsToday} / ${stats.kvOpsLimit}`;
  $('statQuota').textContent = formatSize(stats.maxBytes);
  const percent = Math.min(100, (stats.usedBytes / stats.maxBytes) * 100);
  $('statBar').style.transform = `scaleX(${percent / 100})`;
  $('statQuotaText').textContent = `${percent.toFixed(1)}% 已使用`;

  shares = list.shares || [];
  const tbody = $('shareRows');
  tbody.innerHTML = '';
  if (!shares.length) {
    const tr = document.createElement('tr');
    const td = document.createElement('td');
    td.colSpan = 7;
    td.textContent = '暂无分享记录';
    tr.appendChild(td);
    tbody.appendChild(tr);
  }
  for (const s of shares) {
    const tr = document.createElement('tr');
    const cells = [
      s.id,
      s.name,
      formatSize(s.size),
      formatTime(s.expires_at),
      `${s.views} / ${s.max_views === 0 ? '∞' : s.max_views}`,
      `${s.status}${s.need_password ? ' · 有密码' : ''}`,
      '',
    ];
    cells.forEach((text, i) => {
      const td = document.createElement('td');
      td.textContent = text;
      if (i === 0) td.className = 'code-cell';
      tr.appendChild(td);
    });

    const actions = tr.lastElementChild;
    const copy = document.createElement('button');
    copy.textContent = '复制';
    copy.addEventListener('click', () => {
      navigator.clipboard?.writeText(new URL(`/s/${s.id}`, location.href).href);
      copy.textContent = '已复制';
      setTimeout(() => { copy.textContent = '复制链接'; }, 1500);
    });
    const edit = document.createElement('button');
    edit.textContent = '编辑';
    edit.addEventListener('click', () => openEditor(s));
    const del = document.createElement('button');
    del.textContent = '删除';
    del.addEventListener('click', () => removeShare(s.id));
    actions.className = 'row-actions';
    actions.append(copy, edit, del);
    tbody.appendChild(tr);
  }
  setStatus('');
}

function openEditor(share) {
  editingId = share.id;
  $('editorTitle').textContent = `编辑 ${share.id} · ${share.name}`;
  $('editExpiry').value = '86400';
  $('editViews').value = String(share.max_views);
  $('editPassword').value = '';
  $('clearPassword').checked = false;
  $('editor').hidden = false;
  $('editor').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

$('cancelBtn').addEventListener('click', () => {
  $('editor').hidden = true;
  editingId = null;
});

$('saveBtn').addEventListener('click', async () => {
  if (!editingId) return;
  const body = {
    expiresIn: Number($('editExpiry').value),
    maxViews: Number($('editViews').value),
  };
  if ($('clearPassword').checked) {
    body.password = null;
  } else if ($('editPassword').value) {
    body.password = $('editPassword').value;
  }
  try {
    await api(`/api/admin/share/${editingId}`, { method: 'PATCH', body: JSON.stringify(body) });
    $('editor').hidden = true;
    editingId = null;
    await refresh();
  } catch (error) {
    setStatus(error.message, true);
  }
});

async function removeShare(id) {
  if (!window.confirm(`确定删除分享 ${id}？文件分片会一并清除，不可恢复。`)) return;
  try {
    await api(`/api/admin/share/${id}`, { method: 'DELETE' });
    await refresh();
  } catch (error) {
    setStatus(error.message, true);
  }
}

if (token) {
  api('/api/admin/stats').then(() => {
    showDashboard();
    refresh().catch((e) => setStatus(e.message, true));
  }).catch(() => {
    sessionStorage.removeItem('ts-admin-token');
    token = '';
  });
}

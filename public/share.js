const $ = (id) => document.getElementById(id);

function shareCode() {
  const fromQuery = new URLSearchParams(location.search).get('code');
  if (fromQuery) return fromQuery.toUpperCase();
  const fromPath = location.pathname.match(/^\/s\/([A-Z0-9]{6})\/?$/i);
  return fromPath ? fromPath[1].toUpperCase() : '';
}

function formatSize(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(2)} MiB`;
}

function formatTime(ms) {
  return new Date(ms).toLocaleString('zh-CN', {
    year: 'numeric', month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false,
  });
}

function fail(message) {
  $('errorBox').textContent = message;
  $('errorBox').classList.add('error');
}

async function load() {
  const code = shareCode();
  if (!code || !/^[A-Z0-9]{6}$/.test(code)) {
    fail('分享码无效，请检查链接后重试。');
    return;
  }
  $('codeStamp').textContent = `TMP · ${code}`;
  $('directLink').textContent = `/d/${code}`;

  let meta;
  try {
    const res = await fetch(`/api/meta/${code}`);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || '查询失败');
    meta = data;
  } catch (error) {
    fail(error.message || '暂时无法查询这份分享，请稍后再试。');
    return;
  }

  $('fileName').textContent = meta.name || '未命名文件';
  $('fileSize').textContent = formatSize(Number(meta.size) || 0);
  $('fileExpiry').textContent = formatTime(Number(meta.expiresAt));
  if (meta.viewsLeft !== null && meta.viewsLeft !== undefined) {
    $('viewsWrap').hidden = false;
    $('fileViews').textContent = `${meta.viewsLeft} 次`;
  }
  if (meta.needPassword) $('pwBox').hidden = false;

  $('parcel').hidden = false;
  $('foot').hidden = false;
}

$('downloadBtn').addEventListener('click', async () => {
  const code = shareCode();
  const button = $('downloadBtn');
  button.disabled = true;
  $('status').textContent = '正在准备文件…';
  $('status').classList.remove('error');
  try {
    const password = $('pw').value;
    if (!password) {
      // 无密码时直接导航，浏览器按 Content-Disposition 下载，避免把 152 MB 读进内存。
      window.location.href = `/api/download/${code}`;
      $('status').textContent = '下载已开始。';
      return;
    }
    const res = await fetch(`/api/download/${code}`, {
      headers: { 'x-password': password },
    });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      throw new Error(data.error || '下载失败');
    }
    const blob = await res.blob();
    const href = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = href;
    const name = $('fileName').textContent;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(href), 60_000);
    $('status').textContent = '下载已开始。';
  } catch (error) {
    $('status').textContent = error.message || '下载失败';
    $('status').classList.add('error');
  } finally {
    button.disabled = false;
  }
});

load();

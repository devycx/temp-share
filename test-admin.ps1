$ErrorActionPreference = 'Stop'
$base = 'http://127.0.0.1:8787'
$tmp = Join-Path (Get-Location) '.tmp'
$token = 'test-admin-token'

function Post-Json($path, $obj, $headers = @{}) {
  $payload = $obj | ConvertTo-Json -Compress
  $file = Join-Path $tmp 'payload-admin.json'
  [IO.File]::WriteAllText($file, $payload, [Text.Encoding]::UTF8)
  $args = @('-s', '--noproxy', '*', '--max-time', '15', '-X', 'POST', "$base$path", '-H', 'content-type: application/json', '--data-binary', "@$file")
  foreach ($k in $headers.Keys) { $args += @('-H', "$k`: $($headers[$k])") }
  return (curl.exe @args | ConvertFrom-Json)
}

# 1) 公共用量
$stats = curl.exe -s --noproxy '*' --max-time 15 "$base/api/stats" | ConvertFrom-Json
if (-not $stats.maxBytes -or $stats.usedBytes -lt 0) { throw 'public stats failed' }
Write-Host "PASS  public stats used=$($stats.usedBytes)"

# 2) 后台鉴权
$unauth = curl.exe -s --noproxy '*' --max-time 15 -o NUL -w '%{http_code}' "$base/api/admin/stats"
if ($unauth -ne '401') { throw "admin auth expected 401, got $unauth" }
$auth = curl.exe -s --noproxy '*' --max-time 15 -o NUL -w '%{http_code}' -H "x-admin-token: $token" "$base/api/admin/stats"
if ($auth -ne '200') { throw "admin auth expected 200, got $auth" }
Write-Host 'PASS  admin auth guard'

# 3) 后台页面路由
$redirect = curl.exe -s --noproxy '*' --max-time 15 -o NUL -w '%{http_code}' "$base/admin"
if ($redirect -ne '302' -and $redirect -ne '307') { throw "/admin redirect got $redirect" }
$page = curl.exe -s --noproxy '*' --max-time 15 "$base/admin/" | Out-String
if ($page -notmatch 'admin/app.js') { throw '/admin/ page missing' }
Write-Host 'PASS  admin page routes'

# 4) 建一个分享供后台操作
$bytes = [Text.Encoding]::UTF8.GetBytes('admintest')
$init = Post-Json '/api/share/init' @{
  name = 'admin.txt'; mime = 'text/plain'; size = $bytes.Length; parts = 1
  expiresIn = 3600; maxViews = 0; password = ''
}
if (-not $init.id) { throw "init failed: $($init | ConvertTo-Json)" }
$partFile = Join-Path $tmp 'admin-part.bin'
[IO.File]::WriteAllBytes($partFile, $bytes)
$up = curl.exe -s --noproxy '*' --max-time 15 -o NUL -w '%{http_code}' -X PUT "$base/api/share/$($init.id)/part/0" `
  -H "x-upload-token: $($init.token)" --data-binary "@$partFile"
if ($up -ne '200') { throw "part upload got $up" }
$fin = curl.exe -s --noproxy '*' --max-time 15 -X POST "$base/api/share/$($init.id)/finish" -H "x-upload-token: $($init.token)" | ConvertFrom-Json
if (-not $fin.ok) { throw 'finish failed' }
Write-Host "PASS  created share $($init.id)"

# 5) 后台列表
$list = curl.exe -s --noproxy '*' --max-time 15 -H "x-admin-token: $token" "$base/api/admin/shares" | ConvertFrom-Json
if (-not ($list.shares | Where-Object { $_.id -eq $init.id })) { throw 'share missing in admin list' }
Write-Host 'PASS  admin share list'

# 6) 后台改密码 / 次数
$patchBody = @{ expiresIn = 86400; maxViews = 5; password = 'newpass' } | ConvertTo-Json -Compress
$patchFile = Join-Path $tmp 'patch.json'
[IO.File]::WriteAllText($patchFile, $patchBody, [Text.Encoding]::UTF8)
$patched = curl.exe -s --noproxy '*' --max-time 15 -X PATCH "$base/api/admin/share/$($init.id)" `
  -H "x-admin-token: $token" -H 'content-type: application/json' --data-binary "@$patchFile" | ConvertFrom-Json
if (-not $patched.ok -or -not $patched.needPassword) { throw "patch failed: $($patched | ConvertTo-Json)" }
$meta = curl.exe -s --noproxy '*' --max-time 15 "$base/api/meta/$($init.id)" | ConvertFrom-Json
if (-not $meta.needPassword -or $meta.viewsLeft -ne 5) { throw 'patch not reflected in meta' }
Write-Host 'PASS  admin patch password/views'

# 7) 后台删除
$deleted = curl.exe -s --noproxy '*' --max-time 15 -X DELETE "$base/api/admin/share/$($init.id)" -H "x-admin-token: $token" | ConvertFrom-Json
if (-not $deleted.ok) { throw 'admin delete failed' }
$gone = curl.exe -s --noproxy '*' --max-time 15 -o NUL -w '%{http_code}' "$base/api/meta/$($init.id)"
if ($gone -ne '404') { throw "deleted share still accessible: $gone" }
Write-Host 'PASS  admin delete'

# 8) 限流兜底（放在最后，避免影响前面的用例）
$codes = @()
for ($i = 0; $i -lt 38; $i++) {
  $codes += curl.exe -s --noproxy '*' --max-time 15 -o NUL -w '%{http_code}' "$base/api/meta/AAAAAA"
}
if (-not ($codes -contains '429')) { throw "rate limit not triggered: $($codes -join ',')" }
Write-Host "PASS  rate limit (429 seen after $($codes.IndexOf('429'))+1 requests)"

Write-Host 'ALL ADMIN TESTS PASSED'

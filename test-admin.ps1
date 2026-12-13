$ErrorActionPreference = 'Stop'
$base = 'http://127.0.0.1:8787'
$root = $PSScriptRoot
$tmp = Join-Path $root '.tmp'
$token = 'test-admin-token'
# Must match UPLOAD_KEY in wrangler.test.toml; POST /api/share/init requires it as a header.
$uploadKey = 'test-upload-key'
New-Item -ItemType Directory -Force -Path $tmp | Out-Null

function Post-Json($path, $obj, $headers = @{}) {
  $payload = $obj | ConvertTo-Json -Compress
  $file = Join-Path $tmp 'payload-admin.json'
  [IO.File]::WriteAllText($file, $payload, [Text.Encoding]::UTF8)
  $curlArgs = @('-s', '--noproxy', '*', '--max-time', '15', '-X', 'POST', "$base$path", '-H', 'content-type: application/json', '--data-binary', "@$file")
  foreach ($k in $headers.Keys) { $curlArgs += @('-H', "$k`: $($headers[$k])") }
  return (curl.exe @curlArgs | ConvertFrom-Json)
}

# 1) public usage stats
$stats = curl.exe -s --noproxy '*' --max-time 15 "$base/api/stats" | ConvertFrom-Json
if (-not $stats.maxBytes -or $stats.usedBytes -lt 0) { throw 'public stats failed' }
Write-Host "PASS  public stats used=$($stats.usedBytes)"

# 2) admin auth guard
$unauth = curl.exe -s --noproxy '*' --max-time 15 -o NUL -w '%{http_code}' "$base/api/admin/stats"
if ($unauth -ne '401') { throw "admin auth expected 401, got $unauth" }
$auth = curl.exe -s --noproxy '*' --max-time 15 -o NUL -w '%{http_code}' -H "x-admin-token: $token" "$base/api/admin/stats"
if ($auth -ne '200') { throw "admin auth expected 200, got $auth" }
Write-Host 'PASS  admin auth guard'

# 2b) admin stats expose the self-imposed daily KV op limit (must be 450) and today's reservation
$adminStats = curl.exe -s --noproxy '*' --max-time 15 -H "x-admin-token: $token" "$base/api/admin/stats" | ConvertFrom-Json
if ([int]$adminStats.kvOpsLimit -ne 450) { throw "kvOpsLimit expected 450, got $($adminStats.kvOpsLimit)" }
if ($null -eq $adminStats.kvOpsToday -or [int]$adminStats.kvOpsToday -lt 0) { throw "kvOpsToday missing or negative: $($adminStats.kvOpsToday)" }
if ([int]$adminStats.kvOpsToday -gt 450) { throw "kvOpsToday $($adminStats.kvOpsToday) exceeds limit 450" }
Write-Host "PASS  admin stats kvOpsLimit=$($adminStats.kvOpsLimit) kvOpsToday=$($adminStats.kvOpsToday)"

# 3) admin page routes
$redirect = curl.exe -s --noproxy '*' --max-time 15 -o NUL -w '%{http_code}' "$base/admin"
if ($redirect -ne '302' -and $redirect -ne '307') { throw "/admin redirect got $redirect" }
$page = curl.exe -s --noproxy '*' --max-time 15 "$base/admin/" | Out-String
if ($page -notmatch 'admin/app.js') { throw '/admin/ page missing' }
Write-Host 'PASS  admin page routes'

# 4) create a share for the admin operations (needs the upload key header)
$bytes = [Text.Encoding]::UTF8.GetBytes('admintest')
$init = Post-Json '/api/share/init' @{
  name = 'admin.txt'; mime = 'text/plain'; size = $bytes.Length; parts = 1
  expiresIn = 3600; maxViews = 0; password = ''
} @{ 'x-upload-key' = $uploadKey }
if (-not $init.id) { throw "init failed: $($init | ConvertTo-Json)" }
$partFile = Join-Path $tmp 'admin-part.bin'
[IO.File]::WriteAllBytes($partFile, $bytes)
$up = curl.exe -s --noproxy '*' --max-time 15 -o NUL -w '%{http_code}' -X PUT "$base/api/share/$($init.id)/part/0" `
  -H "x-upload-token: $($init.token)" --data-binary "@$partFile"
if ($up -ne '200') { throw "part upload got $up" }
$fin = curl.exe -s --noproxy '*' --max-time 15 -X POST "$base/api/share/$($init.id)/finish" -H "x-upload-token: $($init.token)" | ConvertFrom-Json
if (-not $fin.ok) { throw 'finish failed' }
Write-Host "PASS  created share $($init.id)"

# 5) admin share list
$list = curl.exe -s --noproxy '*' --max-time 15 -H "x-admin-token: $token" "$base/api/admin/shares" | ConvertFrom-Json
if (-not ($list.shares | Where-Object { $_.id -eq $init.id })) { throw 'share missing in admin list' }
Write-Host 'PASS  admin share list'

# 6) admin patch: password / view limit (server-side view limit support must stay)
$patchBody = @{ expiresIn = 86400; maxViews = 5; password = 'newpass' } | ConvertTo-Json -Compress
$patchFile = Join-Path $tmp 'patch.json'
[IO.File]::WriteAllText($patchFile, $patchBody, [Text.Encoding]::UTF8)
$patched = curl.exe -s --noproxy '*' --max-time 15 -X PATCH "$base/api/admin/share/$($init.id)" `
  -H "x-admin-token: $token" -H 'content-type: application/json' --data-binary "@$patchFile" | ConvertFrom-Json
if (-not $patched.ok -or -not $patched.needPassword) { throw "patch failed: $($patched | ConvertTo-Json)" }
$meta = curl.exe -s --noproxy '*' --max-time 15 "$base/api/meta/$($init.id)" | ConvertFrom-Json
if (-not $meta.needPassword -or $meta.viewsLeft -ne 5) { throw 'patch not reflected in meta' }
Write-Host 'PASS  admin patch password/views'

# 7) admin delete
$deleted = curl.exe -s --noproxy '*' --max-time 15 -X DELETE "$base/api/admin/share/$($init.id)" -H "x-admin-token: $token" | ConvertFrom-Json
if (-not $deleted.ok) { throw 'admin delete failed' }
$gone = curl.exe -s --noproxy '*' --max-time 15 -o NUL -w '%{http_code}' "$base/api/meta/$($init.id)"
if ($gone -ne '404') { throw "deleted share still accessible: $gone" }
Write-Host 'PASS  admin delete'

# 8) rate limit fallback (last, so the 429s do not disturb the cases above)
# The limit window is aligned to the wall-clock minute, so the loop may straddle a window reset.
# 30 allowed per window: 70 requests always cross the limit even when the first 30 fall into the old window.
$codes = @()
for ($i = 0; $i -lt 70; $i++) {
  $code = curl.exe -s --noproxy '*' --max-time 15 -o NUL -w '%{http_code}' "$base/api/meta/AAAAAA"
  $codes += $code
  if ($code -eq '429') { break }
}
if (-not ($codes -contains '429')) { throw "rate limit not triggered: $($codes -join ',')" }
Write-Host "PASS  rate limit (429 seen after $($codes.IndexOf('429') + 1) requests)"

Write-Host 'ALL ADMIN TESTS PASSED'

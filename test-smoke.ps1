$ErrorActionPreference = 'Stop'
$base = 'http://127.0.0.1:8787'
$root = $PSScriptRoot
$config = Join-Path $root 'wrangler.test.toml'
$tmp = Join-Path $root '.tmp'
# Must match UPLOAD_KEY in wrangler.test.toml; POST /api/share/init requires it as a header.
$uploadKey = 'test-upload-key'
New-Item -ItemType Directory -Force -Path $tmp | Out-Null

# wrangler needs a writable temp dir on this machine: point it at the project-local .tmp
$env:TEMP = $tmp
$env:TMP = $tmp
$env:TMPDIR = $tmp

# curl helpers. --noproxy '*' keeps every request on 127.0.0.1 even when proxy env vars are set.
function Get-CurlArgs($path, $method, $headers, $file, $out) {
  $curlArgs = @('-s', '--noproxy', '*', '--max-time', '60', '-X', $method, "$base$path")
  foreach ($k in $headers.Keys) { $curlArgs += @('-H', "$k`: $($headers[$k])") }
  if ($file) { $curlArgs += @('--data-binary', "@$file") }
  if ($out) { $curlArgs += @('-o', $out) }
  return $curlArgs
}

function Curl($path, $method = 'GET', $headers = @{}, $file = $null) {
  $curlArgs = Get-CurlArgs $path $method $headers $file $null
  return (curl.exe @curlArgs | Out-String)
}

function Curl-Code($path, $method = 'GET', $headers = @{}, $file = $null, $out = 'NUL') {
  $curlArgs = Get-CurlArgs $path $method $headers $file $out
  $curlArgs += @('-w', '%{http_code}')
  return ((curl.exe @curlArgs) | Out-String).Trim()
}

# Local D1 queries share the same database as the dev server started with wrangler.test.toml.
function Invoke-D1($sql) {
  $raw = (npx --no-install wrangler d1 execute DB --local -c $config --command $sql --json | Out-String)
  $start = $raw.IndexOf('[')
  if ($start -lt 0) { throw "d1 query returned no JSON: $raw" }
  $parsed = $raw.Substring($start) | ConvertFrom-Json
  return $parsed[0].results
}

function Get-ShareCount {
  return [int](Invoke-D1 'SELECT COUNT(*) AS n FROM shares')[0].n
}

# Today's (UTC day) reserved KV read/write ops. Returns $null when the row does not exist yet.
function Get-KvReserved {
  $day = (Get-Date).ToUniversalTime().ToString('yyyy-MM-dd')
  $rows = Invoke-D1 "SELECT total FROM usage WHERE day = '$day' AND kind = 'kv'"
  if (-not $rows -or @($rows).Count -eq 0) { return $null }
  return [int]@($rows)[0].total
}

function Show-Kv($value) {
  if ($null -eq $value) { return 'no row' }
  return "$value"
}

function Post-Json($path, $obj) {
  $payload = $obj | ConvertTo-Json -Compress
  $file = Join-Path $tmp 'payload.json'
  [IO.File]::WriteAllText($file, $payload, [Text.Encoding]::UTF8)
  return (Curl $path 'POST' @{ 'content-type' = 'application/json'; 'x-upload-key' = $uploadKey } $file | ConvertFrom-Json)
}

function Upload-Share($name, $mime, $bytes, $expires, $views, $password) {
  $parts = [Math]::Max(1, [Math]::Ceiling($bytes.Length / (4 * 1024 * 1024)))
  $init = Post-Json '/api/share/init' @{
    name = $name; mime = $mime; size = $bytes.Length; parts = $parts
    expiresIn = $expires; maxViews = $views; password = $password
  }
  if (-not $init.id) { throw "init failed: $($init | ConvertTo-Json)" }
  for ($i = 0; $i -lt $parts; $i++) {
    $from = $i * 4 * 1024 * 1024
    $len = [Math]::Min(4 * 1024 * 1024, $bytes.Length - $from)
    $slice = New-Object byte[] $len
    [Array]::Copy($bytes, $from, $slice, 0, $len)
    $file = Join-Path $tmp "part-$($init.id)-$i.bin"
    [IO.File]::WriteAllBytes($file, $slice)
    $code = Curl-Code "/api/share/$($init.id)/part/$i" 'PUT' @{ 'x-upload-token' = $init.token } $file
    if ($code -ne '200') { throw "part $i upload failed: HTTP $code" }
  }
  $fin = Curl "/api/share/$($init.id)/finish" 'POST' @{ 'x-upload-token' = $init.token } | ConvertFrom-Json
  if (-not $fin.ok) { throw "finish failed: $($fin | ConvertTo-Json)" }
  return $init
}

# 0) wait for the dev server, then check the static pages
$ready = $false
for ($i = 0; $i -lt 80; $i++) {
  try {
    $code = Curl-Code '/'
    if ($code -eq '200') { $ready = $true; break }
  } catch { }
  Start-Sleep -Milliseconds 400
}
if (-not $ready) { throw 'dev server not ready' }
Write-Host 'PASS  static index serves 200'

$index = Curl '/'
if ($index -notmatch 'id="uploadKey"') { throw 'index page is missing the upload key input (id="uploadKey")' }
if ($index -match 'id="views') { throw 'index page still contains the removed view-count select (id="views")' }
Write-Host 'PASS  index page: has upload key input, no view-count select'

$appJs = Curl '/app.js'
if ($appJs.Contains('$(''views'')')) { throw 'app.js still reads the removed #views select' }
if (-not $appJs.Contains("'x-upload-key'")) { throw 'app.js does not send the x-upload-key header' }
Write-Host 'PASS  app.js: no #views access, sends x-upload-key header'

# 1) upload key guard: missing / wrong key must be rejected and must leave no trace
$rejectBody = @{ name = 'rejected.bin'; mime = 'application/octet-stream'; size = 3; parts = 1; expiresIn = 3600; maxViews = 0; password = '' }
$rejectFile = Join-Path $tmp 'payload-reject.json'
[IO.File]::WriteAllText($rejectFile, ($rejectBody | ConvertTo-Json -Compress), [Text.Encoding]::UTF8)

$sharesBefore = Get-ShareCount
$kvBefore = Get-KvReserved
$noKey = Curl-Code '/api/share/init' 'POST' @{ 'content-type' = 'application/json' } $rejectFile
if ($noKey -ne '403') { throw "init without x-upload-key expected 403, got $noKey" }
$wrongKey = Curl-Code '/api/share/init' 'POST' @{ 'content-type' = 'application/json'; 'x-upload-key' = 'wrong-upload-key' } $rejectFile
if ($wrongKey -ne '403') { throw "init with wrong x-upload-key expected 403, got $wrongKey" }
$sharesAfter = Get-ShareCount
$kvAfter = Get-KvReserved
if ($sharesAfter -ne $sharesBefore) { throw "rejected init changed share count: $sharesBefore -> $sharesAfter" }
if ($kvAfter -ne $kvBefore) { throw "rejected init changed kv reservation: $(Show-Kv $kvBefore) -> $(Show-Kv $kvAfter)" }
Write-Host "PASS  upload key guard: no key=$noKey, wrong key=$wrongKey; shares $sharesBefore -> $sharesAfter, kv reserved $(Show-Kv $kvBefore) -> $(Show-Kv $kvAfter)"

# 2) multipart upload + KV accounting + byte-exact download
$p0 = New-Object byte[] (4 * 1024 * 1024); $p0[0] = [byte]0xAA
$p1 = New-Object byte[] 100; $p1[$p1.Length - 1] = [byte]0xBB
$big = New-Object byte[] ($p0.Length + $p1.Length)
[Array]::Copy($p0, 0, $big, 0, $p0.Length)
[Array]::Copy($p1, 0, $big, $p0.Length, $p1.Length)

$kvBefore = Get-KvReserved
$init1 = Upload-Share 'smoke.bin' 'application/octet-stream' $big 3600 0 ''
$id1 = $init1.id
Write-Host "PASS  multipart upload id=$id1 parts=$($init1.parts)"

# each part reserves 2 KV ops (one write + one delete): 2 parts -> +4
$expectedDelta = [int]$init1.parts * 2
$kvAfter = Get-KvReserved
$kvDelta = [int]$kvAfter - [int]$kvBefore
if ($kvDelta -ne $expectedDelta) { throw "kv reservation expected +$expectedDelta, got +$kvDelta ($(Show-Kv $kvBefore) -> $(Show-Kv $kvAfter))" }
Write-Host "PASS  kv accounting: reserved $(Show-Kv $kvBefore) -> $(Show-Kv $kvAfter) (+$kvDelta = $($init1.parts) parts x 2)"

$meta = Curl "/api/meta/$id1" | ConvertFrom-Json
if ($meta.size -ne $big.Length -or $meta.name -ne 'smoke.bin') { throw 'meta mismatch' }
Write-Host 'PASS  meta query'

$out = Join-Path $tmp 'out.bin'
$code = Curl-Code "/api/download/$id1" 'GET' @{} $null $out
$got = [IO.File]::ReadAllBytes($out)
if ($code -ne '200' -or $got.Length -ne $big.Length) { throw "download failed: HTTP $code, $($got.Length) bytes" }
if ($got[0] -ne 0xAA -or $got[$got.Length - 1] -ne 0xBB) { throw 'downloaded bytes mismatch' }
Write-Host 'PASS  byte-exact download'

# /s/<code> is server-rendered: 200 with the file info on the page (no redirect any more)
$pageFile = Join-Path $tmp 'share-page.html'
$loc = Curl-Code "/s/$id1" 'GET' @{} $null $pageFile
$page = [IO.File]::ReadAllText($pageFile)
if ($loc -ne '200') { throw "short link expected 200, got HTTP $loc" }
if (-not $page.Contains('smoke.bin')) { throw 'short link page does not show the file name smoke.bin' }
Write-Host 'PASS  short link page renders file info'
$direct = Curl-Code "/d/$id1"
if ($direct -ne '302') { throw "direct link expected 302, got HTTP $direct" }
Write-Host 'PASS  direct link redirect'

# 3) password protection
$secret = [Text.Encoding]::UTF8.GetBytes('hello1234')
$id2 = (Upload-Share 'secret.txt' 'text/plain' $secret 3600 0 'hunter2').id
$wrong = Curl-Code "/api/download/$id2" 'GET' @{ 'x-password' = 'nope' }
if ($wrong -ne '403') { throw "wrong password returned $wrong" }
$rightFile = Join-Path $tmp 'secret.txt'
$right = Curl-Code "/api/download/$id2" 'GET' @{ 'x-password' = 'hunter2' } $null $rightFile
if ($right -ne '200' -or [IO.File]::ReadAllText($rightFile) -ne 'hello1234') { throw 'correct password failed' }
Write-Host 'PASS  password guard'

# 4) burn-after-read: the view limit is set through the API, the server-side support must stay
$id3 = (Upload-Share 'burn.txt' 'text/plain' ([Text.Encoding]::UTF8.GetBytes('abc')) 3600 1 '').id
$first = Curl-Code "/api/download/$id3"
$second = Curl-Code "/api/download/$id3"
if ($first -ne '200' -or ($second -ne '404' -and $second -ne '410')) { throw "burn-after-read failed: $first / $second" }
Write-Host 'PASS  burn-after-read'

Write-Host 'ALL SMOKE TESTS PASSED'

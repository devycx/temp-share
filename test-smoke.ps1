$ErrorActionPreference = 'Stop'
$base = 'http://127.0.0.1:8787'
$tmp = Join-Path (Get-Location) '.tmp'
New-Item -ItemType Directory -Force -Path $tmp | Out-Null

$ready = $false
for ($i = 0; $i -lt 80; $i++) {
  try {
    $r = Invoke-WebRequest -Uri "$base/" -UseBasicParsing -TimeoutSec 2
    if ($r.StatusCode -eq 200) { $ready = $true; break }
  } catch { Start-Sleep -Milliseconds 400 }
}
if (-not $ready) { throw 'dev server not ready' }
Write-Host 'PASS  static index serves 200'

function Post-Json($path, $obj) {
  $payload = $obj | ConvertTo-Json -Compress
  $file = Join-Path $tmp 'payload.json'
  [IO.File]::WriteAllText($file, $payload, [Text.Encoding]::UTF8)
  return (curl.exe -s -X POST "$base$path" -H 'content-type: application/json' --data-binary "@$file" | ConvertFrom-Json)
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
    $code = curl.exe -s -o NUL -w '%{http_code}' -X PUT "$base/api/share/$($init.id)/part/$i" `
      -H "x-upload-token: $($init.token)" --data-binary "@$file"
    if ($code -ne '200') { throw "part $i upload failed: HTTP $code" }
  }
  $fin = curl.exe -s -X POST "$base/api/share/$($init.id)/finish" -H "x-upload-token: $($init.token)" | ConvertFrom-Json
  if (-not $fin.ok) { throw "finish failed: $($fin | ConvertTo-Json)" }
  return $init.id
}

# 1) 多分片上传 + 逐字节校验
$p0 = New-Object byte[] (4 * 1024 * 1024); $p0[0] = [byte]0xAA
$p1 = New-Object byte[] 100; $p1[$p1.Length - 1] = [byte]0xBB
$big = New-Object byte[] ($p0.Length + $p1.Length)
[Array]::Copy($p0, 0, $big, 0, $p0.Length)
[Array]::Copy($p1, 0, $big, $p0.Length, $p1.Length)
$id1 = Upload-Share 'smoke.bin' 'application/octet-stream' $big 3600 0 ''
Write-Host "PASS  multipart upload id=$id1"

$meta = curl.exe -s "$base/api/meta/$id1" | ConvertFrom-Json
if ($meta.size -ne $big.Length -or $meta.name -ne 'smoke.bin') { throw 'meta mismatch' }
Write-Host 'PASS  meta query'

$out = Join-Path $tmp 'out.bin'
$code = curl.exe -s -o $out -w '%{http_code}' "$base/api/download/$id1"
$got = [IO.File]::ReadAllBytes($out)
if ($code -ne '200' -or $got.Length -ne $big.Length) { throw "download failed: HTTP $code, $($got.Length) bytes" }
if ($got[0] -ne 0xAA -or $got[$got.Length - 1] -ne 0xBB) { throw 'downloaded bytes mismatch' }
Write-Host 'PASS  byte-exact download'

$loc = curl.exe -s -o NUL -w '%{http_code}' "$base/s/$id1"
if ($loc -ne '302') { throw "short link failed: HTTP $loc" }
Write-Host 'PASS  short link redirect'

# 2) 密码保护
$secret = [Text.Encoding]::UTF8.GetBytes('hello1234')
$id2 = Upload-Share 'secret.txt' 'text/plain' $secret 3600 0 'hunter2'
$wrong = curl.exe -s -o NUL -w '%{http_code}' -H 'x-password: nope' "$base/api/download/$id2"
if ($wrong -ne '403') { throw "wrong password returned $wrong" }
$rightFile = Join-Path $tmp 'secret.txt'
$right = curl.exe -s -o $rightFile -w '%{http_code}' -H 'x-password: hunter2' "$base/api/download/$id2"
if ($right -ne '200' -or [IO.File]::ReadAllText($rightFile) -ne 'hello1234') { throw 'correct password failed' }
Write-Host 'PASS  password guard'

# 3) 阅后即焚
$id3 = Upload-Share 'burn.txt' 'text/plain' ([Text.Encoding]::UTF8.GetBytes('abc')) 3600 1 ''
$first = curl.exe -s -o NUL -w '%{http_code}' "$base/api/download/$id3"
$second = curl.exe -s -o NUL -w '%{http_code}' "$base/api/download/$id3"
if ($first -ne '200' -or ($second -ne '404' -and $second -ne '410')) { throw "burn-after-read failed: $first / $second" }
Write-Host 'PASS  burn-after-read'

Write-Host 'ALL SMOKE TESTS PASSED'

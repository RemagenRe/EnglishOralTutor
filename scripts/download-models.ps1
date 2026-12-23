<#
.SYNOPSIS
  从 GitHub Release 下载 English Oral Tutor 的模型 zip，校验 SHA256 并解压到
  %APPDATA%\english-oral-tutor\models。

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File scripts\download-models.ps1 -Repo RemagenRe/EnglishOralTutor -Tag v1.0.0 -Set core

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File scripts\download-models.ps1 -Repo RemagenRe/EnglishOralTutor -Tag v1.0.0 -Set all

.NOTES
  core     = qwen3 识别 + kokoro 英文 + theresa 中文 + whisper 语种纠正（必需）
  optional = 跟读音素 / matcha 统一音色 / aishell3 / chaowen / piper
  all      = core + optional
#>
param(
  [Parameter(Mandatory = $true)][string]$Repo,
  [string]$Tag = 'v1.0.0',
  [ValidateSet('core', 'optional', 'all')][string]$Set = 'core',
  [string]$Dest = '',
  [switch]$KeepZip
)

$ErrorActionPreference = 'Stop'
if (-not $Dest) { $Dest = Join-Path $env:APPDATA 'english-oral-tutor\models' }
New-Item -ItemType Directory -Force -Path $Dest | Out-Null

$assets = @{
  core     = @('models-qwen3-asr-0.6b-int8.zip', 'models-kokoro-multi-lang-v1_0.zip', 'models-vits-zh-hf-theresa.zip', 'models-whisper-tiny-lid.zip')
  optional = @('models-phoneme-w2v2-espeak.zip', 'models-matcha-icefall-zh-en.zip', 'models-vits-zh-aishell3.zip', 'models-vits-zh-chaowen.zip', 'models-vits-piper-en_US-lessac-medium.zip')
}
$required = @('qwen3-asr-0.6b-int8', 'kokoro-multi-lang-v1_0', 'vits-zh-hf-theresa', 'whisper-tiny-lid')
$list = if ($Set -eq 'all') { $assets.core + $assets.optional } else { $assets[$Set] }
$base = "https://github.com/$Repo/releases/download/$Tag"
$tmp = Join-Path $env:TEMP ("eot-models-" + [guid]::NewGuid().ToString('N').Substring(0, 8))
New-Item -ItemType Directory -Force -Path $tmp | Out-Null
$tar = Join-Path $env:SystemRoot 'System32\tar.exe'

# 先取 SHA256SUMS.txt（拿不到就只警告，不阻塞下载）
$sums = @{}
try {
  $sumsFile = Join-Path $tmp 'SHA256SUMS.txt'
  Invoke-WebRequest -Uri "$base/SHA256SUMS.txt" -OutFile $sumsFile -UseBasicParsing
  foreach ($line in (Get-Content $sumsFile -Encoding UTF8)) {
    if ($line -match '^\s*([0-9a-fA-F]{64})\s+\*?(.+?)\s*$') { $sums[$Matches[2].Trim()] = $Matches[1].ToLower() }
  }
  Write-Host "已取到 SHA256SUMS.txt（$($sums.Count) 条）"
}
catch {
  Write-Warning "取不到 SHA256SUMS.txt，本次不做哈希校验：$($_.Exception.Message)"
}

foreach ($name in $list) {
  $zip = Join-Path $tmp $name
  Write-Host "下载 $name ..."
  Invoke-WebRequest -Uri "$base/$name" -OutFile $zip -UseBasicParsing
  if ($sums.ContainsKey($name)) {
    $h = (Get-FileHash -LiteralPath $zip -Algorithm SHA256).Hash.ToLower()
    if ($h -ne $sums[$name]) { throw "SHA256 不匹配：$name（期望 $($sums[$name])，实际 $h）" }
    Write-Host '  校验通过'
  }
  if (Test-Path $tar) {
    & $tar '-xf' $zip '-C' $Dest
    if ($LASTEXITCODE -ne 0) { throw "解压失败：$name" }
  }
  else {
    Expand-Archive -LiteralPath $zip -DestinationPath $Dest -Force
  }
}

if (-not $KeepZip) { Remove-Item $tmp -Recurse -Force -ErrorAction SilentlyContinue }

Write-Host ''
Write-Host "模型目录: $Dest"
$missing = $required | Where-Object { -not (Test-Path (Join-Path $Dest $_)) }
if ($missing) {
  Write-Host ''
  Write-Host ("还缺必需模型: " + ($missing -join ', ') + '（用 -Set core 或 -Set all 再跑一次）')
  exit 1
}
Write-Host '必需模型已齐全，可以启动 EnglishOralTutor。'
exit 0

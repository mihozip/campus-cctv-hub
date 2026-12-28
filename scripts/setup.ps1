<#
.SYNOPSIS
  Campus CCTV Hub Windows 一鍵安裝腳本 (Node 相依 + go2rtc + 本機免費 AI 模型)
.EXAMPLE
  powershell -ExecutionPolicy Bypass -File scripts\setup.ps1
#>

$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent $PSScriptRoot
Set-Location $Root

Write-Host "====================================================" -ForegroundColor Cyan
Write-Host "  Campus CCTV Hub 一鍵環境部署 (Windows)" -ForegroundColor Cyan
Write-Host "====================================================" -ForegroundColor Cyan

# 1. 檢查 Node.js
if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
  Write-Error "找不到 Node.js！請先安裝 Node.js 18 以上版本 (https://nodejs.org/)"
  exit 1
}
Write-Host "[1/3] Node.js 版本：$(node -v)" -ForegroundColor Green
npm install

# 2. 下載官方 go2rtc.exe (MIT 授權)
$go2rtcExe = Join-Path $Root "go2rtc.exe"
if (-not (Test-Path $go2rtcExe)) {
  Write-Host "[2/3] 正在下載最新官方 go2rtc (Windows 64-bit)..." -ForegroundColor Yellow
  $zipPath = Join-Path $Root "go2rtc_win64.zip"
  $releaseUrl = "https://github.com/AlexxIT/go2rtc/releases/latest/download/go2rtc_win64.zip"
  Invoke-WebRequest -Uri $releaseUrl -OutFile $zipPath -UseBasicParsing -TimeoutSec 120
  Expand-Archive -Path $zipPath -DestinationPath $Root -Force
  Remove-Item $zipPath -Force -ErrorAction SilentlyContinue
  Write-Host "      go2rtc.exe 下載完成！" -ForegroundColor Green
} else {
  Write-Host "[2/3] 已存在 go2rtc.exe，略過下載。" -ForegroundColor Green
}

# 3. 下載 MediaPipe 本機離線 AI 模型 (Apache 2.0，約 23MB，0 元免雲端)
$mpDir = Join-Path $Root "public\vendor\mediapipe"
$wasmDir = Join-Path $mpDir "wasm"
New-Item -ItemType Directory -Force -Path $wasmDir | Out-Null

$ver = "0.10.18"
$assets = @(
  @{ url = "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@$ver/vision_bundle.mjs"; out = "$mpDir\vision_bundle.mjs" },
  @{ url = "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@$ver/wasm/vision_wasm_internal.js"; out = "$wasmDir\vision_wasm_internal.js" },
  @{ url = "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@$ver/wasm/vision_wasm_internal.wasm"; out = "$wasmDir\vision_wasm_internal.wasm" },
  @{ url = "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@$ver/wasm/vision_wasm_nosimd_internal.js"; out = "$wasmDir\vision_wasm_nosimd_internal.js" },
  @{ url = "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@$ver/wasm/vision_wasm_nosimd_internal.wasm"; out = "$wasmDir\vision_wasm_nosimd_internal.wasm" },
  @{ url = "https://storage.googleapis.com/mediapipe-models/object_detector/efficientdet_lite0/int8/1/efficientdet_lite0.tflite"; out = "$mpDir\efficientdet_lite0.tflite" }
)

Write-Host "[3/3] 檢查與下載本機 AI 人車辨識模型 (MediaPipe EfficientDet-Lite0)..." -ForegroundColor Yellow
foreach ($a in $assets) {
  if (-not (Test-Path $a.out)) {
    Write-Host "      下載 $(Split-Path -Leaf $a.out)..."
    Invoke-WebRequest -Uri $a.url -OutFile $a.out -UseBasicParsing -TimeoutSec 120
  }
}

Write-Host ""
Write-Host "🎉 安裝完成！執行以下指令啟動服務：" -ForegroundColor Green
Write-Host "   npm start" -ForegroundColor White
Write-Host "   開啟瀏覽器設定校內 NVR 主機：http://localhost:3000/setup.html" -ForegroundColor Cyan

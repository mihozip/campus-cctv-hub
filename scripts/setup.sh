#!/usr/bin/env bash
# Campus CCTV Hub Linux / macOS 一鍵安裝腳本 (Node 相依 + go2rtc + 本機免費 AI 模型)
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT_DIR"

echo "===================================================="
echo "  Campus CCTV Hub 一鍵環境部署 (Linux / macOS)"
echo "===================================================="

command -v node >/dev/null 2>&1 || { echo "❌ 找不到 Node.js，請先安裝 Node.js 18+"; exit 1; }
echo "[1/3] Node.js 版本：$(node -v)"
npm install

# 2. 下載對應架構的官方 go2rtc
if [ ! -f "$ROOT_DIR/go2rtc" ]; then
  OS="$(uname -s | tr '[:upper:]' '[:lower:]')"
  ARCH="$(uname -m)"
  case "$ARCH" in
    x86_64|amd64) ARCH_TAG="amd64" ;;
    aarch64|arm64) ARCH_TAG="arm64" ;;
    *) echo "⚠️ 未支援的架構 $ARCH，請手動從 https://github.com/AlexxIT/go2rtc/releases 下載 go2rtc"; exit 1 ;;
  esac
  if [ "$OS" = "darwin" ]; then
    DL_URL="https://github.com/AlexxIT/go2rtc/releases/latest/download/go2rtc_mac_${ARCH_TAG}.zip"
    echo "[2/3] 下載 go2rtc (macOS ${ARCH_TAG})..."
    curl -fL "$DL_URL" -o go2rtc.zip
    unzip -o go2rtc.zip -d "$ROOT_DIR"
    rm -f go2rtc.zip
  else
    DL_URL="https://github.com/AlexxIT/go2rtc/releases/latest/download/go2rtc_linux_${ARCH_TAG}"
    echo "[2/3] 下載 go2rtc (Linux ${ARCH_TAG})..."
    curl -fL "$DL_URL" -o "$ROOT_DIR/go2rtc"
  fi
  chmod +x "$ROOT_DIR/go2rtc"
else
  echo "[2/3] 已存在 go2rtc，略過下載。"
fi

# 3. 下載 MediaPipe 本機 AI 模型 (Apache 2.0)
MP_DIR="$ROOT_DIR/public/vendor/mediapipe"
mkdir -p "$MP_DIR/wasm"
VER="0.10.18"
echo "[3/3] 下載本機 AI 人車辨識模型 (MediaPipe EfficientDet-Lite0)..."

fetch_if_missing() {
  local url="$1"
  local dest="$2"
  if [ ! -f "$dest" ]; then
    echo "      下載 $(basename "$dest")..."
    curl -fL "$url" -o "$dest"
  fi
}

fetch_if_missing "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@${VER}/vision_bundle.mjs" "$MP_DIR/vision_bundle.mjs"
fetch_if_missing "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@${VER}/wasm/vision_wasm_internal.js" "$MP_DIR/wasm/vision_wasm_internal.js"
fetch_if_missing "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@${VER}/wasm/vision_wasm_internal.wasm" "$MP_DIR/wasm/vision_wasm_internal.wasm"
fetch_if_missing "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@${VER}/wasm/vision_wasm_nosimd_internal.js" "$MP_DIR/wasm/vision_wasm_nosimd_internal.js"
fetch_if_missing "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@${VER}/wasm/vision_wasm_nosimd_internal.wasm" "$MP_DIR/wasm/vision_wasm_nosimd_internal.wasm"
fetch_if_missing "https://storage.googleapis.com/mediapipe-models/object_detector/efficientdet_lite0/int8/1/efficientdet_lite0.tflite" "$MP_DIR/efficientdet_lite0.tflite"

echo ""
echo "🎉 安裝完成！執行以下指令啟動服務："
echo "   npm start"
echo "   開啟瀏覽器設定校內 NVR 主機：http://localhost:3000/setup.html"

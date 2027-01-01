# 📹 Campus CCTV Hub — 開源校園多主機監視器整合大屏

一套專為學校、機關與社區設計的 **免 IE 模式、多主機標準 RTSP 整合即時監控大屏**。只要填寫校內錄影主機（NVR / IP Camera）的 IP 與帳號密碼，即可透過標準 RTSP 協定將不同系統的畫面整合到同一個現代化瀏覽器大屏。

> 🤖 **想直接交給 AI Agent（Antigravity / Claude Code / Codex / Cursor / Gemini CLI）幫你自動部署？**
> 請直接參閱 **[AI_AGENT_DEPLOY.md](./AI_AGENT_DEPLOY.md)**（內含一鍵貼上的提示詞範本與自動化檢核步驟）。

---

## ✨ 核心特色

- **🛠️ 網頁設定精靈（免寫程式）**：開啟 `/setup.html` 填入主機 IP、帳密、路數，支援 **一鍵自動偵測 RTSP 路徑格式** 與 **RTSP 連線測試**，儲存後自動產生 `go2rtc.yaml` 並熱重載。
- **⚡ WebRTC 優先 + MSE fMP4 自動降級**：透過單一 Port `3000` 安全反向代理本機 `go2rtc`，相容 H.264 / H.265，免開瀏覽器 IE 模式或外掛。
- **📺 8 畫面智慧分頁與多版面**：
  - 首頁四分割精選（支援 **1大3小焦點模式**、**滑鼠拖曳換位**）。
  - 切換單一主機時，每頁最多顯示 **8 畫面（4×2）**，超過自動以分頁切換（支援鍵盤 `←`/`→`），避免低階大屏電腦爆記憶體。
  - 右側內建 **4 格隨機自動巡檢欄**（可篩選主機、調整秒數、隨時收合）。
- **🤖 0 元本機 AI 人車異動偵測 ＋ 互動式 16×9 警戒區（ROI）**：
  - **Stage A**：2 Hz 動態背景模型 + 中位數光照補償 + 色度抗陰影 + 連通區塊追蹤。
  - **Stage B**：整合 Google MediaPipe `EfficientDet-Lite0`（Apache 2.0，完全本機離線、免雲端費、免 GPU），並具備 **Motion-Object Fusion** 排除靜止停放車輛，自動繪製人車外框與近 50 筆縮圖時間軸。
  - 互動式 16×9 網格塗抹排除校外馬路、樹影與 OSD 時間戳，跨裝置即時同步。
- **🛡️ 24/7 穩定度守護**：內建真實串流流量監控（杜絕假綠燈）、主子碼流自動容錯降切、自動巡檢隱藏無訊號空頻道、支援 PM2 常駐。

---

## 🚀 快速開始（3 步驟）

### 1. 一鍵安裝相依套件、`go2rtc` 與本機 AI 模型

**Windows（PowerShell）：**
```powershell
powershell -ExecutionPolicy Bypass -File scripts\setup.ps1
```

**Linux / macOS：**
```bash
bash scripts/setup.sh
```

### 2. 啟動服務
```bash
npm start
```

### 3. 開啟網頁設定精靈填入校內主機 IP
在瀏覽器開啟：
- **主機設定精靈**：`http://localhost:3000/setup.html`
- **監視器大屏首頁**：`http://localhost:3000/`
- **健康診斷 API**：`http://localhost:3000/health`

在設定精靈中點擊 **「➕ 新增錄影主機」** → 填入校內 IP 與帳密 → 點 **「✨ 自動偵測路徑」** → 按 **「💾 儲存設定並立即套用」** 即完成！

---

## 🔌 支援之標準 RTSP URI 技術規格

系統透過標準 **RTSP (RFC 2326) + RTP/TCP** 連線各類 NVR 與 IP Camera，內建以下 5 組常見 URI 路徑範本及完全自訂格式（均支援主碼流與備援子碼流自動容錯切換）：

| 範本代碼 (`vendorKey`) | 協定路徑格式說明 | 主碼流路徑範本 | 備援子碼流路徑範本 |
| :--- | :--- | :--- | :--- |
| `profile_chid` | Query `chID` + `streamType` 格式 | `/chID={ch}&streamType=main` | `/chID={ch}&streamType=sub` |
| `profile_deviceid` | `/Streaming` 裝置與碼流編號格式 | `/Streaming?deviceid={ch}&streamid=1` | `/Streaming?deviceid={ch}&streamid=2` |
| `profile_channels` | ISAPI 頻道編號格式（`{ch}01` / `{ch}02`） | `/Streaming/Channels/{ch}01` | `/Streaming/Channels/{ch}02` |
| `profile_realmonitor` | `realmonitor` 頻道與子碼流參數格式 | `/cam/realmonitor?channel={ch}&subtype=0` | `/cam/realmonitor?channel={ch}&subtype=1` |
| `profile_sdp_query` | URL 查詢憑證 `.sdp` 格式 | `/user={account}&password={rtspPass}&channel={ch}&stream=0.sdp` | `...&stream=1.sdp` |
| `custom` | 自訂任意 RTSP URI 範本 | 支援 `{account}` `{rtspPass}` `{ip}` `{rtspPort}` `{ch}` | 選填 |

> **技術補充**：部分 NVR 韌體若使用 `/channel={ch}&stream=1` 會輸出低解析度子碼流（如 `704×480`），改用 `profile_chid`（`/chID={ch}&streamType=main`）可正確鎖定高清主碼流（`1920×1080` / `2560×1440`）。

也可使用內建 CLI 工具探測單台主機支援的 RTSP 路徑與影像編碼（H.264 / H.265）：
```bash
node scripts/probe-nvr.js --ip 192.168.1.100 --user admin --pass YOUR_PASSWORD
```

---

## 🔒 資安與隱私設計

- `go2rtc` 的 API 與 RTSP 僅綁定本機 `127.0.0.1`，對外統一由 Express Port `3000` 白名單代理，且預設關閉跨站 CORS。
- **設定精靈保護**：未設定管理密碼時，`/setup.html` 與 `/api/setup/*`（含設定讀取、儲存與連線測試）僅允許主機本機（`127.0.0.1` / `::1`）存取；若需從區網其他電腦遠端設定，請先建立 `data/admin_config.json`：`{"token": "您的管理密碼"}`（或設定環境變數 `CCTV_ADMIN_TOKEN`），並在設定精靈輸入密碼後點擊「驗證並載入」。
- **連線測試憑證保護**：`POST /api/setup/test-rtsp` 受管理密碼／本機存取限制；若未重新輸入密碼而沿用既有主機密碼，僅在 `ip` 與 `rtspPort` 皆與原設定相同時才會使用。
- **串流範本與 YAML 注入防護**：主碼流與備援碼流範本僅接受 `rtsp://` 或 `rtsps://` 開頭且不含控制字元，`ip` 僅允許合法 IPv4 或主機名稱字元（阻擋 `exec:` 等危險來源）；寫入 `go2rtc.yaml` 時一律以 `JSON.stringify()` 跳脫字串並清除註解換行。
- **機敏檔案排除**：所有校內機敏設定（`data/cameras_master.json`、`go2rtc.yaml`、`data/motion_events/`、`data/admin_config.json`）均已列入 `.gitignore`，避免誤推上 GitHub。
- **升級提醒**：若曾於公開或多人區網環境部署舊版（`27189cc` 以前），建議立即更新至最新版並重新確認 `data/cameras_master.json`、`go2rtc.yaml` 與錄影主機密碼安全。

---

## 🕒 24/7 常駐部署（PM2）

```bash
npm install -g pm2
pm2 start ecosystem.config.js
pm2 save
```

---

## 📄 授權條款

本專案採用 [MIT License](./LICENSE) 開源。第三方元件授權：
- `go2rtc`：MIT License
- `@mediapipe/tasks-vision` & `EfficientDet-Lite0`：Apache 2.0 License

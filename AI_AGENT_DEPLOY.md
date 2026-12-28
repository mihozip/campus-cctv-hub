# 🤖 使用 AI Agent 自動部署指南（AI Agent Deployment Guide）

本指南讓學校資訊組、總務處或任何使用者，直接透過 **AI Coding Agent**（如 **Antigravity、Claude Code、OpenAI Codex、Cursor、Gemini CLI**）在 5 分鐘內完成整套校內監視器整合與部署。

---

## 一、給使用者：直接複製貼給 AI Agent 的提示詞範本

只要把這個專案資料夾用 AI Agent 開啟，把下面方框內的資訊換成你們學校的主機 IP 後貼給 AI Agent 即可：

```text
請閱讀本專案的 AGENTS.md 與 AI_AGENT_DEPLOY.md，幫我完成 Campus CCTV Hub 的本機安裝、自動探測與部署：

1. 單位名稱：〇〇國小 總務處監視器大屏
2. 我們的校內錄影主機清單：
   - 主機 A（校門口）：IP 192.168.1.101，帳號 admin，密碼 xxxx，4 路（請自動探測 RTSP 路徑格式）
   - 主機 B（教學大樓）：IP 192.168.1.102，帳號 admin，密碼 xxxx，16 路
3. 請幫我：
   - 安裝 Node 相依、下載 go2rtc 與本機 AI 模型
   - 用 scripts/probe-nvr.js 實測每台主機的 RTSP 路徑與編碼連通性
   - 產生 data/cameras_master.json 並啟動服務驗證 /health
   - 設定開機自動啟動（PM2）與防火牆規則（Port 3000 與 8555）
   - 全程不要將任何真實 IP 或密碼寫入程式碼或提交到 Git
```

---

## 二、給 AI Agent：標準化自動部署 8 步驟

當 AI Agent 收到部署任務時，請嚴格依序執行以下步驟（不要跳過驗證）：

### Step 1：檢查執行環境
- 確認作業系統（Windows / Linux / macOS）與 `node -v`（需 **Node.js >= 18**）。
- 確認與使用者提供的 NVR 主機 IP 位於同一校內網段可互通。

### Step 2：執行一鍵安裝腳本（相依套件 ＋ `go2rtc` ＋ 本機 AI 模型）
- **Windows**：
  ```powershell
  powershell -ExecutionPolicy Bypass -File scripts\setup.ps1
  ```
- **Linux / macOS**：
  ```bash
  bash scripts/setup.sh
  ```
- 確認產物存在：
  - `node_modules/`
  - `go2rtc.exe`（Windows）或 `go2rtc`（Linux/macOS）
  - `public/vendor/mediapipe/vision_bundle.mjs`、`efficientdet_lite0.tflite` 及 `wasm/` 檔案

### Step 3：自動探測每台 NVR 主機的 RTSP 路徑格式與真實串流
對使用者提供的每一台主機執行內建探測工具（加上 `--json` 取得結構化結果）：
```bash
node scripts/probe-nvr.js --ip <HOST_IP> --user <USER> --pass <PASS> --port 554 --ch 1 --json
```
- 若 `matched` 非空，直接採用其回傳的 `vendorKey`、`rtspTemplate`、`fallbackRtspTemplate`。
- **解析度技術注意**：針對支援 `chID` 查詢參數的主機，務必優先採用 `profile_chid`（`/chID={ch}&streamType=main`）以取得高清主碼流，避免使用可能回傳低解析度子碼流（如 `704×480`）的舊式 `/channel={ch}&stream=1`。
- 若 `matched` 為 `null`：
  1. 檢查是否為 401（帳密錯誤）或 Timeout（IP / 防火牆 / Port 非 554）。
  2. 詢問使用者是否有其他 RTSP Port 或設備手冊中的 RTSP URI，再以 `--url "<RTSP_URL>"` 驗證。

### Step 4：寫入本機設定檔（不碰程式碼、不入版控）
方式 A（啟動前直接寫檔）：依照 `data/cameras_master.example.json` 格式產生 `data/cameras_master.json`。
方式 B（若服務已啟動，透過 REST API 熱套用）：
```bash
curl -X PUT http://127.0.0.1:3000/api/setup/config \
  -H "Content-Type: application/json" \
  -d '{
    "site": { "name": "〇〇國小 總務處監視器大屏", "subtitle": "Campus CCTV Hub" },
    "systems": [
      {
        "id": "sys_a",
        "prefix": "a",
        "code": "主機 A",
        "name": "主機 A：校門口",
        "shortName": "校門口",
        "ip": "192.168.1.101",
        "rtspPort": 554,
        "webPort": 80,
        "account": "admin",
        "rtspPass": "YOUR_PASSWORD",
        "vendorKey": "profile_chid",
        "channelsCount": 4
      }
    ]
  }'
```

### Step 5：執行單元測試與啟動服務
```bash
npm test
npm start
```
若需背景常駐（建議正式大屏環境）：
```bash
npm install -g pm2
pm2 start ecosystem.config.js
pm2 save
```

On Windows, `pm2 save` only saves the process list; it does not register a boot trigger. Use the built-in Windows Task Scheduler with an **At log on** trigger to run `pm2 resurrect`, using the absolute paths from `where node` and `where pm2` and the project directory as the working directory. Verify with `pm2 status` and `GET http://127.0.0.1:3000/health`; a bare `npm start`/`node server.js` process that exits also makes `/setup.html` unavailable.

### Step 6：自動化端對端健康驗證
執行以下檢查，確認全數回傳 `200 OK`：
1. `GET http://127.0.0.1:3000/health` → 確認 `streaming.running === true`、`configured === true`。
2. `GET http://127.0.0.1:3000/api/cameras` → 確認系統數與總路數正確。
3. `GET http://127.0.0.1:3000/vendor/mediapipe/efficientdet_lite0.tflite` → 確認本機 AI 模型可正常提供。
4. （選配）拉取任一頻道 `GET http://127.0.0.1:3000/go2rtc/api/stream.mp4?src=cam_a_1` 確認前 4KB 正常輸出影像資料。

### Step 7：網路與防火牆開放（若需區網其他電腦觀看）
- **Windows 防火牆（系統管理員權限）**：
  ```powershell
  netsh advfirewall firewall add rule name="Campus CCTV Hub HTTP" dir=in action=allow protocol=TCP localport=3000
  netsh advfirewall firewall add rule name="Campus CCTV Hub WebRTC TCP" dir=in action=allow protocol=TCP localport=8555
  netsh advfirewall firewall add rule name="Campus CCTV Hub WebRTC UDP" dir=in action=allow protocol=UDP localport=8555
  ```
- 建議將大屏主機設為**區網固定 IP**，避免 DHCP 變更導致其他電腦連不上。

### Step 8：交接與引導使用者完成最後微調
向使用者回報：
1. 大屏首頁網址（`http://<本機IP>:3000/`）與設定精靈網址（`http://<本機IP>:3000/setup.html`）。
2. 引導使用者在首頁點擊 **`🔔 異動` → `🎯 警戒區域設定`**，把各門口鏡頭畫面的校外馬路與時間戳塗成紅色排除區，以達到最高 AI 辨識準確率。
3. 若有未接鏡頭的空頻道，引導點 **`⚙️ 預設管理` → `🩺 立即巡檢全部頻道` → `🧹 自動隱藏無訊號空頻道`**。

---

## 三、AI Agent 安全護欄（務必遵守）

- ❌ **禁止**將任何校內真實 IP、NVR 密碼寫進 `server.js`、`camera_registry.js`、`README.md` 或任何追蹤中的 Git 檔案。
- ❌ **禁止**取消 `.gitignore` 對 `data/cameras_master.json`、`go2rtc.yaml`、`data/motion_events/` 的忽略。
- ✅ 若需在日誌中印出 RTSP URL，務必遮蔽密碼（本專案 `logger.js` 已內建自動遮罩）。
- ✅ 若使用者需要管理權限保護，協助建立 `data/admin_config.json` 並妥善告知密碼。

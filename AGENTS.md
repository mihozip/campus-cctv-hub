# AGENTS.md — Campus CCTV Hub

Machine-readable guide for AI coding & deployment agents (Antigravity, Claude Code, Codex, Cursor, Gemini CLI).

## Project Purpose
Open-source multi-host RTSP CCTV integration dashboard built with Node.js (Express + WebSocket) and `go2rtc`, featuring:
- Web NVR Setup Wizard (`/setup.html` + `/api/setup/*`) supporting standard RTSP URI profiles (`profile_chid`, `profile_deviceid`, `profile_channels`, `profile_realmonitor`, `profile_sdp_query`, and `custom`).
- Max 8 cameras per page pagination (`4×2`) on single-host views to stay within 8GB RAM kiosk budgets.
- Two-stage pure-frontend motion detection (`public/js/motion_detector.js`): Stage A (2Hz EMA background + median illumination + chroma shadow suppression + 16×9 ROI + blob tracking) + Stage B (local offline MediaPipe EfficientDet-Lite0 with Motion-Object Fusion).

## Key Files
- `server.js` — Main HTTP/WS server, go2rtc reverse proxy (`/go2rtc/*`), Setup Wizard APIs, Motion & ROI APIs.
- `camera_registry.js` — Standard RTSP URI profile presets (`VENDOR_PRESETS`), `data/cameras_master.json` loader, `go2rtc.yaml` generator.
- `camera_supervisor.js` — `go2rtc` child-process supervisor, real `bytes_recv` watchdog, primary/fallback failover, background sweep.
- `rtsp_probe.js` & `scripts/probe-nvr.js` — RTSP connectivity & URI profile auto-detection module/CLI.
- `public/setup.html` & `public/js/setup.js` — Web Setup Wizard UI.
- `public/index.html` & `public/js/app.js` — Main CCTV dashboard UI.
- `public/js/go2rtc_player.js` — WebRTC-first + MSE fMP4 fallback player with HD snapshot & stats overlay.
- `public/js/motion_detector.js` — Stage A + Stage B local AI motion detector & 16×9 ROI editor.

## Deployment & Verification Commands
- Install deps + download `go2rtc` + MediaPipe AI assets:
  - Windows: `powershell -ExecutionPolicy Bypass -File scripts\setup.ps1`
  - Linux/macOS: `bash scripts/setup.sh`
- Probe an NVR host (machine-readable JSON):
  - `node scripts/probe-nvr.js --ip <IP> --user <USER> --pass <PASS> --json`
- Run unit tests:
  - `npm test`
- Start server:
  - `npm start` (or `pm2 start ecosystem.config.js`)
- Health verification:
  - `GET http://127.0.0.1:3000/health`

## Strict Security & Privacy Rules
1. NEVER commit `data/cameras_master.json`, `go2rtc.yaml`, `camera_config.json`, `data/admin_config.json`, `data/motion_events/`, or `logs/`.
2. NEVER hardcode LAN IPs or NVR passwords into tracked source files.
3. For `chID`-based RTSP servers, always prefer `profile_chid` (`/chID={ch}&streamType=main` with fallback `/chID={ch}&streamType=sub`), NOT `/channel={ch}&stream=1` (which often serves 704×480 sub-stream).
4. See `AI_AGENT_DEPLOY.md` for the complete 8-step automated deployment workflow.

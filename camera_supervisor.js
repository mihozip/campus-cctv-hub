/**
 * Campus CCTV Hub - 監視器與串流守護核心 (Camera & Stream Supervisor)
 * 職責：
 * 1. 隔離管理 60 路攝影機真實狀態 (online / idle / offline / restarting)
 * 2. 正確解析 go2rtc producers[0].bytes_recv 流量增量，杜絕「假綠燈」誤判
 * 3. 指數退避機制 (Exponential Backoff: 1s, 2s, 5s, 10s, 30s) 與乾淨 DELETE+PUT 單路重置
 * 4. 支援主碼流異常時自動降切備援子碼流 (如主碼流異常自動降切備援子碼流) 與自動回復探測
 * 5. 守護 go2rtc 串流核心子進程 (崩潰自動拉起與 Graceful Shutdown 清理)
 */

const { spawn, execSync } = require('child_process');
const http = require('http');
const path = require('path');
const fs = require('fs');
const Logger = require('./logger');

const BACKOFF_STEPS_MS = [1000, 2000, 5000, 10000, 30000];
const STREAM_INACTIVE_TIMEOUT_MS = 45000; // 45 秒無數據視為串流凍結
const GO2RTC_HEALTH_INTERVAL_MS = 10000;  // 每 10 秒檢查一次 go2rtc API
const WATCHDOG_CHECK_INTERVAL_MS = 15000; // 每 15 秒檢查個別攝影機健康狀態
const STALL_TICKS_BEFORE_TIMEOUT = 3;     // 有觀看但連續 3 次 (~30s) 無新封包即判定卡住
const FAILOVER_FAIL_THRESHOLD = 2;        // 連續逾時 2 次且有 fallbackRtsp 時自動切換備援碼流
const FAILOVER_PROBE_INTERVAL_MS = 10 * 60 * 1000; // 備援中每 10 分鐘低頻探測主碼流是否恢復
const SWEEP_INTERVAL_MS = 30 * 60 * 1000; // 每 30 分鐘低頻巡檢全校 60 路找出空頻道/無訊號
const SWEEP_INITIAL_DELAY_MS = 90 * 1000; // 啟動 90 秒後開始首次溫和巡檢
const SWEEP_STEP_DELAY_MS = 3500;         // 巡檢每次間隔 3.5 秒、併發=1，絕不造成 NVR 負擔
const MIN_VALID_STREAM_BYTES = 1024;      // 有效串流至少需 > 1KB (排除僅 56B SDP 握手但無影像封包)

class CameraSupervisor {
  constructor(options = {}) {
    this.cameras = new Map(); // id -> CameraState
    this.go2rtcProcess = null;
    this.go2rtcRunning = false;
    this.go2rtcPid = null;
    this.go2rtcStartedAt = null;
    this.go2rtcRestartCount = 0;
    this.go2rtcConsecutiveFailures = 0;
    this.isShuttingDown = false;
    this.go2rtcPath = options.go2rtcPath || path.join(__dirname, process.platform === 'win32' ? 'go2rtc.exe' : 'go2rtc');
    this.go2rtcConfig = options.go2rtcConfig || path.join(__dirname, 'go2rtc.yaml');
    this.go2rtcApiPort = options.go2rtcApiPort || 1984;
    this.onAlert = typeof options.onAlert === 'function' ? options.onAlert : null;

    this.healthInterval = null;
    this.watchdogInterval = null;
    this.failoverProbeInterval = null;
    this.sweepInterval = null;
    this.sweepInitialTimer = null;
    this.sweepStepTimer = null;
    this.isSweeping = false;
    this.lastSweepCompletedAt = null;
    this.probeWorkers = new Map(); // cameraId -> ChildProcess
  }

  /**
   * 初始化攝影機註冊表 (傳入 Camera systems 設定)
   */
  registerCameras(systems = []) {
    for (const sys of systems) {
      for (const ch of sys.channels || []) {
        if (!this.cameras.has(ch.id)) {
          this.cameras.set(ch.id, {
            id: ch.id,
            streamName: ch.streamName || `cam_${ch.id}`,
            name: ch.name || `鏡頭 ${ch.chNum}`,
            sysId: sys.id,
            sysName: sys.name,
            rtsp: ch.rtsp || '',
            primaryRtsp: ch.rtsp || '',
            fallbackRtsp: ch.fallbackRtsp || '',
            activeStreamMode: 'primary', // 'primary' | 'fallback'
            failoverSince: null,
            lastFailoverProbeAt: 0,
            status: 'offline', // 'online' | 'idle' | 'offline' | 'restarting'
            lastFrameTime: null,
            lastSuccessfulConnection: null,
            lastCheckTime: null,
            restartCount: 0,
            consecutiveFailures: 0,
            stalledChecks: 0,
            activeConsumers: 0,
            currentBackoffMs: BACKOFF_STEPS_MS[0],
            nextRetryTime: 0,
            bytesReceived: 0,
            lastProducerId: null,
            onlineSince: null,
            uptime: 0,
            ffmpegPid: null,
            // 背景低頻巡檢與 24 小時在線率統計
            probeChecks: 0,
            probeSuccesses: 0,
            consecutiveProbeFailures: 0,
            lastProbeAt: null,
            lastProbeOk: null,
            noSignal: false,
            uptimePercent: null
          });
        }
      }
    }
    Logger.info(`[Supervisor] 已註冊 ${this.cameras.size} 路校園監視器頻道`);
  }

  /**
   * 熱重載攝影機清單 (供網頁設定精靈新增/修改 NVR 主機後立即套用)
   */
  reloadRegistry(systems = []) {
    if (this.sweepStepTimer) {
      clearTimeout(this.sweepStepTimer);
      this.sweepStepTimer = null;
    }
    this.isSweeping = false;
    this.cameras.clear();
    this.registerCameras(systems);
    if (this.go2rtcRunning) {
      this.restartGo2rtc();
    } else if (!this.isShuttingDown) {
      this.startGo2rtc();
    }
  }

  /**
   * 同步 camera_config.json 的自訂名稱至 Supervisor，使日誌與 /health 顯示一致
   */
  syncCustomNames(customNames = {}) {
    if (!customNames || typeof customNames !== 'object') return;
    for (const [id, name] of Object.entries(customNames)) {
      this.updateCameraName(id, name);
    }
  }

  updateCameraName(id, name) {
    const cam = this.cameras.get(id);
    if (cam && typeof name === 'string' && name.trim()) {
      cam.name = name.trim();
    }
  }

  _emitAlert(type, cam, message) {
    if (!this.onAlert) return;
    try {
      this.onAlert({
        type,
        cameraId: cam.id,
        cameraName: cam.name,
        sysName: cam.sysName,
        status: cam.status,
        streamMode: cam.activeStreamMode,
        message,
        timestamp: new Date().toISOString()
      });
    } catch (_) {}
  }

  /**
   * 啟動 go2rtc 串流核心子進程
   */
  startGo2rtc() {
    if (this.isShuttingDown) return;
    if (!fs.existsSync(this.go2rtcPath)) {
      Logger.warn(`[Supervisor] 未找到 go2rtc.exe (${this.go2rtcPath})，跳過 go2rtc 進程守護`);
      return;
    }

    this.killOrphanGo2rtc();

    Logger.info(`[Supervisor] 正在啟動 go2rtc 串流伺服器...`);
    try {
      const child = spawn(this.go2rtcPath, ['-c', this.go2rtcConfig], {
        cwd: __dirname,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true
      });

      this.go2rtcProcess = child;
      this.go2rtcPid = child.pid;
      this.go2rtcRunning = true;
      this.go2rtcStartedAt = Date.now();

      child.stdout.on('data', (data) => {
        const text = data.toString().trim();
        if (text.includes('ERR') || text.includes('WRN') || text.includes('listen addr')) {
          Logger.info(`[go2rtc] ${text}`);
        }
      });

      child.stderr.on('data', (data) => {
        const text = data.toString().trim();
        Logger.warn(`[go2rtc:err] ${text}`);
      });

      child.on('error', (err) => {
        Logger.error(`[Supervisor] go2rtc 進程發生錯誤:`, err.message);
        this.handleGo2rtcExit(-1);
      });

      child.on('exit', (code, signal) => {
        Logger.warn(`[Supervisor] go2rtc 進程退出 (code: ${code}, signal: ${signal})`);
        this.handleGo2rtcExit(code);
      });

      Logger.info(`[Supervisor] go2rtc 串流服務已在 PID ${child.pid} 啟動`);
    } catch (err) {
      Logger.error(`[Supervisor] 啟動 go2rtc 失敗:`, err.message);
      this.scheduleGo2rtcRestart();
    }
  }

  handleGo2rtcExit() {
    this.go2rtcRunning = false;
    this.go2rtcProcess = null;
    this.go2rtcPid = null;

    if (this.isShuttingDown) return;

    this.go2rtcRestartCount++;
    this.go2rtcConsecutiveFailures++;
    this.scheduleGo2rtcRestart();
  }

  scheduleGo2rtcRestart() {
    if (this.isShuttingDown) return;
    const backoffIdx = Math.min(this.go2rtcConsecutiveFailures - 1, BACKOFF_STEPS_MS.length - 1);
    const delay = BACKOFF_STEPS_MS[Math.max(0, backoffIdx)];
    Logger.warn(`[Supervisor] 將於 ${delay / 1000} 秒後自動重啟 go2rtc (累積第 ${this.go2rtcRestartCount} 次重啟)...`);
    setTimeout(() => {
      if (!this.isShuttingDown && !this.go2rtcRunning) {
        this.startGo2rtc();
      }
    }, delay);
  }

  killOrphanGo2rtc() {
    try {
      if (process.platform === 'win32') {
        execSync('taskkill /F /IM go2rtc.exe /T 2>nul', { stdio: 'ignore' });
      } else {
        execSync('pkill -9 go2rtc 2>/dev/null', { stdio: 'ignore' });
      }
    } catch {
      // 忽略找不到進程的錯誤
    }
  }

  /**
   * 查詢 go2rtc API 取得目前串流狀態
   */
  queryGo2rtcStreams() {
    return new Promise((resolve) => {
      if (!this.go2rtcRunning) return resolve(null);

      const req = http.get({
        hostname: '127.0.0.1',
        port: this.go2rtcApiPort,
        path: '/api/streams',
        timeout: 4000
      }, (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          return resolve(null);
        }
        let raw = '';
        res.on('data', chunk => raw += chunk);
        res.on('end', () => {
          try {
            resolve(JSON.parse(raw));
          } catch {
            resolve(null);
          }
        });
      });

      req.on('timeout', () => {
        req.destroy();
        resolve(null);
      });

      req.on('error', () => {
        resolve(null);
      });
    });
  }

  /**
   * 實際分析 go2rtc /api/streams 回傳快照 (獨立函式便於單元測試與穩定追蹤)
   */
  processStreamsSnapshot(streamsData, now = Date.now()) {
    if (!streamsData || typeof streamsData !== 'object') return;
    const nowIso = new Date(now).toISOString();

    for (const [, cam] of this.cameras.entries()) {
      const streamInfo = streamsData[cam.streamName];
      cam.lastCheckTime = nowIso;

      if (!streamInfo) {
        cam.activeConsumers = 0;
        if (cam.status === 'online') cam.status = 'offline';
        continue;
      }

      const producers = Array.isArray(streamInfo.producers) ? streamInfo.producers : [];
      const consumers = Array.isArray(streamInfo.consumers) ? streamInfo.consumers : [];
      cam.activeConsumers = consumers.length;

      // 正確彙整 producers[i].bytes_recv (舊版誤讀 streamInfo.bytes_recv 永遠為 0)
      let totalBytes = 0;
      let currentProducerId = null;
      for (const p of producers) {
        if (p && typeof p.bytes_recv === 'number') {
          totalBytes += p.bytes_recv;
        }
        if (p && p.id !== undefined && currentProducerId === null) {
          currentProducerId = p.id;
        }
      }

      // 判斷是否為「新連線且已有實質影音封包 (> 1KB)」或「既有連線流量持續增長」
      const producerSwitched = currentProducerId !== null && currentProducerId !== cam.lastProducerId;
      const hasFreshVideoFlow =
        (totalBytes > cam.bytesReceived && totalBytes >= MIN_VALID_STREAM_BYTES) ||
        (producerSwitched && totalBytes >= MIN_VALID_STREAM_BYTES);

      if (hasFreshVideoFlow) {
        const wasFaulted = cam.status === 'restarting' || (cam.status === 'offline' && cam.consecutiveFailures > 0);
        cam.bytesReceived = totalBytes;
        cam.lastProducerId = currentProducerId;
        cam.lastFrameTime = nowIso;
        cam.lastSuccessfulConnection = nowIso;
        cam.consecutiveFailures = 0;
        cam.consecutiveProbeFailures = 0;
        cam.noSignal = false;
        cam.stalledChecks = 0;
        cam.currentBackoffMs = BACKOFF_STEPS_MS[0];

        if (cam.status !== 'online') {
          cam.status = 'online';
          cam.onlineSince = now;
          // 日誌降噪：僅在從異常/重啟狀態恢復時記錄日誌，避免右側輪播正常切換洗版 app.log
          if (wasFaulted) {
            const msg = `攝影機 【${cam.name}】(${cam.id}) 已恢復正常串流 (Online${cam.activeStreamMode === 'fallback' ? ' / 備援子碼流' : ''})`;
            Logger.info(`[Watchdog] ${msg}`);
            this._emitAlert('recovered', cam, msg);
          }
        }
        cam.uptime = Math.floor((now - (cam.onlineSince || now)) / 1000);
      } else if (consumers.length > 0) {
        // 有客戶端正在觀看，但 producer 沒有新影像封包 (例如僅完成 SDP 握手停在 56 bytes 逾時)
        cam.stalledChecks++;
        if (producerSwitched) {
          cam.lastProducerId = currentProducerId;
          cam.bytesReceived = totalBytes;
        }
        const lastActive = cam.lastFrameTime ? new Date(cam.lastFrameTime).getTime() : 0;
        const timedOutByAge = lastActive > 0 && (now - lastActive > STREAM_INACTIVE_TIMEOUT_MS);
        const timedOutByStallTicks = cam.stalledChecks >= STALL_TICKS_BEFORE_TIMEOUT;

        if (timedOutByAge || timedOutByStallTicks) {
          this.handleCameraTimeout(cam);
        }
      } else {
        // 無客戶端觀看 (go2rtc 按需休眠待機)：不視為異常，避免誤觸重置
        cam.stalledChecks = 0;
        cam.bytesReceived = 0;
        cam.lastProducerId = null;
        if (cam.status === 'online') {
          cam.status = 'idle';
          cam.uptime = 0;
        } else if (cam.status === 'offline' && cam.consecutiveFailures === 0) {
          // 已註冊於 go2rtc 且未曾故障的頻道標示為 idle (待機可連線)
          cam.status = 'idle';
        }
      }
    }
  }

  /**
   * 啟動週期性 Watchdog 檢查
   */
  startWatchdog() {
    // 1. 每 10 秒檢查一次 go2rtc 伺服器健康狀態與真實流量增量
    this.healthInterval = setInterval(async () => {
      if (this.isShuttingDown) return;

      const streamsData = await this.queryGo2rtcStreams();
      const now = Date.now();

      if (streamsData && typeof streamsData === 'object') {
        this.go2rtcConsecutiveFailures = 0;
        this.processStreamsSnapshot(streamsData, now);
      } else if (this.go2rtcRunning) {
        this.go2rtcConsecutiveFailures++;
        if (this.go2rtcConsecutiveFailures >= 3) {
          Logger.warn(`[Watchdog] go2rtc API 連續 ${this.go2rtcConsecutiveFailures} 次無回應，判定服務卡死，正在重新啟動...`);
          this.restartGo2rtc();
        }
      }
    }, GO2RTC_HEALTH_INTERVAL_MS);

    // 2. 每 15 秒獨立攝影機 Watchdog 檢查
    this.watchdogInterval = setInterval(() => {
      if (this.isShuttingDown) return;
      this.evaluateCameraHealth();
    }, WATCHDOG_CHECK_INTERVAL_MS);

    // 3. 每 10 分鐘背景低頻探測處於備援子碼流 (fallback) 的鏡頭主碼流是否已恢復
    this.failoverProbeInterval = setInterval(() => {
      if (this.isShuttingDown || !this.go2rtcRunning) return;
      this.probeFailoverRecoveries();
    }, FAILOVER_PROBE_INTERVAL_MS);

    Logger.info(`[Supervisor] Watchdog 監控引擎已啟動 (真實流量偵測: 10s / 健康評估: 15s / 備援回復探測: 10m)`);
  }

  restartGo2rtc() {
    Logger.warn(`[Supervisor] 正在強制終止並重啟 go2rtc...`);
    if (this.go2rtcProcess) {
      try {
        this.go2rtcProcess.kill('SIGKILL');
      } catch {}
    }
    this.killOrphanGo2rtc();
    this.go2rtcRunning = false;
    this.go2rtcProcess = null;
    this.go2rtcPid = null;
    setTimeout(() => {
      if (!this.isShuttingDown) this.startGo2rtc();
    }, 2000);
  }

  /**
   * 當某路攝影機超過閥值無數據時的處理 (單一鏡頭隔離處置 + 系統 A 主子碼流自動容錯)
   */
  handleCameraTimeout(cam) {
    const now = Date.now();
    if (now < cam.nextRetryTime) return; // 處於退避冷卻中

    cam.status = 'restarting';
    cam.restartCount++;
    cam.consecutiveFailures++;
    cam.stalledChecks = 0;

    // 計算退避時間 (1s, 2s, 5s, 10s, 30s)
    const backoffIdx = Math.min(cam.consecutiveFailures - 1, BACKOFF_STEPS_MS.length - 1);
    cam.currentBackoffMs = BACKOFF_STEPS_MS[Math.max(0, backoffIdx)];
    cam.nextRetryTime = now + cam.currentBackoffMs;

    // 支援備援子碼流的主機 自動容錯：若主碼流連續失敗達門檻且設定了備援子碼流，自動切換
    let targetRtsp = cam.rtsp;
    if (
      cam.fallbackRtsp &&
      cam.activeStreamMode === 'primary' &&
      cam.consecutiveFailures >= FAILOVER_FAIL_THRESHOLD
    ) {
      cam.activeStreamMode = 'fallback';
      cam.rtsp = cam.fallbackRtsp;
      cam.failoverSince = new Date(now).toISOString();
      targetRtsp = cam.fallbackRtsp;
      const msg = `攝影機 【${cam.name}】(${cam.id}) 主碼流連續 ${cam.consecutiveFailures} 次無影像封包，已自動降切至備援子碼流保底播放`;
      Logger.warn(`[Failover] ${msg}`);
      this._emitAlert('failover', cam, msg);
    } else if (
      cam.primaryRtsp &&
      cam.activeStreamMode === 'fallback' &&
      cam.consecutiveFailures >= FAILOVER_FAIL_THRESHOLD + 2
    ) {
      // 若連備援子碼流也連續失敗，改回嘗試主碼流
      cam.activeStreamMode = 'primary';
      cam.rtsp = cam.primaryRtsp;
      cam.failoverSince = null;
      targetRtsp = cam.primaryRtsp;
      Logger.warn(
        `[Failover] 攝影機 【${cam.name}】(${cam.id}) 備援子碼流亦無回應，切回主碼流重新嘗試`
      );
    } else {
      Logger.warn(
        `[Watchdog] 攝影機 【${cam.name}】(${cam.id}) 超過閥值無畫面/串流凍結，` +
        `進行單路重置 (累積重試: ${cam.restartCount} 次, 下次退避: ${cam.currentBackoffMs / 1000}s)`
      );
    }

    this.reloadCameraStream(cam, targetRtsp);
  }

  /**
   * 評估攝影機總體健康狀況與退避時間
   */
  evaluateCameraHealth() {
    const now = Date.now();
    for (const [, cam] of this.cameras.entries()) {
      if (cam.status === 'online') {
        const lastActive = cam.lastFrameTime ? new Date(cam.lastFrameTime).getTime() : 0;
        if (now - lastActive > STREAM_INACTIVE_TIMEOUT_MS) {
          this.handleCameraTimeout(cam);
        }
      } else if (cam.status === 'restarting' && now >= cam.nextRetryTime) {
        // 退避時間到達，若仍無畫面則標記為 offline (待下次觀看或探測恢復)
        cam.status = 'offline';
        if (cam.consecutiveFailures === 2) {
          this._emitAlert('offline', cam, `攝影機 【${cam.name}】(${cam.id}) 持續無法取得影像封包，已標記為離線`);
        }
      }
    }
  }

  /**
   * 透過 go2rtc API 先 DELETE 再 PUT，徹底釋放卡死的舊 producer 與消費者再重建串流
   */
  reloadCameraStream(cam, overrideRtsp = null) {
    if (!this.go2rtcRunning) return;
    const rtspUrl = overrideRtsp || cam.rtsp;
    if (!rtspUrl) return;

    try {
      if (this.probeWorkers.has(cam.id)) {
        const oldWorker = this.probeWorkers.get(cam.id);
        try { oldWorker.kill('SIGKILL'); } catch {}
        this.probeWorkers.delete(cam.id);
        cam.ffmpegPid = null;
      }

      // 1. 先刪除既有串流實例以立即切斷卡死中的 producer goroutine
      const delReq = http.request({
        hostname: '127.0.0.1',
        port: this.go2rtcApiPort,
        path: `/api/streams?src=${encodeURIComponent(cam.streamName)}`,
        method: 'DELETE',
        timeout: 3000
      }, (res) => {
        res.resume();
        setTimeout(() => this._putCameraStream(cam.streamName, rtspUrl), 150);
      });

      delReq.on('error', () => {
        this._putCameraStream(cam.streamName, rtspUrl);
      });
      delReq.on('timeout', () => {
        delReq.destroy();
        this._putCameraStream(cam.streamName, rtspUrl);
      });
      delReq.end();
    } catch (e) {
      Logger.warn(`[Watchdog] 重載攝影機串流 ${cam.id} 失敗:`, e.message);
    }
  }

  _putCameraStream(streamName, rtspUrl) {
    if (this.isShuttingDown || !this.go2rtcRunning) return;
    if (typeof rtspUrl !== 'string' || /[\u0000-\u001f\u007f]/.test(rtspUrl) || !/^rtsps?:\/\//i.test(rtspUrl)) {
      Logger.warn(`[Watchdog] 拒絕載入非 RTSP/RTSPS 串流位址 (${streamName})`);
      return;
    }
    const req = http.request({
      hostname: '127.0.0.1',
      port: this.go2rtcApiPort,
      path: `/api/streams?name=${encodeURIComponent(streamName)}&src=${encodeURIComponent(rtspUrl)}`,
      method: 'PUT',
      timeout: 3000
    }, (res) => {
      res.resume();
    });
    req.on('error', () => {});
    req.on('timeout', () => req.destroy());
    req.end();
  }

  /**
   * 探測處於備援子碼流的鏡頭其主碼流是否已恢復，若恢復則自動切回高解析主碼流
   */
  probeFailoverRecoveries() {
    for (const [, cam] of this.cameras.entries()) {
      if (cam.activeStreamMode !== 'fallback' || !cam.primaryRtsp) continue;
      cam.lastFailoverProbeAt = Date.now();
      this.probeRtspReadable(cam.primaryRtsp, 3500).then((ok) => {
        if (ok && cam.activeStreamMode === 'fallback' && !this.isShuttingDown) {
          Logger.info(`[Failover] 攝影機 【${cam.name}】(${cam.id}) 主碼流已恢復正常，自動切回高解析主碼流！`);
          cam.activeStreamMode = 'primary';
          cam.rtsp = cam.primaryRtsp;
          cam.failoverSince = null;
          cam.consecutiveFailures = 0;
          this.reloadCameraStream(cam, cam.primaryRtsp);
        }
      });
    }
  }

  /**
   * 透過本機 go2rtc /api/stream.mp4 短暫探測 RTSP 是否能實際輸出 > 4KB 影像資料
   */
  probeRtspReadable(rtspUrl, timeoutMs = 3500) {
    return new Promise((resolve) => {
      if (!this.go2rtcRunning) return resolve(false);
      if (typeof rtspUrl !== 'string' || /[\u0000-\u001f\u007f]/.test(rtspUrl) || !/^rtsps?:\/\//i.test(rtspUrl)) {
        return resolve(false);
      }
      let settled = false;
      const done = (val) => {
        if (settled) return;
        settled = true;
        resolve(val);
      };

      const req = http.get({
        hostname: '127.0.0.1',
        port: this.go2rtcApiPort,
        path: `/api/stream.mp4?src=${encodeURIComponent(rtspUrl)}`,
        timeout: timeoutMs
      }, (res) => {
        if (res.statusCode !== 200) {
          res.resume();
          return done(false);
        }
        let received = 0;
        const guard = setTimeout(() => {
          req.destroy();
          done(received >= 4096);
        }, timeoutMs);

        res.on('data', (chunk) => {
          received += chunk.length;
          if (received >= 4096) {
            clearTimeout(guard);
            req.destroy();
            done(true);
          }
        });
        res.on('end', () => {
          clearTimeout(guard);
          done(received >= 4096);
        });
        res.on('error', () => {
          clearTimeout(guard);
          done(false);
        });
      });

      req.on('timeout', () => {
        req.destroy();
        done(false);
      });
      req.on('error', () => done(false));
    });
  }

  /**
   * 啟動超低頻 60 路背景巡檢 (每 30 分鐘執行一次，併發=1，溫和標記空頻道與 24h 在線率)
   */
  startBackgroundSweep() {
    if (this.sweepInitialTimer) clearTimeout(this.sweepInitialTimer);
    if (this.sweepInterval) clearInterval(this.sweepInterval);

    this.sweepInitialTimer = setTimeout(() => {
      if (!this.isShuttingDown && this.go2rtcRunning) {
        this.triggerSweepNow();
      }
    }, SWEEP_INITIAL_DELAY_MS);

    this.sweepInterval = setInterval(() => {
      if (!this.isShuttingDown && this.go2rtcRunning) {
        this.triggerSweepNow();
      }
    }, SWEEP_INTERVAL_MS);
  }

  /**
   * 手動或排程觸發一輪低頻巡檢 (併發=1，自動略過正在播放中的鏡頭)
   */
  triggerSweepNow() {
    if (this.isShuttingDown || !this.go2rtcRunning || this.isSweeping) {
      return { started: false, sweeping: this.isSweeping };
    }
    this.isSweeping = true;
    const queue = Array.from(this.cameras.values());
    let idx = 0;

    const step = async () => {
      if (this.isShuttingDown || !this.go2rtcRunning) {
        this.isSweeping = false;
        return;
      }
      if (idx >= queue.length) {
        this.isSweeping = false;
        this.lastSweepCompletedAt = new Date().toISOString();
        const noSig = this.getNoSignalCameraIds().length;
        Logger.info(`[Sweep] 全校 ${queue.length} 路低頻健康巡檢完成 (疑似無訊號/空頻道: ${noSig} 路)`);
        return;
      }

      const cam = queue[idx++];
      try {
        if (cam.status === 'online') {
          this.recordProbeResult(cam, true);
        } else {
          const ok = await this.probeRtspReadable(cam.rtsp, 3500);
          this.recordProbeResult(cam, ok);
        }
      } catch (_) {
        this.recordProbeResult(cam, false);
      }

      if (!this.isShuttingDown) {
        this.sweepStepTimer = setTimeout(step, SWEEP_STEP_DELAY_MS);
      } else {
        this.isSweeping = false;
      }
    };

    step();
    return { started: true, sweeping: true };
  }

  /**
   * 記錄單次探測結果並計算滾動在線率 (上限 48 次 ≈ 24 小時視窗)
   */
  recordProbeResult(cam, ok) {
    cam.lastProbeAt = new Date().toISOString();
    cam.lastProbeOk = Boolean(ok);
    // 維持最近 ~48 次的平穩權重，避免歷史太久失去時效
    if (cam.probeChecks >= 48) {
      cam.probeChecks = Math.round(cam.probeChecks * 0.75);
      cam.probeSuccesses = Math.round(cam.probeSuccesses * 0.75);
    }
    cam.probeChecks++;
    if (ok) {
      cam.probeSuccesses++;
      cam.consecutiveProbeFailures = 0;
      cam.noSignal = false;
      if (cam.status === 'offline') cam.status = 'idle';
    } else {
      cam.consecutiveProbeFailures++;
      if (cam.consecutiveProbeFailures >= 2 && cam.status !== 'online') {
        cam.noSignal = true;
        cam.status = 'offline';
      }
    }
    cam.uptimePercent = Math.round((cam.probeSuccesses / Math.max(1, cam.probeChecks)) * 100);
  }

  getNoSignalCameraIds() {
    const out = [];
    for (const [id, cam] of this.cameras.entries()) {
      if (cam.noSignal) out.push(id);
    }
    return out;
  }

  getActiveAlerts(priorityIds = []) {
    const prioritySet = new Set(priorityIds || []);
    const alerts = [];
    for (const [id, cam] of this.cameras.entries()) {
      const isPriority = prioritySet.has(id);
      if (cam.activeStreamMode === 'fallback') {
        alerts.push({
          id,
          name: cam.name,
          severity: 'warning',
          kind: 'failover',
          priority: isPriority,
          message: `${cam.name} 主碼流異常，已自動切換備援子碼流`
        });
      } else if (
        (isPriority || cam.activeConsumers > 0) &&
        (cam.status === 'restarting' || (cam.status === 'offline' && (cam.consecutiveFailures > 0 || cam.noSignal)))
      ) {
        alerts.push({
          id,
          name: cam.name,
          severity: 'danger',
          kind: cam.status,
          priority: isPriority,
          message: `${cam.name} ${cam.status === 'restarting' ? '串流異常重連中' : '目前無影像訊號'}`
        });
      }
    }
    return alerts;
  }

  /**
   * 產生 Health API 資料
   */
  getHealthStatus() {
    const now = Date.now();
    let onlineCount = 0;
    let idleCount = 0;
    let offlineCount = 0;
    let restartingCount = 0;
    let failoverCount = 0;
    let noSignalCount = 0;

    const camerasObj = {};
    for (const [id, cam] of this.cameras.entries()) {
      if (cam.status === 'online') onlineCount++;
      else if (cam.status === 'idle') idleCount++;
      else if (cam.status === 'restarting') restartingCount++;
      else offlineCount++;

      if (cam.activeStreamMode === 'fallback') failoverCount++;
      if (cam.noSignal) noSignalCount++;

      camerasObj[id] = {
        name: cam.name,
        status: cam.status,
        streamMode: cam.activeStreamMode,
        failoverSince: cam.failoverSince,
        activeConsumers: cam.activeConsumers,
        bytesReceived: cam.bytesReceived,
        noSignal: cam.noSignal,
        uptimePercent: cam.uptimePercent,
        lastProbeAt: cam.lastProbeAt,
        lastFrame: cam.lastFrameTime,
        lastSuccessfulConnection: cam.lastSuccessfulConnection,
        restartCount: cam.restartCount,
        consecutiveFailures: cam.consecutiveFailures,
        uptime: cam.status === 'online' ? (cam.uptime || 0) : 0,
        ffmpegPid: cam.ffmpegPid
      };
    }

    const go2rtcUptime = this.go2rtcStartedAt && this.go2rtcRunning
      ? Math.floor((now - this.go2rtcStartedAt) / 1000)
      : 0;

    return {
      status: (this.go2rtcRunning || this.cameras.size === 0) ? 'ok' : 'degraded',
      streaming: {
        service: 'go2rtc',
        running: this.go2rtcRunning,
        pid: this.go2rtcPid,
        uptime: go2rtcUptime,
        restartCount: this.go2rtcRestartCount
      },
      sweep: {
        sweeping: this.isSweeping,
        lastCompletedAt: this.lastSweepCompletedAt,
        noSignalCount
      },
      ffmpegProcesses: this.probeWorkers.size,
      camerasSummary: {
        total: this.cameras.size,
        online: onlineCount,
        idle: idleCount,
        offline: offlineCount,
        restarting: restartingCount,
        failover: failoverCount,
        noSignal: noSignalCount
      },
      cameras: camerasObj
    };
  }

  /**
   * 優雅關閉 (Graceful Shutdown)
   */
  shutdown() {
    this.isShuttingDown = true;
    this.isSweeping = false;
    Logger.info('[Supervisor] 正在關閉 Supervisor 並釋放所有串流資源...');

    if (this.healthInterval) {
      clearInterval(this.healthInterval);
      this.healthInterval = null;
    }
    if (this.watchdogInterval) {
      clearInterval(this.watchdogInterval);
      this.watchdogInterval = null;
    }
    if (this.failoverProbeInterval) {
      clearInterval(this.failoverProbeInterval);
      this.failoverProbeInterval = null;
    }
    if (this.sweepInterval) {
      clearInterval(this.sweepInterval);
      this.sweepInterval = null;
    }
    if (this.sweepInitialTimer) {
      clearTimeout(this.sweepInitialTimer);
      this.sweepInitialTimer = null;
    }
    if (this.sweepStepTimer) {
      clearTimeout(this.sweepStepTimer);
      this.sweepStepTimer = null;
    }

    for (const [id, worker] of this.probeWorkers.entries()) {
      try {
        worker.kill('SIGKILL');
        Logger.info(`[Supervisor] 已清理攝影機 Worker ${id} (PID: ${worker.pid})`);
      } catch {}
    }
    this.probeWorkers.clear();

    if (this.go2rtcProcess) {
      try {
        this.go2rtcProcess.kill('SIGTERM');
        Logger.info(`[Supervisor] 已通知 go2rtc (PID: ${this.go2rtcPid}) 正常退出`);
      } catch {}
      this.go2rtcProcess = null;
    }

    setTimeout(() => {
      this.killOrphanGo2rtc();
    }, 1000);
  }
}

module.exports = CameraSupervisor;

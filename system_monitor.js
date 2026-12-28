/**
 * Campus CCTV Hub - 系統資源監控與磁碟管理模組 (System Monitor & Disk Manager)
 * 1. 每 5 分鐘記錄執行期診斷資訊 (Node RSS, Heap, System RAM, CPU, Camera 統計)
 * 2. 磁碟暫存與日誌清理 (TTL 14 天, 單目錄容量上限保護)
 */

const os = require('os');
const fs = require('fs');
const path = require('path');
const Logger = require('./logger');

class SystemMonitor {
  constructor(cameraSupervisor, options = {}) {
    this.supervisor = cameraSupervisor;
    this.diagIntervalMs = options.diagIntervalMs || 5 * 60 * 1000; // 5 分鐘
    this.diskCleanupIntervalMs = options.diskCleanupIntervalMs || 60 * 60 * 1000; // 1 小時
    this.diagTimer = null;
    this.diskTimer = null;
  }

  start() {
    // 立即記錄一次啟動診斷
    this.recordDiagnostics();

    // 啟動定時 5 分鐘診斷日誌
    this.diagTimer = setInterval(() => {
      this.recordDiagnostics();
    }, this.diagIntervalMs);

    // 啟動磁碟定時清理
    this.runDiskCleanup();
    this.diskTimer = setInterval(() => {
      this.runDiskCleanup();
    }, this.diskCleanupIntervalMs);

    Logger.info('[SystemMonitor] 系統資源監控與磁碟保護已啟動 (診斷週期: 5分鐘, 磁碟清理: 1小時)');
  }

  recordDiagnostics() {
    try {
      const memUsage = process.memoryUsage();
      const sysTotalMem = os.totalmem();
      const sysFreeMem = os.freemem();
      const sysUsedPercent = ((1 - sysFreeMem / sysTotalMem) * 100).toFixed(1);

      let camSummary = { total: 0, online: 0, offline: 0, restarting: 0 };
      let ffmpegCount = 0;
      let go2rtcRunning = false;

      if (this.supervisor) {
        const health = this.supervisor.getHealthStatus();
        camSummary = health.camerasSummary || camSummary;
        ffmpegCount = health.ffmpegProcesses || 0;
        go2rtcRunning = health.streaming ? health.streaming.running : false;
      }

      const diag = {
        timestamp: new Date().toISOString(),
        systemUptimeSec: Math.floor(os.uptime()),
        nodeUptimeSec: Math.floor(process.uptime()),
        nodePid: process.pid,
        nodeRssBytes: memUsage.rss,
        nodeRssMB: Math.round(memUsage.rss / 1024 / 1024),
        nodeHeapUsedMB: Math.round(memUsage.heapUsed / 1024 / 1024),
        nodeHeapTotalMB: Math.round(memUsage.heapTotal / 1024 / 1024),
        systemTotalMemMB: Math.round(sysTotalMem / 1024 / 1024),
        systemFreeMemMB: Math.round(sysFreeMem / 1024 / 1024),
        systemUsedPercent: `${sysUsedPercent}%`,
        cpuLoadAvg: os.loadavg(),
        cpuCores: os.cpus().length,
        go2rtcRunning,
        ffmpegProcessCount: ffmpegCount,
        camerasOnline: camSummary.online,
        camerasOffline: camSummary.offline,
        camerasRestarting: camSummary.restarting
      };

      Logger.diagnostic(diag);
    } catch (err) {
      Logger.error('[SystemMonitor] 記錄診斷資訊失敗:', err.message);
    }
  }

  runDiskCleanup() {
    try {
      const logsDir = Logger.LOGS_DIR;
      if (!fs.existsSync(logsDir)) return;

      const now = Date.now();
      const MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000; // 14 天 TTL
      const files = fs.readdirSync(logsDir);

      let totalSizeBytes = 0;
      const fileStats = [];

      for (const file of files) {
        const fullPath = path.join(logsDir, file);
        try {
          const stat = fs.statSync(fullPath);
          totalSizeBytes += stat.size;
          fileStats.push({ file, fullPath, size: stat.size, mtimeMs: stat.mtimeMs });

          // 超過 14 天的歷史日誌刪除
          if (file.includes('.') && (now - stat.mtimeMs > MAX_AGE_MS)) {
            fs.unlinkSync(fullPath);
            Logger.info(`[DiskCleanup] 已清理過期日誌: ${file}`);
          }
        } catch {}
      }

      // 若整個 logs 目錄超過 200MB，從最舊的備份檔案優先刪除
      const MAX_DIR_SIZE = 200 * 1024 * 1024;
      if (totalSizeBytes > MAX_DIR_SIZE) {
        fileStats.sort((a, b) => a.mtimeMs - b.mtimeMs);
        for (const item of fileStats) {
          if (item.file.includes('.1') || item.file.includes('.2') || item.file.includes('.3') || item.file.includes('.4') || item.file.includes('.5') || item.file.includes('.6') || item.file.includes('.7')) {
            try {
              fs.unlinkSync(item.fullPath);
              totalSizeBytes -= item.size;
              Logger.warn(`[DiskCleanup] 日誌目錄超過 200MB，已刪除較舊備份: ${item.file}`);
              if (totalSizeBytes <= MAX_DIR_SIZE) break;
            } catch {}
          }
        }
      }
    } catch (err) {
      Logger.error('[DiskCleanup] 磁碟清理失敗:', err.message);
    }
  }

  stop() {
    if (this.diagTimer) {
      clearInterval(this.diagTimer);
      this.diagTimer = null;
    }
    if (this.diskTimer) {
      clearInterval(this.diskTimer);
      this.diskTimer = null;
    }
  }
}

module.exports = SystemMonitor;

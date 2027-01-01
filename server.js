/**
 * Campus CCTV Hub - 開源校園多品牌監視器整合大屏伺服器
 * 特色：
 * 1. 單一 Port 3000 統一服務：前端大屏 + 網頁 NVR 設定精靈 + go2rtc 白名單反向代理
 * 2. 支援多種標準 RTSP 路徑範本與自訂 URI，網頁填入 IP 即完成整合與熱重載
 * 3. 24/7 Watchdog 守護 + 主子碼流自動容錯 + 低頻巡檢空頻道
 * 4. 跨裝置同步：四分割預設、鏡頭名稱、AI 異動紀錄 (50 筆環形佇列) 與 16×9 ROI 警戒區
 */

const express = require('express');
const http = require('http');
const WebSocket = require('ws');
const path = require('path');
const os = require('os');
const fs = require('fs');
const crypto = require('crypto');
const Logger = require('./logger');
const CameraSupervisor = require('./camera_supervisor');
const SystemMonitor = require('./system_monitor');
const {
  MASTER_FILE,
  VENDOR_PRESETS,
  isValidHost,
  isValidRtspTemplate,
  isSafeRtspUrl,
  formatTemplate,
  loadMasterRaw,
  sanitizeSystemsInput,
  loadCameraRegistry,
  syncGo2rtcYaml
} = require('./camera_registry');
const { probeRtspUrl, autoDetectVendor } = require('./rtsp_probe');

const app = express();
const server = http.createServer(app);
const wss = new WebSocket.Server({ noServer: true });
const go2rtcWsProxy = new WebSocket.Server({ noServer: true });

const PORT = process.env.PORT || 3000;
const DATA_DIR = path.join(__dirname, 'data');
if (!fs.existsSync(DATA_DIR)) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

app.use((req, res, next) => {
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (/\.bak$/i.test(req.path)) return res.status(404).end();
  next();
});
app.use(express.json({ limit: '10mb' }));
app.use(express.static(path.join(__dirname, 'public'), {
  setHeaders: (res, filePath) => {
    if (/\.html$/i.test(filePath)) {
      res.setHeader('Cache-Control', 'no-cache');
    } else if (/\.wasm$/i.test(filePath)) {
      res.setHeader('Content-Type', 'application/wasm');
      res.setHeader('Cache-Control', 'public, max-age=604800');
    } else if (/\.mjs$/i.test(filePath)) {
      res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
      res.setHeader('Cache-Control', 'public, max-age=604800');
    } else if (/\.tflite$/i.test(filePath)) {
      res.setHeader('Content-Type', 'application/octet-stream');
      res.setHeader('Cache-Control', 'public, max-age=604800');
    } else if (/\.(js|css|svg|png|jpg|jpeg|webp|ico)$/i.test(filePath)) {
      res.setHeader('Cache-Control', 'public, max-age=3600');
    }
  }
}));

// ----------------------------------------------------
// 0. 原子寫檔與選配管理權限 / 限流
// ----------------------------------------------------
const writeQueues = new Map();

function writeJsonAtomic(filePath, data) {
  const payload = JSON.stringify(data, null, 2);
  const prev = writeQueues.get(filePath) || Promise.resolve();
  const next = prev
    .catch(() => {})
    .then(async () => {
      const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
      try {
        await fs.promises.writeFile(tmpPath, payload, 'utf-8');
        try {
          await fs.promises.rename(tmpPath, filePath);
        } catch (_) {
          await fs.promises.writeFile(filePath, payload, 'utf-8');
          await fs.promises.unlink(tmpPath).catch(() => {});
        }
      } catch (err) {
        Logger.error(`[原子寫檔失敗] ${path.basename(filePath)}: ${err.message}`);
        await fs.promises.unlink(tmpPath).catch(() => {});
      }
    });
  writeQueues.set(filePath, next);
  return next;
}

const ADMIN_CONFIG_FILE = path.join(DATA_DIR, 'admin_config.json');
function getConfiguredAdminToken() {
  if (process.env.CCTV_ADMIN_TOKEN) return String(process.env.CCTV_ADMIN_TOKEN).trim();
  try {
    if (fs.existsSync(ADMIN_CONFIG_FILE)) {
      const cfg = JSON.parse(fs.readFileSync(ADMIN_CONFIG_FILE, 'utf-8'));
      if (cfg && typeof cfg.token === 'string' && cfg.token.trim()) return cfg.token.trim();
    }
  } catch (_) {}
  return '';
}

function isLoopbackRequest(req) {
  const remote = String((req.socket && req.socket.remoteAddress) || '').trim();
  return remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1';
}

function getProvidedAdminToken(req) {
  return String(
    req.headers['x-admin-token'] ||
    (req.headers.authorization || '').replace(/^Bearer\s+/i, '') ||
    (req.body && req.body.adminToken) ||
    ''
  ).trim();
}

function tokensMatch(provided, expected) {
  if (!provided || !expected) return false;
  const a = crypto.createHash('sha256').update(provided).digest();
  const b = crypto.createHash('sha256').update(expected).digest();
  return crypto.timingSafeEqual(a, b);
}

function requireAdminIfConfigured(req, res, next) {
  const expected = getConfiguredAdminToken();
  if (!expected) return next();
  if (tokensMatch(getProvidedAdminToken(req), expected)) return next();
  return res.status(401).json({ ok: false, error: '此管理操作需要管理權限 (請提供管理密碼)' });
}

function requireAdminOrLocalSetup(req, res, next) {
  const expected = getConfiguredAdminToken();
  if (expected) {
    if (tokensMatch(getProvidedAdminToken(req), expected)) return next();
    return res.status(401).json({ ok: false, error: '此設定操作需要管理權限 (請提供管理密碼)' });
  }
  if (isLoopbackRequest(req)) return next();
  return res.status(403).json({
    ok: false,
    error: '未設定管理密碼時，僅允許主機本機 (127.0.0.1) 使用設定功能。請在本機開啟 http://127.0.0.1:3000/setup.html，或設定 CCTV_ADMIN_TOKEN / data/admin_config.json。'
  });
}

function createRateLimiter(maxHits = 60, windowMs = 60000) {
  const hits = new Map();
  return (req, res, next) => {
    const key = req.ip || (req.socket && req.socket.remoteAddress) || 'local';
    const now = Date.now();
    const rec = hits.get(key);
    if (!rec || now - rec.start > windowMs) {
      hits.set(key, { count: 1, start: now });
      return next();
    }
    rec.count++;
    if (rec.count > maxHits) {
      return res.status(429).json({ ok: false, error: '操作過於頻繁，請稍後再試' });
    }
    return next();
  };
}
const writeRateLimiter = createRateLimiter(40, 60000);
const motionRateLimiter = createRateLimiter(30, 60000);

function getLocalIp() {
  const nets = os.networkInterfaces();
  for (const iface of Object.values(nets)) {
    for (const addr of iface || []) {
      if (addr.family === 'IPv4' && !addr.internal && !addr.address.startsWith('169.254.')) {
        return addr.address;
      }
    }
  }
  return '127.0.0.1';
}

// ----------------------------------------------------
// 1. 攝影機註冊表、使用者自訂偏好與 go2rtc 代理
// ----------------------------------------------------
let cameraRegistry = loadCameraRegistry();
const CAMERA_CONFIG_FILE = path.join(__dirname, 'camera_config.json');

function loadCameraConfig() {
  try {
    if (fs.existsSync(CAMERA_CONFIG_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(CAMERA_CONFIG_FILE, 'utf-8'));
      if (parsed && typeof parsed === 'object') {
        return {
          presetSlotIds: Array.isArray(parsed.presetSlotIds) ? parsed.presetSlotIds : [],
          customNames: (parsed.customNames && typeof parsed.customNames === 'object') ? parsed.customNames : {},
          disabledIds: Array.isArray(parsed.disabledIds) ? parsed.disabledIds : []
        };
      }
    }
  } catch (err) {
    Logger.warn(`[CameraConfig] 讀取失敗: ${err.message}`);
  }
  return { presetSlotIds: [], customNames: {}, disabledIds: [] };
}

function saveCameraConfig(cfg) {
  writeJsonAtomic(CAMERA_CONFIG_FILE, cfg);
}

const supervisor = new CameraSupervisor({
  go2rtcApiPort: 1984,
  onAlert: (alertObj) => {
    broadcast('CAMERA_ALERTS_UPDATED', getCameraAlerts());
    Logger.info(`[Alert] ${alertObj.message}`);
  }
});
supervisor.registerCameras(cameraRegistry.systems);
supervisor.syncCustomNames(loadCameraConfig().customNames);

function getDefaultPresetIds(disabledSet = new Set()) {
  const out = [];
  for (const sys of cameraRegistry.systems) {
    for (const ch of sys.channels) {
      if (!disabledSet.has(ch.id)) {
        out.push(ch.id);
        if (out.length >= 4) return out;
      }
    }
  }
  return out;
}

function getCameraHealthSnapshots() {
  const healthMap = {};
  const healthDetails = {};
  for (const [id, cam] of supervisor.cameras.entries()) {
    healthMap[id] = cam.status;
    healthDetails[id] = {
      status: cam.status,
      streamMode: cam.activeStreamMode,
      noSignal: cam.noSignal,
      uptimePercent: cam.uptimePercent,
      lastProbeAt: cam.lastProbeAt,
      restartCount: cam.restartCount,
      activeConsumers: cam.activeConsumers
    };
  }
  return { healthMap, healthDetails };
}

function getCameraAlerts() {
  const cfg = loadCameraConfig();
  return supervisor.getActiveAlerts(cfg.presetSlotIds);
}

function getEffectiveCameras() {
  const cfg = loadCameraConfig();
  const disabledSet = new Set(cfg.disabledIds || []);
  const { healthMap, healthDetails } = getCameraHealthSnapshots();

  const systems = cameraRegistry.systems.map((sys) => ({
    ...sys,
    channels: sys.channels.map((ch) => ({
      id: ch.id,
      chNum: ch.chNum,
      name: (cfg.customNames && cfg.customNames[ch.id]) || ch.name,
      streamName: ch.streamName,
      maskedRtsp: ch.maskedRtsp,
      disabled: disabledSet.has(ch.id),
      sysId: sys.id,
      sysName: sys.name
    }))
  }));

  const flatById = new Map();
  systems.forEach((s) => s.channels.forEach((c) => flatById.set(c.id, c)));

  let slotIds = (cfg.presetSlotIds || []).filter((id) => flatById.has(id) && !disabledSet.has(id)).slice(0, 4);
  if (slotIds.length < 4) {
    const defaults = getDefaultPresetIds(disabledSet);
    for (const id of defaults) {
      if (!slotIds.includes(id)) slotIds.push(id);
      if (slotIds.length >= 4) break;
    }
  }

  const preset = slotIds.map((id) => flatById.get(id)).filter(Boolean);

  return {
    configured: cameraRegistry.configured,
    site: cameraRegistry.site,
    systems,
    preset,
    presetSlotIds: slotIds,
    customNames: cfg.customNames || {},
    disabledIds: Array.from(disabledSet),
    healthMap,
    healthDetails,
    alerts: supervisor.getActiveAlerts(slotIds)
  };
}

// ----------------------------------------------------
// 2. go2rtc 本機安全白名單代理 (/go2rtc/* & /go2rtc/api/ws)
// ----------------------------------------------------
const GO2RTC_INTERNAL_HOST = '127.0.0.1';
const GO2RTC_INTERNAL_PORT = 1984;
const GO2RTC_ALLOWED_STATIC_PATHS = new Set([
  '/stream.html',
  '/video-stream.js',
  '/video-rtc.js'
]);

function isAllowedGo2rtcStream(src) {
  return typeof src === 'string' && cameraRegistry.allowedStreamNames.has(src);
}

app.get('/go2rtc/*', (req, res) => {
  const subPath = req.path.replace(/^\/go2rtc/, '') || '/';
  const isStaticAsset = GO2RTC_ALLOWED_STATIC_PATHS.has(subPath);
  const isAllowedMp4 = subPath === '/api/stream.mp4' && isAllowedGo2rtcStream(req.query.src);
  if (!isStaticAsset && !isAllowedMp4) {
    return res.status(403).json({ ok: false, error: '禁止外部存取 go2rtc 內部端點或未授權串流' });
  }

  const queryIdx = req.originalUrl.indexOf('?');
  const targetPath = subPath + (queryIdx >= 0 ? req.originalUrl.slice(queryIdx) : '');
  const proxyReq = http.request({
    hostname: GO2RTC_INTERNAL_HOST,
    port: GO2RTC_INTERNAL_PORT,
    path: targetPath,
    method: 'GET',
    headers: { host: `${GO2RTC_INTERNAL_HOST}:${GO2RTC_INTERNAL_PORT}` },
    timeout: 10000
  }, (proxyRes) => {
    res.writeHead(proxyRes.statusCode || 200, proxyRes.headers);
    proxyRes.pipe(res);
  });

  proxyReq.on('timeout', () => {
    proxyReq.destroy();
    if (!res.headersSent) res.status(504).end('go2rtc proxy timeout');
  });
  proxyReq.on('error', () => {
    if (!res.headersSent) res.status(502).end('go2rtc unavailable');
  });
  req.on('close', () => proxyReq.destroy());
  proxyReq.end();
});

// ----------------------------------------------------
// 3. 異動縮圖紀錄 (上限 50 筆) 與 ROI 警戒區同步
// ----------------------------------------------------
const MOTION_EVENTS_FILE = path.join(DATA_DIR, 'motion_events.json');
const MOTION_CONFIG_FILE = path.join(DATA_DIR, 'motion_config.json');
const MOTION_IMAGES_DIR = path.join(DATA_DIR, 'motion_events');
const MAX_MOTION_EVENTS = 50;
const MOTION_DEDUP_MS = 12000;
const MAX_MOTION_IMAGE_BYTES = 260 * 1024;
const ROI_GRID_CELLS = 16 * 9;

if (!fs.existsSync(MOTION_IMAGES_DIR)) {
  fs.mkdirSync(MOTION_IMAGES_DIR, { recursive: true });
}

let motionEventsState = [];
let motionConfigState = { roiMasks: {}, updatedAt: null };
const lastMotionByCamera = new Map();

function sanitizeRoiMasks(rawMasks) {
  const out = {};
  if (!rawMasks || typeof rawMasks !== 'object') return out;
  for (const [camId, mask] of Object.entries(rawMasks)) {
    if (!/^[a-zA-Z0-9_]{1,24}$/.test(camId)) continue;
    if (typeof mask === 'string' && mask.length === ROI_GRID_CELLS && /^[01]+$/.test(mask) && mask.includes('0')) {
      out[camId] = mask;
    }
  }
  return out;
}

function loadMotionState() {
  try {
    if (fs.existsSync(MOTION_EVENTS_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(MOTION_EVENTS_FILE, 'utf-8'));
      if (Array.isArray(parsed)) {
        motionEventsState = parsed
          .filter((ev) => ev && ev.fileName && fs.existsSync(path.join(MOTION_IMAGES_DIR, ev.fileName)))
          .slice(0, MAX_MOTION_EVENTS);
      }
    }
    const validFiles = new Set(motionEventsState.map((e) => e.fileName));
    for (const file of fs.readdirSync(MOTION_IMAGES_DIR)) {
      if (!validFiles.has(file)) fs.promises.unlink(path.join(MOTION_IMAGES_DIR, file)).catch(() => {});
    }
  } catch (_) {
    motionEventsState = [];
  }

  try {
    if (fs.existsSync(MOTION_CONFIG_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(MOTION_CONFIG_FILE, 'utf-8'));
      if (parsed && typeof parsed === 'object') {
        motionConfigState = {
          roiMasks: sanitizeRoiMasks(parsed.roiMasks),
          updatedAt: parsed.updatedAt || null
        };
      }
    }
  } catch (_) {
    motionConfigState = { roiMasks: {}, updatedAt: null };
  }
}
loadMotionState();

app.get('/api/motion/events', (req, res) => {
  res.json({ ok: true, events: motionEventsState, maxEvents: MAX_MOTION_EVENTS });
});

app.get('/api/motion/images/:filename', (req, res) => {
  const filename = String(req.params.filename || '');
  if (!/^[a-zA-Z0-9_-]+\.jpg$/.test(filename)) return res.status(400).end('Invalid filename');
  const fullPath = path.join(MOTION_IMAGES_DIR, filename);
  if (!fs.existsSync(fullPath)) return res.status(404).end('Not found');
  res.setHeader('Content-Type', 'image/jpeg');
  res.setHeader('Cache-Control', 'public, max-age=86400');
  fs.createReadStream(fullPath).pipe(res);
});

app.post('/api/motion/events', motionRateLimiter, async (req, res) => {
  try {
    const { cameraId, cameraName, sysName, chNum, score, imageDataUrl, aiVerified, summary, detections } = req.body || {};
    if (!cameraId || !cameraRegistry.channelById.has(cameraId)) {
      return res.status(400).json({ ok: false, error: '無效的鏡頭 ID' });
    }
    if (typeof imageDataUrl !== 'string' || !imageDataUrl.startsWith('data:image/jpeg;base64,')) {
      return res.status(400).json({ ok: false, error: '需提供有效 JPEG 縮圖' });
    }

    const now = Date.now();
    if (now - (lastMotionByCamera.get(cameraId) || 0) < MOTION_DEDUP_MS) {
      return res.json({ ok: true, deduplicated: true, count: motionEventsState.length });
    }

    const imgBuf = Buffer.from(imageDataUrl.slice('data:image/jpeg;base64,'.length), 'base64');
    if (imgBuf.length < 500 || imgBuf.length > MAX_MOTION_IMAGE_BYTES) {
      return res.status(400).json({ ok: false, error: '縮圖容量超出限制' });
    }

    lastMotionByCamera.set(cameraId, now);
    const safeCamId = String(cameraId).replace(/[^a-zA-Z0-9_]/g, '');
    const id = `m_${now}_${safeCamId}`;
    const fileName = `${id}.jpg`;
    await fs.promises.writeFile(path.join(MOTION_IMAGES_DIR, fileName), imgBuf);

    const cfg = loadCameraConfig();
    const regCh = cameraRegistry.channelById.get(cameraId);
    const resolvedName = (cfg.customNames && cfg.customNames[cameraId])
      || (typeof cameraName === 'string' && cameraName.trim().slice(0, 40))
      || (regCh && regCh.name)
      || cameraId;

    const safeDetections = Array.isArray(detections)
      ? detections.slice(0, 10).map((d) => ({
          label: String(d && d.label || '').slice(0, 24),
          labelZh: String(d && d.labelZh || '').slice(0, 16),
          score: Math.round((Number(d && d.score) || 0) * 100) / 100
        })).filter((d) => d.label)
      : [];

    const eventObj = {
      id,
      cameraId,
      cameraName: resolvedName,
      sysName: (regCh && regCh.sysName) || String(sysName || '').slice(0, 40),
      chNum: (regCh && regCh.chNum) || Number(chNum) || 1,
      score: Math.round((Number(score) || 0) * 10) / 10,
      aiVerified: Boolean(aiVerified),
      summary: typeof summary === 'string' ? summary.trim().slice(0, 60) : '',
      detections: safeDetections,
      timestamp: new Date(now).toISOString(),
      fileName,
      imageUrl: `/api/motion/images/${fileName}`
    };

    motionEventsState.unshift(eventObj);
    while (motionEventsState.length > MAX_MOTION_EVENTS) {
      const removed = motionEventsState.pop();
      if (removed && removed.fileName) {
        fs.promises.unlink(path.join(MOTION_IMAGES_DIR, removed.fileName)).catch(() => {});
      }
    }

    writeJsonAtomic(MOTION_EVENTS_FILE, motionEventsState);
    broadcast('MOTION_EVENT_ADDED', eventObj);
    res.json({ ok: true, event: eventObj, count: motionEventsState.length });
  } catch (err) {
    Logger.error(`[Motion] 儲存異動縮圖失敗: ${err.message}`);
    res.status(500).json({ ok: false, error: '儲存異動縮圖失敗' });
  }
});

app.delete('/api/motion/events', writeRateLimiter, requireAdminIfConfigured, async (req, res) => {
  const oldFiles = motionEventsState.map((e) => e.fileName).filter(Boolean);
  motionEventsState = [];
  lastMotionByCamera.clear();
  writeJsonAtomic(MOTION_EVENTS_FILE, motionEventsState);
  for (const f of oldFiles) {
    await fs.promises.unlink(path.join(MOTION_IMAGES_DIR, f)).catch(() => {});
  }
  broadcast('MOTION_EVENTS_CLEARED', { clearedAt: new Date().toISOString() });
  res.json({ ok: true, cleared: oldFiles.length });
});

app.get('/api/motion/config', (req, res) => {
  res.json({ ok: true, config: motionConfigState });
});

app.put('/api/motion/config', writeRateLimiter, requireAdminIfConfigured, (req, res) => {
  try {
    const body = req.body || {};
    const nextMasks = { ...(motionConfigState.roiMasks || {}) };

    if (body.cameraId && typeof body.cameraId === 'string') {
      const camId = body.cameraId.trim();
      if (!cameraRegistry.channelById.has(camId)) {
        return res.status(400).json({ ok: false, error: '無效的鏡頭 ID' });
      }
      if (body.mask === null || body.mask === '' || body.mask === '1'.repeat(ROI_GRID_CELLS)) {
        delete nextMasks[camId];
      } else if (typeof body.mask === 'string' && body.mask.length === ROI_GRID_CELLS && /^[01]+$/.test(body.mask)) {
        nextMasks[camId] = body.mask;
      } else {
        return res.status(400).json({ ok: false, error: '無效的警戒區遮罩格式' });
      }
    } else if (body.roiMasks && typeof body.roiMasks === 'object') {
      const sanitized = sanitizeRoiMasks(body.roiMasks);
      for (const k of Object.keys(nextMasks)) delete nextMasks[k];
      Object.assign(nextMasks, sanitized);
    } else {
      return res.status(400).json({ ok: false, error: '請提供 cameraId/mask 或 roiMasks' });
    }

    motionConfigState = { roiMasks: nextMasks, updatedAt: new Date().toISOString() };
    writeJsonAtomic(MOTION_CONFIG_FILE, motionConfigState);
    broadcast('MOTION_CONFIG_UPDATED', motionConfigState);
    res.json({ ok: true, config: motionConfigState });
  } catch (err) {
    res.status(500).json({ ok: false, error: '儲存警戒區設定失敗' });
  }
});

// ----------------------------------------------------
// 4. 網頁設定精靈 API (填寫校內 IP 即完成整合與熱重載)
// ----------------------------------------------------
app.get('/api/setup/config', (req, res) => {
  const expected = getConfiguredAdminToken();
  const adminProtected = Boolean(expected);
  const raw = loadMasterRaw();

  if (adminProtected) {
    if (!tokensMatch(getProvidedAdminToken(req), expected)) {
      return res.json({
        ok: true,
        adminProtected: true,
        authenticated: false,
        site: raw.site || { name: '校園監視器整合大屏', subtitle: 'Campus CCTV Hub' },
        systems: [],
        vendorPresets: VENDOR_PRESETS,
        localIp: getLocalIp(),
        port: PORT
      });
    }
  } else if (!isLoopbackRequest(req)) {
    return res.status(403).json({
      ok: false,
      error: '未設定管理密碼時，僅允許主機本機 (127.0.0.1) 使用設定功能。請在本機開啟 http://127.0.0.1:3000/setup.html，或設定 CCTV_ADMIN_TOKEN / data/admin_config.json。'
    });
  }

  // 不回傳明文密碼至前端，改以 hasPassword 標記；編輯時留空代表沿用原密碼
  const safeSystems = (raw.systems || []).map((s) => ({
    id: s.id,
    prefix: s.prefix,
    code: s.code,
    name: s.name,
    shortName: s.shortName,
    location: s.location || '',
    ip: s.ip,
    webPort: s.webPort || 80,
    rtspPort: s.rtspPort || 554,
    account: s.account || 'admin',
    hasPassword: Boolean(s.rtspPass),
    vendorKey: s.vendorKey || 'custom',
    vendor: s.vendor || '',
    channelsCount: s.channelsCount || 4,
    rtspTemplate: s.rtspTemplate || '',
    fallbackRtspTemplate: s.fallbackRtspTemplate || '',
    defaultNames: s.defaultNames || {}
  }));

  res.json({
    ok: true,
    site: raw.site || { name: '校園監視器整合大屏', subtitle: 'Campus CCTV Hub' },
    systems: safeSystems,
    vendorPresets: VENDOR_PRESETS,
    adminProtected,
    authenticated: true,
    localIp: getLocalIp(),
    port: PORT
  });
});

app.post('/api/setup/test-rtsp', writeRateLimiter, requireAdminOrLocalSetup, async (req, res) => {
  try {
    const body = req.body || {};
    const ip = String(body.ip || '').trim();
    if (!ip) return res.status(400).json({ ok: false, error: '請輸入主機 IP 位址' });
    if (!isValidHost(ip)) return res.status(400).json({ ok: false, error: '主機 IP 或網域名稱格式無效' });

    const rtspPort = Math.min(65535, Math.max(1, parseInt(body.rtspPort, 10) || 554));
    const account = String(body.account || 'admin').replace(/[\u0000-\u001f\u007f]+/g, '').trim();
    const ch = Math.max(1, parseInt(body.ch, 10) || 1);

    // 若使用者編輯既有主機且未重輸密碼，僅在 IP 與 Port 皆與原本相同時才沿用已儲存密碼
    let rtspPass = typeof body.rtspPass === 'string' ? body.rtspPass : '';
    if (!rtspPass && body.existingSystemId) {
      const raw = loadMasterRaw();
      const existing = (raw.systems || []).find((s) => s.id === body.existingSystemId);
      const existingPort = Number((existing && existing.rtspPort) || 554);
      if (existing && existing.rtspPass && existing.ip === ip && existingPort === rtspPort) {
        rtspPass = existing.rtspPass;
      }
    }

    if (body.autoDetect) {
      const detected = await autoDetectVendor({ ip, rtspPort, account, rtspPass, ch });
      return res.json({ ok: true, mode: 'auto', ...detected });
    }

    const vendorKey = VENDOR_PRESETS[body.vendorKey] ? body.vendorKey : 'custom';
    const template = String(body.rtspTemplate || VENDOR_PRESETS[vendorKey].rtspTemplate).trim();
    if (!isValidRtspTemplate(template)) {
      return res.status(400).json({ ok: false, error: 'RTSP 範本必須以 rtsp:// 或 rtsps:// 開頭且不可含控制字元' });
    }
    const url = formatTemplate(template, { account, rtspPass, ip, rtspPort, ch });
    if (!isSafeRtspUrl(url)) {
      return res.status(400).json({ ok: false, error: '產生的 RTSP 位址格式不合法' });
    }
    const result = await probeRtspUrl(url, { timeoutMs: 4500 });
    return res.json({ ok: true, mode: 'single', result });
  } catch (err) {
    res.status(500).json({ ok: false, error: `探測失敗: ${err.message}` });
  }
});

app.put('/api/setup/config', writeRateLimiter, requireAdminOrLocalSetup, async (req, res) => {
  try {
    const body = req.body || {};
    const prevRaw = loadMasterRaw();
    const prevById = new Map((prevRaw.systems || []).map((s) => [s.id, s]));

    // 保留未重新輸入密碼的既有主機密碼
    const mergedSystems = (Array.isArray(body.systems) ? body.systems : []).map((s) => {
      const copy = { ...s };
      if ((!copy.rtspPass || copy.rtspPass === '') && copy.id && prevById.has(copy.id)) {
        copy.rtspPass = prevById.get(copy.id).rtspPass || '';
      }
      return copy;
    });

    let sanitizedSystems;
    try {
      sanitizedSystems = sanitizeSystemsInput(mergedSystems);
    } catch (validationErr) {
      return res.status(400).json({ ok: false, error: validationErr.message });
    }
    const nextSite = {
      name: String((body.site && body.site.name) || prevRaw.site.name || '校園監視器整合大屏').trim().slice(0, 40),
      subtitle: String((body.site && body.site.subtitle) || prevRaw.site.subtitle || 'Campus CCTV Hub').trim().slice(0, 40)
    };

    const nextMaster = {
      version: 1,
      site: nextSite,
      go2rtc: prevRaw.go2rtc || {
        apiListen: '127.0.0.1:1984',
        apiOrigin: '*',
        rtspListen: '127.0.0.1:8554',
        webrtcListen: ':8555'
      },
      systems: sanitizedSystems
    };

    await writeJsonAtomic(MASTER_FILE, nextMaster);

    // 熱重載註冊表、go2rtc.yaml 與 Supervisor
    cameraRegistry = loadCameraRegistry();
    syncGo2rtcYaml(cameraRegistry, undefined, { localIp: getLocalIp() });
    supervisor.reloadRegistry(cameraRegistry.systems);
    supervisor.syncCustomNames(loadCameraConfig().customNames);

    const effective = getEffectiveCameras();
    broadcast('CAMERA_CONFIG_UPDATED', effective);

    res.json({
      ok: true,
      systemsCount: cameraRegistry.systems.length,
      channelsCount: cameraRegistry.channelById.size,
      site: nextSite
    });
  } catch (err) {
    Logger.error(`[Setup] 儲存主機設定失敗: ${err.message}`);
    res.status(500).json({ ok: false, error: `儲存失敗: ${err.message}` });
  }
});

// ----------------------------------------------------
// 5. 監視器操作與管理 API
// ----------------------------------------------------
app.get('/api/cameras', (req, res) => {
  res.json({ ok: true, ...getEffectiveCameras() });
});

app.get('/api/cameras/health', (req, res) => {
  const { healthMap, healthDetails } = getCameraHealthSnapshots();
  res.json({ ok: true, healthMap, healthDetails, alerts: getCameraAlerts() });
});

app.get('/api/cameras/guides', (req, res) => {
  res.json({ ok: true, guides: cameraRegistry.guides });
});

app.post('/api/cameras/set_preset', writeRateLimiter, (req, res) => {
  const { slotIndex, cameraId } = req.body || {};
  const idx = Number(slotIndex);
  if (!Number.isInteger(idx) || idx < 0 || idx > 3 || !cameraRegistry.channelById.has(cameraId)) {
    return res.status(400).json({ ok: false, error: '無效的格位或鏡頭 ID' });
  }
  const cfg = loadCameraConfig();
  const effective = getEffectiveCameras();
  const slots = [...effective.presetSlotIds];
  while (slots.length < 4) slots.push(cameraId);
  slots[idx] = cameraId;
  cfg.presetSlotIds = slots.slice(0, 4);
  saveCameraConfig(cfg);

  const next = getEffectiveCameras();
  broadcast('CAMERA_CONFIG_UPDATED', next);
  res.json({ ok: true, ...next });
});

app.post('/api/cameras/config', writeRateLimiter, (req, res) => {
  const { presetSlotIds, customNames, disabledIds } = req.body || {};
  const cfg = loadCameraConfig();
  if (Array.isArray(presetSlotIds)) {
    cfg.presetSlotIds = presetSlotIds.filter((id) => cameraRegistry.channelById.has(id)).slice(0, 4);
  }
  if (customNames && typeof customNames === 'object') {
    const nextNames = { ...cfg.customNames };
    for (const [id, name] of Object.entries(customNames)) {
      if (cameraRegistry.channelById.has(id) && typeof name === 'string') {
        const trimmed = name.trim().slice(0, 40);
        if (trimmed) nextNames[id] = trimmed;
        else delete nextNames[id];
      }
    }
    cfg.customNames = nextNames;
    supervisor.syncCustomNames(nextNames);
  }
  if (Array.isArray(disabledIds)) {
    cfg.disabledIds = disabledIds.filter((id) => cameraRegistry.channelById.has(id));
  }
  saveCameraConfig(cfg);
  const next = getEffectiveCameras();
  broadcast('CAMERA_CONFIG_UPDATED', next);
  res.json({ ok: true, ...next });
});

app.post('/api/cameras/rename', writeRateLimiter, (req, res) => {
  const { id, name } = req.body || {};
  if (!cameraRegistry.channelById.has(id) || typeof name !== 'string' || !name.trim()) {
    return res.status(400).json({ ok: false, error: '無效的鏡頭 ID 或名稱' });
  }
  const cfg = loadCameraConfig();
  const cleanName = name.trim().slice(0, 40);
  cfg.customNames[id] = cleanName;
  saveCameraConfig(cfg);
  supervisor.updateCameraName(id, cleanName);

  const next = getEffectiveCameras();
  broadcast('CAMERA_CONFIG_UPDATED', next);
  res.json({ ok: true, id, name: cleanName, ...next });
});

app.post('/api/cameras/toggle_disable', writeRateLimiter, (req, res) => {
  const { id, disabled } = req.body || {};
  if (!cameraRegistry.channelById.has(id)) {
    return res.status(400).json({ ok: false, error: '無效的鏡頭 ID' });
  }
  const cfg = loadCameraConfig();
  const set = new Set(cfg.disabledIds || []);
  if (disabled) set.add(id);
  else set.delete(id);
  cfg.disabledIds = Array.from(set);
  saveCameraConfig(cfg);

  const next = getEffectiveCameras();
  broadcast('CAMERA_CONFIG_UPDATED', next);
  res.json({ ok: true, ...next });
});

app.post('/api/cameras/auto_hide_nosignal', writeRateLimiter, (req, res) => {
  const noSigIds = supervisor.getNoSignalCameraIds();
  const cfg = loadCameraConfig();
  const set = new Set(cfg.disabledIds || []);
  let newlyHidden = 0;
  noSigIds.forEach((id) => {
    if (!set.has(id)) {
      set.add(id);
      newlyHidden++;
    }
  });
  cfg.disabledIds = Array.from(set);
  saveCameraConfig(cfg);

  const next = getEffectiveCameras();
  broadcast('CAMERA_CONFIG_UPDATED', next);
  res.json({ ok: true, newlyHidden, ...next });
});

app.post('/api/cameras/sweep', writeRateLimiter, (req, res) => {
  const r = supervisor.triggerSweepNow();
  res.json({ ok: true, ...r });
});

app.get('/health', (req, res) => {
  const supHealth = supervisor.getHealthStatus();
  const sysMetrics = SystemMonitor.getSystemMetrics ? SystemMonitor.getSystemMetrics() : {};
  res.json({
    ok: true,
    ...supHealth,
    configured: cameraRegistry.configured,
    site: cameraRegistry.site,
    system: sysMetrics,
    uptimeSec: Math.floor(process.uptime())
  });
});

// ----------------------------------------------------
// 6. WebSocket 即時同步與 go2rtc WS 反向代理
// ----------------------------------------------------
function broadcast(type, payload) {
  const msg = JSON.stringify({ type, payload });
  wss.clients.forEach((client) => {
    if (client.readyState === WebSocket.OPEN) {
      client.send(msg);
    }
  });
}

server.on('upgrade', (req, socket, head) => {
  try {
    const reqUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    if (reqUrl.pathname === '/go2rtc/api/ws') {
      const src = reqUrl.searchParams.get('src') || '';
      if (!isAllowedGo2rtcStream(src)) {
        socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
        socket.destroy();
        return;
      }
      go2rtcWsProxy.handleUpgrade(req, socket, head, (clientWs) => {
        const upstreamUrl = `ws://${GO2RTC_INTERNAL_HOST}:${GO2RTC_INTERNAL_PORT}/api/ws?src=${encodeURIComponent(src)}`;
        const upstreamWs = new WebSocket(upstreamUrl);
        const pending = [];

        upstreamWs.on('open', () => {
          while (pending.length > 0) {
            const item = pending.shift();
            if (upstreamWs.readyState === WebSocket.OPEN) upstreamWs.send(item.data, { binary: item.isBinary });
          }
        });
        upstreamWs.on('message', (data, isBinary) => {
          if (clientWs.readyState === WebSocket.OPEN) clientWs.send(data, { binary: isBinary });
        });
        clientWs.on('message', (data, isBinary) => {
          if (upstreamWs.readyState === WebSocket.OPEN) upstreamWs.send(data, { binary: isBinary });
          else if (upstreamWs.readyState === WebSocket.CONNECTING) pending.push({ data, isBinary });
        });
        const closeBoth = () => {
          try { clientWs.close(); } catch (_) {}
          try { upstreamWs.close(); } catch (_) {}
        };
        upstreamWs.on('close', closeBoth);
        upstreamWs.on('error', closeBoth);
        clientWs.on('close', closeBoth);
        clientWs.on('error', closeBoth);
      });
      return;
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req);
    });
  } catch (_) {
    socket.destroy();
  }
});

wss.on('connection', (ws) => {
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
  ws.send(JSON.stringify({
    type: 'INITIAL_STATE',
    payload: {
      cameras: getEffectiveCameras(),
      motionEvents: motionEventsState,
      motionConfig: motionConfigState
    }
  }));
});

setInterval(() => {
  wss.clients.forEach((ws) => {
    if (!ws.isAlive) return ws.terminate();
    ws.isAlive = false;
    ws.ping();
  });
}, 30000);

// 定期比對狀態變化推播至前端
let lastHealthSig = '';
let lastAlertsSig = '';
setInterval(() => {
  const { healthMap, healthDetails } = getCameraHealthSnapshots();
  const hSig = JSON.stringify(healthMap);
  if (hSig !== lastHealthSig) {
    lastHealthSig = hSig;
    broadcast('CAMERA_HEALTH_UPDATED', healthMap);
    broadcast('CAMERA_HEALTH_DETAILS_UPDATED', healthDetails);
  }
  const alerts = getCameraAlerts();
  const aSig = JSON.stringify(alerts);
  if (aSig !== lastAlertsSig) {
    lastAlertsSig = aSig;
    broadcast('CAMERA_ALERTS_UPDATED', alerts);
  }
}, 10000);

// ----------------------------------------------------
// 7. 啟動服務與優雅關閉
// ----------------------------------------------------
const localIp = getLocalIp();
syncGo2rtcYaml(cameraRegistry, undefined, { localIp });
supervisor.startGo2rtc();
supervisor.startWatchdog();
if (cameraRegistry.configured) {
  supervisor.startBackgroundSweep();
}

server.listen(PORT, '0.0.0.0', () => {
  Logger.info(`====================================================`);
  Logger.info(`🚀 Campus CCTV Hub 已啟動！`);
  Logger.info(`📺 監視器大屏：http://${localIp}:${PORT}/`);
  Logger.info(`🛠️ 主機設定精靈：http://${localIp}:${PORT}/setup.html`);
  Logger.info(`🩺 系統健康檢查：http://${localIp}:${PORT}/health`);
  Logger.info(`====================================================`);
});

function gracefulShutdown(signal) {
  Logger.info(`[Server] 收到 ${signal}，正在優雅關閉...`);
  try {
    wss.clients.forEach((c) => c.close());
    go2rtcWsProxy.clients.forEach((c) => c.close());
  } catch (_) {}
  try { supervisor.shutdown(); } catch (_) {}
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 4000).unref();
}

process.on('SIGINT', () => gracefulShutdown('SIGINT'));
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));

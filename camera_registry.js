/**
 * Campus CCTV Hub - 監視器單一真相註冊表、標準 RTSP URI 範本與 go2rtc.yaml 同步引擎
 */

const fs = require('fs');
const path = require('path');
const Logger = require('./logger');

const DATA_DIR = path.join(__dirname, 'data');
const MASTER_FILE = path.join(DATA_DIR, 'cameras_master.json');
const GO2RTC_YAML_FILE = path.join(__dirname, 'go2rtc.yaml');

/**
 * 常見標準 NVR / IP Camera RTSP URI 路徑規格範本 (純技術協定分類)
 * 支援佔位符：{account}, {rtspPass}, {ip}, {rtspPort}, {ch}
 */
const VENDOR_PRESETS = {
  profile_chid: {
    key: 'profile_chid',
    name: 'RTSP 格式 A：/chID={ch}&streamType=main',
    rtspTemplate: 'rtsp://{account}:{rtspPass}@{ip}:{rtspPort}/chID={ch}&streamType=main',
    fallbackRtspTemplate: 'rtsp://{account}:{rtspPass}@{ip}:{rtspPort}/chID={ch}&streamType=sub',
    defaultRtspPort: 554,
    defaultWebPort: 80,
    notes: '查詢參數格式：streamType=main 為主碼流，streamType=sub 為備援子碼流'
  },
  profile_deviceid: {
    key: 'profile_deviceid',
    name: 'RTSP 格式 B：/Streaming?deviceid={ch}&streamid=1',
    rtspTemplate: 'rtsp://{account}:{rtspPass}@{ip}:{rtspPort}/Streaming?deviceid={ch}&streamid=1',
    fallbackRtspTemplate: 'rtsp://{account}:{rtspPass}@{ip}:{rtspPort}/Streaming?deviceid={ch}&streamid=2',
    defaultRtspPort: 554,
    defaultWebPort: 80,
    notes: '裝置編號格式：streamid=1 為主碼流，streamid=2 為備援子碼流'
  },
  profile_channels: {
    key: 'profile_channels',
    name: 'RTSP 格式 C：/Streaming/Channels/{ch}01',
    rtspTemplate: 'rtsp://{account}:{rtspPass}@{ip}:{rtspPort}/Streaming/Channels/{ch}01',
    fallbackRtspTemplate: 'rtsp://{account}:{rtspPass}@{ip}:{rtspPort}/Streaming/Channels/{ch}02',
    defaultRtspPort: 554,
    defaultWebPort: 80,
    notes: 'ISAPI 頻道編號格式：{ch}01 為主碼流、{ch}02 為備援子碼流'
  },
  profile_realmonitor: {
    key: 'profile_realmonitor',
    name: 'RTSP 格式 D：/cam/realmonitor?channel={ch}&subtype=0',
    rtspTemplate: 'rtsp://{account}:{rtspPass}@{ip}:{rtspPort}/cam/realmonitor?channel={ch}&subtype=0',
    fallbackRtspTemplate: 'rtsp://{account}:{rtspPass}@{ip}:{rtspPort}/cam/realmonitor?channel={ch}&subtype=1',
    defaultRtspPort: 554,
    defaultWebPort: 80,
    notes: 'realmonitor 路徑格式：subtype=0 為主碼流、subtype=1 為備援子碼流'
  },
  profile_sdp_query: {
    key: 'profile_sdp_query',
    name: 'RTSP 格式 E：/user=...&channel={ch}&stream=0.sdp',
    rtspTemplate: 'rtsp://{ip}:{rtspPort}/user={account}&password={rtspPass}&channel={ch}&stream=0.sdp',
    fallbackRtspTemplate: 'rtsp://{ip}:{rtspPort}/user={account}&password={rtspPass}&channel={ch}&stream=1.sdp',
    defaultRtspPort: 554,
    defaultWebPort: 80,
    notes: '查詢憑證格式：stream=0.sdp 為主碼流、stream=1.sdp 為備援子碼流'
  },
  custom: {
    key: 'custom',
    name: '自訂 RTSP URI 範本 (Custom)',
    rtspTemplate: 'rtsp://{account}:{rtspPass}@{ip}:{rtspPort}/stream{ch}',
    fallbackRtspTemplate: '',
    defaultRtspPort: 554,
    defaultWebPort: 80,
    notes: '可自由填寫任意 RTSP URI，支援 {account} {rtspPass} {ip} {rtspPort} {ch} 佔位符'
  }
};

function stripControlChars(str) {
  return String(str ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
}

function isValidHost(host) {
  if (typeof host !== 'string') return false;
  const h = host.trim();
  if (!h || h.length > 253) return false;
  if (h.includes('..')) return false;
  return /^[a-zA-Z0-9](?:[a-zA-Z0-9.-]*[a-zA-Z0-9])?$/.test(h);
}

function isValidRtspTemplate(template) {
  if (typeof template !== 'string') return false;
  const t = template.trim();
  if (!t || /[\u0000-\u001f\u007f]/.test(t)) return false;
  return /^rtsps?:\/\//i.test(t);
}

function isSafeRtspUrl(url) {
  return isValidRtspTemplate(url);
}

function formatTemplate(template, vars) {
  if (!template) return '';
  return template.replace(/\{(\w+)\}/g, (_, k) => (vars[k] !== undefined ? String(vars[k]) : ''));
}

function getDefaultEmptyMaster() {
  return {
    version: 1,
    site: {
      name: '校園監視器整合大屏',
      subtitle: 'Campus CCTV Hub'
    },
    go2rtc: {
      apiListen: '127.0.0.1:1984',
      apiOrigin: '*',
      rtspListen: '127.0.0.1:8554',
      webrtcListen: ':8555'
    },
    systems: []
  };
}

function loadMasterRaw(filePath = MASTER_FILE) {
  if (!fs.existsSync(filePath)) {
    return getDefaultEmptyMaster();
  }
  try {
    const raw = fs.readFileSync(filePath, 'utf-8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return getDefaultEmptyMaster();
    return {
      ...getDefaultEmptyMaster(),
      ...parsed,
      site: {
        ...getDefaultEmptyMaster().site,
        ...(parsed.site || {})
      },
      go2rtc: {
        ...getDefaultEmptyMaster().go2rtc,
        ...(parsed.go2rtc || {})
      },
      systems: Array.isArray(parsed.systems) ? parsed.systems : []
    };
  } catch (err) {
    Logger.warn(`[CameraRegistry] 讀取 ${path.basename(filePath)} 失敗，改用空白初始設定: ${err.message}`);
    return getDefaultEmptyMaster();
  }
}

function sanitizeSystemsInput(rawSystems = []) {
  const usedIds = new Set();
  const usedPrefixes = new Set();
  const clean = [];

  if (!Array.isArray(rawSystems)) return clean;

  rawSystems.forEach((sys, index) => {
    if (!sys || typeof sys !== 'object') return;
    const ip = String(sys.ip || '').trim();
    if (!ip) return;
    if (!isValidHost(ip)) {
      throw new Error(`主機位址格式無效: ${stripControlChars(ip).slice(0, 40)}（僅允許 IPv4 或主機名稱字元）`);
    }

    const rawId = String(sys.id || `sys_${index + 1}`).toLowerCase().replace(/[^a-z0-9_]/g, '');
    let id = rawId || `sys_${index + 1}`;
    while (usedIds.has(id)) id = `${id}_${index + 1}`;
    usedIds.add(id);

    const rawPrefix = String(sys.prefix || id.replace(/^sys_/, '') || `s${index + 1}`)
      .toLowerCase()
      .replace(/[^a-z0-9]/g, '')
      .slice(0, 8);
    let prefix = rawPrefix || `s${index + 1}`;
    while (usedPrefixes.has(prefix)) prefix = `${prefix}${index + 1}`;
    usedPrefixes.add(prefix);

    const vendorKey = VENDOR_PRESETS[sys.vendorKey] ? sys.vendorKey : 'custom';
    const preset = VENDOR_PRESETS[vendorKey];
    const rtspTemplate = String(sys.rtspTemplate || preset.rtspTemplate).trim();
    if (!isValidRtspTemplate(rtspTemplate)) {
      throw new Error(`主碼流範本必須以 rtsp:// 或 rtsps:// 開頭且不可含控制字元`);
    }
    const fallbackRtspTemplate = String(
      sys.fallbackRtspTemplate !== undefined ? sys.fallbackRtspTemplate : preset.fallbackRtspTemplate
    ).trim();
    if (fallbackRtspTemplate && !isValidRtspTemplate(fallbackRtspTemplate)) {
      throw new Error(`備援碼流範本必須以 rtsp:// 或 rtsps:// 開頭且不可含控制字元`);
    }

    const channelsCount = Math.min(64, Math.max(1, parseInt(sys.channelsCount, 10) || 4));
    const rtspPort = Math.min(65535, Math.max(1, parseInt(sys.rtspPort, 10) || 554));
    const webPort = Math.min(65535, Math.max(1, parseInt(sys.webPort, 10) || 80));

    const name = stripControlChars(sys.name || `主機 ${index + 1} (${ip})`).slice(0, 60);
    const shortName = stripControlChars(sys.shortName || name.split('：').pop() || name).slice(0, 20);
    const defaultNames = {};
    if (sys.defaultNames && typeof sys.defaultNames === 'object') {
      for (const [k, v] of Object.entries(sys.defaultNames)) {
        if (/^\d+$/.test(k) && typeof v === 'string') {
          const cleanName = stripControlChars(v).slice(0, 40);
          if (cleanName) defaultNames[k] = cleanName;
        }
      }
    }

    clean.push({
      id,
      prefix,
      code: stripControlChars(sys.code || `主機 ${String.fromCharCode(65 + (index % 26))}`).slice(0, 20),
      name,
      shortName,
      location: stripControlChars(sys.location || '').slice(0, 80),
      ip,
      webPort,
      rtspPort,
      account: stripControlChars(sys.account || 'admin').slice(0, 64),
      rtspPass: String(sys.rtspPass || '').replace(/[\u0000-\u001f\u007f]+/g, '').slice(0, 128),
      vendorKey,
      vendor: stripControlChars(sys.vendor || preset.name).slice(0, 60),
      channelsCount,
      rtspTemplate,
      fallbackRtspTemplate,
      defaultNames,
      guide: (sys.guide && typeof sys.guide === 'object') ? sys.guide : {}
    });
  });

  return clean;
}

function loadCameraRegistry(filePath = MASTER_FILE) {
  const master = loadMasterRaw(filePath);
  const channelById = new Map();
  const allowedStreamNames = new Set();

  const systems = (master.systems || []).map((sys) => {
    const channels = [];
    const defaultNames = sys.defaultNames || {};
    const count = Math.min(64, Math.max(0, Number(sys.channelsCount) || 0));

    for (let ch = 1; ch <= count; ch++) {
      const id = `${sys.prefix}_${ch}`;
      const streamName = `cam_${id}`;
      const vars = {
        account: encodeURIComponent(sys.account || 'admin'),
        rtspPass: encodeURIComponent(sys.rtspPass || ''),
        ip: sys.ip,
        rtspPort: sys.rtspPort || 554,
        ch
      };
      // 若帳密不含特殊字元保持原樣 (相容不支援 percent-encoding 的舊版 NVR)
      const rawVars = {
        account: sys.account || 'admin',
        rtspPass: sys.rtspPass || '',
        ip: sys.ip,
        rtspPort: sys.rtspPort || 554,
        ch
      };
      const useVars = /[@:/?#]/.test(`${rawVars.account}${rawVars.rtspPass}`) ? vars : rawVars;

      let rtsp = formatTemplate(sys.rtspTemplate, useVars);
      let fallbackRtsp = sys.fallbackRtspTemplate
        ? formatTemplate(sys.fallbackRtspTemplate, useVars)
        : '';

      if (!isSafeRtspUrl(rtsp)) {
        Logger.warn(`[CameraRegistry] 略過不安全的串流位址 (${streamName}): 僅允許 rtsp:// 或 rtsps://`);
        rtsp = '';
      }
      if (fallbackRtsp && !isSafeRtspUrl(fallbackRtsp)) {
        Logger.warn(`[CameraRegistry] 略過不安全的備援串流位址 (${streamName}): 僅允許 rtsp:// 或 rtsps://`);
        fallbackRtsp = '';
      }

      const maskedRtsp = formatTemplate(sys.rtspTemplate, {
        ...rawVars,
        rtspPass: '<密碼>'
      });

      const channelObj = {
        id,
        chNum: ch,
        name: defaultNames[String(ch)] || `${sys.shortName || '鏡頭'} ${ch}`,
        rtsp,
        fallbackRtsp,
        maskedRtsp,
        streamName
      };
      channels.push(channelObj);
      channelById.set(id, { ...channelObj, sysId: sys.id, sysName: sys.name, hostIp: sys.ip });
      allowedStreamNames.add(streamName);
    }

    return {
      id: sys.id,
      prefix: sys.prefix,
      code: sys.code || sys.name,
      name: sys.name,
      shortName: sys.shortName || sys.name,
      location: sys.location || '',
      ip: sys.ip,
      webPort: sys.webPort || 80,
      rtspPort: sys.rtspPort || 554,
      account: sys.account || 'admin',
      vendorKey: sys.vendorKey || 'custom',
      vendor: sys.vendor || '',
      channelsCount: count,
      channels,
      guide: sys.guide || {}
    };
  });

  const guides = {};
  systems.forEach((sys) => {
    const g = sys.guide || {};
    guides[sys.id] = {
      id: sys.id,
      code: sys.code,
      name: g.name || `${sys.name} (${sys.channelsCount}路)`,
      shortName: sys.shortName,
      ip: sys.ip,
      webPort: sys.webPort,
      rtspPort: sys.rtspPort,
      vendor: sys.vendor,
      account: sys.account,
      channelsCount: sys.channelsCount,
      location: sys.location,
      pcMethod: g.pcMethod || `瀏覽器開啟 http://${sys.ip}${sys.webPort && sys.webPort !== 80 ? ':' + sys.webPort : ''}`,
      notes: g.notes || '24H 即時監控串流中'
    };
  });

  return {
    master,
    site: master.site || getDefaultEmptyMaster().site,
    go2rtcConfig: master.go2rtc || getDefaultEmptyMaster().go2rtc,
    systems,
    channelById,
    allowedStreamNames,
    guides,
    configured: systems.length > 0
  };
}

function isValidLanIpv4(ip) {
  if (!ip || typeof ip !== 'string') return false;
  if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) return false;
  if (ip.startsWith('127.') || ip.startsWith('169.254.') || ip === '0.0.0.0') return false;
  return true;
}

function generateGo2rtcYamlContent(registry, options = {}) {
  const cfg = registry.go2rtcConfig || {};
  const webrtcListen = String(cfg.webrtcListen || ':8555').replace(/[\u0000-\u001f\u007f]+/g, '');
  const webrtcPort = webrtcListen.replace(/^.*:/, '') || '8555';
  const localIp = options.localIp || '';

  const lines = [
    '# Campus CCTV Hub - go2rtc 串流設定 (由 data/cameras_master.json 自動生成，請勿手動提交至 Git)',
    '# 安全設計：API 與 RTSP 僅綁定 127.0.0.1，所有外部瀏覽器連線皆由 server.js 白名單代理',
    'api:',
    `  listen: ${JSON.stringify(String(cfg.apiListen || '127.0.0.1:1984'))}`,
    `  origin: ${JSON.stringify(String(cfg.apiOrigin || '*'))}`,
    '',
    'rtsp:',
    `  listen: ${JSON.stringify(String(cfg.rtspListen || '127.0.0.1:8554'))}`,
    '',
    'webrtc:',
    `  listen: ${JSON.stringify(webrtcListen)}`
  ];

  if (isValidLanIpv4(localIp)) {
    lines.push('  candidates:');
    lines.push(`    - ${JSON.stringify(`${localIp}:${webrtcPort}`)}`);
    lines.push(`    - ${JSON.stringify(`127.0.0.1:${webrtcPort}`)}`);
  }

  lines.push('');
  lines.push('streams:');

  if (!registry.systems || registry.systems.length === 0) {
    lines.push('  # 尚未設定錄影主機，請開啟 http://127.0.0.1:3000/setup.html 新增校內 NVR 主機 IP');
  } else {
    for (const sys of registry.systems) {
      const safeName = stripControlChars(sys.name);
      const safeIp = stripControlChars(sys.ip);
      const safeVendor = stripControlChars(sys.vendor);
      lines.push(`  # ${safeName} (${safeIp} / ${safeVendor} / ${sys.channelsCount}路)`);
      for (const ch of sys.channels) {
        if (!/^[a-zA-Z0-9_]+$/.test(ch.streamName)) continue;
        if (!isSafeRtspUrl(ch.rtsp)) continue;
        lines.push(`  ${ch.streamName}: ${JSON.stringify(ch.rtsp)}`);
      }
      lines.push('');
    }
  }

  return lines.join('\n');
}

function syncGo2rtcYaml(registry, yamlPath = GO2RTC_YAML_FILE, options = {}) {
  const nextContent = generateGo2rtcYamlContent(registry, options);
  let prevContent = '';
  try {
    if (fs.existsSync(yamlPath)) {
      prevContent = fs.readFileSync(yamlPath, 'utf-8');
    }
  } catch (_) {}

  if (prevContent !== nextContent) {
    const tmpPath = `${yamlPath}.${process.pid}.${Date.now()}.tmp`;
    try {
      fs.writeFileSync(tmpPath, nextContent, 'utf-8');
      try {
        fs.renameSync(tmpPath, yamlPath);
      } catch (_) {
        fs.writeFileSync(yamlPath, nextContent, 'utf-8');
        try { fs.unlinkSync(tmpPath); } catch (_) {}
      }
      Logger.info(`[CameraRegistry] 已自動同步 go2rtc.yaml (共 ${registry.channelById.size} 路)`);
    } catch (err) {
      Logger.error(`[CameraRegistry] 同步 go2rtc.yaml 失敗: ${err.message}`);
      try { fs.unlinkSync(tmpPath); } catch (_) {}
    }
  }
}

module.exports = {
  MASTER_FILE,
  GO2RTC_YAML_FILE,
  VENDOR_PRESETS,
  stripControlChars,
  isValidHost,
  isValidRtspTemplate,
  isSafeRtspUrl,
  formatTemplate,
  getDefaultEmptyMaster,
  loadMasterRaw,
  sanitizeSystemsInput,
  loadCameraRegistry,
  generateGo2rtcYamlContent,
  syncGo2rtcYaml
};

/**
 * Campus CCTV Hub - RTSP 連線與串流路徑格式自動探測工具
 * 用於網頁設定精靈「一鍵測試連線」及 CLI / AI Agent 自動偵測校內 NVR RTSP 路徑與編碼
 */

const net = require('net');
const crypto = require('crypto');
const { VENDOR_PRESETS, formatTemplate } = require('./camera_registry');

function parseRtspUrl(rawUrl) {
  const s = String(rawUrl || '');
  if (/[\u0000-\u001f\u007f]/.test(s)) return null;
  const m = s.match(/^rtsp:\/\/(?:([^:@\/]+)(?::([^@\/]*))?@)?([^:\/]+)(?::(\d+))?(\/.*)?$/i);
  if (!m) return null;
  return {
    user: m[1] ? decodeURIComponent(m[1]) : '',
    pass: m[2] !== undefined ? decodeURIComponent(m[2]) : '',
    host: m[3],
    port: m[4] ? parseInt(m[4], 10) : 554,
    path: m[5] || '/'
  };
}

function buildAuthHeader(wwwAuth, method, uri, user, pass) {
  if (!user && !pass) return '';
  if (/Digest/i.test(wwwAuth)) {
    const realm = (wwwAuth.match(/realm="([^"]+)"/i) || [])[1] || '';
    const nonce = (wwwAuth.match(/nonce="([^"]+)"/i) || [])[1] || '';
    const ha1 = crypto.createHash('md5').update(`${user}:${realm}:${pass}`).digest('hex');
    const ha2 = crypto.createHash('md5').update(`${method}:${uri}`).digest('hex');
    const resp = crypto.createHash('md5').update(`${ha1}:${nonce}:${ha2}`).digest('hex');
    return `Digest username="${user}", realm="${realm}", nonce="${nonce}", uri="${uri}", response="${resp}"`;
  }
  if (/Basic/i.test(wwwAuth)) {
    return 'Basic ' + Buffer.from(`${user}:${pass}`).toString('base64');
  }
  return '';
}

/**
 * 探測單一 RTSP URL 是否可連通並解析 SDP 編碼資訊
 */
function probeRtspUrl(rawUrl, options = {}) {
  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : 4000;
  if (/^rtsps:\/\//i.test(String(rawUrl || '').trim())) {
    return Promise.resolve({ ok: false, error: '內建探測工具目前僅支援 rtsp://，rtsps:// 可直接儲存交由 go2rtc 連線', latencyMs: 0 });
  }
  const parsed = parseRtspUrl(rawUrl);
  if (!parsed) {
    return Promise.resolve({ ok: false, error: '無效的 RTSP URL 格式', latencyMs: 0 });
  }

  const cleanUrl = `rtsp://${parsed.host}:${parsed.port}${parsed.path}`;
  const startedAt = Date.now();

  return new Promise((resolve) => {
    let settled = false;
    const finish = (res) => {
      if (settled) return;
      settled = true;
      try { sock.destroy(); } catch (_) {}
      resolve({ ...res, latencyMs: Date.now() - startedAt });
    };

    const sock = net.createConnection({ host: parsed.host, port: parsed.port });
    sock.setTimeout(timeoutMs);

    let buf = '';
    let step = 1;

    sock.on('connect', () => {
      sock.write(`DESCRIBE ${cleanUrl} RTSP/1.0\r\nCSeq: 1\r\nUser-Agent: Campus-CCTV-Hub/1.0\r\nAccept: application/sdp\r\n\r\n`);
    });

    sock.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const headerEnd = buf.indexOf('\r\n\r\n');
      if (headerEnd < 0) return;

      const headerPart = buf.slice(0, headerEnd);
      const statusLine = headerPart.split('\r\n')[0] || '';
      const statusMatch = statusLine.match(/RTSP\/\d\.\d\s+(\d+)/i);
      const statusCode = statusMatch ? parseInt(statusMatch[1], 10) : 0;
      const serverHdr = ((headerPart.match(/Server:\s*([^\r\n]+)/i) || [])[1] || '').trim();

      if (step === 1 && statusCode === 401) {
        const wwwAuth = (headerPart.match(/WWW-Authenticate:\s*([^\r\n]+)/i) || [])[1] || '';
        const auth = buildAuthHeader(wwwAuth, 'DESCRIBE', cleanUrl, parsed.user, parsed.pass);
        if (!auth) {
          return finish({ ok: false, statusCode: 401, server: serverHdr, error: '需要帳密認證 (401 Unauthorized)' });
        }
        buf = '';
        step = 2;
        sock.write(
          `DESCRIBE ${cleanUrl} RTSP/1.0\r\nCSeq: 2\r\nUser-Agent: Campus-CCTV-Hub/1.0\r\n` +
          `Accept: application/sdp\r\nAuthorization: ${auth}\r\n\r\n`
        );
        return;
      }

      const clMatch = headerPart.match(/Content-Length:\s*(\d+)/i);
      const bodyLen = clMatch ? parseInt(clMatch[1], 10) : 0;
      const body = buf.slice(headerEnd + 4);
      if (body.length < bodyLen && bodyLen < 65536) return;

      if (statusCode === 200) {
        const codecMatch = body.match(/a=rtpmap:\d+\s+(H265|HEVC|H264|AVC|MP4V-ES|JPEG)\//i);
        const codec = codecMatch ? codecMatch[1].toUpperCase() : 'UNKNOWN';
        const hasVideo = /m=video/i.test(body);
        return finish({
          ok: true,
          statusCode: 200,
          codec,
          hasVideo,
          server: serverHdr,
          error: null
        });
      }

      if (statusCode === 401) {
        return finish({ ok: false, statusCode: 401, server: serverHdr, error: '帳號或密碼錯誤 (401)' });
      }
      if (statusCode === 404) {
        return finish({ ok: false, statusCode: 404, server: serverHdr, error: '找不到此 RTSP 路徑或頻道 (404)' });
      }
      return finish({ ok: false, statusCode, server: serverHdr, error: statusLine || '非預期的 RTSP 回應' });
    });

    sock.on('timeout', () => {
      finish({ ok: false, statusCode: 0, error: `連線逾時 (${timeoutMs}ms)，請檢查 IP 與 Port ${parsed.port}` });
    });

    sock.on('error', (err) => {
      finish({ ok: false, statusCode: 0, error: `無法連線: ${err.code || err.message}` });
    });
  });
}

/**
 * 自動探測指定 IP 符合哪種標準 RTSP 路徑範本
 */
async function autoDetectVendor({ ip, rtspPort = 554, account = 'admin', rtspPass = '', ch = 1, timeoutMs = 3500 }) {
  const candidates = ['profile_chid', 'profile_deviceid', 'profile_channels', 'profile_realmonitor', 'profile_sdp_query'];
  const results = await Promise.all(
    candidates.map(async (key) => {
      const preset = VENDOR_PRESETS[key];
      const url = formatTemplate(preset.rtspTemplate, {
        account,
        rtspPass,
        ip,
        rtspPort,
        ch
      });
      const res = await probeRtspUrl(url, { timeoutMs });
      return {
        vendorKey: key,
        vendorName: preset.name,
        rtspTemplate: preset.rtspTemplate,
        fallbackRtspTemplate: preset.fallbackRtspTemplate,
        ...res
      };
    })
  );

  const matched = results.find((r) => r.ok && r.hasVideo) || results.find((r) => r.ok) || null;
  return {
    matched,
    results
  };
}

module.exports = {
  probeRtspUrl,
  autoDetectVendor
};

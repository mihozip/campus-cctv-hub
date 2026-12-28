/**
 * Campus CCTV Hub - 24/7 高可靠日誌與輪轉模組 (Rotating Logger)
 * 支援：
 * 1. 認證與敏感資訊遮罩 (遮蔽 RTSP 密碼、Token)
 * 2. 日誌檔容量自動輪轉 (Log Rotation, 預設 10MB 單檔)
 * 3. 歷史保留天數/份數控制 (預設保留 7~14 天)
 * 4. 磁碟佔用保護
 */

const fs = require('fs');
const path = require('path');

const LOGS_DIR = path.join(__dirname, 'logs');
if (!fs.existsSync(LOGS_DIR)) {
  fs.mkdirSync(LOGS_DIR, { recursive: true });
}

const MAX_FILE_SIZE = 10 * 1024 * 1024; // 10 MB
const MAX_BACKUP_FILES = 7; // 保留 7 份備份 (約 7~14 天)

// 敏感資訊遮罩正則表達式
const SENSITIVE_PATTERNS = [
  // 遮蔽 RTSP 帳密 rtsp://user:pass@host -> rtsp://user:***@host
  /(rtsp:\/\/[^:]+:)([^@]+)(@)/gi,
  // 遮蔽 HTTP 帳密
  /(https?:\/\/[^:]+:)([^@]+)(@)/gi,
  // 遮蔽 query 中的 password 或 token
  /([?&](?:password|pass|token|secret|auth)=)([^&]+)/gi
];

function sanitize(message) {
  if (typeof message !== 'string') {
    try {
      message = JSON.stringify(message);
    } catch {
      message = String(message);
    }
  }
  let sanitized = message;
  for (const pattern of SENSITIVE_PATTERNS) {
    sanitized = sanitized.replace(pattern, (match, p1, p2, p3) => {
      return p3 ? `${p1}***${p3}` : `${p1}***`;
    });
  }
  return sanitized;
}

function rotateFileIfNeeded(filePath) {
  try {
    if (!fs.existsSync(filePath)) return;
    const stats = fs.statSync(filePath);
    if (stats.size < MAX_FILE_SIZE) return;

    // 輪轉: file.6 -> file.7, ..., file -> file.1
    for (let i = MAX_BACKUP_FILES - 1; i >= 1; i--) {
      const src = `${filePath}.${i}`;
      const dst = `${filePath}.${i + 1}`;
      if (fs.existsSync(src)) {
        if (i === MAX_BACKUP_FILES - 1 && fs.existsSync(dst)) {
          fs.unlinkSync(dst);
        }
        fs.renameSync(src, dst);
      }
    }
    const firstBackup = `${filePath}.1`;
    if (fs.existsSync(firstBackup)) {
      fs.unlinkSync(firstBackup);
    }
    fs.renameSync(filePath, firstBackup);
  } catch (err) {
    console.error('日誌輪轉失敗:', err.message);
  }
}

function appendLog(filename, level, message, meta = null) {
  const now = new Date().toISOString();
  const safeMsg = sanitize(message);
  let line = `[${now}] [${level}] ${safeMsg}`;
  if (meta) {
    try {
      line += ` | ${sanitize(JSON.stringify(meta))}`;
    } catch {
      line += ` | [unserializable meta]`;
    }
  }
  line += '\n';

  const filePath = path.join(LOGS_DIR, filename);
  try {
    rotateFileIfNeeded(filePath);
    fs.appendFileSync(filePath, line, 'utf-8');
  } catch (err) {
    console.error(`寫入日誌檔 ${filename} 失敗:`, err.message);
  }

  return line.trim();
}

const Logger = {
  info(msg, meta) {
    const line = appendLog('app.log', 'INFO', msg, meta);
    console.log(line);
  },
  warn(msg, meta) {
    const line = appendLog('app.log', 'WARN', msg, meta);
    console.warn(line);
  },
  error(msg, meta) {
    const line = appendLog('app.log', 'ERROR', msg, meta);
    console.error(line);
  },
  diagnostic(data) {
    appendLog('diagnostics.log', 'DIAG', typeof data === 'string' ? data : JSON.stringify(data));
  },
  sanitize,
  LOGS_DIR
};

module.exports = Logger;

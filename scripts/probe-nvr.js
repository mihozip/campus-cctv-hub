#!/usr/bin/env node
/**
 * Campus CCTV Hub - NVR RTSP 路徑格式與連線自動探測 CLI (供管理員或 AI Agent 自動部署使用)
 *
 * 範例：
 *   node scripts/probe-nvr.js --ip 192.168.1.100 --user admin --pass YOUR_PASSWORD
 *   node scripts/probe-nvr.js --ip 192.168.1.100 --user admin --pass YOUR_PASSWORD --port 554 --ch 1 --json
 */

const { autoDetectVendor, probeRtspUrl } = require('../rtsp_probe');

function parseArgs(argv) {
  const out = { ip: '', port: 554, user: 'admin', pass: '', ch: 1, url: '', json: false };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--ip') out.ip = argv[++i] || '';
    else if (a === '--port') out.port = parseInt(argv[++i], 10) || 554;
    else if (a === '--user') out.user = argv[++i] || 'admin';
    else if (a === '--pass') out.pass = argv[++i] || '';
    else if (a === '--ch') out.ch = parseInt(argv[++i], 10) || 1;
    else if (a === '--url') out.url = argv[++i] || '';
    else if (a === '--json') out.json = true;
  }
  return out;
}

(async () => {
  const args = parseArgs(process.argv);

  if (args.url) {
    const res = await probeRtspUrl(args.url, { timeoutMs: 4500 });
    if (args.json) {
      console.log(JSON.stringify(res, null, 2));
    } else if (res.ok) {
      console.log(`✅ 連線成功 | 編碼: ${res.codec} | Server: ${res.server || '-'} | 延遲: ${res.latencyMs}ms`);
    } else {
      console.error(`❌ 連線失敗: ${res.error}`);
      process.exit(1);
    }
    return;
  }

  if (!args.ip) {
    console.error('用法：node scripts/probe-nvr.js --ip <主機IP> --user <帳號> --pass <密碼> [--port 554] [--ch 1] [--json]');
    process.exit(1);
  }

  const detected = await autoDetectVendor({
    ip: args.ip,
    rtspPort: args.port,
    account: args.user,
    rtspPass: args.pass,
    ch: args.ch
  });

  if (args.json) {
    console.log(JSON.stringify(detected, null, 2));
    process.exit(detected.matched ? 0 : 2);
  }

  console.log(`\n🔍 探測目標：${args.ip}:${args.port} (CH${args.ch})`);
  detected.results.forEach((r) => {
    const mark = r.ok ? '✅' : '❌';
    const detail = r.ok ? `${r.codec} (${r.latencyMs}ms${r.server ? `, ${r.server}` : ''})` : r.error;
    console.log(`  ${mark} [${r.vendorKey}] ${r.vendorName}: ${detail}`);
  });

  if (detected.matched) {
    console.log(`\n🎉 推薦 RTSP 格式範本：${detected.matched.vendorKey} (${detected.matched.vendorName})`);
    console.log(`   主碼流範本：${detected.matched.rtspTemplate}`);
    if (detected.matched.fallbackRtspTemplate) {
      console.log(`   備援子碼流：${detected.matched.fallbackRtspTemplate}`);
    }
  } else {
    console.error('\n⚠️ 無法自動匹配內建路徑格式，請確認 IP/Port/帳號密碼，或改用 --url 測試自訂 RTSP URI。');
    process.exit(2);
  }
})();

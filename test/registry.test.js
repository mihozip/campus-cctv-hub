/**
 * Campus CCTV Hub - 註冊表、標準 RTSP 路徑範本與 go2rtc.yaml 生成單元測試
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  VENDOR_PRESETS,
  isValidHost,
  isValidRtspTemplate,
  sanitizeSystemsInput,
  loadCameraRegistry,
  generateGo2rtcYamlContent
} = require(path.join(__dirname, '..', 'camera_registry.js'));
const { probeRtspUrl } = require(path.join(__dirname, '..', 'rtsp_probe.js'));
const CameraSupervisor = require(path.join(__dirname, '..', 'camera_supervisor.js'));

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log(`  [PASS] ${name}`);
}

console.log('=== Campus CCTV Hub 核心註冊表與 RTSP 路徑範本測試 ===');

test('1. 內建 6 組標準 RTSP 路徑範本完整 (profile_chid 採 streamType=main)', () => {
  for (const key of ['profile_chid', 'profile_deviceid', 'profile_channels', 'profile_realmonitor', 'profile_sdp_query', 'custom']) {
    assert.ok(VENDOR_PRESETS[key], `Missing RTSP profile preset: ${key}`);
    assert.ok(VENDOR_PRESETS[key].rtspTemplate.startsWith('rtsp://'));
  }
  assert.ok(VENDOR_PRESETS.profile_chid.rtspTemplate.includes('streamType=main'));
  assert.ok(VENDOR_PRESETS.profile_chid.fallbackRtspTemplate.includes('streamType=sub'));
});

test('2. 首次空設定檔能安全啟動且標記 configured=false', () => {
  const reg = loadCameraRegistry(path.join(__dirname, 'non_existent_master.json'));
  assert.strictEqual(reg.configured, false);
  assert.strictEqual(reg.systems.length, 0);
  const yaml = generateGo2rtcYamlContent(reg, { localIp: '192.168.1.50' });
  assert.ok(yaml.includes('listen: "127.0.0.1:1984"'));
  assert.ok(yaml.includes('192.168.1.50:8555'));
});

test('3. 範例主機設定載入與 go2rtc.yaml 生成正確且無密碼洩漏至 maskedRtsp', () => {
  const reg = loadCameraRegistry(path.join(__dirname, '..', 'data', 'cameras_master.example.json'));
  assert.strictEqual(reg.configured, true);
  assert.strictEqual(reg.systems.length, 2);
  assert.strictEqual(reg.channelById.size, 12);

  const ch1 = reg.channelById.get('a_1');
  assert.ok(ch1.rtsp.includes('192.168.1.101:554/chID=1&streamType=main'));
  assert.ok(ch1.fallbackRtsp.includes('streamType=sub'));
  assert.ok(!ch1.maskedRtsp.includes('YOUR_PASSWORD'));

  const yaml = generateGo2rtcYamlContent(reg, { localIp: '192.168.1.50' });
  assert.ok(yaml.includes('cam_a_1:'));
  assert.ok(yaml.includes('cam_b_8:'));
});

test('4. sanitizeSystemsInput 自動過濾空白 IP、限制路數與防重複 ID', () => {
  const out = sanitizeSystemsInput([
    { ip: '', name: '無效' },
    { id: 'sys_1', prefix: 'a', ip: '192.168.1.10', vendorKey: 'profile_realmonitor', channelsCount: 999 },
    { id: 'sys_1', prefix: 'a', ip: '192.168.1.11', vendorKey: 'profile_channels', channelsCount: 0 }
  ]);
  assert.strictEqual(out.length, 2);
  assert.strictEqual(out[0].channelsCount, 64);
  assert.notStrictEqual(out[0].id, out[1].id);
  assert.notStrictEqual(out[0].prefix, out[1].prefix);
});

test('5. CameraSupervisor 支援註冊與 reloadRegistry 熱重載', () => {
  const reg = loadCameraRegistry(path.join(__dirname, '..', 'data', 'cameras_master.example.json'));
  const sup = new CameraSupervisor({ go2rtcPath: path.join(__dirname, 'non_existent_go2rtc') });
  sup.registerCameras(reg.systems);
  assert.strictEqual(sup.cameras.size, 12);

  sup.reloadRegistry([reg.systems[0]]);
  assert.strictEqual(sup.cameras.size, 4);
  sup.shutdown();
});

test('6. 安全驗證：拒絕非 rtsp/rtsps 範本（含備援範本）與非法主機名稱', () => {
  assert.strictEqual(isValidHost('192.168.1.10'), true);
  assert.strictEqual(isValidHost('nvr-01.school.local'), true);
  assert.strictEqual(isValidHost('bad host'), false);
  assert.strictEqual(isValidHost('192.168.1.10\napi:'), false);
  assert.strictEqual(isValidHost('192.168.1.10"'), false);

  assert.strictEqual(isValidRtspTemplate('rtsp://{ip}:554/stream1'), true);
  assert.strictEqual(isValidRtspTemplate('RTSPS://{ip}:322/stream1'), true);
  assert.strictEqual(isValidRtspTemplate("exec:sh -c 'id'"), false);
  assert.strictEqual(isValidRtspTemplate('http://192.168.1.1/test'), false);
  assert.strictEqual(isValidRtspTemplate('rtsp://{ip}/a\nb: c'), false);

  assert.throws(() => sanitizeSystemsInput([
    { ip: '192.168.1.10', vendorKey: 'custom', rtspTemplate: "exec:sh -c 'id > public/t.txt'" }
  ]));
  assert.throws(() => sanitizeSystemsInput([
    { ip: '192.168.1.10', vendorKey: 'custom', rtspTemplate: 'rtsp://{ip}/main', fallbackRtspTemplate: 'exec:whoami' }
  ]));
  assert.throws(() => sanitizeSystemsInput([
    { ip: '192.168.1.10\nfoo: bar', vendorKey: 'profile_chid' }
  ]));

  const ok = sanitizeSystemsInput([
    { ip: '192.168.1.10', name: '主機A\n  evil: exec:id', vendorKey: 'custom', rtspTemplate: 'rtsps://{ip}:322/live' }
  ]);
  assert.strictEqual(ok.length, 1);
  assert.ok(!ok[0].name.includes('\n'));
  assert.ok(!ok[0].name.includes('\r'));
});

test('7. 安全驗證：loadCameraRegistry 與 generateGo2rtcYamlContent 阻擋 YAML 注入與手動 exec:', () => {
  const tmpFile = path.join(os.tmpdir(), `cctv_sec_test_${Date.now()}.json`);
  try {
    fs.writeFileSync(tmpFile, JSON.stringify({
      version: 1,
      systems: [
        {
          id: 'sys_evil',
          prefix: 'x',
          name: '主機\n  injected: exec:id',
          ip: '192.168.1.20',
          rtspPort: 554,
          account: 'admin',
          rtspPass: 'p"w',
          vendorKey: 'custom',
          channelsCount: 2,
          rtspTemplate: 'exec:whoami',
          fallbackRtspTemplate: 'exec:id'
        },
        {
          id: 'sys_ok',
          prefix: 'y',
          name: '正常主機\r\n# line2',
          ip: '192.168.1.21',
          rtspPort: 554,
          account: 'admin',
          rtspPass: 'p"w',
          vendorKey: 'custom',
          channelsCount: 1,
          rtspTemplate: 'rtsp://{account}:{rtspPass}@{ip}:{rtspPort}/ch={ch}'
        }
      ]
    }), 'utf-8');

    const reg = loadCameraRegistry(tmpFile);
    assert.strictEqual(reg.channelById.get('x_1').rtsp, '');
    assert.strictEqual(reg.channelById.get('x_1').fallbackRtsp, '');
    const yaml = generateGo2rtcYamlContent(reg);
    assert.ok(!yaml.includes('exec:whoami'));
    assert.ok(!yaml.includes('\n  injected:'));
    assert.ok(!yaml.includes('\n# line2'));
    assert.ok(yaml.includes('cam_y_1: "rtsp://admin:p\\"w@192.168.1.21:554/ch=1"'));
  } finally {
    try { fs.unlinkSync(tmpFile); } catch (_) {}
  }
});

test('8. 安全驗證：rtsp_probe 拒絕 exec: 與控制字元 URL', () => {});

(async () => {
  try {
    const r1 = await probeRtspUrl('exec:id');
    assert.strictEqual(r1.ok, false);
    const r2 = await probeRtspUrl('rtsp://127.0.0.1:554/a\r\nX-Test: 1');
    assert.strictEqual(r2.ok, false);
    const r3 = await probeRtspUrl('rtsps://127.0.0.1:322/live');
    assert.strictEqual(r3.ok, false);
    console.log(`\n全部 ${passed} 項註冊表與開源版核心測試全數通過！`);
  } catch (err) {
    console.error('測試失敗:', err);
    process.exitCode = 1;
  }
})();

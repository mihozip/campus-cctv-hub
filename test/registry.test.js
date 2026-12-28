/**
 * Campus CCTV Hub - 註冊表、標準 RTSP 路徑範本與 go2rtc.yaml 生成單元測試
 */
const assert = require('assert');
const path = require('path');
const {
  VENDOR_PRESETS,
  sanitizeSystemsInput,
  loadCameraRegistry,
  generateGo2rtcYamlContent
} = require(path.join(__dirname, '..', 'camera_registry.js'));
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

console.log(`\n全部 ${passed} 項註冊表與開源版核心測試全數通過！`);

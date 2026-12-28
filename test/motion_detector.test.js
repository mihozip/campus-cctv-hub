/**
 * 門口異動偵測 Stage A 演算法 + Stage B 空間/動態融合 單元測試
 * 執行方式：node test/motion_detector.test.js
 */

const assert = require('assert');
const path = require('path');
const { MotionCore } = require(path.join(__dirname, '..', 'public', 'js', 'motion_detector.js'));

const { SAMPLE_W, SAMPLE_H, ROI_COLS, ROI_ROWS, ROI_CELLS } = MotionCore;

function makeRgba(r, g, b) {
  const buf = new Uint8ClampedArray(SAMPLE_W * SAMPLE_H * 4);
  for (let i = 0; i < buf.length; i += 4) {
    buf[i] = r;
    buf[i + 1] = g;
    buf[i + 2] = b;
    buf[i + 3] = 255;
  }
  return buf;
}

function drawRect(buf, x1, y1, x2, y2, r, g, b) {
  for (let y = Math.max(0, y1); y <= Math.min(SAMPLE_H - 1, y2); y++) {
    for (let x = Math.max(0, x1); x <= Math.min(SAMPLE_W - 1, x2); x++) {
      const idx = (y * SAMPLE_W + x) * 4;
      buf[idx] = r;
      buf[idx + 1] = g;
      buf[idx + 2] = b;
    }
  }
}

function makeTopExcludedMask(excludedRows = 3) {
  let s = '';
  for (let gy = 0; gy < ROI_ROWS; gy++) {
    for (let gx = 0; gx < ROI_COLS; gx++) {
      s += gy < excludedRows ? '0' : '1';
    }
  }
  return s;
}

function warmupState(camId, maskStr, baseR = 110, baseG = 115, baseB = 110) {
  const roi = MotionCore.buildRoiPixelMask(maskStr);
  const st = MotionCore.createCameraState(camId, maskStr);
  const bg = makeRgba(baseR, baseG, baseB);
  for (let f = 0; f < 5; f++) {
    const r = MotionCore.analyzeFrame(st, bg, roi.mask, roi.activePixels, MotionCore.SENSITIVITY_MAP.medium);
    assert.strictEqual(r.triggered, false, `Warmup/static frame ${f} should not trigger`);
  }
  return { st, roi, bg };
}

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log(`  [PASS] ${name}`);
}

console.log('=== MotionDetector Stage A + B 融合核心測試 ===');

test('1. 全域均勻亮度跳變 (雲影/曝光) 不應誤報', () => {
  const { st, roi } = warmupState('a_2', '');
  const brighter = makeRgba(165, 170, 165);
  const r1 = MotionCore.analyzeFrame(st, brighter, roi.mask, roi.activePixels, MotionCore.SENSITIVITY_MAP.medium);
  const r2 = MotionCore.analyzeFrame(st, brighter, roi.mask, roi.activePixels, MotionCore.SENSITIVITY_MAP.medium);
  assert.strictEqual(r1.triggered, false);
  assert.strictEqual(r2.triggered, false);
});

test('2. 局部純灰階微弱陰影 (亮度略暗但無色差) 應被抗陰影機制抑制', () => {
  const { st, roi } = warmupState('a_2', '', 130, 130, 130);
  // 局部暗下 30 灰階 (保持 R=G=B 無色差，模擬樹影/雲影)
  const f1 = makeRgba(130, 130, 130);
  drawRect(f1, 20, 18, 35, 32, 100, 100, 100);
  const f2 = makeRgba(130, 130, 130);
  drawRect(f2, 21, 18, 36, 32, 100, 100, 100);

  const r1 = MotionCore.analyzeFrame(st, f1, roi.mask, roi.activePixels, MotionCore.SENSITIVITY_MAP.medium);
  const r2 = MotionCore.analyzeFrame(st, f2, roi.mask, roi.activePixels, MotionCore.SENSITIVITY_MAP.medium);
  assert.strictEqual(r1.triggered, false);
  assert.strictEqual(r2.triggered, false);
});

test('3. 單幀瞬間干擾 (I-frame/閃光) 不應再透過 2.2x 捷徑誤觸', () => {
  const { st, roi, bg } = warmupState('a_2', '');
  const glitch = makeRgba(110, 115, 110);
  // 單幀大面積鮮明紅色方塊 (> 8% 畫面)
  drawRect(glitch, 15, 15, 40, 35, 230, 30, 30);
  const r1 = MotionCore.analyzeFrame(st, glitch, roi.mask, roi.activePixels, MotionCore.SENSITIVITY_MAP.medium);
  assert.strictEqual(r1.triggered, false, 'Single frame spike must NOT bypass streak check');
  // 下一幀恢復正常
  const r2 = MotionCore.analyzeFrame(st, bg, roi.mask, roi.activePixels, MotionCore.SENSITIVITY_MAP.medium);
  assert.strictEqual(r2.triggered, false);
});

test('4. 零散單點雜訊 (雨絲/編碼顆粒) 應被 3×3 平滑與連通區塊過濾', () => {
  const { st, roi } = warmupState('a_3', '');
  const noisy = makeRgba(110, 115, 110);
  // 散布 80 顆不相鄰的孤立亮點
  for (let y = 2; y < SAMPLE_H - 2; y += 4) {
    for (let x = 2; x < SAMPLE_W - 2; x += 6) {
      drawRect(noisy, x, y, x, y, 255, 255, 255);
    }
  }
  const r1 = MotionCore.analyzeFrame(st, noisy, roi.mask, roi.activePixels, MotionCore.SENSITIVITY_MAP.high);
  const r2 = MotionCore.analyzeFrame(st, noisy, roi.mask, roi.activePixels, MotionCore.SENSITIVITY_MAP.high);
  assert.strictEqual(r1.triggered, false);
  assert.strictEqual(r2.triggered, false);
});

test('5. 校外馬路區域 (ROI 排除上方 3 列) 車輛經過不應觸發', () => {
  const maskStr = makeTopExcludedMask(3); // 上方 15px 排除
  const { st, roi } = warmupState('a_1', maskStr);
  const car1 = makeRgba(110, 115, 110);
  drawRect(car1, 10, 2, 35, 13, 240, 240, 240);
  const car2 = makeRgba(110, 115, 110);
  drawRect(car2, 18, 2, 43, 13, 240, 240, 240);

  const r1 = MotionCore.analyzeFrame(st, car1, roi.mask, roi.activePixels, MotionCore.SENSITIVITY_MAP.high);
  const r2 = MotionCore.analyzeFrame(st, car2, roi.mask, roi.activePixels, MotionCore.SENSITIVITY_MAP.high);
  assert.strictEqual(r1.triggered, false);
  assert.strictEqual(r2.triggered, false);
});

test('6. 真實行人連續 2 幀走過警戒區內應準確觸發並產出有效 Blob', () => {
  const maskStr = makeTopExcludedMask(3);
  const { st, roi } = warmupState('a_2', maskStr);

  // 第 1 幀：行人走入紅磚區 (y=22..38)
  const f1 = makeRgba(110, 115, 110);
  drawRect(f1, 32, 22, 39, 38, 220, 60, 80);
  const r1 = MotionCore.analyzeFrame(st, f1, roi.mask, roi.activePixels, MotionCore.SENSITIVITY_MAP.medium);
  assert.strictEqual(r1.triggered, false, 'Frame 1 should arm streak=1');
  assert.ok(r1.blobs.length >= 1, 'Frame 1 should detect person blob');

  // 第 2 幀：行人向前移動 3 像素
  const f2 = makeRgba(110, 115, 110);
  drawRect(f2, 35, 22, 42, 38, 220, 60, 80);
  const r2 = MotionCore.analyzeFrame(st, f2, roi.mask, roi.activePixels, MotionCore.SENSITIVITY_MAP.medium);
  assert.strictEqual(r2.triggered, true, 'Frame 2 continuous tracked blob MUST trigger');
  assert.ok(r2.score > 1.0, 'Score should reflect moving blob ratio');
});

test('7. Stage B ROI 檢查：接受警戒區內行人、拒絕圍牆外馬路車輛', () => {
  const maskStr = makeTopExcludedMask(3); // 上方 3/9 = 33.3% 為排除區

  // 馬路上的汽車 (y: 0.05 ~ 0.28)
  assert.strictEqual(
    MotionCore.isBoxInRoi({ x1: 0.5, y1: 0.05, x2: 0.75, y2: 0.28 }, maskStr),
    false,
    'Car on excluded road should be rejected'
  );

  // 校門內行人，即使頭頂略超出牆線但雙腳站在 ROI 內 (y: 0.28 ~ 0.65)
  assert.strictEqual(
    MotionCore.isBoxInRoi({ x1: 0.4, y1: 0.28, x2: 0.52, y2: 0.65 }, maskStr),
    true,
    'Person standing inside gate ROI should be accepted'
  );
});

test('8. Stage B Motion-Object Fusion：區分「正在走動的人」與「停在門口的靜止機車」', () => {
  const maskStr = makeTopExcludedMask(3);
  const { st, roi } = warmupState('a_2', maskStr);

  // 模擬右下角有人在走動，左上/中左 (x:0.25~0.40, y:0.35~0.55) 停著一台沒動的藍色機車
  const f1 = makeRgba(110, 115, 110);
  drawRect(f1, 50, 24, 58, 40, 220, 50, 70);
  MotionCore.analyzeFrame(st, f1, roi.mask, roi.activePixels, MotionCore.SENSITIVITY_MAP.medium);

  const f2 = makeRgba(110, 115, 110);
  drawRect(f2, 53, 24, 61, 40, 220, 50, 70);
  const r2 = MotionCore.analyzeFrame(st, f2, roi.mask, roi.activePixels, MotionCore.SENSITIVITY_MAP.medium);
  assert.strictEqual(r2.triggered, true);

  // 靜止機車框 (x: 0.25..0.40, y: 0.35..0.55) -> 框內沒有移動前景像素 -> 必須拒絕！
  const parkedMoto = { x1: 0.25, y1: 0.35, x2: 0.40, y2: 0.55 };
  assert.strictEqual(
    MotionCore.isBoxMoving(parkedMoto, r2.cleanFg, r2.blobs),
    false,
    'Parked motorcycle without motion pixels MUST be ignored'
  );

  // 走動行人框 (x: 0.64..0.78, y: 0.50..0.90) -> 框內有明確移動像素 -> 必須通過！
  const walkingPerson = { x1: 0.64, y1: 0.50, x2: 0.78, y2: 0.90 };
  assert.strictEqual(
    MotionCore.isBoxMoving(walkingPerson, r2.cleanFg, r2.blobs),
    true,
    'Walking person overlapping cleanFg MUST pass'
  );
});

test('9. 中文 AI 摘要格式化正確', () => {
  const summary = MotionCore.summarizeDetections([
    { label: 'person' },
    { label: 'person' },
    { label: 'motorcycle' }
  ]);
  assert.strictEqual(summary, '🚶 2人・🛵 1機車');
});

console.log(`\n全部 ${passed} 項演算法與融合測試全數通過！`);

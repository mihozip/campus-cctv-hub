/**
 * Campus CCTV Hub - 兩階段精準門口異動偵測模組 (Stage A 進階視覺演算法 + Stage B 本機 AI 人車複核)
 *
 * 演算法架構：
 * 【Stage A｜純前端輕量視覺篩選 (2 Hz / 80×45 / < 0.5ms 每鏡頭)】
 *   1. 每鏡頭獨立 16×9 警戒區域遮罩 (ROI)，排除校外馬路車流、樹叢與錄影機 OSD 時間戳
 *   2. 3×3 空間平滑濾波 + 指數移動平均動態背景模型 (EMA Background)
 *   3. 512-bin 中位數全域光照補償 (比平均值更能抗大物體干擾與自動曝光變化)
 *   4. 像素級自適應噪聲門檻 (自動學習並免疫長期搖曳樹葉與閃爍 OSD) + 色度抗陰影過濾
 *   5. 形態學去噪 + 4-連通區塊分析 (Blob Filtering) + 連續幀質心軌跡確認 (移除單幀誤觸捷徑)
 *
 * 【Stage B｜本機離線 MediaPipe EfficientDet-Lite0 AI 人車複核 (0 元、免雲端、免 GPU)】
 *   1. 僅在 Stage A 確認有效移動區塊時觸發 AI 推論，平時近零耗能
 *   2. 確認目標為「人／車」，並執行雙重空間驗證：
 *      - 目標接地位置 / 面積位於 ROI 警戒區內 (忽略圍牆外馬路車輛)
 *      - 目標框內具備 Stage A 移動前景像素 (Motion-Object Fusion，徹底忽略靜止停放的汽機車)
 *   3. 截圖自動繪製目標框與中文標註 (例如：🚶 2人 / 🛵 1機車)，同步至全場大屏近 50 筆時間軸
 */

(function (global) {
  "use strict";

  const PREFS_KEY = "cctvhub_motion_prefs_v2";
  const LEGACY_PREFS_KEY = "cctvhub_motion_prefs_v1";

  const SAMPLE_W = 80;
  const SAMPLE_H = 45;
  const SAMPLE_PIXELS = SAMPLE_W * SAMPLE_H; // 3,600
  const ROI_COLS = 16;
  const ROI_ROWS = 9;
  const ROI_CELLS = ROI_COLS * ROI_ROWS; // 144 (每格對應 5×5 取樣像素)
  const CELL_PX_W = SAMPLE_W / ROI_COLS; // 5
  const CELL_PX_H = SAMPLE_H / ROI_ROWS; // 5

  const SCAN_INTERVAL_MS = 500; // 2 Hz 取樣
  const SNAP_W = 640;
  const SNAP_H = 360;
  const CAMERA_COOLDOWN_MS = 15000;
  const AI_CAMERA_THROTTLE_MS = 1600;
  const VISUAL_GLOW_MS = 5200;
  const CHIME_COOLDOWN_MS = 8000;
  const WARMUP_FRAMES = 4; // 2 秒暖機

  const SENSITIVITY_MAP = {
    low: {
      minBlobPixels: 32,
      minScoreRatio: 1.2,
      basePixelThresh: 26,
      requiredStreak: 2,
      aiScoreThreshold: 0.45,
      label: "低（大型人車／高把握）"
    },
    medium: {
      minBlobPixels: 18,
      minScoreRatio: 0.65,
      basePixelThresh: 22,
      requiredStreak: 2,
      aiScoreThreshold: 0.36,
      label: "中（人車適中・推薦）"
    },
    high: {
      minBlobPixels: 10,
      minScoreRatio: 0.35,
      basePixelThresh: 19,
      requiredStreak: 2,
      aiScoreThreshold: 0.28,
      label: "高（遠距行人靈敏）"
    }
  };

  const AI_FILTER_MODES = {
    person_vehicle: {
      label: "🤖 AI 過濾：人＋車（推薦）",
      classes: new Set(["person", "car", "motorcycle", "bicycle", "bus", "truck"])
    },
    person_only: {
      label: "🚶 AI 過濾：僅限人員",
      classes: new Set(["person"])
    },
    off: {
      label: "⚡ 關閉 AI（僅進階演算法）",
      classes: null
    }
  };

  const CLASS_META = {
    person: { zh: "行人", icon: "🚶", color: "#22c55e" },
    motorcycle: { zh: "機車", icon: "🛵", color: "#f59e0b" },
    bicycle: { zh: "單車", icon: "🚲", color: "#38bdf8" },
    car: { zh: "汽車", icon: "🚗", color: "#38bdf8" },
    bus: { zh: "公車", icon: "🚌", color: "#a855f7" },
    truck: { zh: "貨車", icon: "🚚", color: "#fb923c" }
  };

  // =========================================================================
  // Stage A 純演算法核心 (零 DOM 依賴，支援 Node.js 單元測試與瀏覽器複用)
  // =========================================================================
  const MotionCore = (function () {
    // 共用暫存緩衝區，避免 2 Hz 迴圈持續配置記憶體造成 GC 抖動
    const rawY = new Uint8Array(SAMPLE_PIXELS);
    const smoothY = new Uint8Array(SAMPLE_PIXELS);
    const curCb = new Int16Array(SAMPLE_PIXELS);
    const curCr = new Int16Array(SAMPLE_PIXELS);
    const diffYArr = new Uint8Array(SAMPLE_PIXELS);
    const fgRaw = new Uint8Array(SAMPLE_PIXELS);
    const hist = new Int32Array(512);
    const visited = new Uint8Array(SAMPLE_PIXELS);
    const bfsQueue = new Int32Array(SAMPLE_PIXELS);

    function createCameraState(camId, roiKey) {
      const noise = new Float32Array(SAMPLE_PIXELS);
      noise.fill(4.0);
      return {
        camId,
        roiKey: roiKey || "",
        bgY: new Float32Array(SAMPLE_PIXELS),
        bgCb: new Float32Array(SAMPLE_PIXELS),
        bgCr: new Float32Array(SAMPLE_PIXELS),
        noise,
        cleanFg: new Uint8Array(SAMPLE_PIXELS),
        warmup: WARMUP_FRAMES,
        streak: 0,
        prevBlobs: []
      };
    }

    /**
     * 將 144 位元 (16×9) 遮罩字串轉為 80×45 像素級遮罩
     */
    function buildRoiPixelMask(maskStr) {
      const mask = new Uint8Array(SAMPLE_PIXELS);
      const valid = typeof maskStr === "string" && maskStr.length === ROI_CELLS && /^[01]+$/.test(maskStr);
      if (!valid) {
        mask.fill(1);
        return { mask, activePixels: SAMPLE_PIXELS, hasExclusion: false };
      }
      let activePixels = 0;
      let hasExclusion = false;
      for (let gy = 0; gy < ROI_ROWS; gy++) {
        for (let gx = 0; gx < ROI_COLS; gx++) {
          const on = maskStr.charCodeAt(gy * ROI_COLS + gx) === 49 ? 1 : 0; // '1'
          if (!on) {
            hasExclusion = true;
            continue;
          }
          const yStart = gy * CELL_PX_H;
          const xStart = gx * CELL_PX_W;
          for (let dy = 0; dy < CELL_PX_H; dy++) {
            const rowOff = (yStart + dy) * SAMPLE_W + xStart;
            for (let dx = 0; dx < CELL_PX_W; dx++) {
              mask[rowOff + dx] = 1;
              activePixels++;
            }
          }
        }
      }
      // 防止使用者誤把全畫面都排除導致除零
      if (activePixels < 25) {
        mask.fill(1);
        return { mask, activePixels: SAMPLE_PIXELS, hasExclusion: false };
      }
      return { mask, activePixels, hasExclusion };
    }

    /**
     * 單幀 Stage A 分析：
     * - 3×3 空間平滑 + EMA 背景 + 512-bin 中位數亮度補償 + 像素級噪聲門檻 + 色度抗陰影
     * - 孤立點去噪 + 4-連通區塊過濾 + 跨幀質心連續性追蹤
     */
    function analyzeFrame(state, rgba, roiMask, activePixels, sensCfg) {
      const cfg = sensCfg || SENSITIVITY_MAP.medium;
      const baseThresh = cfg.basePixelThresh || 22;
      const minBlobPixels = cfg.minBlobPixels || 18;
      const minScoreRatio = cfg.minScoreRatio || 0.65;
      const requiredStreak = cfg.requiredStreak || 2;

      // 1. 提取亮度 Y 與色差 Cb/Cr
      for (let i = 0, p = 0; p < SAMPLE_PIXELS; i += 4, p++) {
        const r = rgba[i];
        const g = rgba[i + 1];
        const b = rgba[i + 2];
        const y = (r * 77 + g * 150 + b * 29) >> 8;
        rawY[p] = y;
        curCb[p] = b - y;
        curCr[p] = r - y;
      }

      // 2. 3×3 空間平均濾波 (消除單點壓縮雜訊與雨絲)
      for (let y = 0; y < SAMPLE_H; y++) {
        const row = y * SAMPLE_W;
        const yPrev = y > 0 ? (y - 1) * SAMPLE_W : row;
        const yNext = y < SAMPLE_H - 1 ? (y + 1) * SAMPLE_W : row;
        for (let x = 0; x < SAMPLE_W; x++) {
          const xl = x > 0 ? x - 1 : x;
          const xr = x < SAMPLE_W - 1 ? x + 1 : x;
          const sum =
            rawY[yPrev + xl] + rawY[yPrev + x] + rawY[yPrev + xr] +
            rawY[row + xl] + (rawY[row + x] << 1) + rawY[row + xr] +
            rawY[yNext + xl] + rawY[yNext + x] + rawY[yNext + xr];
          smoothY[row + x] = (sum / 10) | 0;
        }
      }

      // 3. 暖機期：初始化動態背景
      if (state.warmup > 0) {
        const isFirst = state.warmup === WARMUP_FRAMES;
        for (let p = 0; p < SAMPLE_PIXELS; p++) {
          if (isFirst) {
            state.bgY[p] = smoothY[p];
            state.bgCb[p] = curCb[p];
            state.bgCr[p] = curCr[p];
          } else {
            state.bgY[p] += 0.35 * (smoothY[p] - state.bgY[p]);
            state.bgCb[p] += 0.35 * (curCb[p] - state.bgCb[p]);
            state.bgCr[p] += 0.35 * (curCr[p] - state.bgCr[p]);
          }
        }
        state.warmup--;
        state.cleanFg.fill(0);
        return {
          triggered: false,
          warmingUp: true,
          lightingJump: false,
          score: 0,
          blobs: [],
          cleanFg: state.cleanFg
        };
      }

      // 4. O(N) 中位數全域亮度偏移估算 (僅統計 ROI 區域，抗大型物體污染)
      hist.fill(0);
      for (let p = 0; p < SAMPLE_PIXELS; p++) {
        if (!roiMask[p]) continue;
        let idx = ((smoothY[p] - state.bgY[p]) | 0) + 256;
        if (idx < 0) idx = 0;
        else if (idx > 511) idx = 511;
        hist[idx]++;
      }
      let acc = 0;
      const half = activePixels >> 1;
      let medianDeltaY = 0;
      for (let b = 0; b < 512; b++) {
        acc += hist[b];
        if (acc >= half) {
          medianDeltaY = b - 256;
          break;
        }
      }

      // 5. 逐像素自適應門檻 + 色度抗陰影過濾
      fgRaw.fill(0);
      let rawFgCount = 0;
      for (let p = 0; p < SAMPLE_PIXELS; p++) {
        if (!roiMask[p]) {
          diffYArr[p] = 0;
          continue;
        }
        const dY = Math.abs((smoothY[p] - state.bgY[p]) - medianDeltaY);
        diffYArr[p] = dY > 255 ? 255 : dY;
        const dC = Math.abs(curCb[p] - state.bgCb[p]) + Math.abs(curCr[p] - state.bgCr[p]);

        // 自適應噪聲門檻：樹葉搖曳或 OSD 跳動處 noise[p] 會升高，自動免疫
        let pxThresh = 18 + 2.6 * state.noise[p];
        if (pxThresh < baseThresh) pxThresh = baseThresh;
        else if (pxThresh > 68) pxThresh = 68;

        let isFg = false;
        if (dY >= pxThresh) {
          // 陰影/雲影抑制：中等亮度偏移且色度幾乎未變，視為光影變化
          const likelyShadow = dY < pxThresh * 1.85 && dC < 12;
          if (!likelyShadow) isFg = true;
        } else if (dC >= Math.max(36, pxThresh * 1.45) || (dY >= pxThresh * 0.55 && dC >= 22)) {
          // 等亮度異色目標（例如紅/藍外套行人走過同亮度紅磚或水泥地）：光影不會造成劇烈色差
          isFg = true;
        }

        if (isFg) {
          fgRaw[p] = 1;
          rawFgCount++;
        }
      }

      // 6. 全域曝光/紅外線切換突變保護 (超過 55% ROI 同時劇變)
      if (rawFgCount / activePixels > 0.55) {
        for (let p = 0; p < SAMPLE_PIXELS; p++) {
          state.bgY[p] += 0.42 * (smoothY[p] - state.bgY[p]);
          state.bgCb[p] += 0.42 * (curCb[p] - state.bgCb[p]);
          state.bgCr[p] += 0.42 * (curCr[p] - state.bgCr[p]);
        }
        state.streak = 0;
        state.prevBlobs = [];
        state.cleanFg.fill(0);
        return {
          triggered: false,
          warmingUp: false,
          lightingJump: true,
          score: 0,
          blobs: [],
          cleanFg: state.cleanFg
        };
      }

      // 7. 形態學孤立噪點過濾 (8-鄰域至少需有 2 個前景像素)
      const cleanFg = state.cleanFg;
      cleanFg.fill(0);
      for (let y = 1; y < SAMPLE_H - 1; y++) {
        const row = y * SAMPLE_W;
        for (let x = 1; x < SAMPLE_W - 1; x++) {
          const p = row + x;
          if (!fgRaw[p]) continue;
          const neighbors =
            fgRaw[p - SAMPLE_W - 1] + fgRaw[p - SAMPLE_W] + fgRaw[p - SAMPLE_W + 1] +
            fgRaw[p - 1] + fgRaw[p + 1] +
            fgRaw[p + SAMPLE_W - 1] + fgRaw[p + SAMPLE_W] + fgRaw[p + SAMPLE_W + 1];
          if (neighbors >= 2) cleanFg[p] = 1;
        }
      }

      // 8. 4-連通區塊分析 (Connected Components / Blob Extraction)
      visited.fill(0);
      const validBlobs = [];
      let validBlobPixels = 0;

      for (let p = 0; p < SAMPLE_PIXELS; p++) {
        if (!cleanFg[p] || visited[p]) continue;
        let head = 0;
        let tail = 0;
        bfsQueue[tail++] = p;
        visited[p] = 1;

        let area = 0;
        let sumX = 0;
        let sumY = 0;
        let minX = SAMPLE_W;
        let maxX = 0;
        let minY = SAMPLE_H;
        let maxY = 0;

        while (head < tail) {
          const cur = bfsQueue[head++];
          const cy = (cur / SAMPLE_W) | 0;
          const cx = cur - cy * SAMPLE_W;
          area++;
          sumX += cx;
          sumY += cy;
          if (cx < minX) minX = cx;
          if (cx > maxX) maxX = cx;
          if (cy < minY) minY = cy;
          if (cy > maxY) maxY = cy;

          if (cx > 0) {
            const n = cur - 1;
            if (cleanFg[n] && !visited[n]) { visited[n] = 1; bfsQueue[tail++] = n; }
          }
          if (cx < SAMPLE_W - 1) {
            const n = cur + 1;
            if (cleanFg[n] && !visited[n]) { visited[n] = 1; bfsQueue[tail++] = n; }
          }
          if (cy > 0) {
            const n = cur - SAMPLE_W;
            if (cleanFg[n] && !visited[n]) { visited[n] = 1; bfsQueue[tail++] = n; }
          }
          if (cy < SAMPLE_H - 1) {
            const n = cur + SAMPLE_W;
            if (cleanFg[n] && !visited[n]) { visited[n] = 1; bfsQueue[tail++] = n; }
          }
        }

        const bw = maxX - minX + 1;
        const bh = maxY - minY + 1;
        if (area >= minBlobPixels && bw >= 2 && bh >= 2) {
          validBlobs.push({
            area,
            minX,
            minY,
            maxX,
            maxY,
            cx: sumX / area,
            cy: sumY / area
          });
          validBlobPixels += area;
        }
      }

      // 9. 選擇性更新動態背景與像素級噪聲圖
      for (let p = 0; p < SAMPLE_PIXELS; p++) {
        if (!roiMask[p]) continue;
        if (cleanFg[p]) {
          // 前景區域極緩慢適應，避免停下的人太快融進背景，同時讓新停車輛最終能被吸收
          state.bgY[p] += 0.004 * (smoothY[p] - state.bgY[p]);
          state.bgCb[p] += 0.004 * (curCb[p] - state.bgCb[p]);
          state.bgCr[p] += 0.004 * (curCr[p] - state.bgCr[p]);
        } else {
          state.bgY[p] += 0.045 * (smoothY[p] - state.bgY[p]);
          state.bgCb[p] += 0.045 * (curCb[p] - state.bgCb[p]);
          state.bgCr[p] += 0.045 * (curCr[p] - state.bgCr[p]);
          const obsNoise = diffYArr[p] > 40 ? 40 : diffYArr[p];
          state.noise[p] = 0.95 * state.noise[p] + 0.05 * obsNoise;
        }
      }

      // 10. 連續幀區塊軌跡追蹤確認 (無單幀直接觸發捷徑)
      const score = (validBlobPixels / activePixels) * 100;
      let triggered = false;

      if (validBlobs.length > 0 && score >= minScoreRatio) {
        let continuous = state.prevBlobs.length === 0;
        if (!continuous) {
          for (let i = 0; i < validBlobs.length && !continuous; i++) {
            const b = validBlobs[i];
            for (let j = 0; j < state.prevBlobs.length; j++) {
              const pb = state.prevBlobs[j];
              const overlap =
                b.minX <= pb.maxX + 3 && b.maxX >= pb.minX - 3 &&
                b.minY <= pb.maxY + 3 && b.maxY >= pb.minY - 3;
              const dx = b.cx - pb.cx;
              const dy = b.cy - pb.cy;
              const distSq = dx * dx + dy * dy;
              if (overlap || distSq <= 22 * 22) {
                continuous = true;
                break;
              }
            }
          }
        }

        if (continuous) {
          state.streak++;
        } else {
          state.streak = 1;
        }
        state.prevBlobs = validBlobs;

        if (state.streak >= requiredStreak) {
          triggered = true;
          // 保留 streak=1 使持續走動中的目標不必完全重頭暖機，同時依靠節流與冷卻防洗版
          state.streak = 1;
        }
      } else {
        state.streak = 0;
        state.prevBlobs = [];
      }

      return {
        triggered,
        warmingUp: false,
        lightingJump: false,
        score,
        blobs: validBlobs,
        cleanFg
      };
    }

    /**
     * 檢查 AI 偵測框是否落於 ROI 警戒區內
     * - 規則 1：目標接地中心點 (底部中央略上方) 落於有效 ROI 格
     * - 規則 2：目標框至少有 35% 面積與有效 ROI 重疊
     */
    function isBoxInRoi(normBox, maskStr) {
      const validMask = typeof maskStr === "string" && maskStr.length === ROI_CELLS && /^[01]+$/.test(maskStr);
      if (!validMask) return true;

      const x1 = Math.max(0, Math.min(0.999, normBox.x1));
      const y1 = Math.max(0, Math.min(0.999, normBox.y1));
      const x2 = Math.max(x1 + 0.001, Math.min(1, normBox.x2));
      const y2 = Math.max(y1 + 0.001, Math.min(1, normBox.y2));

      // 接地中心點 (人腳底 / 車輪位置)
      const footX = (x1 + x2) * 0.5;
      const footY = Math.min(0.999, y2 - (y2 - y1) * 0.06);
      const fgx = Math.min(ROI_COLS - 1, Math.max(0, Math.floor(footX * ROI_COLS)));
      const fgy = Math.min(ROI_ROWS - 1, Math.max(0, Math.floor(footY * ROI_ROWS)));
      if (maskStr.charCodeAt(fgy * ROI_COLS + fgx) === 49) {
        return true;
      }

      // 面積重疊率檢查
      const gx1 = Math.max(0, Math.floor(x1 * ROI_COLS));
      const gx2 = Math.min(ROI_COLS - 1, Math.floor((x2 - 1e-6) * ROI_COLS));
      const gy1 = Math.max(0, Math.floor(y1 * ROI_ROWS));
      const gy2 = Math.min(ROI_ROWS - 1, Math.floor((y2 - 1e-6) * ROI_ROWS));
      let total = 0;
      let active = 0;
      for (let gy = gy1; gy <= gy2; gy++) {
        for (let gx = gx1; gx <= gx2; gx++) {
          total++;
          if (maskStr.charCodeAt(gy * ROI_COLS + gx) === 49) active++;
        }
      }
      return total > 0 && (active / total) >= 0.35;
    }

    /**
     * Motion-Object Fusion：檢查 AI 偵測框內是否真的有 Stage A 移動像素
     * 徹底排除停在警戒區內的靜止汽車／機車被陰影誤帶觸發！
     */
    function isBoxMoving(normBox, cleanFg, blobs) {
      if (!cleanFg || cleanFg.length !== SAMPLE_PIXELS) return true;

      const sx1 = Math.max(0, Math.floor(normBox.x1 * SAMPLE_W) - 1);
      const sy1 = Math.max(0, Math.floor(normBox.y1 * SAMPLE_H) - 1);
      const sx2 = Math.min(SAMPLE_W - 1, Math.ceil(normBox.x2 * SAMPLE_W) + 1);
      const sy2 = Math.min(SAMPLE_H - 1, Math.ceil(normBox.y2 * SAMPLE_H) + 1);

      let boxPixels = 0;
      let movingPixels = 0;
      for (let y = sy1; y <= sy2; y++) {
        const row = y * SAMPLE_W;
        for (let x = sx1; x <= sx2; x++) {
          boxPixels++;
          if (cleanFg[row + x]) movingPixels++;
        }
      }

      if (movingPixels < 4) return false;
      const moveRatio = movingPixels / Math.max(1, boxPixels);
      if (moveRatio >= 0.035) return true;

      // 大型單色貨車可能僅車頭車尾邊緣有變化：檢查是否與有效 Blob 明顯重疊
      if (Array.isArray(blobs) && movingPixels >= 6) {
        for (let i = 0; i < blobs.length; i++) {
          const b = blobs[i];
          const overlap = b.minX <= sx2 && b.maxX >= sx1 && b.minY <= sy2 && b.maxY >= sy1;
          if (overlap) return true;
        }
      }
      return false;
    }

    /**
     * 彙整 AI 驗證結果為精簡中文摘要 (例如："🚶 2人・🛵 1機車")
     */
    function summarizeDetections(dets) {
      if (!Array.isArray(dets) || dets.length === 0) return "";
      const counts = new Map();
      dets.forEach((d) => {
        counts.set(d.label, (counts.get(d.label) || 0) + 1);
      });
      const order = ["person", "motorcycle", "bicycle", "car", "truck", "bus"];
      const parts = [];
      order.forEach((cls) => {
        const n = counts.get(cls);
        if (!n) return;
        const meta = CLASS_META[cls] || { icon: "🎯", zh: cls };
        const unit = cls === "person" ? "人" : meta.zh;
        parts.push(`${meta.icon} ${n}${unit}`);
      });
      return parts.join("・");
    }

    return {
      SAMPLE_W,
      SAMPLE_H,
      SAMPLE_PIXELS,
      ROI_COLS,
      ROI_ROWS,
      ROI_CELLS,
      SENSITIVITY_MAP,
      createCameraState,
      buildRoiPixelMask,
      analyzeFrame,
      isBoxInRoi,
      isBoxMoving,
      summarizeDetections
    };
  })();

  // 若在 Node.js 測試環境載入，直接匯出純演算法核心供單元測試
  if (typeof window === "undefined" && typeof module !== "undefined" && module.exports) {
    module.exports = { MotionCore };
    return;
  }

  // =========================================================================
  // 瀏覽器端整合模組 (Stage A + Stage B AI + ROI 視覺化設定器 + 事件時間軸)
  // =========================================================================
  const esc = (s) => (global.DashboardUtils ? global.DashboardUtils.escapeHtml(s) : String(s ?? ""));

  let prefs = {
    enabled: true,
    sensitivity: "medium",
    aiMode: "person_vehicle",
    sound: false
  };

  try {
    const savedV2 = JSON.parse(localStorage.getItem(PREFS_KEY) || "null");
    const savedV1 = !savedV2 ? JSON.parse(localStorage.getItem(LEGACY_PREFS_KEY) || "null") : null;
    const saved = savedV2 || savedV1;
    if (saved && typeof saved === "object") {
      if (typeof saved.enabled === "boolean") prefs.enabled = saved.enabled;
      if (SENSITIVITY_MAP[saved.sensitivity]) prefs.sensitivity = saved.sensitivity;
      if (AI_FILTER_MODES[saved.aiMode]) prefs.aiMode = saved.aiMode;
      if (typeof saved.sound === "boolean") prefs.sound = saved.sound;
    }
  } catch (_) {}

  function savePrefs() {
    try {
      localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
    } catch (_) {}
  }

  let events = [];
  let unreadCount = 0;
  let filterCamId = "all";
  let scanTimer = null;
  let lastChimeAt = 0;
  let audioCtx = null;
  let optionsRef = {};
  let initialized = false;

  // 伺服器同步的 ROI 警戒區設定：{ roiMasks: { [camId]: "111000..." } }
  let motionConfig = { roiMasks: {}, updatedAt: null };
  // 快取展開後的像素遮罩避免每幀重建
  const roiPixelCache = new Map(); // camId -> { maskStr, mask, activePixels, hasExclusion }

  // 每個 video 元素的演算法狀態
  const videoStates = new WeakMap();
  const lastCaptureByCam = new Map();
  const lastAiCheckByCam = new Map();
  const cellGlowTimers = new WeakMap();

  // Stage B 本機 AI 狀態
  let aiDetector = null;
  let aiStatus = "idle"; // "idle" | "loading" | "ready" | "error"
  let aiDelegate = "";
  let aiLoadPromise = null;
  let aiBusy = false;

  // 共用離屏畫布
  const sampleCanvas = document.createElement("canvas");
  sampleCanvas.width = SAMPLE_W;
  sampleCanvas.height = SAMPLE_H;
  const sampleCtx = sampleCanvas.getContext("2d", { willReadFrequently: true });

  const aiCanvas = document.createElement("canvas");
  aiCanvas.width = SNAP_W;
  aiCanvas.height = SNAP_H;
  const aiCtx = aiCanvas.getContext("2d");

  const snapCanvas = document.createElement("canvas");
  snapCanvas.width = SNAP_W;
  snapCanvas.height = SNAP_H;
  const snapCtx = snapCanvas.getContext("2d");

  function getRoiInfo(camId) {
    const maskStr = (motionConfig.roiMasks && motionConfig.roiMasks[camId]) || "";
    const cached = roiPixelCache.get(camId);
    if (cached && cached.maskStr === maskStr) return cached;
    const built = MotionCore.buildRoiPixelMask(maskStr);
    const entry = { maskStr, ...built };
    roiPixelCache.set(camId, entry);
    return entry;
  }

  function updateAiStatusUI() {
    const badge = document.getElementById("motionAiStatusBadge");
    if (!badge) return;
    badge.classList.remove("is-ready", "is-loading", "is-error", "is-off");

    if (prefs.aiMode === "off") {
      badge.classList.add("is-off");
      badge.textContent = "⚡ 僅進階演算法模式";
      badge.title = "目前已關閉 AI 複核，僅使用 Stage A 背景模型與警戒區偵測";
      return;
    }

    if (aiStatus === "ready") {
      badge.classList.add("is-ready");
      badge.textContent = `🤖 本機 AI 就緒 (${aiDelegate || "WASM"})`;
      badge.title = "MediaPipe EfficientDet-Lite0 已在本機載入完成，零雲端費用，自動過濾非人車誤報";
    } else if (aiStatus === "loading") {
      badge.classList.add("is-loading");
      badge.textContent = "⏳ 本機 AI 載入中...";
      badge.title = "正在從本機伺服器載入輕量人車辨識模型，載入期間將暫由進階演算法監控";
    } else if (aiStatus === "error") {
      badge.classList.add("is-error");
      badge.textContent = "⚠️ AI 降級為純演算法";
      badge.title = "此瀏覽器不支援 WebAssembly/AI 推論，系統已自動改用 Stage A 進階演算法運作";
    } else {
      badge.classList.add("is-loading");
      badge.textContent = "🤖 AI 待命中";
      badge.title = "將於畫面穩定後自動載入本機 AI 模型";
    }
  }

  async function ensureAiDetectorLoaded() {
    if (prefs.aiMode === "off") return null;
    if (aiDetector) return aiDetector;
    if (aiStatus === "error") return null;
    if (aiLoadPromise) return aiLoadPromise;

    aiStatus = "loading";
    updateAiStatusUI();

    aiLoadPromise = (async () => {
      try {
        const visionMod = await import("/vendor/mediapipe/vision_bundle.mjs");
        const fileset = await visionMod.FilesetResolver.forVisionTasks("/vendor/mediapipe/wasm");

        const createWith = async (delegate) => {
          return visionMod.ObjectDetector.createFromOptions(fileset, {
            baseOptions: {
              modelAssetPath: "/vendor/mediapipe/efficientdet_lite0.tflite",
              delegate
            },
            runningMode: "IMAGE",
            scoreThreshold: 0.24,
            maxResults: 12,
            categoryAllowlist: ["person", "car", "motorcycle", "bicycle", "bus", "truck"]
          });
        };

        try {
          aiDetector = await createWith("GPU");
          aiDelegate = "GPU";
        } catch (_) {
          aiDetector = await createWith("CPU");
          aiDelegate = "CPU";
        }

        aiStatus = "ready";
        updateAiStatusUI();
        return aiDetector;
      } catch (err) {
        console.warn("[MotionDetector] 本機 AI 模型載入失敗，自動降級為 Stage A 進階演算法:", err);
        aiStatus = "error";
        aiDetector = null;
        updateAiStatusUI();
        return null;
      } finally {
        aiLoadPromise = null;
      }
    })();

    return aiLoadPromise;
  }

  function pad2(n) {
    return String(n).padStart(2, "0");
  }

  function formatEventTime(iso) {
    const d = new Date(iso);
    if (isNaN(d.getTime())) return "--:--:--";
    return `${pad2(d.getMonth() + 1)}/${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
  }

  function formatRelativeTime(iso) {
    const diffSec = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 1000));
    if (diffSec < 10) return "剛剛";
    if (diffSec < 60) return `${diffSec} 秒前`;
    const mins = Math.floor(diffSec / 60);
    if (mins < 60) return `${mins} 分鐘前`;
    const hrs = Math.floor(mins / 60);
    if (hrs < 24) return `${hrs} 小時前`;
    return `${Math.floor(hrs / 24)} 天前`;
  }

  function playSoftChime() {
    if (!prefs.sound) return;
    const now = Date.now();
    if (now - lastChimeAt < CHIME_COOLDOWN_MS) return;
    lastChimeAt = now;

    try {
      const AC = global.AudioContext || global.webkitAudioContext;
      if (!AC) return;
      if (!audioCtx) audioCtx = new AC();
      if (audioCtx.state === "suspended") {
        audioCtx.resume().catch(() => {});
      }

      const t0 = audioCtx.currentTime;
      const playTone = (freq, start, dur) => {
        const osc = audioCtx.createOscillator();
        const gain = audioCtx.createGain();
        osc.type = "sine";
        osc.frequency.setValueAtTime(freq, start);
        gain.gain.setValueAtTime(0.001, start);
        gain.gain.exponentialRampToValueAtTime(0.09, start + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.0008, start + dur);
        osc.connect(gain);
        gain.connect(audioCtx.destination);
        osc.start(start);
        osc.stop(start + dur + 0.02);
      };
      playTone(523.25, t0, 0.24);
      playTone(659.25, t0 + 0.14, 0.36);
    } catch (_) {}
  }

  function flashCellMotion(cell, pillText) {
    if (!cell || !cell.isConnected) return;
    cell.classList.add("is-motion-active");

    let pill = cell.querySelector(".cctv-motion-pill");
    if (!pill) {
      pill = document.createElement("div");
      pill.className = "cctv-motion-pill";
      cell.appendChild(pill);
    }
    pill.textContent = pillText || "🚶 偵測異動";

    const prevTimer = cellGlowTimers.get(cell);
    if (prevTimer) clearTimeout(prevTimer);
    const t = setTimeout(() => {
      if (cell.isConnected) {
        cell.classList.remove("is-motion-active");
      }
      cellGlowTimers.delete(cell);
    }, VISUAL_GLOW_MS);
    cellGlowTimers.set(cell, t);
  }

  function renderAnnotatedSnapshot(sourceCanvasOrVideo, camName, detections) {
    try {
      snapCtx.drawImage(sourceCanvasOrVideo, 0, 0, SNAP_W, SNAP_H);

      // 繪製 AI 確認之移動人車外框
      if (Array.isArray(detections) && detections.length > 0) {
        snapCtx.save();
        snapCtx.lineWidth = 2.5;
        snapCtx.font = 'bold 12px "Microsoft JhengHei", sans-serif';
        snapCtx.textBaseline = "middle";

        detections.forEach((d) => {
          if (!d.bbox) return;
          const meta = CLASS_META[d.label] || { zh: d.label, icon: "🎯", color: "#38bdf8" };
          const bx = Math.max(2, Math.round(d.bbox.x));
          const by = Math.max(2, Math.round(d.bbox.y));
          const bw = Math.min(SNAP_W - bx - 2, Math.round(d.bbox.w));
          const bh = Math.min(SNAP_H - by - 2, Math.round(d.bbox.h));

          snapCtx.strokeStyle = meta.color;
          snapCtx.strokeRect(bx, by, bw, bh);

          const tagText = `${meta.zh} ${Math.round(d.score * 100)}%`;
          const tw = snapCtx.measureText(tagText).width + 10;
          const th = 19;
          const tagY = by >= th + 2 ? by - th : by + 2;
          snapCtx.fillStyle = meta.color;
          snapCtx.fillRect(bx, tagY, tw, th);
          snapCtx.fillStyle = "#0f172a";
          snapCtx.fillText(tagText, bx + 5, tagY + th / 2);
        });
        snapCtx.restore();
      }

      // 右下角浮水印時間戳
      const now = new Date();
      const label = `${camName || "監視器"} ｜ ${pad2(now.getMonth() + 1)}/${pad2(now.getDate())} ${pad2(now.getHours())}:${pad2(now.getMinutes())}:${pad2(now.getSeconds())}`;
      snapCtx.font = 'bold 14px "Microsoft JhengHei", sans-serif';
      const tw = snapCtx.measureText(label).width;
      const bw = tw + 18;
      const bh = 24;
      snapCtx.fillStyle = "rgba(15, 23, 42, 0.76)";
      snapCtx.fillRect(SNAP_W - bw - 8, SNAP_H - bh - 8, bw, bh);
      snapCtx.fillStyle = "#f8fafc";
      snapCtx.textBaseline = "middle";
      snapCtx.fillText(label, SNAP_W - bw + 1, SNAP_H - bh / 2 - 8);

      return snapCanvas.toDataURL("image/jpeg", 0.75);
    } catch (_) {
      return null;
    }
  }

  function uploadMotionEvent(cam, score, sourceCanvasOrVideo, aiInfo) {
    const detections = (aiInfo && aiInfo.detections) || [];
    const dataUrl = renderAnnotatedSnapshot(sourceCanvasOrVideo, cam.name, detections);
    if (!dataUrl) return;

    fetch("/api/motion/events", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        cameraId: cam.id,
        cameraName: cam.name,
        sysName: cam.sysName || "",
        chNum: cam.chNum || 1,
        score,
        aiVerified: Boolean(aiInfo && aiInfo.verified),
        summary: (aiInfo && aiInfo.summary) || "",
        detections: detections.map((d) => ({
          label: d.label,
          labelZh: d.labelZh,
          score: d.score
        })),
        imageDataUrl: dataUrl
      })
    }).catch(() => {});
  }

  function handleConfirmedMotion(cell, cam, score, sourceCanvasOrVideo, aiInfo) {
    const now = Date.now();
    const pillText = (aiInfo && aiInfo.summary) ? aiInfo.summary : "🚶 偵測異動";
    flashCellMotion(cell, pillText);
    playSoftChime();

    const lastCap = lastCaptureByCam.get(cam.id) || 0;
    if (now - lastCap >= CAMERA_COOLDOWN_MS) {
      lastCaptureByCam.set(cam.id, now);
      uploadMotionEvent(cam, score, sourceCanvasOrVideo, aiInfo);
    }
  }

  /**
   * Stage B：針對 Stage A 觸發之畫面執行本機 AI 複核
   * 同時檢查：類別白名單 + 信心門檻 + ROI 區域 + Motion-Object Fusion (排除靜止停放車輛)
   */
  function runStageBVerification(cell, cam, video, stageAResult, roiInfo, sensCfg) {
    const now = Date.now();
    const lastCheck = lastAiCheckByCam.get(cam.id) || 0;
    if (now - lastCheck < AI_CAMERA_THROTTLE_MS) return;
    if (aiBusy) return;

    lastAiCheckByCam.set(cam.id, now);

    // 若使用者關閉 AI，或 AI 尚未就緒／降級，直接交由強化版 Stage A 處理
    const modeCfg = AI_FILTER_MODES[prefs.aiMode] || AI_FILTER_MODES.person_vehicle;
    if (!modeCfg.classes || !aiDetector) {
      if (modeCfg.classes && aiStatus === "idle") {
        ensureAiDetectorLoaded();
      }
      handleConfirmedMotion(cell, cam, stageAResult.score, video, {
        verified: false,
        summary: "",
        detections: []
      });
      return;
    }

    aiBusy = true;
    try {
      // 立即凍結當下影格至 aiCanvas，避免推論瞬間人已移出畫面
      aiCtx.drawImage(video, 0, 0, SNAP_W, SNAP_H);
      // 複製當下的 Stage A 前景遮罩與區塊清單
      const fgSnap = new Uint8Array(stageAResult.cleanFg);
      const blobsSnap = stageAResult.blobs.slice();

      const result = aiDetector.detect(aiCanvas);
      const rawList = (result && Array.isArray(result.detections)) ? result.detections : [];
      const minConf = sensCfg.aiScoreThreshold || 0.36;
      const verifiedDets = [];

      for (let i = 0; i < rawList.length; i++) {
        const det = rawList[i];
        const cat = det && det.categories && det.categories[0];
        const box = det && det.boundingBox;
        if (!cat || !box) continue;

        const label = String(cat.categoryName || "").toLowerCase();
        const score = Number(cat.score) || 0;
        if (!modeCfg.classes.has(label) || score < minConf) continue;

        const normBox = {
          x1: box.originX / SNAP_W,
          y1: box.originY / SNAP_H,
          x2: (box.originX + box.width) / SNAP_W,
          y2: (box.originY + box.height) / SNAP_H
        };

        // 1. 過濾位於警戒區外之馬路車輛／路人
        if (!MotionCore.isBoxInRoi(normBox, roiInfo.maskStr)) continue;

        // 2. Motion-Object Fusion：過濾靜止停放的機車／汽車
        if (!MotionCore.isBoxMoving(normBox, fgSnap, blobsSnap)) continue;

        const meta = CLASS_META[label] || { zh: label };
        verifiedDets.push({
          label,
          labelZh: meta.zh,
          score,
          bbox: { x: box.originX, y: box.originY, w: box.width, h: box.height }
        });
      }

      if (verifiedDets.length > 0) {
        const summary = MotionCore.summarizeDetections(verifiedDets);
        handleConfirmedMotion(cell, cam, stageAResult.score, aiCanvas, {
          verified: true,
          summary,
          detections: verifiedDets
        });
      }
      // 若 Stage B 判定框內沒有任何「正在移動的人/車」，直接靜默忽略（消滅光影/樹葉/靜止車輛誤報）
    } catch (err) {
      console.warn("[MotionDetector] AI 推論發生異常:", err);
    } finally {
      aiBusy = false;
    }
  }

  function scanVisibleGateCells() {
    if (!prefs.enabled || document.hidden) return;
    if (document.querySelector(".cctv-modal.active")) return;
    const roiModal = document.getElementById("motionRoiModal");
    if (roiModal && roiModal.style.display === "flex") return;

    const grid = document.getElementById("cctvGrid");
    if (!grid) return;

    // 僅對主網格前 4 路 (四鐵門精選／小分割) 執行偵測
    const cells = grid.querySelectorAll(".cctv-cell");
    if (cells.length === 0 || cells.length > 4) return;

    const sensCfg = SENSITIVITY_MAP[prefs.sensitivity] || SENSITIVITY_MAP.medium;

    cells.forEach((cell) => {
      const cam = cell._camData;
      const video = cell.querySelector("video.cctv-stream-video");
      if (!cam || !cam.id || !video || video.paused || video.readyState < 2 || video.videoWidth <= 0) {
        return;
      }

      try {
        sampleCtx.drawImage(video, 0, 0, SAMPLE_W, SAMPLE_H);
        const rgba = sampleCtx.getImageData(0, 0, SAMPLE_W, SAMPLE_H).data;
        const roiInfo = getRoiInfo(cam.id);

        let st = videoStates.get(video);
        if (!st || st.camId !== cam.id || st.roiKey !== roiInfo.maskStr) {
          st = MotionCore.createCameraState(cam.id, roiInfo.maskStr);
          videoStates.set(video, st);
        }

        const res = MotionCore.analyzeFrame(st, rgba, roiInfo.mask, roiInfo.activePixels, sensCfg);
        if (res.triggered) {
          runStageBVerification(cell, cam, video, res, roiInfo, sensCfg);
        }
      } catch (_) {}
    });
  }

  // =========================================================================
  // UI：主提醒按鈕、事件時間軸視窗、以及互動式 16×9 警戒區域設定器
  // =========================================================================
  function updateTriggerButtonUI() {
    const btn = document.getElementById("btnMotionEvents");
    if (!btn) return;
    const count = events.length;
    const dot = prefs.enabled ? "🟢" : "⚪";
    const badgeHtml = unreadCount > 0
      ? `<span class="motion-unread-badge">${unreadCount > 99 ? "99+" : unreadCount}</span>`
      : (count > 0 ? `<span class="motion-count-tag">${count}</span>` : "");
    btn.innerHTML = `<span>🔔 異動</span>${badgeHtml}`;

    const modeTip = prefs.aiMode === "off" ? "純演算法" : "AI 人車複核";
    btn.title = prefs.enabled
      ? `門口異動偵測中 (${SENSITIVITY_MAP[prefs.sensitivity]?.label || "中"}｜${modeTip})｜點擊查看近 50 筆縮圖與設定警戒區`
      : "門口異動偵測已關閉｜點擊開啟或查看歷史紀錄";
    btn.classList.toggle("is-active-watch", prefs.enabled);
    btn.classList.toggle("has-unread", unreadCount > 0);
    btn.dataset.watchDot = dot;
  }

  // --- ROI 互動式編輯器狀態 ---
  let roiEditorState = {
    camId: "",
    camName: "",
    cells: new Uint8Array(ROI_CELLS), // 1 = 啟用, 0 = 排除
    painting: false,
    paintValue: 0
  };

  function getVisibleGateCameras() {
    const grid = document.getElementById("cctvGrid");
    const list = [];
    const seen = new Set();
    if (grid) {
      grid.querySelectorAll(".cctv-cell").forEach((cell) => {
        const cam = cell._camData;
        const video = cell.querySelector("video.cctv-stream-video");
        if (cam && cam.id && !seen.has(cam.id)) {
          seen.add(cam.id);
          list.push({ id: cam.id, name: cam.name || cam.id, video });
        }
      });
    }
    // 補上已設定過 ROI 但目前未顯示在主畫面的鏡頭
    Object.keys(motionConfig.roiMasks || {}).forEach((camId) => {
      if (!seen.has(camId)) {
        seen.add(camId);
        list.push({ id: camId, name: camId, video: null });
      }
    });
    return list;
  }

  function updateRoiStatsText() {
    const statEl = document.getElementById("motionRoiStats");
    if (!statEl) return;
    let active = 0;
    for (let i = 0; i < ROI_CELLS; i++) {
      if (roiEditorState.cells[i]) active++;
    }
    const excluded = ROI_CELLS - active;
    const pct = Math.round((active / ROI_CELLS) * 100);
    statEl.textContent = excluded > 0
      ? `警戒區：${pct}%（已排除 ${excluded} 格）`
      : `警戒區：100%（全畫面偵測）`;
  }

  function syncRoiGridCellsUI() {
    const overlay = document.getElementById("motionRoiGridOverlay");
    if (!overlay) return;
    const nodes = overlay.children;
    for (let i = 0; i < nodes.length && i < ROI_CELLS; i++) {
      nodes[i].classList.toggle("is-excluded", roiEditorState.cells[i] === 0);
    }
    updateRoiStatsText();
  }

  function captureRoiPreviewFrame(camId) {
    const canvas = document.getElementById("motionRoiPreviewCanvas");
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    const cams = getVisibleGateCameras();
    const found = cams.find((c) => c.id === camId);

    ctx.fillStyle = "#0f172a";
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    if (found && found.video && found.video.readyState >= 2 && found.video.videoWidth > 0) {
      try {
        ctx.drawImage(found.video, 0, 0, canvas.width, canvas.height);
        return;
      } catch (_) {}
    }

    // 若鏡頭目前無即時 video，退回顯示該鏡頭最近一筆異動截圖作為底圖
    const latestEv = events.find((e) => e.cameraId === camId && e.imageUrl);
    if (latestEv) {
      const img = new Image();
      img.onload = () => {
        if (roiEditorState.camId === camId) {
          ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        }
      };
      img.src = latestEv.imageUrl;
      return;
    }

    ctx.fillStyle = "#94a3b8";
    ctx.font = 'bold 16px "Microsoft JhengHei", sans-serif';
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText("此鏡頭目前尚未播放即時畫面，仍可依相對位置繪製警戒區", canvas.width / 2, canvas.height / 2);
  }

  function loadRoiCameraIntoEditor(camId) {
    roiEditorState.camId = camId;
    const maskStr = (motionConfig.roiMasks && motionConfig.roiMasks[camId]) || "";
    const valid = typeof maskStr === "string" && maskStr.length === ROI_CELLS && /^[01]+$/.test(maskStr);
    for (let i = 0; i < ROI_CELLS; i++) {
      roiEditorState.cells[i] = valid ? (maskStr.charCodeAt(i) === 49 ? 1 : 0) : 1;
    }
    syncRoiGridCellsUI();
    captureRoiPreviewFrame(camId);
  }

  function openRoiModal() {
    ensureModalDom();
    const roiModal = document.getElementById("motionRoiModal");
    const selCam = document.getElementById("selRoiCamera");
    if (!roiModal || !selCam) return;

    const cams = getVisibleGateCameras();
    if (cams.length === 0) {
      if (typeof optionsRef.onToast === "function") {
        optionsRef.onToast("⚠️ 請先切回主畫面四分割（含即時串流）再設定警戒區域");
      }
      return;
    }

    selCam.innerHTML = "";
    cams.forEach((c) => {
      const opt = document.createElement("option");
      opt.value = c.id;
      const hasMask = Boolean(motionConfig.roiMasks && motionConfig.roiMasks[c.id]);
      opt.textContent = `${c.name}${hasMask ? " (已設遮罩)" : ""}`;
      selCam.appendChild(opt);
    });

    const targetId = (roiEditorState.camId && cams.some((c) => c.id === roiEditorState.camId))
      ? roiEditorState.camId
      : cams[0].id;
    selCam.value = targetId;
    loadRoiCameraIntoEditor(targetId);
    roiModal.style.display = "flex";
  }

  function closeRoiModal() {
    roiEditorState.painting = false;
    const roiModal = document.getElementById("motionRoiModal");
    if (roiModal) roiModal.style.display = "none";
  }

  async function saveCurrentRoiMask() {
    const camId = roiEditorState.camId;
    if (!camId) return;

    let activeCount = 0;
    let maskStr = "";
    for (let i = 0; i < ROI_CELLS; i++) {
      const bit = roiEditorState.cells[i] ? "1" : "0";
      if (bit === "1") activeCount++;
      maskStr += bit;
    }

    if (activeCount < 4) {
      if (typeof optionsRef.onToast === "function") {
        optionsRef.onToast("⚠️ 請至少保留 4 格以上的有效警戒區域");
      }
      return;
    }

    const payloadMask = activeCount === ROI_CELLS ? null : maskStr;
    try {
      const res = await fetch("/api/motion/config", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cameraId: camId, mask: payloadMask })
      });
      const json = await res.json();
      if (json && json.ok && json.config) {
        setConfig(json.config);
        // 更新下拉選單的「已設遮罩」標記
        const selCam = document.getElementById("selRoiCamera");
        if (selCam) {
          const opt = Array.from(selCam.options).find((o) => o.value === camId);
          if (opt) {
            const baseName = opt.textContent.replace(/ \(已設遮罩\)$/, "");
            opt.textContent = payloadMask ? `${baseName} (已設遮罩)` : baseName;
          }
        }
        if (typeof optionsRef.onToast === "function") {
          optionsRef.onToast("🎯 已儲存警戒區域並同步至所有大屏！");
        }
      } else {
        throw new Error((json && json.error) || "儲存失敗");
      }
    } catch (err) {
      if (typeof optionsRef.onToast === "function") {
        optionsRef.onToast(`❌ 儲存警戒區域失敗：${err.message}`);
      }
    }
  }

  function ensureModalDom() {
    if (document.getElementById("motionEventsModal")) return;

    const modal = document.createElement("div");
    modal.id = "motionEventsModal";
    modal.className = "modal-overlay";
    modal.style.display = "none";
    modal.innerHTML = `
      <div class="motion-modal-content">
        <div class="request-modal-header">
          <div class="modal-title-wrap">
            <span class="icon">🔔</span>
            <h3>門口異動提醒與近 50 筆縮圖紀錄</h3>
            <span id="motionAiStatusBadge" class="motion-ai-badge is-loading">🤖 AI 待命中</span>
          </div>
          <button id="btnCloseMotionModal" class="modal-close-btn" title="關閉視窗 (ESC)">✕</button>
        </div>

        <div class="motion-toolbar">
          <label class="motion-switch-label">
            <input type="checkbox" id="chkMotionEnabled">
            <span>啟用偵測</span>
          </label>
          <div class="motion-ctrl-group">
            <label for="selMotionAiMode">過濾：</label>
            <select id="selMotionAiMode" class="motion-select">
              <option value="person_vehicle">🤖 AI 人＋車（推薦）</option>
              <option value="person_only">🚶 AI 僅限人員</option>
              <option value="off">⚡ 關閉 AI（純演算法）</option>
            </select>
          </div>
          <div class="motion-ctrl-group">
            <label for="selMotionSensitivity">靈敏度：</label>
            <select id="selMotionSensitivity" class="motion-select">
              <option value="low">低（大型目標）</option>
              <option value="medium">中（人車適中）</option>
              <option value="high">高（遠距靈敏）</option>
            </select>
          </div>
          <button id="btnMotionRoiSetup" class="motion-tool-btn primary" type="button" title="框選或排除每支鏡頭的校外馬路、樹影與時間戳區域">🎯 警戒區域設定</button>
          <button id="btnMotionSoundToggle" class="motion-tool-btn" type="button">🔇 提示音：關</button>
          <div class="motion-ctrl-group">
            <label for="selMotionCamFilter">鏡頭：</label>
            <select id="selMotionCamFilter" class="motion-select">
              <option value="all">全部鏡頭</option>
            </select>
          </div>
          <button id="btnMotionClearAll" class="motion-tool-btn danger" type="button">🗑️ 清空</button>
        </div>

        <div class="motion-modal-body">
          <div id="motionEventsGrid" class="motion-events-grid"></div>
        </div>
      </div>

      <!-- 縮圖放大檢視燈箱 -->
      <div id="motionLightbox" class="motion-lightbox" style="display: none;">
        <div class="motion-lightbox-card">
          <div class="motion-lightbox-header">
            <span id="motionLbTitle">異動截圖</span>
            <div class="motion-lightbox-actions">
              <button id="btnMotionLbLive" class="motion-tool-btn primary" type="button">📹 查看即時畫面</button>
              <a id="btnMotionLbDownload" class="motion-tool-btn" download="motion.jpg" href="#">📥 下載截圖</a>
              <button id="btnMotionLbClose" class="modal-close-btn" type="button">✕</button>
            </div>
          </div>
          <div class="motion-lightbox-img-wrap">
            <img id="motionLbImg" src="" alt="異動縮圖">
          </div>
        </div>
      </div>

      <!-- 互動式 16×9 警戒區域 (ROI) 設定視窗 -->
      <div id="motionRoiModal" class="motion-lightbox" style="display: none;">
        <div class="motion-roi-card">
          <div class="motion-lightbox-header">
            <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;">
              <span>🎯 鏡頭警戒區域設定（拖曳塗抹排除校外馬路／樹影／時間戳）</span>
              <select id="selRoiCamera" class="motion-select"></select>
            </div>
            <button id="btnRoiClose" class="modal-close-btn" type="button">✕</button>
          </div>

          <div class="motion-roi-body">
            <div class="motion-roi-stage">
              <canvas id="motionRoiPreviewCanvas" width="640" height="360"></canvas>
              <div id="motionRoiGridOverlay" class="motion-roi-grid"></div>
            </div>

            <div class="motion-roi-legend">
              <span><i class="roi-dot active"></i> 綠色透明：有效警戒區（偵測人車）</span>
              <span><i class="roi-dot excluded"></i> 紅色斜線：排除區域（忽略馬路車流／樹影／OSD）</span>
              <span id="motionRoiStats" class="motion-roi-stats">警戒區：100%</span>
            </div>

            <div class="motion-roi-actions">
              <button id="btnRoiSelectAll" class="motion-tool-btn" type="button">✅ 全部啟用</button>
              <button id="btnRoiExcludeTop" class="motion-tool-btn" type="button">🛣️ 排除上方 1/3</button>
              <button id="btnRoiExcludeOsd" class="motion-tool-btn" type="button">🕒 排除角落時間戳</button>
              <button id="btnRoiRefreshFrame" class="motion-tool-btn" type="button">🔄 重抓即時畫面</button>
              <button id="btnRoiSave" class="motion-tool-btn primary" type="button" style="margin-left:auto;">💾 儲存並同步全大屏</button>
            </div>
          </div>
        </div>
      </div>
    `;

    document.body.appendChild(modal);

    // 建立 16×9 互動格線 DOM
    const gridOverlay = document.getElementById("motionRoiGridOverlay");
    const gridFrag = document.createDocumentFragment();
    for (let idx = 0; idx < ROI_CELLS; idx++) {
      const cellEl = document.createElement("div");
      cellEl.className = "motion-roi-cell";
      cellEl.dataset.idx = String(idx);
      gridFrag.appendChild(cellEl);
    }
    gridOverlay.appendChild(gridFrag);

    const applyPaintAtEl = (target) => {
      if (!target || !target.classList.contains("motion-roi-cell")) return;
      const idx = Number(target.dataset.idx);
      if (isNaN(idx) || idx < 0 || idx >= ROI_CELLS) return;
      if (roiEditorState.cells[idx] !== roiEditorState.paintValue) {
        roiEditorState.cells[idx] = roiEditorState.paintValue;
        target.classList.toggle("is-excluded", roiEditorState.paintValue === 0);
        updateRoiStatsText();
      }
    };

    gridOverlay.addEventListener("pointerdown", (e) => {
      const target = e.target.closest(".motion-roi-cell");
      if (!target) return;
      e.preventDefault();
      const idx = Number(target.dataset.idx);
      roiEditorState.painting = true;
      // 點在啟用格 -> 拖曳排除；點在排除格 -> 拖曳還原
      roiEditorState.paintValue = roiEditorState.cells[idx] === 1 ? 0 : 1;
      applyPaintAtEl(target);
    });

    gridOverlay.addEventListener("pointermove", (e) => {
      if (!roiEditorState.painting) return;
      const el = document.elementFromPoint(e.clientX, e.clientY);
      const cell = el && el.closest ? el.closest(".motion-roi-cell") : null;
      if (cell && gridOverlay.contains(cell)) {
        applyPaintAtEl(cell);
      }
    });

    window.addEventListener("pointerup", () => {
      roiEditorState.painting = false;
    });

    // 主視窗事件綁定
    document.getElementById("btnCloseMotionModal").addEventListener("click", closeModal);
    modal.addEventListener("click", (e) => {
      if (e.target === modal) closeModal();
    });

    const chkEnabled = document.getElementById("chkMotionEnabled");
    chkEnabled.checked = prefs.enabled;
    chkEnabled.addEventListener("change", () => {
      prefs.enabled = chkEnabled.checked;
      savePrefs();
      updateTriggerButtonUI();
      if (typeof optionsRef.onToast === "function") {
        optionsRef.onToast(prefs.enabled ? "🔔 已開啟門口異動偵測提醒" : "⏸ 已暫停門口異動偵測");
      }
    });

    const selAiMode = document.getElementById("selMotionAiMode");
    selAiMode.value = prefs.aiMode;
    selAiMode.addEventListener("change", () => {
      if (AI_FILTER_MODES[selAiMode.value]) {
        prefs.aiMode = selAiMode.value;
        savePrefs();
        updateTriggerButtonUI();
        updateAiStatusUI();
        if (prefs.aiMode !== "off") {
          ensureAiDetectorLoaded();
        }
        if (typeof optionsRef.onToast === "function") {
          optionsRef.onToast(`已切換過濾模式：${AI_FILTER_MODES[prefs.aiMode].label}`);
        }
      }
    });

    const selSens = document.getElementById("selMotionSensitivity");
    selSens.value = prefs.sensitivity;
    selSens.addEventListener("change", () => {
      if (SENSITIVITY_MAP[selSens.value]) {
        prefs.sensitivity = selSens.value;
        savePrefs();
        updateTriggerButtonUI();
      }
    });

    const btnSound = document.getElementById("btnMotionSoundToggle");
    const syncSoundBtn = () => {
      btnSound.textContent = prefs.sound ? "🔔 提示音：開" : "🔇 提示音：關";
      btnSound.classList.toggle("active", prefs.sound);
    };
    syncSoundBtn();
    btnSound.addEventListener("click", () => {
      prefs.sound = !prefs.sound;
      savePrefs();
      syncSoundBtn();
      if (prefs.sound) {
        lastChimeAt = 0;
        playSoftChime();
      }
    });

    document.getElementById("btnMotionRoiSetup").addEventListener("click", openRoiModal);

    const selFilter = document.getElementById("selMotionCamFilter");
    selFilter.addEventListener("change", () => {
      filterCamId = selFilter.value || "all";
      renderEventsGrid();
    });

    document.getElementById("btnMotionClearAll").addEventListener("click", async () => {
      if (events.length === 0) return;
      if (!confirm(`確定要清空全部 ${events.length} 筆異動縮圖紀錄嗎？`)) return;
      try {
        const res = await fetch("/api/motion/events", { method: "DELETE" });
        const json = await res.json();
        if (json.ok) {
          events = [];
          unreadCount = 0;
          updateTriggerButtonUI();
          renderEventsGrid();
          if (typeof optionsRef.onToast === "function") optionsRef.onToast("🗑️ 已清空異動紀錄");
        }
      } catch (_) {}
    });

    // 燈箱事件
    const lb = document.getElementById("motionLightbox");
    document.getElementById("btnMotionLbClose").addEventListener("click", () => {
      lb.style.display = "none";
    });
    lb.addEventListener("click", (e) => {
      if (e.target === lb) lb.style.display = "none";
    });

    // ROI 設定視窗事件
    const roiModal = document.getElementById("motionRoiModal");
    document.getElementById("btnRoiClose").addEventListener("click", closeRoiModal);
    roiModal.addEventListener("click", (e) => {
      if (e.target === roiModal) closeRoiModal();
    });

    document.getElementById("selRoiCamera").addEventListener("change", (e) => {
      loadRoiCameraIntoEditor(e.target.value);
    });

    document.getElementById("btnRoiSelectAll").addEventListener("click", () => {
      roiEditorState.cells.fill(1);
      syncRoiGridCellsUI();
    });

    document.getElementById("btnRoiExcludeTop").addEventListener("click", () => {
      // 排除上方 3 列 (3/9 = 1/3，常見校外馬路與遠景樹叢)
      for (let gy = 0; gy < 3; gy++) {
        for (let gx = 0; gx < ROI_COLS; gx++) {
          roiEditorState.cells[gy * ROI_COLS + gx] = 0;
        }
      }
      syncRoiGridCellsUI();
    });

    document.getElementById("btnRoiExcludeOsd").addEventListener("click", () => {
      // 排除常見 NVR 時間戳/頻道文字角落 (左上 4×1、右上 4×1、右下 8×1)
      for (let gx = 0; gx < 4; gx++) roiEditorState.cells[gx] = 0;
      for (let gx = ROI_COLS - 4; gx < ROI_COLS; gx++) roiEditorState.cells[gx] = 0;
      for (let gx = ROI_COLS - 8; gx < ROI_COLS; gx++) roiEditorState.cells[(ROI_ROWS - 1) * ROI_COLS + gx] = 0;
      syncRoiGridCellsUI();
    });

    document.getElementById("btnRoiRefreshFrame").addEventListener("click", () => {
      if (roiEditorState.camId) captureRoiPreviewFrame(roiEditorState.camId);
    });

    document.getElementById("btnRoiSave").addEventListener("click", saveCurrentRoiMask);

    updateAiStatusUI();
  }

  function syncCameraFilterOptions() {
    const sel = document.getElementById("selMotionCamFilter");
    if (!sel) return;
    const seen = new Map();
    events.forEach((ev) => {
      if (ev.cameraId && !seen.has(ev.cameraId)) {
        seen.set(ev.cameraId, ev.cameraName || ev.cameraId);
      }
    });
    const prev = filterCamId;
    sel.innerHTML = `<option value="all">全部鏡頭 (${events.length})</option>`;
    seen.forEach((name, id) => {
      const opt = document.createElement("option");
      opt.value = id;
      opt.textContent = name;
      sel.appendChild(opt);
    });
    if (prev !== "all" && seen.has(prev)) {
      sel.value = prev;
    } else {
      filterCamId = "all";
      sel.value = "all";
    }
  }

  function openLightbox(ev) {
    const lb = document.getElementById("motionLightbox");
    const img = document.getElementById("motionLbImg");
    const title = document.getElementById("motionLbTitle");
    const dl = document.getElementById("btnMotionLbDownload");
    const btnLive = document.getElementById("btnMotionLbLive");
    if (!lb || !img) return;

    const tagInfo = ev.summary
      ? `${ev.summary}・變動 ${Number(ev.score || 0).toFixed(1)}%`
      : `變動幅度 ${Number(ev.score || 0).toFixed(1)}%`;
    title.textContent = `${ev.aiVerified ? "🤖" : "🚶"} ${ev.cameraName} ｜ ${formatEventTime(ev.timestamp)}（${tagInfo}）`;
    img.src = ev.imageUrl;
    dl.href = ev.imageUrl;
    dl.download = `${ev.cameraName || ev.cameraId}_${ev.id}.jpg`;

    btnLive.onclick = () => {
      lb.style.display = "none";
      closeModal();
      if (typeof optionsRef.onOpenCamera === "function") {
        optionsRef.onOpenCamera(ev.cameraId);
      }
    };
    lb.style.display = "flex";
  }

  function renderEventsGrid() {
    const grid = document.getElementById("motionEventsGrid");
    if (!grid) return;
    syncCameraFilterOptions();

    const list = filterCamId === "all"
      ? events
      : events.filter((e) => e.cameraId === filterCamId);

    if (list.length === 0) {
      grid.innerHTML = `
        <div class="motion-empty-state">
          <div style="font-size: 36px; margin-bottom: 8px;">🛡️</div>
          <div style="font-size: 14px; font-weight: 700; color: #cbd5e1;">目前尚無門口異動紀錄</div>
          <div style="font-size: 12px; color: #94a3b8; margin-top: 4px;">
            系統會自動監看主畫面四分割鏡頭，有人車進入警戒區時自動留存縮圖（最多保留最新 50 筆）。
          </div>
        </div>
      `;
      return;
    }

    grid.innerHTML = "";
    const frag = document.createDocumentFragment();
    list.forEach((ev) => {
      const card = document.createElement("div");
      card.className = "motion-event-card";
      const chipHtml = ev.summary
        ? `<span class="motion-score-chip is-ai">${esc(ev.summary)}</span>`
        : `<span class="motion-score-chip">${Number(ev.score || 0).toFixed(1)}%</span>`;
      card.innerHTML = `
        <div class="motion-thumb-wrap">
          <img src="${esc(ev.imageUrl)}" loading="lazy" alt="${esc(ev.cameraName)}">
          <span class="motion-cam-chip">${esc(ev.cameraName)}</span>
          ${chipHtml}
        </div>
        <div class="motion-card-meta">
          <span class="motion-time-exact">${formatEventTime(ev.timestamp)}</span>
          <span class="motion-time-rel">${formatRelativeTime(ev.timestamp)}</span>
        </div>
      `;
      card.addEventListener("click", () => openLightbox(ev));
      frag.appendChild(card);
    });
    grid.appendChild(frag);
  }

  function openModal() {
    ensureModalDom();
    const modal = document.getElementById("motionEventsModal");
    if (!modal) return;
    unreadCount = 0;
    updateTriggerButtonUI();
    updateAiStatusUI();
    renderEventsGrid();
    modal.style.display = "flex";
  }

  function closeModal() {
    closeRoiModal();
    const modal = document.getElementById("motionEventsModal");
    if (modal) modal.style.display = "none";
    const lb = document.getElementById("motionLightbox");
    if (lb) lb.style.display = "none";
  }

  function setConfig(cfg) {
    if (!cfg || typeof cfg !== "object") return;
    motionConfig = {
      roiMasks: (cfg.roiMasks && typeof cfg.roiMasks === "object") ? { ...cfg.roiMasks } : {},
      updatedAt: cfg.updatedAt || null
    };
    roiPixelCache.clear();
  }

  function onConfigUpdated(cfg) {
    setConfig(cfg);
  }

  function setInitialEvents(list) {
    if (Array.isArray(list)) {
      events = list.slice(0, 50);
      updateTriggerButtonUI();
      const modal = document.getElementById("motionEventsModal");
      if (modal && modal.style.display === "flex") renderEventsGrid();
    }
  }

  function onEventAdded(ev) {
    if (!ev || !ev.id) return;
    if (events.some((e) => e.id === ev.id)) return;
    events.unshift(ev);
    if (events.length > 50) events.length = 50;

    const modal = document.getElementById("motionEventsModal");
    const isOpen = modal && modal.style.display === "flex";
    if (isOpen) {
      renderEventsGrid();
    } else {
      unreadCount++;
    }
    updateTriggerButtonUI();
  }

  function onEventsCleared() {
    events = [];
    unreadCount = 0;
    updateTriggerButtonUI();
    const modal = document.getElementById("motionEventsModal");
    if (modal && modal.style.display === "flex") renderEventsGrid();
  }

  function init(options = {}) {
    optionsRef = options || {};
    ensureModalDom();
    updateTriggerButtonUI();

    if (initialized) return;
    initialized = true;

    const btn = document.getElementById("btnMotionEvents");
    if (btn) {
      btn.addEventListener("click", openModal);
    }

    window.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        const roiModal = document.getElementById("motionRoiModal");
        if (roiModal && roiModal.style.display === "flex") {
          closeRoiModal();
        } else {
          closeModal();
        }
      }
    });

    // 首次主動拉取既有紀錄與警戒區設定
    fetch("/api/motion/events")
      .then((r) => r.json())
      .then((json) => {
        if (json && json.ok && Array.isArray(json.events)) {
          setInitialEvents(json.events);
        }
      })
      .catch(() => {});

    fetch("/api/motion/config")
      .then((r) => r.json())
      .then((json) => {
        if (json && json.ok && json.config) {
          setConfig(json.config);
        }
      })
      .catch(() => {});

    // 延遲 2.5 秒背景預載本機 AI 模型，確保監視器串流優先出畫面
    if (prefs.aiMode !== "off") {
      setTimeout(() => {
        if (prefs.aiMode !== "off") {
          ensureAiDetectorLoaded();
        }
      }, 2500);
    }

    // 2 Hz 進階異動掃描迴圈
    if (scanTimer) clearInterval(scanTimer);
    scanTimer = setInterval(scanVisibleGateCells, SCAN_INTERVAL_MS);
  }

  global.MotionDetector = {
    init,
    openModal,
    closeModal,
    openRoiModal,
    setConfig,
    onConfigUpdated,
    setInitialEvents,
    onEventAdded,
    onEventsCleared,
    _core: MotionCore
  };
})(typeof window !== "undefined" ? window : globalThis);

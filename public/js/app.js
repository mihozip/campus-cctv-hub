/**
 * Campus CCTV Hub - 開源校園監視器整合大屏核心前端
 * 特色：四分割精選 / 1大3小拖曳換位 / 主機每頁最多8畫面分頁 / 側邊隨機巡檢 / 本機 AI 異動整合
 */
(function () {
  "use strict";

  const SYSTEM_PAGE_SIZE = 8;
  const RANDOM_SLOT_COUNT = 4;

  const esc = (s) => (window.DashboardUtils ? window.DashboardUtils.escapeHtml(s) : String(s ?? ""));

  let cameraSystems = [];
  let currentPreset = [];
  let presetSlotIds = [];
  let disabledIds = new Set();
  let healthMap = {};
  let alerts = [];
  let activeCameras = [];
  let currentViewMode = "quad";
  let currentPage = 1;
  let quadFocusMode = localStorage.getItem("cctvhub_quad_focus") === "1";
  let sidebarVisible = localStorage.getItem("cctvhub_sidebar") !== "0";
  let dragSourceSlotIdx = null;
  let carouselTimer = null;
  let carouselIndex = 0;

  // 右側隨機巡檢
  let randomPaused = false;
  let randomIntervalSec = 15;
  let randomCountdown = 15;
  let randomZone = "all";
  let randomTimer = null;
  let randomSlotIndex = 0;
  let randomSlots = [];

  // 全螢幕彈窗狀態
  let modalCam = null;
  let modalInstance = null;
  let modalZoomCtrl = null;
  let modalStatsTimer = null;
  let modalStatsVisible = false;

  let toastTimer = null;
  function showToast(msg) {
    const el = document.getElementById("toast");
    if (!el) return;
    el.textContent = msg;
    el.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove("show"), 3200);
  }

  function formatNow() {
    const d = new Date();
    const p = (n) => String(n).padStart(2, "0");
    return `${d.getFullYear()}/${p(d.getMonth() + 1)}/${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  }

  function getAllCameras(includeDisabled = false) {
    const list = [];
    cameraSystems.forEach((sys) => {
      (sys.channels || []).forEach((ch) => {
        const isDis = Boolean(ch.disabled || disabledIds.has(ch.id));
        if (!includeDisabled && isDis) return;
        list.push({ ...ch, disabled: isDis, sysId: sys.id, sysName: sys.name });
      });
    });
    return list;
  }

  function releaseStreams(el) {
    if (window.Go2RtcPlayer && typeof window.Go2RtcPlayer.releaseIn === "function") {
      window.Go2RtcPlayer.releaseIn(el);
    }
  }

  function mountStream(container, cam, bgEl, objectFit = "cover") {
    if (!window.Go2RtcPlayer || !cam || !cam.streamName) return null;
    return window.Go2RtcPlayer.mount(container, cam.streamName, {
      objectFit,
      preferMode: "webrtc",
      onStatus: (state, text) => {
        if (!bgEl) return;
        if (state === "playing") bgEl.style.opacity = "0";
        else {
          bgEl.style.opacity = "1";
          bgEl.innerHTML = `<span>📹 ${esc(text || "連線中...")}</span>`;
        }
      }
    });
  }

  function isPaginated() {
    return currentViewMode !== "quad" && currentViewMode !== "carousel" && activeCameras.length > SYSTEM_PAGE_SIZE;
  }

  function renderPaginationBar(totalCount) {
    const bar = document.getElementById("cctvPaginationBar");
    if (!bar) return;
    if (!isPaginated() || totalCount <= SYSTEM_PAGE_SIZE) {
      bar.style.display = "none";
      bar.innerHTML = "";
      return;
    }

    const totalPages = Math.max(1, Math.ceil(totalCount / SYSTEM_PAGE_SIZE));
    currentPage = Math.max(1, Math.min(totalPages, currentPage));
    const startIdx = (currentPage - 1) * SYSTEM_PAGE_SIZE + 1;
    const endIdx = Math.min(totalCount, currentPage * SYSTEM_PAGE_SIZE);
    const sysObj = cameraSystems.find((s) => s.id === currentViewMode);
    const title = sysObj ? esc(sysObj.name) : "主機畫面";

    let pageBtns = "";
    for (let p = 1; p <= totalPages; p++) {
      pageBtns += `<button class="pg-page-btn${p === currentPage ? " active" : ""}" data-page="${p}">第 ${p} 頁</button>`;
    }

    bar.style.display = "flex";
    bar.innerHTML = `
      <div class="pg-group">
        <span class="pg-info">📹 ${title} ｜ 第 ${currentPage} / ${totalPages} 頁</span>
        <span class="pg-sub">（顯示第 ${startIdx}～${endIdx} 路，共 ${totalCount} 路｜每頁最多 ${SYSTEM_PAGE_SIZE} 畫面）</span>
      </div>
      <div class="pg-group">
        <button class="pg-btn" id="btnPgPrev" ${currentPage <= 1 ? "disabled" : ""}>◀ 上一頁</button>
        ${pageBtns}
        <button class="pg-btn" id="btnPgNext" ${currentPage >= totalPages ? "disabled" : ""}>下一頁 ▶</button>
      </div>
    `;

    bar.querySelectorAll(".pg-page-btn").forEach((b) => {
      b.addEventListener("click", () => {
        currentPage = parseInt(b.dataset.page, 10) || 1;
        renderGrid();
      });
    });
    const prev = document.getElementById("btnPgPrev");
    const next = document.getElementById("btnPgNext");
    if (prev) prev.addEventListener("click", () => { if (currentPage > 1) { currentPage--; renderGrid(); } });
    if (next) next.addEventListener("click", () => { if (currentPage < totalPages) { currentPage++; renderGrid(); } });
  }

  function renderGrid() {
    const grid = document.getElementById("cctvGrid");
    if (!grid) return;
    releaseStreams(grid);
    grid.innerHTML = "";

    // 尚未設定任何錄影主機時顯示親切的首次導引
    if (cameraSystems.length === 0) {
      renderPaginationBar(0);
      grid.className = "cctv-grid single-mode";
      grid.innerHTML = `
        <div class="hub-welcome">
          <div style="font-size: 46px;">🛠️</div>
          <h2 style="font-size: 20px;">歡迎使用 Campus CCTV Hub 開源監視器整合大屏</h2>
          <p style="font-size: 13.5px; color: #94a3b8; max-width: 520px; line-height: 1.6;">
            目前尚未設定校內錄影主機。點擊下方按鈕開啟設定精靈，只要輸入 NVR 的校內 IP、帳號密碼與路數（支援自動偵測 RTSP 路徑格式），3 分鐘內就能完成整合！
          </p>
          <a href="/setup.html" class="hub-btn primary" style="padding: 10px 20px; font-size: 14px;">🚀 立即前往設定校內主機 IP</a>
        </div>
      `;
      return;
    }

    let displayCameras = activeCameras;
    if (isPaginated()) {
      renderPaginationBar(activeCameras.length);
      const off = (currentPage - 1) * SYSTEM_PAGE_SIZE;
      displayCameras = activeCameras.slice(off, off + SYSTEM_PAGE_SIZE);
    } else {
      renderPaginationBar(0);
    }

    const count = displayCameras.length;
    const isQuad = currentViewMode === "quad" && count === 4;
    if (isQuad && quadFocusMode) grid.className = "cctv-grid quad-focus-mode";
    else if (count <= 1) grid.className = "cctv-grid single-mode";
    else if (count <= 4) grid.className = "cctv-grid quad-mode";
    else if (count <= 6) grid.className = "cctv-grid hexa-mode";
    else grid.className = "cctv-grid octo-mode";

    const btnQuad = document.getElementById("btnQuadLayoutToggle");
    if (btnQuad) {
      btnQuad.style.display = currentViewMode === "quad" ? "" : "none";
      btnQuad.classList.toggle("active", quadFocusMode);
    }

    const nowStr = formatNow();
    displayCameras.forEach((cam, idx) => {
      const cell = document.createElement("div");
      cell.className = "cctv-cell";
      cell._camData = cam;

      const bg = document.createElement("div");
      bg.className = "cctv-bg-placeholder";
      bg.innerHTML = "<span>📹 連線中...</span>";
      cell.appendChild(bg);

      mountStream(cell, cam, bg, "cover");

      const top = document.createElement("div");
      top.className = "cctv-overlay-top";
      top.innerHTML = `
        <span class="cctv-cam-name">${esc(cam.name)}</span>
        <span class="cctv-live-tag"><span class="cctv-live-dot"></span>LIVE</span>
      `;
      cell.appendChild(top);

      const bot = document.createElement("div");
      bot.className = "cctv-overlay-bottom";
      bot.innerHTML = `
        <span class="cctv-timestamp">${nowStr}</span>
        <span class="cctv-timestamp">CH${Number(cam.chNum) || idx + 1}</span>
      `;
      cell.appendChild(bot);

      if (isQuad) {
        cell.draggable = true;
        cell.addEventListener("dragstart", () => { dragSourceSlotIdx = idx; });
        cell.addEventListener("dragover", (e) => {
          if (dragSourceSlotIdx === null || dragSourceSlotIdx === idx) return;
          e.preventDefault();
          cell.classList.add("is-drag-over");
        });
        cell.addEventListener("dragleave", () => cell.classList.remove("is-drag-over"));
        cell.addEventListener("drop", (e) => {
          e.preventDefault();
          cell.classList.remove("is-drag-over");
          if (dragSourceSlotIdx !== null && dragSourceSlotIdx !== idx) {
            swapPresetSlots(dragSourceSlotIdx, idx);
          }
          dragSourceSlotIdx = null;
        });
      }

      cell.addEventListener("click", () => openModal(cam));
      grid.appendChild(cell);
    });
  }

  async function swapPresetSlots(fromIdx, toIdx) {
    const next = [...presetSlotIds];
    if (!next[fromIdx] || !next[toIdx]) return;
    [next[fromIdx], next[toIdx]] = [next[toIdx], next[fromIdx]];
    try {
      const res = await fetch("/api/cameras/config", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ presetSlotIds: next })
      });
      const json = await res.json();
      if (json.ok) showToast("✅ 已互換首頁四分割順序");
    } catch (_) {}
  }

  function switchView(mode) {
    currentViewMode = mode;
    currentPage = 1;
    if (carouselTimer) {
      clearInterval(carouselTimer);
      carouselTimer = null;
    }

    if (mode === "quad") {
      activeCameras = [...currentPreset];
    } else if (mode === "carousel") {
      const pool = getAllCameras(false);
      carouselIndex = 0;
      activeCameras = pool.slice(0, 4);
      if (pool.length > 4) {
        carouselTimer = setInterval(() => {
          if (document.hidden) return;
          const all = getAllCameras(false);
          if (all.length === 0) return;
          carouselIndex = (carouselIndex + 4) % all.length;
          activeCameras = all.slice(carouselIndex, carouselIndex + 4);
          renderGrid();
        }, 10000);
      }
    } else {
      const sys = cameraSystems.find((s) => s.id === mode);
      activeCameras = sys ? sys.channels.filter((c) => !c.disabled && !disabledIds.has(c.id)) : [];
    }

    document.querySelectorAll("#cctvZoneBar .zone-pill").forEach((p) => {
      p.classList.toggle("active", p.dataset.view === mode);
    });
    renderGrid();
  }

  function renderZoneBar() {
    const bar = document.getElementById("cctvZoneBar");
    const randSel = document.getElementById("randomZoneFilter");
    if (!bar) return;

    const pills = [
      `<button class="zone-pill${currentViewMode === "quad" ? " active" : ""}" data-view="quad">🚪 四分割精選 <span class="zone-count">${currentPreset.length}路</span></button>`
    ];
    cameraSystems.forEach((sys) => {
      const enabledCount = (sys.channels || []).filter((c) => !c.disabled && !disabledIds.has(c.id)).length;
      pills.push(
        `<button class="zone-pill${currentViewMode === sys.id ? " active" : ""}" data-view="${esc(sys.id)}">📹 ${esc(sys.shortName || sys.name)} <span class="zone-count">${enabledCount}路</span></button>`
      );
    });
    if (cameraSystems.length > 0) {
      pills.push(`<button class="zone-pill${currentViewMode === "carousel" ? " active" : ""}" data-view="carousel">🔄 自動巡檢輪播</button>`);
    }
    bar.innerHTML = pills.join("");
    bar.querySelectorAll(".zone-pill").forEach((p) => {
      p.addEventListener("click", () => switchView(p.dataset.view));
    });

    if (randSel) {
      const prev = randomZone;
      randSel.innerHTML = `<option value="all">全部主機</option>` +
        cameraSystems.map((s) => `<option value="${esc(s.id)}">${esc(s.shortName || s.name)}</option>`).join("");
      randSel.value = cameraSystems.some((s) => s.id === prev) ? prev : "all";
      randomZone = randSel.value;
    }
  }

  // 右側隨機巡檢
  function pickRandomCams(count, excludeIds = new Set()) {
    let pool = getAllCameras(false).filter((c) => randomZone === "all" || c.sysId === randomZone);
    const activeIds = new Set(activeCameras.slice(0, SYSTEM_PAGE_SIZE).map((c) => c.id));
    let filtered = pool.filter((c) => !activeIds.has(c.id) && !excludeIds.has(c.id));
    if (filtered.length < count) filtered = pool.filter((c) => !excludeIds.has(c.id));
    if (filtered.length === 0) filtered = pool;
    const copy = [...filtered].sort(() => Math.random() - 0.5);
    return copy.slice(0, count);
  }

  function renderRandomSidebar(singleSlot = -1) {
    const listEl = document.getElementById("cctvRandomList");
    if (!listEl || !sidebarVisible) return;

    const all = getAllCameras(false);
    if (all.length === 0) {
      releaseStreams(listEl);
      listEl.innerHTML = `<div style="display:grid;place-items:center;color:#64748b;font-size:12px;">尚無可用鏡頭</div>`;
      return;
    }

    if (singleSlot < 0 || randomSlots.length !== RANDOM_SLOT_COUNT) {
      releaseStreams(listEl);
      listEl.innerHTML = "";
      randomSlots = [];
      const cams = pickRandomCams(RANDOM_SLOT_COUNT);
      for (let i = 0; i < RANDOM_SLOT_COUNT; i++) {
        const card = document.createElement("div");
        card.className = "random-slot-card";
        listEl.appendChild(card);
        randomSlots.push({ card, cam: null });
        if (cams[i]) mountRandomSlot(i, cams[i]);
      }
    } else {
      const exclude = new Set(randomSlots.map((s) => s.cam && s.cam.id).filter(Boolean));
      const [nextCam] = pickRandomCams(1, exclude);
      if (nextCam) mountRandomSlot(singleSlot, nextCam);
    }
  }

  function mountRandomSlot(idx, cam) {
    const slot = randomSlots[idx];
    if (!slot || !cam) return;
    releaseStreams(slot.card);
    slot.card.innerHTML = "";
    slot.cam = cam;

    const bg = document.createElement("div");
    bg.className = "cctv-bg-placeholder";
    bg.innerHTML = "<span>📹 載入中...</span>";
    slot.card.appendChild(bg);
    mountStream(slot.card, cam, bg, "cover");

    const label = document.createElement("div");
    label.className = "cctv-overlay-top";
    label.innerHTML = `<span class="cctv-cam-name" style="font-size:11px;">${esc(cam.name)}</span>`;
    slot.card.appendChild(label);
    slot.card.onclick = () => openModal(cam);
  }

  function syncSidebarVisibility() {
    const main = document.getElementById("hubMain");
    const side = document.getElementById("cctvRandomSidebar");
    const btn = document.getElementById("btnToggleSidebar");
    const show = sidebarVisible && cameraSystems.length > 0;
    if (main) main.classList.toggle("no-sidebar", !show);
    if (side) side.style.display = show ? "flex" : "none";
    if (btn) btn.classList.toggle("active", sidebarVisible);

    if (show) {
      renderRandomSidebar(-1);
    } else {
      releaseStreams(document.getElementById("cctvRandomList"));
    }
  }

  function startRandomTicker() {
    if (randomTimer) clearInterval(randomTimer);
    randomTimer = setInterval(() => {
      if (!sidebarVisible || randomPaused || document.hidden || cameraSystems.length === 0) return;
      randomCountdown--;
      if (randomCountdown <= 0) {
        randomCountdown = randomIntervalSec;
        renderRandomSidebar(randomSlotIndex % RANDOM_SLOT_COUNT);
        randomSlotIndex++;
      }
      const b = document.getElementById("randomRotateBadge");
      if (b) b.textContent = randomPaused ? "暫停" : `${randomCountdown}s`;
    }, 1000);
  }

  // 全螢幕彈窗
  function openModal(cam) {
    if (!cam) return;
    modalCam = cam;
    const modal = document.getElementById("cctvModal");
    const stage = document.getElementById("modalStreamStage");
    document.getElementById("modalCamTitle").textContent = cam.name;
    document.getElementById("modalCamMeta").textContent = `${cam.sysName || ""} · CH${cam.chNum || ""}`;
    modal.style.display = "flex";
    modal.classList.add("active");

    releaseStreams(stage);
    const statsEl = document.getElementById("modalStatsOverlay");
    stage.innerHTML = "";
    stage.appendChild(statsEl);
    statsEl.style.display = modalStatsVisible ? "block" : "none";

    modalInstance = mountStream(stage, cam, null, "contain");
    if (window.Go2RtcPlayer && window.Go2RtcPlayer.attachZoomPan) {
      modalZoomCtrl = window.Go2RtcPlayer.attachZoomPan(stage);
    }
    if (modalStatsTimer) clearInterval(modalStatsTimer);
    modalStatsTimer = setInterval(async () => {
      if (!modalStatsVisible || !modalInstance) return;
      const st = await modalInstance.getStats();
      statsEl.innerHTML = `模式：${esc(st.mode)}<br>解析度：${st.width}×${st.height}<br>FPS：${st.fps ?? "--"}<br>碼率：${st.bitrateKbps ? st.bitrateKbps + " kbps" : "--"}<br>編碼：${esc(st.codec || "--")}`;
    }, 1200);
  }

  function closeModal() {
    const modal = document.getElementById("cctvModal");
    const stage = document.getElementById("modalStreamStage");
    if (modalStatsTimer) { clearInterval(modalStatsTimer); modalStatsTimer = null; }
    if (modalZoomCtrl && modalZoomCtrl.destroy) { modalZoomCtrl.destroy(); modalZoomCtrl = null; }
    releaseStreams(stage);
    modalInstance = null;
    modalCam = null;
    if (modal) {
      modal.style.display = "none";
      modal.classList.remove("active");
    }
  }

  // 預設與鏡頭管理彈窗
  function openConfigModal() {
    const modal = document.getElementById("cctvConfigModal");
    const allCams = getAllCameras(true);
    for (let i = 0; i < 4; i++) {
      const sel = document.getElementById(`slotSelect${i}`);
      if (!sel) continue;
      sel.innerHTML = allCams.map((c) => `<option value="${esc(c.id)}">${esc(c.name)} (${esc(c.sysName)} CH${c.chNum})</option>`).join("");
      if (presetSlotIds[i]) sel.value = presetSlotIds[i];
    }

    const listEl = document.getElementById("configCamList");
    listEl.innerHTML = allCams.map((c) => `
      <div class="config-cam-row" data-id="${esc(c.id)}">
        <input type="checkbox" class="cfg-chk-enable" ${c.disabled ? "" : "checked"} title="勾選顯示／取消隱藏">
        <input type="text" class="cfg-inp-name" value="${esc(c.name)}">
        <button type="button" class="hub-btn sm cfg-btn-save">存</button>
      </div>
    `).join("");

    listEl.querySelectorAll(".config-cam-row").forEach((row) => {
      const id = row.dataset.id;
      row.querySelector(".cfg-chk-enable").addEventListener("change", async (e) => {
        await fetch("/api/cameras/toggle_disable", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ id, disabled: !e.target.checked })
        });
      });
      row.querySelector(".cfg-btn-save").addEventListener("click", async () => {
        const name = row.querySelector(".cfg-inp-name").value.trim();
        if (!name) return;
        const r = await fetch("/api/cameras/rename", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ id, name })
        });
        const j = await r.json();
        if (j.ok) showToast(`✅ 已改名為「${name}」`);
      });
    });

    modal.style.display = "flex";
  }

  function applyCameraPayload(payload) {
    if (!payload) return;
    if (payload.site) {
      document.getElementById("siteTitle").textContent = payload.site.name || "校園監視器整合大屏";
      document.getElementById("siteSubtitle").textContent = payload.site.subtitle || "Campus CCTV Hub";
      document.title = `${payload.site.name || "校園監視器整合大屏"} ｜ Campus CCTV Hub`;
    }
    cameraSystems = Array.isArray(payload.systems) ? payload.systems : [];
    currentPreset = Array.isArray(payload.preset) ? payload.preset : [];
    presetSlotIds = Array.isArray(payload.presetSlotIds) ? payload.presetSlotIds : [];
    disabledIds = new Set(payload.disabledIds || []);
    if (payload.healthMap) healthMap = payload.healthMap;
    if (Array.isArray(payload.alerts)) alerts = payload.alerts;

    const totalCh = getAllCameras(false).length;
    document.getElementById("camSummaryBadge").textContent =
      cameraSystems.length > 0 ? `${cameraSystems.length} 主機 / ${totalCh} 路啟用` : "尚未設定主機";

    const alertEl = document.getElementById("cctvAlertBanner");
    if (alertEl) {
      if (alerts.length > 0) {
        alertEl.style.display = "block";
        alertEl.textContent = "⚠️ " + alerts.map((a) => a.message).join(" ｜ ");
      } else {
        alertEl.style.display = "none";
      }
    }

    renderZoneBar();
    if (currentViewMode === "quad") {
      activeCameras = [...currentPreset];
    } else if (currentViewMode !== "carousel") {
      const sys = cameraSystems.find((s) => s.id === currentViewMode);
      if (sys) activeCameras = sys.channels.filter((c) => !c.disabled && !disabledIds.has(c.id));
      else { currentViewMode = "quad"; activeCameras = [...currentPreset]; }
    }
    renderGrid();
    syncSidebarVisibility();
  }

  function connectWs() {
    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    const ws = new WebSocket(`${proto}//${location.host}/`);
    ws.onmessage = (ev) => {
      try {
        const msg = JSON.parse(ev.data);
        if (msg.type === "INITIAL_STATE") {
          if (msg.payload.cameras) applyCameraPayload(msg.payload.cameras);
          if (msg.payload.motionEvents && window.MotionDetector) window.MotionDetector.setInitialEvents(msg.payload.motionEvents);
          if (msg.payload.motionConfig && window.MotionDetector) window.MotionDetector.setConfig(msg.payload.motionConfig);
        } else if (msg.type === "CAMERA_CONFIG_UPDATED") {
          applyCameraPayload(msg.payload);
        } else if (msg.type === "CAMERA_ALERTS_UPDATED") {
          alerts = Array.isArray(msg.payload) ? msg.payload : [];
          const alertEl = document.getElementById("cctvAlertBanner");
          if (alertEl) {
            alertEl.style.display = alerts.length ? "block" : "none";
            alertEl.textContent = alerts.length ? "⚠️ " + alerts.map((a) => a.message).join(" ｜ ") : "";
          }
        } else if (msg.type === "MOTION_EVENT_ADDED" && window.MotionDetector) {
          window.MotionDetector.onEventAdded(msg.payload);
        } else if (msg.type === "MOTION_EVENTS_CLEARED" && window.MotionDetector) {
          window.MotionDetector.onEventsCleared();
        } else if (msg.type === "MOTION_CONFIG_UPDATED" && window.MotionDetector) {
          window.MotionDetector.onConfigUpdated(msg.payload);
        }
      } catch (_) {}
    };
    ws.onclose = () => setTimeout(connectWs, 4000);
  }

  // 事件綁定
  document.getElementById("btnQuadLayoutToggle").addEventListener("click", () => {
    quadFocusMode = !quadFocusMode;
    localStorage.setItem("cctvhub_quad_focus", quadFocusMode ? "1" : "0");
    renderGrid();
  });
  document.getElementById("btnToggleSidebar").addEventListener("click", () => {
    sidebarVisible = !sidebarVisible;
    localStorage.setItem("cctvhub_sidebar", sidebarVisible ? "1" : "0");
    syncSidebarVisibility();
  });
  document.getElementById("btnRandomShuffleNow").addEventListener("click", () => {
    randomCountdown = randomIntervalSec;
    renderRandomSidebar(-1);
  });
  document.getElementById("btnRandomPause").addEventListener("click", (e) => {
    randomPaused = !randomPaused;
    e.target.textContent = randomPaused ? "▶" : "⏸";
  });
  document.getElementById("randomZoneFilter").addEventListener("change", (e) => {
    randomZone = e.target.value;
    renderRandomSidebar(-1);
  });
  document.getElementById("randomIntervalSelect").addEventListener("change", (e) => {
    randomIntervalSec = parseInt(e.target.value, 10) || 15;
    randomCountdown = randomIntervalSec;
  });

  document.getElementById("btnCloseModal").addEventListener("click", closeModal);
  document.getElementById("cctvModal").addEventListener("click", (e) => { if (e.target.id === "cctvModal") closeModal(); });
  document.getElementById("btnModalStats").addEventListener("click", () => {
    modalStatsVisible = !modalStatsVisible;
    document.getElementById("modalStatsOverlay").style.display = modalStatsVisible ? "block" : "none";
  });
  document.getElementById("btnModalSnapshot").addEventListener("click", () => {
    if (!window.Go2RtcPlayer || !modalCam) return;
    const r = window.Go2RtcPlayer.captureSnapshot(document.getElementById("modalStreamStage"), modalCam.name);
    showToast(r.ok ? `📷 已下載截圖：${r.filename}` : `⚠️ ${r.error}`);
  });
  document.getElementById("btnModalRename").addEventListener("click", async () => {
    if (!modalCam) return;
    const nextName = prompt("輸入新的鏡頭名稱：", modalCam.name);
    if (!nextName || !nextName.trim()) return;
    const r = await fetch("/api/cameras/rename", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: modalCam.id, name: nextName.trim() })
    });
    const j = await r.json();
    if (j.ok) {
      document.getElementById("modalCamTitle").textContent = nextName.trim();
      showToast("✅ 已更新名稱");
    }
  });

  document.getElementById("btnCctvConfig").addEventListener("click", openConfigModal);
  document.getElementById("btnCloseConfigModal").addEventListener("click", () => {
    document.getElementById("cctvConfigModal").style.display = "none";
  });
  document.getElementById("btnSavePresets").addEventListener("click", async () => {
    const ids = [0, 1, 2, 3].map((i) => document.getElementById(`slotSelect${i}`).value).filter(Boolean);
    const r = await fetch("/api/cameras/config", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ presetSlotIds: ids })
    });
    const j = await r.json();
    if (j.ok) {
      showToast("✅ 已儲存首頁四分割預設");
      document.getElementById("cctvConfigModal").style.display = "none";
    }
  });
  document.getElementById("btnSweepNow").addEventListener("click", async () => {
    await fetch("/api/cameras/sweep", { method: "POST" });
    showToast("🩺 已啟動全校頻道背景健康巡檢");
  });
  document.getElementById("btnAutoHideNoSig").addEventListener("click", async () => {
    const r = await fetch("/api/cameras/auto_hide_nosignal", { method: "POST" });
    const j = await r.json();
    if (j.ok) showToast(j.newlyHidden > 0 ? `🧹 已隱藏 ${j.newlyHidden} 路空頻道` : "ℹ️ 目前無待隱藏的無訊號頻道");
  });

  // 快搜與鍵盤快捷鍵
  const qsInput = document.getElementById("cctvQuickSearch");
  const qsDrop = document.getElementById("cctvQuickSearchDropdown");
  qsInput.addEventListener("input", () => {
    const q = qsInput.value.trim().toLowerCase();
    if (!q) { qsDrop.style.display = "none"; return; }
    const hits = getAllCameras(false).filter((c) =>
      `${c.name} ${c.sysName} ch${c.chNum}`.toLowerCase().includes(q)
    ).slice(0, 12);
    qsDrop.innerHTML = hits.length
      ? hits.map((c) => `<div class="hub-search-item" data-id="${esc(c.id)}"><strong>${esc(c.name)}</strong><span style="color:#94a3b8;font-size:11px;">${esc(c.sysName)} CH${c.chNum}</span></div>`).join("")
      : `<div class="hub-search-item" style="color:#94a3b8;">找不到符合的鏡頭</div>`;
    qsDrop.style.display = "block";
    qsDrop.querySelectorAll("[data-id]").forEach((el) => {
      el.addEventListener("click", () => {
        const found = getAllCameras(false).find((c) => c.id === el.dataset.id);
        qsDrop.style.display = "none";
        qsInput.value = "";
        if (found) openModal(found);
      });
    });
  });

  window.addEventListener("keydown", (e) => {
    if (e.target && /INPUT|TEXTAREA|SELECT/.test(e.target.tagName)) return;
    if (e.key === "/") { e.preventDefault(); qsInput.focus(); return; }
    if (e.key === "Escape") { closeModal(); return; }
    if (isPaginated()) {
      const totalPages = Math.max(1, Math.ceil(activeCameras.length / SYSTEM_PAGE_SIZE));
      if (e.key === "ArrowLeft" && currentPage > 1) { currentPage--; renderGrid(); }
      else if (e.key === "ArrowRight" && currentPage < totalPages) { currentPage++; renderGrid(); }
    }
  });

  // 時鐘與時間戳更新
  setInterval(() => {
    const now = formatNow();
    const clk = document.getElementById("hubClock");
    if (clk) clk.textContent = now.slice(11);
    document.querySelectorAll("#cctvGrid .cctv-timestamp:first-child").forEach((el) => { el.textContent = now; });
  }, 1000);

  // 啟動
  if (window.MotionDetector) {
    window.MotionDetector.init({
      onToast: showToast,
      onOpenCamera: (id) => {
        const found = getAllCameras(true).find((c) => c.id === id);
        if (found) openModal(found);
      }
    });
  }
  fetch("/api/cameras").then((r) => r.json()).then((j) => { if (j.ok) applyCameraPayload(j); }).catch(() => {});
  connectWs();
  startRandomTicker();
})();

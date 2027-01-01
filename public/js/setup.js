/**
 * Campus CCTV Hub - 網頁版 NVR 主機設定精靈前端控制
 */
(function () {
  "use strict";

  let vendorPresets = {};
  let hosts = [];
  let adminProtected = false;

  const esc = (s) => String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

  let toastTimer = null;
  function showToast(msg) {
    const el = document.getElementById("toast");
    if (!el) return;
    el.textContent = msg;
    el.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove("show"), 3400);
  }

  function getAdminHeaders(base = {}) {
    const headers = { ...base };
    const tokenInput = document.getElementById("inpAdminToken");
    const token = tokenInput ? tokenInput.value.trim() : "";
    if (token) headers["x-admin-token"] = token;
    return headers;
  }

  function createBlankHost(index) {
    const letter = String.fromCharCode(65 + (index % 26));
    const preset = vendorPresets.profile_chid || Object.values(vendorPresets)[0] || {
      key: "profile_chid",
      name: "RTSP 格式 A：/chID={ch}&streamType=main",
      rtspTemplate: "rtsp://{account}:{rtspPass}@{ip}:{rtspPort}/chID={ch}&streamType=main",
      fallbackRtspTemplate: "rtsp://{account}:{rtspPass}@{ip}:{rtspPort}/chID={ch}&streamType=sub",
      defaultRtspPort: 554,
      defaultWebPort: 80
    };
    return {
      id: `sys_${letter.toLowerCase()}_${Date.now().toString(36).slice(-3)}`,
      prefix: letter.toLowerCase(),
      code: `主機 ${letter}`,
      name: `主機 ${letter}：校內監控`,
      shortName: `區域 ${letter}`,
      location: "",
      ip: "",
      rtspPort: preset.defaultRtspPort || 554,
      webPort: preset.defaultWebPort || 80,
      account: "admin",
      rtspPass: "",
      hasPassword: false,
      vendorKey: preset.key,
      vendor: preset.name,
      channelsCount: 8,
      rtspTemplate: preset.rtspTemplate,
      fallbackRtspTemplate: preset.fallbackRtspTemplate || "",
      defaultNames: {},
      _isNew: true
    };
  }

  function collectHostValuesFromDom() {
    const cards = document.querySelectorAll(".setup-host-card");
    cards.forEach((card, idx) => {
      const h = hosts[idx];
      if (!h) return;
      h.name = card.querySelector('[data-field="name"]').value.trim();
      h.shortName = card.querySelector('[data-field="shortName"]').value.trim();
      h.ip = card.querySelector('[data-field="ip"]').value.trim();
      h.rtspPort = parseInt(card.querySelector('[data-field="rtspPort"]').value, 10) || 554;
      h.webPort = parseInt(card.querySelector('[data-field="webPort"]').value, 10) || 80;
      h.channelsCount = Math.min(64, Math.max(1, parseInt(card.querySelector('[data-field="channelsCount"]').value, 10) || 4));
      h.account = card.querySelector('[data-field="account"]').value.trim() || "admin";
      h.rtspPass = card.querySelector('[data-field="rtspPass"]').value;
      h.vendorKey = card.querySelector('[data-field="vendorKey"]').value;
      const preset = vendorPresets[h.vendorKey];
      h.vendor = preset ? preset.name : h.vendorKey;
      h.rtspTemplate = card.querySelector('[data-field="rtspTemplate"]').value.trim();
      h.fallbackRtspTemplate = card.querySelector('[data-field="fallbackRtspTemplate"]').value.trim();
    });
  }

  function renderHosts() {
    const listEl = document.getElementById("hostsList");
    const emptyEl = document.getElementById("emptyHostsTip");
    if (!listEl) return;

    if (hosts.length === 0) {
      listEl.innerHTML = "";
      if (emptyEl) emptyEl.style.display = "block";
      return;
    }
    if (emptyEl) emptyEl.style.display = "none";

    const vendorOptionsHtml = Object.values(vendorPresets)
      .map((v) => `<option value="${esc(v.key)}">${esc(v.name)}</option>`)
      .join("");

    listEl.innerHTML = hosts.map((h, idx) => `
      <div class="setup-host-card" data-idx="${idx}">
        <div class="setup-host-head">
          <div class="setup-host-title">
            <span class="host-num">#${idx + 1}</span>
            <strong>${esc(h.name || `主機 ${idx + 1}`)}</strong>
          </div>
          <div class="setup-host-actions">
            <button type="button" class="hub-btn sm" data-action="auto-detect">✨ 自動偵測路徑</button>
            <button type="button" class="hub-btn sm primary" data-action="test-rtsp">🔍 測試連線</button>
            <button type="button" class="hub-btn sm danger" data-action="remove">🗑️ 刪除</button>
          </div>
        </div>

        <div class="setup-grid-4">
          <label class="setup-field">
            <span>主機名稱</span>
            <input type="text" data-field="name" value="${esc(h.name)}" placeholder="例如：主機 A：校門口">
          </label>
          <label class="setup-field">
            <span>分區標籤簡稱</span>
            <input type="text" data-field="shortName" value="${esc(h.shortName)}" placeholder="例如：校門口">
          </label>
          <label class="setup-field">
            <span>RTSP 路徑範本</span>
            <select data-field="vendorKey">${vendorOptionsHtml}</select>
          </label>
          <label class="setup-field">
            <span>頻道數（路數）</span>
            <input type="number" data-field="channelsCount" min="1" max="64" value="${Number(h.channelsCount) || 4}">
          </label>
        </div>

        <div class="setup-grid-4">
          <label class="setup-field">
            <span>校內 IP 位址 *</span>
            <input type="text" data-field="ip" value="${esc(h.ip)}" placeholder="例如：192.168.1.100">
          </label>
          <label class="setup-field">
            <span>RTSP Port</span>
            <input type="number" data-field="rtspPort" min="1" max="65535" value="${Number(h.rtspPort) || 554}">
          </label>
          <label class="setup-field">
            <span>登入帳號</span>
            <input type="text" data-field="account" value="${esc(h.account || "admin")}" placeholder="admin">
          </label>
          <label class="setup-field">
            <span>登入密碼${h.hasPassword && !h._isNew ? "（留空沿用原密碼）" : ""}</span>
            <input type="password" data-field="rtspPass" value="${esc(h.rtspPass || "")}" placeholder="${h.hasPassword && !h._isNew ? "••••••••（留空不變更）" : "請輸入主機密碼"}">
          </label>
        </div>

        <details class="setup-advanced">
          <summary>⚙️ 進階設定（RTSP 主／備援碼流範本與 Web 管理埠）</summary>
          <div class="setup-grid-3" style="margin-top: 10px;">
            <label class="setup-field">
              <span>主碼流 RTSP 範本</span>
              <input type="text" data-field="rtspTemplate" value="${esc(h.rtspTemplate)}">
            </label>
            <label class="setup-field">
              <span>備援子碼流範本（選填）</span>
              <input type="text" data-field="fallbackRtspTemplate" value="${esc(h.fallbackRtspTemplate || "")}">
            </label>
            <label class="setup-field">
              <span>Web 管理 Port</span>
              <input type="number" data-field="webPort" min="1" max="65535" value="${Number(h.webPort) || 80}">
            </label>
          </div>
        </details>

        <div class="setup-test-result" data-role="test-result" style="display: none;"></div>
      </div>
    `).join("");

    // 套用 select 選中值與綁定事件
    listEl.querySelectorAll(".setup-host-card").forEach((card, idx) => {
      const h = hosts[idx];
      const vendorSel = card.querySelector('[data-field="vendorKey"]');
      vendorSel.value = vendorPresets[h.vendorKey] ? h.vendorKey : "custom";

      vendorSel.addEventListener("change", () => {
        const preset = vendorPresets[vendorSel.value];
        if (preset) {
          card.querySelector('[data-field="rtspTemplate"]').value = preset.rtspTemplate;
          card.querySelector('[data-field="fallbackRtspTemplate"]').value = preset.fallbackRtspTemplate || "";
        }
      });

      card.querySelector('[data-action="remove"]').addEventListener("click", () => {
        collectHostValuesFromDom();
        hosts.splice(idx, 1);
        renderHosts();
      });

      const runProbe = async (autoDetect) => {
        collectHostValuesFromDom();
        const cur = hosts[idx];
        const resEl = card.querySelector('[data-role="test-result"]');
        if (!cur.ip) {
          resEl.style.display = "block";
          resEl.className = "setup-test-result err";
          resEl.textContent = "⚠️ 請先填入校內主機 IP 位址";
          return;
        }
        resEl.style.display = "block";
        resEl.className = "setup-test-result loading";
        resEl.textContent = autoDetect
          ? `⏳ 正在自動探測 ${cur.ip}:${cur.rtspPort} 符合的 RTSP 路徑格式...`
          : `⏳ 正在測試連線 ${cur.ip}:${cur.rtspPort} (CH1)...`;

        try {
          const r = await fetch("/api/setup/test-rtsp", {
            method: "POST",
            headers: getAdminHeaders({ "Content-Type": "application/json" }),
            body: JSON.stringify({
              ip: cur.ip,
              rtspPort: cur.rtspPort,
              account: cur.account,
              rtspPass: cur.rtspPass,
              existingSystemId: cur._isNew ? "" : cur.id,
              vendorKey: cur.vendorKey,
              rtspTemplate: cur.rtspTemplate,
              autoDetect,
              ch: 1
            })
          });
          const data = await r.json();
          if (!data.ok) throw new Error(data.error || "探測失敗");

          if (autoDetect) {
            if (data.matched) {
              const m = data.matched;
              cur.vendorKey = m.vendorKey;
              cur.vendor = m.vendorName;
              cur.rtspTemplate = m.rtspTemplate;
              cur.fallbackRtspTemplate = m.fallbackRtspTemplate || "";
              vendorSel.value = m.vendorKey;
              card.querySelector('[data-field="rtspTemplate"]').value = m.rtspTemplate;
              card.querySelector('[data-field="fallbackRtspTemplate"]').value = cur.fallbackRtspTemplate;
              resEl.className = "setup-test-result ok";
              resEl.textContent = `✅ 自動偵測成功！格式：${m.vendorName} ｜ 編碼：${m.codec} ｜ 延遲：${m.latencyMs}ms（已自動套用範本）`;
            } else {
              const summary = (data.results || []).map((x) => `${x.vendorKey}: ${x.error || x.statusCode}`).join("；");
              resEl.className = "setup-test-result err";
              resEl.textContent = `❌ 無法自動匹配預設路徑格式（${summary}），請確認 IP／帳號密碼或手動填寫自訂 RTSP URI`;
            }
          } else {
            const tr = data.result;
            if (tr && tr.ok) {
              resEl.className = "setup-test-result ok";
              resEl.textContent = `✅ RTSP 連線成功！編碼：${tr.codec}${tr.server ? ` ｜ 伺服器：${tr.server}` : ""} ｜ 延遲：${tr.latencyMs}ms`;
            } else {
              resEl.className = "setup-test-result err";
              resEl.textContent = `❌ 連線失敗：${(tr && tr.error) || "未知錯誤"}（可試點「✨ 自動偵測路徑」）`;
            }
          }
        } catch (err) {
          resEl.className = "setup-test-result err";
          resEl.textContent = `❌ 測試錯誤：${err.message}`;
        }
      };

      card.querySelector('[data-action="test-rtsp"]').addEventListener("click", () => runProbe(false));
      card.querySelector('[data-action="auto-detect"]').addEventListener("click", () => runProbe(true));
    });
  }

  async function loadConfig(fromUnlock = false) {
    try {
      const r = await fetch("/api/setup/config", {
        headers: getAdminHeaders()
      });
      const data = await r.json();
      if (!data.ok) throw new Error(data.error || "無法載入設定");

      vendorPresets = data.vendorPresets || {};
      adminProtected = Boolean(data.adminProtected);
      hosts = Array.isArray(data.systems) ? data.systems.map((s) => ({ ...s, rtspPass: "", _isNew: false })) : [];

      document.getElementById("inpSiteName").value = (data.site && data.site.name) || "校園監視器整合大屏";
      document.getElementById("inpSiteSubtitle").value = (data.site && data.site.subtitle) || "Campus CCTV Hub";
      document.getElementById("setupLanHint").textContent = `區網大屏網址：http://${data.localIp}:${data.port}/`;
      document.getElementById("adminTokenRow").style.display = adminProtected ? "block" : "none";

      const statusEl = document.getElementById("setupSaveStatus");
      if (adminProtected && data.authenticated === false) {
        statusEl.textContent = fromUnlock
          ? "❌ 管理密碼錯誤，請重新輸入後再按「驗證並載入」。"
          : "🔒 本伺服器已啟用管理保護，請先輸入管理密碼並點擊「驗證並載入」。";
        if (fromUnlock) showToast("❌ 管理密碼錯誤");
      } else if (fromUnlock) {
        statusEl.textContent = `✅ 驗證成功，已載入 ${hosts.length} 台主機設定。`;
        showToast("✅ 已驗證並載入設定");
      }

      renderHosts();
    } catch (err) {
      const statusEl = document.getElementById("setupSaveStatus");
      if (statusEl) statusEl.textContent = `❌ ${err.message}`;
      showToast(`❌ 載入設定失敗：${err.message}`);
    }
  }

  async function saveConfig() {
    collectHostValuesFromDom();
    const invalid = hosts.find((h) => !h.ip);
    if (invalid) {
      showToast("⚠️ 有主機尚未填入 IP 位址，請補齊後再儲存");
      return;
    }

    const btn = document.getElementById("btnSaveSetup");
    const statusEl = document.getElementById("setupSaveStatus");
    btn.disabled = true;
    statusEl.textContent = "⏳ 正在儲存設定並重新同步 go2rtc 串流核心...";

    try {
      const res = await fetch("/api/setup/config", {
        method: "PUT",
        headers: getAdminHeaders({ "Content-Type": "application/json" }),
        body: JSON.stringify({
          site: {
            name: document.getElementById("inpSiteName").value.trim() || "校園監視器整合大屏",
            subtitle: document.getElementById("inpSiteSubtitle").value.trim() || "Campus CCTV Hub"
          },
          systems: hosts.map((h) => ({
            id: h.id,
            prefix: h.prefix,
            code: h.code,
            name: h.name,
            shortName: h.shortName,
            location: h.location,
            ip: h.ip,
            rtspPort: h.rtspPort,
            webPort: h.webPort,
            account: h.account,
            rtspPass: h.rtspPass,
            vendorKey: h.vendorKey,
            vendor: h.vendor,
            channelsCount: h.channelsCount,
            rtspTemplate: h.rtspTemplate,
            fallbackRtspTemplate: h.fallbackRtspTemplate,
            defaultNames: h.defaultNames || {}
          }))
        })
      });
      const json = await res.json();
      if (!json.ok) throw new Error(json.error || "儲存失敗");

      statusEl.innerHTML = `✅ 已儲存 <strong>${json.systemsCount} 台主機 / ${json.channelsCount} 路鏡頭</strong> 並熱重載 go2rtc！ <a href="/" style="color:#38bdf8;font-weight:700;margin-left:8px;">立即前往監視器大屏 →</a>`;
      showToast(`✅ 整合成功！已載入 ${json.systemsCount} 台主機共 ${json.channelsCount} 路鏡頭`);
      await loadConfig();
    } catch (err) {
      statusEl.textContent = `❌ 儲存失敗：${err.message}`;
      showToast(`❌ ${err.message}`);
    } finally {
      btn.disabled = false;
    }
  }

  document.getElementById("btnAddHost").addEventListener("click", () => {
    collectHostValuesFromDom();
    hosts.push(createBlankHost(hosts.length));
    renderHosts();
  });
  document.getElementById("btnAddFirstHost").addEventListener("click", () => {
    collectHostValuesFromDom();
    hosts.push(createBlankHost(hosts.length));
    renderHosts();
  });
  document.getElementById("btnSaveSetup").addEventListener("click", saveConfig);
  const unlockBtn = document.getElementById("btnUnlockSetup");
  if (unlockBtn) {
    unlockBtn.addEventListener("click", () => loadConfig(true));
  }
  const tokenInp = document.getElementById("inpAdminToken");
  if (tokenInp) {
    tokenInp.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        loadConfig(true);
      }
    });
  }

  loadConfig();
})();

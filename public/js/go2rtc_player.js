/**
 * Campus CCTV Hub - 原生 go2rtc 輕量串流播放器 & 共用安全工具 (強化版)
 * 特色：
 * 1. 透過單一 Port 3000 反向代理 (/go2rtc/api/ws) 直連本機 go2rtc，不需對外開放 Port 1984
 * 2. 原生 <video> WebRTC 優先 + MSE fMP4 自動降級，交替指數退避重連 (2s -> 4s -> 8s -> 15s -> 30s)
 * 3. 修復降級 iframe 後脫離看門狗與 0 秒黑屏無畫面盲點 (支援 iframe 定期自動升回原生 <video>)
 * 4. 頁面切回前景自動檢核復原 + 內建原解析度畫格截圖下載 (captureSnapshot)
 * 5. 完整資源釋放 destroy()，杜絕 PeerConnection / MediaSource / Listener 洩漏
 */

(function (global) {
  "use strict";

  function escapeHtml(str) {
    if (str === null || str === undefined) return "";
    return String(str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  const MSE_CODECS = [
    "avc1.640029",
    "avc1.64002A",
    "avc1.640033",
    "hvc1.1.6.L153.B0",
    "hev1.1.6.L153.B0",
    "mp4a.40.2"
  ];

  function getSupportedMseCodecs() {
    const MS = global.MediaSource || global.ManagedMediaSource;
    if (!MS || typeof MS.isTypeSupported !== "function") return "";
    return MSE_CODECS.filter((c) => {
      try {
        return MS.isTypeSupported(`video/mp4; codecs="${c}"`);
      } catch (_) {
        return false;
      }
    }).join(",");
  }

  function buildGo2rtcWsUrl(streamName, options = {}) {
    const wsProto = location.protocol === "https:" ? "wss:" : "ws:";
    if (options.directPort) {
      const host = options.host || location.hostname || "localhost";
      return `${wsProto}//${host}:${options.directPort}/api/ws?src=${encodeURIComponent(streamName)}`;
    }
    const baseHost = options.hostPort || location.host || `${location.hostname || "localhost"}:3000`;
    return `${wsProto}//${baseHost}/go2rtc/api/ws?src=${encodeURIComponent(streamName)}`;
  }

  function buildGo2rtcIframeUrl(streamName, options = {}) {
    const proto = location.protocol === "https:" ? "https:" : "http:";
    if (options.directPort) {
      const host = options.host || location.hostname || "localhost";
      return `${proto}//${host}:${options.directPort}/stream.html?src=${encodeURIComponent(streamName)}&background=false`;
    }
    const baseHost = options.hostPort || location.host || `${location.hostname || "localhost"}:3000`;
    return `${proto}//${baseHost}/go2rtc/stream.html?src=${encodeURIComponent(streamName)}&background=false`;
  }

  class StreamInstance {
    constructor(container, streamName, options = {}) {
      this.container = container;
      this.streamName = streamName;
      this.options = options;
      this.objectFit = options.objectFit || "cover";
      this.preferMode = options.preferMode || "webrtc"; // "webrtc" | "mse"
      this.onStatus = typeof options.onStatus === "function" ? options.onStatus : null;
      this.onFirstFrame = typeof options.onFirstFrame === "function" ? options.onFirstFrame : null;
      this.connectTimeoutMs = Number(options.connectTimeoutMs) > 0 ? Number(options.connectTimeoutMs) : 10000;
      this.autoReconnect = options.autoReconnect !== false;

      this.destroyed = false;
      this.mode = this.preferMode;
      this.ws = null;
      this.pc = null;
      this.ms = null;
      this.msUrl = null;
      this.sb = null;
      this.mseQueue = [];
      this.iframeEl = null;
      this.videoEl = null;
      this._registrySet = null;
      this._firstFrameNotified = false;
      this._rvfcId = null;

      this.reconnectTimer = null;
      this.watchdogTimer = null;
      this.connectTimeoutTimer = null;
      this.iframeRecoveryTimer = null;
      this.retryCount = 0;
      this.lastFrameTime = 0;
      this.lastVideoTime = -1;
      this.stallCount = 0;
      this.zeroFrameTicks = 0;
      this.consecutiveFailures = 0;
      this._mseBytesWindow = 0;
      this._mseBytesLastAt = Date.now();
      this._mseBitrateKbps = 0;
      this._lastRtcBytes = 0;
      this._lastRtcBytesAt = 0;
      this._lastRtcFrames = 0;
      this._lastRtcFramesAt = 0;

      this._onVisibilityChange = () => {
        if (this.destroyed || document.hidden || !this.autoReconnect) return;
        // 頁籤從背景切回前景時，若畫面停滯或無訊號立即重連
        if (!this.iframeEl && !this.reconnectTimer && this.videoEl) {
          const stalled = this.videoEl.videoWidth <= 0 || this.videoEl.readyState < 2;
          if (stalled) {
            this.retryCount = 0;
            this.mode = this.preferMode;
            this.connect();
          }
        }
      };
      document.addEventListener("visibilitychange", this._onVisibilityChange);

      this._createVideoEl();
      this._startWatchdog();
      this.connect();
    }

    _notifyStatus(state, text) {
      if (this.destroyed) return;
      if (this.onStatus) {
        try {
          this.onStatus(state, text);
        } catch (_) {}
      }
    }

    promoteToActive() {
      this.autoReconnect = true;
      this.connectTimeoutMs = 10000;
    }

    _notifyFirstFrame() {
      if (this.destroyed || this._firstFrameNotified) return;
      if (!this.videoEl || this.videoEl.videoWidth <= 0 || this.videoEl.readyState < 2) return;
      this._firstFrameNotified = true;
      this.retryCount = 0;
      this.consecutiveFailures = 0;
      this.stallCount = 0;
      this.zeroFrameTicks = 0;
      this.lastFrameTime = Date.now();
      if (this.connectTimeoutTimer) {
        clearTimeout(this.connectTimeoutTimer);
        this.connectTimeoutTimer = null;
      }
      this._cancelFirstFrameProbe();
      this._notifyStatus("playing", "LIVE");
      if (this.onFirstFrame) {
        const trigger = () => {
          if (this.destroyed) return;
          try {
            this.onFirstFrame();
          } catch (_) {}
        };
        if (typeof requestAnimationFrame === "function") {
          requestAnimationFrame(trigger);
        } else {
          trigger();
        }
      }
    }

    _cancelFirstFrameProbe() {
      if (this._rvfcId !== null && this.videoEl && typeof this.videoEl.cancelVideoFrameCallback === "function") {
        try {
          this.videoEl.cancelVideoFrameCallback(this._rvfcId);
        } catch (_) {}
      }
      this._rvfcId = null;
    }

    _armFirstFrameProbe() {
      this._cancelFirstFrameProbe();
      if (this.destroyed || this._firstFrameNotified || !this.videoEl) return;
      if (this.videoEl.videoWidth > 0 && this.videoEl.readyState >= 2) {
        this._notifyFirstFrame();
        return;
      }
      if (typeof this.videoEl.requestVideoFrameCallback === "function") {
        this._rvfcId = this.videoEl.requestVideoFrameCallback(() => {
          this._rvfcId = null;
          if (this.destroyed || this._firstFrameNotified) return;
          if (this.videoEl && this.videoEl.videoWidth > 0 && this.videoEl.readyState >= 2) {
            this._notifyFirstFrame();
          } else {
            this._armFirstFrameProbe();
          }
        });
      }
    }

    _createVideoEl() {
      const video = document.createElement("video");
      video.className = "cctv-stream-video";
      video.autoplay = true;
      video.muted = true;
      video.playsInline = true;
      video.controls = false;
      video.disablePictureInPicture = true;
      video.style.position = "absolute";
      video.style.top = "0";
      video.style.left = "0";
      video.style.width = "100%";
      video.style.height = "100%";
      video.style.objectFit = this.objectFit;
      video.style.pointerEvents = "none";
      video.style.zIndex = "2";
      video.style.background = "transparent";

      const checkReadyFrame = () => {
        if (this.destroyed || this._firstFrameNotified) return;
        if (video.videoWidth > 0 && video.readyState >= 2) {
          this._notifyFirstFrame();
        }
      };

      video.addEventListener("loadeddata", checkReadyFrame);
      video.addEventListener("canplay", checkReadyFrame);
      video.addEventListener("resize", checkReadyFrame);
      video.addEventListener("timeupdate", checkReadyFrame);

      video.addEventListener("playing", () => {
        if (this.destroyed) return;
        if (video.videoWidth > 0) {
          this.retryCount = 0;
          this.consecutiveFailures = 0;
          this.stallCount = 0;
          this.zeroFrameTicks = 0;
          this.lastFrameTime = Date.now();
          this._notifyStatus("playing", "LIVE");
        }
        checkReadyFrame();
      });

      video.addEventListener("error", () => {
        if (this.destroyed) return;
        this._handleFailure("視訊解碼異常");
      });

      this.videoEl = video;
      this.container.appendChild(video);
    }

    _cleanupTransport() {
      this._cancelFirstFrameProbe();
      if (this.connectTimeoutTimer) {
        clearTimeout(this.connectTimeoutTimer);
        this.connectTimeoutTimer = null;
      }
      if (this.iframeRecoveryTimer) {
        clearTimeout(this.iframeRecoveryTimer);
        this.iframeRecoveryTimer = null;
      }

      if (this.ws) {
        try {
          this.ws.onopen = null;
          this.ws.onmessage = null;
          this.ws.onerror = null;
          this.ws.onclose = null;
          this.ws.close();
        } catch (_) {}
        this.ws = null;
      }

      if (this.pc) {
        try {
          this.pc.ontrack = null;
          this.pc.onicecandidate = null;
          this.pc.onconnectionstatechange = null;
          this.pc.close();
        } catch (_) {}
        this.pc = null;
      }

      this.mseQueue = [];
      this.sb = null;

      if (this.ms) {
        try {
          if (this.ms.readyState === "open") {
            this.ms.endOfStream();
          }
        } catch (_) {}
        this.ms = null;
      }

      if (this.msUrl) {
        try {
          URL.revokeObjectURL(this.msUrl);
        } catch (_) {}
        this.msUrl = null;
      }

      if (this.videoEl) {
        try {
          this.videoEl.style.display = "";
          this.videoEl.pause();
          this.videoEl.srcObject = null;
          this.videoEl.removeAttribute("src");
          this.videoEl.load();
        } catch (_) {}
      }

      if (this.iframeEl) {
        try {
          this.iframeEl.src = "about:blank";
          this.iframeEl.remove();
        } catch (_) {}
        this.iframeEl = null;
      }
    }

    connect() {
      if (this.destroyed || !this.streamName) return;
      this._cleanupTransport();
      this._firstFrameNotified = false;
      this.zeroFrameTicks = 0;
      this.stallCount = 0;
      this.lastVideoTime = -1;
      this._armFirstFrameProbe();
      this._notifyStatus("connecting", "連線中...");

      const wsUrl = buildGo2rtcWsUrl(this.streamName, this.options);

      try {
        this.ws = new WebSocket(wsUrl);
        this.ws.binaryType = "arraybuffer";
      } catch (err) {
        this._handleFailure("建立 WS 失敗");
        return;
      }

      // 連線逾時保護：必須真正解碼出有效寬高畫格 (videoWidth > 0) 才算連線成功
      this.connectTimeoutTimer = setTimeout(() => {
        if (this.destroyed) return;
        const hasRealFrame = Boolean(
          this._firstFrameNotified ||
          (this.videoEl && this.videoEl.videoWidth > 0 && this.videoEl.readyState >= 2 && !this.videoEl.paused)
        );
        if (!hasRealFrame) {
          this._handleFailure("連線逾時");
        }
      }, this.connectTimeoutMs);

      this.ws.onopen = () => {
        if (this.destroyed) return;
        if (this.mode === "webrtc" && typeof RTCPeerConnection !== "undefined") {
          this._startWebRTC();
        } else {
          this._startMSE();
        }
      };

      this.ws.onmessage = (ev) => {
        if (this.destroyed) return;
        if (typeof ev.data === "string") {
          this._onWsJson(ev.data);
        } else if (ev.data instanceof ArrayBuffer) {
          this._onMseChunk(ev.data);
        }
      };

      this.ws.onerror = () => {
        if (this.destroyed) return;
        this._handleFailure("串流通道中斷");
      };

      this.ws.onclose = () => {
        if (this.destroyed) return;
        // 若 WebRTC 已經在正常播放，信令 WS 關閉屬於正常現象
        if (
          this.mode === "webrtc" &&
          this.pc &&
          (this.pc.connectionState === "connected" ||
            this.pc.iceConnectionState === "connected" ||
            this.pc.iceConnectionState === "completed")
        ) {
          return;
        }
        if (!this.iframeEl) {
          this._handleFailure("串流已斷線");
        }
      };
    }

    _startWebRTC() {
      try {
        this.pc = new RTCPeerConnection({ iceServers: [] });
        this.pc.addTransceiver("video", { direction: "recvonly" });

        this.pc.ontrack = (ev) => {
          if (this.destroyed || !this.videoEl) return;
          const stream = (ev.streams && ev.streams[0]) ? ev.streams[0] : new MediaStream([ev.track]);
          this.videoEl.srcObject = stream;
          this._armFirstFrameProbe();
          this.videoEl.play().catch(() => {});
        };

        this.pc.onicecandidate = (ev) => {
          if (this.destroyed || !this.ws || this.ws.readyState !== WebSocket.OPEN) return;
          const candidate = ev.candidate ? ev.candidate.candidate : "";
          this.ws.send(JSON.stringify({ type: "webrtc/candidate", value: candidate }));
        };

        this.pc.onconnectionstatechange = () => {
          if (this.destroyed || !this.pc) return;
          const st = this.pc.connectionState;
          if (st === "failed" || st === "disconnected" || st === "closed") {
            this._handleFailure("WebRTC 連線中斷");
          }
        };

        this.pc.createOffer()
          .then((offer) => this.pc.setLocalDescription(offer).then(() => offer))
          .then((offer) => {
            if (this.destroyed || !this.ws || this.ws.readyState !== WebSocket.OPEN) return;
            this.ws.send(JSON.stringify({ type: "webrtc/offer", value: offer.sdp }));
          })
          .catch(() => {
            this._fallbackToMSE();
          });
      } catch (_) {
        this._fallbackToMSE();
      }
    }

    _startMSE() {
      const MS = global.MediaSource || global.ManagedMediaSource;
      const codecs = getSupportedMseCodecs();
      if (!MS || !codecs) {
        this._fallbackToIframe();
        return;
      }

      this.mode = "mse";
      this.ms = new MS();
      this.msUrl = URL.createObjectURL(this.ms);
      if (this.videoEl) {
        this.videoEl.src = this.msUrl;
      }

      this.ms.addEventListener("sourceopen", () => {
        if (this.destroyed || !this.ws || this.ws.readyState !== WebSocket.OPEN) return;
        this.ws.send(JSON.stringify({ type: "mse", value: codecs }));
      }, { once: true });
    }

    _onWsJson(raw) {
      let msg;
      try {
        msg = JSON.parse(raw);
      } catch (_) {
        return;
      }

      if (msg.type === "webrtc/answer" && this.pc) {
        this.pc.setRemoteDescription({ type: "answer", sdp: msg.value }).catch(() => {
          this._fallbackToMSE();
        });
      } else if (msg.type === "webrtc/candidate" && this.pc && msg.value) {
        this.pc.addIceCandidate({ candidate: msg.value, sdpMid: "0" }).catch(() => {});
      } else if (msg.type === "mse" && this.ms && this.ms.readyState === "open") {
        try {
          this.sb = this.ms.addSourceBuffer(msg.value);
          this.sb.mode = "segments";
          this.sb.addEventListener("updateend", () => this._flushMseQueue());
          if (this.videoEl) {
            this.videoEl.play().catch(() => {});
          }
        } catch (_) {
          this._fallbackToIframe();
        }
      } else if (msg.type === "error") {
        if (this.mode === "webrtc") {
          this._fallbackToMSE();
        } else {
          this._handleFailure(msg.value || "串流錯誤");
        }
      }
    }

    _onMseChunk(buffer) {
      if (this.destroyed || !this.sb) return;
      const now = Date.now();
      this.lastFrameTime = now;
      this._mseBytesWindow += buffer.byteLength || 0;
      if (now - this._mseBytesLastAt >= 1000) {
        this._mseBitrateKbps = Math.round((this._mseBytesWindow * 8) / (now - this._mseBytesLastAt));
        this._mseBytesWindow = 0;
        this._mseBytesLastAt = now;
      }
      this.mseQueue.push(new Uint8Array(buffer));
      if (this.mseQueue.length > 30) {
        this.mseQueue.splice(0, this.mseQueue.length - 10);
      }
      this._flushMseQueue();
    }

    _flushMseQueue() {
      if (this.destroyed || !this.sb || this.sb.updating) return;

      try {
        if (this.videoEl && this.sb.buffered && this.sb.buffered.length > 0) {
          const start = this.sb.buffered.start(0);
          const end = this.sb.buffered.end(this.sb.buffered.length - 1);
          if (end - this.videoEl.currentTime > 2.5) {
            this.videoEl.currentTime = Math.max(0, end - 0.3);
          }
          if (end - start > 15 && this.videoEl.currentTime - start > 6) {
            this.sb.remove(start, this.videoEl.currentTime - 3);
            return;
          }
        }
      } catch (_) {}

      if (this.mseQueue.length === 0) return;
      const chunk = this.mseQueue.shift();
      try {
        this.sb.appendBuffer(chunk);
      } catch (_) {
        this.mseQueue = [];
      }
    }

    _fallbackToMSE() {
      if (this.destroyed) return;
      this.mode = "mse";
      this.connect();
    }

    _fallbackToIframe() {
      if (this.destroyed) return;
      this._cleanupTransport();
      if (this.videoEl) this.videoEl.style.display = "none";

      const iframe = document.createElement("iframe");
      iframe.className = "cctv-stream-frame";
      iframe.src = buildGo2rtcIframeUrl(this.streamName, this.options);
      iframe.style.position = "absolute";
      iframe.style.top = "0";
      iframe.style.left = "0";
      iframe.style.width = "100%";
      iframe.style.height = "100%";
      iframe.style.border = "none";
      iframe.style.pointerEvents = "none";
      iframe.style.zIndex = "2";
      iframe.allow = "autoplay";
      this.iframeEl = iframe;
      this.container.appendChild(iframe);
      this._notifyStatus("fallback", "相容模式");

      // 修復永久停留在 iframe 問題：每 90 秒嘗試自動升回原生 <video> (前提是瀏覽器支援原生介面)
      const canUseNative = typeof RTCPeerConnection !== "undefined" || Boolean(global.MediaSource || global.ManagedMediaSource);
      if (canUseNative && this.autoReconnect) {
        this.iframeRecoveryTimer = setTimeout(() => {
          this.iframeRecoveryTimer = null;
          if (!this.destroyed && !document.hidden && this.iframeEl) {
            this.consecutiveFailures = 0;
            this.retryCount = 0;
            this.mode = this.preferMode;
            this.connect();
          }
        }, 90000);
      }
    }

    _handleFailure(reason) {
      if (this.destroyed || this.reconnectTimer) return;
      this.consecutiveFailures++;

      // WebRTC 首次失敗立即切 MSE 嘗試 (支援非 H.265 WebRTC 瀏覽器)
      if (this.mode === "webrtc" && this.consecutiveFailures === 1) {
        this.mode = "mse";
        this.connect();
        return;
      }

      // 預載模式不進行退避或降級 iframe，立即通知上層替換其他鏡頭
      if (!this.autoReconnect) {
        this._cleanupTransport();
        this._notifyStatus("failed", reason || "預載失敗");
        return;
      }

      // 連續失敗達 6 次才暫時降級至相容 iframe (並附帶 90 秒定期升回原生 <video>)
      if (this.consecutiveFailures >= 6 && !this.iframeEl) {
        this._fallbackToIframe();
        return;
      }

      const backoffSteps = [2000, 4000, 8000, 15000, 30000];
      const delay = backoffSteps[Math.min(this.retryCount, backoffSteps.length - 1)];
      this.retryCount++;

      this._notifyStatus("reconnecting", `重連中 (${Math.round(delay / 1000)}s)...`);
      this.reconnectTimer = setTimeout(() => {
        this.reconnectTimer = null;
        if (!this.destroyed && !document.hidden) {
          // WebRTC 與 MSE 交替重試，避免單一模式卡死
          this.mode = (this.retryCount % 2 === 1) ? this.preferMode : (this.preferMode === "webrtc" ? "mse" : "webrtc");
          this.connect();
        } else if (!this.destroyed) {
          this._handleFailure(reason);
        }
      }, delay);
    }

    _startWatchdog() {
      if (this.watchdogTimer) clearInterval(this.watchdogTimer);
      this.watchdogTimer = setInterval(() => {
        if (this.destroyed || document.hidden || this.iframeEl || this.reconnectTimer) return;
        if (!this.videoEl) return;

        // 1. 修復 0 秒黑屏盲點：有掛載但連續 3 次 (15s) videoWidth 仍為 0，強制重連
        if (this.videoEl.videoWidth <= 0 || this.videoEl.readyState < 2) {
          this.zeroFrameTicks++;
          if (this.zeroFrameTicks >= 3) {
            this.zeroFrameTicks = 0;
            this._handleFailure("無影像訊號自動重連");
          }
          return;
        }
        this.zeroFrameTicks = 0;

        // 2. 畫面時間凍結偵測：連續 4 次 (20s) currentTime 完全靜止則自動重連
        const curTime = this.videoEl.currentTime || 0;
        if (curTime > 0 && Math.abs(curTime - this.lastVideoTime) < 0.05) {
          this.stallCount++;
          if (this.stallCount >= 4) {
            this.stallCount = 0;
            this._handleFailure("畫面凍結自動重連");
          }
        } else {
          this.lastVideoTime = curTime;
          this.stallCount = 0;
        }
      }, 5000);
    }

    async getStats() {
      const base = {
        mode: this.iframeEl ? "相容模式 (iframe)" : (this.mode === "webrtc" ? "WebRTC" : "MSE fMP4"),
        width: this.videoEl ? (this.videoEl.videoWidth || 0) : 0,
        height: this.videoEl ? (this.videoEl.videoHeight || 0) : 0,
        fps: null,
        bitrateKbps: null,
        codec: "",
        packetsLost: null
      };

      if (this.destroyed) return base;

      if (this.mode === "webrtc" && this.pc && typeof this.pc.getStats === "function") {
        try {
          const report = await this.pc.getStats();
          const codecs = new Map();
          let videoInbound = null;
          report.forEach((stat) => {
            if (stat.type === "codec") codecs.set(stat.id, stat);
            if (stat.type === "inbound-rtp" && (stat.kind === "video" || stat.mediaType === "video")) {
              videoInbound = stat;
            }
          });
          if (videoInbound) {
            const now = Date.now();
            if (typeof videoInbound.framesPerSecond === "number") {
              base.fps = Math.round(videoInbound.framesPerSecond);
            } else if (typeof videoInbound.framesDecoded === "number" && this._lastRtcFramesAt > 0) {
              const dt = (now - this._lastRtcFramesAt) / 1000;
              if (dt > 0.3) {
                base.fps = Math.max(0, Math.round((videoInbound.framesDecoded - this._lastRtcFrames) / dt));
              }
            }
            if (typeof videoInbound.framesDecoded === "number") {
              this._lastRtcFrames = videoInbound.framesDecoded;
              this._lastRtcFramesAt = now;
            }
            if (typeof videoInbound.bytesReceived === "number") {
              if (this._lastRtcBytesAt > 0 && now > this._lastRtcBytesAt) {
                const dtMs = now - this._lastRtcBytesAt;
                const dBytes = Math.max(0, videoInbound.bytesReceived - this._lastRtcBytes);
                base.bitrateKbps = Math.round((dBytes * 8) / dtMs);
              }
              this._lastRtcBytes = videoInbound.bytesReceived;
              this._lastRtcBytesAt = now;
            }
            if (typeof videoInbound.packetsLost === "number") {
              base.packetsLost = videoInbound.packetsLost;
            }
            if (videoInbound.codecId && codecs.has(videoInbound.codecId)) {
              const mime = codecs.get(videoInbound.codecId).mimeType || "";
              base.codec = mime.replace(/^video\//i, "").toUpperCase();
            }
          }
        } catch (_) {}
      } else if (this.mode === "mse") {
        base.bitrateKbps = this._mseBitrateKbps || null;
        if (this.videoEl && typeof this.videoEl.getVideoPlaybackQuality === "function") {
          const q = this.videoEl.getVideoPlaybackQuality();
          if (q && typeof q.totalVideoFrames === "number") {
            const now = Date.now();
            if (this._lastRtcFramesAt > 0 && now > this._lastRtcFramesAt) {
              base.fps = Math.max(0, Math.round((q.totalVideoFrames - this._lastRtcFrames) / ((now - this._lastRtcFramesAt) / 1000)));
            }
            this._lastRtcFrames = q.totalVideoFrames;
            this._lastRtcFramesAt = now;
          }
        }
      }
      return base;
    }

    destroy() {
      this.destroyed = true;
      if (this._onVisibilityChange) {
        document.removeEventListener("visibilitychange", this._onVisibilityChange);
        this._onVisibilityChange = null;
      }
      if (this._registrySet) {
        this._registrySet.delete(this);
        this._registrySet = null;
      }
      if (this.reconnectTimer) {
        clearTimeout(this.reconnectTimer);
        this.reconnectTimer = null;
      }
      if (this.watchdogTimer) {
        clearInterval(this.watchdogTimer);
        this.watchdogTimer = null;
      }
      this._cleanupTransport();
      if (this.videoEl) {
        this.videoEl.remove();
        this.videoEl = null;
      }
    }
  }

  const containerRegistry = new WeakMap();

  function mount(container, streamName, options = {}) {
    if (!container || !streamName) return null;
    const instance = new StreamInstance(container, streamName, options);
    let set = containerRegistry.get(container);
    if (!set) {
      set = new Set();
      containerRegistry.set(container, set);
    }
    set.add(instance);
    instance._registrySet = set;
    return instance;
  }

  function releaseIn(rootEl) {
    if (!rootEl) return;
    const ownSet = containerRegistry.get(rootEl);
    if (ownSet) {
      ownSet.forEach((inst) => inst.destroy());
      ownSet.clear();
    }
    rootEl.querySelectorAll("*").forEach((el) => {
      const set = containerRegistry.get(el);
      if (set) {
        set.forEach((inst) => inst.destroy());
        set.clear();
      }
    });
    rootEl.querySelectorAll(".cctv-stream-frame").forEach((frame) => {
      try {
        frame.src = "about:blank";
      } catch (_) {}
      frame.remove();
    });
  }

  /**
   * 單鍵原解析度畫面截圖 (含浮水印時間戳，直接下載 PNG)
   */
  function captureSnapshot(containerOrVideo, label = "監視器畫面") {
    const video = containerOrVideo && containerOrVideo.tagName === "VIDEO"
      ? containerOrVideo
      : (containerOrVideo ? containerOrVideo.querySelector("video.cctv-stream-video") : null);

    if (!video || !video.videoWidth || !video.videoHeight) {
      return { ok: false, error: "目前尚無可擷取的視訊畫格（請等待畫面出現後再試）" };
    }

    try {
      const w = video.videoWidth;
      const h = video.videoHeight;
      const canvas = document.createElement("canvas");
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext("2d");
      ctx.drawImage(video, 0, 0, w, h);

      // 右下角繪製清晰半透明時間與鏡頭浮水印
      const now = new Date();
      const pad = (n) => String(n).padStart(2, "0");
      const tsDisplay = `${now.getFullYear()}/${pad(now.getMonth() + 1)}/${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
      const tsFile = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}_${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
      const watermark = `監視器截圖 ｜ ${label} ｜ ${tsDisplay}`;

      const fontSize = Math.max(16, Math.round(w * 0.016));
      ctx.font = `bold ${fontSize}px "Microsoft JhengHei", "Noto Sans TC", sans-serif`;
      const textWidth = ctx.measureText(watermark).width;
      const padX = Math.round(fontSize * 0.8);
      const padY = Math.round(fontSize * 0.5);
      const boxW = textWidth + padX * 2;
      const boxH = fontSize + padY * 2;
      const margin = Math.round(fontSize * 0.8);

      ctx.fillStyle = "rgba(15, 23, 42, 0.72)";
      ctx.fillRect(w - boxW - margin, h - boxH - margin, boxW, boxH);
      ctx.fillStyle = "#f8fafc";
      ctx.textBaseline = "middle";
      ctx.fillText(watermark, w - boxW - margin + padX, h - boxH / 2 - margin);

      const safeLabel = String(label || "CCTV").replace(/[\\/:*?"<>|\s]+/g, "_").slice(0, 30);
      const filename = `${safeLabel}_${tsFile}.png`;

      const link = document.createElement("a");
      link.download = filename;
      link.href = canvas.toDataURL("image/png");
      document.body.appendChild(link);
      link.click();
      link.remove();

      return { ok: true, filename, width: w, height: h };
    } catch (err) {
      return { ok: false, error: err && err.message ? err.message : "截圖失敗" };
    }
  }

  function getActiveInstance(container) {
    if (!container) return null;
    const set = containerRegistry.get(container);
    if (set && set.size > 0) {
      for (const inst of set) {
        if (!inst.destroyed) return inst;
      }
    }
    return null;
  }

  /**
   * 數位變焦與拖曳平移控制器 (Digital PTZ 1.0x ~ 4.0x，零後端運算負載)
   */
  function attachDigitalZoom(stageEl, options = {}) {
    if (!stageEl) return null;
    const minZoom = options.minZoom || 1;
    const maxZoom = options.maxZoom || 4;
    const onChange = typeof options.onChange === "function" ? options.onChange : null;

    let scale = 1;
    let panX = 0;
    let panY = 0;
    let dragging = false;
    let dragStartX = 0;
    let dragStartY = 0;
    let panStartX = 0;
    let panStartY = 0;

    stageEl.style.overflow = "hidden";
    stageEl.style.userSelect = "none";

    const getMedia = () => stageEl.querySelector("video.cctv-stream-video, iframe.cctv-stream-frame");

    const clampPan = () => {
      const rect = stageEl.getBoundingClientRect();
      const maxX = Math.max(0, (rect.width * (scale - 1)) / 2);
      const maxY = Math.max(0, (rect.height * (scale - 1)) / 2);
      panX = Math.max(-maxX, Math.min(maxX, panX));
      panY = Math.max(-maxY, Math.min(maxY, panY));
    };

    const applyTransform = () => {
      clampPan();
      const media = getMedia();
      if (media) {
        media.style.transformOrigin = "center center";
        media.style.transition = dragging ? "none" : "transform 0.12s ease-out";
        media.style.transform = scale <= 1.001
          ? "translate3d(0, 0, 0) scale(1)"
          : `translate3d(${panX.toFixed(1)}px, ${panY.toFixed(1)}px, 0) scale(${scale.toFixed(2)})`;
      }
      stageEl.style.cursor = scale > 1.01 ? (dragging ? "grabbing" : "grab") : "zoom-in";
      if (onChange) {
        try { onChange(scale); } catch (_) {}
      }
    };

    const setZoom = (nextScale, focusClientX = null, focusClientY = null) => {
      const prevScale = scale;
      scale = Math.max(minZoom, Math.min(maxZoom, Number(nextScale) || 1));
      if (scale <= 1.01) {
        scale = 1;
        panX = 0;
        panY = 0;
      } else if (focusClientX !== null && focusClientY !== null && prevScale > 0) {
        const rect = stageEl.getBoundingClientRect();
        const cx = focusClientX - (rect.left + rect.width / 2);
        const cy = focusClientY - (rect.top + rect.height / 2);
        const ratio = scale / prevScale;
        panX = cx - (cx - panX) * ratio;
        panY = cy - (cy - panY) * ratio;
      }
      applyTransform();
    };

    const onWheel = (e) => {
      e.preventDefault();
      const step = e.deltaY < 0 ? 0.35 : -0.35;
      setZoom(scale + step, e.clientX, e.clientY);
    };

    const onMouseDown = (e) => {
      if (e.button !== 0 || scale <= 1.01) return;
      dragging = true;
      dragStartX = e.clientX;
      dragStartY = e.clientY;
      panStartX = panX;
      panStartY = panY;
      applyTransform();
    };

    const onMouseMove = (e) => {
      if (!dragging) return;
      panX = panStartX + (e.clientX - dragStartX);
      panY = panStartY + (e.clientY - dragStartY);
      applyTransform();
    };

    const onMouseUp = () => {
      if (!dragging) return;
      dragging = false;
      applyTransform();
    };

    const onDblClick = (e) => {
      if (scale > 1.05) {
        setZoom(1);
      } else {
        setZoom(2.2, e.clientX, e.clientY);
      }
    };

    stageEl.addEventListener("wheel", onWheel, { passive: false });
    stageEl.addEventListener("mousedown", onMouseDown);
    window.addEventListener("mousemove", onMouseMove);
    window.addEventListener("mouseup", onMouseUp);
    stageEl.addEventListener("dblclick", onDblClick);
    applyTransform();

    return {
      getZoom: () => scale,
      zoomIn: () => setZoom(scale + 0.5),
      zoomOut: () => setZoom(scale - 0.5),
      setZoom,
      reset: () => setZoom(1),
      destroy() {
        stageEl.removeEventListener("wheel", onWheel);
        stageEl.removeEventListener("mousedown", onMouseDown);
        window.removeEventListener("mousemove", onMouseMove);
        window.removeEventListener("mouseup", onMouseUp);
        stageEl.removeEventListener("dblclick", onDblClick);
        stageEl.style.cursor = "";
      }
    };
  }

  /**
   * 每日凌晨自動軟重整 (Kiosk Self-Healing：釋放 Chromium 長時 H.265 硬解累積之 GPU 記憶體)
   */
  let dailyReloadTimer = null;
  function initDailySoftReload(options = {}) {
    if (dailyReloadTimer) return;
    const targetHour = Number.isInteger(options.hour) ? options.hour : 4;
    const targetMinute = Number.isInteger(options.minute) ? options.minute : 0;
    const minUptimeMs = (options.minUptimeHours || 6) * 60 * 60 * 1000;
    const pageBootAt = Date.now();

    dailyReloadTimer = setInterval(() => {
      if (Date.now() - pageBootAt < minUptimeMs) return;
      const now = new Date();
      if (now.getHours() === targetHour && now.getMinutes() === targetMinute) {
        // 若正開啟全螢幕/設定彈窗則順延，不打斷現場操作
        const activeModal = document.querySelector(".cctv-modal.active, .modal-overlay[style*='flex']");
        if (activeModal) return;
        clearInterval(dailyReloadTimer);
        dailyReloadTimer = null;
        try {
          releaseIn(document.body);
        } catch (_) {}
        location.reload();
      }
    }, 30000);
  }

  global.DashboardUtils = {
    escapeHtml
  };

  global.Go2RtcPlayer = {
    mount,
    releaseIn,
    getActiveInstance,
    captureSnapshot,
    attachDigitalZoom,
    initDailySoftReload,
    escapeHtml
  };
})(window);

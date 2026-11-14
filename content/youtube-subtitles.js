/**
 * YouTube 字幕翻译
 *
 * - 进入视频后自动读取字幕轨道，预翻译后只显示中文译文
 * - 播放器右下角的「译」按钮可在译文 / 原文之间切换
 * - 直播或字幕轨道读取失败时，降级为监听原生字幕 DOM 的实时翻译
 *
 * 实现要点：
 * - 页面主世界由 youtube-player-bridge.js 提供轨道信息，本脚本不直接访问播放器对象
 * - 字幕文件由后台抓取（避免页面 CSP / CORS），本脚本只解析 JSON3
 * - 浮层使用自定义元素 + Shadow DOM，原生字幕用 inline visibility 隐藏
 * - 只预取当前进度之后约 90 秒，暂停 / 广告 / 页面隐藏时不发新请求
 * - 当前 cue 译文未就绪时先显示原文，避免字幕空窗
 */

'use strict';

(() => {
  if (window.__hymtSubtitleInjected) return;
  window.__hymtSubtitleInjected = true;

  const PLAYER_ID = 'movie_player';
  const REQUEST_NS = 'hymt:player:request';
  const RESPONSE_NS = 'hymt:player:response';
  const OVERLAY_TAG = 'hymt-youtube-subtitles';
  const STORAGE_ENABLED = 'subtitleTranslateEnabled';

  const PREFETCH_SECONDS = 90;
  const PREFETCH_MIN_STEP_SECONDS = 5;
  const MAX_BATCH_ITEMS = 12;
  const MAX_BATCH_CHARS = 700;
  const POSITION_REFRESH_MS = 500;
  const NATIVE_SYNC_MS = 750;
  const ERROR_RETRY_MS = 15000;

  const state = {
    initialized: false,
    enabled: true,
    active: false,
    generation: 0,
    videoId: '',
    trackKey: '',
    cues: [],
    translations: new Map(),
    pending: new Set(),
    queueRunning: false,
    retryAt: 0,
    apiReady: false,
    hasCaptions: false,
    domMode: false,
    domText: '',
    domTranslation: '',
    domPending: false,
    domQueuedText: '',
    domRetries: 0,
    overlay: null,
    overlayBox: null,
    button: null,
    toast: null,
    rafId: 0,
    tickTimer: 0,
    domTimer: 0,
    domRetryTimer: 0,
    toastTimer: 0,
    navTimer: 0,
    domObserver: null,
    domObserverTarget: null,
    controlsObserver: null,
    hiddenContainers: new Map(),
    lastUrl: '',
    lastVideoId: '',
    lastPrefetchTime: -1,
    lastPositionAt: 0,
    lastNativeSyncAt: 0,
    lastErrorAt: 0,
    lastErrorText: '',
    lastButtonCheckAt: 0,
    wantNativeHidden: false,
    nativeHidden: false
  };

  /* ==========================================================================
   * 纯函数（同时供 .dev-test/subtitle-test.js 调用）
   * ======================================================================== */

  function isYouTubeHost() {
    return /(^|\.)youtube\.com$/i.test(location.hostname);
  }

  function isYouTubeWatchPage() {
    return isYouTubeHost() && location.pathname === '/watch' && Boolean(videoIdFromUrl());
  }

  function videoIdFromUrl() {
    try {
      return new URL(location.href).searchParams.get('v') || '';
    } catch {
      return '';
    }
  }

  function normalizeText(value) {
    return String(value ?? '')
      .replace(/[\u200b-\u200d\ufeff]/g, '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  /** JSON3 → [{ start, end, text }]，时间单位秒 */
  function parseTimedText(jsonText) {
    let data;
    try {
      data = JSON.parse(String(jsonText ?? '').replace(/^\uFEFF/, ''));
    } catch {
      throw new Error('字幕数据无法解析');
    }

    const events = Array.isArray(data?.events) ? data.events : [];
    const raw = [];

    for (const event of events) {
      const startMs = Number(event?.tStartMs);
      if (!Number.isFinite(startMs) || startMs < 0) continue;

      const segs = Array.isArray(event?.segs) ? event.segs : null;
      if (!segs || segs.length === 0) continue;

      const text = normalizeText(segs.map((seg) => seg?.utf8 || '').join(''));
      if (!text) continue;

      const durationMs = Number(event?.dDurationMs);
      raw.push({
        start: startMs / 1000,
        duration: Number.isFinite(durationMs) && durationMs > 0 ? durationMs / 1000 : NaN,
        text
      });
    }

    raw.sort((a, b) => a.start - b.start);

    const cues = [];
    for (let index = 0; index < raw.length; index += 1) {
      const item = raw[index];
      const previousRaw = raw[index - 1];
      if (previousRaw && previousRaw.start === item.start && previousRaw.text === item.text) {
        continue;
      }

      const next = raw[index + 1];
      let end = Number.isFinite(item.duration) ? item.start + item.duration : NaN;

      if (!Number.isFinite(end) || end <= item.start) {
        end = next ? next.start : item.start + 4;
      }
      if (next && next.start > item.start && end > next.start) end = next.start;
      end = Math.min(end, item.start + 8);
      if (end <= item.start) continue;

      const previous = cues[cues.length - 1];
      if (previous && previous.text === item.text && item.start - previous.end < 1) {
        previous.end = Math.max(previous.end, end);
        continue;
      }

      cues.push({ start: item.start, end, text: item.text });
      if (cues.length >= 5000) break;
    }

    return cues;
  }

  /** 把待翻译的 cue 下标按条数 / 字符数分组 */
  function buildBatches(indices, cues, maxItems = MAX_BATCH_ITEMS, maxChars = MAX_BATCH_CHARS) {
    const batches = [];
    let current = [];
    let chars = 0;

    for (const index of indices) {
      const text = cues[index]?.text || '';
      if (!text) continue;

      if (current.length > 0 && (current.length >= maxItems || chars + text.length > maxChars)) {
        batches.push(current);
        current = [];
        chars = 0;
      }

      current.push(index);
      chars += text.length;
    }

    if (current.length > 0) batches.push(current);
    return batches;
  }

  /** 从「编号|译文」输出里取译文，缺行返回 null */
  function parseBatchTranslation(raw, count) {
    const results = new Array(count).fill(null);
    const lines = String(raw ?? '').split(/\r?\n/);

    for (const line of lines) {
      const match = line.match(/^\s*(\d{1,3})\s*(?:[|｜:：.、]|\t)\s*(.+?)\s*$/);
      if (!match) continue;

      const index = Number(match[1]) - 1;
      if (index < 0 || index >= count) continue;

      const value = match[2]
        .trim()
        .replace(/^(译文|翻译|简体中文|Translation)\s*[:：]\s*/i, '')
        .replace(/^["'“”‘’]+|["'“”‘’]+$/g, '')
        .trim();

      if (value) results[index] = value;
    }

    return results;
  }

  function sameLanguage(a, b) {
    if (!a || !b) return false;
    const left = String(a).toLowerCase();
    const right = String(b).toLowerCase();
    return left === right || left.split('-')[0] === right.split('-')[0];
  }

  function isTranslatedTrack(track) {
    return /^t\./.test(track?.vssId || '');
  }

  /**
   * 优先当前轨道；否则挑与原始音轨同语言的人工字幕 → 自动字幕 → 任意可用轨道。
   * 避免默认选中 YouTube 自己生成的翻译轨道（再翻一次没有意义）。
   */
  function pickTrack(tracklist, currentTrack, audioLanguage) {
    if (currentTrack && currentTrack.baseUrl && !isTranslatedTrack(currentTrack)) {
      return currentTrack;
    }

    const list = (tracklist || []).filter((track) => track && track.baseUrl);
    if (list.length === 0) return null;

    const manual = list.filter((track) => track.kind !== 'asr');
    const auto = list.filter((track) => track.kind === 'asr');

    return (
      manual.find((track) => sameLanguage(track.languageCode, audioLanguage)) ||
      auto.find((track) => sameLanguage(track.languageCode, audioLanguage)) ||
      manual[0] ||
      auto[0] ||
      null
    );
  }

  const KANA_RE = /[\u3040-\u30ff]/;
  const CJK_RE = /[\u3400-\u4dbf\u4e00-\u9fff]/g;
  const LETTER_RE =
    /[A-Za-z\u00c0-\u024f\u0370-\u03ff\u0400-\u04ff\u0530-\u058f\u0590-\u05ff\u0600-\u06ff\u0900-\u097f\u0e00-\u0e7f]/g;

  /** 目标固定为中文：原文已经是中文 / 日文汉字时没必要再调接口 */
  function looksChinese(text) {
    const source = String(text ?? '');
    if (KANA_RE.test(source)) return false;

    const cjk = (source.match(CJK_RE) || []).length;
    if (cjk === 0) return false;

    const letters = (source.match(LETTER_RE) || []).length;
    return cjk >= letters;
  }

  function findCueIndexIn(cues, time) {
    let low = 0;
    let high = cues.length - 1;
    let found = -1;

    while (low <= high) {
      const mid = (low + high) >> 1;
      if (cues[mid].start <= time) {
        found = mid;
        low = mid + 1;
      } else {
        high = mid - 1;
      }
    }

    if (found < 0) return -1;
    return time < cues[found].end ? found : -1;
  }

  function lowerBoundStart(cues, time) {
    let low = 0;
    let high = cues.length;
    while (low < high) {
      const mid = (low + high) >> 1;
      if (cues[mid].start < time) low = mid + 1;
      else high = mid;
    }
    return low;
  }

  /* ==========================================================================
   * 播放器桥接
   * ======================================================================== */

  let bridgeSeq = 0;
  const bridgePending = new Map();

  function registerBridgeListener() {
    window.addEventListener('message', (event) => {
      if (event.source && event.source !== window) return;
      const data = event.data;
      if (!data || data.ns !== RESPONSE_NS) return;

      const waiter = bridgePending.get(data.id);
      if (!waiter) return;

      bridgePending.delete(data.id);
      clearTimeout(waiter.timer);
      waiter.resolve(data);
    });
  }

  function requestPlayer(type, payload = {}, timeout = 1000) {
    const id = ++bridgeSeq;

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        bridgePending.delete(id);
        reject(new Error('播放器无响应'));
      }, timeout);

      bridgePending.set(id, { resolve, reject, timer });
      window.postMessage({ ns: REQUEST_NS, id, type, ...payload }, '*');
    });
  }

  async function waitForPlayerState(token, expectedVideoId) {
    for (let attempt = 0; attempt < 16; attempt += 1) {
      if (token !== state.generation) return null;

      const info = await requestPlayer('state', {}, 700).catch(() => null);
      if (
        info?.ok &&
        info.videoId &&
        (!expectedVideoId || info.videoId === expectedVideoId)
      ) {
        return info;
      }

      await delay(300);
    }

    return null;
  }

  /* ==========================================================================
   * 基础工具
   * ======================================================================== */

  function delay(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function getPlayer() {
    return document.getElementById(PLAYER_ID);
  }

  function getVideo() {
    return getPlayer()?.querySelector('video') || null;
  }

  function isAdShowing() {
    const player = getPlayer();
    return Boolean(
      player?.classList.contains('ad-showing') || player?.classList.contains('ad-interrupting')
    );
  }

  function shortError(error) {
    const message = error?.message || String(error || '');
    return message.length > 120 ? `${message.slice(0, 120)}…` : message;
  }

  async function send(message) {
    const response = await chrome.runtime.sendMessage(message);
    if (!response || response.ok !== true) {
      throw new Error(response?.error || '操作失败');
    }
    return response.data;
  }

  /* ==========================================================================
   * 浮层
   * ======================================================================== */

  function ensureCustomElement() {
    if (customElements.get(OVERLAY_TAG)) return;
    customElements.define(OVERLAY_TAG, class extends HTMLElement {});
  }

  function ensureControlsObserver() {
    const player = getPlayer();
    if (!player) return;

    if (state.controlsObserver) state.controlsObserver.disconnect();
    state.controlsObserver = new MutationObserver(() => positionOverlay());
    state.controlsObserver.observe(player, {
      attributes: true,
      attributeFilter: ['class', 'style']
    });
  }

  function ensureOverlay() {
    const player = getPlayer();
    if (!player) return null;

    if (state.overlay?.isConnected) {
      ensureControlsObserver();
      return state.overlay;
    }

    ensureCustomElement();

    const host = document.createElement(OVERLAY_TAG);
    host.id = 'hymt-youtube-subtitles';

    const shadow = host.attachShadow({ mode: 'open' });
    const style = document.createElement('style');
    style.textContent = `
      :host {
        position: absolute;
        left: 50%;
        bottom: var(--hymt-bottom, 10%);
        transform: translateX(-50%);
        z-index: 60;
        display: none;
        max-width: min(82%, 1100px);
        pointer-events: none;
        text-align: center;
        font-family: "YouTube Sans", "Roboto", system-ui, -apple-system, "Segoe UI",
          "Microsoft YaHei", "PingFang SC", sans-serif;
      }
      :host([data-visible]) {
        display: block;
      }
      .box {
        display: inline-block;
        padding: 3px 10px 4px;
        border-radius: 4px;
        background: rgba(8, 8, 8, 0.72);
        color: #fff;
        font-size: 21px;
        font-weight: 500;
        line-height: 1.45;
        letter-spacing: normal;
        white-space: pre-line;
        word-break: break-word;
        text-shadow: 0 1px 2px rgba(0, 0, 0, 0.75);
      }
    `;

    const box = document.createElement('div');
    box.className = 'box';
    shadow.append(style, box);

    player.appendChild(host);
    state.overlay = host;
    state.overlayBox = box;

    ensureControlsObserver();
    positionOverlay();
    return host;
  }

  function positionOverlay() {
    const player = getPlayer();
    const host = state.overlay;
    if (!player || !host || !host.isConnected) return;

    const playerRect = player.getBoundingClientRect();
    if (!playerRect.height) return;

    let bottom = Math.max(8, Math.round(playerRect.height * 0.1));
    const captionWindow = player.querySelector(
      '.ytp-caption-window-container .caption-window'
    );

    if (captionWindow) {
      const rect = captionWindow.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        const candidate = playerRect.bottom - rect.bottom;
        if (candidate >= 0 && candidate < playerRect.height * 0.6) {
          bottom = Math.max(8, Math.round(candidate));
        }
      }
    }

    host.style.setProperty('--hymt-bottom', `${bottom}px`);
  }

  function positionOverlayThrottled() {
    const now = Date.now();
    if (now - state.lastPositionAt < POSITION_REFRESH_MS) return;
    state.lastPositionAt = now;
    positionOverlay();
  }

  function setOverlayText(text) {
    const value = String(text ?? '').trim();
    const host = state.overlay;
    const box = state.overlayBox;

    if (!host || !box || !value) {
      hideOverlay();
      return;
    }

    if (box.textContent !== value) box.textContent = value;
    host.setAttribute('data-visible', '');
    positionOverlayThrottled();
  }

  function hideOverlay() {
    state.overlay?.removeAttribute('data-visible');
  }

  /* ==========================================================================
   * 原生字幕隐藏
   * ======================================================================== */

  function setNativeHidden(hidden) {
    const player = getPlayer();

    if (hidden) {
      if (!player) return;
      for (const container of player.querySelectorAll('.ytp-caption-window-container')) {
        if (!state.hiddenContainers.has(container)) {
          state.hiddenContainers.set(container, {
            value: container.style.getPropertyValue('visibility'),
            priority: container.style.getPropertyPriority('visibility')
          });
        }
        container.style.setProperty('visibility', 'hidden', 'important');
      }
      return;
    }

    for (const [container, saved] of state.hiddenContainers) {
      if (saved.value) container.style.setProperty('visibility', saved.value, saved.priority);
      else container.style.removeProperty('visibility');
    }
    state.hiddenContainers.clear();
  }

  function syncNativeHidden() {
    if (!state.active || !state.wantNativeHidden || isAdShowing()) {
      if (state.nativeHidden) {
        setNativeHidden(false);
        state.nativeHidden = false;
      }
      return;
    }

    const now = Date.now();
    if (!state.nativeHidden || now - state.lastNativeSyncAt > NATIVE_SYNC_MS) {
      setNativeHidden(true);
      state.nativeHidden = true;
      state.lastNativeSyncAt = now;
    }
  }

  /* ==========================================================================
   * 播放器按钮 / 提示
   * ======================================================================== */

  function ensureButton() {
    const player = getPlayer();
    if (!player) return;

    const controls = player.querySelector('.ytp-right-controls');
    if (!controls) return;

    let button = controls.querySelector('.hymt-subtitle-button');

    if (!button) {
      button = document.createElement('button');
      button.type = 'button';
      button.className = 'ytp-button hymt-subtitle-button';
      button.innerHTML = '<span class="hymt-subtitle-icon">译</span>';
      button.addEventListener('click', onButtonClick);

      Object.assign(button.style, {
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        width: '48px',
        height: '100%',
        padding: '0',
        fontFamily: '"YouTube Sans", "Roboto", system-ui, sans-serif',
        fontSize: '15px',
        fontWeight: '600',
        lineHeight: '1'
      });

      const icon = button.querySelector('.hymt-subtitle-icon');
      if (icon) icon.style.transform = 'translateY(-1px)';

      const anchor = controls.querySelector('.ytp-settings-button');
      controls.insertBefore(button, anchor || null);
    }

    state.button = button;
    updateButton();
  }

  function updateButton() {
    const button = state.button;
    if (!button) return;

    const active = state.enabled && state.active;
    button.style.color = active ? '#3ea6ff' : '';
    button.setAttribute('aria-pressed', String(active));

    let title;
    if (!state.enabled) title = '开启字幕翻译';
    else if (!state.apiReady) title = '字幕翻译：请先在扩展弹窗填写 API Key';
    else if (!state.hasCaptions) title = '字幕翻译：此视频没有可用字幕';
    else if (state.active) title = '关闭字幕翻译，显示原文';
    else title = '开启字幕翻译';

    button.title = title;
    button.setAttribute('aria-label', title);
  }

  function onButtonClick(event) {
    event.preventDefault();
    event.stopPropagation();

    const next = !state.enabled;
    chrome.storage.sync.set({ [STORAGE_ENABLED]: next }).catch((error) => {
      showToast(`保存字幕翻译开关失败：${shortError(error)}`);
    });
  }

  function showToast(text, duration = 4500) {
    const player = getPlayer();
    if (!player) return;

    let toast = player.querySelector('.hymt-subtitle-toast');
    if (!toast) {
      toast = document.createElement('div');
      toast.className = 'hymt-subtitle-toast';
      Object.assign(toast.style, {
        position: 'absolute',
        left: '50%',
        bottom: '80px',
        transform: 'translateX(-50%)',
        zIndex: '70',
        maxWidth: '80%',
        padding: '8px 14px',
        borderRadius: '6px',
        background: 'rgba(20, 20, 20, 0.88)',
        color: '#fff',
        font: '13px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif',
        textAlign: 'center',
        pointerEvents: 'none',
        boxShadow: '0 2px 8px rgba(0, 0, 0, 0.4)'
      });
      player.appendChild(toast);
    }

    toast.textContent = text;
    clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(() => toast.remove(), duration);
  }

  function showToastOnce(text, duration) {
    const now = Date.now();
    if (state.lastErrorText === text && now - state.lastErrorAt < 30000) return;
    state.lastErrorText = text;
    state.lastErrorAt = now;
    showToast(text, duration);
  }

  /* ==========================================================================
   * 渲染循环
   * ======================================================================== */

  function startTick() {
    if (state.tickTimer) {
      clearTimeout(state.tickTimer);
      state.tickTimer = 0;
    }
    if (state.rafId) {
      cancelAnimationFrame(state.rafId);
      state.rafId = 0;
    }

    const loop = () => {
      state.rafId = 0;
      if (!state.active) return;

      const video = getVideo();
      if (!video) {
        scheduleTick();
        return;
      }

      const now = Date.now();
      if (now - state.lastButtonCheckAt > 1000) {
        state.lastButtonCheckAt = now;
        ensureButton();
      }
      syncNativeHidden();

      if (isAdShowing()) {
        hideOverlay();
      } else if (state.domMode) {
        ensureDomObserver();
        updateOverlayDom();
      } else {
        updateOverlay(video.currentTime);
        maybePrefetch(video);
      }

      if (!video.paused && !document.hidden) {
        state.rafId = requestAnimationFrame(loop);
      } else {
        scheduleTick();
      }
    };

    loop();
  }

  function scheduleTick() {
    if (state.tickTimer) return;
    state.tickTimer = setTimeout(() => {
      state.tickTimer = 0;
      if (state.active) startTick();
    }, 300);
  }

  function updateOverlay(time) {
    if (!state.active) {
      hideOverlay();
      return;
    }

    if (state.cues.length === 0) {
      hideOverlay();
      return;
    }

    const index = findCueIndexIn(state.cues, time);
    if (index === -1) {
      hideOverlay();
      return;
    }

    const cue = state.cues[index];
    const translated = state.translations.get(index);
    setOverlayText(translated || cue.text);
  }

  function updateOverlayDom() {
    if (!state.active || !state.domMode) return;
    setOverlayText(state.domTranslation || state.domText);
  }

  /* ==========================================================================
   * 预翻译
   * ======================================================================== */

  function maybePrefetch(video) {
    if (state.domMode || state.queueRunning) return;
    if (!video || video.paused || document.hidden || isAdShowing()) return;
    if (Date.now() < state.retryAt) return;

    if (
      state.lastPrefetchTime >= 0 &&
      Math.abs(video.currentTime - state.lastPrefetchTime) < PREFETCH_MIN_STEP_SECONDS
    ) {
      return;
    }

    state.lastPrefetchTime = video.currentTime;
    void schedulePrefetch();
  }

  async function schedulePrefetch() {
    if (!state.active || state.domMode || state.queueRunning) return;

    const video = getVideo();
    if (!video) return;
    if (video.paused || document.hidden || isAdShowing()) return;
    if (Date.now() < state.retryAt) return;

    const now = video.currentTime;
    const activeIndex = findCueIndexIn(state.cues, now);
    const first = activeIndex >= 0 ? activeIndex : lowerBoundStart(state.cues, now);
    const endTime = now + PREFETCH_SECONDS;
    const indices = [];

    for (let index = first; index < state.cues.length; index += 1) {
      const cue = state.cues[index];
      if (!cue || cue.start > endTime) break;

      if (state.translations.has(index) || state.pending.has(index)) continue;

      if (looksChinese(cue.text)) {
        state.translations.set(index, cue.text);
        continue;
      }

      indices.push(index);
    }

    if (indices.length === 0) return;

    const batch = buildBatches(indices, state.cues)[0];
    if (!batch || batch.length === 0) return;

    const generation = state.generation;
    state.queueRunning = true;
    for (const index of batch) state.pending.add(index);

    try {
      const response = await send({
        type: 'translate:texts',
        texts: batch.map((index) => state.cues[index].text)
      });

      if (generation !== state.generation) return;

      const translations = Array.isArray(response?.translations) ? response.translations : [];
      batch.forEach((index, position) => {
        state.pending.delete(index);
        const value = translations[position];
        if (typeof value === 'string' && value.trim()) {
          state.translations.set(index, value.trim());
        } else {
          // 后台已重试过仍失败：先显示原文，避免同一批字幕反复重发
          state.translations.set(index, state.cues[index].text);
        }
      });

      state.retryAt = 0;
      if ((response?.failed || 0) > 0) {
        showToastOnce('部分字幕翻译失败，已显示原文');
      }
    } catch (error) {
      for (const index of batch) state.pending.delete(index);
      if (generation === state.generation) {
        state.retryAt = Date.now() + ERROR_RETRY_MS;
        showToastOnce(`字幕翻译失败：${shortError(error)}`);
      }
    } finally {
      if (generation === state.generation) {
        state.queueRunning = false;
        void schedulePrefetch();
      }
    }
  }

  /* ==========================================================================
   * DOM 实时降级
   * ======================================================================== */

  function ensureDomObserver() {
    if (!state.domMode) return;

    const container = getPlayer()?.querySelector('.ytp-caption-window-container');
    if (!container || container === state.domObserverTarget) return;

    if (state.domObserver) state.domObserver.disconnect();
    state.domObserver = new MutationObserver(scheduleDomRead);
    state.domObserver.observe(container, {
      childList: true,
      subtree: true,
      characterData: true
    });
    state.domObserverTarget = container;
    scheduleDomRead();
  }

  function scheduleDomRead() {
    clearTimeout(state.domTimer);
    state.domTimer = setTimeout(readDomCaption, 180);
  }

  function readDomCaption() {
    if (!state.active || !state.domMode) return;

    const player = getPlayer();
    const container = player?.querySelector('.ytp-caption-window-container');
    if (!container) return;

    const segments = Array.from(container.querySelectorAll('.ytp-caption-segment'));
    const text = normalizeText(segments.map((segment) => segment.textContent || '').join(' '));

    if (text === state.domText) return;

    state.domText = text;
    state.domTranslation = '';

    if (!text) {
      hideOverlay();
      return;
    }

    if (looksChinese(text)) {
      state.domTranslation = text;
      updateOverlayDom();
      return;
    }

    updateOverlayDom();
    queueDomTranslation(text);
  }

  function queueDomTranslation(text) {
    if (state.domPending) {
      state.domQueuedText = text;
      return;
    }
    void translateDomText(text);
  }

  async function translateDomText(text) {
    state.domPending = true;
    state.domQueuedText = '';

    const generation = state.generation;

    try {
      const response = await send({ type: 'translate:texts', texts: [text] });
      if (generation !== state.generation || !state.domMode) return;

      const value = response?.translations?.[0];
      if (typeof value === 'string' && value.trim() && state.domText === text) {
        state.domTranslation = value.trim();
        updateOverlayDom();
      }
    } catch (error) {
      if (generation === state.generation) {
        showToastOnce(`实时字幕翻译失败：${shortError(error)}`);
      }
    } finally {
      state.domPending = false;
      const queued = state.domQueuedText;
      state.domQueuedText = '';
      if (queued && queued !== text && generation === state.generation) {
        void translateDomText(queued);
      }
    }
  }

  function startDomFallback(token, message) {
    if (token !== state.generation) return;

    const player = getPlayer();
    if (!player) return;

    state.domMode = true;
    state.active = true;
    state.cues = [];
    state.translations.clear();
    state.wantNativeHidden = true;
    state.nativeHidden = false;

    ensureOverlay();
    ensureButton();
    setNativeHidden(true);
    state.nativeHidden = true;

    if (message) showToastOnce(message);

    const container = player.querySelector('.ytp-caption-window-container');
    if (!container) {
      if (state.domRetries < 5) {
        state.domRetries += 1;
        state.domRetryTimer = setTimeout(() => {
          if (token === state.generation) startDomFallback(token, '');
        }, 1000);
      } else {
        showToast('未找到字幕容器，请确认视频已开启字幕');
        stopTranslation();
      }
      return;
    }

    state.domRetries = 0;
    ensureDomObserver();
    startTick();
    updateButton();
  }

  /* ==========================================================================
   * 启停 / 生命周期
   * ======================================================================== */

  async function readEnabled() {
    try {
      const stored = await chrome.storage.sync.get({ [STORAGE_ENABLED]: true });
      return stored[STORAGE_ENABLED] !== false;
    } catch {
      return true;
    }
  }

  function cancelLoops() {
    if (state.rafId) {
      cancelAnimationFrame(state.rafId);
      state.rafId = 0;
    }
    clearTimeout(state.tickTimer);
    state.tickTimer = 0;
    clearTimeout(state.domTimer);
    state.domTimer = 0;
    clearTimeout(state.domRetryTimer);
    state.domRetryTimer = 0;

    if (state.domObserver) {
      state.domObserver.disconnect();
      state.domObserver = null;
    }
    state.domObserverTarget = null;
    if (state.controlsObserver) {
      state.controlsObserver.disconnect();
      state.controlsObserver = null;
    }
  }

  function resetForStart() {
    cancelLoops();
    hideOverlay();
    setNativeHidden(false);

    state.active = false;
    state.domMode = false;
    state.queueRunning = false;
    state.pending.clear();
    state.cues = [];
    state.translations.clear();
    state.domText = '';
    state.domTranslation = '';
    state.domPending = false;
    state.domQueuedText = '';
    state.domRetries = 0;
    state.retryAt = 0;
    state.apiReady = false;
    state.hasCaptions = false;
    state.trackKey = '';
    state.videoId = '';
    state.wantNativeHidden = false;
    state.nativeHidden = false;
    state.lastPrefetchTime = -1;
    state.lastNativeSyncAt = 0;
    updateButton();
  }

  function stopTranslation() {
    state.generation += 1;
    cancelLoops();
    hideOverlay();
    setNativeHidden(false);

    state.active = false;
    state.domMode = false;
    state.queueRunning = false;
    state.pending.clear();
    state.domPending = false;
    state.domQueuedText = '';
    state.wantNativeHidden = false;
    state.nativeHidden = false;
    updateButton();
  }

  async function start() {
    const token = ++state.generation;
    resetForStart();

    if (!isYouTubeWatchPage()) {
      updateButton();
      return;
    }

    const videoId = videoIdFromUrl();
    state.enabled = await readEnabled();
    if (token !== state.generation) return;

    ensureButton();
    if (!state.enabled) {
      updateButton();
      return;
    }

    let status;
    try {
      status = await send({ type: 'translate:status' });
    } catch (error) {
      if (token !== state.generation) return;
      state.apiReady = false;
      updateButton();
      showToastOnce(`无法读取翻译配置：${shortError(error)}`);
      return;
    }

    if (token !== state.generation) return;

    state.apiReady = Boolean(status?.hasApiKey);
    if (!state.apiReady) {
      updateButton();
      showToastOnce('请先在扩展弹窗填写 TokenHub API Key');
      return;
    }

    const info = await waitForPlayerState(token, videoId);
    if (!info || token !== state.generation) {
      if (token === state.generation) {
        updateButton();
        showToastOnce('无法读取播放器字幕信息，请刷新页面重试');
      }
      return;
    }

    state.videoId = info.videoId || videoIdFromUrl();
    const track = pickTrack(info.tracklist, info.track, info.audioLanguage);
    state.hasCaptions = Boolean(track);

    if (!track) {
      updateButton();
      showToastOnce('此视频没有可用字幕');
      return;
    }

    state.trackKey = `${track.languageCode}|${track.kind}|${track.vssId}`;
    updateButton();

    // 先隐藏原生字幕，避免自动选轨时闪一下原文
    state.wantNativeHidden = true;
    setNativeHidden(true);
    state.nativeHidden = true;

    if (
      !info.track ||
      info.track.languageCode !== track.languageCode ||
      (info.track.kind || '') !== (track.kind || '')
    ) {
      await requestPlayer('setTrack', { track }, 2000).catch(() => null);
      await delay(250);
    }

    if (token !== state.generation) return;

    // setOption 之后 YouTube 才创建字幕容器，这里补一次隐藏
    setNativeHidden(true);
    state.nativeHidden = true;

    // 直播字幕持续滚动，预取 JSON3 很容易停在旧内容，直接走 DOM 实时模式
    if (info.isLive) {
      startDomFallback(token, '直播字幕已切换为实时模式');
      return;
    }

    let cues;
    try {
      const timedTextUrl = new URL(track.baseUrl, location.origin).toString();
      const response = await send({ type: 'captions:fetch', url: timedTextUrl });
      cues = parseTimedText(response?.text || '');
    } catch (error) {
      if (token !== state.generation) return;
      startDomFallback(token, `字幕轨道读取失败，已切换为实时模式：${shortError(error)}`);
      return;
    }

    if (token !== state.generation) return;

    if (!cues || cues.length === 0) {
      startDomFallback(token, '字幕轨道为空，已切换为实时模式');
      return;
    }

    state.cues = cues;
    for (let index = 0; index < cues.length; index += 1) {
      if (looksChinese(cues[index].text)) state.translations.set(index, cues[index].text);
    }

    state.active = true;
    ensureOverlay();
    ensureButton();
    setNativeHidden(true);
    state.nativeHidden = true;
    startTick();
    void schedulePrefetch();
    updateButton();
  }

  /* ==========================================================================
   * 导航 / 事件
   * ======================================================================== */

  function checkNavigation() {
    const currentVideoId = videoIdFromUrl();
    const currentUrl = location.href;

    if (currentUrl === state.lastUrl && currentVideoId === state.lastVideoId) return;

    const changedVideo = currentVideoId !== state.lastVideoId;
    state.lastUrl = currentUrl;
    state.lastVideoId = currentVideoId;

    if (!changedVideo) return;

    stopTranslation();
    state.hasCaptions = false;
    state.apiReady = false;

    if (currentVideoId) void start();
  }

  function scheduleNavigationCheck() {
    clearTimeout(state.navTimer);
    state.navTimer = setTimeout(checkNavigation, 400);
  }

  function handleVideoEvent(event) {
    if (!state.active) return;
    if (!(event.target instanceof HTMLVideoElement)) return;

    if (event.type === 'seeked') {
      state.lastPrefetchTime = -1;
      startTick();
      void schedulePrefetch();
    } else if (event.type === 'play') {
      startTick();
      void schedulePrefetch();
    } else if (event.type === 'pause') {
      startTick();
    }
  }

  function init() {
    if (state.initialized) return;
    state.initialized = true;

    registerBridgeListener();

    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'sync' || !changes[STORAGE_ENABLED]) return;
      state.enabled = changes[STORAGE_ENABLED].newValue !== false;
      updateButton();

      if (!state.enabled) stopTranslation();
      else void start();
    });

    chrome.runtime.onMessage.addListener((message) => {
      if (message?.type !== 'subtitle:statusChanged') return;
      if (state.enabled && !state.active) void start();
    });

    document.addEventListener('yt-navigate-finish', scheduleNavigationCheck, true);
    document.addEventListener('yt-page-data-updated', scheduleNavigationCheck, true);
    window.addEventListener('popstate', scheduleNavigationCheck, true);
    window.addEventListener('resize', positionOverlay);
    document.addEventListener('fullscreenchange', positionOverlay);
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden && state.active) startTick();
    });

    document.addEventListener('play', handleVideoEvent, true);
    document.addEventListener('pause', handleVideoEvent, true);
    document.addEventListener('seeked', handleVideoEvent, true);

    state.lastUrl = location.href;
    state.lastVideoId = videoIdFromUrl();

    // 兜底：有些 SPA 导航不会触发 yt-navigate-finish
    setInterval(checkNavigation, 1000);

    // 播放器控件被 YouTube 重建时，即使翻译总开关关闭也要把按钮补回来
    setInterval(() => {
      if (isYouTubeWatchPage()) ensureButton();
    }, 2000);

    // 兜底：Key 是在打开视频之后才填写的；即使后台通知失败也能自动恢复
    setInterval(() => {
      if (!isYouTubeWatchPage() || !state.enabled) return;
      if (!state.active && !state.apiReady) void start();
    }, 15000);

    if (state.lastVideoId) void start();
  }

  // 首页 / 搜索结果等页面也要初始化监听，否则 SPA 进入 watch 页时脚本不会再执行
  if (isYouTubeHost()) init();

  // 供 .dev-test/subtitle-test.js 直接调用纯函数
  globalThis.__hymtSubtitleTest = {
    parseTimedText,
    buildBatches,
    parseBatchTranslation,
    pickTrack,
    looksChinese,
    findCueIndexIn,
    lowerBoundStart,
    normalizeText
  };
})();

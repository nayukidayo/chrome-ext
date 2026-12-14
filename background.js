/**
 * 后台 Service Worker
 *
 * 1) 代理切换：在「走本地代理(fixed_servers)」与「直连(direct)」之间切换（chrome.proxy）
 * 2) YouTube 字幕翻译：抓取 timedtext，调用 TokenHub hy-mt2-lite 批量翻译
 * 3) 鼠标手势：内容脚本识别手势后，由这里执行关闭 / 恢复 / 刷新 / 前进后退 /
 *    切换左右标签页
 */

'use strict';

/**
 * API Key 只允许扩展后台与弹窗读取：
 * 内容脚本 / 网页脚本都无法通过 chrome.storage.local 拿到密钥。
 */
try {
  chrome.storage.local
    .setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' })
    .catch((error) => console.log('[translate] 限制 storage.local 访问失败：', error));
} catch (error) {
  console.log('[translate] 当前 Chrome 不支持 storage.local.setAccessLevel：', error);
}

/**
 * 代理配置
 *
 * 使用 fixed_servers + bypassList：system 模式不允许附带绕过列表，
 * 而翻译请求需要直连 TokenHub，不能依赖代理是否在运行。
 */
const DEFAULT_PROXY_SERVER = 'http://127.0.0.1:10801';
const PROXY_MODES = new Set(['proxy', 'direct']);
const PROXY_SCHEMES = new Set(['http', 'https']);
const PROXY_DEFAULT_PORTS = { http: 80, https: 443 };

/** 不走代理的主机：TokenHub 翻译接口直连，其余请求走本地代理 */
const PROXY_BYPASS_LIST = [
  '*.tencentmaas.com',
  '*.tencentmaas.cn',
  'localhost',
  '127.0.0.1',
  '[::1]',
  '<local>'
];

/* ============================================================================
 * 代理
 * ========================================================================== */

function proxySet(details) {
  return new Promise((resolve, reject) => {
    chrome.proxy.settings.set(details, () => {
      const error = chrome.runtime.lastError;
      if (error) reject(new Error(error.message));
      else resolve();
    });
  });
}

function proxyGet(details) {
  return new Promise((resolve, reject) => {
    chrome.proxy.settings.get(details, (value) => {
      const error = chrome.runtime.lastError;
      if (error) reject(new Error(error.message));
      else resolve(value);
    });
  });
}

/** 解析 "http://127.0.0.1:10801" / "127.0.0.1:10801" */
function parseProxyServer(input) {
  const raw = String(input ?? '').trim();
  if (!raw) return null;

  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `http://${raw}`;

  let url;
  try {
    url = new URL(withScheme);
  } catch {
    return null;
  }

  const scheme = url.protocol.slice(0, -1).toLowerCase();
  if (!PROXY_SCHEMES.has(scheme)) return null;
  // chrome.proxy 不支持带账号密码的代理
  if (url.username || url.password) return null;

  let host = url.hostname;
  if (!host) return null;
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);

  const port = url.port ? Number(url.port) : PROXY_DEFAULT_PORTS[scheme];
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;

  return { scheme, host, port };
}

function formatProxyServer(server) {
  const host = server.host.includes(':') ? `[${server.host}]` : server.host;
  return `${server.scheme}://${host}:${server.port}`;
}

function buildProxyConfig(server) {
  return {
    mode: 'fixed_servers',
    rules: {
      singleProxy: { scheme: server.scheme, host: server.host, port: server.port },
      bypassList: PROXY_BYPASS_LIST
    }
  };
}

async function getProxyServer() {
  const { proxyServer } = await chrome.storage.local.get({ proxyServer: DEFAULT_PROXY_SERVER });
  return parseProxyServer(proxyServer) || parseProxyServer(DEFAULT_PROXY_SERVER);
}

async function readProxyState() {
  let settings = null;
  try {
    settings = await proxyGet({ incognito: false });
  } catch (error) {
    console.log('[proxy] 读取代理设置失败：', error);
  }

  const server = await getProxyServer();
  const rawMode = settings?.value?.mode || 'fixed_servers';

  let mode;
  if (rawMode === 'direct') mode = 'direct';
  else if (rawMode === 'fixed_servers') mode = 'proxy';
  else mode = 'other'; // system / pac_script / auto_detect 等扩展之外的配置

  return {
    mode,
    rawMode,
    server: formatProxyServer(server),
    bypass: PROXY_BYPASS_LIST,
    levelOfControl: settings?.levelOfControl || 'controllable_by_this_extension'
  };
}

async function applyProxyMode(mode) {
  if (!PROXY_MODES.has(mode)) throw new Error(`不支持的代理模式：${mode}`);

  const config = mode === 'direct' ? { mode: 'direct' } : buildProxyConfig(await getProxyServer());

  await proxySet({ value: config, scope: 'regular' });
  await refreshBadge();

  return readProxyState();
}

/** 更新代理地址；当前处于「代理」态时立即生效 */
async function setProxyServer(input) {
  const server = parseProxyServer(input);
  if (!server) throw new Error('代理地址格式不正确，示例：http://127.0.0.1:10801');

  await chrome.storage.local.set({ proxyServer: formatProxyServer(server) });

  if ((await readProxyState()).mode === 'proxy') {
    await proxySet({ value: buildProxyConfig(server), scope: 'regular' });
  }

  await refreshBadge();
  return readProxyState();
}

async function refreshBadge() {
  try {
    const { mode } = await readProxyState();
    const label = mode === 'direct' ? '直连' : mode === 'proxy' ? '代理' : '其他';

    await chrome.action.setBadgeText({ text: label });
    await chrome.action.setBadgeBackgroundColor({ color: mode === 'direct' ? '#2e7d32' : '#1565c0' });
    await chrome.action.setTitle({
      title: `工具箱 — 当前代理：${label}`
    });
  } catch (error) {
    console.log('[proxy] 更新角标失败：', error);
  }
}

/* ============================================================================
 * YouTube 字幕翻译（TokenHub hy-mt2-lite）
 * ========================================================================== */

const TRANSLATE_MODEL = 'hy-mt2-lite';
const TRANSLATE_TARGET_LANG = '简体中文';
const TRANSLATE_MAX_ITEMS = 12;
const TRANSLATE_MAX_CHARS = 700;
const TRANSLATE_MAX_TEXT_CHARS = 1000;
const TRANSLATE_TIMEOUT_MS = 20000;
const TRANSLATE_SINGLE_TIMEOUT_MS = 8000;
const TRANSLATE_CACHE_LIMIT = 3000;
const TIMEDTEXT_MAX_BYTES = 8 * 1024 * 1024;

/**
 * 接入地域
 *
 * 广州 / 新加坡是两套互相独立的服务，密钥也不通用（不支持跨地域调用）。
 * 每个地域都有自己的默认地址与官方备用地址。
 * 文档：https://cloud.tencent.com/document/product/1823/130078
 */
const TRANSLATE_REGIONS = [
  {
    id: 'guangzhou',
    label: '广州',
    endpoints: [
      'https://tokenhub.tencentmaas.com/v1/chat/completions',
      'https://tokenhub.tencentmaas.cn/v1/chat/completions'
    ]
  },
  {
    id: 'singapore',
    label: '新加坡',
    endpoints: [
      'https://tokenhub-intl.tencentmaas.com/v1/chat/completions',
      'https://tokenhub-intl.tencentmaas.cn/v1/chat/completions'
    ]
  }
];

const TRANSLATE_REGION_BY_ID = new Map(TRANSLATE_REGIONS.map((region) => [region.id, region]));

/** 译文 LRU：key 直接保存目标语言 + 原文，避免哈希碰撞翻错 */
const translationCache = new Map();
/** 所有翻译请求串行执行，避免多标签页同时打满 TokenHub 配额 */
let translateQueue = Promise.resolve();

function maskApiKey(key) {
  const text = String(key || '');
  if (text.length <= 10) return `${text.slice(0, 2)}…`;
  return `${text.slice(0, 4)}…${text.slice(-4)}`;
}

/** 规范化用户输入：去掉 Bearer 前缀与空白 */
function normalizeApiKey(input) {
  return String(input ?? '')
    .trim()
    .replace(/^Bearer\s+/i, '')
    .trim();
}

const EMPTY_API_KEYS = { guangzhou: '', singapore: '' };

/** 读取两把 Key；旧版本只存了单把 apiKey，自动迁移成广州地域的 Key */
async function getApiKeys() {
  const stored = await chrome.storage.local.get({ apiKeys: null, apiKey: '' });
  const storedKeys = stored.apiKeys && typeof stored.apiKeys === 'object' ? stored.apiKeys : null;

  if (!storedKeys) {
    const migrated = { ...EMPTY_API_KEYS, guangzhou: normalizeApiKey(stored.apiKey) };
    await chrome.storage.local.set({ apiKeys: migrated });
    if (stored.apiKey) await chrome.storage.local.remove('apiKey');
    return migrated;
  }

  const keys = { ...EMPTY_API_KEYS };
  for (const region of TRANSLATE_REGIONS) keys[region.id] = normalizeApiKey(storedKeys[region.id]);
  return keys;
}

async function readApiKeyState() {
  const keys = await getApiKeys();
  const regions = TRANSLATE_REGIONS.map((region) => {
    const apiKey = keys[region.id];
    return {
      id: region.id,
      label: region.label,
      hasApiKey: Boolean(apiKey),
      apiKeyMasked: apiKey ? maskApiKey(apiKey) : ''
    };
  });

  return { hasApiKey: regions.some((region) => region.hasApiKey), regions };
}

async function saveApiKey(regionId, input) {
  const region = TRANSLATE_REGION_BY_ID.get(regionId);
  if (!region) throw new Error(`未知地域：${regionId}`);

  const apiKey = normalizeApiKey(input);
  if (!apiKey) throw new Error('请输入 API Key');
  if (apiKey.length < 8 || !/^[\x21-\x7e]+$/.test(apiKey)) {
    throw new Error('API Key 格式看起来不正确，应为 TokenHub 控制台创建的一串可见字符');
  }

  const keys = await getApiKeys();
  keys[region.id] = apiKey;
  await chrome.storage.local.set({ apiKeys: keys });

  // 已打开的 YouTube 页面不必等用户刷新，立即重新检查 Key 状态
  void notifyYouTubeTabs();

  return readApiKeyState();
}

async function notifyYouTubeTabs() {
  try {
    const tabs = await chrome.tabs.query({ url: 'https://www.youtube.com/*' });
    for (const tab of tabs) {
      if (typeof tab.id !== 'number') continue;
      chrome.tabs.sendMessage(tab.id, { type: 'subtitle:statusChanged' }).catch(() => {});
    }
  } catch (error) {
    console.log('[translate] 通知 YouTube 标签页失败：', error);
  }
}

function extractApiError(raw) {
  try {
    const data = JSON.parse(raw);
    return data?.error?.message || data?.message || data?.Response?.Error?.Message || '';
  } catch {
    return '';
  }
}

/**
 * 发一次请求。
 * 成功 → { ok: true, text }
 * 失败 → { ok: false, error, retryEndpoint }：retryEndpoint 表示换本地域的备用域名
 *        还有意义（网络错误 / 5xx / 返回体损坏）；4xx 属于请求或密钥本身的问题，
 *        换域名没用，但换地域（另一把 Key）可能有用。
 */
async function requestCompletion(endpoint, apiKey, prompt, timeoutMs) {
  let response;
  try {
    response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`
      },
      body: JSON.stringify({
        model: TRANSLATE_MODEL,
        messages: [{ role: 'user', content: prompt }],
        stream: false
      }),
      signal: AbortSignal.timeout(timeoutMs)
    });
  } catch (error) {
    if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
      return {
        ok: false,
        timeout: true,
        error: new Error(`请求超时（${timeoutMs / 1000} 秒）`)
      };
    }
    return {
      ok: false,
      retryEndpoint: true,
      error: new Error(`无法连接 TokenHub：${error?.message || error}`)
    };
  }

  const raw = await response.text();

  if (!response.ok) {
    const message = extractApiError(raw) || raw.slice(0, 300);
    return {
      ok: false,
      retryEndpoint: response.status >= 500,
      error: new Error(`接口错误 ${response.status}：${message}`)
    };
  }

  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    return { ok: false, retryEndpoint: true, error: new Error('接口返回了无法解析的内容') };
  }

  const choice = data?.choices?.[0];
  const content = choice?.message?.content;
  if (typeof content === 'string' && content.trim()) {
    return { ok: true, text: content.trim() };
  }

  if (choice?.finish_reason === 'sensitive') {
    return { ok: false, fatal: true, error: new Error('内容未通过审核，无法翻译') };
  }

  return { ok: false, retryEndpoint: false, error: new Error('模型没有返回译文') };
}

function shuffleRegions(regions) {
  const order = regions.slice();
  for (let i = order.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [order[i], order[j]] = [order[j], order[i]];
  }
  return order;
}

/** 随机挑地域 → 失败切另一地域 → 最后尝试各地域的备用域名 */
async function callModel(prompt, timeoutMs) {
  const keys = await getApiKeys();
  const usable = TRANSLATE_REGIONS.filter((region) => Boolean(keys[region.id]));

  if (usable.length === 0) {
    throw new Error(
      '未填写 API Key：请点击工具栏图标，在「YouTube 字幕翻译」中填写广州或新加坡的 TokenHub API Key'
    );
  }

  const order = shuffleRegions(usable);
  const attempts = [];
  for (const region of order) attempts.push({ region, endpoint: region.endpoints[0] });
  for (const region of order) {
    for (const endpoint of region.endpoints.slice(1)) attempts.push({ region, endpoint });
  }

  const failures = new Map();
  const deadRegions = new Set();

  for (const { region, endpoint } of attempts) {
    if (deadRegions.has(region.id)) continue;

    const result = await requestCompletion(endpoint, keys[region.id], prompt, timeoutMs);
    if (result.ok) return result.text;

    if (!failures.has(region.id)) failures.set(region.id, result.error);
    if (result.fatal) throw result.error;
    // 超时不再纠缠该地域；4xx 属于请求或密钥本身的问题，换域名同样无效
    if (result.timeout || !result.retryEndpoint) deadRegions.add(region.id);
  }

  const errors = usable.filter((region) => failures.has(region.id));
  if (errors.length === 1) throw failures.get(errors[0].id);

  throw new Error(
    `翻译失败（${errors
      .map((region) => `${region.label}：${failures.get(region.id).message}`)
      .join('；')}）`
  );
}

function normalizeSource(raw) {
  return String(raw ?? '')
    .replace(/[\u200b-\u200d\ufeff]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, TRANSLATE_MAX_TEXT_CHARS);
}

function cleanTranslation(value) {
  return String(value ?? '')
    .trim()
    .replace(/^(译文|翻译|简体中文|Translation)\s*[:：]\s*/i, '')
    .replace(/^["'“”‘’]+|["'“”‘’]+$/g, '')
    .trim();
}

function translationKey(text) {
  return `${TRANSLATE_TARGET_LANG}\u0000${text}`;
}

function cacheGet(text) {
  const key = translationKey(text);
  if (!translationCache.has(key)) return undefined;
  const value = translationCache.get(key);
  // 命中后移到末尾，近似 LRU
  translationCache.delete(key);
  translationCache.set(key, value);
  return value;
}

function cacheSet(text, value) {
  const key = translationKey(text);
  if (translationCache.size >= TRANSLATE_CACHE_LIMIT) {
    const oldest = translationCache.keys().next().value;
    translationCache.delete(oldest);
  }
  translationCache.set(key, value);
}

function buildBatchPrompt(texts) {
  const lines = texts.map((text, index) => `${index + 1}|${text}`).join('\n');
  return [
    `请把下面的字幕逐条翻译为${TRANSLATE_TARGET_LANG}。`,
    '要求：只输出译文；每条对应一行；保持编号；使用「编号|译文」的格式；不要合并、拆分或添加解释。',
    '',
    lines
  ].join('\n');
}

function singlePrompt(text) {
  return `将以下文本翻译为${TRANSLATE_TARGET_LANG}，注意只需要输出翻译后的结果，不要额外解释：${text}`;
}

/** 从模型输出里解析「编号|译文」，缺行返回 null */
function parseBatchOutput(raw, count) {
  const results = new Array(count).fill(null);
  const lines = String(raw ?? '').split(/\r?\n/);

  for (const line of lines) {
    const match = line.match(/^\s*(\d{1,3})\s*(?:[|｜:：.、]|\t)\s*(.+?)\s*$/);
    if (!match) continue;

    const index = Number(match[1]) - 1;
    if (index < 0 || index >= count) continue;

    const value = cleanTranslation(match[2]);
    if (value) results[index] = value;
  }

  return results;
}

async function translateBatch(texts) {
  const results = new Array(texts.length).fill(null);
  const missing = [];

  texts.forEach((text, index) => {
    const cached = cacheGet(text);
    if (cached !== undefined) results[index] = cached;
    else missing.push(index);
  });

  if (missing.length === 0) return results;

  for (let offset = 0; offset < missing.length; offset += TRANSLATE_MAX_ITEMS) {
    const indices = missing.slice(offset, offset + TRANSLATE_MAX_ITEMS);
    const sourceTexts = indices.map((index) => texts[index]);
    const output = await callModel(buildBatchPrompt(sourceTexts), TRANSLATE_TIMEOUT_MS);
    const parsed = parseBatchOutput(output, sourceTexts.length);
    const retry = [];

    parsed.forEach((value, position) => {
      if (value) {
        const index = indices[position];
        results[index] = value;
        cacheSet(texts[index], value);
      } else {
        retry.push(indices[position]);
      }
    });

    if (retry.length === 0) continue;

    // 解析缺行：换更严格的编号提示再试一次，仍缺则逐条翻译
    let retryParsed = [];
    try {
      const retryOutput = await callModel(
        buildBatchPrompt(retry.map((index) => texts[index])),
        TRANSLATE_TIMEOUT_MS
      );
      retryParsed = parseBatchOutput(retryOutput, retry.length);
    } catch {
      retryParsed = [];
    }

    const stillMissing = [];
    retryParsed.forEach((value, position) => {
      if (value) {
        const index = retry[position];
        results[index] = value;
        cacheSet(texts[index], value);
      } else {
        stillMissing.push(retry[position]);
      }
    });

    for (const index of stillMissing) {
      try {
        const value = cleanTranslation(
          await callModel(singlePrompt(texts[index]), TRANSLATE_SINGLE_TIMEOUT_MS)
        );
        if (value) {
          results[index] = value;
          cacheSet(texts[index], value);
        }
      } catch {
        // 单条失败保留 null，前端会显示原文
      }
    }
  }

  return results;
}

function validateTranslationTexts(rawTexts) {
  if (!Array.isArray(rawTexts) || rawTexts.length === 0) {
    throw new Error('没有可翻译的字幕');
  }
  if (rawTexts.length > TRANSLATE_MAX_ITEMS * 2) {
    throw new Error(`一次最多翻译 ${TRANSLATE_MAX_ITEMS * 2} 条字幕`);
  }

  const texts = rawTexts.map(normalizeSource);
  const totalChars = texts.reduce((sum, text) => sum + text.length, 0);
  if (totalChars === 0) throw new Error('没有可翻译的字幕');
  if (totalChars > TRANSLATE_MAX_CHARS * 3) throw new Error('字幕内容过长');

  return texts;
}

function enqueueTranslation(task) {
  const run = translateQueue.then(task, task);
  translateQueue = run.then(
    () => undefined,
    () => undefined
  );
  return run;
}

async function readTranslateStatus() {
  const keys = await getApiKeys();
  return {
    hasApiKey: TRANSLATE_REGIONS.some((region) => Boolean(keys[region.id])),
    model: TRANSLATE_MODEL,
    targetLang: TRANSLATE_TARGET_LANG
  };
}

/** 只允许 youtube.com/api/timedtext，避免被内容脚本当成任意 URL 代理 */
async function fetchTimedText(rawUrl) {
  let url;
  try {
    url = new URL(String(rawUrl ?? ''));
  } catch {
    throw new Error('字幕地址无效');
  }

  const host = url.hostname.toLowerCase();
  const allowedHost = host === 'youtube.com' || host.endsWith('.youtube.com');
  if (url.protocol !== 'https:' || !allowedHost || url.pathname !== '/api/timedtext') {
    throw new Error('不允许的字幕地址');
  }

  url.searchParams.set('fmt', 'json3');

  let response;
  try {
    response = await fetch(url.toString(), { signal: AbortSignal.timeout(15000) });
  } catch (error) {
    throw new Error(`字幕请求失败：${error?.message || error}`);
  }

  if (!response.ok) throw new Error(`字幕请求失败：HTTP ${response.status}`);

  const text = await response.text();
  if (text.length > TIMEDTEXT_MAX_BYTES) throw new Error('字幕文件过大');
  if (!text.trim()) throw new Error('字幕内容为空');

  return { text };
}

/* ============================================================================
 * 鼠标手势
 * ========================================================================== */

function requireTabId(sender) {
  const tabId = sender?.tab?.id;
  if (typeof tabId !== 'number') throw new Error('无法确定当前标签页');
  return tabId;
}

/** 关闭手势所在的标签页 */
async function closeGestureTab(sender) {
  await chrome.tabs.remove(requireTabId(sender));
  return { action: 'closeTab' };
}

/** 刷新手势所在的标签页（手势在 iframe 里也能刷新整个页面） */
async function reloadGestureTab(sender) {
  await chrome.tabs.reload(requireTabId(sender));
  return { action: 'reloadTab' };
}

/** 「左」：后退到上一页；没有历史记录时什么都不做 */
async function goBackGestureTab(sender) {
  const tabId = requireTabId(sender);
  try {
    await chrome.tabs.goBack(tabId);
  } catch {
    // 没有可后退的页面（Cannot find a next page in history）：静默忽略
  }
  return { action: 'goBack' };
}

/** 「右」：前进到下一页；没有历史记录时什么都不做 */
async function goForwardGestureTab(sender) {
  const tabId = requireTabId(sender);
  try {
    await chrome.tabs.goForward(tabId);
  } catch {
    // 没有可前进的页面（Cannot find a next page in history）：静默忽略
  }
  return { action: 'goForward' };
}

/**
 * 「上左」/「上右」：切换到左边 / 右边的标签页
 * 已是最左 / 最右时绕到另一端，和大多数手势扩展的习惯一致
 */
async function switchGestureTab(sender, offset) {
  const tabId = requireTabId(sender);
  const tab = await chrome.tabs.get(tabId);
  const tabs = await chrome.tabs.query({ windowId: tab.windowId });
  if (tabs.length < 2) return { action: offset < 0 ? 'switchTabLeft' : 'switchTabRight' };

  const index = tabs.findIndex((item) => item.id === tabId);
  const target = tabs[(index + offset + tabs.length) % tabs.length];
  await chrome.tabs.update(target.id, { active: true });

  return { action: offset < 0 ? 'switchTabLeft' : 'switchTabRight' };
}

/**
 * 「上」/「下」：让顶层框架把整页滚到顶部 / 底部
 * 手势可能起自 iframe，那里没有可滚动的整页，必须转给 frameId 0
 */
async function scrollGestureTab(sender, edge) {
  const tabId = requireTabId(sender);
  try {
    await chrome.tabs.sendMessage(tabId, { type: `gesture:scroll${edge}` }, { frameId: 0 });
  } catch (error) {
    console.log('[gesture] 通知顶层框架滚动失败：', error);
  }
  return { action: `scroll${edge}` };
}

/** 恢复最近关闭的页面；最近关闭的是窗口时恢复整个窗口 */
async function reopenClosedTab() {
  const sessions = await chrome.sessions.getRecentlyClosed({ maxResults: 1 });
  const latest = sessions?.[0];
  if (!latest) throw new Error('没有可恢复的页面');

  if (latest.tab) {
    await chrome.sessions.restore(latest.tab.sessionId);
    return { action: 'reopenTab', kind: 'tab' };
  }
  if (latest.window) {
    await chrome.sessions.restore(latest.window.sessionId);
    return { action: 'reopenTab', kind: 'window' };
  }

  throw new Error('没有可恢复的页面');
}

/* ============================================================================
 * 消息分发
 * ========================================================================== */

async function handleMessage(message, sender) {
  switch (message?.type) {
    case 'proxy:get':
      return readProxyState();
    case 'proxy:set':
      return applyProxyMode(message.mode);
    case 'proxy:server':
      return setProxyServer(message.server);
    case 'translate:status':
      return readTranslateStatus();
    case 'translate:texts':
      return enqueueTranslation(async () => {
        const texts = validateTranslationTexts(message.texts);
        const translations = await translateBatch(texts);
        return {
          translations,
          failed: translations.filter((value) => value === null).length
        };
      });
    case 'apikey:get':
      return readApiKeyState();
    case 'apikey:set':
      return saveApiKey(message.region, message.apiKey);
    case 'captions:fetch':
      return fetchTimedText(message.url);
    case 'gesture:closeTab':
      return closeGestureTab(sender);
    case 'gesture:reloadTab':
      return reloadGestureTab(sender);
    case 'gesture:goBack':
      return goBackGestureTab(sender);
    case 'gesture:goForward':
      return goForwardGestureTab(sender);
    case 'gesture:switchTabLeft':
      return switchGestureTab(sender, -1);
    case 'gesture:switchTabRight':
      return switchGestureTab(sender, 1);
    case 'gesture:scrollTop':
      return scrollGestureTab(sender, 'Top');
    case 'gesture:scrollBottom':
      return scrollGestureTab(sender, 'Bottom');
    case 'gesture:reopenTab':
      return reopenClosedTab();
    default:
      throw new Error(`未知消息类型：${message?.type}`);
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  handleMessage(message, sender).then(
    (data) => sendResponse({ ok: true, data }),
    (error) => sendResponse({ ok: false, error: error?.message || String(error) })
  );
  return true; // 异步响应
});

/* ============================================================================
 * 生命周期
 * ========================================================================== */

chrome.runtime.onInstalled.addListener((details) => {
  void (async () => {
    // 首次安装默认走本地代理；旧版本写入的 system 模式迁移为固定代理 + 绕过列表
    const state = await readProxyState();
    const shouldApply =
      details.reason === 'install' ||
      (details.reason === 'update' && state.rawMode === 'system');

    if (shouldApply) {
      await applyProxyMode('proxy').catch((error) =>
        console.log('[proxy] 初始化代理设置失败：', error)
      );
    }

    await refreshBadge();
  })();
});

chrome.runtime.onStartup.addListener(() => {
  void refreshBadge();
});

try {
  chrome.proxy.settings.onChange.addListener(() => {
    void refreshBadge();
  });
} catch (error) {
  console.log('[proxy] 监听代理变化失败：', error);
}

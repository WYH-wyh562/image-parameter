// ============================================
// background.js — Service Worker
// 负责：注入内容脚本、聚合扫描结果、CORS 代理抓图、实时新图转发
// ============================================

const RESTRICTED = /^(chrome|edge|about|devtools|view-source|chrome-extension|chrome-error|chrome-search|data|blob):/;

function isRestricted(url) {
  return !url || RESTRICTED.test(url) ||
    /^https?:\/\/(chrome\.google\.com\/webstore|chromewebstore\.google\.com|microsoftedge\.microsoft\.com\/addons|addons\.mozilla\.org)/.test(url);
}

function isAllowedFetchUrl(url) {
  try {
    const u = new URL(url);
    return (u.protocol === 'http:' || u.protocol === 'https:') && !/^https?:\/\/(chrome\.google\.com|chromewebstore\.google\.com)/.test(url);
  } catch { return false; }
}

// 获取指定标签页（或当前活动标签页）的所有图片
async function getImagesFromActiveTab(forceTabId) {
  let tab;
  if (forceTabId) {
    try { tab = await chrome.tabs.get(forceTabId); }
    catch (e) { throw new Error('找不到目标标签页（页面可能已刷新，请重新打开）'); }
  } else {
    const [t] = await chrome.tabs.query({ active: true, currentWindow: true });
    tab = t;
  }
  if (!tab || !tab.id) throw new Error('没有找到活动标签页');
  if (isRestricted(tab.url)) throw new Error('当前页面是浏览器内部页面，无法扫描');
  // 确保内容脚本已注入（页面可能在安装扩展之前就打开了）
  try {
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['content.js'] });
  } catch (e) {
    // 可能已通过 manifest 注入，忽略
  }
  const resp = await chrome.tabs.sendMessage(tab.id, { type: 'EXTRACT_IMAGES' });
  if (!resp || !resp.success) throw new Error((resp && resp.error) || '内容脚本无响应');
  // 开启实时监控：无限滚动页面（如拼多多）滚动时自动补抓新图
  try {
    await chrome.tabs.sendMessage(tab.id, { type: 'START_LIVE_MONITOR' });
  } catch (e) { /* ignore */ }
  return { images: resp.images || [], tabUrl: tab.url, tabTitle: tab.title || '' };
}

// 绕过 CORS 抓取图片为 data URL（后台拥有 <all_urls> host 权限）
async function fetchImageAsDataUrl(url) {
  if (!isAllowedFetchUrl(url)) throw new Error('不允许抓取该地址');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 30000);
  try {
    const resp = await fetch(url, { headers: { Accept: 'image/*' }, signal: controller.signal });
    if (!resp.ok) throw new Error('HTTP ' + resp.status);
    if (!isAllowedFetchUrl(resp.url)) throw new Error('重定向到不允许的地址');
    const buf = await resp.arrayBuffer();
    let type = resp.headers.get('content-type') || '';
    if (!type.startsWith('image/')) {
      type = detectMime(new Uint8Array(buf)) || 'application/octet-stream';
    }
    let bin = '';
    const bytes = new Uint8Array(buf);
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return 'data:' + type + ';base64,' + btoa(bin);
  } finally {
    clearTimeout(timer);
  }
}

// 绕过 CORS 抓取二进制内容（ArrayBuffer；用于大体积视频，避免 base64 内存爆炸）
async function fetchBytes(url) {
  if (!isAllowedFetchUrl(url)) throw new Error('不允许抓取该地址');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 60000);
  try {
    const resp = await fetch(url, { headers: { Accept: '*/*' }, signal: controller.signal });
    if (!resp.ok) throw new Error('HTTP ' + resp.status);
    if (!isAllowedFetchUrl(resp.url)) throw new Error('重定向到不允许的地址');
    return await resp.arrayBuffer();
  } finally {
    clearTimeout(timer);
  }
}

// 通过文件魔数简单探测图片类型
function detectMime(bytes) {
  const head = Array.from(bytes.slice(0, 12)).map(b => b.toString(16).padStart(2, '0')).join('');
  if (head.startsWith('ffd8ff')) return 'image/jpeg';
  if (head.startsWith('89504e47')) return 'image/png';
  if (head.startsWith('474946')) return 'image/gif';
  if (head.startsWith('52494646') && head.slice(16, 24) === '57454250') return 'image/webp';
  if (head.startsWith('3c737667')) return 'image/svg+xml';
  if (head.startsWith('424d')) return 'image/bmp';
  return null;
}

// 获取图片元信息（文件大小），HEAD 优先，失败回退 GET
async function fetchImageMeta(url) {
  if (!isAllowedFetchUrl(url)) throw new Error('不允许抓取该地址');
  // HEAD
  try {
    const r = await fetch(url, { method: 'HEAD', headers: { Accept: 'image/*' } });
    if (r.ok) {
      const len = parseInt(r.headers.get('content-length') || '0', 10);
      return { size: len > 0 ? len : null, contentType: r.headers.get('content-type') || '' };
    }
  } catch (e) { /* fallback */ }
  // GET 读头部后即中止
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const r = await fetch(url, { headers: { Accept: 'image/*' }, signal: controller.signal });
    if (r.ok) {
      const len = parseInt(r.headers.get('content-length') || '0', 10);
      return { size: len > 0 ? len : null, contentType: r.headers.get('content-type') || '' };
    }
  } catch (e) { /* ignore */ } finally {
    clearTimeout(timer);
  }
  return { size: null, contentType: '' };
}

// ============================================
// SW 实例观测（调试用，可保留）
// Edge/Chromium 的 MV3 service worker 偶发双实例（旧实例未及时终止时顶层代码会执行两次），
// 导致 onDeterminingFilename 的 listener 被重复注册。事件触发时同一扩展的多个 listener
// 各调一次 suggest，违反官方规则「每个扩展只能注册一个 listener」，
// 报 "suggestCallback may not be called more than once"；且多建议时「最后一个调用生效」，
// 若放行分支（suggest()）在匹配分支之后调用，会把自定义名覆盖回 UUID。
// 本变量用于区分每次下载时生效的是哪个 SW 实例。
const IH_INSTANCE = Math.random().toString(36).slice(2, 8);

// ============================================
// 下载命名强制（成熟方案）
// 背景：近期 Chromium 已不再为 blob/data URL 应用 downloads.download 的
// filename 参数，文件名会退化为 UUID 或「下载.zip」之类的兜底名。
// 唯一可靠通道：downloads.onDeterminingFilename —— 在浏览器决定文件名时
// 用 suggest() 强制改写。Ui.Vision 等成熟项目即此方案。
// 匹配方式（双通道）：
//   · 主通道：downloadId 精确关联。下载由本 SW 发起（DOWNLOAD_BLOB），
//     downloads.download 的 callback 同步返回 downloadId 并登记 id→文件名；
//     onDeterminingFilename 触发时按 item.id 命中（不依赖 URL 内容，最可靠）。
//   · 兼容通道：data URL 的 mediatype 中注入短 token（位于 URL 前 256 字符内，
//     可穿越 Chromium 对下载项 url 的 256 字符截断），用 token 精确匹配。
//     保留用于旧通道/本地 downloads.download 兜底。
// ============================================

// 待命名的下载：token → 目标文件名（带过期时间防泄漏）
// 同时持久化到 chrome.storage.session —— MV3 的 service worker 可能被回收重建，
// 若仅存内存，回收后 onDeterminingFilename 触发时新实例拿不到登记表（Ui.Vision 踩过的坑）。
const pendingNames = new Map();

function persistPendingNames() {
  try {
    chrome.storage.session.set({ pendingNames: JSON.stringify(Array.from(pendingNames.entries())) });
  } catch (e) { /* ignore */ }
}
function setPendingName(token, filename, ttl = 60000) {
  pendingNames.set(token, { filename, expires: Date.now() + ttl });
  persistPendingNames();
}
function takePendingName(token) {
  const entry = pendingNames.get(token);
  if (!entry) return null;
  pendingNames.delete(token);
  persistPendingNames();
  if (entry.expires < Date.now()) return null;
  return entry.filename;
}
async function resolvePendingName(token) {
  if (!token) return null;
  const inMem = takePendingName(token);
  if (inMem) return inMem;
  // 兜底：SW 刚被回收重建时，从 storage.session 恢复
  try {
    const data = await chrome.storage.session.get('pendingNames');
    if (data && data.pendingNames) {
      const map = new Map(JSON.parse(data.pendingNames));
      const entry = map.get(token);
      if (entry && entry.expires > Date.now()) {
        map.delete(token);
        try { chrome.storage.session.set({ pendingNames: JSON.stringify(Array.from(map.entries())) }); } catch (e) {}
        return entry.filename;
      }
    }
  } catch (e) { /* ignore */ }
  return null;
}

// 待命名的下载（主通道）：downloadId → 目标文件名（同样持久化到 storage.session）
const pendingByIds = new Map();

function persistPendingByIds() {
  try {
    chrome.storage.session.set({ pendingByIds: JSON.stringify(Array.from(pendingByIds.entries())) });
  } catch (e) { /* ignore */ }
}
function setPendingById(id, filename, ttl = 60000) {
  pendingByIds.set(id, { filename, expires: Date.now() + ttl });
  persistPendingByIds();
}
function takePendingById(id) {
  const entry = pendingByIds.get(id);
  if (!entry) return null;
  pendingByIds.delete(id);
  persistPendingByIds();
  if (entry.expires < Date.now()) return null;
  return entry.filename;
}
async function resolvePendingById(id) {
  if (!id) return null;
  const inMem = takePendingById(id);
  if (inMem) return inMem;
  // 兜底：SW 刚被回收重建时，从 storage.session 恢复
  try {
    const data = await chrome.storage.session.get('pendingByIds');
    if (data && data.pendingByIds) {
      const map = new Map(JSON.parse(data.pendingByIds));
      const entry = map.get(id);
      if (entry && entry.expires > Date.now()) {
        map.delete(id);
        try { chrome.storage.session.set({ pendingByIds: JSON.stringify(Array.from(map.entries())) }); } catch (e) {}
        return entry.filename;
      }
    }
  } catch (e) { /* ignore */ }
  return null;
}

// 事件级仲裁锁：Edge/Chromium MV3 偶发 SW 双实例（旧实例未及时终止时顶层代码重复执行），
// 导致 onDeterminingFilename 监听器被注册两次。事件触发时两个监听器都会执行，
// 而 Edge 按「每扩展一个监听器」把同一个 suggest 回调传给所有实例——
// 两个实例各调一次 suggest 会报 "suggestCallback may not be called more than once"，
// 且最后一次调用生效（放行分支若后到，会把自定义名覆盖回 UUID）。
// 本锁让同一下载只允许一个实例调用 suggest，其余实例退位（不调用）。
async function acquireHandlerLock(downloadId) {
  const key = 'ih_lock_' + downloadId;
  try {
    // 随机错开 0-30ms：双实例并发到达时让其中一个先落锁，另一个读到锁后退位
    await new Promise((r) => setTimeout(r, Math.random() * 30));
    const got = await chrome.storage.session.get(key);
    if (got && got[key]) return false;
    await chrome.storage.session.set({ [key]: Date.now() });
    // 8 秒后自动释放，防止异常情况下锁泄漏
    setTimeout(() => { try { chrome.storage.session.remove(key); } catch (e) {} }, 8000);
    return true;
  } catch (e) {
    return true; // 锁异常时放行（宁可偶发双调也不卡死下载）
  }
}

function downloadNamingHandler(item, suggest) {
  const url = String(item.finalUrl || item.url || '');
  // 一次性保护：同一事件派发的 suggest callback 至多调用一次。
  // 若收到重复调用（Edge 内部已应用过 filename 等异常情况），拦截并记录调用来源。
  let suggested = false;
  const safeSuggest = (kind, name, delay) => {
    if (suggested) {
      console.warn('[IH] 防双调拦截：suggest 已调用过，忽略本次', { kind, name, stack: new Error().stack });
      return;
    }
    suggested = true;
    const doIt = () => {
      console.log('[IH] suggest 调用', { kind, name });
      if (name) suggest({ filename: name, conflictAction: 'uniquify' });
      else suggest();
    };
    if (delay > 0) setTimeout(doIt, delay);
    else doIt();
  };
  console.log('[IH] onDeterminingFilename 触发', { instance: IH_INSTANCE, id: item.id, urlPrefix: url.slice(0, 120), mime: item.mime, state: item.state });
  // 事件级仲裁：双 SW 实例只允许一个实例处理本下载，其余退位（不调用 suggest，
  // 因为 Edge 按扩展共享同一 suggest 回调，二次调用会报错并使命名失效）
  acquireHandlerLock(item.id).then((first) => {
    if (!first) {
      console.warn('[IH] 本实例退位（其他 SW 实例已接管本下载）', { instance: IH_INSTANCE, id: item.id });
      return;
    }
    // 主通道：按 downloadId 精确匹配（本 SW 发起下载时同步登记，最可靠）
    resolvePendingById(item.id).then((byId) => {
      console.log('[IH] 按 downloadId 查登记表', { instance: IH_INSTANCE, id: item.id, byId });
    if (byId) {
      safeSuggest('byId', byId, 150);
      return;
    }
    // 兼容通道：按 URL 前缀 token 匹配（旧 data URL 通道 / 本地 downloads.download 兜底）
    const m = url.match(/;token=([A-Za-z0-9]{8,12});/);
    const token = m && /^(data|blob):/i.test(url) ? m[1] : null;
    resolvePendingName(token).then((name) => {
      console.log('[IH] 按 token 查登记表', { instance: IH_INSTANCE, token, name });
      // 诊断记录：供弹窗状态栏/排查看
      try {
        chrome.storage.local.set({
          lastForcedDownloadName: name || '',
          lastDeterminingInfo: {
            id: item.id,
            mine: !!token || !!byId,
            token: token || '',
            suggested: name || '',
            urlPrefix: url.slice(0, 120)
          }
        });
      } catch (e) {}
      safeSuggest('token', name || null, name ? 150 : 0);
    }).catch((err) => {
      console.error('[IH] token 分支异常，放行默认', err);
      safeSuggest('token-error', null);
    });
  }).catch((err) => {
    console.error('[IH] id 分支异常，放行默认', err);
    safeSuggest('id-error', null);
  });
});
}
chrome.downloads.onDeterminingFilename.addListener(downloadNamingHandler);

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg.type !== 'string') return;

  if (msg.type === 'GET_IMAGES') {
    getImagesFromActiveTab(msg.tabId)
      .then((r) => sendResponse({ success: true, images: r.images, tabUrl: r.tabUrl, tabTitle: r.tabTitle }))
      .catch((e) => sendResponse({ success: false, error: e.message }));
    return true; // 异步响应
  }

  if (msg.type === 'FETCH_IMAGE_DATA') {
    // 视频/大文件走二进制通道（ArrayBuffer 结构化克隆），图片保持 data URL 原路径
    if (msg.asBuffer) {
      fetchBytes(msg.url)
        .then((buffer) => sendResponse({ success: true, buffer }))
        .catch((e) => sendResponse({ success: false, error: e.message }));
    } else {
      fetchImageAsDataUrl(msg.url)
        .then((dataUrl) => sendResponse({ success: true, dataUrl }))
        .catch((e) => sendResponse({ success: false, error: e.message }));
    }
    return true;
  }

  if (msg.type === 'FETCH_IMAGE_META') {
    fetchImageMeta(msg.url)
      .then((meta) => sendResponse({ success: true, size: meta.size, contentType: meta.contentType }))
      .catch((e) => sendResponse({ success: false, error: e.message }));
    return true;
  }

  // 内容脚本发现的实时新图 → 转发给打开的弹窗
  if (msg.type === 'IMAGES_DISCOVERED') {
    try {
      chrome.runtime.sendMessage({ type: 'IMAGES_DISCOVERED', images: msg.images || [] }).catch(() => {});
    } catch (e) { /* ignore */ }
    return;
  }

  // 弹窗在发起下载前登记目标文件名（用 data URL 中注入的 token 匹配）
  if (msg.type === 'PREPARE_DOWNLOAD_NAME') {
    if (msg.token && msg.filename) setPendingName(msg.token, msg.filename);
    sendResponse({ ok: true });
    return;
  }

  // 主下载通道：由本 SW 发起 downloads.download（blob URL 载体）。
  // 为什么必须在 SW 发起：只有 downloads.download API 发起的下载才会可靠触发
  // onDeterminingFilename；且 SW 用 callback 同步拿到 downloadId 并登记，
  // 事件触发时按 id 精确匹配——彻底绕开"data URL 载体下事件不触发/token 丢失"的问题。
  if (msg.type === 'DOWNLOAD_BLOB') {
    if (!msg.url || !msg.filename) { sendResponse({ ok: false, error: '参数缺失' }); return; }
    // 自适应下载命名模式（跨 Edge / 标准 Chromium）：
    //   'filename'（默认，Edge 实测可用）：临时移除命名监听器，靠 downloads.download 的
    //     filename 参数（含子目录）由浏览器直接应用。Edge 对 blob URL 会在派发事件前
    //     内部占用 suggest 回调，常驻监听器反而双调报错。
    //   'suggest'（标准 Chromium / Chrome / 联想浏览器）：常驻监听器，不传 filename，
    //     靠 onDeterminatingFilename 事件按 downloadId 精确匹配后 suggest() 改名——
    //     现代 Chromium 忽略 blob URL 的 filename 参数，这是官方推荐通道。
    // 模式存于 storage.local.ih_dl_mode，由 popup 在 verifyDownload 失败后自动切换。
    chrome.storage.local.get('ih_dl_mode', (cfg) => {
      const mode = (cfg && cfg.ih_dl_mode) === 'suggest' ? 'suggest' : 'filename';
      console.log('[IH] DOWNLOAD_BLOB 收到', { mode, urlPrefix: msg.url.slice(0, 60), filename: msg.filename });
      const done = (id) => {
        if (chrome.runtime.lastError) {
          console.error('[IH] downloads.download 失败', chrome.runtime.lastError);
          sendResponse({ ok: false, error: String(chrome.runtime.lastError.message || chrome.runtime.lastError) });
        } else if (typeof id === 'number') {
          setPendingById(id, msg.filename);
          console.log('[IH] callback 拿到 id 并登记', { mode, id, filename: msg.filename });
          sendResponse({ ok: true, id });
        } else {
          console.error('[IH] downloads.download 未返回 id', id);
          sendResponse({ ok: false, error: '未获得下载ID' });
        }
      };
      try {
        if (mode === 'suggest') {
          chrome.downloads.download({ url: msg.url, saveAs: false }, done);
        } else {
          try { chrome.downloads.onDeterminingFilename.removeListener(downloadNamingHandler); } catch (e) {}
          chrome.downloads.download({ url: msg.url, filename: msg.filename, saveAs: false }, (id) => {
            try { chrome.downloads.onDeterminatingFilename.addListener(downloadNamingHandler); } catch (e) {}
            done(id);
          });
        }
      } catch (e) {
        console.error('[IH] DOWNLOAD_BLOB 异常', e);
        sendResponse({ ok: false, error: String(e) });
      }
    });
    return true; // 异步响应
  }
});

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

// ============================================
// 抖音视频支持
// ============================================

const DY_REFERER = 'https://www.douyin.com/';
const DY_MEDIA_HOST_RE = /(douyinvod\.com|aweme\.snssdk\.com|bytevod\.com)/i;

// 网络观察：页面播放视频时必然发出真实的 mp4 请求，这条通道拿到的链接一定新鲜可用。
// 只记录 URL，不读取内容、不修改请求（MV3 webRequest 为观察模式）。
const dyMediaByTab = new Map();

if (chrome.webRequest && chrome.webRequest.onBeforeRequest) {
  try {
    chrome.webRequest.onBeforeRequest.addListener((details) => {
      try {
        const url = String(details.url || '');
        if (!DY_MEDIA_HOST_RE.test(url)) return;
        if (!/\.mp4(\?|$)/i.test(url) && !/\/play\//i.test(url) && !/\/video\/tos\//i.test(url)) return;
        const arr = dyMediaByTab.get(details.tabId) || [];
        if (!arr.some((x) => x.url === url)) arr.push({ url, ts: Date.now() });
        while (arr.length > 30) arr.shift();
        dyMediaByTab.set(details.tabId, arr);
      } catch (e) { /* ignore */ }
    }, { urls: ['*://*.douyinvod.com/*', '*://*.snssdk.com/*', '*://*.bytevod.com/*'] });
  } catch (e) { /* 权限不足时静默降级 */ }
}

// 通过扩展消息通道搬运的上限：base64 会膨胀 1.33 倍，再大的改由页面直下
const MAX_INLINE_BYTES = 48 * 1024 * 1024;

// 下载后体检：确认取到的是真 MP4（不是风控网页）、并识别视频编码。
// 抖音大量作品是 H.265(bytevc1)/AV1，浏览器能软解，但 Windows 自带播放器没有 HEVC
// 解码器，双击会报 0xC00D3E84「无法打开」。这里把编码判出来，避免用户误以为下载坏了。
function inspectVideoBuffer(buffer) {
  const bytes = new Uint8Array(buffer);
  const len = bytes.length;
  if (len < 1024) return { ok: false, codec: '', reason: '文件仅 ' + len + ' 字节，不是有效视频' };
  const dec = new TextDecoder('latin1');
  const head = dec.decode(bytes.subarray(0, Math.min(len, 1024 * 1024)));
  const tail = len > 1024 * 1024 ? dec.decode(bytes.subarray(Math.max(0, len - 1024 * 1024))) : '';
  const all = head + tail;
  const lower = all.toLowerCase();

  // 风控/错误页：返回 HTML 或 JSON 错误体
  if (/^\s*<(!doctype|html)/i.test(head) || lower.indexOf('<html') !== -1) {
    return { ok: false, codec: '', reason: '服务器返回的是网页（疑似风控拦截），不是视频' };
  }
  const isMp4 = head.indexOf('ftyp') !== -1 || head.indexOf('moov') !== -1 ||
    head.indexOf('styp') !== -1 || head.indexOf('mdat') !== -1;
  if (!isMp4) {
    const hex = Array.from(bytes.slice(0, 8)).map((b) => b.toString(16).padStart(2, '0')).join(' ');
    return { ok: false, codec: '', reason: '不是 MP4 容器（文件头 ' + hex + '）' };
  }

  let codec = '未知';
  if (all.indexOf('hvc1') !== -1 || all.indexOf('hev1') !== -1) codec = 'H.265/HEVC';
  else if (all.indexOf('av01') !== -1) codec = 'AV1';
  else if (all.indexOf('avc1') !== -1 || all.indexOf('avc3') !== -1) codec = 'H.264';
  else if (all.indexOf('vp09') !== -1) codec = 'VP9';

  const hasMoov = all.indexOf('moov') !== -1;
  return {
    ok: true,
    codec,
    reason: hasMoov ? '' : '未找到 moov（文件可能不完整，播放器会打不开）'
  };
}

// 取视频字节。策略顺序按"实测成功率"排：
//   1) 页面通道 —— 让抖音页面自己 fetch。douyinvod 只认页面 Referer，
//      后台 fetch 无论怎么配都发不出 Referer（禁止头），实测裸请求 403、
//      加 Referer 立即 200，所以这条才是正路。
//   2) 后台四连（referrer / 凭证 / Range / 裸请求）—— 页面通道不可用时的兜底。
// 返回值统一用 base64：扩展消息是 JSON 序列化，ArrayBuffer 传过去会变成空对象。
async function fetchVideoBytes(url, tabId, filename) {
  if (!isAllowedFetchUrl(url)) throw new Error('不允许抓取该地址');
  const errors = [];
  let buf = null, via = '';

  // ---- 通道 1：页面内取 ----
  const tryPage = async (id) => {
    try {
      await chrome.tabs.sendMessage(id, { type: 'START_DOUYIN_HOOK' });
    } catch (e) {
      try { await chrome.scripting.executeScript({ target: { tabId: id }, files: ['content.js'] }); } catch (e2) { /* ignore */ }
      try { await chrome.tabs.sendMessage(id, { type: 'START_DOUYIN_HOOK' }); } catch (e3) { /* ignore */ }
    }
    // 主世界脚本必须在位，否则取字节请求没人应答（干等到超时）
    try {
      await chrome.scripting.executeScript({ target: { tabId: id }, files: ['hook-douyin.js'], world: 'MAIN' });
    } catch (e) { /* 老版本浏览器不支持 world，靠内容脚本 <script> 兜底 */ }
    return await chrome.tabs.sendMessage(id, {
      type: 'FETCH_VIDEO_VIA_PAGE',
      url,
      timeout: 300000,
      filename: filename || '',
      max: MAX_INLINE_BYTES
    });
  };

  if (tabId) {
    try {
      const r = await tryPage(tabId);
      // 超大文件：页面已直接落盘，不搬字节
      if (r && r.success && r.direct) {
        return { direct: true, size: r.size || 0, filename: r.filename || filename || '' };
      }
      if (!r || !r.success || !r.base64) throw new Error((r && r.error) || '页面通道无响应');
      buf = base64ToArrayBuffer(r.base64);
      via = 'page';
    } catch (e) {
      errors.push('page → ' + (e && e.message ? e.message : String(e)));
    }
  }

  // ---- 通道 2：后台直取 ----
  if (!buf) {
    const attempts = [
      // referrer 选项：等效给 CDN 一个 douyin 来源页（Referer 是禁止头，普通 headers 设置会被丢弃）
      { name: 'referrer', init: { referrer: DY_REFERER, referrerPolicy: 'unsafe-url', headers: { Accept: '*/*' } } },
      // 带 Cookie（跨域需 CDN 允许凭证，失败则继续）
      { name: 'credential', init: { credentials: 'include', headers: { Accept: '*/*' } } },
      // Range 分段请求（部分 CDN 对整段请求校验更严）
      { name: 'range', init: { headers: { Accept: '*/*', Range: 'bytes=0-' } } },
      // 裸请求
      { name: 'plain', init: { headers: { Accept: '*/*' } } }
    ];
    for (const a of attempts) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 120000);
      try {
        const init = Object.assign({ signal: controller.signal }, a.init);
        const resp = await fetch(url, init);
        if (!resp.ok) { errors.push(a.name + ' → HTTP ' + resp.status); continue; }
        const b = await resp.arrayBuffer();
        if (!b || !b.byteLength) { errors.push(a.name + ' → 空响应'); continue; }
        buf = b; via = a.name;
        break;
      } catch (e) {
        errors.push(a.name + ' → ' + (e && e.message ? e.message : String(e)));
      } finally {
        clearTimeout(timer);
      }
    }
  }

  if (!buf) throw new Error('取视频失败：' + errors.join('；'));

  // 体检不过（拿到网页/半截文件）就当失败，不把垃圾写进 ZIP
  const info = inspectVideoBuffer(buf);
  if (!info.ok) throw new Error('取视频失败（' + via + '）：' + info.reason + (errors.length ? '；' + errors.join('；') : ''));
  return {
    base64: arrayBufferToBase64(buf),
    via,
    codec: info.codec,
    size: buf.byteLength,
    warning: info.reason || ''
  };
}

function arrayBufferToBase64(buf) {
  const bytes = new Uint8Array(buf);
  const CHUNK = 0x8000;
  let bin = '';
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
  }
  return btoa(bin);
}

function base64ToArrayBuffer(b64) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes.buffer;
}

// 采集抖音视频：注入内容脚本 → 注入主世界 hook → 拉取条目 → 合并网络观察到的直链
async function getDouyinVideosFromTab(forceTabId) {
  let tab;
  if (forceTabId) {
    try { tab = await chrome.tabs.get(forceTabId); }
    catch (e) { throw new Error('找不到目标标签页（页面可能已刷新）'); }
  } else {
    const [t] = await chrome.tabs.query({ active: true, currentWindow: true });
    tab = t;
  }
  if (!tab || !tab.id) throw new Error('没有找到活动标签页');
  if (isRestricted(tab.url)) throw new Error('当前页面是浏览器内部页面，无法扫描');
  if (!/douyin\.com/i.test(tab.url || '')) throw new Error('抖音视频采集仅支持 douyin.com 页面');

  // 先探测内容脚本是否在位，缺失才补注入（避免重复执行产生两套监听器）
  try {
    await chrome.tabs.sendMessage(tab.id, { type: 'START_DOUYIN_HOOK' });
  } catch (e) {
    try { await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['content.js'] }); } catch (e2) { /* ignore */ }
    try { await chrome.tabs.sendMessage(tab.id, { type: 'START_DOUYIN_HOOK' }); } catch (e3) { /* ignore */ }
  }

  // 主世界注入（Chrome/Edge 111+）。失败时内容脚本内有 <script> 标签兜底。
  let mainWorld = 'ok';
  try {
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, world: 'MAIN', files: ['hook-douyin.js'] });
  } catch (e) {
    mainWorld = '失败：' + (e && e.message ? e.message : String(e));
  }

  try { await chrome.tabs.sendMessage(tab.id, { type: 'START_DOUYIN_HOOK' }); } catch (e) { /* ignore */ }

  const resp = await chrome.tabs.sendMessage(tab.id, { type: 'EXTRACT_DOUYIN_VIDEOS' });
  if (!resp || !resp.success) throw new Error((resp && resp.error) || '内容脚本无响应');

  const videos = Array.isArray(resp.videos) ? resp.videos.slice() : [];
  // 合并网络观察到的直链（页面播放过就一定有一条可用地址）
  const net = dyMediaByTab.get(tab.id) || [];
  let netAdded = 0;
  const known = new Set(videos.map((v) => {
    try { const u = new URL(v.url); return u.hostname + u.pathname; } catch (e) { return v.url; }
  }));
  for (const item of net.slice().reverse()) {
    try {
      const u = new URL(item.url);
      const k = u.hostname + u.pathname;
      if (known.has(k)) continue;
      known.add(k);
      videos.push({
        url: item.url, type: 'video', format: 'mp4', width: 0, height: 0,
        alt: '', thumb: '', visible: true, likelyAvatar: false, awemeId: '', source: 'net'
      });
      netAdded++;
    } catch (e) { /* ignore */ }
  }

  return { videos, tabUrl: tab.url, tabTitle: tab.title || '', mainWorld, netAdded };
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg.type !== 'string') return;

  if (msg.type === 'GET_DOUYIN_VIDEOS') {
    getDouyinVideosFromTab(msg.tabId)
      .then((r) => sendResponse({ success: true, videos: r.videos, tabUrl: r.tabUrl, tabTitle: r.tabTitle, mainWorld: r.mainWorld, netAdded: r.netAdded }))
      .catch((e) => sendResponse({ success: false, error: e.message }));
    return true;
  }

  if (msg.type === 'FETCH_VIDEO_BYTES') {
    fetchVideoBytes(msg.url, msg.tabId, msg.filename)
      .then((r) => sendResponse(r && r.direct
        ? { success: true, direct: true, size: r.size, filename: r.filename }
        : { success: true, base64: r.base64, via: r.via, codec: r.codec, size: r.size, warning: r.warning }))
      .catch((e) => sendResponse({ success: false, error: e.message }));
    return true;
  }

  if (msg.type === 'DOUYIN_VIDEOS_DISCOVERED') {
    try { chrome.runtime.sendMessage({ type: 'DOUYIN_VIDEOS_DISCOVERED', videos: msg.videos || [] }).catch(() => {}); } catch (e) { /* ignore */ }
    return;
  }

  if (msg.type === 'DIAG_VIDEO') {
    (async () => {
      try {
        const tab = msg.tabId ? await chrome.tabs.get(msg.tabId) : (await chrome.tabs.query({ active: true, currentWindow: true }))[0];
        if (!tab || !tab.id) { sendResponse({ success: false, error: '没有活动标签页' }); return; }
        const resp = await chrome.tabs.sendMessage(tab.id, { type: 'DIAG_VIDEO' });
        sendResponse(resp);
      } catch (e) {
        sendResponse({ success: false, error: String(e && e.message || e) });
      }
    })();
    return true;
  }

  if (msg.type === 'DIAG_DOUYIN') {
    (async () => {
      try {
        const tab = msg.tabId ? await chrome.tabs.get(msg.tabId) : (await chrome.tabs.query({ active: true, currentWindow: true }))[0];
        if (!tab || !tab.id) { sendResponse({ success: false, error: '没有活动标签页' }); return; }
        const resp = await chrome.tabs.sendMessage(tab.id, { type: 'DIAG_DOUYIN' });
        sendResponse(resp);
      } catch (e) {
        sendResponse({ success: false, error: String(e && e.message || e) });
      }
    })();
    return true;
  }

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

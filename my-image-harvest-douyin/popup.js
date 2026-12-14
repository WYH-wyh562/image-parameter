// ============================================
// popup.js — 弹出界面逻辑
// 卡片式布局：大缩略图 + 格式/分辨率/大小 + URL + 单项操作
// 功能：筛选/排序/勾选/实时新图/打包 ZIP 下载
// ============================================

(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const grid = $('grid');
  const statusEl = $('status');
  const selected = new Set(); // 保存选中图片的 url

  let allImages = [];
  let allDouyin = [];        // 抖音视频条目（独立数据表）
  let mode = 'img';          // 'img' | 'dy'
  let videoVia = '';         // 上次视频取字节成功的通道（诊断用）
  let videoCodec = '';       // 上次视频的编码（H.264 / H.265 / AV1）
  let videoError = '';       // 上次视频取字节失败原因（透出到状态栏）
  let tabTitle = '';
  let tabUrl = '';

  // 大窗口模式标记（由"展开"按钮以 popup.html?win=1&tabId=xxx 打开）：
  // 该窗口可自由拖拽调整大小，CSS body.win 自适应多列；扫描目标固定为传入的 tabId，
  // 而不是"本窗口的活动标签"（否则会扫到这个空白大窗口自己）。
  const __params = new URLSearchParams(location.search);
  const WIN_MODE = !!__params.get('win');
  const WIN_TAB_ID = WIN_MODE ? parseInt(__params.get('tabId') || '', 10) : NaN;
  if (WIN_MODE) {
    document.body.classList.add('win');
    const ow = document.getElementById('btnOpenWin');
    if (ow) ow.style.display = 'none';
  }

  // 下载设置：dir = 下载文件夹下的子路径；name = 压缩包命名模板；format = 转换格式(空=原始)
  const DEFAULT_SETTINGS = { dir: '', name: '{domain}_{date}', format: '' };
  let settings = { ...DEFAULT_SETTINGS };

  // 用令牌替换生成目标文件名/路径
  function buildTargetName(template, count) {
    const pad = (n) => String(n).padStart(2, '0');
    const now = new Date();
    const map = {
      '{domain}': getDomain(tabUrl) || 'images',
      '{date}': `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`,
      '{time}': `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`,
      '{count}': String(count)
    };
    let name = template;
    for (const k of Object.keys(map)) name = name.split(k).join(map[k]);
    // 清洗：非法字符/控制字符/Windows 保留名/首尾点与空格/长度截断
    name = NamingUtils.sanitizeFilename(name, 'images', 180);
    return name;
  }

  // 清洗用户输入的子目录路径：逐段过滤非法字符/保留名/首尾点，空段丢弃
  function sanitizeDir(dir) {
    return NamingUtils.sanitizeDir(dir);
  }

  // 组合 chrome.downloads 的 filename 参数（相对下载文件夹）
  function buildDownloadFilename(name, count) {
    const dir = sanitizeDir(settings.dir);
    const base = buildTargetName(settings.name, count);
    return (dir ? dir + '/' : '') + base;
  }

  // ---- 工具函数 ----
  function setStatus(text, cls) {
    statusEl.textContent = text;
    statusEl.className = 'status ' + (cls || '');
  }

  function esc(s) {
    return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;')
      .replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function getDomain(url) {
    try { return new URL(url).hostname; } catch { return ''; }
  }

  // blob → data URL（可靠下载的关键）
  // 注：近期 Chromium 已不再为 blob: URL 应用 downloads.download 的 filename，
  // 文件名会退化为随机 UUID；data URL 是官方确认的可靠替代方案。
  function blobToDataUrl(blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(reader.error || new Error('读取 blob 失败'));
      reader.readAsDataURL(blob);
    });
  }

  // 生成短随机 token（8 位小写字母数字）
  function genToken() {
    const chars = 'abcdefghijklmnopqrstuvwxyz0123456789';
    let s = '';
    for (let i = 0; i < 8; i++) s += chars[Math.floor(Math.random() * chars.length)];
    return s;
  }

  // 在 data URL 的 mediatype 中注入 token：
  // data:application/zip;base64,xxx → data:application/zip;token=abc12345;base64,xxx
  // 目的：background 的 onDeterminingFilename 可从下载项 url 前缀（会被截断到 256 字符）
  // 解析出 token，精确识别这是本扩展的哪一次下载，从而强制应用自定义文件名。
  function injectToken(dataUrl, token) {
    return dataUrl.replace(';base64,', ';token=' + token + ';base64,');
  }

  // 下载前向 background 登记目标文件名，由 onDeterminingFilename 强制应用
  async function prepareDownloadName(token, filename) {
    try {
      await chrome.runtime.sendMessage({ type: 'PREPARE_DOWNLOAD_NAME', token, filename });
    } catch (e) { /* 无 background 时静默，靠 filename 参数兜底 */ }
  }

  // 取目标格式的 MIME
  function getMimeFor(fmt) {
    if (fmt === 'jpg' || fmt === 'jpeg') return 'image/jpeg';
    if (fmt === 'webp') return 'image/webp';
    return 'image/png';
  }

  // 图片格式转换（参照原版 Image Harvest 的 canvas 技术）：
  // blob → Image（用 objectURL，避免 CORS）→ canvas 绘制 → toBlob(目标MIME, 0.92)
  // JPG 无透明通道，先铺白底避免黑背景。
  function convertBlob(blob, targetFormat, quality = 0.92) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(blob);
      const img = new Image();
      img.onload = () => {
        try {
          const canvas = document.createElement('canvas');
          canvas.width = img.naturalWidth;
          canvas.height = img.naturalHeight;
          const ctx = canvas.getContext('2d');
          if (!ctx) { URL.revokeObjectURL(url); reject(new Error('画布不可用')); return; }
          if (targetFormat === 'jpg' || targetFormat === 'jpeg') {
            ctx.fillStyle = '#ffffff';
            ctx.fillRect(0, 0, canvas.width, canvas.height);
          }
          ctx.drawImage(img, 0, 0);
          canvas.toBlob((out) => {
            URL.revokeObjectURL(url);
            if (!out) { reject(new Error('格式转换失败')); return; }
            resolve(out);
          }, getMimeFor(targetFormat), quality);
        } catch (e) { URL.revokeObjectURL(url); reject(e); }
      };
      img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('图片加载失败')); };
      img.src = url;
    });
  }

  // 若设置了目标格式且与原格式不同，则转换；失败保留原图
  async function maybeConvert(blob, origFormat) {
    if (!settings.format || settings.format === origFormat || !(blob && blob.type && blob.type.startsWith('image/'))) {
      return { blob, format: origFormat };
    }
    try {
      return { blob: await convertBlob(blob, settings.format), format: settings.format };
    } catch (e) {
      return { blob, format: origFormat };
    }
  }

  // 文件名中去掉扩展名，换成目标格式（图片 + 视频后缀都支持）
  function withExt(name, fmt) {
    const cleaned = String(name || '').replace(/\.(png|jpe?g|webp|gif|svg|bmp|avif|mp4|webm|mov|m4v|ogv)$/i, '');
    return cleaned + '.' + (fmt || 'png');
  }

  function basenameOf(path) {
    return String(path || '').split('/').pop();
  }

  // 可靠命名下载：<a download> 锚点点击（仅作 downloads.download 失败时的兜底）。
  // 关键：download 属性由浏览器 UI 直接处理，不受 chrome.downloads filename
  // 失效问题影响，保证文件名（basename）正确；但不含子目录。
  // 传入既有 token 时复用（避免孤儿登记），否则新生成。
  async function anchorDownload(dataUrl, filename, token) {
    token = token || genToken();
    const url = injectToken(dataUrl, token);
    await prepareDownloadName(token, filename);
    const a = document.createElement('a');
    a.href = url;
    a.download = basenameOf(filename);
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    setTimeout(() => a.remove(), 1500);
    return { token };
  }

  // 统一下载入口：ZIP 或单图
  // blob：文件内容；filename：完整目标路径（子目录/名称.zip）
  // 主通道：blob URL + SW 发起 downloads.download + downloadId 关联 + suggest。
  //   这是成熟生产方案（Ui.Vision 同款）：只有 downloads.download API 发起的下载
  //   可靠触发 onDeterminatingFilename，且 SW 同步登记 downloadId，事件按 id 精确
  //   匹配——不再依赖 data URL 载体（其下事件不触发/token 丢失，导致名字退化
  //   为「下载.zip」且子目录丢失）。
  // 兜底1：SW 通道不可用 → 本地 downloads.download（data URL + token 旧通道）
  // 兜底2：仍失败 → 锚点 <a download>（至少保证文件名）
  async function triggerDownload(blob, filename) {
    let blobUrl = null;
    try {
      blobUrl = URL.createObjectURL(blob);
      console.log('[IH] triggerDownload 主通道(blob→SW)', { filename, blobUrlPrefix: blobUrl.slice(0, 40) });
      const resp = await chrome.runtime.sendMessage({ type: 'DOWNLOAD_BLOB', url: blobUrl, filename });
      console.log('[IH] DOWNLOAD_BLOB 响应', resp);
      if (resp && resp.ok && typeof resp.id === 'number') {
        return { id: resp.id, blobUrl };
      }
      throw new Error((resp && resp.error) || 'SW 下载通道不可用');
    } catch (e) {
      console.warn('[IH] 主通道失败，走本地兜底', e);
      try {
        const dataUrl = await blobToDataUrl(blob);
        const token = genToken();
        await prepareDownloadName(token, filename);
        console.log('[IH] 兜底1：本地 downloads.download(dataUrl+token)', token);
        await chrome.downloads.download({ url: injectToken(dataUrl, token), filename, saveAs: false });
        return { token };
      } catch (e2) {
        console.warn('[IH] 兜底1 失败，走锚点', e2);
        const dataUrl2 = await blobToDataUrl(blob);
        return await anchorDownload(dataUrl2, filename);
      }
    }
    // 注：blobUrl 不在此处 revoke——下载完成前撤销会中断读取；
    // 浏览器会在下载完成后释放 blob 数据，扩展重载时彻底清理。
  }

  // 下载后回读验证：按 downloadId（主）或 token（兜底）定位下载项，
  // 比对实际落盘路径与期望值；命名/路径未生效时显式告警，消除静默失败
  async function verifyDownload(handle, expected) {
    if (!handle) return { ok: false, reason: 'no-handle', actual: '' };
    await new Promise((r) => setTimeout(r, 1000));
    try {
      let mine = null;
      if (handle.id) {
        const items = await chrome.downloads.search({ id: handle.id });
        mine = items && items[0];
      } else {
        const recent = await chrome.downloads.search({ orderBy: ['-startTime'], limit: 5 });
        mine = recent.find((it) => {
          const u = String(it.url || it.finalUrl || '');
          return u.includes('token=' + handle.token + ';');
        });
      }
      if (!mine || !mine.filename) return { ok: false, reason: 'not-found', actual: '' };
      const actual = String(mine.filename).replace(/\\/g, '/');
      const exp = String(expected || '').replace(/\\/g, '/');
      const stripped = NamingUtils.stripUniquify(actual); // 容忍 "name (1).zip"
      const expBase = exp.split('/').pop();
      const actBase = stripped.split('/').pop();
      const nameOk = actBase === expBase;
      const dirPortion = exp.includes('/') ? exp.slice(0, exp.lastIndexOf('/')) : '';
      const dirOk = !dirPortion || stripped.endsWith('/' + dirPortion + '/' + actBase);
      const result = { ok: nameOk && dirOk, actual, reason: nameOk && dirOk ? 'ok' : 'mismatch' };
      console.log('[IH] verifyDownload', { handle, expected, actual, result });
      try {
        chrome.storage.local.set({ lastDownloadActual: actual, lastDownloadId: handle.id || null });
      } catch (e) { /* ignore */ }
      return result;
    } catch (e) {
      console.warn('[IH] verifyDownload 异常', e);
      return { ok: false, reason: 'error', actual: '' };
    }
  }

  // 命名校验失败后自动切换下载命名模式：
  //   filename(Edge 直传) <-> suggest(标准 Chromium/联想浏览器事件改名)。
  // 返回切换到的新模式名（未切换返回 null）。
  async function autoSwitchModeIfFailed() {
    try {
      const cfg = await chrome.storage.local.get('ih_dl_mode');
      const cur = (cfg && cfg.ih_dl_mode) === 'suggest' ? 'suggest' : 'filename';
      const next = cur === 'filename' ? 'suggest' : 'filename';
      await chrome.storage.local.set({ ih_dl_mode: next });
      console.warn('[IH] 命名校验失败，自动切换下载模式', { from: cur, to: next });
      return next;
    } catch (e) { return null; }
  }

  function formatBytes(b) {
    if (!b || b <= 0) return '';
    if (b < 1024) return b + ' B';
    if (b < 1048576) return (b / 1024).toFixed(1) + ' KB';
    return (b / 1048576).toFixed(1) + ' MB';
  }

  // 小图标判断（对齐原版：≤64px 时用紧凑缩略图）
  function isSmallIcon(img) {
    return img.width > 0 && img.height > 0 && Math.max(img.width, img.height) <= 64;
  }

  // ---- 取筛选+排序后的列表 ----
  function getFiltered() {
    // 抖音模式：只列视频，不做图片的可见性/宽高/头像判定（那些对视频无意义）
    if (mode === 'dy') {
      let list = allDouyin.filter((v) => v.type === 'video');
      if ($('fSel').checked) list = list.filter((v) => selected.has(v.url));
      return list;
    }
    const onlyImg = $('fOnlyImg').checked;
    const visible = $('fVisible').checked;
    const noAvatar = $('fNoAvatar').checked;
    const minW = parseInt($('fMinW').value, 10) || 0;
    const minH = parseInt($('fMinH').value, 10) || 0;
    const fmt = $('fFormat').value;
    const selOnly = $('fSel').checked;
    const sort = $('fSort').value;

    let list = allImages.filter((img) => {
      if (onlyImg && img.type !== 'img') return false;
      if (visible && !img.visible) return false;
      if (noAvatar && img.likelyAvatar) return false;   // 排除头像（短边≤96 且近似方形）
      if (img.width < minW || img.height < minH) return false;
      if (fmt === 'video') { if (img.type !== 'video') return false; }
      else if (fmt && img.format !== fmt) return false;
      if (selOnly && !selected.has(img.url)) return false;
      return true;
    });

    if (sort === 'area-desc') list.sort((a, b) => (b.width * b.height) - (a.width * a.height));
    else if (sort === 'area-asc') list.sort((a, b) => (a.width * a.height) - (b.width * b.height));
    else if (sort === 'format') list.sort((a, b) => String(a.format).localeCompare(String(b.format)));

    return list;
  }

  // ---- 内联 SVG 图标 ----
  const ICONS = {
    download: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>',
    open: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/></svg>',
    copy: '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>'
  };

  // ---- 渲染卡片 ----
  function renderGrid() {
    const list = getFiltered();
    grid.innerHTML = '';
    $('count').textContent = String(mode === 'dy' ? allDouyin.length : allImages.length);
    $('countUnit').textContent = mode === 'dy' ? '个视频' : '张图片';
    $('pageTitle').textContent = tabTitle || '';

    if (!list.length) {
      grid.innerHTML = mode === 'dy'
        ? '<div class="empty">没有采集到视频<br><span style="font-size:12px;color:#999">先点开一个作品让它播放，再点「刷新」</span></div>'
        : '<div class="empty">没有符合条件的图片</div>';
    }
    for (const img of list) {
      const card = document.createElement('div');
      card.className = 'card' + (selected.has(img.url) ? ' selected' : '');
      card.dataset.url = img.url;
      const dims = img.width ? `${img.width}×${img.height}` : '';
      const sizeTxt = img.fileSizeText || '';
      const typeBadge = img.type !== 'img' ? `<span class="badge">${esc(img.type)}</span>` : '';
      // 视频缩略图：优先 poster 封面；无 poster 显示播放占位
      const thumbHtml = img.type === 'video'
        ? (img.thumb
            ? `<div class="thumb-wrap"><img loading="lazy" src="${esc(img.thumb)}" alt=""></div>`
            : `<div class="thumb-wrap thumb-video"><span class="play-icon">▶</span></div>`)
        : `<div class="thumb-wrap${isSmallIcon(img) ? ' thumb-small' : ''}"><img loading="lazy" src="${esc(img.url)}" alt=""></div>`;

      card.innerHTML =
        '<div class="check">✓</div>' +
        typeBadge +
        thumbHtml +
        `<div class="info"><div class="tags">` +
        `<span class="tag format">${esc((img.format || 'unknown').toUpperCase())}</span>` +
        (dims ? `<span class="tag dims">${esc(dims)}</span>` : '') +
        (sizeTxt ? `<span class="tag size">${esc(sizeTxt)}</span>` : '') +
        `</div><div class="actions">` +
        `<button class="btn-dl" title="下载此图" data-action="dl">${ICONS.download}</button>` +
        `<button class="btn-open" title="新标签页打开" data-action="open">${ICONS.open}</button>` +
        `<button class="btn-copy" title="复制URL" data-action="copy">${ICONS.copy}</button>` +
        `</div></div>` +
        `<div class="url-row"><div class="url" title="${esc(img.url)}">${esc(img.url)}</div>` +
        `<div class="url-actions"><button class="btn-copy" title="复制URL" data-action="copy">${ICONS.copy}</button>` +
        `<button class="btn-open" title="新标签页打开" data-action="open">${ICONS.open}</button></div></div>`;

      // 点击卡片（非按钮区域）→ 勾选
      card.addEventListener('click', (e) => {
        const btn = e.target.closest('button');
        if (btn) { handleAction(btn.dataset.action, img); return; }
        if (selected.has(img.url)) selected.delete(img.url);
        else selected.add(img.url);
        updateSelectedCount();
        renderGrid();
      });

      grid.appendChild(card);
    }
    updateSelectedCount();
    if (mode !== 'dy') startSizeFetch();   // 抖音模式不做 HEAD 探测（视频 CDN 会拒绝，浪费请求）
  }

  // ---- 单项操作 ----
  function handleAction(action, img) {
    if (action === 'dl') {
      downloadSingle(img);
    } else if (action === 'open') {
      window.open(img.url, '_blank');
    } else if (action === 'copy') {
      navigator.clipboard.writeText(img.url).then(() => setStatus('URL 已复制', 'ok'));
    }
  }

  // ---- 单图/单视频下载 ----
  async function downloadSingle(img) {
    try {
      setStatus(img.type === 'video' ? '正在下载单个视频…' : '正在下载单张图片…');
      const blob = await fetchBlob(img.url, img.type === 'video', img.type === 'video' ? singleFilename(img, 'mp4') : '');
      const { blob: finalBlob, format: finalFormat } = await maybeConvert(blob, img.format);
      const dir = sanitizeDir(settings.dir);
      const target = (dir ? dir + '/' : '') + singleFilename(img, finalFormat);
      const dl = await triggerDownload(finalBlob, target);
      const v = await verifyDownload(dl, target);
      const hw = (img.type === 'video' && /HEVC|H\.265|AV1/i.test(videoCodec))
        ? `（${videoCodec} 编码，Windows 自带播放器打不开，请用 VLC / PotPlayer 播放）`
        : '';
      if (v.ok) {
        setStatus((img.type === 'video' ? '视频已保存到「' : '图片已保存到「') + target + '」' + hw, hw ? 'error' : 'ok');
      } else {
        await autoSwitchModeIfFailed();
        setStatus('⚠ 命名/路径未生效（实际：' + (v.actual || '根目录随机名') + '）。已自动切到兼容模式，请重新点一次下载', 'error');
      }
    } catch (e) {
      if (e && e.direct) {
        setStatus('该视频超过打包上限，已由页面直接保存到系统「下载」目录：' + (e.filenameName || e.fileName || ''), 'ok');
        return;
      }
      setStatus('下载失败：' + e.message, 'error');
    }
  }

  function singleFilename(img, fmt) {
    const isVideo = img.type === 'video';
    const ext = (fmt && fmt !== '未知' ? fmt : (isVideo ? 'mp4' : 'png'));
    let base = '';
    // 视频优先用作品文案命名（比 CDN 路径里的随机串可读）
    if (isVideo && img.alt) base = NamingUtils.sanitizeFilename(img.alt, '', 60);
    if (!base) {
      try { base = NamingUtils.sanitizeFilename(decodeURIComponent(new URL(img.url).pathname.split('/').pop() || ''), '', 60); } catch (e) { /* ignore */ }
    }
    return withExt(base || (isVideo ? 'video' : 'image'), ext);
  }

  // ---- 抓取 blob（CORS 直连 → 后台代理回退）----
  // isVideo=true 时后台走二进制通道（ArrayBuffer），避免大视频转 base64 内存爆炸
  // 目标标签页：大窗口模式用固定 tabId，否则取当前活动页（页面通道需要它）
  let cachedTabId = null;
  async function resolveTabId() {
    if (WIN_MODE && WIN_TAB_ID) return WIN_TAB_ID;
    if (cachedTabId) return cachedTabId;
    try {
      const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
      cachedTabId = (tabs && tabs[0] && tabs[0].id) || null;
    } catch (e) { cachedTabId = null; }
    return cachedTabId;
  }

  function base64ToUint8(b64) {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  async function fetchBlob(url, isVideo, suggestedName) {
    if (isVideo) {
      videoVia = '';
      videoCodec = '';
      videoError = '';
      // 抖音视频：走后台的"页面通道优先"链路。
      // douyinvod 只认页面 Referer（实测裸请求 403、带 Referer 200），
      // 而后台 fetch 发不出 Referer，所以由抖音页面自己 fetch 再把字节送回。
      // 超大文件由页面直接落盘（不经过消息通道），此时抛带 direct 标记的错误。
      try {
        const tabId = await resolveTabId();
        const r = await chrome.runtime.sendMessage({
          type: 'FETCH_VIDEO_BYTES', url, tabId, filename: suggestedName || ''
        });
        if (r && r.success && r.direct) {
          const err = new Error('已直下到系统下载目录');
          err.direct = true;
          err.fileName = r.filename || suggestedName || '';
          err.size = r.size || 0;
          throw err;
        }
        if (r && r.success && r.base64) {
          videoVia = r.via || '';
          videoCodec = r.codec || '';
          if (r.warning) videoError = r.warning;
          const vb = new Blob([base64ToUint8(r.base64)], { type: 'video/mp4' });
          vb.__codec = r.codec || '';   // 并发下载时避免读到别的条目编码
          vb.__via = r.via || '';
          return vb;
        }
        if (r && !r.success) videoError = r.error || '';
      } catch (e) {
        if (e && e.direct) throw e;   // 直下结果要传给上层，不能被兜底逻辑吞掉
        videoError = e.message;
      }
      // 旧通道兜底
      const resp = await chrome.runtime.sendMessage({ type: 'FETCH_IMAGE_DATA', url, asBuffer: true });
      if (!resp || !resp.success || !resp.buffer) {
        throw new Error(videoError || (resp && resp.error) || '抓取失败');
      }
      return new Blob([resp.buffer], { type: 'video/mp4' });
    }
    try {
      const r = await fetch(url, { mode: 'cors' });
      if (r.ok) { const b = await r.blob(); if (b.size > 0) return b; }
    } catch (e) { /* fallback */ }
    const resp = await chrome.runtime.sendMessage({ type: 'FETCH_IMAGE_DATA', url });
    if (!resp || !resp.success) throw new Error((resp && resp.error) || '抓取失败');
    return (await fetch(resp.dataUrl)).blob();
  }

  // ---- 异步获取文件大小（并发受限）----
  const sizeCache = new Map();
  let sizeQueue = [];
  let sizeInFlight = 0;
  const SIZE_CONCURRENCY = 6;

  function startSizeFetch() {
    const missing = allImages.filter((img) => !img.fileSizeText && !sizeCache.has(img.url) && !img._sizeFetching);
    for (const img of missing) {
      if (sizeQueue.some((q) => q.url === img.url)) continue;
      img._sizeFetching = true;
      sizeQueue.push(img);
    }
    pumpSizeQueue();
  }

  function pumpSizeQueue() {
    while (sizeInFlight < SIZE_CONCURRENCY && sizeQueue.length) {
      const img = sizeQueue.shift();
      sizeInFlight++;
      chrome.runtime.sendMessage({ type: 'FETCH_IMAGE_META', url: img.url })
        .then((resp) => {
          if (resp && resp.success && resp.size) {
            img.fileSizeText = formatBytes(resp.size);
            sizeCache.set(img.url, resp.size);
            refreshCardSize(img);
          }
        })
        .catch(() => {})
        .finally(() => { sizeInFlight--; pumpSizeQueue(); });
    }
  }

  function refreshCardSize(img) {
    // 找到对应卡片并就地更新大小标签（避免整页重排）
    const card = grid.querySelector(`.card[data-url="${cssEscape(img.url)}"]`);
    if (!card) return;
    const tags = card.querySelector('.tags');
    const existing = tags.querySelector('.tag.size');
    const dims = img.width ? `${img.width}×${img.height}` : '';
    if (existing) existing.textContent = img.fileSizeText;
    else {
      const span = document.createElement('span');
      span.className = 'tag size';
      span.textContent = img.fileSizeText;
      tags.appendChild(span);
    }
  }

  function cssEscape(s) {
    // 简单转义 URL 作为属性选择器
    return String(s).replace(/["\\]/g, '\\$&');
  }

  function updateSelectedCount() {
    const n = selected.size;
    const btn = $('btnDownloadZip');
    btn.disabled = n === 0;
    btn.textContent = n > 0 ? `打包 ZIP (${n})` : '打包 ZIP';
    $('btnSelectAll').textContent = selected.size >= getFiltered().length ? '取消全选' : '全选';
  }

  // ---- 抓取图片 ----
  async function fetchImages(tabId) {
    selected.clear();
    setStatus('正在扫描当前页面…');
    try {
      const resp = await chrome.runtime.sendMessage({ type: 'GET_IMAGES', tabId: tabId || null });
      if (!resp || !resp.success) throw new Error((resp && resp.error) || '扫描失败');
      allImages = resp.images || [];
      tabUrl = resp.tabUrl || tabUrl;
      tabTitle = resp.tabTitle || '';
      renderGrid();
      if (!allImages.length) setStatus('页面没有找到图片/视频');
      else setStatus(`找到 ${allImages.length} 个图片/视频资源`);
    } catch (e) {
      setStatus('错误：' + e.message, 'error');
      allImages = [];
      renderGrid();
    }
  }

  // ---- 实时新图（无限滚动页面自动追加）----
  chrome.runtime.onMessage.addListener((msg) => {
    if (!msg) return;
    // 抖音模式：只接视频推送，图片实时监控的封面不进来（两套数据隔离）
    if (msg.type === 'DOUYIN_VIDEOS_DISCOVERED' && Array.isArray(msg.videos)) {
      if (mode !== 'dy') return;
      const known = new Set(allDouyin.map((v) => v.url));
      let added = 0;
      for (const v of msg.videos) {
        if (!known.has(v.url)) { allDouyin.push(v); known.add(v.url); added++; }
      }
      if (added > 0) {
        renderGrid();
        setStatus(`找到 ${allDouyin.length} 个视频（实时新增 ${added} 个）`, 'ok');
      }
      return;
    }
    if (mode === 'dy') return;
    if (msg.type === 'IMAGES_DISCOVERED' && Array.isArray(msg.images) && msg.images.length) {
      const knownUrls = new Set(allImages.map((i) => i.url));
      let added = 0;
      for (const img of msg.images) {
        if (!knownUrls.has(img.url)) { allImages.push(img); knownUrls.add(img.url); added++; }
      }
      if (added > 0) {
        renderGrid();
        setStatus(`找到 ${allImages.length} 个资源（实时新增 ${added} 个）`, 'ok');
      }
    }
  });

  // ---- 打包 ZIP 下载 ----
  async function downloadZip() {
    const selectedImages = getFiltered().filter((img) => selected.has(img.url));
    if (!selectedImages.length) return;

    setStatus(`正在下载 0/${selectedImages.length} …`);
    const btn = $('btnDownloadZip');
    btn.disabled = true;

    try {
      // 视频总量保护：JSZip 全量在内存中，超大视频组合可能撑爆内存。
      // 仅当选中含视频时检查（HEAD 并行取大小），图片行为完全不变。
      const videoItems = selectedImages.filter((i) => i.type === 'video');
      if (videoItems.length) {
        const metas = await Promise.allSettled(
          videoItems.map((v) => chrome.runtime.sendMessage({ type: 'FETCH_IMAGE_META', url: v.url }))
        );
        let total = 0;
        for (const m of metas) {
          if (m.status === 'fulfilled' && m.value && m.value.success && m.value.size) total += m.value.size;
        }
        if (total > 500 * 1024 * 1024) {
          setStatus(`视频总大小约 ${formatBytes(total)}，超过 500MB 打包上限。建议单个下载或分批打包`, 'error');
          return;
        }
      }

      const zip = new JSZip();
      const domain = getDomain(tabUrl) || 'images';
      const folder = zip.folder(domain);
      const failed = [];
      const directList = [];   // 超过打包上限、已由页面直接落盘的视频
      let hevcCount = 0;   // 非 H.264 编码计数（Windows 自带播放器打不开）

      let completed = 0;
      let next = 0;
      const CONCURRENCY = 4;
      const executing = new Set();

      const filenameFor = (img, idx, fmt) => {
        let title = '';
        if (img.type === 'video' && img.alt) title = NamingUtils.sanitizeFilename(img.alt, '', 50);
        const orig = (() => { try { return decodeURIComponent(new URL(img.url).pathname.split('/').pop() || ''); } catch (e) { return ''; } })();
        const safe = NamingUtils.sanitizeFilename(orig, 'img', 80);
        const prefix = img.type === 'video' ? 'video_' : 'image_';
        const body = title || safe;
        return `${prefix}${String(idx + 1).padStart(3, '0')}_${withExt(body, fmt)}`;
      };

      const downloadOne = async (img, idx) => {
        try {
          const suggested = img.type === 'video' ? filenameFor(img, idx, 'mp4') : '';
          const blob = await fetchBlob(img.url, img.type === 'video', suggested);
          const codec = (blob && blob.__codec) || '';
          if (img.type === 'video' && /HEVC|H\.265|AV1/i.test(codec)) hevcCount++;
          const { blob: finalBlob, format: finalFormat } = await maybeConvert(blob, img.format);
          folder.file(filenameFor(img, idx, finalFormat), finalBlob);
        } catch (e) {
          if (e && e.direct) {
            // 超大视频改由页面直下，进不了 ZIP；单独记账，最后写进 _direct.txt
            directList.push((e.fileName || '') + '  ——  ' + formatBytes(e.size || 0));
          } else {
            failed.push(img.url + '  ——  ' + (e && e.message ? e.message : '未知错误'));
          }
        }
        completed++;
        setStatus(`正在下载 ${completed}/${selectedImages.length} …`);
      };

      while (next < selectedImages.length) {
        while (executing.size < CONCURRENCY && next < selectedImages.length) {
          const idx = next++;
          const p = downloadOne(selectedImages[idx], idx).then(() => executing.delete(p));
          executing.add(p);
        }
        if (executing.size) await Promise.race(executing);
      }
      if (executing.size) await Promise.allSettled(executing);

      if (failed.length) {
        folder.file('_failed.txt', '以下条目下载失败（含失败原因）：\n' + failed.join('\n'));
      }
      if (directList.length) {
        folder.file('_direct.txt',
          '以下视频超过打包上限（48MB），已由页面直接保存到系统「下载」目录，不在本压缩包内：\n' +
          directList.join('\n'));
      }

      const content = await zip.generateAsync({ type: 'blob' });
      // 使用用户设定的子目录 + 命名模板生成下载目标
      const dlFilename = buildDownloadFilename(settings.name, selectedImages.length) + '.zip';
      // 主通道：SW 发起 downloads.download（blob URL 载体 + downloadId 关联 + suggest）
      const dl = await triggerDownload(content, dlFilename);

      // 回读 chrome.downloads 记录，验证【实际】保存的位置；与设置不符时显式告警
      const v = await verifyDownload(dl, dlFilename);
      const okCount = selectedImages.length - failed.length - directList.length;
      const actualShort = (v.actual || '').split('/').filter(Boolean).slice(-3).join('/');
      if (v.ok) {
        const msg = `已保存到「${dlFilename}」（${okCount}/${selectedImages.length} 个）` +
          (failed.length ? `，${failed.length} 个失败见 _failed.txt` : '') +
          (directList.length ? `，${directList.length} 个超大视频已直接下到系统「下载」目录（见 _direct.txt）` : '') +
          (hevcCount ? `；其中 ${hevcCount} 个是 H.265/AV1 编码，Windows 自带播放器打不开，请用 VLC 播放` : '');
        setStatus(msg, (failed.length || hevcCount || directList.length) ? 'error' : 'ok');
      } else {
        const next = await autoSwitchModeIfFailed();
        const modeTxt = next === 'suggest' ? '标准Chromium兼容模式' : 'Edge直传模式';
        const msg = `⚠ 命名/路径未生效（实际：${actualShort || '根目录随机名'}，期望：${dlFilename}）。已自动切到「${modeTxt}」，请重新点一次打包` +
          (failed.length ? `；${failed.length} 张失败见 _failed.txt` : '');
        setStatus(msg, 'error');
      }
    } catch (e) {
      setStatus('错误：' + e.message, 'error');
    } finally {
      btn.disabled = selected.size === 0;
    }
  }

  // ---- 抖音视频采集（独立通道，不经过图片扫描）----
  async function fetchDouyin(tabId) {
    selected.clear();
    setStatus('正在采集抖音视频…');
    try {
      const resp = await chrome.runtime.sendMessage({ type: 'GET_DOUYIN_VIDEOS', tabId: tabId || null });
      if (!resp || !resp.success) throw new Error((resp && resp.error) || '采集失败');
      allDouyin = resp.videos || [];
      tabUrl = resp.tabUrl || tabUrl;
      tabTitle = resp.tabTitle || '';
      renderGrid();
      if (!allDouyin.length) {
        setStatus('未采集到视频：先点开一个作品让它播放，再点「刷新」', 'error');
      } else {
        const src = resp.netAdded ? `，其中网络捕获 ${resp.netAdded} 条` : '';
        setStatus(`找到 ${allDouyin.length} 个视频${src}（主世界 hook：${resp.mainWorld || '未知'}）`, 'ok');
      }
    } catch (e) {
      setStatus('错误：' + e.message, 'error');
      allDouyin = [];
      renderGrid();
    }
  }

  function setMode(next) {
    if (mode === next) return;
    mode = next;
    selected.clear();
    $('btnModeImg').classList.toggle('active', mode === 'img');
    $('btnModeDy').classList.toggle('active', mode === 'dy');
    $('filters').hidden = mode === 'dy';   // 抖音模式隐藏图片筛选（对视频无意义）
    renderGrid();
    if (mode === 'dy') fetchDouyin(WIN_MODE ? WIN_TAB_ID : null);
    else fetchImages(WIN_MODE ? WIN_TAB_ID : null);
  }

  // ---- 事件绑定 ----
  // 刷新：大窗口模式固定扫目标 tabId，小弹窗扫当前活动页
  $('btnRescan').addEventListener('click', () => {
    if (mode === 'dy') fetchDouyin(WIN_MODE ? WIN_TAB_ID : null);
    else fetchImages(WIN_MODE ? WIN_TAB_ID : null);
  });
  $('btnModeImg').addEventListener('click', () => setMode('img'));
  $('btnModeDy').addEventListener('click', () => setMode('dy'));
  $('btnOpenWin').addEventListener('click', () => {
    if (WIN_MODE) return; // 已是大窗口
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      const tid = tabs && tabs[0] && tabs[0].id;
      if (!tid) { setStatus('找不到当前标签页', 'error'); return; }
      const url = chrome.runtime.getURL('popup.html?win=1&tabId=' + tid);
      chrome.windows.create({ url: url, type: 'popup', width: 1200, height: 800 });
      window.close();
    });
  });
  $('btnSelectAll').addEventListener('click', () => {
    const list = getFiltered();
    const allSelected = list.length && list.every((i) => selected.has(i.url));
    if (allSelected) list.forEach((i) => selected.delete(i.url));
    else list.forEach((i) => selected.add(i.url));
    renderGrid();
  });
  $('btnClear').addEventListener('click', () => { selected.clear(); renderGrid(); });
  $('btnDownloadZip').addEventListener('click', downloadZip);
  ['fOnlyImg', 'fVisible', 'fNoAvatar', 'fSel', 'fSort'].forEach((id) => $(id).addEventListener('change', renderGrid));
  ['fMinW', 'fMinH', 'fFormat'].forEach((id) => $(id).addEventListener('change', renderGrid));

  // ---- 设置面板 ----
  const settingsPanel = $('settingsPanel');
  $('btnSettings').addEventListener('click', () => {
    settingsPanel.hidden = !settingsPanel.hidden;
  });

  // 读取当前输入框值到内存 settings
  function applySettingsFromInputs() {
    settings.dir = $('setDir').value.trim();
    settings.name = $('setName').value.trim() || DEFAULT_SETTINGS.name;
    settings.format = $('setFormat').value || '';
  }

  // 预览实际下载目标（供状态栏提示）
  function previewTarget() {
    const dir = sanitizeDir(settings.dir);
    const base = buildTargetName(settings.name, 0) + '.zip';
    return (dir ? dir + '/' : '下载根目录/') + base;
  }

  // 保存到 storage（showMsg=true 时提示并收起面板）
  function saveSettings(showMsg) {
    applySettingsFromInputs();
    chrome.storage.local.set({ dlSettings: settings }, () => {
      if (showMsg) {
        setStatus('设置已保存，将下载到：' + previewTarget(), 'ok');
        settingsPanel.hidden = true;
      }
    });
  }

  // 自动保存：输入即生效，防抖 600ms 写 storage，无需手动点按钮
  let autoSaveTimer = null;
  function scheduleAutoSave() {
    applySettingsFromInputs();
    if (autoSaveTimer) clearTimeout(autoSaveTimer);
    autoSaveTimer = setTimeout(() => {
      chrome.storage.local.set({ dlSettings: settings }, () => {
        setStatus('设置已自动保存，将下载到：' + previewTarget(), 'ok');
      });
    }, 600);
  }

  $('btnSaveSettings').addEventListener('click', () => saveSettings(true));
  $('btnResetSettings').addEventListener('click', () => {
    settings = { ...DEFAULT_SETTINGS };
    $('setDir').value = '';
    $('setName').value = DEFAULT_SETTINGS.name;
    $('setFormat').value = '';
    chrome.storage.local.set({ dlSettings: settings }, () => setStatus('已恢复默认设置', 'ok'));
  });
  // 输入即自动保存
  $('setDir').addEventListener('input', scheduleAutoSave);
  $('setName').addEventListener('input', scheduleAutoSave);
  $('setFormat').addEventListener('change', scheduleAutoSave);

  // 初始化：读取已保存设置并填充输入框
  chrome.storage.local.get(['dlSettings'], (res) => {
    if (res.dlSettings) {
      settings.dir = res.dlSettings.dir || '';
      settings.name = res.dlSettings.name || DEFAULT_SETTINGS.name;
      settings.format = res.dlSettings.format || '';
    }
    $('setDir').value = settings.dir;
    $('setName').value = settings.name;
    $('setFormat').value = settings.format || '';
  });

  // ---- 上次下载诊断（无需打开控制台，打开弹窗即可看到 suggest 通道卡在哪一环） ----
  async function loadDiag() {
    const el = document.getElementById('diag');
    const body = document.getElementById('diagBody');
    if (!el || !body) return;
    try {
      const data = await chrome.storage.local.get(['lastDeterminingInfo', 'lastForcedDownloadName', 'lastDownloadActual', 'lastDownloadId']);
      const info = data.lastDeterminingInfo;
      let html = '';
      if (info && info.id) {
        html += '① 事件触发：是（downloadId=' + info.id + '）<br>';
        html += '② URL 前缀：' + (info.urlPrefix || '(空)') + '<br>';
        html += '③ 命中登记：' + (info.suggested ? '是 → 建议名「' + info.suggested + '」' : (info.mine ? '命中但未能应用' : '未命中')) + '<br>';
      } else if (info) {
        html += '① 事件触发：否（未记录触发信息）<br>';
      } else {
        html += '① 事件触发：未记录 —— 事件未触发或尚未下载过<br>';
      }
      try {
        const m = await chrome.storage.local.get('ih_dl_mode');
        html += '当前下载模式：' + (((m && m.ih_dl_mode) || 'filename') === 'suggest' ? 'suggest（事件改名）' : 'filename（直传）') + '<br>';
      } catch (e) {}
      if (data.lastDownloadActual) {
        html += '④ 实际落盘：' + data.lastDownloadActual + '<br>';
      } else if (data.lastDownloadId) {
        try {
          const items = await chrome.downloads.search({ id: data.lastDownloadId });
          if (items && items[0] && items[0].filename) {
            html += '④ 实际落盘：' + String(items[0].filename).replace(/\\/g, '/') + '<br>';
          }
        } catch (e) { /* ignore */ }
      }
      body.innerHTML = html || '（暂无诊断数据，下载一次后这里会显示）';
      el.hidden = false;
    } catch (e) {
      body.textContent = '诊断加载失败：' + e.message;
      el.hidden = false;
    }
  }

  const btnDiagClose = document.getElementById('btnDiagClose');
  if (btnDiagClose) btnDiagClose.addEventListener('click', () => { document.getElementById('diag').hidden = true; });

  // 视频诊断：页面里 <video> 的形态分布（blob/http/空）
  const btnVideoDiag = document.getElementById('btnVideoDiag');
  if (btnVideoDiag) btnVideoDiag.addEventListener('click', async () => {
    const body = document.getElementById('videoDiagBody');
    body.textContent = '检测中…';
    try {
      const r = await chrome.runtime.sendMessage({ type: 'DIAG_VIDEO', tabId: WIN_MODE ? WIN_TAB_ID : null });
      body.textContent = r && r.success ? r.diag : ('检测失败：' + ((r && r.error) || '未知'));
    } catch (e) { body.textContent = '检测失败：' + e.message; }
  });

  // 抖音诊断：hook 是否回传、内嵌数据是否读到、已采集条目数
  const btnDyDiag = document.getElementById('btnDyDiag');
  if (btnDyDiag) btnDyDiag.addEventListener('click', async () => {
    const body = document.getElementById('dyDiagBody');
    body.textContent = '检测中…';
    try {
      const r = await chrome.runtime.sendMessage({ type: 'DIAG_DOUYIN', tabId: WIN_MODE ? WIN_TAB_ID : null });
      body.textContent = r && r.success ? r.diag : ('检测失败：' + ((r && r.error) || '未知'));
    } catch (e) { body.textContent = '检测失败：' + e.message; }
  });

  // ---- 启动 ----
  if (WIN_MODE && WIN_TAB_ID) {
    chrome.tabs.get(WIN_TAB_ID, (tab) => {
      if (chrome.runtime.lastError || !tab) {
        setStatus('目标页面已失效，请从原页面重新展开', 'error');
        return;
      }
      if (tab.url) tabUrl = tab.url;
      fetchImages(WIN_TAB_ID);
      loadDiag();
    });
  } else {
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      if (tabs && tabs[0] && tabs[0].url) tabUrl = tabs[0].url;
      fetchImages();
      loadDiag();
    });
  }
})();

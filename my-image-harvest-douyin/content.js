// ============================================
// content.js — 网页图片扫描（内容脚本）
// 核心技术参考 MIT 开源项目 image-harvest 的提取管线
// 含：可见性判定、实时监控（无限滚动页面自动补抓新图）
// ============================================

(() => {
  // 防重复注入：manifest 注入 + background 补注入可能都执行同一文件，
  // 重复执行会产生两套监听器与数据表，导致响应竞争（偶发返回 0 条）。
  if (window.__ihContentInstalled) return;
  window.__ihContentInstalled = true;

  const IMAGE_ATTRS = ['data-src', 'data-original', 'data-lazy', 'data-lazy-src', 'data-full-src', 'data-image', 'data-hi-res-src'];
  const LAZY_ATTRS = ['data-src', 'data-original', 'data-lazy', 'data-lazy-src', 'data-full-src', 'data-image', 'data-bg', 'data-background', 'data-poster'];
  // 视频懒加载/播放器占位属性（仅收集直链；blob:/data: 由 add() 统一排除）
  const VIDEO_ATTRS = ['data-src', 'data-original', 'data-video', 'data-video-src', 'data-play', 'data-url', 'data-source'];
  const MAX_IMAGES = 1000;
  const BG_SCAN_LIMIT = 2000;

  // 已发现的 URL 集合（跨扫描持久），用于实时监控时只上报新增
  const knownUrls = new Set();

  function resolveUrl(u, base) {
    try { return new URL(u, base || location.href).href; } catch (e) { return u; }
  }

  function getFormat(url) {
    const m = url.split('?')[0].match(/\.(jpe?g|png|webp|gif|svg|bmp|ico|avif|tiff?|heic?)(?:$|#)/i);
    return m ? m[1].toLowerCase().replace('jpeg', 'jpg') : '未知';
  }

  // 视频扩展名判定（直链白名单；拼多多买家秀/商家视频以 mp4/webm 为主）
  function getVideoFormat(url) {
    const m = url.split('?')[0].match(/\.(mp4|webm|mov|m4v|ogv)(?:$|#)/i);
    return m ? m[1].toLowerCase() : null;
  }

  // 头像判定（启发式，双信号）：
  // ① URL 语义：域名/路径含 avatar / headimg / user-icon（拼多多头像走 avatar3-1.pddpic.com，最精准）
  // ② 尺寸+形状：短边 ≤128 且近似方形（宽高比 0.8–1.25）
  // 依据实测：头像 100×100 @ avatar3-1.pddpic.com；买家秀大图 236×236 @ review-1.pddpic.com；
  // 主图 800、规格图 200 —— 128 介于头像与买家秀大图之间，不误伤 236 的买家秀图。
  const AVATAR_MAX_SIDE = 128;
  const AVATAR_URL_RE = /avatar|headimg|head-img|user-icon|user_icon/i;
  function isLikelyAvatar(w, h, url) {
    if (url && AVATAR_URL_RE.test(url)) return true;
    if (!w || !h) return false;
    if (Math.min(w, h) > AVATAR_MAX_SIDE) return false;
    const ratio = w / h;
    return ratio >= 0.8 && ratio <= 1.25;
  }

  // 元素是否真正可见（原版 isElementAccessibleWithoutInteraction 的简化版）
  function isVisible(el) {
    try {
      const rect = el.getBoundingClientRect();
      if (rect.width < 2 && rect.height < 2) return false;
      const st = window.getComputedStyle(el);
      if (st.display === 'none' || st.visibility === 'hidden' || st.opacity === '0') return false;
      return true;
    } catch (e) { return false; }
  }

  // 解析 srcset，取最高分辨率候选
  function pickBestSrcset(srcset) {
    const cands = srcset.split(',').map(s => s.trim()).filter(Boolean).map(part => {
      const seg = part.split(/\s+/);
      const u = seg[0];
      if (!u) return null;
      let density = 1;
      for (const d of seg.slice(1)) {
        let m = d.match(/^([\d.]+)x$/);
        if (m) { density = parseFloat(m[1]); break; }
        m = d.match(/^(\d+)w$/);
        if (m) { density = parseInt(m[1], 10) / 1000; break; }
      }
      return { u, density };
    }).filter(Boolean);
    if (!cands.length) return null;
    cands.sort((a, b) => b.density - a.density);
    return cands[0].u;
  }

  // 完整扫描页面，返回所有图片
  function scanAll() {
    const images = new Map();
    const seenLocal = new Set();

    const add = (url, width, height, type, alt, visible, thumb, likelyAvatar) => {
      if (!url) return;
      const abs = url.indexOf('data:') === 0 ? url : resolveUrl(url);
      if (seenLocal.has(abs)) return;
      // 任意通道发现视频直链 → 统一按 video 处理（避免 data-src 视频被懒加载段先收成图片）
      if (type !== 'video' && getVideoFormat(abs)) type = 'video';
      // 视频直链校验：仅接受 http(s) + 视频扩展名；排除 blob:/data:（MSE 流媒体形态）
      if (type === 'video') {
        if (!/^https?:\/\//i.test(abs)) return;
      }
      seenLocal.add(abs);
      images.set(abs, {
        url: abs,
        width: width || 0,
        height: height || 0,
        type: type || 'img',
        format: url.indexOf('data:') === 0 ? 'data' : (type === 'video' ? getVideoFormat(abs) : getFormat(abs)),
        alt: alt || '',
        visible: !!visible,
        thumb: thumb || '',          // 视频 poster 封面（仅视频使用）
        likelyAvatar: !!likelyAvatar // 头像启发式标记（短边≤96 且近似方形）
      });
    };

    // 1) <img> 标签（含 srcset、懒加载属性）
    for (const img of document.querySelectorAll('img')) {
      try {
        let best = null;
        const srcset = img.getAttribute('srcset') || img.getAttribute('data-srcset') || img.getAttribute('data-lazy-srcset');
        if (srcset) best = pickBestSrcset(srcset);
        if (!best) best = img.currentSrc || img.src || null;
        if (!best) {
          for (const a of IMAGE_ATTRS) {
            const v = img.getAttribute(a);
            if (v) { best = v; break; }
          }
        }
        if (!best) continue;
        const w = img.naturalWidth || img.width || 0;
        const h = img.naturalHeight || img.height || 0;
        const vis = isVisible(img);
        add(best, w, h, 'img', img.alt, vis, '', isLikelyAvatar(w, h, best));
      } catch (e) { /* skip */ }
    }

    // 2) CSS 背景图（含 ::before / ::after）
    const els = Array.from(document.querySelectorAll('body, body *')).slice(0, BG_SCAN_LIMIT);
    for (const el of els) {
      try {
        const vis = isVisible(el);
        const bg = getComputedStyle(el).backgroundImage;
        if (bg && bg !== 'none') {
          for (const m of bg.matchAll(/url\(['"]?([^'")]+)['"]?\)/g)) {
            const u = m[1];
            if (!u || /gradient/i.test(u)) continue;
            const rect = el.getBoundingClientRect();
            const bw = Math.round(rect.width), bh = Math.round(rect.height);
            add(resolveUrl(u), bw, bh, 'bg', '', vis, '', isLikelyAvatar(bw, bh, u));
          }
        }
        for (const pseudo of ['::before', '::after']) {
          const content = getComputedStyle(el, pseudo).content;
          if (!content || content === 'none' || content === 'normal') continue;
          for (const m of content.matchAll(/url\(['"]?([^'")]+)['"]?\)/g)) {
            const u = m[1];
            if (!u) continue;
            const rect = el.getBoundingClientRect();
            const cw = Math.round(rect.width), ch = Math.round(rect.height);
            add(resolveUrl(u), cw, ch, 'css-content', '', isVisible(el), '', isLikelyAvatar(cw, ch, u));
          }
        }
      } catch (e) { /* skip */ }
    }

    // 3) 任意元素上的懒加载 data 属性
    const sel = LAZY_ATTRS.map(a => `[${a}]`).join(',');
    for (const el of document.querySelectorAll(sel)) {
      for (const attr of LAZY_ATTRS) {
        const v = el.getAttribute(attr);
        if (!v) continue;
        const raw = (v.match(/url\(['"]?([^'")]+)['"]?\)/) || [null, v])[1];
        if (!raw) continue;
        if (raw.indexOf('data:') === 0) continue; // 跳过 data URI，避免体积过大
        const w = el.naturalWidth || Math.round(el.getBoundingClientRect().width) || 0;
        const h = el.naturalHeight || Math.round(el.getBoundingClientRect().height) || 0;
        add(resolveUrl(raw), w, h, 'lazy', '', isVisible(el), '', isLikelyAvatar(w, h, raw));
      }
    }

    // 4) <picture><source>（取最优格式与最高分辨率）
    for (const src of document.querySelectorAll('picture source')) {
      const s = src.getAttribute('srcset') || src.getAttribute('data-srcset');
      let best = s ? pickBestSrcset(s) : null;
      if (!best) {
        const s2 = src.getAttribute('src') || src.getAttribute('data-src');
        if (s2) best = s2;
      }
      if (best && best.indexOf('data:') !== 0) add(resolveUrl(best), 0, 0, 'picture');
    }

    // 5) 视频直链（<video>/<source>/data-video 等，仅 http(s) 直链，排除 blob/data）
    for (const v of document.querySelectorAll('video')) {
      try {
        const poster = v.getAttribute('poster') || '';
        const w = v.videoWidth || 0;
        const h = v.videoHeight || 0;
        const vis = isVisible(v);
        let vsrc = v.currentSrc || v.getAttribute('src') || null;
        if (!vsrc) {
          for (const a of VIDEO_ATTRS) {
            const val = v.getAttribute(a);
            if (val) { vsrc = val; break; }
          }
        }
        if (vsrc) add(resolveUrl(vsrc), w, h, 'video', '', vis, poster);
        for (const s of v.querySelectorAll('source')) {
          const su = s.getAttribute('src') || s.getAttribute('data-src');
          if (su) add(resolveUrl(su), w, h, 'video', '', vis, poster);
        }
      } catch (e) { /* skip */ }
    }
    // 任意元素上的视频懒加载/播放器占位属性（data-video / data-video-src / data-play 等）
    const videoSel = VIDEO_ATTRS.map(a => `[${a}]`).join(',');
    for (const el of document.querySelectorAll(videoSel)) {
      if (el.tagName === 'VIDEO' || el.tagName === 'SOURCE') continue; // 上一步已处理
      try {
        for (const attr of VIDEO_ATTRS) {
          const val = el.getAttribute(attr);
          if (!val) continue;
          const raw = (val.match(/url\(['"]?([^'")]+)['"]?\)/) || [null, val])[1];
          if (!raw || raw.indexOf('data:') === 0) continue;
          const w = el.naturalWidth || Math.round(el.getBoundingClientRect().width) || 0;
          const h = el.naturalHeight || Math.round(el.getBoundingClientRect().height) || 0;
          add(resolveUrl(raw), w, h, 'video', '', isVisible(el));
        }
      } catch (e) { /* skip */ }
    }

    const arr = Array.from(images.values());
    if (arr.length > MAX_IMAGES) arr.length = MAX_IMAGES;
    return arr;
  }

  // 实时监控：MutationObserver 监听 DOM 变化，防抖后补抓新图
  let monitorTimer = null;
  let observer = null;

  function scanAndReportNew() {
    const all = scanAll();
    const fresh = all.filter((img) => !knownUrls.has(img.url));
    for (const img of all) knownUrls.add(img.url);
    if (fresh.length > 0) {
      try {
        chrome.runtime.sendMessage({ type: 'IMAGES_DISCOVERED', images: fresh }).catch(() => {});
      } catch (e) { /* ignore */ }
    }
    return all;
  }

  function startMonitor() {
    if (observer) return;
    observer = new MutationObserver(() => {
      if (monitorTimer) clearTimeout(monitorTimer);
      monitorTimer = setTimeout(scanAndReportNew, 800);
    });
    observer.observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['src', 'srcset', 'data-src', 'style', 'class'] });
  }

  function stopMonitor() {
    if (observer) { observer.disconnect(); observer = null; }
    if (monitorTimer) { clearTimeout(monitorTimer); monitorTimer = null; }
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || typeof msg.type !== 'string') return;
    if (msg.type === 'EXTRACT_IMAGES') {
      try {
        const all = scanAll();
        for (const img of all) knownUrls.add(img.url);
        sendResponse({ success: true, images: all });
      } catch (e) {
        sendResponse({ success: false, error: String(e) });
      }
    } else if (msg.type === 'START_LIVE_MONITOR') {
      startMonitor();
      sendResponse({ success: true });
    } else if (msg.type === 'STOP_LIVE_MONITOR') {
      stopMonitor();
      sendResponse({ success: true });
    } else if (msg.type === 'DIAG_VIDEO') {
      // 视频诊断：告诉用户页面里视频以什么形态存在（blob:/http(s)/iframe/脚本内线索）
      try {
        const out = [];
        const vids = document.querySelectorAll('video');
        out.push('video 元素数: ' + vids.length);
        const bySrc = {};
        for (const v of vids) {
          const s = v.currentSrc || v.getAttribute('src') || '';
          let kind = '空(无src)';
          if (/^blob:/i.test(s)) kind = 'blob:(MSE流媒体)';
          else if (/^https?:\/\//i.test(s)) kind = 'http(s):' + (s.split('?')[0].match(/\.([a-z0-9]{2,5})$/i) || ['', ''])[1];
          else if (s) kind = '其他:' + s.slice(0, 60);
          bySrc[kind] = (bySrc[kind] || 0) + 1;
        }
        out.push('src 分布: ' + (Object.keys(bySrc).length ? Object.entries(bySrc).map(([k, n]) => `${k}×${n}`).join('，') : '无'));
        const cand = [];
        for (const v of vids) {
          for (const a of ['data-src', 'data-video', 'data-video-src', 'data-play', 'data-url', 'data-source']) {
            const val = v.getAttribute(a);
            if (val && !cand.includes(val)) cand.push(val.slice(0, 140));
          }
        }
        out.push('video data 属性候选: ' + (cand.length ? cand.join(' | ') : '无'));
        const frames = document.querySelectorAll('iframe');
        let frameVids = 0;
        for (const f of frames) {
          try {
            const doc = f.contentDocument;
            if (doc) frameVids += doc.querySelectorAll('video').length;
          } catch (e) { /* 跨域 iframe 无法访问 */ }
        }
        out.push('iframe 数: ' + frames.length + '（同源可查到的 iframe 内 video: ' + frameVids + '）');
        const scripts = Array.from(document.querySelectorAll('script')).map(s => s.textContent).join(' ');
        const mediaHits = scripts.match(/https?:\\?\/\\?\/[^"'\s\\]+?\.(?:mp4|m3u8)(?:[^"'\s\\]*)?/gi) || [];
        const uniq = [...new Set(mediaHits.map(u => u.replace(/\\\//g, '/')))];
        out.push('页面脚本内 mp4/m3u8 线索: ' + (uniq.length ? uniq.slice(0, 3).join(' | ') : '无'));
        sendResponse({ success: true, diag: out.join('\n') });
      } catch (e) {
        sendResponse({ success: false, error: String(e) });
      }
    }
  });

  // ============================================
  // 抖音视频采集模块（仅在 douyin.com 生效，独立数据表，不侵入图片链路）
  // 设计要点：字段路径无关 —— 不假设作品节点在哪一层，凡出现
  // play_addr / playAddr / playApi 容器就提取，避免上一版"结构化 0 命中"。
  // ============================================
  const DY_HOST_RE = /(^|\.)douyin\.com$/i;
  const IS_DOUYIN = DY_HOST_RE.test(location.hostname);

  const dyVideos = new Map();      // key → 视频条目
  const dyHookUrls = [];           // hook 捕到的接口 URL（诊断用，上限 20）
  const dyMediaHosts = new Map();  // 媒体域名 → 次数（诊断用）
  let dyApiBodies = 0;             // 收到的接口响应数
  let dySsrBodies = 0;             // 收到的内嵌数据数
  let dyHookInjected = false;
  let dyHookAlive = false;         // 是否收到过主世界回传
  let dySetupDone = false;         // 防止重复注册监听/重复注入
  let dyScanRounds = 0;

  // 视频 CDN 白名单（点播 mp4）；douyincdn 是直播 FLV/HLS，排除
  const DY_MP4_HOST_RE = /(douyinvod\.com|aweme\.snssdk\.com|bytevod\.com)/i;
  const DY_TEXT_URL_RE = /https?:\\?\/\\?\/[^"'\s\\<>]+?\.mp4[^"'\s\\<>]*/gi;

  function dyAbs(u) {
    if (!u) return '';
    let s = String(u).replace(/\\u002[fF]/g, '/').replace(/\\\//g, '/').trim();
    if (s.indexOf('//') === 0) s = 'https:' + s;
    if (!/^https?:\/\//i.test(s)) return '';
    return s;
  }

  // 从 play_addr 类容器收集所有候选直链
  function dyUrlsFromPlay(play) {
    const out = [];
    const push = (u) => { const a = dyAbs(u); if (a) out.push(a); };
    if (!play) return out;
    if (typeof play === 'string') { push(play); return out; }
    if (Array.isArray(play)) { play.forEach(push); return out; }
    if (Array.isArray(play.url_list)) play.url_list.forEach(push);
    if (Array.isArray(play.urlList)) play.urlList.forEach(push);
    if (typeof play.url_list === 'string') push(play.url_list);
    if (typeof play.src === 'string') push(play.src);
    if (typeof play.url === 'string') push(play.url);
    return out;
  }

  // 选一条最干净的直链：优先无水印、优先 douyinvod 点播域、排除 m3u8
  // h265Set：已知为 H.265/HEVC 编码的地址，大幅降权——Windows 自带播放器没有 HEVC
  // 解码器，下到 H.265 双击会报 0xC00D3E84；能选到 H.264 就选 H.264。
  function dyPickUrl(urls, h265Set) {
    const list = (urls || []).filter((u) => u && !/\.m3u8(\?|$)/i.test(u));
    if (!list.length) return '';
    const score = (u) => {
      let s = 0;
      if (!/playwm/i.test(u)) s += 100;          // 无水印
      if (DY_MP4_HOST_RE.test(u)) s += 50;       // 点播 CDN
      if (/\.mp4(\?|$)/i.test(u)) s += 20;
      if (/^https:/i.test(u)) s += 5;
      if (h265Set && h265Set.has(u)) s -= 300;   // 尽量避开 H.265
      return s;
    };
    list.sort((a, b) => score(b) - score(a));
    const best = list[0];
    // 全是水印候选时，按历史做法替换 playwm → play
    if (/playwm/i.test(best)) return best.replace(/playwm/gi, 'play');
    return best;
  }

  function dyFirstUrl(x) {
    if (!x) return '';
    if (typeof x === 'string') return dyAbs(x);
    const list = dyUrlsFromPlay(x);
    return list.length ? list[0] : '';
  }

  // 去重 key：awemeId → video_id → 路径主干
  function dyMakeKey(awemeId, url) {
    if (awemeId) return 'a:' + awemeId;
    try {
      const u = new URL(url);
      const vid = u.searchParams.get('video_id') || u.searchParams.get('vid') || u.searchParams.get('item_id');
      if (vid) return 'v:' + vid;
      const m = u.pathname.match(/([A-Za-z0-9_-]{8,})\.mp4/i);
      if (m) return 'p:' + m[1];
      return 'u:' + u.hostname + u.pathname;
    } catch (e) {
      return 'u:' + String(url).slice(0, 120);
    }
  }

  function dyUpsert(entry) {
    if (!entry || !entry.url) return false;
    const key = dyMakeKey(entry.awemeId, entry.url);
    // 保险：同一 URL 已存在（不同 key 来源，如 SSR 与 hook 字段完整度不同）→ 合并而非新增
    for (const v of dyVideos.values()) {
      if (v.url === entry.url) {
        let ch = false;
        if (!v.thumb && entry.thumb) { v.thumb = entry.thumb; ch = true; }
        if (!v.alt && entry.alt) { v.alt = entry.alt; ch = true; }
        if (!v.awemeId && entry.awemeId) { v.awemeId = entry.awemeId; ch = true; }
        if (!v.width && entry.width) { v.width = entry.width; v.height = entry.height; ch = true; }
        return ch;
      }
    }
    const old = dyVideos.get(key);
    if (old) {
      // 同一条目补全封面/标题/尺寸（结构化数据比裸链更可信）
      let changed = false;
      if (!old.thumb && entry.thumb) { old.thumb = entry.thumb; changed = true; }
      if (!old.alt && entry.alt) { old.alt = entry.alt; changed = true; }
      if (!old.width && entry.width) { old.width = entry.width; old.height = entry.height; changed = true; }
      if (old.source === 'text' && entry.source !== 'text') { old.source = entry.source; changed = true; }
      return changed;
    }
    dyVideos.set(key, entry);
    return true;
  }

  // 遍历任意 JSON：凡含 play_addr/playAddr/playApi 的节点都提取
  function dyWalk(root, sourceTag) {
    if (!root || typeof root !== 'object') return 0;
    const stack = [root];
    const seen = new Set();
    const consumed = new Set();   // 已被父节点取用的子容器（video / play_addr），不再单独成条
    let added = 0;
    let guard = 0;
    while (stack.length && guard < 300000) {
      guard++;
      const node = stack.pop();
      if (!node || typeof node !== 'object' || seen.has(node)) continue;
      seen.add(node);

      const video = (node.video && typeof node.video === 'object') ? node.video : null;
      const plays = [];
      const h265Urls = new Set();
      if (video) {
        ['play_addr', 'playAddr', 'playApi', 'download_addr', 'downloadAddr'].forEach((k) => {
          if (video[k]) plays.push(video[k]);
        });
        ['bit_rate', 'bitRateList', 'bit_rate_list'].forEach((k) => {
          const arr = video[k];
          if (Array.isArray(arr)) arr.forEach((b) => {
            if (!b) return;
            const p = b.play_addr || b.playAddr;
            if (!p) return;
            plays.push(p);
            // 标记 H.265/HEVC 档位（不同版本字段名不一，按常见几种判断）
            const mark = b.is_h265 === 1 || b.is_h265 === true ||
              /h265|hevc|bytevc1/i.test(String(b.codec_type || b.codecType || b.format || b.gear_name || ''));
            if (mark) dyUrlsFromPlay(p).forEach((u) => h265Urls.add(u));
          });
        });
        // play_addr_265 只用来标记，不作为候选（本身必然 H.265）
        ['play_addr_265', 'playAddr265'].forEach((k) => {
          if (video[k]) dyUrlsFromPlay(video[k]).forEach((u) => h265Urls.add(u));
        });
      }
      ['play_addr', 'playAddr', 'playApi'].forEach((k) => { if (node[k]) plays.push(node[k]); });

      if (plays.length) {
        const urls = [];
        plays.forEach((p) => dyUrlsFromPlay(p).forEach((u) => urls.push(u)));
        const best = dyPickUrl(urls, h265Urls);
        if (best) {
          const awemeId = node.aweme_id || node.awemeId || node.item_id || node.group_id || node.id_str || '';
          const cover = dyFirstUrl((video && (video.origin_cover || video.cover || video.dynamic_cover)) || node.cover) || '';
          const title = node.desc || node.item_title || node.title ||
            (node.share_info && node.share_info.share_title) || (video && video.desc) || '';
          const w = (video && (video.width || (video.play_addr && video.play_addr.width))) || node.width || 0;
          const h = (video && (video.height || (video.play_addr && video.play_addr.height))) || node.height || 0;
          const ok = dyUpsert({
            url: best,
            type: 'video',
            format: 'mp4',
            width: Number(w) || 0,
            height: Number(h) || 0,
            alt: String(title || ''),
            thumb: cover,
            visible: true,
            likelyAvatar: false,
            awemeId: String(awemeId || ''),
            source: sourceTag || 'json'
          });
          if (ok) added++;
          // 标记直接子对象为已消费：避免 video / play_addr 容器被当成"作品节点"重复提取
          for (const ck in node) {
            const cv = node[ck];
            if (cv && typeof cv === 'object') consumed.add(cv);
          }
        }
      }

      for (const k in node) {
        const v = node[k];
        if (v && typeof v === 'object' && !consumed.has(v)) stack.push(v);
      }
    }
    return added;
  }

  // 文本兜底：响应/内嵌数据里的裸 mp4 直链（严格白名单，排除直播与客户端引导）
  function dyScanText(text, sourceTag) {
    if (!text || typeof text !== 'string') return 0;
    let added = 0;
    const hits = text.match(DY_TEXT_URL_RE) || [];
    const seen = new Set();
    for (let raw of hits) {
      const u = dyAbs(raw);
      if (!u || seen.has(u)) continue;
      seen.add(u);
      if (!DY_MP4_HOST_RE.test(u)) continue;
      if (/douyin_pc_client|eden-cn|bytednsdoc/i.test(u)) continue;
      try {
        const host = new URL(u).hostname;
        dyMediaHosts.set(host, (dyMediaHosts.get(host) || 0) + 1);
      } catch (e) { /* ignore */ }
      if (dyUpsert({ url: u, type: 'video', format: 'mp4', width: 0, height: 0, alt: '', thumb: '', visible: true, likelyAvatar: false, awemeId: '', source: sourceTag || 'text' })) added++;
      if (dyVideos.size > 300) break;
    }
    return added;
  }

  function dyIngest(text, sourceTag) {
    if (!text) return 0;
    let added = 0;
    let data = null;
    try { data = JSON.parse(text); } catch (e) { data = null; }
    if (data) {
      added += dyWalk(data, sourceTag);
      // 结构化没结果时再走文本兜底
      if (!added) added += dyScanText(text, 'text');
    } else {
      // 非 JSON（或二次编码）：尝试 decodeURIComponent 后再解析，失败则纯文本扫描
      try {
        const decoded = decodeURIComponent(text);
        const d2 = JSON.parse(decoded);
        added += dyWalk(d2, sourceTag);
      } catch (e) { /* ignore */ }
      if (!added) added += dyScanText(text, 'text');
    }
    return added;
  }

  // 页面内嵌 <script id="RENDER_DATA"> / 含 _ROUTER_DATA 的脚本
  function dyReadInlineScripts() {
    let added = 0;
    try {
      const el = document.getElementById('RENDER_DATA');
      if (el && el.textContent) {
        let t = el.textContent.trim();
        try { t = decodeURIComponent(t); } catch (e) { /* ignore */ }
        dySsrBodies++;
        added += dyIngest(t, 'ssr');
      }
    } catch (e) { /* ignore */ }
    try {
      const scripts = document.querySelectorAll('script:not([src])');
      for (const s of scripts) {
        const t = s.textContent || '';
        if (t.indexOf('_ROUTER_DATA') === -1 && t.indexOf('RENDER_DATA') === -1) continue;
        if (t.length > 3000000) continue;
        const idx = t.search(/=\s*\{/);
        if (idx === -1) continue;
        const jsonText = dySliceBalanced(t, t.indexOf('{', idx));
        if (!jsonText) continue;
        dySsrBodies++;
        added += dyIngest(jsonText, 'ssr');
      }
    } catch (e) { /* ignore */ }
    return added;
  }

  // 从字符串中截取配平的 {...}（跳过引号内的花括号）
  function dySliceBalanced(text, start) {
    if (start < 0) return '';
    let depth = 0, inStr = false, esc = false;
    for (let i = start; i < text.length; i++) {
      const c = text[i];
      if (inStr) {
        if (esc) { esc = false; }
        else if (c === '\\') { esc = true; }
        else if (c === '"') { inStr = false; }
        continue;
      }
      if (c === '"') { inStr = true; continue; }
      if (c === '{') depth++;
      else if (c === '}') { depth--; if (depth === 0) return text.slice(start, i + 1); }
    }
    return '';
  }

  // 注入主世界脚本（备份通道；主通道由 background 的 world:"MAIN" 注入）
  function dyInstallHookFallback() {
    if (!IS_DOUYIN || dyHookInjected) return;
    dyHookInjected = true;
    try {
      const s = document.createElement('script');
      s.src = chrome.runtime.getURL('hook-douyin.js');
      s.async = false;
      s.onload = () => { try { s.remove(); } catch (e) {} };
      (document.head || document.documentElement).appendChild(s);
    } catch (e) { /* ignore */ }
  }

  function dyOnMessage(ev) {
    if (ev.source !== window) return;
    const d = ev.data;
    if (!d || !d.__dyHook) return;
    dyHookAlive = true;
    if (d.type === 'dy-ssr') {
      // 超大内嵌数据（>4MB）跳过解析，避免页面卡顿
      if ((d.body || '').length > 4000000) return;
      dySsrBodies++;
      const n = dyIngest(d.body, 'ssr');
      if (n) dyReportNew();
      return;
    }
    if (d.type === 'dy-api') {
      dyApiBodies++;
      if (dyHookUrls.length < 20 && dyHookUrls.indexOf(d.url) === -1) dyHookUrls.push(String(d.url).slice(0, 160));
      // 快速预筛：不含作品字段的响应直接跳过，避免对大 JSON 反复解析
      if (!/play_addr|playAddr|playApi|douyinvod|aweme_id|awemeId/i.test(d.body || '')) return;
      const n = dyIngest(d.body, 'api');
      if (n) dyReportNew();
      return;
    }
    if (d.type === 'dy-ws') {
      if (dyHookUrls.length < 20 && dyHookUrls.indexOf('WS ' + d.url) === -1) dyHookUrls.push('WS ' + String(d.url).slice(0, 150));
    }
  }

  let dyReportTimer = null;
  function dyReportNew() {
    if (dyReportTimer) return;
    dyReportTimer = setTimeout(() => {
      dyReportTimer = null;
      try {
        chrome.runtime.sendMessage({ type: 'DOUYIN_VIDEOS_DISCOVERED', videos: dyList() }).catch(() => {});
      } catch (e) { /* ignore */ }
    }, 400);
  }

  function dyList() {
    return Array.from(dyVideos.values());
  }

  function dySetup() {
    if (!IS_DOUYIN || dySetupDone) return;
    dySetupDone = true;
    window.addEventListener('message', dyOnMessage);
    dyInstallHookFallback();
    // 首屏数据可能晚于脚本注入，分两次主动索要
    setTimeout(() => { try { window.postMessage({ __dyReq: 'ssr' }, '*'); } catch (e) {} }, 600);
    setTimeout(() => { try { window.postMessage({ __dyReq: 'ssr' }, '*'); } catch (e) {} }, 2500);
  }

  function dyDiagnose() {
    const out = [];
    out.push('页面: ' + location.href.slice(0, 120));
    out.push('抖音域名: ' + (IS_DOUYIN ? '是' : '否（本模块仅抖音生效）'));
    out.push('主世界 hook 回传: ' + (dyHookAlive ? '是' : '否') + '（接口响应 ' + dyApiBodies + ' 条）');
    out.push('内嵌数据读取: ' + dySsrBodies + ' 份');
    out.push('已采集视频: ' + dyVideos.size + ' 条');
    if (dyHookUrls.length) out.push('接口样本: ' + dyHookUrls.slice(0, 6).join('\n  '));
    if (dyMediaHosts.size) out.push('媒体域名: ' + Array.from(dyMediaHosts.entries()).map(([h, n]) => h + '×' + n).join('，'));
    const vids = document.querySelectorAll('video');
    out.push('video 元素: ' + vids.length);
    const withThumb = dyList().filter((v) => v.thumb).length;
    const withTitle = dyList().filter((v) => v.alt).length;
    out.push('含封面/标题: ' + withThumb + ' / ' + withTitle);
    if (!dyVideos.size) out.push('建议: 先滚动或点开作品让页面发出请求，再点"刷新"重新采集');
    return out.join('\n');
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (!msg || typeof msg.type !== 'string') return;
    if (msg.type === 'EXTRACT_DOUYIN_VIDEOS') {
      try {
        if (!IS_DOUYIN) {
          sendResponse({ success: false, error: '当前页面不是抖音（douyin.com）' });
          return;
        }
        dyScanRounds++;
        dyReadInlineScripts();
        try { window.postMessage({ __dyReq: 'ssr' }, '*'); } catch (e) {}
        // 给主世界回传一点时间（hook 响应是异步的）
        setTimeout(() => {
          sendResponse({ success: true, videos: dyList() });
        }, 500);
      } catch (e) {
        sendResponse({ success: false, error: String(e) });
      }
      return true;
    }
    if (msg.type === 'START_DOUYIN_HOOK') {
      dySetup();
      sendResponse({ success: true, alive: dyHookAlive });
      return;
    }
    if (msg.type === 'DIAG_DOUYIN') {
      try { sendResponse({ success: true, diag: dyDiagnose() }); }
      catch (e) { sendResponse({ success: false, error: String(e) }); }
      return;
    }
    // 让页面自己取视频字节（跨域 CDN 无 Referer 会 403，而 Referer 只有页面发得出来）
    if (msg.type === 'FETCH_VIDEO_VIA_PAGE') {
      dyFetchViaPage(msg.url, msg.timeout || 120000, msg.filename || '', msg.max || 0)
        .then((r) => sendResponse(r))
        .catch((e) => sendResponse({ success: false, error: String((e && e.message) || e) }));
      return true;
    }
  });

  // 主世界取字节 → postMessage 回传 ArrayBuffer → 这里转 base64
  // （扩展消息是 JSON 序列化，ArrayBuffer 会被丢成空对象，必须转字符串）
  function dyFetchViaPage(url, timeout, filename, max) {
    return new Promise((resolve, reject) => {
      const id = 'v' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
      let done = false;
      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        window.removeEventListener('message', onMsg);
        reject(new Error('页面内取视频超时'));
      }, timeout);

      function onMsg(ev) {
        if (ev.source !== window) return;
        const d = ev.data;
        if (!d || d.__dyFetch !== 'res' || d.id !== id) return;
        if (done) return;
        done = true;
        clearTimeout(timer);
        window.removeEventListener('message', onMsg);
        if (!d.ok) {
          const why = d.status ? ('HTTP ' + d.status) : (d.error || '未知错误');
          reject(new Error('页面内取视频失败：' + why));
          return;
        }
        // 超大文件走页面内直下，不经过消息通道
        if (d.direct) {
          resolve({ success: true, direct: true, size: d.size || 0, filename: d.filename || '' });
          return;
        }
        const buf = d.buffer;
        if (!buf || !buf.byteLength) { reject(new Error('页面内取到空响应')); return; }
        resolve({ success: true, base64: dyBufToBase64(buf), size: buf.byteLength });
      }

      window.addEventListener('message', onMsg);
      try { window.postMessage({ __dyFetch: 'req', id, url, filename, max }, '*'); }
      catch (e) { clearTimeout(timer); window.removeEventListener('message', onMsg); reject(e); }
    });
  }

  // 分块转 base64，避免大数组展开导致栈溢出
  function dyBufToBase64(buf) {
    const bytes = new Uint8Array(buf);
    const CHUNK = 0x8000;
    let bin = '';
    for (let i = 0; i < bytes.length; i += CHUNK) {
      bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
    }
    return btoa(bin);
  }

  // 抖页面加载即准备（不依赖弹窗打开）
  if (IS_DOUYIN) {
    try { dySetup(); } catch (e) { /* ignore */ }
  }
})();

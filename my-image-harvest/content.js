// ============================================
// content.js — 网页图片扫描（内容脚本）
// 核心技术参考 MIT 开源项目 image-harvest 的提取管线
// 含：可见性判定、实时监控（无限滚动页面自动补抓新图）
// ============================================

(() => {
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
})();

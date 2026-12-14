// ============================================
// naming-utils.js — 下载命名/路径清洗（纯函数，可单测）
// UMD：浏览器（popup）挂 NamingUtils，node（单测）走 module.exports
// 覆盖：Windows 非法字符、保留设备名（CON/PRN/AUX/NUL/COM1-9/LPT1-9）、
//       控制字符、首尾点/空格、长度截断；路径逐段清洗
// ============================================
(function (global) {
  'use strict';

  var ILLEGAL = /[\\/:*?"<>|\x00-\x1f]/g;
  var RESERVED = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/;

  // 清洗单个文件/目录段：非法字符→_，去首尾点/空格，保留名前缀 _，截断
  function sanitizeSegment(seg, maxLen) {
    var s = String(seg == null ? '' : seg)
      .replace(ILLEGAL, '_')
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/^\.+|\.+$/g, '');
    if (!s) return '';
    var base = s.split('.')[0].toUpperCase();
    if (RESERVED.test(base)) s = '_' + s;
    return s.slice(0, maxLen || 180);
  }

  // 清洗完整文件名（含扩展名场景），空结果回退 fallback
  function sanitizeFilename(name, fallback, maxLen) {
    return sanitizeSegment(name, maxLen) || fallback || 'image';
  }

  // 清洗子目录路径：按 / 分段逐段清洗，空段丢弃
  function sanitizeDir(dir) {
    return String(dir || '')
      .replace(ILLEGAL, '/')
      .split('/')
      .map(function (seg) { return sanitizeSegment(seg, 60); })
      .filter(Boolean)
      .join('/');
  }

  // 剥掉 Chrome uniquify 追加的 " (N)" 后缀：name (1).zip → name.zip
  function stripUniquify(path) {
    return String(path || '').replace(/ \(\d+\)(\.[^/]*)$/, '$1');
  }

  var api = { sanitizeSegment: sanitizeSegment, sanitizeFilename: sanitizeFilename, sanitizeDir: sanitizeDir, stripUniquify: stripUniquify };

  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else global.NamingUtils = api;
})(typeof window !== 'undefined' ? window : globalThis);

/* HUHU.TO website module for TizenBrew.
 * - TV Back / Xbox Guide closes TizenBrew and returns to the Tizen TV home screen.
 * - Page fetch, XHR and media requests go through the laptop VPN relay
 *   (wireproxy -> FastestVPN). The relay address can be changed with
 *   window.__twRelayBase before this script runs.
 */
(function () {
  'use strict';

  var w = window;
  var RELAY = String((w && w.__twRelayBase) || 'http://192.168.0.221:9180').replace(/\/+$/, '');
  var onRelayPage = false;
  try { onRelayPage = (location.origin === new URL(RELAY).origin); } catch (e) {}
  var path = '';
  try { path = String(location.pathname || ''); } catch (e) {}

  // TizenBrew also injects this script into its own local UI page. When we
  // come back from HUHU.TO, close TizenBrew so the TV shows its home screen.
  if (path.indexOf('/tizenbrew-ui/dist/index.html') !== -1) {
    try { if (w.top !== w) return; } catch (e) { return; }
    var exitTizenBrew = function () {
      try {
        if (w.tizen && w.tizen.application && w.tizen.application.getCurrentApplication) {
          w.tizen.application.getCurrentApplication().exit();
          return true;
        }
      } catch (e) {}
      return false;
    };
    if (exitTizenBrew()) return;
    var tries = 0;
    var timer = setInterval(function () {
      tries++;
      if (exitTizenBrew() || tries >= 30) clearInterval(timer);
    }, 100);
    return;
  }

  var host = '';
  try { host = String(location.hostname || '').toLowerCase(); } catch (e) {}
  if (host !== 'huhu.to' && host !== 'www.huhu.to' && !onRelayPage) return;
  try { if (w.top !== w) return; } catch (e) { return; }
  if (w.__twHuhuModuleLoaded) return;
  w.__twHuhuModuleLoaded = true;

  /* ---------------------------------------------------------------- */
  /* TV keyboard for text boxes (our own on-screen keyboard)           */
  /* ---------------------------------------------------------------- */

  // The TV keyboard does not open for this site. So the module has its own
  // on-screen keyboard. Press OK on a text box to open it. Use the arrows to
  // move and OK to type. Back closes it.
  function editableField(el) {
    try {
      if (!el || !el.tagName) return null;
      var tag = String(el.tagName).toUpperCase();
      if (tag !== 'INPUT' && tag !== 'TEXTAREA') return null;
      if (tag === 'INPUT' && String(el.type || '').toLowerCase() === 'range') return null;
      return el;
    } catch (e) { return null; }
  }

  var KB_ROWS = [
    ['1', '2', '3', '4', '5', '6', '7', '8', '9', '0'],
    ['q', 'w', 'e', 'r', 't', 'y', 'u', 'i', 'o', 'p'],
    ['a', 's', 'd', 'f', 'g', 'h', 'j', 'k', 'l'],
    ['{shift}', 'z', 'x', 'c', 'v', 'b', 'n', 'm', '{del}'],
    ['{space}', '{clear}', '{cancel}', '{done}']
  ];
  var KB_LABEL = {
    '{shift}': 'SHIFT', '{del}': 'DEL', '{space}': 'SPACE',
    '{clear}': 'CLEAR', '{cancel}': 'CANCEL', '{done}': 'DONE'
  };
  var kb = { open: false, el: null, text: '', shift: false, r: 1, c: 0, root: null, cells: [], preview: null };

  function buildKb() {
    if (kb.root) return;
    var root = document.createElement('div');
    root.id = 'twKb';
    root.style.cssText = 'position:fixed;left:0;right:0;bottom:0;z-index:2147483647;background:rgba(8,10,14,.97);padding:16px 22px 20px;box-sizing:border-box;display:none;flex-direction:column;gap:10px;font-family:sans-serif;color:#fff;';
    var top = document.createElement('div');
    top.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:16px;';
    var prev = document.createElement('div');
    prev.style.cssText = 'flex:1;font-size:30px;line-height:1.3;padding:8px 14px;background:#1c2230;border-radius:8px;white-space:pre;overflow:hidden;min-height:22px;';
    var hint = document.createElement('div');
    hint.style.cssText = 'font-size:19px;color:#9aa4b5;white-space:nowrap;';
    hint.textContent = 'Arrows: move   OK: type   Back: close';
    top.appendChild(prev);
    top.appendChild(hint);
    root.appendChild(top);
    kb.cells = [];
    for (var r = 0; r < KB_ROWS.length; r++) {
      var rowEl = document.createElement('div');
      rowEl.style.cssText = 'display:flex;gap:8px;';
      var rowCells = [];
      for (var c = 0; c < KB_ROWS[r].length; c++) {
        var key = KB_ROWS[r][c];
        var cell = document.createElement('div');
        cell.style.cssText = 'flex:1 1 0;height:8.2vh;min-height:60px;display:flex;align-items:center;justify-content:center;border-radius:10px;font-size:3.2vh;font-weight:600;background:#2a3142;';
        cell.textContent = KB_LABEL[key] || key;
        rowEl.appendChild(cell);
        rowCells.push({ el: cell, key: key });
      }
      kb.cells.push(rowCells);
      root.appendChild(rowEl);
    }
    kb.root = root;
    kb.preview = prev;
    try { document.body.appendChild(root); } catch (e) {}
  }

  function kbRefresh() {
    if (!kb.root) return;
    for (var r = 0; r < kb.cells.length; r++) {
      for (var c = 0; c < kb.cells[r].length; c++) {
        var cell = kb.cells[r][c];
        var key = cell.key;
        var bg = '#2a3142';
        if (key === '{done}') bg = '#17803d';
        else if (key === '{cancel}') bg = '#7a1f1f';
        else if (key === '{shift}') bg = kb.shift ? '#c77700' : '#4a3a1a';
        if (r === kb.r && c === kb.c) bg = '#0a84ff';
        cell.el.style.background = bg;
        cell.el.style.outline = (r === kb.r && c === kb.c) ? '4px solid #fff' : 'none';
        if (key === '{shift}') cell.el.textContent = kb.shift ? 'shift' : 'SHIFT';
      }
    }
    if (kb.preview) kb.preview.textContent = kb.text + '|';
  }

  function kbSetValue(v) {
    var el = kb.el;
    kb.text = String(v);
    if (!el) { kbRefresh(); return; }
    try { if (el.hasAttribute('readonly')) el.removeAttribute('readonly'); } catch (e) {}
    try {
      var proto = Object.getPrototypeOf(el), desc = null;
      while (proto && !desc) {
        desc = Object.getOwnPropertyDescriptor(proto, 'value');
        if (!desc) proto = Object.getPrototypeOf(proto);
      }
      if (desc && desc.set) desc.set.call(el, kb.text); else el.value = kb.text;
    } catch (e) { try { el.value = kb.text; } catch (e2) {} }
    try { el.dispatchEvent(new Event('input', { bubbles: true })); } catch (e) {}
    kbRefresh();
  }

  function kbOpen(el) {
    if (!document.body) return;
    kb.el = el;
    kb.text = String(el.value || '');
    kb.shift = false;
    kb.r = 1; kb.c = 0;
    try { if (el.hasAttribute('readonly')) el.removeAttribute('readonly'); } catch (e) {}
    try { el.classList.add('input-active'); } catch (e) {}
    buildKb();
    if (kb.root) kb.root.style.display = 'flex';
    kb.open = true;
    kbRefresh();
  }

  function kbSubmit() {
    var el = kb.el;
    if (!el) return;
    try {
      el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true }));
      el.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true }));
    } catch (e) {}
  }

  function kbClose(submit) {
    var el = kb.el;
    kb.open = false;
    if (kb.root) kb.root.style.display = 'none';
    if (submit && el) setTimeout(kbSubmit, 60);
    kb.el = null;
    kb.text = '';
  }

  function kbPress(key) {
    if (key === '{shift}') { kb.shift = !kb.shift; kbRefresh(); return; }
    if (key === '{del}') { kbSetValue(kb.text.slice(0, -1)); return; }
    if (key === '{clear}') { kbSetValue(''); return; }
    if (key === '{space}') { kbSetValue(kb.text + ' '); return; }
    if (key === '{cancel}') { kbClose(false); return; }
    if (key === '{done}') { kbClose(true); return; }
    if (kb.text.length >= 60) return;
    var ch = kb.shift ? key.toUpperCase() : key;
    if (kb.shift) { kb.shift = false; kbRefresh(); }
    kbSetValue(kb.text + ch);
  }

  function kbHandle(e) {
    var kc = e.keyCode || e.which || 0;
    var key = String(e.key || '');
    if (kc === 37 || key === 'ArrowLeft') { if (kb.c > 0) kb.c--; kbRefresh(); return; }
    if (kc === 39 || key === 'ArrowRight') { if (kb.c < KB_ROWS[kb.r].length - 1) kb.c++; kbRefresh(); return; }
    if (kc === 38 || key === 'ArrowUp') {
      if (kb.r > 0) { kb.r--; if (kb.c > KB_ROWS[kb.r].length - 1) kb.c = KB_ROWS[kb.r].length - 1; }
      kbRefresh(); return;
    }
    if (kc === 40 || key === 'ArrowDown') {
      if (kb.r < KB_ROWS.length - 1) { kb.r++; if (kb.c > KB_ROWS[kb.r].length - 1) kb.c = KB_ROWS[kb.r].length - 1; }
      kbRefresh(); return;
    }
    if (kc === 13 || key === 'Enter') { kbPress(KB_ROWS[kb.r][kb.c]); return; }
    if (kc === 10009 || kc === 10182 || kc === 461 || kc === 27 || kc === 65385 || key === 'GoBack' || key === 'BrowserBack' || key === 'XF86Back' || key === 'Escape') { kbClose(false); return; }
  }

  function onTvTextKey(e) {
    try {
      if (!e || e.isTrusted === false) return;
      if (kb.open) {
        try { e.preventDefault(); } catch (e2) {}
        try { e.stopImmediatePropagation(); } catch (e2) {}
        kbHandle(e);
        return;
      }
      var kc = e.keyCode || e.which || 0;
      if (kc === 65376 || kc === 65385) return; // old TV keyboard keys
      if (!(kc === 13 || e.key === 'Enter')) return;
      var el = editableField(e.target) || editableField(document.activeElement);
      if (!el) return;
      try { e.preventDefault(); } catch (e2) {}
      try { e.stopImmediatePropagation(); } catch (e2) {}
      kbOpen(el);
    } catch (e3) {}
  }
  try { w.addEventListener('keydown', onTvTextKey, true); } catch (e) {}

  /* ---------------------------------------------------------------- */
  /* VPN relay routing (laptop relay on the local network)             */
  /* ---------------------------------------------------------------- */

  var nativeFetch = w.fetch ? w.fetch.bind(w) : null;
  var nativeXHR = w.XMLHttpRequest || null;

  function absUrl(u) {
    try {
      if (typeof u !== 'string') return '';
      var s = u.trim();
      if (!s || /^(data|blob|about|javascript|file):/i.test(s)) return '';
      var base = location.href;
      if (onRelayPage) {
        base = 'https://huhu.to' + (location.pathname || '/') + (location.search || '');
      }
      return new URL(s, base).href;
    } catch (e) {
      return '';
    }
  }

  function isRelay(u) {
    return u === RELAY || u.indexOf(RELAY + '/') === 0;
  }

  function collectHeaders(h) {
    var out = {};
    if (!h) return out;
    try {
      if (typeof Headers !== 'undefined' && h instanceof Headers) {
        h.forEach(function (v, k) { out[k] = v; });
      } else if (Object.prototype.toString.call(h) === '[object Array]') {
        for (var i = 0; i < h.length; i++) {
          if (h[i] && h[i].length >= 2) out[String(h[i][0])] = String(h[i][1]);
        }
      } else if (typeof h === 'object') {
        for (var k in h) {
          if (Object.prototype.hasOwnProperty.call(h, k) && h[k] !== undefined && h[k] !== null) {
            out[k] = String(h[k]);
          }
        }
      }
    } catch (e) {}
    return out;
  }

  function splitContentType(headers) {
    var ct = null;
    try {
      for (var k in headers) {
        if (!Object.prototype.hasOwnProperty.call(headers, k)) continue;
        if (String(k).toLowerCase() === 'content-type') {
          ct = headers[k];
          delete headers[k];
        }
      }
    } catch (e) {}
    return ct;
  }

  function proxyUrl(method, abs, headers) {
    var h = '';
    try {
      for (var k in headers) {
        if (Object.prototype.hasOwnProperty.call(headers, k)) {
          h = '&h=' + encodeURIComponent(JSON.stringify(headers));
          break;
        }
      }
    } catch (e) {}
    var base = method === 'GET' ? '/stream' : '/fetch';
    return RELAY + base + '?url=' + encodeURIComponent(abs) + h;
  }

  if (nativeFetch) {
    try {
      w.fetch = function (input, init) {
        try {
          var rawUrl = (typeof input === 'string') ? input : (input && typeof input.url === 'string' ? input.url : '');
          var abs = absUrl(rawUrl);
          if (!abs || !/^https?:/i.test(abs) || isRelay(abs)) return nativeFetch(input, init);
          init = init || {};
          var method = String(init.method || (input && typeof input !== 'string' && input.method) || 'GET').toUpperCase();
          var headers = collectHeaders(init.headers || (input && typeof input !== 'string' ? input.headers : null));
          var ct = splitContentType(headers);
          var target = proxyUrl(method, abs, headers);
          if (method === 'GET' || method === 'HEAD') {
            var getOpts = { method: method, credentials: 'omit' };
            if (init.signal) getOpts.signal = init.signal;
            return nativeFetch(target, getOpts);
          }
          var opts = { method: method, credentials: 'omit' };
          if (init.body !== undefined && init.body !== null) opts.body = init.body;
          if (init.signal) opts.signal = init.signal;
          if (ct) opts.headers = { 'Content-Type': ct };
          return nativeFetch(target, opts);
        } catch (e) {
          return nativeFetch(input, init);
        }
      };
    } catch (e) {}
  }

  if (nativeXHR) {
    try {
      var proto = nativeXHR.prototype;
      var nOpen = proto.open;
      var nSend = proto.send;
      var nSetHeader = proto.setRequestHeader;
      proto.open = function (method, url, async, user, pass) {
        try {
          this.__twXhr = {
            method: String(method || 'GET').toUpperCase(),
            url: String(url || ''),
            async: async !== false,
            user: user,
            pass: pass,
            headers: {}
          };
        } catch (e) {}
        return nOpen.apply(this, arguments);
      };
      proto.setRequestHeader = function (name, value) {
        try {
          if (this.__twXhr) {
            this.__twXhr.headers[String(name)] = String(value);
            return;
          }
        } catch (e) {}
        return nSetHeader.apply(this, arguments);
      };
      proto.send = function (body) {
        try {
          var s = this.__twXhr;
          if (s) {
            var abs = absUrl(s.url);
            if (abs && /^https?:/i.test(abs) && !isRelay(abs)) {
              var headers = s.headers;
              var ct = splitContentType(headers);
              var target = proxyUrl(s.method, abs, headers);
              nOpen.call(this, s.method, target, s.async, s.user, s.pass);
              if (ct && s.method !== 'GET') nSetHeader.call(this, 'Content-Type', ct);
              return nSend.call(this, body);
            }
          }
        } catch (e) {}
        return nSend.apply(this, arguments);
      };
    } catch (e) {}
  }

  function proxyMediaUrl(v) {
    try {
      if (typeof v !== 'string') return v;
      var abs = absUrl(v);
      if (!abs || !/^https?:/i.test(abs) || isRelay(abs)) return v;
      return RELAY + '/stream?url=' + encodeURIComponent(abs);
    } catch (e) {
      return v;
    }
  }

  function wrapSrcCtor(ctor) {
    if (!ctor || !ctor.prototype) return;
    try {
      var d = Object.getOwnPropertyDescriptor(ctor.prototype, 'src');
      if (!d || !d.set) return;
      Object.defineProperty(ctor.prototype, 'src', {
        configurable: true,
        enumerable: d.enumerable,
        get: function () {
          return d.get.call(this);
        },
        set: function (v) {
          try {
            this.__twOrigSrc = v;
            v = proxyMediaUrl(v);
          } catch (e) {}
          return d.set.call(this, v);
        }
      });
    } catch (e) {}
  }
  wrapSrcCtor(w.HTMLMediaElement);
  wrapSrcCtor(w.HTMLSourceElement);

  try {
    var nSetAttr = Element.prototype.setAttribute;
    Element.prototype.setAttribute = function (name, value) {
      try {
        if (String(name).toLowerCase() === 'src' && this && this.tagName && /^(VIDEO|AUDIO|SOURCE)$/i.test(this.tagName)) {
          this.__twOrigSrc = value;
          value = proxyMediaUrl(value);
        }
      } catch (e) {}
      return nSetAttr.call(this, name, value);
    };
  } catch (e) {}

  // Small status badge so you can see if the VPN path is active on the TV.
  // Show it for 5 seconds when the state changes, then hide it. It comes back
  // only when the state changes again (VPN off, relay offline, VPN on again).
  var BADGE_SHOW_MS = 5000;
  var badgeHideTimer = 0;
  var lastBadgeState = '';

  function showBadge(text, ok) {
    try {
      if (!document.body) return false;
      var el = document.getElementById('twVpnBadge');
      if (!el) {
        el = document.createElement('div');
        el.id = 'twVpnBadge';
        el.setAttribute('style', 'position:fixed;right:12px;bottom:12px;z-index:2147483647;padding:4px 10px;border-radius:6px;font:13px/1.4 sans-serif;color:#fff;opacity:.85;pointer-events:none;');
        document.body.appendChild(el);
      }
      el.style.background = ok ? '#17803d' : '#a11a1a';
      el.textContent = text;
      el.style.display = 'block';
      if (badgeHideTimer) clearTimeout(badgeHideTimer);
      badgeHideTimer = setTimeout(function () {
        badgeHideTimer = 0;
        try {
          var b = document.getElementById('twVpnBadge');
          if (b) b.style.display = 'none';
        } catch (e) {}
      }, BADGE_SHOW_MS);
      return true;
    } catch (e) {
      return false;
    }
  }

  function pollStatus() {
    if (!nativeFetch) return;
    nativeFetch(RELAY + '/status', { credentials: 'omit' }).then(function (r) {
      return r.json();
    }).then(function (s) {
      var state, text, ok;
      if (s && s.vpn && s.ready) { state = 'on'; text = 'VPN ON'; ok = true; }
      else if (s && s.vpn) { state = 'starting'; text = 'VPN STARTING...'; ok = false; }
      else { state = 'off'; text = 'VPN OFF'; ok = false; }
      if (state !== lastBadgeState && showBadge(text, ok)) lastBadgeState = state;
    }).catch(function () {
      var state = 'offline';
      if (state !== lastBadgeState && showBadge('VPN RELAY OFFLINE', false)) lastBadgeState = state;
    });
  }
  function startBadge() {
    pollStatus();
    setInterval(pollStatus, 5000);
  }
  try {
    if (document.body) startBadge();
    else document.addEventListener('DOMContentLoaded', startBadge);
  } catch (e) {}

  /* ---------------------------------------------------------------- */
  /* Exit to Tizen TV home screen (Back key / Xbox Guide)              */
  /* ---------------------------------------------------------------- */

  var LEAVING_KEY = '__twHuhuLeaving';
  var leaving = false;
  var pollTimer = null;
  var rafId = 0;

  function tryTizenExit() {
    try {
      if (w.tizen && w.tizen.application && w.tizen.application.getCurrentApplication) {
        w.tizen.application.getCurrentApplication().exit();
        return true;
      }
    } catch (e) {}
    return false;
  }

  function stopInput() {
    try { if (pollTimer) clearInterval(pollTimer); } catch (e) {}
    try { if (rafId) cancelAnimationFrame(rafId); } catch (e) {}
    pollTimer = null;
    rafId = 0;
  }

  function stepBack(tries) {
    if (tries > 60) return;
    try { history.back(); } catch (e) {}
    setTimeout(function () { stepBack(tries + 1); }, 120);
  }

  function leaveSite() {
    if (leaving) return;
    leaving = true;
    stopInput();
    try { sessionStorage.setItem(LEAVING_KEY, String(Date.now())); } catch (e) {}
    // Tizen APIs are usually not available on huhu.to. If they are, close
    // TizenBrew at once. Otherwise walk back to the TizenBrew UI page, where
    // this same script closes TizenBrew to the TV home screen.
    if (tryTizenExit()) return;
    stepBack(0);
  }

  // If a new huhu.to page loaded while we are already leaving, keep going.
  try {
    var started = parseInt(sessionStorage.getItem(LEAVING_KEY) || '0', 10);
    if (started && (Date.now() - started) < 8000) {
      leaveSite();
      return;
    }
    if (started) sessionStorage.removeItem(LEAVING_KEY);
  } catch (e) {}

  function isBackKey(e) {
    var k = e.keyCode || e.which || 0;
    if (k === 10009 || k === 10182 || k === 461) return true;
    var key = String(e.key || '');
    return key === 'GoBack' || key === 'BrowserBack' || key === 'XF86Back';
  }

  function onKey(e) {
    if (!isBackKey(e)) return;
    try { e.preventDefault(); } catch (err) {}
    try { e.stopPropagation(); } catch (err) {}
    try { if (e.stopImmediatePropagation) e.stopImmediatePropagation(); } catch (err) {}
    if (e.type === 'keydown') leaveSite();
  }
  w.addEventListener('keydown', onKey, true);
  w.addEventListener('keyup', onKey, true);

  function onHwKey(e) {
    var name = e && e.keyName ? String(e.keyName).toLowerCase() : '';
    if (name !== 'back' && name !== 'exit') return;
    try { e.preventDefault(); } catch (err) {}
    leaveSite();
  }
  try { w.addEventListener('tizenhwkey', onHwKey, true); } catch (e) {}
  try { document.addEventListener('tizenhwkey', onHwKey, true); } catch (e) {}

  // Xbox Guide button through the Gamepad API (standard mapping index 16).
  // Poll every frame and with a short timer so a quick press is not missed.
  var guideDown = {};
  function scanGamepads() {
    if (leaving) return;
    try {
      var pads = navigator.getGamepads ? navigator.getGamepads() : [];
      for (var i = 0; i < pads.length; i++) {
        var pad = pads[i];
        if (!pad || !pad.buttons) continue;
        var b = pad.buttons.length > 16 ? pad.buttons[16] : null;
        var pressed = !!(b && (b.pressed || (typeof b.value === 'number' && b.value > 0.5)));
        var id = String(pad.index);
        if (pressed && !guideDown[id]) {
          guideDown[id] = true;
          leaveSite();
          return;
        }
        if (!pressed && guideDown[id]) guideDown[id] = false;
      }
    } catch (e) {}
  }
  function scanFrame() {
    if (leaving) return;
    scanGamepads();
    if (!leaving) {
      try { rafId = requestAnimationFrame(scanFrame); } catch (e) {}
    }
  }
  try { w.addEventListener('gamepadconnected', scanGamepads, false); } catch (e) {}
  try { rafId = requestAnimationFrame(scanFrame); } catch (e) {}
  pollTimer = setInterval(scanGamepads, 50);
})();

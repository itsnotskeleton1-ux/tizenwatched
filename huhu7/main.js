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
  /* TV keyboard for text boxes                                        */
  /* ---------------------------------------------------------------- */

  // On a TV, the on-screen keyboard opens only on a real OK press on an
  // editable box. The site marks its TV text boxes as read-only and blocks OK,
  // then refocuses the box with script. So the keyboard never opens.
  // Fix: on the first OK, make the box editable and let the OK key go to the TV.
  function editableField(el) {
    try {
      if (!el || !el.tagName) return null;
      var tag = String(el.tagName).toUpperCase();
      if (tag !== 'INPUT' && tag !== 'TEXTAREA') return null;
      if (tag === 'INPUT' && String(el.type || '').toLowerCase() === 'range') return null;
      return el;
    } catch (e) { return null; }
  }
  function onTvTextKey(e) {
    try {
      if (!e || e.isTrusted === false) return;
      var kc = e.keyCode || e.which || 0;
      if (kc === 65376 || kc === 65385) return; // TV keyboard Done / Cancel
      if (!(kc === 13 || e.key === 'Enter')) return;
      var el = editableField(e.target) || editableField(document.activeElement);
      if (!el) return;
      // Already typing: let the site submit / exit.
      if (el.__twTvTyping === true && !el.hasAttribute('readonly')) return;
      if (el.hasAttribute('readonly')) el.removeAttribute('readonly');
      try { el.classList.add('input-active'); } catch (e2) {}
      try { e.stopImmediatePropagation(); } catch (e2) {}
      // Samsung Tizen opens its TV keyboard only when an editable box gets focus
      // from a real user action. A focus set by script does not open it, and the
      // box was focused while still read-only. So blur and focus again here,
      // inside the real OK press.
      el.__twTvBlurring = true;
      try { el.blur(); } catch (e2) {}
      el.__twTvBlurring = false;
      el.__twTvTyping = true;
      try { el.focus({ preventScroll: true }); } catch (e2) { try { el.focus(); } catch (e3) {} }
      try {
        var len = String(el.value || '').length;
        if (typeof el.setSelectionRange === 'function') el.setSelectionRange(len, len);
      } catch (e2) {}
      // Do not preventDefault: the TV needs the real OK press to open its keyboard.
    } catch (e3) {}
  }
  function onTvTextBlur(e) {
    try {
      var el = editableField(e.target);
      if (!el || el.__twTvBlurring === true) return; // our own blur before focus again
      el.__twTvTyping = false;
    } catch (e2) {}
  }
  try { w.addEventListener('keydown', onTvTextKey, true); } catch (e) {}
  try { w.addEventListener('focusout', onTvTextBlur, true); } catch (e) {}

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

/*
 * Tizen Watched - UI, navigation and player.
 * ES5 only: runs on old Tizen (Chromium 47+) and in desktop Chrome.
 */
(function () {
  'use strict';

  var M = window.MediaURL;
  var STORAGE_KEY = 'tizenwatched.v1';
  var APP_VERSION = '0.1.3';

  // Block WebRTC so the page cannot make direct peer connections (leak guard).
  try {
    window.RTCPeerConnection = undefined;
    window.webkitRTCPeerConnection = undefined;
    window.RTCDataChannel = undefined;
    window.RTCSessionDescription = undefined;
    window.RTCIceCandidate = undefined;
  } catch (e) {}

  var state = {
    addons: [],
    settings: { language: 'en', region: 'US', signature: '', developerMode: false, relay: false, relayUrl: 'http://127.0.0.1:9180' }
  };

  var ui = {
    tab: 'home',
    stack: [],
    focusEl: null,
    modalOpen: false,
    modalPrevKey: null,
    autoFocusRowPending: false,
    homeCache: {},
    homeSections: null,
    homeDirty: true,
    rowMap: {},
    toastTimer: null
  };

  var player = {
    open: false,
    closing: false,
    mode: null,
    av: null,
    hls: null,
    url: '',
    title: '',
    headers: {},
    subtitles: [],
    subIndex: -1,
    position: 0,
    duration: 0,
    paused: false,
    buffering: false,
    ended: false,
    error: null,
    hudVisible: true,
    hudTimer: null,
    tickTimer: null,
    returnKey: null,
    desc: null,
    subItem: null,
    source: null
  };

  var els = {};
  var hlsCallbacks = null;

  /* ================================================================ */
  /* Helpers                                                          */
  /* ================================================================ */

  function $(id) { return document.getElementById(id); }
  function toArray(v) { return v === undefined || v === null ? [] : (Object.prototype.toString.call(v) === '[object Array]' ? v : [v]); }
  function extend(target) {
    for (var i = 1; i < arguments.length; i++) {
      var src = arguments[i];
      if (!src) continue;
      for (var k in src) {
        if (Object.prototype.hasOwnProperty.call(src, k)) target[k] = src[k];
      }
    }
    return target;
  }
  function esc(s) {
    return String(s === undefined || s === null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }
  function escAttr(s) { return esc(s); }
  function pad2(n) { n = String(n); return n.length < 2 ? '0' + n : n; }
  function fmtTime(sec) {
    sec = Math.max(0, Math.floor(sec || 0));
    var h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
    return (h > 0 ? h + ':' + pad2(m) : pad2(m)) + ':' + pad2(s);
  }
  function fmtRuntime(ms) {
    if (!ms) return '';
    var min = Math.round(ms / 60000);
    if (min < 60) return min + ' min';
    return Math.floor(min / 60) + 'h ' + (min % 60) + 'm';
  }
  function parseQuery() {
    var out = {};
    var q = String(window.location.search || '').replace(/^\?/, '');
    if (!q) return out;
    q.split('&').forEach(function (part) {
      var idx = part.indexOf('=');
      var k = idx === -1 ? part : part.slice(0, idx);
      var v = idx === -1 ? '' : part.slice(idx + 1);
      try { out[decodeURIComponent(k)] = decodeURIComponent(v.replace(/\+/g, ' ')); } catch (e) {}
    });
    return out;
  }
  function showToast(msg) {
    var t = $('toast');
    if (!t) return;
    t.textContent = msg;
    t.classList.remove('hidden');
    if (ui.toastTimer) clearTimeout(ui.toastTimer);
    ui.toastTimer = setTimeout(function () { t.classList.add('hidden'); }, 3200);
  }
  function trName(text) { return M.selectTranslation(text, state.settings.language); }

  /* ---- Relay / VPN helpers ---- */
  function relayEnabled() { return !!state.settings.relay; }
  function relayBase() { return String(state.settings.relayUrl || 'http://127.0.0.1:9180').replace(/\/+$/, ''); }
  function isHttpUrl(u) { return /^https?:\/\//i.test(String(u || '')); }
  function relayStreamUrl(url, headers) {
    if (!relayEnabled() || !isHttpUrl(url)) return url;
    var h = headers && Object.keys(headers).length ? '&h=' + encodeURIComponent(JSON.stringify(headers)) : '';
    return relayBase() + '/stream?url=' + encodeURIComponent(url) + h;
  }
  function relayFetchUrl(url, headers) {
    if (!relayEnabled() || !isHttpUrl(url)) return url;
    var h = headers && Object.keys(headers).length ? '&h=' + encodeURIComponent(JSON.stringify(headers)) : '';
    return relayBase() + '/fetch?url=' + encodeURIComponent(url) + h;
  }
  function proxyImage(url) {
    if (!relayEnabled() || !isHttpUrl(url)) return url;
    return relayBase() + '/fetch?url=' + encodeURIComponent(url);
  }
  function isLoopbackUrl(u) {
    var m = /^https?:\/\/(\[[^\]]+\]|[^\/:?#]+)/i.exec(String(u || ''));
    if (!m) return false;
    var h = m[1].toLowerCase();
    if (h === 'localhost' || /\.localhost$/.test(h)) return true;
    return h === '[::1]' || /^127\./.test(h);
  }
  function isPrivateUrl(u) {
    var m = /^https?:\/\/(\[[^\]]+\]|[^\/:?#]+)/i.exec(String(u || ''));
    if (!m) return false;
    var h = m[1].toLowerCase();
    if (h.charAt(0) === '[') return true;
    var ip = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
    if (!ip) return false;
    var a = parseInt(ip[1], 10), b = parseInt(ip[2], 10);
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 192 && b === 168) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 169 && b === 254) return true;
    return false;
  }
  function fetchViaRelay(url, opts) {
    opts = opts || {};
    var srcH = opts.headers || {};
    var hdrs = {}, ct = '';
    for (var k in srcH) {
      if (!Object.prototype.hasOwnProperty.call(srcH, k)) continue;
      var lk = String(k).toLowerCase();
      if (lk === 'content-type') ct = srcH[k];
      else if (lk !== 'host' && lk !== 'content-length' && lk !== 'connection') hdrs[k] = srcH[k];
    }
    var target = relayBase() + '/fetch?url=' + encodeURIComponent(url) +
      (Object.keys(hdrs).length ? '&h=' + encodeURIComponent(JSON.stringify(hdrs)) : '');
    var fopts = { method: opts.method || 'GET' };
    if (ct) fopts.headers = { 'content-type': String(ct) };
    if (opts.body !== undefined) fopts.body = opts.body;
    return fetch(target, fopts).then(function (res) {
      return {
        ok: res.ok, status: res.status, url: url,
        headers: { forEach: function (cb) { try { res.headers.forEach(cb); } catch (e) {} } },
        text: function () { return res.text(); },
        json: function () { return res.json(); }
      };
    });
  }
  function relayFetch(url, opts) {
    if (!isHttpUrl(url) || isLoopbackUrl(url) || isPrivateUrl(url)) return fetch(url, opts);
    return fetchViaRelay(url, opts).catch(function () {
      // Relay service may still be starting when the app opens; retry once.
      return new Promise(function (resolve) { setTimeout(resolve, 800); }).then(function () {
        return fetchViaRelay(url, opts);
      });
    }).catch(function () {
      // VPN on: no direct fallback (kill switch). VPN off: try direct.
      if (relayEnabled()) throw new Error('VPN relay is not reachable at ' + relayBase());
      return fetch(url, opts);
    });
  }
  function isLocalHost(host) {
    var h = String(host || '').toLowerCase();
    if (h.charAt(0) === '[' && h.charAt(h.length - 1) === ']') h = h.slice(1, -1);
    if (h === 'localhost' || /\.localhost$/.test(h)) return true;
    if (h.indexOf(':') !== -1) return h === '::1' || /^f[cd][0-9a-f]{2}:/.test(h) || /^fe80:/.test(h);
    var m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
    if (!m) return false;
    var a = parseInt(m[1], 10), b = parseInt(m[2], 10);
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 192 && b === 168) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 169 && b === 254) return true;
    return false;
  }
  function lanHostsFromAddons() {
    var out = [];
    for (var i = 0; i < state.addons.length; i++) {
      var a = state.addons[i];
      if (!a || a.enabled === false || !a.props) continue;
      var eps = toArray(a.props.endpoints);
      for (var j = 0; j < eps.length; j++) {
        var m = /^https?:\/\/(\[[^\]]+\]|[^\/:?#]+)(?::(\d+))?/i.exec(String(eps[j] || ''));
        if (!m) continue;
        var host = m[1].toLowerCase();
        if (!isLocalHost(host)) continue;
        var port = m[2] || (/^https:/i.test(String(eps[j])) ? '443' : '80');
        var entry = host + ':' + port;
        if (out.indexOf(entry) === -1) out.push(entry);
      }
    }
    return out;
  }
  function syncRelay(vpnOn, showStatus) {
    var statusEl = $('relay-status');
    var cfg = { vpn: !!vpnOn, lanHosts: vpnOn ? lanHostsFromAddons() : [] };
    fetch(relayBase() + '/config', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(cfg) }).then(function (r) {
      return r.json();
    }).then(function (st) {
      if (statusEl && statusEl.parentNode) statusEl.textContent = relayStatusText(st);
      if (showStatus) showToast(st.vpn ? (st.ready ? 'VPN tunnel ready' : 'VPN tunnel is not ready') : 'Relay saved');
    }, function () {
      if (statusEl && statusEl.parentNode) statusEl.textContent = 'Relay not reachable at ' + relayBase();
      if (showStatus) showToast('Relay not reachable.');
    });
  }
  function relayStatusText(st) {
    if (!st) return '';
    if (!st.vpn) return 'Relay is on (VPN off)';
    if (st.ready) return 'VPN tunnel ready';
    return 'VPN offline' + (st.lastError ? ' (' + st.lastError + ')' : '');
  }
  function relayDiagText() {
    return new Promise(function (resolve) {
      var done = false;
      function fin(t) { if (!done) { done = true; resolve(t); } }
      setTimeout(function () { fin('relay: timeout'); }, 3000);
      try {
        fetch(relayBase() + '/status').then(function (r) { return r.json(); }).then(function (st) {
          fin('relay ok, node ' + (st.node || '?') + (st.vpn ? (st.ready ? ', VPN ready' : ', VPN not ready') : ', VPN off'));
        }, function () { fin('relay not reachable'); });
      } catch (e) { fin('relay error'); }
    });
  }
  function isVisible(el) {
    if (!el || !el.getBoundingClientRect) return false;
    var r = el.getBoundingClientRect();
    return r.width > 1 && r.height > 1;
  }
  function overlapGap(a1, a2, b1, b2) {
    if (a2 < b1) return b1 - a2;
    if (b2 < a1) return a1 - b2;
    return 0;
  }

  /* ================================================================ */
  /* Storage                                                          */
  /* ================================================================ */

  function loadState() {
    try {
      var raw = window.localStorage.getItem(STORAGE_KEY);
      if (!raw) return;
      var data = JSON.parse(raw);
      if (data && toArray(data.addons).length !== undefined) {
        state.addons = toArray(data.addons).filter(function (a) { return a && a.props && a.props.id; });
        state.addons.forEach(function (a) { if (a.enabled === undefined) a.enabled = true; });
      }
      if (data && data.settings) {
        extend(state.settings, {
          language: data.settings.language || 'en',
          region: data.settings.region || 'US',
          signature: data.settings.signature || '',
          developerMode: !!data.settings.developerMode,
          relay: !!data.settings.relay,
          relayUrl: data.settings.relayUrl || 'http://127.0.0.1:9180'
        });
      }
    } catch (e) {}
  }
  function saveState() {
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify({ addons: state.addons, settings: state.settings }));
    } catch (e) {}
  }

  /* ================================================================ */
  /* Focus engine                                                     */
  /* ================================================================ */

  function getFocusables(scope) {
    scope = scope || document;
    var nodes = scope.querySelectorAll('.focusable');
    var out = [];
    for (var i = 0; i < nodes.length; i++) {
      var el = nodes[i];
      if (el.disabled) continue;
      if (el.classList.contains('hidden')) continue;
      if (!isVisible(el)) continue;
      out.push(el);
    }
    return out;
  }
  function firstFocusable(scope) {
    var list = getFocusables(scope);
    return list.length ? list[0] : null;
  }
  function findFocusByKey(key) {
    if (!key) return null;
    var nodes = document.querySelectorAll('.focusable');
    for (var i = 0; i < nodes.length; i++) {
      if (nodes[i].getAttribute('data-fkey') === key && isVisible(nodes[i])) return nodes[i];
    }
    return null;
  }
  function activeScope() {
    if (!els.overlay.classList.contains('hidden')) return els.overlay;
    if (player.open) return els.player;
    return document;
  }
  function setFocus(el) {
    if (!el) return;
    var marked = document.querySelectorAll('.focused');
    for (var i = 0; i < marked.length; i++) {
      if (marked[i] !== el) marked[i].classList.remove('focused');
    }
    ui.focusEl = el;
    if (el.classList) el.classList.add('focused');
    if (els.screen && els.screen.contains(el)) ui.autoFocusRowPending = false;
    try { el.scrollIntoView({ block: 'nearest', inline: 'nearest' }); }
    catch (e) { try { el.scrollIntoView(false); } catch (e2) {} }
  }
  function restoreFocus(savedKey) {
    if (savedKey) {
      var el = findFocusByKey(savedKey);
      if (el) { setFocus(el); return; }
    }
    var first = firstFocusable(els.screen);
    if (first) { setFocus(first); return; }
    var tabEl = document.querySelector('.tab.active') || document.querySelector('.tab');
    if (tabEl) setFocus(tabEl);
  }
  function moveFocus(dir) {
    var scope = activeScope();
    var list = getFocusables(scope);
    if (!list.length && scope !== document) list = getFocusables(document);
    if (!list.length) return;
    var cur = ui.focusEl;
    if (!cur || !isVisible(cur) || list.indexOf(cur) === -1) { setFocus(list[0]); return; }
    var r = cur.getBoundingClientRect();
    var cx = r.left + r.width / 2, cy = r.top + r.height / 2;
    var best = null, bestScore = Infinity, bestAligned = null, bestAlignedScore = Infinity;
    for (var i = 0; i < list.length; i++) {
      var el = list[i];
      if (el === cur) continue;
      var q = el.getBoundingClientRect();
      var qx = q.left + q.width / 2, qy = q.top + q.height / 2;
      var dx = qx - cx, dy = qy - cy;
      var score = Infinity, gap = 0;
      if (dir === 'left') {
        if (dx < -3) { gap = overlapGap(r.top, r.bottom, q.top, q.bottom); score = (-dx) + gap * 4; }
      } else if (dir === 'right') {
        if (dx > 3) { gap = overlapGap(r.top, r.bottom, q.top, q.bottom); score = dx + gap * 4; }
      } else if (dir === 'up') {
        if (dy < -3) { gap = overlapGap(r.left, r.right, q.left, q.right); score = (-dy) + gap * 4; }
      } else if (dir === 'down') {
        if (dy > 3) { gap = overlapGap(r.left, r.right, q.left, q.right); score = dy + gap * 4; }
      }
      if (score === Infinity) continue;
      if (score < bestScore) { bestScore = score; best = el; }
      if (gap === 0 && score < bestAlignedScore) { bestAlignedScore = score; bestAligned = el; }
    }
    if (bestAligned) setFocus(bestAligned);
    else if (best) setFocus(best);
  }
  function beginEdit(input) {
    if (!input) return;
    input.classList.add('editing');
    try { input.focus(); } catch (e) {}
  }
  function activateFocus() {
    var scope = activeScope();
    var cur = ui.focusEl;
    if (!cur || !isVisible(cur)) { var f = firstFocusable(scope); if (f) setFocus(f); return; }
    if (cur.tagName === 'INPUT' || cur.tagName === 'TEXTAREA') beginEdit(cur);
    else { try { cur.click(); } catch (e) {} }
  }

  /* ================================================================ */
  /* Modal                                                            */
  /* ================================================================ */

  function openModal(html, bindFn) {
    if (!ui.modalOpen) {
      ui.modalPrevKey = (ui.focusEl && ui.focusEl.getAttribute) ? ui.focusEl.getAttribute('data-fkey') : null;
      ui.modalOpen = true;
    }
    els.overlay.innerHTML = '<div class="modal">' + html + '</div>';
    els.overlay.classList.remove('hidden');
    ui.focusEl = null;
    var modal = els.overlay.querySelector('.modal');
    if (bindFn) bindFn(modal);
    var first = firstFocusable(modal);
    if (first) setFocus(first);
  }
  function closeModal() {
    if (!ui.modalOpen) return;
    ui.modalOpen = false;
    els.overlay.classList.add('hidden');
    els.overlay.innerHTML = '';
    ui.focusEl = null;
    if (player.open) return;
    var prev = ui.modalPrevKey ? findFocusByKey(ui.modalPrevKey) : null;
    if (prev) { setFocus(prev); return; }
    var f = firstFocusable(els.screen) || document.querySelector('.tab.active') || document.querySelector('.tab');
    if (f) setFocus(f);
  }
  function showMessage(title, text, okLabel, onOk) {
    var html = '<h2>' + esc(title) + '</h2><div class="modal-text">' + esc(text) + '</div>' +
      '<div class="modal-actions"><button type="button" class="btn primary focusable" data-fkey="msg-ok">' + esc(okLabel || 'OK') + '</button></div>';
    openModal(html, function (modal) {
      var btn = modal.querySelector('[data-fkey="msg-ok"]');
      if (btn) btn.addEventListener('click', function () {
        closeModal();
        if (onOk) onOk();
      });
    });
  }
  function openConfirm(title, text, yesLabel, onYes) {
    var html = '<h2>' + esc(title) + '</h2><div class="modal-text">' + esc(text) + '</div>' +
      '<div class="modal-actions"><button type="button" class="btn primary focusable" data-fkey="cf-yes">' + esc(yesLabel || 'Yes') + '</button>' +
      '<button type="button" class="btn ghost focusable" data-fkey="cf-no">Cancel</button></div>';
    openModal(html, function (modal) {
      var yes = modal.querySelector('[data-fkey="cf-yes"]');
      var no = modal.querySelector('[data-fkey="cf-no"]');
      if (yes) yes.addEventListener('click', function () { closeModal(); if (onYes) onYes(); });
      if (no) no.addEventListener('click', function () { closeModal(); });
    });
  }

  /* ================================================================ */
  /* Navigation / render                                              */
  /* ================================================================ */

  function rootDesc(tab) {
    if (tab === 'search') return { name: 'search', scrollTop: 0, fkey: null, inputValue: '', query: '', submitted: false, loading: false, groups: [], errors: [] };
    if (tab === 'addons') return { name: 'addons', scrollTop: 0, fkey: null, inputValue: '', adding: false, status: '', statusType: 'info' };
    if (tab === 'live') return { name: 'live', scrollTop: 0, fkey: null };
    if (tab === 'settings') return { name: 'settings', scrollTop: 0, fkey: null };
    return { name: 'home', scrollTop: 0, fkey: null };
  }
  function currentDesc() { return ui.stack[ui.stack.length - 1]; }

  function goTab(tab) {
    ui.tab = tab;
    ui.stack = [rootDesc(tab)];
    els.screen.scrollTop = 0;
    render();
  }
  function pushView(desc) {
    var cur = currentDesc();
    if (cur) {
      cur.scrollTop = els.screen.scrollTop;
      cur.fkey = (ui.focusEl && ui.focusEl.getAttribute) ? ui.focusEl.getAttribute('data-fkey') : null;
    }
    ui.stack.push(desc);
    render();
    els.screen.scrollTop = 0;
  }
  function handleBack() {
    if (ui.modalOpen) { closeModal(); return; }
    if (player.open) { closePlayer(); return; }
    if (ui.stack.length > 1) {
      ui.stack.pop();
      var prev = currentDesc();
      render();
      els.screen.scrollTop = prev.scrollTop || 0;
      if (prev.fkey) restoreFocus(prev.fkey);
      return;
    }
    if (ui.tab !== 'home') goTab('home');
  }

  function renderTabs() {
    var tabs = document.querySelectorAll('.tab');
    for (var i = 0; i < tabs.length; i++) {
      if (tabs[i].getAttribute('data-tab') === ui.tab) tabs[i].classList.add('active');
      else tabs[i].classList.remove('active');
    }
  }

  function render(opts) {
    opts = opts || {};
    var desc = currentDesc();
    if (!desc) return;
    var savedKey = (!opts.focusFirstInScreen && ui.focusEl) ? ui.focusEl.getAttribute('data-fkey') : null;
    ui.focusEl = null;
    renderTabs();
    var fn = RENDERERS[desc.name] || renderHome;
    fn(desc);
    if (opts.focusFirstInScreen) {
      var f = firstFocusable(els.screen);
      if (f) { setFocus(f); return; }
    }
    restoreFocus(savedKey);
  }

  /* ================================================================ */
  /* Cards                                                            */
  /* ================================================================ */

  function imageOf(item) {
    var im = (item && item.images) || {};
    return im.poster || im.landscape || im.backdrop || im.background || im.logo || (item && (item.logo || item.poster)) || '';
  }
  function cardHtml(item, options, fkey, idx) {
    options = options || {};
    var type = item.type || 'movie';
    var shape = options.shape || ((type === 'channel' || type === 'iptv') ? 'landscape' : 'portrait');
    if (shape === 'regular') shape = 'portrait';
    if (['portrait', 'landscape', 'square'].indexOf(shape) === -1) shape = 'portrait';
    var name = trName(item.name) || 'Untitled';
    var img = imageOf(item);
    var badge = (type === 'channel' || type === 'iptv') ? '<span class="badge">LIVE</span>' : '';
    var inner = img ? '<img src="' + escAttr(proxyImage(img)) + '" alt="" loading="lazy">' : '<div class="fallback">' + esc(name.charAt(0).toUpperCase()) + '</div>';
    var titleOverlay = options.displayName === false ? '' : '<div class="card-title">' + esc(name) + '</div>';
    return '<button type="button" class="card ' + shape + ' focusable" data-fkey="' + escAttr(fkey) + '" data-idx="' + idx + '" title="' + escAttr(name) + '">' + inner + badge + titleOverlay + '</button>';
  }
  function openCardFromList(items, idx, fallbackAddonId) {
    var item = items[idx];
    if (!item) return;
    if (item.type === 'directory') {
      var addonId = item.addonId || fallbackAddonId;
      var addon = M.findAddonById(state.addons, addonId);
      if (!addon) { showToast('The add-on for this folder is not installed.'); return; }
      var catalog = M.findCatalog(addon, item.catalogId);
      pushView({
        name: 'directory', addonId: addonId,
        section: {
          addonId: addonId,
          catalogId: item.catalogId !== undefined && item.catalogId !== null ? item.catalogId : '',
          directoryId: item.directoryId !== undefined ? item.directoryId : (item.id || ''),
          initialData: item.initialData || null,
          args: item.args || {},
          options: item.options || (catalog && catalog.options) || {},
          features: item.features || (catalog && catalog.features) || {}
        },
        title: trName(item.name) || trName(addon.props.name) || 'Browse',
        options: extend({}, catalog && catalog.options, item.options),
        features: extend({}, catalog && catalog.features, item.features),
        items: [], nextCursor: undefined, loaded: false, loading: false, loadingMore: false, error: null, moreError: null,
        scrollTop: 0, fkey: null
      });
      return;
    }
    if (item.type === 'iptv') { playIptvItem(item, fallbackAddonId); return; }
    pushView({
      name: 'item', addonId: fallbackAddonId || item.addonId || '',
      baseItem: item, full: null, loaded: false, loading: false, error: null,
      selectedSeason: null, seasons: [], scrollTop: 0, fkey: null
    });
  }

  /* ================================================================ */
  /* Home                                                             */
  /* ================================================================ */

  function renderOnboarding() {
    var html = '<div class="onboard">' +
      '<h1>WATCHED<span>TV</span></h1>' +
      '<p>Your add-ons, your streams, on the big screen.</p>' +
      '<p>Add your first add-on server to start. Go to <b>Add-ons</b> and enter the addon address (host or URL), the same addon you use in the WATCHED app.</p>' +
      '<button type="button" id="onboard-btn" class="btn primary focusable" data-fkey="onboard-btn">Add an add-on</button>' +
      '</div>';
    els.screen.innerHTML = html;
    var btn = $('onboard-btn');
    if (btn) btn.addEventListener('click', function () {
      setFocus(btn);
      goTab('addons');
      setTimeout(focusAddonInput, 40);
    });
  }

  function renderHome() {
    var sections = M.getHomeSections(state.addons, state.settings);
    if (!sections.length) { renderOnboarding(); return; }
    ui.homeSections = sections;
    ui.rowMap = {};
    ui.autoFocusRowPending = true;
    var html = '<div class="page home">';
    sections.forEach(function (sec, i) {
      html += '<section class="row"><h2 class="row-title">' + esc(sec.title) + '</h2><div class="cards" id="row-' + i + '"></div></section>';
    });
    html += '</div>';
    els.screen.innerHTML = html;
    sections.forEach(function (sec, i) {
      if (sec.type === 'items') {
        paintStaticItemsRow('row-' + i, sec.items, 'row-' + i + '-', sec.addonId);
      } else {
        setupRow('row-' + i, sec, sec.key, 'row-' + i + '-');
      }
    });
  }

  function paintStaticItemsRow(containerId, items, fkeyPrefix, addonId) {
    var c = $(containerId);
    if (!c) return;
    var html = '';
    toArray(items).forEach(function (item, idx) { html += cardHtml(item, {}, fkeyPrefix + idx, idx); });
    c.innerHTML = html;
    var cards = c.querySelectorAll('.card[data-idx]');
    for (var i = 0; i < cards.length; i++) {
      (function (el, idx) {
        el.addEventListener('click', function () { setFocus(el); openCardFromList(items, idx, addonId); });
      })(cards[i], parseInt(cards[i].getAttribute('data-idx'), 10));
    }
    if (ui.autoFocusRowPending && cards.length) {
      var first = findFocusByKey(fkeyPrefix + '0');
      if (first) { setFocus(first); ui.autoFocusRowPending = false; }
    }
  }

  function setupRow(containerId, sec, cacheKey, fkeyPrefix) {
    ui.rowMap[containerId] = { sec: sec, cacheKey: cacheKey, fkeyPrefix: fkeyPrefix };
    var cache = ui.homeCache[cacheKey];
    if (!cache) {
      cache = ui.homeCache[cacheKey] = { loaded: false, loading: false, items: [], nextCursor: undefined, error: null };
    }
    if (cache.loaded) {
      paintRow(containerId);
      bindRow(containerId);
    } else if (!cache.loading) {
      fetchRow(containerId, cacheKey, sec, null);
    } else {
      var c = $(containerId);
      if (c) c.innerHTML = '<div class="row-loading">Loading…</div>';
    }
  }

  function paintRow(containerId) {
    var ctx = ui.rowMap[containerId];
    var c = $(containerId);
    if (!ctx || !c) return;
    var cache = ui.homeCache[ctx.cacheKey];
    var sec = ctx.sec;
    var prefix = ctx.fkeyPrefix;
    if (cache.error && !cache.items.length) {
      c.innerHTML = '<div class="row-error">' + esc(cache.error) + '</div>' +
        '<button type="button" class="btn small ghost focusable" data-fkey="' + escAttr(prefix + 'retry') + '" data-retry="1">Retry</button>';
      return;
    }
    if (!cache.loaded && !cache.items.length) {
      c.innerHTML = '<div class="row-loading">Loading…</div>';
      return;
    }
    var html = '';
    cache.items.forEach(function (item, idx) { html += cardHtml(item, sec.options || {}, prefix + idx, idx); });
    if (cache.nextCursor !== null && cache.nextCursor !== undefined) {
      var shapeClass = (sec.options && sec.options.shape === 'landscape') ? ' landscape' : '';
      html += '<button type="button" class="card more' + shapeClass + ' focusable" data-fkey="' + escAttr(prefix + 'more') + '" data-more="1">Load more</button>';
    }
    if (!cache.items.length && !cache.loading) html += '<div class="row-loading">Nothing here yet.</div>';
    if (cache.loading) html += '<div class="row-loading">Loading…</div>';
    c.innerHTML = html;
  }

  function bindRow(containerId) {
    var ctx = ui.rowMap[containerId];
    var c = $(containerId);
    if (!ctx || !c) return;
    var cache = ui.homeCache[ctx.cacheKey];
    var sec = ctx.sec;
    var cards = c.querySelectorAll('.card[data-idx]');
    for (var i = 0; i < cards.length; i++) {
      (function (el) {
        el.addEventListener('click', function () {
          setFocus(el);
          openCardFromList(cache.items, parseInt(el.getAttribute('data-idx'), 10), sec.addonId);
        });
      })(cards[i]);
    }
    var more = c.querySelector('[data-more]');
    if (more) more.addEventListener('click', function () {
      setFocus(more);
      fetchRow(containerId, ctx.cacheKey, sec, cache.nextCursor);
    });
    var retry = c.querySelector('[data-retry]');
    if (retry) retry.addEventListener('click', function () {
      setFocus(retry);
      cache.error = null; cache.loaded = false;
      fetchRow(containerId, ctx.cacheKey, sec, null);
    });
  }

  function fetchRow(containerId, cacheKey, sec, cursor) {
    var cache = ui.homeCache[cacheKey];
    if (!cache || cache.loading) return;
    var isFirst = (cursor === null || cursor === undefined);
    cache.loading = true;
    cache.error = null;
    if (isFirst) { cache.items = []; }
    paintRow(containerId);
    M.loadDirectory(state.addons, sec, isFirst ? null : cursor, state.settings).then(function (res) {
      cache.loading = false;
      cache.loaded = true;
      var oldLen = cache.items.length;
      if (isFirst) cache.items = res.items || [];
      else cache.items = cache.items.concat(res.items || []);
      cache.nextCursor = res.nextCursor;
      var el = $(containerId);
      if (!el || !ui.rowMap[containerId]) return;
      var hadInside = ui.focusEl && el.contains(ui.focusEl);
      var oldKey = hadInside ? ui.focusEl.getAttribute('data-fkey') : null;
      paintRow(containerId);
      bindRow(containerId);
      var prefix = ui.rowMap[containerId].fkeyPrefix;
      if (hadInside) {
        var same = findFocusByKey(oldKey);
        if (same) { setFocus(same); }
        else {
          var firstNew = findFocusByKey(prefix + oldLen);
          if (firstNew) setFocus(firstNew);
        }
      } else if (ui.autoFocusRowPending && cache.items.length) {
        var firstCard = findFocusByKey(prefix + '0');
        if (firstCard) { setFocus(firstCard); ui.autoFocusRowPending = false; }
      }
    }, function (err) {
      cache.loading = false;
      cache.loaded = true;
      cache.error = err && err.message ? err.message : String(err);
      var el = $(containerId);
      if (!el || !ui.rowMap[containerId]) return;
      paintRow(containerId);
      bindRow(containerId);
    });
  }

  /* ================================================================ */
  /* Live TV                                                          */
  /* ================================================================ */

  function isLiveSection(sec) {
    if (sec.type === 'items') {
      return sec.items.some(function (it) { return it && (it.type === 'channel' || it.type === 'iptv'); });
    }
    if (toArray(sec.itemTypes).indexOf('channel') !== -1) return true;
    return /live|channel|iptv|\btv\b/i.test(sec.title || '');
  }

  function renderLive() {
    var enabled = M.filterEnabledAddons(state.addons, state.settings);
    var all = enabled.length ? M.getHomeSections(state.addons, state.settings) : [];
    var liveSecs = all.filter(isLiveSection);
    var iptvAddons = enabled.filter(function (a) {
      return a.props.type === 'iptv' || toArray(a.props.actions).indexOf('iptv') !== -1;
    });
    if (!liveSecs.length && !iptvAddons.length) {
      var none = '<div class="page"><div class="page-head"><h1 class="page-title">Live TV</h1>' +
        '<p class="page-sub">No Live TV sources yet. Add an IPTV add-on or an add-on with live channels.</p>' +
        '<button type="button" class="btn primary focusable" data-fkey="live-addons-btn" id="live-addons-btn">Open Add-ons</button></div></div>';
      els.screen.innerHTML = none;
      var b = $('live-addons-btn');
      if (b) b.addEventListener('click', function () { setFocus(b); goTab('addons'); });
      return;
    }
    ui.rowMap = {};
    ui.autoFocusRowPending = true;
    var html = '<div class="page"><div class="page-head"><h1 class="page-title">Live TV</h1></div>';
    liveSecs.forEach(function (sec, i) {
      html += '<section class="row"><h2 class="row-title">' + esc(sec.title) + '</h2><div class="cards" id="lrow-' + i + '"></div></section>';
    });
    iptvAddons.forEach(function (addon, i) {
      html += '<section class="row"><h2 class="row-title">' + esc(trName(addon.props.name) || addon.props.id) + '</h2><div class="cards" id="iptv-' + i + '"><div class="row-loading">Loading channels…</div></div></section>';
    });
    html += '</div>';
    els.screen.innerHTML = html;
    liveSecs.forEach(function (sec, i) {
      if (sec.type === 'items') {
        var chans = sec.items.filter(function (it) { return it.type === 'channel' || it.type === 'iptv'; });
        paintStaticItemsRow('lrow-' + i, chans, 'lrow-' + i + '-', sec.addonId);
      } else {
        setupRow('lrow-' + i, sec, 'live:' + sec.key, 'lrow-' + i + '-');
      }
    });
    iptvAddons.forEach(function (addon, i) { loadIptvRow(addon, 'iptv-' + i, i); });
  }

  function loadIptvRow(addon, containerId, rowIdx) {
    M.callAddonAction(addon, 'iptv', { adult: false }, state.settings).then(function (data) {
      var items = toArray(data && data.items);
      var c = $(containerId);
      if (!c) return;
      if (!items.length) { c.innerHTML = '<div class="row-loading">No channels.</div>'; return; }
      var prefix = 'iptv-' + rowIdx + '-';
      var html = '';
      items.forEach(function (item, idx) {
        var it = { type: 'iptv', name: item.name, logo: item.logo, images: { poster: item.logo || '' } };
        html += cardHtml(it, { shape: 'landscape', displayName: true }, prefix + idx, idx);
      });
      c.innerHTML = html;
      var cards = c.querySelectorAll('.card[data-idx]');
      for (var i = 0; i < cards.length; i++) {
        (function (el) {
          el.addEventListener('click', function () {
            setFocus(el);
            playIptvItem(items[parseInt(el.getAttribute('data-idx'), 10)], addon.props.id);
          });
        })(cards[i]);
      }
      if (ui.autoFocusRowPending && cards.length && !firstFocusable(els.screen)) {
        var first = findFocusByKey(prefix + '0');
        if (first) { setFocus(first); ui.autoFocusRowPending = false; }
      }
    }, function (err) {
      var c = $(containerId);
      if (c) c.innerHTML = '<div class="row-error">' + esc(err && err.message ? err.message : String(err)) + '</div>';
    });
  }

  function playIptvItem(item, addonId) {
    if (!item) return;
    var url = item.url || (toArray(item.sources)[0] && toArray(item.sources)[0].url) || '';
    if (!url) { showToast('This channel has no stream URL.'); return; }
    var name = trName(item.name) || 'Live TV';
    if (item.url && toArray(item.sources).length === 0) {
      openPlayer({ url: url, headers: {}, title: name, subtitles: [], desc: null, subItem: null, source: null });
      return;
    }
    var src = toArray(item.sources)[0] || { url: url, type: 'url', name: name };
    openModal('<h2>Live TV</h2><p class="modal-sub">' + esc(name) + '</p><div class="loading-box small"><div class="spinner"></div><span>Resolving stream…</span></div>', function () {});
    M.resolveSource(state.addons, { url: src.url, name: name, format: src.format }, state.settings).then(function (res) {
      closeModal();
      if (res.error || !res.urls.length) { showToast('Could not resolve stream: ' + (res.error || 'no link')); return; }
      var u = res.urls[0];
      openPlayer({ url: u.url, headers: u.headers || {}, title: name + (u.name ? ' • ' + u.name : ''), subtitles: toArray(src.subtitles), desc: null, subItem: null, source: src });
    });
  }

  /* ================================================================ */
  /* Search                                                           */
  /* ================================================================ */

  function getSearchTargets(addon) {
    var out = [], seen = {};
    function add(catalogId, directoryId, options, features) {
      var k = catalogId || '';
      if (seen[k]) return;
      seen[k] = 1;
      out.push({ addonId: addon.props.id, catalogId: catalogId || '', directoryId: directoryId || '', options: options || {}, features: features || {} });
    }
    // 1. Search each catalog that has search enabled (once per catalog).
    toArray(addon.props.catalogs).forEach(function (c) {
      if (c && c.features && c.features.search && c.features.search.enabled) add(c.id || '', '', c.options, c.features);
    });
    // 2. If no catalog is searchable, use dashboards that enable search.
    if (!out.length) {
      var pages = M.getPages(addon);
      pages.forEach(function (page) {
        toArray(page.dashboards).forEach(function (d) {
          if (!d || d.type !== 'directory') return;
          if (d.addonId && d.addonId !== addon.props.id) return;
          var catalogId = (d.catalogId !== undefined && d.catalogId !== null) ? d.catalogId : ((d.rootId !== undefined && d.rootId !== null) ? d.rootId : '');
          var catalog = M.findCatalog(addon, catalogId);
          var features = extend({}, catalog && catalog.features, d.features);
          if (features.search && features.search.enabled) {
            add(catalogId, d.id || '', extend({}, catalog && catalog.options, d.options), features);
          }
        });
      });
    }
    // 3. Old addons with a catalog action and no catalog list: search the default catalog.
    if (!out.length && !toArray(addon.props.catalogs).length && toArray(addon.props.actions).indexOf('catalog') !== -1) {
      add('', '', {}, { search: { enabled: true } });
    }
    return out;
  }

  function runSearch(desc, query) {
    query = String(query || '').trim();
    desc.query = query;
    desc.submitted = true;
    desc.errors = [];
    desc.groups = [];
    if (!query) { desc.loading = false; render(); return; }
    desc.loading = true;
    render();
    var jobs = [];
    M.filterEnabledAddons(state.addons, state.settings).forEach(function (addon) {
      getSearchTargets(addon).forEach(function (target) {
        var sec = extend({}, target, { search: query, args: { search: query } });
        jobs.push(M.loadDirectory(state.addons, sec, null, state.settings).then(function (res) {
          return { addonId: addon.props.id, title: trName(addon.props.name) || addon.props.id, items: res.items || [], options: res.options || target.options || {}, error: null };
        }, function (err) {
          return { addonId: addon.props.id, title: trName(addon.props.name) || addon.props.id, items: [], options: {}, error: err && err.message ? err.message : String(err) };
        }));
      });
    });
    if (!jobs.length) { desc.loading = false; render(); return; }
    Promise.all(jobs).then(function (groups) {
      desc.loading = false;
      desc.groups = groups.filter(function (g) { return g.items.length > 0; });
      desc.errors = groups.filter(function (g) { return g.error; }).map(function (g) { return g.title + ': ' + g.error; });
      if (currentDesc() !== desc) return;
      render();
      if (desc.groups.length) {
        var el = findFocusByKey('sres-0-0');
        if (el) setFocus(el);
      }
    });
  }

  function renderSearch(desc) {
    var html = '<div class="page"><div class="page-head"><h1 class="page-title">Search</h1>' +
      '<p class="page-sub">Search all add-ons that have search enabled.</p></div>';
    html += '<div class="form-row"><input id="search-input" class="tf focusable" data-fkey="search-input" type="text" autocomplete="off" spellcheck="false" placeholder="Search movies, series, live TV…" value="' + escAttr(desc.inputValue || '') + '">' +
      '<button type="button" id="search-btn" class="btn primary focusable" data-fkey="search-btn">Search</button></div>';
    if (desc.loading) {
      html += '<div class="loading-box"><div class="spinner"></div><span>Searching…</span></div>';
    } else if (desc.submitted && !desc.groups.length) {
      html += '<p class="page-sub">' + (desc.query ? 'No results for "' + esc(desc.query) + '".' : 'Type a name and press Search.') + '</p>';
    } else if (desc.submitted) {
      desc.groups.forEach(function (g, gi) {
        html += '<section class="section"><h2 class="section-title">' + esc(g.title) + '</h2><div class="grid" data-gi="' + gi + '">';
        g.items.forEach(function (item, idx) { html += cardHtml(item, g.options || {}, 'sres-' + gi + '-' + idx, idx); });
        html += '</div></section>';
      });
    }
    if (desc.errors && desc.errors.length) html += '<div class="error-box">' + esc(desc.errors.join('\n')) + '</div>';
    html += '</div>';
    els.screen.innerHTML = html;

    var input = $('search-input');
    if (input) {
      input.addEventListener('input', function () { desc.inputValue = input.value; });
      input.addEventListener('click', function () { beginEdit(input); });
      input.addEventListener('keydown', function (e) {
        if (e.keyCode === 13) {
          e.preventDefault(); e.stopPropagation();
          desc.inputValue = input.value;
          input.blur();
          runSearch(desc, desc.inputValue);
        } else if (e.keyCode === 27 || e.keyCode === 10009) {
          input.blur();
        }
      });
    }
    var btn = $('search-btn');
    if (btn) btn.addEventListener('click', function () {
      setFocus(btn);
      desc.inputValue = input ? input.value : desc.inputValue;
      if (input) input.blur();
      runSearch(desc, desc.inputValue);
    });
    var grids = els.screen.querySelectorAll('.grid[data-gi]');
    for (var gi = 0; gi < grids.length; gi++) {
      (function (grid) {
        var groupIdx = parseInt(grid.getAttribute('data-gi'), 10);
        var cards = grid.querySelectorAll('.card[data-idx]');
        for (var i = 0; i < cards.length; i++) {
          (function (el) {
            el.addEventListener('click', function () {
              setFocus(el);
              var g = desc.groups[groupIdx];
              openCardFromList(g.items, parseInt(el.getAttribute('data-idx'), 10), g.addonId);
            });
          })(cards[i]);
        }
      })(grids[gi]);
    }
  }

  /* ================================================================ */
  /* Add-ons                                                          */
  /* ================================================================ */

  function focusAddonInput() {
    var input = $('addon-input');
    if (input) { setFocus(input); }
  }

  function submitAddonForm(desc) {
    var input = $('addon-input');
    var value = input ? String(input.value || '').trim() : String(desc.inputValue || '').trim();
    desc.inputValue = value;
    if (!value) { desc.status = 'Enter an add-on URL or host first.'; desc.statusType = 'error'; render(); return; }
    desc.adding = true;
    desc.status = 'Looking for an add-on at ' + value + ' …';
    desc.statusType = 'info';
    if (input) input.blur();
    render();
    function look(allowSigRetry) {
      M.discoverAddons(value, state.settings).then(function (res) {
        desc.adding = false;
        if (!res.addons || !res.addons.length) {
          var errs = res.errors || [];
          var joined = errs.join(' | ');
          // A wrong saved signature makes some add-ons reject every request. Clear it and retry once.
          if (allowSigRetry && state.settings.signature && joined.toLowerCase().indexOf('signature') !== -1) {
            state.settings.signature = '';
            saveState();
            desc.status = 'The saved add-on signature was rejected. It is cleared now. Trying again …';
            desc.statusType = 'info';
            render();
            look(false);
            return;
          }
          var shown = [];
          for (var i = 0; i < errs.length && shown.length < 3; i++) {
            if (!/\/: Not a MediaURL response \(HTTP 404\)$/.test(errs[i])) shown.push(errs[i]);
          }
          if (!shown.length) shown = errs.slice(0, 2);
          var errText = shown.join(' | ');
          relayDiagText().then(function (diag) {
            desc.status = 'No add-on found at "' + value + '". ' + errText + ' [' + diag + ']';
            desc.statusType = 'error';
            render();
          });
          return;
        }
        var added = [], updated = [];
        res.addons.forEach(function (a) {
          var existing = -1;
          for (var i = 0; i < state.addons.length; i++) if (state.addons[i].props.id === a.props.id) { existing = i; break; }
          if (existing !== -1) {
            var wasEnabled = state.addons[existing].enabled;
            state.addons[existing] = a;
            state.addons[existing].enabled = wasEnabled;
            updated.push(trName(a.props.name) || a.props.id);
          } else {
            state.addons.push(a);
            added.push(trName(a.props.name) || a.props.id);
          }
        });
        saveState();
        ui.homeDirty = true;
        desc.inputValue = '';
        var msg = added.length ? 'Added: ' + added.join(', ') : 'Updated: ' + updated.join(', ');
        desc.status = msg;
        desc.statusType = 'ok';
        render();
      }, function (err) {
        desc.adding = false;
        desc.status = 'Error: ' + (err && err.message ? err.message : String(err));
        desc.statusType = 'error';
        render();
      });
    }
    look(true);
  }

  function refreshAddon(index) {
    var addon = state.addons[index];
    if (!addon) return;
    showToast('Updating ' + (trName(addon.props.name) || addon.props.id) + ' …');
    M.callAddonAction(addon, 'addon', M.requestDefaults(state.settings), state.settings).then(function (updated) {
      if (updated && updated.props && updated.props.id) {
        updated.enabled = addon.enabled !== false;
        state.addons[index] = updated;
        saveState();
        ui.homeDirty = true;
        showToast('Updated ' + (trName(updated.props.name) || updated.props.id));
        render();
      } else {
        showToast('The add-on did not return its data.');
      }
    }, function (err) {
      showToast('Update failed: ' + (err && err.message ? err.message : String(err)));
    });
  }

  function renderAddons(desc) {
    var html = '<div class="page"><div class="page-head"><h1 class="page-title">Add-ons</h1>' +
      '<p class="page-sub">Add an add-on server (the same add-on URL you use in the WATCHED app). Enter a host like <b>192.168.0.10</b> or a full URL.</p></div>';
    html += '<div class="form-row"><input id="addon-input" class="tf focusable" data-fkey="addon-input" type="text" autocomplete="off" spellcheck="false" placeholder="Add-on URL or host" value="' + escAttr(desc.inputValue || '') + '">' +
      '<button type="button" id="addon-add-btn" class="btn primary focusable" data-fkey="addon-add-btn"' + (desc.adding ? ' disabled' : '') + '>' + (desc.adding ? 'Adding…' : 'Add') + '</button></div>';
    if (desc.status) html += '<div class="status-msg ' + esc(desc.statusType || 'info') + '">' + esc(desc.status) + '</div>';
    html += '<div class="addon-list">';
    if (!state.addons.length) {
      html += '<p class="page-sub">No add-ons yet.</p>';
    }
    state.addons.forEach(function (addon, i) {
      var p = addon.props;
      var name = trName(p.name) || p.id;
      var icon = p.icon || p.poster || '';
      var descText = trName(p.description) || '';
      var meta = p.id + (p.endpoints && p.endpoints[0] ? '  •  ' + p.endpoints[0] : '');
      var enabled = addon.enabled !== false;
      html += '<div class="addon-card">' +
        '<div class="addon-icon">' + (icon ? '<img src="' + escAttr(proxyImage(icon)) + '" alt="">' : esc(name.charAt(0).toUpperCase())) + '</div>' +
        '<div class="addon-body"><div class="addon-name">' + esc(name) + '<span class="addon-ver">v' + esc(p.version || '') + '</span></div>' +
        (descText ? '<div class="addon-desc">' + esc(descText) + '</div>' : '') +
        '<div class="addon-meta">' + esc(meta) + '</div></div>' +
        '<div class="addon-actions">' +
        '<button type="button" class="btn small ' + (enabled ? 'primary' : 'ghost') + ' focusable" data-fkey="addon-toggle-' + i + '" data-aact="toggle" data-ai="' + i + '">' + (enabled ? 'Enabled' : 'Disabled') + '</button>' +
        '<button type="button" class="btn small ghost focusable" data-fkey="addon-refresh-' + i + '" data-aact="refresh" data-ai="' + i + '">Refresh</button>' +
        '<button type="button" class="btn small ghost focusable" data-fkey="addon-remove-' + i + '" data-aact="remove" data-ai="' + i + '">Remove</button>' +
        '</div></div>';
    });
    html += '</div></div>';
    els.screen.innerHTML = html;

    var input = $('addon-input');
    if (input) {
      input.addEventListener('input', function () { desc.inputValue = input.value; });
      input.addEventListener('click', function () { beginEdit(input); });
      input.addEventListener('keydown', function (e) {
        if (e.keyCode === 13) {
          e.preventDefault(); e.stopPropagation();
          desc.inputValue = input.value;
          submitAddonForm(desc);
        } else if (e.keyCode === 27 || e.keyCode === 10009) {
          input.blur();
        }
      });
    }
    var addBtn = $('addon-add-btn');
    if (addBtn) addBtn.addEventListener('click', function () {
      setFocus(addBtn);
      submitAddonForm(desc);
    });
    var actBtns = els.screen.querySelectorAll('[data-aact]');
    for (var i = 0; i < actBtns.length; i++) {
      (function (btn) {
        btn.addEventListener('click', function () {
          var idx = parseInt(btn.getAttribute('data-ai'), 10);
          var act = btn.getAttribute('data-aact');
          if (act === 'toggle') {
            setFocus(btn);
            if (!state.addons[idx]) return;
            state.addons[idx].enabled = state.addons[idx].enabled === false;
            saveState();
            ui.homeDirty = true;
            render();
          } else if (act === 'refresh') {
            setFocus(btn);
            refreshAddon(idx);
          } else if (act === 'remove') {
            setFocus(btn);
            var addon = state.addons[idx];
            if (!addon) return;
            var nm = trName(addon.props.name) || addon.props.id;
            openConfirm('Remove add-on?', 'Remove "' + nm + '" from your TV?', 'Remove', function () {
              state.addons.splice(idx, 1);
              saveState();
              ui.homeDirty = true;
              render();
            });
          }
        });
      })(actBtns[i]);
    }
  }

  function autoAddFromQuery(url, cb) {
    M.discoverAddons(url, state.settings).then(function (res) {
      if (res.addons && res.addons.length) {
        res.addons.forEach(function (a) {
          var exists = -1;
          for (var i = 0; i < state.addons.length; i++) if (state.addons[i].props.id === a.props.id) { exists = i; break; }
          if (exists === -1) state.addons.push(a);
          else { var was = state.addons[exists].enabled; state.addons[exists] = a; state.addons[exists].enabled = was; }
        });
        saveState();
        ui.homeDirty = true;
        if (cb) cb(res.addons);
      } else if (cb) cb([]);
    }, function () { if (cb) cb([]); });
  }

  /* ================================================================ */
  /* Settings                                                         */
  /* ================================================================ */

  function applySetting(name, value) {
    if (name === 'language') {
      value = String(value || '').trim().toLowerCase().slice(0, 12) || 'en';
    } else if (name === 'region') {
      value = String(value || '').trim().toUpperCase().slice(0, 8) || 'US';
    } else if (name === 'signature') {
      value = String(value || '').trim();
    } else if (name === 'relayUrl') {
      value = String(value || '').trim().replace(/\/+$/, '') || 'http://127.0.0.1:9180';
    }
    state.settings[name] = value;
    saveState();
    ui.homeDirty = true;
    showToast('Saved');
    if (relayEnabled() && (name === 'relayUrl' || name === 'relay')) syncRelay(true, false);
  }

  function renderSettings(desc) {
    var s = state.settings;
    var html = '<div class="page"><div class="page-head"><h1 class="page-title">Settings</h1></div>';

    html += '<section class="section"><h2 class="section-title">General</h2>' +
      '<div class="field"><div class="field-label">Language</div><div class="field-note">Language code for add-on texts and streams, for example en, de or fr.</div>' +
      '<input id="set-language" class="tf focusable" data-fkey="set-language" data-setting="language" type="text" autocomplete="off" spellcheck="false" value="' + escAttr(s.language) + '"></div>' +
      '<div class="field"><div class="field-label">Region</div><div class="field-note">Country code, for example US, DE or GB.</div>' +
      '<input id="set-region" class="tf focusable" data-fkey="set-region" data-setting="region" type="text" autocomplete="off" spellcheck="false" value="' + escAttr(s.region) + '"></div></section>';

    html += '<section class="section"><h2 class="section-title">Add-ons</h2>' +
      '<div class="field"><div class="field-label">Add-on signature (optional)</div>' +
      '<div class="field-note">Most free add-ons work without this. If an add-on answers "Missing MediaURL signature", paste the mediaurl-signature (or watched-sig) value that the WATCHED app sends to add-ons. You can capture it with a traffic recorder on your phone.</div>' +
      '<input id="set-signature" class="tf focusable" data-fkey="set-signature" data-setting="signature" type="text" autocomplete="off" spellcheck="false" value="' + escAttr(s.signature) + '"></div>' +
      '<div class="toggle-row"><button type="button" id="set-dev" class="btn focusable" data-fkey="set-dev">Developer mode: ' + (s.developerMode ? 'On' : 'Off') + '</button></div>' +
      '<div class="field-note">Developer mode shows add-ons marked as developer only.</div></section>';

    html += '<section class="section"><h2 class="section-title">VPN</h2>' +
      '<div class="toggle-row"><button type="button" id="set-relay" class="btn focusable" data-fkey="set-relay">VPN relay: ' + (s.relay ? 'On' : 'Off') + '</button></div>' +
      '<div class="field-note">When On, add-on calls, images, subtitles and streams go through the local relay. If the VPN tunnel is down, the relay blocks internet traffic. LAN add-ons in your Add-ons list stay direct.</div>' +
      '<div class="field"><div class="field-label">Relay address</div><div class="field-note">Local relay address. Keep the default on the TV.</div>' +
      '<input id="set-relay-url" class="tf focusable" data-fkey="set-relay-url" data-setting="relayUrl" type="text" autocomplete="off" spellcheck="false" value="' + escAttr(s.relayUrl) + '"></div>' +
      '<div id="relay-status" class="field-note"></div></section>';

    html += '<section class="section"><h2 class="section-title">Data</h2>' +
      '<div class="toggle-row"><button type="button" id="set-reset" class="btn ghost focusable" data-fkey="set-reset">Reset app data</button></div></section>';

    html += '<section class="section"><h2 class="section-title">About</h2>' +
      '<p class="page-sub">Tizen Watched ' + APP_VERSION + ' • free client for WATCHED/MediaURL add-ons on Samsung Tizen TVs.<br>' +
      'Streams play with the TV player (AVPlay). No account and no telemetry.</p></section></div>';

    els.screen.innerHTML = html;

    var inputs = els.screen.querySelectorAll('[data-setting]');
    for (var i = 0; i < inputs.length; i++) {
      (function (input) {
        input.addEventListener('click', function () { beginEdit(input); });
        input.addEventListener('change', function () { applySetting(input.getAttribute('data-setting'), input.value); });
        input.addEventListener('blur', function () { applySetting(input.getAttribute('data-setting'), input.value); });
        input.addEventListener('keydown', function (e) {
          if (e.keyCode === 13) { e.preventDefault(); e.stopPropagation(); input.blur(); }
          else if (e.keyCode === 27 || e.keyCode === 10009) { input.blur(); }
        });
      })(inputs[i]);
    }
    var dev = $('set-dev');
    if (dev) dev.addEventListener('click', function () {
      setFocus(dev);
      state.settings.developerMode = !state.settings.developerMode;
      saveState();
      ui.homeDirty = true;
      render();
    });
    var relayBtn = $('set-relay');
    if (relayBtn) relayBtn.addEventListener('click', function () {
      setFocus(relayBtn);
      state.settings.relay = !state.settings.relay;
      saveState();
      var on = state.settings.relay;
      render();
      syncRelay(on, on);
    });
    var relayStatus = $('relay-status');
    if (relayStatus) {
      fetch(relayBase() + '/status').then(function (r) { return r.json(); }).then(function (st) {
        var el = $('relay-status');
        if (el) el.textContent = 'Relay: ' + relayStatusText(st) + ' (node ' + (st.node || '?') + ')';
      }, function () {
        var el = $('relay-status');
        if (el) el.textContent = 'Relay not reachable at ' + relayBase();
      });
    }
    var reset = $('set-reset');
    if (reset) reset.addEventListener('click', function () {
      setFocus(reset);
      openConfirm('Reset app data?', 'This removes all add-ons and settings from the TV.', 'Reset', function () {
        state.addons = [];
        state.settings = { language: 'en', region: 'US', signature: '', developerMode: false, relay: false, relayUrl: 'http://127.0.0.1:9180' };
        ui.homeCache = {};
        saveState();
        ui.homeDirty = true;
        render();
      });
    });
  }

  /* ================================================================ */
  /* Directory view                                                   */
  /* ================================================================ */

  function initDirectory(desc) {
    if (desc.loading) return;
    desc.loading = true;
    desc.error = null;
    desc.loaded = false;
    M.loadDirectory(state.addons, desc.section, null, state.settings).then(function (res) {
      desc.items = res.items || [];
      desc.nextCursor = res.nextCursor;
      desc.options = res.options || desc.section.options || {};
      desc.features = res.features || desc.section.features || {};
      desc.loading = false;
      desc.loaded = true;
      if (currentDesc() === desc) render({ focusFirstInScreen: desc.items.length > 0 });
    }, function (err) {
      desc.loading = false;
      desc.loaded = true;
      desc.error = err && err.message ? err.message : String(err);
      if (currentDesc() === desc) render();
    });
  }

  function loadMoreDirectory(desc) {
    if (desc.loadingMore || desc.loading) return;
    desc.loadingMore = true;
    desc.moreError = null;
    render();
    M.loadDirectory(state.addons, desc.section, desc.nextCursor, state.settings).then(function (res) {
      var oldLen = desc.items.length;
      desc.items = desc.items.concat(res.items || []);
      desc.nextCursor = res.nextCursor;
      desc.loadingMore = false;
      if (currentDesc() !== desc) return;
      render();
      if (!findFocusByKey('dir-more')) {
        var el = findFocusByKey('dir-' + oldLen);
        if (el) setFocus(el);
      }
    }, function (err) {
      desc.loadingMore = false;
      desc.moreError = err && err.message ? err.message : String(err);
      if (currentDesc() === desc) render();
    });
  }

  function renderDirectory(desc) {
    if (!desc.loaded && !desc.loading && !desc.error) {
      els.screen.innerHTML = '<div class="page"><div class="page-head"><h1 class="page-title">' + esc(desc.title) + '</h1></div>' +
        '<div class="loading-box"><div class="spinner"></div><span>Loading…</span></div></div>';
      initDirectory(desc);
      return;
    }
    var html = '<div class="page"><div class="page-head"><h1 class="page-title">' + esc(desc.title) + '</h1></div>';
    if (desc.loading && !desc.items.length) {
      html += '<div class="loading-box"><div class="spinner"></div><span>Loading…</span></div>';
    } else if (desc.error && !desc.items.length) {
      html += '<div class="error-box">' + esc(desc.error) + '</div>' +
        '<button type="button" class="btn primary focusable" data-fkey="dir-retry" id="dir-retry">Retry</button>';
    } else {
      html += '<div class="grid">';
      desc.items.forEach(function (item, idx) { html += cardHtml(item, desc.options || {}, 'dir-' + idx, idx); });
      if (desc.nextCursor !== null && desc.nextCursor !== undefined) {
        html += '<button type="button" class="card more' + (desc.options && desc.options.shape === 'landscape' ? ' landscape' : '') + ' focusable" data-fkey="dir-more" data-more="1">Load more</button>';
      }
      if (!desc.items.length) html += '<p class="page-sub">Nothing found here.</p>';
      html += '</div>';
      if (desc.loadingMore) html += '<div class="loading-more">Loading more…</div>';
      if (desc.moreError) html += '<div class="error-box">' + esc(desc.moreError) + '</div>';
    }
    html += '</div>';
    els.screen.innerHTML = html;

    var cards = els.screen.querySelectorAll('.grid .card[data-idx]');
    for (var i = 0; i < cards.length; i++) {
      (function (el) {
        el.addEventListener('click', function () {
          setFocus(el);
          openCardFromList(desc.items, parseInt(el.getAttribute('data-idx'), 10), desc.addonId);
        });
      })(cards[i]);
    }
    var more = els.screen.querySelector('[data-more]');
    if (more) more.addEventListener('click', function () { setFocus(more); loadMoreDirectory(desc); });
    var retry = $('dir-retry');
    if (retry) retry.addEventListener('click', function () {
      setFocus(retry);
      desc.error = null;
      desc.loaded = false;
      render();
    });
  }

  /* ================================================================ */
  /* Item view                                                        */
  /* ================================================================ */

  function initItem(desc) {
    if (desc.loading) return;
    desc.loading = true;
    desc.error = null;
    M.applyItem(state.addons, desc.baseItem, state.settings).then(function (full) {
      desc.full = full;
      desc.loaded = true;
      desc.loading = false;
      if (full && full.type === 'series') {
        var seasons = [];
        toArray(full.episodes).forEach(function (e) { if (seasons.indexOf(e.season) === -1) seasons.push(e.season); });
        seasons.sort(function (a, b) { return (a || 0) - (b || 0); });
        desc.seasons = seasons;
        if (desc.selectedSeason === null || desc.selectedSeason === undefined || seasons.indexOf(desc.selectedSeason) === -1) {
          desc.selectedSeason = seasons.length ? seasons[0] : null;
        }
      }
      if (currentDesc() === desc) render({ focusFirstInScreen: true });
    }, function (err) {
      desc.error = err && err.message ? err.message : String(err);
      desc.loaded = true;
      desc.loading = false;
      if (currentDesc() === desc) render();
    });
  }

  function buildItemHtml(desc) {
    var item = desc.full;
    var lang = state.settings.language;
    var name = trName(item.name) || 'Untitled';
    var poster = imageOf(item);
    var backdrop = (item.images && (item.images.backdrop || item.images.background)) || poster;
    var meta = [];
    if (item.year) meta.push(String(item.year));
    if (item.type === 'series') meta.push('Series');
    else if (item.type === 'movie') meta.push('Movie');
    else if (item.type === 'channel' || item.type === 'iptv') meta.push('Live TV');
    if (item.genres && item.genres.length) meta.push(item.genres.join(', '));
    if (item.runtime) meta.push(fmtRuntime(item.runtime));
    var description = M.selectTranslation(item.description, lang);

    var extra = [];
    if (item.director && item.director.length) extra.push('Director: ' + toArray(item.director).join(', '));
    if (item.cast && item.cast.length) {
      extra.push('Cast: ' + toArray(item.cast).slice(0, 6).map(function (c) { return typeof c === 'string' ? c : c.name; }).join(', '));
    }

    var html = '<div class="page item-page">';
    html += '<div class="hero">' +
      (backdrop ? '<img class="hero-bg-img" src="' + escAttr(backdrop) + '" alt="">' : '') +
      '<div class="hero-shade"></div>' +
      '<div class="hero-inner">' +
      '<div class="hero-poster">' + (poster ? '<img src="' + escAttr(proxyImage(poster)) + '" alt="">' : '<div class="fallback">' + esc(name.charAt(0).toUpperCase()) + '</div>') + '</div>' +
      '<div class="hero-info"><h1>' + esc(name) + '</h1>' +
      '<div class="hero-meta">' + esc(meta.join('  •  ')) + '</div>' +
      (description ? '<div class="hero-desc">' + esc(description) + '</div>' : '') +
      (extra.length ? '<div class="hero-extra">' + esc(extra.join('   •   ')) + '</div>' : '') +
      '<div class="hero-actions"><button type="button" class="btn primary focusable" data-fkey="item-play" id="item-play">▶ Play</button></div>' +
      '</div></div></div>';

    if (item.type === 'series') {
      var eps = toArray(item.episodes);
      if (eps.length) {
        var seasons = desc.seasons || [];
        html += '<section class="section"><h2 class="section-title">Episodes</h2><div class="season-bar">';
        seasons.forEach(function (s, si) {
          var label = (s === 0) ? 'Specials' : 'Season ' + s;
          html += '<button type="button" class="pill focusable' + (s === desc.selectedSeason ? ' active' : '') + '" data-fkey="season-' + si + '" data-season="' + si + '">' + esc(label) + '</button>';
        });
        html += '</div><div class="ep-list">';
        for (var i = 0; i < eps.length; i++) {
          var ep = eps[i];
          if (ep.season !== desc.selectedSeason) continue;
          var epName = trName(ep.name) || ('Episode ' + ep.episode);
          var epDesc = M.selectTranslation(ep.description, lang);
          html += '<button type="button" class="ep focusable" data-fkey="ep-' + i + '" data-ep="' + i + '">' +
            '<span class="ep-num">' + pad2(ep.episode) + '</span>' +
            '<span class="ep-body"><span class="ep-name">' + esc(epName) + '</span>' +
            (epDesc ? '<span class="ep-sub">' + esc(epDesc.length > 180 ? epDesc.slice(0, 180) + '…' : epDesc) + '</span>' : '') +
            '</span></button>';
        }
        html += '</div></section>';
      }
    }

    if (item.videos && item.videos.length) {
      html += '<section class="section"><h2 class="section-title">Videos</h2><div class="ep-list">';
      item.videos.forEach(function (v, vi) {
        html += '<button type="button" class="ep focusable" data-fkey="vid-' + vi + '" data-vid="' + vi + '">' +
          '<span class="ep-num">▶</span><span class="ep-body"><span class="ep-name">' + esc(trName(v.name) || ('Video ' + (vi + 1))) + '</span>' +
          '<span class="ep-sub">' + esc([v.format || '', sourceAddonName(v)].filter(Boolean).join('  •  ')) + '</span></span></button>';
      });
      html += '</div></section>';
    }

    if (item.similarItems && item.similarItems.length) {
      html += '<section class="section"><h2 class="section-title">Similar</h2><div class="cards">';
      item.similarItems.forEach(function (s, si) {
        html += cardHtml(s, { shape: 'portrait', displayName: true }, 'sim-' + si, si);
      });
      html += '</div></section>';
    }

    html += '</div>';
    return html;
  }

  function sourceAddonName(s) {
    if (!s || !s.addonId) return '';
    var a = M.findAddonById(state.addons, s.addonId);
    return a ? (trName(a.props.name) || a.props.id) : s.addonId;
  }

  function renderItem(desc) {
    if (!desc.loaded && !desc.loading && !desc.error) {
      var baseName = trName(desc.baseItem.name) || '';
      els.screen.innerHTML = '<div class="page"><div class="page-head"><h1 class="page-title">' + esc(baseName) + '</h1></div>' +
        '<div class="loading-box"><div class="spinner"></div><span>Loading…</span></div></div>';
      initItem(desc);
      return;
    }
    if (desc.error && !desc.full) {
      els.screen.innerHTML = '<div class="page"><div class="page-head"><h1 class="page-title">' + esc(trName(desc.baseItem.name) || 'Item') + '</h1></div>' +
        '<div class="error-box">Could not load details: ' + esc(desc.error) + '</div>' +
        '<button type="button" class="btn primary focusable" data-fkey="item-retry" id="item-retry">Retry</button></div>';
      var rt = $('item-retry');
      if (rt) rt.addEventListener('click', function () {
        setFocus(rt);
        desc.error = null;
        desc.loaded = false;
        render();
      });
      return;
    }
    if (!desc.full) {
      els.screen.innerHTML = '<div class="page"><div class="loading-box"><div class="spinner"></div><span>Loading…</span></div></div>';
      return;
    }

    var item = desc.full;
    els.screen.innerHTML = buildItemHtml(desc);

    var playBtn = $('item-play');
    if (playBtn) playBtn.addEventListener('click', function () {
      setFocus(playBtn);
      onItemPlay(desc);
    });
    var pills = els.screen.querySelectorAll('.pill[data-season]');
    for (var p = 0; p < pills.length; p++) {
      (function (el) {
        el.addEventListener('click', function () {
          setFocus(el);
          var si = parseInt(el.getAttribute('data-season'), 10);
          desc.selectedSeason = desc.seasons[si];
          render();
        });
      })(pills[p]);
    }
    var eps = els.screen.querySelectorAll('.ep[data-ep]');
    for (var e = 0; e < eps.length; e++) {
      (function (el) {
        el.addEventListener('click', function () {
          setFocus(el);
          var idx = parseInt(el.getAttribute('data-ep'), 10);
          var ep = toArray(desc.full.episodes)[idx];
          if (ep) openSourcesFor(desc, ep);
        });
      })(eps[e]);
    }
    var vids = els.screen.querySelectorAll('.ep[data-vid]');
    for (var v = 0; v < vids.length; v++) {
      (function (el) {
        el.addEventListener('click', function () {
          setFocus(el);
          var vid = toArray(desc.full.videos)[parseInt(el.getAttribute('data-vid'), 10)];
          if (vid) startPlayback(desc, null, vid, { url: vid.url, headers: {}, name: trName(vid.name) || 'Video', quality: '', format: vid.format || '' });
        });
      })(vids[v]);
    }
    var sims = els.screen.querySelectorAll('.cards .card[data-idx]');
    for (var s = 0; s < sims.length; s++) {
      (function (el) {
        el.addEventListener('click', function () {
          setFocus(el);
          openCardFromList(desc.full.similarItems, parseInt(el.getAttribute('data-idx'), 10), desc.addonId);
        });
      })(sims[s]);
    }
  }

  function onItemPlay(desc) {
    var item = desc.full;
    if (!item) return;
    if (item.type === 'series') {
      var eps = toArray(item.episodes);
      var first = null;
      for (var i = 0; i < eps.length; i++) {
        if (eps[i].season === desc.selectedSeason) { first = eps[i]; break; }
      }
      if (!first) { showToast('No episodes found for this season.'); return; }
      openSourcesFor(desc, first);
    } else {
      openSourcesFor(desc, null);
    }
  }

  /* ================================================================ */
  /* Sources -> resolve -> play                                       */
  /* ================================================================ */

  function itemTitle(desc, subItem) {
    var name = trName(desc.full && desc.full.name) || trName(desc.baseItem && desc.baseItem.name) || '';
    if (subItem) name += ' — S' + subItem.season + 'E' + subItem.episode;
    return name;
  }

  function openSourcesFor(desc, subItem) {
    openModal('<h2>Sources</h2><p class="modal-sub">' + esc(itemTitle(desc, subItem)) + '</p>' +
      '<div class="loading-box small"><div class="spinner"></div><span>Loading sources…</span></div>', function () {});
    M.getSources(state.addons, desc.full, subItem, state.settings).then(function (sources) {
      if (currentDesc() !== desc) { return; }
      if (!sources.length) {
        showMessage('No sources', 'No add-on returned a source for this item. Make sure the right add-ons are enabled and try another item.', 'OK', null);
        return;
      }
      renderSourcesList(desc, subItem, sources);
    }, function (err) {
      showMessage('Sources failed', 'Could not load sources: ' + (err && err.message ? err.message : String(err)), 'OK', null);
    });
  }

  function renderSourcesList(desc, subItem, sources) {
    var html = '<h2>Sources</h2><p class="modal-sub">' + esc(itemTitle(desc, subItem)) + '</p>';
    sources.forEach(function (s, idx) {
      var badges = [];
      if (s.type === 'externalUrl') badges.push('WEB LINK');
      if (s.format) badges.push(String(s.format).toUpperCase());
      if (s.languages && s.languages.length) badges.push(toArray(s.languages).join('/'));
      if (s.subtitles && s.subtitles.length) badges.push('SUBTITLES');
      var addonName = sourceAddonName(s);
      if (addonName) badges.push(addonName);
      html += '<button type="button" class="list-item focusable" data-fkey="src-' + idx + '" data-src="' + idx + '">' +
        '<span class="li-title">' + esc(trName(s.name) || ('Source ' + (idx + 1))) + '</span>' +
        '<span class="li-sub">' + esc(badges.join('  •  ')) + '</span></button>';
    });
    html += '<div class="modal-actions"><button type="button" class="btn ghost focusable" data-fkey="src-cancel" data-cancel="1">Cancel</button></div>';
    openModal(html, function (modal) {
      var btns = modal.querySelectorAll('[data-src]');
      for (var i = 0; i < btns.length; i++) {
        (function (btn) {
          btn.addEventListener('click', function () {
            var idx = parseInt(btn.getAttribute('data-src'), 10);
            selectSource(desc, subItem, sources[idx]);
          });
        })(btns[i]);
      }
      var cancel = modal.querySelector('[data-cancel]');
      if (cancel) cancel.addEventListener('click', function () { closeModal(); });
    });
  }

  function selectSource(desc, subItem, source) {
    if (!source) return;
    if (source.type === 'externalUrl') {
      showMessage('External link', 'This source is a web page link, not a video stream. It cannot be played inside the app.\n\n' + source.url, 'Back to sources', function () {
        openSourcesFor(desc, subItem);
      });
      return;
    }
    var sub = (subItemsText(subItem));
    openModal('<h2>Sources</h2><p class="modal-sub">' + esc(itemTitle(desc, subItem) + sub) + '</p>' +
      '<div class="loading-box small"><div class="spinner"></div><span>Resolving stream…</span></div>', function () {});
    M.resolveSource(state.addons, source, state.settings).then(function (res) {
      if (currentDesc() !== desc) return;
      if (res.error || !res.urls.length) {
        showMessage('Stream not resolved', 'Could not resolve this source: ' + (res.error || 'no playable link') + '\n\nTry another source.', 'Back to sources', function () {
          openSourcesFor(desc, subItem);
        });
        return;
      }
      if (res.urls.length === 1) {
        startPlayback(desc, subItem, source, res.urls[0]);
      } else {
        renderResolvedList(desc, subItem, source, res.urls);
      }
    });
  }

  function subItemsText(subItem) {
    return subItem ? (' • ' + (trName(subItem.name) || '')) : '';
  }

  function renderResolvedList(desc, subItem, source, urls) {
    var html = '<h2>Choose stream</h2><p class="modal-sub">' + esc(itemTitle(desc, subItem)) + '</p>';
    urls.forEach(function (u, idx) {
      var bits = [];
      if (u.quality) bits.push(u.quality);
      if (u.format) bits.push(String(u.format).toUpperCase());
      if (u.name) bits.push(u.name);
      html += '<button type="button" class="list-item focusable" data-fkey="res-' + idx + '" data-res="' + idx + '">' +
        '<span class="li-title">' + esc(u.quality || u.name || ('Stream ' + (idx + 1))) + '</span>' +
        '<span class="li-sub">' + esc(bits.join('  •  ') || u.url) + '</span></button>';
    });
    html += '<div class="modal-actions">' +
      '<button type="button" class="btn ghost focusable" data-fkey="res-back" data-back="1">Back to sources</button>' +
      '<button type="button" class="btn ghost focusable" data-fkey="res-cancel" data-cancel="1">Cancel</button></div>';
    openModal(html, function (modal) {
      var btns = modal.querySelectorAll('[data-res]');
      for (var i = 0; i < btns.length; i++) {
        (function (btn) {
          btn.addEventListener('click', function () {
            startPlayback(desc, subItem, source, urls[parseInt(btn.getAttribute('data-res'), 10)]);
          });
        })(btns[i]);
      }
      var back = modal.querySelector('[data-back]');
      if (back) back.addEventListener('click', function () { openSourcesFor(desc, subItem); });
      var cancel = modal.querySelector('[data-cancel]');
      if (cancel) cancel.addEventListener('click', function () { closeModal(); });
    });
  }

  function startPlayback(desc, subItem, source, urlObj) {
    if (!urlObj || !urlObj.url) { showToast('No playable URL.'); return; }
    openModal('<h2>Starting</h2><p class="modal-sub">' + esc(itemTitle(desc, subItem)) + '</p>' +
      '<div class="loading-box small"><div class="spinner"></div><span>Preparing player…</span></div>', function () {});
    M.getSubtitles(state.addons, desc.full, subItem, source, state.settings).then(function (subs) {
      openPlayer({
        url: urlObj.url,
        headers: urlObj.headers || {},
        title: buildPlayTitle(desc, subItem, urlObj),
        subtitles: subs || [],
        quality: urlObj.quality || '',
        format: urlObj.format || source.format || '',
        desc: desc, subItem: subItem, source: source
      });
    }, function () {
      openPlayer({
        url: urlObj.url,
        headers: urlObj.headers || {},
        title: buildPlayTitle(desc, subItem, urlObj),
        subtitles: [],
        quality: urlObj.quality || '',
        format: urlObj.format || source.format || '',
        desc: desc, subItem: subItem, source: source
      });
    });
  }

  function buildPlayTitle(desc, subItem, urlObj) {
    var t = itemTitle(desc, subItem);
    if (urlObj && urlObj.name) t += ' • ' + urlObj.name;
    else if (urlObj && urlObj.quality) t += ' • ' + urlObj.quality;
    return t;
  }

  /* ================================================================ */
  /* Player                                                           */
  /* ================================================================ */

  function getAVPlay() {
    try { if (window.webapis && window.webapis.avplay) return window.webapis.avplay; } catch (e) {}
    return null;
  }
  function errText(err) {
    if (!err) return 'Unknown error';
    if (typeof err === 'string') return err;
    return err.message || err.name || String(err);
  }

  function setStatus(t) { if (els.status) els.status.textContent = t || ''; }
  function showHud(show) {
    if (!els.hud) return;
    if (show) { els.hud.classList.remove('hud-hidden'); player.hudVisible = true; }
    else { els.hud.classList.add('hud-hidden'); player.hudVisible = false; }
  }
  function resetHudTimer() {
    if (player.hudTimer) clearTimeout(player.hudTimer);
    player.hudTimer = setTimeout(function () {
      if (player.open && !player.paused && !player.buffering && !player.error && !ui.modalOpen) showHud(false);
    }, 4500);
  }
  function updateCenter() {
    if (!player.open || !els.center) return;
    if (player.error) {
      els.center.innerHTML = '<div class="player-error-box"><div class="pe-title">Playback failed</div><div class="pe-text">' + esc(player.error) + '\n\nPress Back and choose another source.</div></div>';
    } else if (player.buffering) {
      els.center.innerHTML = '<div class="loading-box small"><div class="spinner"></div><span>Buffering…</span></div>';
    } else if (player.ended) {
      els.center.innerHTML = '<div class="player-big-icon">■</div><div>Finished</div>';
    } else if (player.paused) {
      els.center.innerHTML = '<div class="player-big-icon">❚❚</div>';
    } else {
      els.center.innerHTML = '';
    }
  }
  function updateProgressUi() {
    if (!els.fill) return;
    var pos = player.position || 0;
    var dur = player.duration || 0;
    var pct = 0, durText = '00:00';
    if (dur > 0) {
      pct = Math.min(100, Math.max(0, (pos / dur) * 100));
      durText = fmtTime(dur);
    } else if (player.mode === 'avplay') {
      durText = 'LIVE';
    }
    els.fill.style.width = pct + '%';
    els.pos.textContent = fmtTime(pos);
    els.dur.textContent = durText;
  }

  function openPlayer(opts) {
    if (ui.modalOpen) closeModal();
    player.open = true;
    player.closing = false;
    player.error = null;
    player.ended = false;
    player.buffering = false;
    player.paused = false;
    var playUrl = relayStreamUrl(opts.url, opts.headers || {});
    var relaySubs = toArray(opts.subtitles).map(function (sb) {
      if (!sb || typeof sb !== 'object') return sb;
      var cp = extend({}, sb);
      if (cp.url) cp.url = relayFetchUrl(cp.url, null);
      return cp;
    });
    player.url = playUrl;
    player.title = opts.title || '';
    player.headers = opts.headers || {};
    player.subtitles = relaySubs;
    player.subIndex = -1;
    player.position = 0;
    player.duration = 0;
    player.desc = opts.desc || null;
    player.subItem = opts.subItem || null;
    player.source = opts.source || null;
    player.returnKey = (ui.focusEl && ui.focusEl.getAttribute) ? ui.focusEl.getAttribute('data-fkey') : null;
    els.player.classList.remove('hidden');
    document.documentElement.classList.add('player-open');
    els.title.textContent = player.title;
    setStatus('');
    updateCenter();
    updateProgressUi();
    showHud(true);
    var av = getAVPlay();
    if (av) {
      player.mode = 'avplay';
      player.av = av;
      document.documentElement.classList.add('mode-avplay');
      els.video.classList.add('hidden');
      startAVPlay(playUrl, player.headers);
    } else {
      player.mode = 'html5';
      player.av = null;
      document.documentElement.classList.remove('mode-avplay');
      startHTML5(playUrl, player.headers);
    }
    if (player.tickTimer) clearInterval(player.tickTimer);
    player.tickTimer = setInterval(playerTick, 500);
    resetHudTimer();
  }

  function closePlayer(then) {
    if (!player.open) { if (then) then(); return; }
    player.closing = true;
    if (player.tickTimer) { clearInterval(player.tickTimer); player.tickTimer = null; }
    if (player.hudTimer) { clearTimeout(player.hudTimer); player.hudTimer = null; }
    if (player.mode === 'avplay' && player.av) {
      try { player.av.stop(); } catch (e) {}
      try { player.av.close(); } catch (e) {}
    }
    if (player.mode === 'html5') {
      try { els.video.pause(); } catch (e) {}
      try { if (player.hls) { player.hls.destroy(); player.hls = null; } } catch (e) {}
      try { els.video.removeAttribute('src'); els.video.load(); } catch (e) {}
      clearVideoTracks();
    }
    if (ui.modalOpen) {
      ui.modalOpen = false;
      els.overlay.classList.add('hidden');
      els.overlay.innerHTML = '';
    }
    var returnKey = player.returnKey;
    var descRef = player.desc;
    var subRef = player.subItem;
    player.open = false;
    player.mode = null;
    player.av = null;
    player.closing = false;
    player.desc = null;
    player.subItem = null;
    player.source = null;
    els.player.classList.add('hidden');
    document.documentElement.classList.remove('player-open');
    document.documentElement.classList.remove('mode-avplay');
    els.title.textContent = '';
    if (then) {
      ui.focusEl = null;
      render();
      if (returnKey) { var el0 = findFocusByKey(returnKey); if (el0) setFocus(el0); }
      then(descRef, subRef, returnKey);
      return;
    }
    render();
    if (returnKey) {
      var el = findFocusByKey(returnKey);
      if (el) setFocus(el);
    }
  }

  function playerSourcesAction() {
    var desc = player.desc;
    var subItem = player.subItem;
    if (!desc || !desc.full) { closePlayer(); return; }
    closePlayer(function (descRef, subRef, rk) {
      if (descRef.full) openSourcesFor(descRef, subRef);
    });
  }

  function onPlayerError(msg) {
    if (!player.open || player.closing) return;
    player.error = errText(msg || 'Unknown playback error');
    player.buffering = false;
    player.paused = false;
    setStatus('');
    showHud(true);
    if (player.hudTimer) { clearTimeout(player.hudTimer); player.hudTimer = null; }
    updateCenter();
  }

  function startAVPlay(url, headers) {
    var av = player.av;
    try { av.open(url); } catch (e) { onPlayerError(e); return; }
    try {
      if (headers) {
        var ua = headers['User-Agent'] || headers['user-agent'] || headers['User-agent'];
        if (ua) av.setStreamingProperty('USER_AGENT', String(ua));
        var ck = headers['Cookie'] || headers['cookie'];
        if (ck) av.setStreamingProperty('COOKIE', String(ck));
      }
    } catch (e) {}
    try { av.setDisplayMethod('PLAYER_DISPLAY_MODE_LETTER_BOX'); } catch (e) {}
    try {
      var sw = (window.screen && screen.width) || window.innerWidth || 1920;
      var sh = (window.screen && screen.height) || window.innerHeight || 1080;
      av.setDisplayRect(0, 0, sw, sh);
    } catch (e) {}
    try {
      av.setListener({
        onbufferingstart: function () { if (player.closing) return; player.buffering = true; setStatus('Buffering…'); showHud(true); updateCenter(); },
        onbufferingprogress: function (percent) { if (player.closing) return; setStatus('Buffering… ' + percent + '%'); },
        onbufferingcomplete: function () { if (player.closing) return; player.buffering = false; setStatus(''); updateCenter(); resetHudTimer(); },
        oncurrentplaytime: function (ms) { if (!player.closing && player.open) { player.position = (ms || 0) / 1000; updateProgressUi(); } },
        onstreamcompleted: function () { if (player.closing) return; player.ended = true; player.paused = false; updateCenter(); showHud(true); },
        onerror: function (err) { onPlayerError(err); }
      });
    } catch (e) {}
    setStatus('Preparing stream…');
    try {
      av.prepareAsync(function () {
        if (player.closing) return;
        try {
          av.play();
          setStatus('');
          player.paused = false;
          updateCenter();
          resetHudTimer();
        } catch (e) { onPlayerError(e); }
      }, function (err) {
        if (player.closing) return;
        onPlayerError(err);
      });
    } catch (e) { onPlayerError(e); }
  }

  function startHTML5(url, headers) {
    els.video.classList.remove('hidden');
    clearVideoTracks();
    addVideoTracks(player.subtitles);
    if (player.hls) { try { player.hls.destroy(); } catch (e) {} player.hls = null; }
    var needHls = (/\.m3u8(\?|#|$)/i.test(url || '') || /\/stream\?url=/i.test(url || '')) && !els.video.canPlayType('application/vnd.apple.mpegurl');
    if (needHls) {
      setStatus('Loading stream…');
      loadHlsScript(function (Hls) {
        if (!player.open || player.closing || player.url !== url) return;
        if (Hls && Hls.isSupported()) {
          try {
            var cfg = {};
            if (headers && Object.keys(headers).length) {
              cfg.xhrSetup = function (xhr) {
                for (var k in headers) {
                  if (Object.prototype.hasOwnProperty.call(headers, k)) {
                    try { xhr.setRequestHeader(k, headers[k]); } catch (e) {}
                  }
                }
              };
            }
            player.hls = new Hls(cfg);
            player.hls.on(Hls.Events.ERROR, function (evt, data) {
              if (data && data.fatal) onPlayerError('Stream error: ' + (data.details || data.type || 'unknown'));
            });
            player.hls.loadSource(url);
            player.hls.attachMedia(els.video);
          } catch (e) { onPlayerError(e); }
        } else {
          els.video.src = url;
          videoPlay();
        }
      });
    } else {
      els.video.src = url;
      videoPlay();
    }
  }

  function videoPlay() {
    setStatus('');
    try {
      var p = els.video.play();
      if (p && p.catch) p.catch(function () {
        player.paused = true;
        setStatus('Press Play to start.');
        updateCenter();
      });
    } catch (e) {
      setStatus('Press Play to start.');
    }
  }

  function loadHlsScript(cb) {
    if (window.Hls) { cb(window.Hls); return; }
    if (hlsCallbacks) { hlsCallbacks.push(cb); return; }
    hlsCallbacks = [cb];
    var s = document.createElement('script');
    s.src = 'hls.min.js';
    s.onload = function () {
      var cbs = hlsCallbacks || [];
      hlsCallbacks = null;
      for (var i = 0; i < cbs.length; i++) cbs[i](window.Hls || null);
    };
    s.onerror = function () {
      var cbs = hlsCallbacks || [];
      hlsCallbacks = null;
      for (var i = 0; i < cbs.length; i++) cbs[i](null);
    };
    document.head.appendChild(s);
  }

  function clearVideoTracks() {
    var tracks = els.video.querySelectorAll('track');
    for (var i = 0; i < tracks.length; i++) tracks[i].parentNode.removeChild(tracks[i]);
  }
  function addVideoTracks(subs) {
    subs = toArray(subs);
    player.subtitles = subs;
    for (var i = 0; i < subs.length; i++) {
      var s = subs[i];
      if (!s || !s.url) continue;
      var tr = document.createElement('track');
      tr.kind = 'subtitles';
      tr.label = s.name || s.language || ('Subtitle ' + (i + 1));
      tr.srclang = s.language || 'und';
      tr.src = s.url;
      els.video.appendChild(tr);
    }
    try {
      var tt = els.video.textTracks;
      for (var j = 0; j < tt.length; j++) tt[j].mode = 'disabled';
    } catch (e) {}
  }

  function playerTick() {
    if (!player.open || player.closing) return;
    if (player.mode === 'avplay' && player.av) {
      try {
        var pos = player.av.getCurrentTime() / 1000;
        if (isFinite(pos) && pos >= 0) player.position = pos;
      } catch (e) {}
      try {
        var dur = player.av.getDuration() / 1000;
        if (isFinite(dur) && dur > 0) player.duration = dur;
      } catch (e) {}
    }
    updateProgressUi();
  }

  function togglePlay() {
    if (player.error) return;
    showHud(true);
    if (player.mode === 'avplay' && player.av) {
      try {
        if (player.ended) { player.ended = false; player.av.seekTo(0); player.av.play(); player.paused = false; }
        else if (player.paused) { player.av.play(); player.paused = false; }
        else { player.av.pause(); player.paused = true; }
        updateCenter();
        if (!player.paused) resetHudTimer();
      } catch (e) { onPlayerError(e); }
    } else {
      try {
        if (els.video.paused) {
          var p = els.video.play();
          if (p && p.catch) p.catch(function () {});
          player.paused = false;
        } else {
          els.video.pause();
          player.paused = true;
        }
        updateCenter();
        if (!player.paused) resetHudTimer();
      } catch (e) {}
    }
  }

  function seekBy(delta) {
    if (player.error) return;
    showHud(true);
    var target = (player.position || 0) + delta;
    if (target < 0) target = 0;
    if (player.duration > 0 && target > player.duration - 0.5) target = Math.max(0, player.duration - 0.5);
    if (player.mode === 'avplay' && player.av) {
      try {
        player.av.seekTo(Math.round(target * 1000));
        player.position = target;
        if (player.ended) player.ended = false;
        updateProgressUi();
        updateCenter();
      } catch (e) {}
    } else {
      try { els.video.currentTime = target; player.position = target; updateProgressUi(); } catch (e) {}
    }
    setStatus('Seek ' + (delta > 0 ? '+' : '') + delta + 's');
    setTimeout(function () {
      if (player.open && !player.buffering && !player.error) setStatus('');
    }, 1200);
    resetHudTimer();
  }

  function handlePlayerKey(e) {
    var code = e.keyCode;
    if (code === 10009 || code === 461 || code === 27 || code === 8) {
      e.preventDefault();
      closePlayer();
      return;
    }
    showHud(true);
    resetHudTimer();
    if (code === 13 || code === 10252 || code === 415 || code === 19 || code === 179) {
      e.preventDefault();
      togglePlay();
    } else if (code === 37 || code === 412) {
      e.preventDefault();
      seekBy(-10);
    } else if (code === 39 || code === 417) {
      e.preventDefault();
      seekBy(10);
    } else if (code === 38 || code === 40 || code === 404 || code === 71) {
      e.preventDefault();
      openSubtitlesMenu();
    } else if (code === 413) {
      e.preventDefault();
      closePlayer();
    } else if (code === 406) {
      e.preventDefault();
      playerSourcesAction();
    }
  }

  function onPlayerButton(action) {
    showHud(true);
    resetHudTimer();
    if (action === 'back') closePlayer();
    else if (action === 'rew') seekBy(-10);
    else if (action === 'play') togglePlay();
    else if (action === 'ffw') seekBy(10);
    else if (action === 'subs') openSubtitlesMenu();
    else if (action === 'sources') playerSourcesAction();
  }

  function openSubtitlesMenu() {
    if (!player.open) return;
    showHud(true);
    var html = '<h2>Subtitles</h2><p class="modal-sub">' + esc(player.title) + '</p>';
    html += '<button type="button" class="list-item focusable" data-fkey="sub-off" data-sidx="-1"><span class="li-title">Off</span></button>';
    player.subtitles.forEach(function (s, i) {
      var lang = s.language || '';
      var name = trName(s.name) || lang || ('Subtitle ' + (i + 1));
      var bits = [lang, s.type || '', player.subIndex === i ? 'selected' : ''];
      html += '<button type="button" class="list-item focusable" data-fkey="sub-' + i + '" data-sidx="' + i + '">' +
        '<span class="li-title">' + esc(name) + '</span><span class="li-sub">' + esc(bits.filter(Boolean).join('  •  ')) + '</span></button>';
    });
    if (!player.subtitles.length) html += '<p class="modal-text">This stream has no subtitle files.</p>';
    html += '<div class="modal-actions"><button type="button" class="btn ghost focusable" data-fkey="sub-close" data-sclose="1">Close</button></div>';
    openModal(html, function (modal) {
      var btns = modal.querySelectorAll('[data-sidx]');
      for (var i = 0; i < btns.length; i++) {
        (function (btn) {
          btn.addEventListener('click', function () {
            var idx = parseInt(btn.getAttribute('data-sidx'), 10);
            player.subIndex = idx;
            applySubtitle(idx);
            closeModal();
          });
        })(btns[i]);
      }
      var closeBtn = modal.querySelector('[data-sclose]');
      if (closeBtn) closeBtn.addEventListener('click', function () { closeModal(); });
    });
  }

  function applySubtitle(idx) {
    if (idx < 0) {
      if (player.mode === 'html5') {
        try {
          var tt = els.video.textTracks;
          for (var j = 0; j < tt.length; j++) tt[j].mode = 'disabled';
        } catch (e) {}
      }
      return;
    }
    var sub = player.subtitles[idx];
    if (!sub) return;
    if (player.mode === 'html5') {
      try {
        var tracks = els.video.textTracks;
        for (var i = 0; i < tracks.length; i++) tracks[i].mode = (i === idx ? 'showing' : 'disabled');
      } catch (e) {}
    } else {
      setAVExternalSubtitle(sub);
    }
  }

  function setAVExternalSubtitle(sub) {
    if (!player.av || !sub || !sub.url) return;
    setStatus('Loading subtitle…');
    fetch(sub.url).then(function (res) { return res.text(); }).then(function (text) {
      if (!player.open || player.closing) return;
      if (!(window.tizen && window.tizen.filesystem)) {
        setStatus('External subtitle files are not available on this TV.');
        return;
      }
      try {
        window.tizen.filesystem.resolve('wgt-private-tmp', function (dir) {
          try {
            var ext = sub.type === 'vtt' ? 'vtt' : (sub.type === 'ttml' ? 'ttml' : 'srt');
            var fname = 'tw_sub_' + Date.now() + '.' + ext;
            var file = dir.createFile(fname);
            file.open('w');
            file.write(text);
            file.close();
            var path = file.fullPath || (file.toURI ? file.toURI() : '');
            player.av.setExternalSubtitlePath(path);
            setStatus('Subtitles: ' + (trName(sub.name) || sub.language || ''));
          } catch (e) {
            setStatus('Could not set subtitle on this TV.');
          }
        }, function () {
          setStatus('Could not set subtitle on this TV.');
        });
      } catch (e) {
        setStatus('Could not set subtitle on this TV.');
      }
    }, function () {
      setStatus('Could not download subtitle.');
    });
  }

  /* ================================================================ */
  /* Init                                                             */
  /* ================================================================ */

  var RENDERERS = {
    home: renderHome,
    live: renderLive,
    search: renderSearch,
    addons: renderAddons,
    settings: renderSettings,
    directory: renderDirectory,
    item: renderItem
  };

  function onKeyDown(e) {
    var code = e.keyCode;
    var ae = document.activeElement;
    if (ae && (ae.tagName === 'INPUT' || ae.tagName === 'TEXTAREA')) {
      if (code === 27 || code === 10009) { e.preventDefault(); ae.blur(); }
      return;
    }
    if (ui.modalOpen) {
      if (code === 37) { e.preventDefault(); moveFocus('left'); }
      else if (code === 38) { e.preventDefault(); moveFocus('up'); }
      else if (code === 39) { e.preventDefault(); moveFocus('right'); }
      else if (code === 40) { e.preventDefault(); moveFocus('down'); }
      else if (code === 13) { e.preventDefault(); activateFocus(); }
      else if (code === 10009 || code === 461 || code === 27 || code === 8) { e.preventDefault(); handleBack(); }
      return;
    }
    if (player.open) { handlePlayerKey(e); return; }
    if (code === 37) { e.preventDefault(); ui.autoFocusRowPending = false; moveFocus('left'); }
    else if (code === 38) { e.preventDefault(); ui.autoFocusRowPending = false; moveFocus('up'); }
    else if (code === 39) { e.preventDefault(); ui.autoFocusRowPending = false; moveFocus('right'); }
    else if (code === 40) { e.preventDefault(); ui.autoFocusRowPending = false; moveFocus('down'); }
    else if (code === 13) { e.preventDefault(); activateFocus(); }
    else if (code === 10009 || code === 461 || code === 27 || code === 8) { e.preventDefault(); handleBack(); }
  }

  function startClock() {
    function tick() {
      var d = new Date();
      if (els.clock) els.clock.textContent = pad2(d.getHours()) + ':' + pad2(d.getMinutes());
    }
    tick();
    setInterval(tick, 20000);
  }

  function bindGlobal() {
    document.addEventListener('keydown', onKeyDown);
    document.addEventListener('focusout', function (e) {
      if (e.target && e.target.classList) e.target.classList.remove('editing');
    });

    var tabs = document.querySelectorAll('.tab, #brand');
    for (var i = 0; i < tabs.length; i++) {
      (function (el) {
        el.addEventListener('click', function () {
          setFocus(el);
          goTab(el.getAttribute('data-tab') || 'home');
        });
      })(tabs[i]);
    }

    var pb = els.player.querySelectorAll('.pbtn');
    for (var j = 0; j < pb.length; j++) {
      (function (btn) {
        btn.addEventListener('click', function () { onPlayerButton(btn.getAttribute('data-player')); });
      })(pb[j]);
    }
    els.player.addEventListener('mousemove', function () {
      if (player.open) { showHud(true); resetHudTimer(); }
    });
    els.overlay.addEventListener('click', function (e) {
      if (e.target === els.overlay) closeModal();
    });

    els.video.addEventListener('timeupdate', function () {
      if (player.mode === 'html5' && player.open) {
        player.position = els.video.currentTime || 0;
        if (els.video.duration && isFinite(els.video.duration)) player.duration = els.video.duration;
        updateProgressUi();
      }
    });
    els.video.addEventListener('playing', function () {
      if (player.mode !== 'html5') return;
      player.paused = false; player.buffering = false; setStatus(''); updateCenter(); resetHudTimer();
    });
    els.video.addEventListener('pause', function () {
      if (player.mode !== 'html5' || player.closing) return;
      player.paused = true; updateCenter(); showHud(true);
    });
    els.video.addEventListener('waiting', function () {
      if (player.mode !== 'html5' || player.closing) return;
      player.buffering = true; updateCenter();
    });
    els.video.addEventListener('ended', function () {
      if (player.mode !== 'html5' || player.closing) return;
      player.ended = true; player.paused = false; updateCenter(); showHud(true);
    });
    els.video.addEventListener('error', function () {
      if (player.mode !== 'html5' || player.closing || !player.open) return;
      onPlayerError('The player could not load this stream.');
    });
  }

  function cacheEls() {
    els.screen = $('screen');
    els.overlay = $('overlay');
    els.player = $('player');
    els.video = $('video');
    els.hud = $('player-hud');
    els.title = $('player-title');
    els.status = $('player-status');
    els.center = $('player-center');
    els.fill = $('progress-fill');
    els.pos = $('player-pos');
    els.dur = $('player-dur');
    els.clock = $('clock');
  }

  function init() {
    cacheEls();
    loadState();
    if (M.setTransport) M.setTransport(relayFetch);
    if (relayEnabled()) syncRelay(true, false);
    bindGlobal();
    startClock();
    var q = parseQuery();
    goTab('home');
    if (q.addon) {
      autoAddFromQuery(q.addon, function (added) {
        if (added && added.length) {
          if (currentDesc().name === 'home') render();
          showToast('Added: ' + added.map(function (a) { return trName(a.props.name) || a.props.id; }).join(', '));
        }
      });
    }
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();

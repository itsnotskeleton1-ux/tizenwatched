/* HUHU.TO website module for TizenBrew.
 * TV Back / Xbox Guide closes TizenBrew and returns to the Tizen TV home screen.
 */
(function () {
  'use strict';

  var w = window;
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
  if (host !== 'huhu.to' && host !== 'www.huhu.to') return;
  try { if (w.top !== w) return; } catch (e) { return; }
  if (w.__twHuhuModuleLoaded) return;
  w.__twHuhuModuleLoaded = true;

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

/* HUHU.TO website module for TizenBrew.
 * TV Back / Xbox Guide returns to the TizenBrew menu.
 * On any other page (for example the TizenBrew UI) this script does nothing.
 */
(function () {
  'use strict';

  var w = window;
  var host = '';
  try { host = String(location.hostname || '').toLowerCase(); } catch (e) {}
  if (host !== 'huhu.to' && host !== 'www.huhu.to') return;
  if (w.__twHuhuModuleLoaded) return;
  w.__twHuhuModuleLoaded = true;

  var KEY = '__twEntryLen';
  var leaving = false;

  // Remember the history length of the first HUHU.TO page in this visit.
  try {
    var len0 = history.length || 1;
    var base0 = parseInt(sessionStorage.getItem(KEY) || '', 10);
    if (!base0 || base0 > len0) base0 = len0;
    sessionStorage.setItem(KEY, String(base0));
  } catch (e) {}

  function leaveSite() {
    if (leaving) return;
    leaving = true;

    var len = 1;
    try { len = history.length || 1; } catch (e) {}
    var base = len;
    try {
      var b = parseInt(sessionStorage.getItem(KEY) || '', 10);
      if (b > 0 && b <= len) base = b;
    } catch (e) {}
    var steps = len - base + 1;
    if (!(steps >= 1)) steps = 1;
    try { sessionStorage.removeItem(KEY); } catch (e) {}

    try { history.go(-steps); } catch (e) {}

    // Fallback if history did not move: close the TizenBrew app if the Tizen
    // API is available on this page.
    setTimeout(function () {
      try {
        if (w.tizen && w.tizen.application && w.tizen.application.getCurrentApplication) {
          w.tizen.application.getCurrentApplication().exit();
          return;
        }
      } catch (e) {}
      try { history.back(); } catch (e) {}
      leaving = false;
    }, 800);
  }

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
  var guideDown = {};
  setInterval(function () {
    try {
      var pads = navigator.getGamepads ? navigator.getGamepads() : [];
      for (var i = 0; i < pads.length; i++) {
        var pad = pads[i];
        if (!pad || !pad.buttons) continue;
        var pressed = !!(pad.buttons.length > 16 && pad.buttons[16] && pad.buttons[16].pressed);
        var id = String(pad.index);
        if (pressed && !guideDown[id]) {
          guideDown[id] = true;
          leaveSite();
        } else if (!pressed && guideDown[id]) {
          guideDown[id] = false;
        }
      }
    } catch (e) {}
  }, 200);
})();

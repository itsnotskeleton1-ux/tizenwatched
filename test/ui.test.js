/*
 * Headless Chrome UI flow test over the DevTools protocol (no dependencies).
 * Needs: test/serve.js on 8080 and test/mock-addon.js on 3111 (and 3112).
 * Run: node test/ui.test.js
 */
'use strict';
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');

const CHROME = process.env.CHROME || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const APP_URL = process.env.APP_URL || 'http://127.0.0.1:8080/index.html?addon=http://127.0.0.1:3111';
const PORT = 9333 + Math.floor(Math.random() * 200);
const profileDir = path.join(os.tmpdir(), 'tizenwatched-chrome-' + process.pid);

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

class CDP {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.id = 0;
    this.pending = new Map();
    this.events = [];
    this.ready = new Promise((resolve, reject) => {
      this.ws.addEventListener('open', () => resolve());
      this.ws.addEventListener('error', (e) => reject(new Error('ws error: ' + (e.message || e))));
    });
    this.ws.addEventListener('message', (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch (e) { return; }
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message)); else resolve(msg.result);
      } else if (msg.method) {
        this.events.push(msg);
      }
    });
  }
  send(method, params) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params: params || {} }));
    });
  }
  async eval(expr) {
    const res = await this.send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
    if (res.exceptionDetails) throw new Error('eval exception: ' + JSON.stringify(res.exceptionDetails.exception || res.exceptionDetails));
    return res.result.value;
  }
  async waitFor(expr, timeoutMs, label) {
    const start = Date.now();
    for (;;) {
      let v;
      try { v = await this.eval(expr); } catch (e) { v = null; }
      if (v) return v;
      if (Date.now() - start > (timeoutMs || 10000)) throw new Error('timeout waiting for ' + (label || expr));
      await sleep(120);
    }
  }
  async key(keyCode, key, code) {
    const base = { key: key, code: code || key, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode };
    await this.send('Input.dispatchKeyEvent', Object.assign({ type: 'rawKeyDown' }, base));
    await this.send('Input.dispatchKeyEvent', Object.assign({ type: 'keyUp' }, base));
    await sleep(80);
  }
  close() { try { this.ws.close(); } catch (e) {} }
}

let passed = 0, failed = 0;
function check(name, cond, extra) {
  if (cond) { passed++; console.log('ok - ' + name); }
  else { failed++; console.log('FAIL - ' + name + (extra !== undefined ? ' :: ' + JSON.stringify(extra) : '')); }
}

(async () => {
  try { fs.rmSync(profileDir, { recursive: true, force: true }); } catch (e) {}
  const chrome = spawn(CHROME, [
    '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    '--autoplay-policy=no-user-gesture-required', '--window-size=1920,1080',
    '--remote-debugging-port=' + PORT, '--user-data-dir=' + profileDir, APP_URL
  ], { stdio: 'ignore' });
  let target = null;
  try {
    for (let i = 0; i < 100 && !target; i++) {
      await sleep(150);
      try {
        const list = await (await fetch('http://127.0.0.1:' + PORT + '/json')).json();
        target = list.find((t) => t.type === 'page' && t.url.indexOf('127.0.0.1:8080') !== -1);
      } catch (e) {}
    }
    if (!target) throw new Error('Could not find Chrome page target');
    const cdp = new CDP(target.webSocketDebuggerUrl);
    await cdp.ready;
    await cdp.send('Runtime.enable');
    await cdp.send('Page.enable');

    // 1. Home loads from ?addon=...
    await cdp.waitFor("document.querySelectorAll('#screen .card').length >= 5", 12000, 'home cards');
    const homeInfo = await cdp.eval("JSON.stringify({rows: Array.from(document.querySelectorAll('.row-title')).map(e=>e.textContent), cards: Array.from(document.querySelectorAll('#screen .card .card-title')).map(e=>e.textContent), addons: JSON.parse(localStorage.getItem('tizenwatched.v1')||'{}').addons.length})");
    const hi = JSON.parse(homeInfo);
    check('home rows rendered', hi.rows.indexOf('Trending Movies') !== -1 && hi.rows.indexOf('Series') !== -1, hi.rows);
    check('home cards rendered', hi.cards.indexOf('Big Buck Bunny') !== -1 && hi.cards.indexOf('Mock Series') !== -1, hi.cards);
    check('addon saved from query', hi.addons === 1, hi.addons);
    const firstFocus = await cdp.eval("(document.querySelector('.focusable.focused')||{}).getAttribute ? document.querySelector('.focusable.focused').getAttribute('data-fkey') : null");
    check('first card auto-focused', firstFocus === 'row-0-0', firstFocus);

    // 2. Arrow navigation
    await cdp.key(39, 'ArrowRight', 'ArrowRight');
    const f1 = await cdp.eval("document.querySelector('.focusable.focused') && document.querySelector('.focusable.focused').getAttribute('data-fkey')");
    check('ArrowRight moves focus to next card', f1 === 'row-0-1', f1);
    await cdp.key(40, 'ArrowDown', 'ArrowDown');
    const f2 = await cdp.eval("document.querySelector('.focusable.focused') && document.querySelector('.focusable.focused').getAttribute('data-fkey')");
    check('ArrowDown moves focus to next row', /^row-1-/.test(String(f2)), f2);
    await cdp.key(38, 'ArrowUp', 'ArrowUp');
    const f3 = await cdp.eval("document.querySelector('.focusable.focused') && document.querySelector('.focusable.focused').getAttribute('data-fkey')");
    check('ArrowUp moves focus back up', /^row-0-/.test(String(f3)), f3);

    // 3. Open directory card (Action Picks)
    await cdp.eval("document.querySelector('[data-fkey=\"row-0-0\"]').click()");
    await cdp.waitFor("document.querySelector('.page-title') && document.querySelector('.page-title').textContent === 'Action Picks' && document.querySelectorAll('#screen .card').length >= 2", 8000, 'directory view');
    const dirFocus = await cdp.eval("document.querySelector('.focusable.focused') && document.querySelector('.focusable.focused').getAttribute('data-fkey')");
    check('directory opens with focus on first card', dirFocus === 'dir-0', dirFocus);
    await cdp.key(27, 'Escape', 'Escape');
    await cdp.waitFor("document.querySelector('.row-title') && document.querySelectorAll('#screen .card').length >= 5", 8000, 'back to home');
    const backFocus = await cdp.eval("document.querySelector('.focusable.focused') && document.querySelector('.focusable.focused').getAttribute('data-fkey')");
    check('Back returns to home and restores focus', backFocus === 'row-0-0', backFocus);

    // 4. Open series item
    await cdp.eval("document.querySelector('[data-fkey=\"row-1-0\"]').click()");
    await cdp.waitFor("document.querySelector('.hero h1') && document.querySelector('.hero h1').textContent === 'Mock Series' && document.querySelectorAll('.ep[data-ep]').length === 3", 10000, 'series item view');
    const itemInfo = JSON.parse(await cdp.eval("JSON.stringify({play: !!document.getElementById('item-play'), pills: document.querySelectorAll('.pill[data-season]').length, eps: document.querySelectorAll('.ep[data-ep]').length, focus: document.querySelector('.focusable.focused') && document.querySelector('.focusable.focused').getAttribute('data-fkey'), desc: (document.querySelector('.hero-desc')||{}).textContent})"));
    check('series item shows hero, play and episodes', itemInfo.play && itemInfo.pills === 1 && itemInfo.eps === 3, itemInfo);
    check('item loads details', /series to test episodes/.test(itemInfo.desc || ''), itemInfo.desc);
    check('item focus starts on Play', itemInfo.focus === 'item-play', itemInfo.focus);

    // 5. Play -> sources modal -> select source -> player opens
    await cdp.key(13, 'Enter', 'Enter');
    await cdp.waitFor("document.querySelectorAll('#overlay [data-src]').length >= 2", 10000, 'sources modal');
    const srcInfo = JSON.parse(await cdp.eval("JSON.stringify({count: document.querySelectorAll('#overlay [data-src]').length, focus: document.querySelector('.focusable.focused') && document.querySelector('.focusable.focused').getAttribute('data-fkey'), text: document.getElementById('overlay').textContent})"));
    check('sources modal lists episode sources', srcInfo.count >= 1 && srcInfo.focus === 'src-0', { count: srcInfo.count, focus: srcInfo.focus });
    check('episode source title shown', /S1E1/.test(srcInfo.text), srcInfo.text.slice(0, 200));

    await cdp.eval("document.querySelector('#overlay [data-src=\"0\"]').click()");
    await cdp.waitFor("!document.getElementById('player').classList.contains('hidden')", 12000, 'player opens');
    const pInfo = JSON.parse(await cdp.eval("JSON.stringify({title: document.getElementById('player-title').textContent, htmlClass: document.documentElement.className, focus: document.querySelector('.focusable.focused') && document.querySelector('.focusable.focused').getAttribute('data-fkey'), center: document.getElementById('player-center').textContent, status: document.getElementById('player-status').textContent})"));
    check('player overlay opens with title', /Mock Series/.test(pInfo.title), pInfo);
    check('player title has episode and stream', /S1E1/.test(pInfo.title) && /Resolved 1080p/.test(pInfo.title), pInfo.title);
    check('player sets html state', /player-open/.test(pInfo.htmlClass), pInfo.htmlClass);

    // 6. Subtitles menu inside player (Down arrow)
    await cdp.key(40, 'ArrowDown', 'ArrowDown');
    await cdp.waitFor("document.querySelectorAll('#overlay [data-sidx]').length >= 1", 5000, 'subtitles modal');
    const subInfo = JSON.parse(await cdp.eval("JSON.stringify({opts: document.querySelectorAll('#overlay [data-sidx]').length, text: document.getElementById('overlay').textContent, focus: document.querySelector('.focusable.focused') && document.querySelector('.focusable.focused').getAttribute('data-fkey')})"));
    check('subtitles menu opens in player', subInfo.opts >= 2 && subInfo.focus === 'sub-off', { opts: subInfo.opts, focus: subInfo.focus });
    await cdp.key(27, 'Escape', 'Escape');
    await cdp.waitFor("document.getElementById('overlay').classList.contains('hidden')", 3000, 'subtitle modal closes');

    // 7. Close player with Back
    await cdp.key(27, 'Escape', 'Escape');
    await cdp.waitFor("document.getElementById('player').classList.contains('hidden')", 5000, 'player closes');
    const afterClose = JSON.parse(await cdp.eval("JSON.stringify({htmlClass: document.documentElement.className, overlayHidden: document.getElementById('overlay').classList.contains('hidden'), title: document.querySelector('.hero h1') && document.querySelector('.hero h1').textContent})"));
    check('Back closes player and keeps item page', !/player-open/.test(afterClose.htmlClass) && afterClose.overlayHidden && afterClose.title === 'Mock Series', afterClose);

    // 8. Play again, external link source message
    await cdp.eval("document.getElementById('item-play').click()");
    await cdp.waitFor("document.querySelectorAll('#overlay [data-src]').length >= 2", 8000, 'sources modal 2');
    const extIdx = await cdp.eval("(function(){ var b=document.querySelectorAll('#overlay [data-src]'); for (var i=0;i<b.length;i++){ if (/Open Website/.test(b[i].textContent)) return i; } return -1; })()");
    if (extIdx >= 0) {
      await cdp.eval("document.querySelector('#overlay [data-src=\"" + extIdx + "\"]').click()");
      await cdp.waitFor("document.querySelector('#overlay .modal h2') && /External link/.test(document.querySelector('#overlay .modal h2').textContent)", 4000, 'external link message');
      check('external link source shows message', true);
      await cdp.eval("document.querySelector('#overlay [data-fkey=\"msg-ok\"]').click()");
      await cdp.waitFor("document.querySelectorAll('#overlay [data-src]').length >= 2", 8000, 'sources modal reopen');
      check('external link returns to sources', true);
      await cdp.eval("document.querySelector('#overlay [data-cancel]').click()");
      await cdp.waitFor("document.getElementById('overlay').classList.contains('hidden')", 3000, 'modal cancel');
    } else check('external link source exists', false);

    // 9. Back to home, then Search
    await cdp.key(27, 'Escape', 'Escape');
    await cdp.waitFor("document.querySelector('.row-title') && document.querySelectorAll('#screen .card').length >= 5", 8000, 'home again');
    await cdp.eval("document.querySelector('[data-fkey=\"tab-search\"]').click()");
    await cdp.waitFor("!!document.getElementById('search-input')", 4000, 'search tab');
    await cdp.eval("(function(){ var i=document.getElementById('search-input'); i.value='bun'; i.dispatchEvent(new Event('input',{bubbles:true})); document.getElementById('search-btn').click(); })()");
    await cdp.waitFor("document.querySelectorAll('#screen .grid .card').length >= 1", 10000, 'search results');
    const sRes = JSON.parse(await cdp.eval("JSON.stringify({cards: Array.from(document.querySelectorAll('#screen .grid .card .card-title')).map(e=>e.textContent), focus: document.querySelector('.focusable.focused') && document.querySelector('.focusable.focused').getAttribute('data-fkey')})"));
    check('search returns matching item', sRes.cards.length === 1 && sRes.cards[0] === 'Big Buck Bunny', sRes.cards);
    check('search focuses first result', sRes.focus === 'sres-0-0', sRes.focus);

    // 10. Open movie from search, check movie details and Play
    await cdp.key(13, 'Enter', 'Enter');
    await cdp.waitFor("document.querySelector('.hero h1') && document.querySelector('.hero h1').textContent === 'Big Buck Bunny'", 10000, 'movie item');
    const mInfo = JSON.parse(await cdp.eval("JSON.stringify({desc: (document.querySelector('.hero-desc')||{}).textContent, meta: (document.querySelector('.hero-meta')||{}).textContent, extra: (document.querySelector('.hero-extra')||{}).textContent})"));
    check('movie details render', /description of Big Buck Bunny/.test(mInfo.desc || '') && /2008/.test(mInfo.meta || '') && /Mock Director/.test(mInfo.extra || ''), mInfo);
    await cdp.key(27, 'Escape', 'Escape');
    await cdp.waitFor("!!document.getElementById('search-input')", 6000, 'back to search');
    const sFocus = await cdp.eval("document.querySelector('.focusable.focused') && document.querySelector('.focusable.focused').getAttribute('data-fkey')");
    check('search state kept after back', sFocus === 'sres-0-0', sFocus);

    // 11. Add-ons tab
    await cdp.eval("document.querySelector('[data-fkey=\"tab-addons\"]').click()");
    await cdp.waitFor("document.querySelectorAll('.addon-card').length >= 1", 5000, 'addons tab');
    const aInfo = JSON.parse(await cdp.eval("JSON.stringify({name: document.querySelector('.addon-name').textContent, btns: document.querySelectorAll('.addon-card .btn').length, meta: document.querySelector('.addon-meta').textContent})"));
    check('addon card lists mock addon', /Mock Flix/.test(aInfo.name) && aInfo.btns === 3 && /3111|3110/.test(aInfo.meta), aInfo);

    // 12. Settings tab
    await cdp.eval("document.querySelector('[data-fkey=\"tab-settings\"]').click()");
    await cdp.waitFor("!!document.getElementById('set-language') && !!document.getElementById('set-signature')", 5000, 'settings tab');
    check('settings render', true);
    const langVal = await cdp.eval("document.getElementById('set-language').value");
    check('settings show saved language', langVal === 'en', langVal);

    // 13. Live tab (empty state, no crash)
    await cdp.eval("document.querySelector('[data-fkey=\"tab-live\"]').click()");
    await cdp.waitFor("document.querySelector('.page-title') && document.querySelector('.page-title').textContent === 'Live TV'", 5000, 'live tab');
    check('live tab renders', true);

    // 14. JS errors / console errors?
    const exceptions = cdp.events.filter((e) => e.method === 'Runtime.exceptionThrown');
    check('no uncaught JS exceptions', exceptions.length === 0, exceptions.map((e) => e.params.exceptionDetails && e.params.exceptionDetails.text));

    cdp.close();
  } catch (err) {
    failed++;
    console.log('FAIL - flow error :: ' + (err && err.stack ? err.stack : err));
  } finally {
    try { chrome.kill(); } catch (e) {}
    try { fs.rmSync(profileDir, { recursive: true, force: true }); } catch (e) {}
    console.log('\n' + passed + ' passed, ' + failed + ' failed');
    process.exit(failed ? 1 : 0);
  }
})();

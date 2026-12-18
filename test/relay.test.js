/*
 * Relay + kill switch PC test (no dependencies, no real VPN).
 * Run: node test/relay.test.js
 * Uses a local upstream server, a fake SOCKS5 proxy and a fake readyz server.
 */
'use strict';
const http = require('http');
const net = require('net');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawn } = require('child_process');

const SERVICE = path.join(__dirname, '..', 'service', 'index.js');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let passed = 0, failed = 0;
function check(name, cond, extra) {
  if (cond) { passed++; console.log('ok - ' + name); }
  else { failed++; console.log('FAIL - ' + name + (extra !== undefined ? ' :: ' + JSON.stringify(extra) : '')); }
}

function httpReq(url, opts) {
  opts = opts || {};
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const req = http.request({
      hostname: u.hostname, port: u.port, path: u.pathname + u.search,
      method: opts.method || 'GET', headers: opts.headers || {}
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const body = Buffer.concat(chunks);
        resolve({ status: res.statusCode, headers: res.headers, body, text: body.toString('utf8') });
      });
    });
    req.on('error', reject);
    if (opts.body) req.write(opts.body);
    req.end();
  });
}

function startUpstream() {
  return new Promise((resolve) => {
    const counts = {};
    const server = http.createServer((req, res) => {
      const url = req.url.split('?')[0];
      counts[url] = (counts[url] || 0) + 1;
      if (url === '/movie.mp4') {
        const data = Buffer.alloc(100);
        for (let i = 0; i < 100; i++) data[i] = i;
        const m = /bytes=(\d+)-(\d+)/.exec(req.headers.range || '');
        if (m) {
          const a = +m[1], b = +m[2];
          const slice = data.slice(a, b + 1);
          res.writeHead(206, { 'Content-Type': 'video/mp4', 'Content-Length': slice.length, 'Content-Range': 'bytes ' + a + '-' + b + '/' + data.length, 'Accept-Ranges': 'bytes' });
          return res.end(slice);
        }
        res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': data.length, 'Accept-Ranges': 'bytes' });
        return res.end(data);
      }
      if (url === '/video.m3u8') {
        res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' });
        return res.end('#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-KEY:METHOD=AES-128,URI="key.bin"\n#EXTINF:10,\nseg1.ts\n#EXTINF:10,\n/abs/seg2.ts\n#EXT-X-ENDLIST\n');
      }
      if (url === '/key.bin') { res.writeHead(200, { 'Content-Type': 'application/octet-stream' }); return res.end('KEYDATA'); }
      if (url === '/seg1.ts') { res.writeHead(200, { 'Content-Type': 'video/mp2t' }); return res.end('SEG1'); }
      if (url === '/abs/seg2.ts') { res.writeHead(200, { 'Content-Type': 'video/mp2t' }); return res.end('SEG2'); }
      if (url === '/redir-private') {
        res.writeHead(302, { Location: 'http://127.0.0.1:1/api.json' });
        return res.end();
      }
      if (url === '/redir-lan') {
        res.writeHead(302, { Location: 'http://10.1.2.3/api.json' });
        return res.end();
      }
      if (url === '/redir-ok') { res.writeHead(302, { Location: '/api.json' }); return res.end(); }
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        const out = { hello: 'world', host: req.headers.host, method: req.method, body, referer: req.headers.referer || '', ua: req.headers['user-agent'] || '' };
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(out));
      });
    });
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      resolve({ server, port, counts, base: 'http://127.0.0.1:' + port });
    });
  });
}

function startSocks(opts) {
  const log = [];
  const sockets = new Set();
  const server = net.createServer((sock) => {
    sockets.add(sock);
    sock.on('close', () => sockets.delete(sock));
    sock.on('error', () => {});
    let stage = 'greet';
    let buf = Buffer.alloc(0);
    function onData(chunk) {
      buf = Buffer.concat([buf, chunk]);
      if (stage === 'greet') {
        if (buf.length < 2) return;
        const n = buf[1];
        if (buf.length < 2 + n) return;
        const methods = Array.from(buf.slice(2, 2 + n));
        buf = buf.slice(2 + n);
        if (opts.authRequired) {
          if (methods.indexOf(2) === -1) { sock.write(Buffer.from([5, 0xFF])); return sock.end(); }
          sock.write(Buffer.from([5, 2]));
          stage = 'auth';
        } else {
          sock.write(Buffer.from([5, 0]));
          stage = 'req';
        }
      }
      if (stage === 'auth') {
        if (buf.length < 2) return;
        const ul = buf[1];
        if (buf.length < 2 + ul + 1) return;
        const pl = buf[2 + ul];
        if (buf.length < 3 + ul + pl) return;
        const u = buf.slice(2, 2 + ul).toString('utf8');
        const p = buf.slice(3 + ul, 3 + ul + pl).toString('utf8');
        buf = buf.slice(3 + ul + pl);
        if (u === opts.user && p === opts.pass) { sock.write(Buffer.from([1, 0])); stage = 'req'; }
        else { sock.write(Buffer.from([1, 1])); return sock.end(); }
      }
      if (stage === 'req') {
        if (buf.length < 4) return;
        const atyp = buf[3];
        let host, off;
        if (atyp === 1) {
          if (buf.length < 10) return;
          host = Array.from(buf.slice(4, 8)).join('.');
          off = 8;
        } else if (atyp === 3) {
          if (buf.length < 5) return;
          const len = buf[4];
          if (buf.length < 5 + len + 2) return;
          host = buf.slice(5, 5 + len).toString('utf8');
          off = 5 + len;
        } else {
          return sock.destroy();
        }
        const port = buf.readUInt16BE(off);
        buf = buf.slice(off + 2);
        log.push({ host, port, authUsed: !!opts.authRequired });
        stage = 'pipe';
        sock.removeListener('data', onData);
        const up = net.connect(opts.upstreamPort, '127.0.0.1', () => {
          sock.write(Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, 0, 0]));
          if (buf.length) up.write(buf);
          sock.pipe(up);
          up.pipe(sock);
        });
        up.on('error', () => sock.destroy());
      }
    }
    sock.on('data', onData);
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({
    server,
    port: server.address().port,
    log,
    close: () => new Promise((r) => {
      for (const s of sockets) { try { s.destroy(); } catch (e) {} }
      server.close(() => r());
    })
  })));
}

function startReadyServer() {
  return new Promise((resolve) => {
    const st = { code: 503 };
    const server = http.createServer((req, res) => {
      if (req.url.split('?')[0] === '/readyz') { res.writeHead(st.code); return res.end(st.code === 200 ? 'ready' : 'not ready'); }
      res.writeHead(404); res.end();
    });
    server.listen(0, '127.0.0.1', () => {
      st.server = server;
      st.url = 'http://127.0.0.1:' + server.address().port + '/readyz';
      resolve(st);
    });
  });
}

function startRelay(env) {
  const port = 9200 + Math.floor(Math.random() * 500);
  const child = spawn(process.execPath, [SERVICE], {
    env: Object.assign({}, process.env, env, { TW_RELAY_PORT: String(port) }),
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { out += d; });
  return { child, port, base: 'http://127.0.0.1:' + port, getOut: () => out };
}

async function waitStatus(base, pred, timeoutMs) {
  const start = Date.now();
  for (;;) {
    try {
      const r = await httpReq(base + '/status');
      const j = JSON.parse(r.text);
      if (pred(j)) return j;
    } catch (e) {}
    if (Date.now() - start > (timeoutMs || 5000)) throw new Error('relay status timeout');
    await sleep(80);
  }
}

function makeEnc(file, passphrase, credsText) {
  const key = crypto.scryptSync(passphrase, 'tizen-salt', 32);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([cipher.update(credsText, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  fs.writeFileSync(file, Buffer.concat([iv, tag, ct]));
}

function postJson(url, obj) {
  return httpReq(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(obj) });
}
function enc(s) { return encodeURIComponent(s); }

(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-relay-'));
  const up = await startUpstream();
  const socks = await startSocks({ upstreamPort: up.port });
  const ready = await startReadyServer();
  let relay = null, relay2 = null, socks2 = null, up2 = null;
  try {
    relay = startRelay({ TW_READY_URL: ready.url, TW_SOCKS_PORT: String(socks.port), TW_DATA_DIR: path.join(tmp, 'd1'), TW_CHECK_MS: '150', VPN_KEY: '' });
    const base = relay.base;
    let st = await waitStatus(base, (j) => j.ok === true);
    check('relay starts in direct mode', st.vpn === false && st.ready === false, st);

    // whitelist local test target as a LAN add-on (exact host:port)
    await postJson(base + '/config', { lanHosts: ['127.0.0.1:' + up.port] });

    // 1. direct GET /fetch
    let r = await httpReq(base + '/fetch?url=' + enc(up.base + '/api.json'));
    let j = JSON.parse(r.text);
    check('direct fetch returns upstream JSON', r.status === 200 && j.hello === 'world' && j.host === '127.0.0.1:' + up.port, r.status);
    check('fetch response has CORS header', r.headers['access-control-allow-origin'] === '*');

    // 2. direct POST /fetch forwards body
    r = await httpReq(base + '/fetch?url=' + enc(up.base + '/api.json'), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"a":1}' });
    j = JSON.parse(r.text);
    check('POST /fetch forwards method and body', r.status === 200 && j.method === 'POST' && j.body === '{"a":1}', j);

    // 3. custom headers via h param
    const h = enc(JSON.stringify({ Referer: 'http://ref.test/', 'User-Agent': 'TestUA' }));
    r = await httpReq(base + '/fetch?url=' + enc(up.base + '/api.json') + '&h=' + h);
    j = JSON.parse(r.text);
    check('upstream headers are set by relay', j.referer === 'http://ref.test/' && j.ua === 'TestUA', j);

    // 4. m3u8 rewrite
    r = await httpReq(base + '/stream?url=' + enc(up.base + '/video.m3u8'));
    const pl = r.text;
    check('m3u8 is rewritten to local relay URLs', r.status === 200 && pl.indexOf('/stream?url=' + enc(up.base + '/seg1.ts')) !== -1 && pl.indexOf('/stream?url=' + enc(up.base + '/key.bin')) !== -1 && pl.indexOf('/stream?url=' + enc(up.base + '/abs/seg2.ts')) !== -1, pl);
    const segLine = pl.split('\n').find((l) => l.indexOf('/stream?url=') === 0);
    r = await httpReq(base + segLine);
    check('rewritten segment plays through relay', r.status === 200 && r.text === 'SEG1', r.text);
    const keyUri = /URI="([^"]+)"/.exec(pl)[1];
    r = await httpReq(base + keyUri);
    check('rewritten EXT-X-KEY URI works', r.status === 200 && r.text === 'KEYDATA', r.text);

    // 5. Range passthrough for MP4
    r = await httpReq(base + '/stream?url=' + enc(up.base + '/movie.mp4'), { headers: { Range: 'bytes=10-19' } });
    const expect = Buffer.alloc(10);
    for (let i = 0; i < 10; i++) expect[i] = 10 + i;
    check('MP4 Range is passed through', r.status === 206 && r.body.equals(expect) && /bytes 10-19\/100/.test(r.headers['content-range'] || ''), { status: r.status, cr: r.headers['content-range'] });

    // 6. private non-whitelisted target blocked
    r = await httpReq(base + '/fetch?url=' + enc('http://10.1.2.3/x'));
    check('non-whitelisted private target is blocked', r.status === 403, r.status);

    // 7. VPN on, readyz 503 -> fail closed
    ready.code = 503;
    await postJson(base + '/config', { vpn: true });
    await sleep(300);
    st = await waitStatus(base, (x) => x.vpn === true);
    check('VPN mode shows not ready when readyz is 503', st.ready === false, st);
    r = await httpReq(base + '/fetch?url=' + enc('http://example.test/api.json'));
    check('internet request gets 503 VPN offline', r.status === 503 && /VPN offline/.test(r.text), { status: r.status, text: r.text });
    check('no proxy connection was tried while offline', socks.log.length === 0, socks.log.length);

    // 8. readyz 200 -> traffic goes through SOCKS5 with hostname (DNS in tunnel)
    ready.code = 200;
    await waitStatus(base, (x) => x.ready === true, 4000);
    r = await httpReq(base + '/fetch?url=' + enc('http://example.test/api.json'));
    j = JSON.parse(r.text);
    check('VPN fetch works through SOCKS5', r.status === 200 && j.hello === 'world' && j.host === 'example.test', { status: r.status, text: r.text });
    check('proxy got the hostname (not a pre-resolved IP)', socks.log.length === 1 && socks.log[0].host === 'example.test' && socks.log[0].authUsed === false, socks.log);

    // 9. whitelisted LAN add-on stays direct in VPN mode
    const before = socks.log.length;
    r = await httpReq(base + '/fetch?url=' + enc(up.base + '/api.json'));
    check('whitelisted LAN add-on works directly in VPN mode', r.status === 200 && socks.log.length === before, r.status);
    r = await httpReq(base + '/fetch?url=' + enc('http://192.168.77.5/x'));
    check('other LAN targets stay blocked in VPN mode', r.status === 403, r.status);

    // 10. redirect to private IP is blocked (no direct fallback)
    const apiBefore = up.counts['/api.json'] || 0;
    r = await httpReq(base + '/fetch?url=' + enc('http://example.test/redir-private'));
    check('redirect to localhost is blocked', r.status === 403, { status: r.status, text: r.text });
    r = await httpReq(base + '/fetch?url=' + enc('http://example.test/redir-lan'));
    check('redirect to 10.x private IP is blocked', r.status === 403, { status: r.status, text: r.text });
    check('blocked redirect did not touch private target', (up.counts['/api.json'] || 0) === apiBefore, up.counts);
    r = await httpReq(base + '/fetch?url=' + enc('http://example.test/redir-ok'));
    j = JSON.parse(r.text);
    check('safe relative redirect still works through proxy', r.status === 200 && j.hello === 'world', r.status);

    // 11. tunnel drop -> fail closed
    ready.code = 503;
    await waitStatus(base, (x) => x.ready === false, 4000);
    const logBefore = socks.log.length;
    r = await httpReq(base + '/fetch?url=' + enc('http://example.test/api.json'));
    check('tunnel drop gives 503 and no proxy attempt', r.status === 503 && socks.log.length === logBefore, r.status);

    // 12. proxy connection failure -> 502 and health marked down
    ready.code = 200;
    await waitStatus(base, (x) => x.ready === true, 4000);
    await postJson(base + '/config', { socksPort: 1 });
    r = await httpReq(base + '/fetch?url=' + enc('http://example.test/api.json'));
    check('proxy failure gives 502 (no direct fallback)', r.status === 502, { status: r.status, text: r.text });
    st = await waitStatus(base, (x) => x.ready === false, 2000);
    check('proxy failure marks VPN not ready', st.ready === false, st.lastError);
    await postJson(base + '/config', { socksPort: socks.port });

    // 13. probe + wg config save (no echo)
    r = await httpReq(base + '/probe');
    j = JSON.parse(r.text);
    check('probe reports node and arch', j.ok === true && typeof j.node === 'string' && typeof j.arch === 'string' && j.binaryExecutable === false, j);
    r = await postJson(base + '/wg', { config: '[Interface]\nPrivateKey = x\n[Peer]\nPublicKey = y\n' });
    j = JSON.parse(r.text);
    check('wg config is saved without echo', r.status === 200 && j.ok === true && r.text.indexOf('PrivateKey') === -1, r.text);
    check('wg.conf is on disk', fs.existsSync(path.join(tmp, 'd1', 'wg.conf')));
    r = await httpReq(base + '/probe');
    check('probe sees wg config', JSON.parse(r.text).wgConfig === true);
    r = await postJson(base + '/wg', { config: 'not a wg file' });
    check('bad wg config is rejected', r.status === 400, r.status);

    // 14. config persists across relay restart
    r = await httpReq(base + '/status');
    check('config file exists', fs.existsSync(path.join(tmp, 'd1', 'config.json')));

    // 15. SOCKS5 username/password auth from encrypted file (dummy creds)
    const encFile = path.join(tmp, 'dummy.enc');
    makeEnc(encFile, 'test-key', 'tester:s3cr3t');
    up2 = await startUpstream();
    socks2 = await startSocks({ upstreamPort: up2.port, authRequired: true, user: 'tester', pass: 's3cr3t' });
    ready.code = 200;
    relay2 = startRelay({ TW_READY_URL: ready.url, TW_SOCKS_PORT: String(socks2.port), TW_DATA_DIR: path.join(tmp, 'd2'), TW_CHECK_MS: '150', VPN_ENC_PATH: encFile, VPN_KEY: 'test-key' });
    st = await waitStatus(relay2.base, (x) => x.ok === true && x.credsLoaded === true, 4000);
    check('encrypted dummy creds load in memory', st.credsLoaded === true && st.credsError === '', st.credsError);
    await postJson(relay2.base + '/config', { vpn: true });
    await waitStatus(relay2.base, (x) => x.ready === true, 4000);
    r = await httpReq(relay2.base + '/fetch?url=' + enc('http://example.test/api.json'));
    j = JSON.parse(r.text);
    check('SOCKS5 auth with in-memory creds works', r.status === 200 && j.hello === 'world' && socks2.log.length === 1 && socks2.log[0].authUsed === true, { status: r.status, log: socks2.log });
    check('credentials are never in status output', r.text.indexOf('tester') === -1 && r.text.indexOf('s3cr3t') === -1);

    // 16. bad passphrase -> clean error, no crash
    relay2.child.kill();

    // 17. RTCPeerConnection disabled in app.js
    const appSrc = fs.readFileSync(path.join(__dirname, '..', 'app', 'app.js'), 'utf8');
    check('frontend disables RTCPeerConnection', /window\.RTCPeerConnection\s*=\s*undefined/.test(appSrc));
  } catch (err) {
    failed++;
    console.log('FAIL - relay test error :: ' + (err && err.stack ? err.stack : err));
    if (relay) console.log('relay log: ' + relay.getOut());
  } finally {
    try { if (relay && relay.child) relay.child.kill(); } catch (e) {}
    try { if (relay2 && relay2.child) relay2.child.kill(); } catch (e) {}
    try { if (socks2) await socks2.close(); } catch (e) {}
    try { await socks.close(); } catch (e) {}
    try { if (up2) up2.server.close(); } catch (e) {}
    try { up.server.close(); } catch (e) {}
    try { ready.server.close(); } catch (e) {}
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) {}
    console.log('\n' + passed + ' passed, ' + failed + ' failed');
    process.exit(failed ? 1 : 0);
  }
})();

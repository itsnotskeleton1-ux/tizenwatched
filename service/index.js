/*
 * TizenWatched local relay + VPN kill switch (TizenBrew serviceFile).
 *
 * TizenBrew loads serviceFile alone in a VM, so this file is self-contained
 * (no relative require). It runs on old Tizen Node and on desktop Node.
 *
 * Modes:
 *   vpn off : requests go direct; LAN/private targets only if in lanHosts.
 *   vpn on  : internet requests go ONLY through the local SOCKS5 proxy
 *             (wireproxy). If wireproxy's /readyz is not 200, every internet
 *             request gets 503 "VPN offline". There is no direct fallback.
 *             Redirects are checked again at every hop.
 *
 * Proxy credentials are decrypted in memory only (AES-256-GCM) and are
 * never logged, returned, or written to disk.
 */
(function () {
  'use strict';

  var http = require('http');
  var https = require('https');
  var net = require('net');
  var tls = require('tls');
  var fs = require('fs');
  var path = require('path');
  var crypto = require('crypto');
  var urlMod = require('url');

  var env = (typeof process !== 'undefined' && process.env) ? process.env : {};

  function firstNum(v, def) {
    var n = parseInt(v, 10);
    return isNaN(n) ? def : n;
  }
  function toBuf(arr) {
    return Buffer.from ? Buffer.from(arr) : new Buffer(arr);
  }

  var RELAY_PORT = firstNum(env.TW_RELAY_PORT, 9180);
  var RELAY_HOST = env.TW_RELAY_HOST || '127.0.0.1';
  var READY_URL = env.TW_READY_URL || 'http://127.0.0.1:9080/readyz';
  var CHECK_MS = firstNum(env.TW_CHECK_MS, 3000);
  var DATA_DIR = env.TW_DATA_DIR || defaultDataDir();
  var DEFAULT_SOCKS_HOST = env.TW_SOCKS_HOST || '127.0.0.1';
  var DEFAULT_SOCKS_PORT = firstNum(env.TW_SOCKS_PORT, 25344);
  var DEFAULT_UA = 'Mozilla/5.0 (SMART-TV; Linux; Tizen) AppleWebKit/537.36 (KHTML, like Gecko) Version/6.0 TV Safari/537.36';

  function defaultDataDir() {
    try {
      if (fs.existsSync('/home/owner/share')) return '/home/owner/share/tizenwatched';
    } catch (e) {}
    var cwd = (typeof process !== 'undefined' && process.cwd) ? process.cwd() : '.';
    return path.join(cwd, '.tw-data');
  }

  function mkdirp(dir) {
    try {
      if (fs.existsSync(dir)) return;
      var parent = path.dirname(dir);
      if (parent && parent !== dir && !fs.existsSync(parent)) mkdirp(parent);
      fs.mkdirSync(dir);
    } catch (e) {}
  }

  /* ---------------------------------------------------------------- */
  /* Config + health state                                            */
  /* ---------------------------------------------------------------- */

  var cfg = {
    vpn: false,
    socksHost: DEFAULT_SOCKS_HOST,
    socksPort: DEFAULT_SOCKS_PORT,
    lanHosts: []
  };
  var health = { ready: false, lastCheck: 0, lastError: 'not checked', checking: false };

  function loadConfig() {
    try {
      var p = path.join(DATA_DIR, 'config.json');
      if (fs.existsSync(p)) {
        var j = JSON.parse(fs.readFileSync(p, 'utf8'));
        if (j && typeof j === 'object') {
          if (typeof j.vpn === 'boolean') cfg.vpn = j.vpn;
          if (typeof j.socksHost === 'string' && j.socksHost) cfg.socksHost = j.socksHost;
          if (typeof j.socksPort === 'number' && j.socksPort > 0 && j.socksPort < 65536) cfg.socksPort = j.socksPort;
          if (Object.prototype.toString.call(j.lanHosts) === '[object Array]') {
            cfg.lanHosts = j.lanHosts.filter(function (h) { return typeof h === 'string' && h.length > 0; });
          }
        }
      }
    } catch (e) {}
    if (env.TW_VPN === '1') cfg.vpn = true;
  }

  function saveConfig() {
    try {
      mkdirp(DATA_DIR);
      fs.writeFileSync(path.join(DATA_DIR, 'config.json'), JSON.stringify(cfg, null, 2));
    } catch (e) {}
  }

  /* ---------------------------------------------------------------- */
  /* Proxy credentials (in memory only)                               */
  /* ---------------------------------------------------------------- */

  var credState = { loaded: false, ok: false, error: '', user: null, pass: null };

  function loadProxyCreds() {
    if (credState.loaded) return credState;
    credState.loaded = true;
    var encPath = env.VPN_ENC_PATH || 'C:\\Users\\pascal\\Desktop\\userpass.enc';
    var keyText = env.VPN_KEY;
    if (!keyText) { credState.error = 'VPN_KEY is not set'; return credState; }
    try {
      if (!fs.existsSync(encPath)) { credState.error = 'Credential file not found'; return credState; }
      var buf = fs.readFileSync(encPath);
      if (buf.length < 29) { credState.error = 'Credential file is too short'; return credState; }
      var key = crypto.scryptSync(String(keyText), 'tizen-salt', 32);
      var iv = buf.subarray ? buf.subarray(0, 12) : buf.slice(0, 12);
      var tag = buf.subarray ? buf.subarray(12, 28) : buf.slice(12, 28);
      var ciphertext = buf.subarray ? buf.subarray(28) : buf.slice(28);
      var decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
      decipher.setAuthTag(tag);
      var dec = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
      var parts = dec.trim().split(':');
      dec = null;
      if (!parts[0] || parts.length < 2 || parts[1] === undefined) {
        parts = null;
        credState.error = 'Credential format is invalid';
        return credState;
      }
      var u = parts[0], p = parts[1];
      parts = null;
      credState.user = toBuf(u);
      credState.pass = toBuf(p);
      u = null; p = null;
      credState.ok = true;
      credState.error = '';
    } catch (e) {
      credState.ok = false;
      credState.user = null;
      credState.pass = null;
      credState.error = 'Credential file could not be decrypted';
    }
    return credState;
  }

  /* ---------------------------------------------------------------- */
  /* Target checks: private ranges, LAN whitelist, kill switch        */
  /* ---------------------------------------------------------------- */

  function isPrivateHost(hostname) {
    var h = String(hostname || '').toLowerCase();
    if (h.charAt(0) === '[' && h.charAt(h.length - 1) === ']') h = h.slice(1, -1);
    if (!h) return true;
    if (h === 'localhost' || /\.localhost$/.test(h)) return true;
    if (h.indexOf(':') !== -1) {
      if (h === '::1' || h === '::') return true;
      if (/^f[cd][0-9a-f]{2}:/.test(h) || /^fe80:/.test(h)) return true;
      if (/^::ffff:/.test(h)) return isPrivateHost(h.slice(7));
      return false;
    }
    var m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
    if (!m) return false;
    var a = parseInt(m[1], 10), b = parseInt(m[2], 10);
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 192 && b === 168) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 169 && b === 254) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
  }

  function isWhitelistedHost(hostname, port) {
    var h = String(hostname || '').toLowerCase();
    if (h.charAt(0) === '[' && h.charAt(h.length - 1) === ']') h = h.slice(1, -1);
    var list = cfg.lanHosts || [];
    for (var i = 0; i < list.length; i++) {
      var entry = String(list[i] || '').toLowerCase().trim();
      if (!entry) continue;
      if (entry === h || entry === h + ':' + port) return true;
    }
    return false;
  }

  function parseTarget(u) {
    var p;
    try { p = urlMod.parse(String(u || '')); } catch (e) { return null; }
    if (!p || !p.protocol || (p.protocol !== 'http:' && p.protocol !== 'https:')) return null;
    if (!p.hostname) return null;
    var port = p.port ? parseInt(p.port, 10) : (p.protocol === 'https:' ? 443 : 80);
    if (!port || port < 1 || port > 65535) return null;
    return {
      protocol: p.protocol,
      hostname: String(p.hostname).toLowerCase(),
      port: port,
      path: p.path || '/',
      hostHeader: p.host || p.hostname
    };
  }

  function decide(t) {
    if (isPrivateHost(t.hostname)) {
      if (isWhitelistedHost(t.hostname, t.port)) return { ok: true, viaProxy: false };
      return { ok: false, status: 403, message: 'Blocked: private or local address is not a whitelisted LAN add-on' };
    }
    if (!cfg.vpn) return { ok: true, viaProxy: false };
    if (!health.ready) return { ok: false, status: 503, message: 'VPN offline' };
    return { ok: true, viaProxy: true };
  }

  function makeErr(status, message) {
    return { status: status, message: message };
  }

  function markDown(msg) {
    health.ready = false;
    health.lastError = msg || 'tunnel not ready';
  }

  function checkHealth() {
    if (health.checking) return;
    var t = parseTarget(READY_URL);
    if (!t) { markDown('bad ready URL'); return; }
    health.checking = true;
    var done = false;
    function finish(ok, err) {
      if (done) return;
      done = true;
      health.checking = false;
      health.lastCheck = Date.now();
      health.ready = !!ok;
      health.lastError = ok ? '' : (err || 'not ready');
    }
    try {
      var r = http.get({ host: t.hostname, port: t.port, path: t.path }, function (res) {
        res.resume();
        if (res.statusCode === 200) finish(true, '');
        else finish(false, 'readyz HTTP ' + res.statusCode);
      });
      r.on('error', function (e) { finish(false, 'readyz ' + (e.code || 'error')); });
      r.setTimeout(2500, function () {
        try { r.abort(); } catch (e) {}
        finish(false, 'readyz timeout');
      });
    } catch (e) {
      finish(false, 'readyz error');
    }
  }

  /* ---------------------------------------------------------------- */
  /* SOCKS5 client (DNS resolved by the proxy, optional auth)         */
  /* ---------------------------------------------------------------- */

  function connectPacket(t) {
    var host = t.hostname;
    if (host.charAt(0) === '[' && host.charAt(host.length - 1) === ']') host = host.slice(1, -1);
    var m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
    var head, addr;
    if (m) {
      head = toBuf([5, 1, 0, 1]);
      addr = toBuf([parseInt(m[1], 10), parseInt(m[2], 10), parseInt(m[3], 10), parseInt(m[4], 10)]);
    } else {
      var hb = toBuf(host);
      if (hb.length > 255) return null;
      head = toBuf([5, 1, 0, 3, hb.length]);
      addr = hb;
    }
    return Buffer.concat([head, addr, toBuf([(t.port >> 8) & 255, t.port & 255])]);
  }

  function socksConnect(host, port, cb) {
    var cred = loadProxyCreds();
    var sock = net.connect({ host: cfg.socksHost, port: cfg.socksPort });
    var buf = Buffer.alloc ? Buffer.alloc(0) : new Buffer(0);
    var stage = 1;
    var done = false;

    function fail(msg) {
      if (done) return;
      done = true;
      try { sock.destroy(); } catch (e) {}
      cb(new Error(msg));
    }
    function sendConnect() {
      var pkt = connectPacket({ hostname: host, port: port });
      if (!pkt) return fail('Bad SOCKS5 target host');
      sock.write(pkt);
      stage = 2;
    }

    sock.setTimeout(15000, function () { fail('SOCKS5 timeout'); });
    sock.on('error', function (e) { fail('SOCKS5 ' + (e.code || 'error')); });
    sock.on('connect', function () {
      if (cred.ok) sock.write(toBuf([5, 2, 0, 2]));
      else sock.write(toBuf([5, 1, 0]));
    });

    function onData(chunk) {
      buf = Buffer.concat([buf, chunk]);
      if (stage === 1) {
        if (buf.length < 2) return;
        if (buf[0] !== 5) return fail('Bad SOCKS5 greeting');
        var method = buf[1];
        buf = buf.slice(2);
        if (method === 0) {
          sendConnect();
        } else if (method === 2) {
          if (!cred.ok) return fail('SOCKS5 proxy wants credentials, but none are loaded');
          var ul = cred.user.length, pl = cred.pass.length;
          if (ul > 255 || pl > 255) return fail('SOCKS5 credentials too long');
          sock.write(Buffer.concat([toBuf([1, ul]), cred.user, toBuf([pl]), cred.pass]));
          stage = 15;
        } else {
          return fail('SOCKS5 proxy refused auth method');
        }
      }
      if (stage === 15) {
        if (buf.length < 2) return;
        if (buf[0] !== 1 || buf[1] !== 0) return fail('SOCKS5 authentication failed');
        buf = buf.slice(2);
        sendConnect();
      }
      if (stage === 2) {
        if (buf.length < 5) return;
        if (buf[0] !== 5) return fail('Bad SOCKS5 reply');
        if (buf[1] !== 0) return fail('SOCKS5 connect failed (' + buf[1] + ')');
        var atyp = buf[3];
        var need;
        if (atyp === 1) need = 4 + 4 + 2;
        else if (atyp === 4) need = 4 + 16 + 2;
        else if (atyp === 3) {
          if (buf.length < 5) return;
          need = 4 + 1 + buf[4] + 2;
        } else return fail('Bad SOCKS5 address type');
        if (buf.length < need) return;
        var rest = buf.slice(need);
        if (rest.length) sock.unshift(rest);
        done = true;
        sock.removeListener('data', onData);
        sock.setTimeout(0);
        cb(null, sock);
      }
    }
    sock.on('data', onData);
  }

  /* ---------------------------------------------------------------- */
  /* Upstream requests (direct or via SOCKS5)                         */
  /* ---------------------------------------------------------------- */

  var FORBIDDEN_IN_HEADER = { host: 1, connection: 1, 'content-length': 1, 'transfer-encoding': 1, 'accept-encoding': 1 };

  function copyHeaderList(dst, src) {
    if (!src) return;
    for (var k in src) {
      if (!Object.prototype.hasOwnProperty.call(src, k)) continue;
      if (src[k] === undefined || src[k] === null) continue;
      var lk = String(k).toLowerCase();
      if (FORBIDDEN_IN_HEADER[lk]) continue;
      dst[k] = String(src[k]);
    }
  }

  function openRequest(t, reqOpts, cb) {
    var d = decide(t);
    if (!d.ok) return cb(makeErr(d.status, d.message));
    var headers = {};
    copyHeaderList(headers, reqOpts.headers);
    headers['Host'] = t.hostHeader;
    var hasUA = false;
    for (var hk in headers) {
      if (Object.prototype.hasOwnProperty.call(headers, hk) && hk.toLowerCase() === 'user-agent') hasUA = true;
    }
    if (!hasUA) headers['User-Agent'] = DEFAULT_UA;

    var called = false;
    function done(err, res) {
      if (called) return;
      called = true;
      cb(err, res);
    }

    if (d.viaProxy) {
      socksConnect(t.hostname, t.port, function (err, sock) {
        if (err) {
          markDown('proxy: ' + err.message);
          return done(makeErr(502, 'VPN proxy connection failed'));
        }
        var options = {
          host: t.hostname, port: t.port, path: t.path,
          method: reqOpts.method || 'GET', headers: headers, agent: false
        };
        var r;
        if (t.protocol === 'https:') {
          var httpsAgent = new https.Agent({ keepAlive: false });
          httpsAgent.createConnection = function () {
            return tls.connect({ socket: sock, servername: t.hostname });
          };
          options.agent = httpsAgent;
          r = https.request(options, function (res) { done(null, res); });
        } else {
          var httpAgent = new http.Agent({ keepAlive: false });
          httpAgent.createConnection = function () { return sock; };
          options.agent = httpAgent;
          r = http.request(options, function (res) { done(null, res); });
        }
        r.on('error', function (e) {
          try { sock.destroy(); } catch (e2) {}
          markDown('proxy request: ' + (e.code || 'error'));
          done(makeErr(502, 'VPN request failed'));
        });
        if (reqOpts.body) r.write(reqOpts.body);
        r.end();
      });
    } else {
      var mod = t.protocol === 'https:' ? https : http;
      var options2 = {
        host: t.hostname, port: t.port, path: t.path,
        method: reqOpts.method || 'GET', headers: headers
      };
      var r2 = mod.request(options2, function (res) { done(null, res); });
      r2.on('error', function (e) { done(makeErr(502, 'Upstream request failed: ' + (e.code || 'error'))); });
      if (reqOpts.body) r2.write(reqOpts.body);
      r2.end();
    }
  }

  function fetchUpstream(u, reqOpts, depth, cb) {
    if (depth > 5) return cb(makeErr(502, 'Too many redirects'));
    var t = parseTarget(u);
    if (!t) return cb(makeErr(400, 'Bad URL'));
    openRequest(t, reqOpts, function (err, res) {
      if (err) return cb(err);
      var st = res.statusCode;
      if (st >= 300 && st < 400 && res.headers.location) {
        var next;
        try { next = urlMod.resolve(u, res.headers.location); } catch (e) { next = null; }
        res.resume();
        if (!next) return cb(makeErr(502, 'Bad redirect'));
        return fetchUpstream(next, reqOpts, depth + 1, cb);
      }
      cb(null, res, u);
    });
  }

  /* ---------------------------------------------------------------- */
  /* HLS playlist rewrite                                             */
  /* ---------------------------------------------------------------- */

  function relayStreamUrl(abs, hEnc) {
    return '/stream?url=' + encodeURIComponent(abs) + (hEnc ? '&h=' + hEnc : '');
  }

  function rewriteM3u8(text, baseUrl, hEnc) {
    var lines = String(text).split(/\r?\n/);
    var out = [];
    for (var i = 0; i < lines.length; i++) {
      var line = lines[i];
      var t = line.trim();
      if (!t) { out.push(line); continue; }
      if (t.charAt(0) === '#') {
        out.push(line.replace(/URI="([^"]+)"/g, function (m, uri) {
          var abs;
          try { abs = urlMod.resolve(baseUrl, uri); } catch (e) { abs = uri; }
          return 'URI="' + relayStreamUrl(abs, hEnc) + '"';
        }));
      } else {
        var abs2;
        try { abs2 = urlMod.resolve(baseUrl, t); } catch (e) { abs2 = t; }
        out.push(relayStreamUrl(abs2, hEnc));
      }
    }
    return out.join('\n');
  }

  /* ---------------------------------------------------------------- */
  /* HTTP server                                                      */
  /* ---------------------------------------------------------------- */

  var BODY_LIMIT = 16 * 1024 * 1024;
  var M3U8_LIMIT = 8 * 1024 * 1024;

  function setCors(res) {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'content-type, range');
    res.setHeader('Access-Control-Expose-Headers', 'content-range, content-length, accept-ranges, content-type');
    res.setHeader('Cache-Control', 'no-store');
  }

  function json(res, status, obj) {
    var body = JSON.stringify(obj);
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(body);
  }

  function readBody(req, limit, cb) {
    var chunks = [], total = 0, stopped = false;
    req.on('data', function (c) {
      if (stopped) return;
      total += c.length;
      if (total > limit) {
        stopped = true;
        cb(makeErr(413, 'Request body too large'));
        try { req.destroy(); } catch (e) {}
        return;
      }
      chunks.push(c);
    });
    req.on('end', function () { if (!stopped) cb(null, Buffer.concat(chunks)); });
    req.on('error', function () { if (!stopped) { stopped = true; cb(makeErr(400, 'Request body error')); } });
  }

  function parseH(hRaw) {
    if (!hRaw) return {};
    try {
      var o = JSON.parse(String(hRaw));
      if (o && typeof o === 'object' && !(Object.prototype.toString.call(o) === '[object Array]')) return o;
    } catch (e) {}
    return {};
  }

  function buildUpstreamHeaders(req, hRaw) {
    var headers = {};
    copyHeaderList(headers, parseH(hRaw));
    if (req.headers && req.headers.range) headers['Range'] = String(req.headers.range);
    if (req.method === 'POST' && req.headers && req.headers['content-type']) {
      headers['Content-Type'] = String(req.headers['content-type']);
    }
    return headers;
  }

  function handleFetch(req, res, query) {
    var target = query.url;
    if (!target || typeof target !== 'string') return json(res, 400, { error: 'Missing url' });
    var headers = buildUpstreamHeaders(req, query.h);
    function run(body) {
      fetchUpstream(target, { method: req.method === 'POST' ? 'POST' : 'GET', headers: headers, body: body }, 0, function (err, up, finalUrl) {
        if (err) return json(res, err.status || 502, { error: err.message });
        var chunks = [], total = 0, stopped = false;
        up.on('data', function (c) {
          if (stopped) return;
          total += c.length;
          if (total > BODY_LIMIT) {
            stopped = true;
            try { up.destroy(); } catch (e) {}
            return json(res, 502, { error: 'Response too large' });
          }
          chunks.push(c);
        });
        up.on('end', function () {
          if (stopped) return;
          var out = Buffer.concat(chunks);
          var hdrs = { 'Content-Type': up.headers['content-type'] || 'application/octet-stream' };
          res.writeHead(up.statusCode || 502, hdrs);
          res.end(out);
        });
        up.on('error', function () {
          if (stopped) return;
          stopped = true;
          json(res, 502, { error: 'Upstream response error' });
        });
      });
    }
    if (req.method === 'POST') {
      readBody(req, BODY_LIMIT, function (e, body) {
        if (e) return json(res, e.status || 400, { error: e.message });
        run(body);
      });
    } else {
      req.resume();
      run(null);
    }
  }

  function handleStream(req, res, query) {
    var target = query.url;
    if (!target || typeof target !== 'string') return json(res, 400, { error: 'Missing url' });
    var hRaw = query.h ? String(query.h) : '';
    var hEnc = hRaw ? encodeURIComponent(hRaw) : '';
    var headers = buildUpstreamHeaders(req, hRaw);
    req.resume();
    fetchUpstream(target, { method: 'GET', headers: headers }, 0, function (err, up, finalUrl) {
      if (err) return json(res, err.status || 502, { error: err.message });
      var ct = String(up.headers['content-type'] || '');
      var finalPath = '';
      try { finalPath = urlMod.parse(finalUrl || target).pathname || ''; } catch (e) {}
      var isM3u8 = /mpegurl/i.test(ct) || /\.m3u8$/i.test(finalPath);
      if (isM3u8 && (up.statusCode === 200 || up.statusCode === 206)) {
        var chunks = [], total = 0, stopped = false;
        up.on('data', function (c) {
          if (stopped) return;
          total += c.length;
          if (total > M3U8_LIMIT) {
            stopped = true;
            try { up.destroy(); } catch (e) {}
            return json(res, 502, { error: 'Playlist too large' });
          }
          chunks.push(c);
        });
        up.on('end', function () {
          if (stopped) return;
          var text = Buffer.concat(chunks).toString('utf8');
          var out = rewriteM3u8(text, finalUrl || target, hEnc);
          res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' });
          res.end(out);
        });
        up.on('error', function () {
          if (stopped) return;
          stopped = true;
          json(res, 502, { error: 'Upstream response error' });
        });
        return;
      }
      var outHeaders = {};
      var pass = ['content-type', 'content-length', 'content-range', 'accept-ranges', 'cache-control', 'last-modified', 'etag'];
      for (var i = 0; i < pass.length; i++) {
        if (up.headers[pass[i]] !== undefined) outHeaders[pass[i]] = up.headers[pass[i]];
      }
      res.writeHead(up.statusCode || 502, outHeaders);
      up.pipe(res);
      up.on('error', function () { try { res.destroy(); } catch (e) {} });
      res.on('close', function () { try { up.destroy(); } catch (e) {} });
    });
  }

  /* ---------------------------------------------------------------- */
  /* HUHU.TO site proxy (same-origin page for the TV browser)         */
  /* ---------------------------------------------------------------- */

  var SITE_ORIGIN = 'https://huhu.to';

  function rewriteSiteLocation(loc) {
    if (!loc) return loc;
    var s = String(loc);
    var low = s.toLowerCase();
    var hosts = ['https://huhu.to', 'http://huhu.to', 'https://www.huhu.to', 'http://www.huhu.to'];
    for (var i = 0; i < hosts.length; i++) {
      if (low === hosts[i]) return '/';
      if (low.indexOf(hosts[i] + '/') === 0) return s.slice(hosts[i].length);
    }
    return s;
  }

  function proxySite(req, res) {
    var method = String(req.method || 'GET').toUpperCase();
    if (method !== 'GET' && method !== 'HEAD' && method !== 'POST') {
      return json(res, 405, { error: 'Method not allowed' });
    }
    var target = SITE_ORIGIN + (req.url || '/');
    var headers = {};
    var srcH = (req && req.headers) || {};
    var keep = ['accept', 'accept-language', 'user-agent', 'cookie', 'range', 'content-type', 'if-none-match', 'if-modified-since', 'cache-control'];
    for (var i = 0; i < keep.length; i++) {
      if (srcH[keep[i]] !== undefined) headers[keep[i]] = String(srcH[keep[i]]);
    }
    try {
      if (srcH.origin) headers['Origin'] = SITE_ORIGIN;
      if (srcH.referer) {
        var mRef = /^https?:\/\/[^\/]+(\/.*)?$/i.exec(String(srcH.referer));
        if (mRef) headers['Referer'] = SITE_ORIGIN + (mRef[1] || '/');
      }
    } catch (e) {}
    function run(body) {
      fetchUpstream(target, { method: method, headers: headers, body: body }, 0, function (err, up, finalUrl) {
        if (err) return json(res, err.status || 502, { error: err.message });
        var ct = String(up.headers['content-type'] || '');
        var finalPath = '';
        try { finalPath = urlMod.parse(finalUrl || target).pathname || ''; } catch (e) {}
        var isM3u8 = /mpegurl/i.test(ct) || /\.m3u8$/i.test(finalPath);
        if (isM3u8 && (up.statusCode === 200 || up.statusCode === 206) && method !== 'HEAD') {
          var chunks = [], total = 0, stopped = false;
          up.on('data', function (c) {
            if (stopped) return;
            total += c.length;
            if (total > M3U8_LIMIT) {
              stopped = true;
              try { up.destroy(); } catch (e) {}
              return json(res, 502, { error: 'Playlist too large' });
            }
            chunks.push(c);
          });
          up.on('end', function () {
            if (stopped) return;
            var text = Buffer.concat(chunks).toString('utf8');
            var out = rewriteM3u8(text, finalUrl || target, '');
            res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl', 'Cache-Control': 'no-store' });
            res.end(out);
          });
          up.on('error', function () {
            if (stopped) return;
            stopped = true;
            json(res, 502, { error: 'Upstream response error' });
          });
          return;
        }
        var outHeaders = {};
        var pass = ['content-type', 'content-length', 'content-range', 'accept-ranges', 'cache-control', 'last-modified', 'etag'];
        for (var j = 0; j < pass.length; j++) {
          if (up.headers[pass[j]] !== undefined) outHeaders[pass[j]] = up.headers[pass[j]];
        }
        try {
          if (up.headers['set-cookie']) outHeaders['Set-Cookie'] = up.headers['set-cookie'];
          if (up.headers.location) outHeaders['Location'] = rewriteSiteLocation(up.headers.location);
        } catch (e) {}
        res.writeHead(up.statusCode || 502, outHeaders);
        up.pipe(res);
        up.on('error', function () { try { res.destroy(); } catch (e) {} });
        res.on('close', function () { try { up.destroy(); } catch (e) {} });
      });
    }
    if (method === 'POST') {
      readBody(req, BODY_LIMIT, function (e, body) {
        if (e) return json(res, e.status || 400, { error: e.message });
        run(body);
      });
    } else {
      req.resume();
      run(null);
    }
  }

  function applyConfig(body) {
    if (!body || typeof body !== 'object') return;
    if (typeof body.vpn === 'boolean') cfg.vpn = body.vpn;
    if (typeof body.socksHost === 'string' && body.socksHost) cfg.socksHost = body.socksHost;
    if (typeof body.socksPort === 'number' && body.socksPort > 0 && body.socksPort < 65536) cfg.socksPort = body.socksPort;
    if (Object.prototype.toString.call(body.lanHosts) === '[object Array]') {
      var clean = [];
      for (var i = 0; i < body.lanHosts.length; i++) {
        var h = String(body.lanHosts[i] || '').trim();
        if (h && clean.indexOf(h) === -1) clean.push(h);
      }
      cfg.lanHosts = clean;
    }
    saveConfig();
    if (cfg.vpn) checkHealth();
  }

  function statusObj() {
    loadProxyCreds();
    return {
      ok: true,
      vpn: cfg.vpn,
      ready: health.ready,
      allowLanHosts: cfg.lanHosts,
      socksHost: cfg.socksHost,
      socksPort: cfg.socksPort,
      lastCheck: health.lastCheck,
      lastError: health.lastError,
      credsLoaded: credState.ok,
      credsError: credState.error,
      node: process.version,
      arch: process.arch
    };
  }

  function probeObj() {
    var binPath = path.join(DATA_DIR, 'wireproxy');
    var binaryExists = false, binaryExecutable = false;
    try { binaryExists = fs.existsSync(binPath); } catch (e) {}
    if (binaryExists) {
      try { fs.accessSync(binPath, fs.X_OK); binaryExecutable = true; } catch (e) { binaryExecutable = false; }
    }
    var crashMarker = false, wgConfig = false;
    try { crashMarker = fs.existsSync(path.join(DATA_DIR, 'wireproxy.crashed')); } catch (e) {}
    try { wgConfig = fs.existsSync(path.join(DATA_DIR, 'wg.conf')); } catch (e) {}
    return {
      ok: true,
      node: process.version,
      arch: process.arch,
      platform: process.platform,
      dataDir: DATA_DIR,
      binaryPath: binPath,
      binaryExists: binaryExists,
      binaryExecutable: binaryExecutable,
      crashMarker: crashMarker,
      wgConfig: wgConfig,
      credsLoaded: credState.ok,
      credsError: credState.error
    };
  }

  function saveWgConfig(body, res) {
    var text = body && typeof body.config === 'string' ? body.config : '';
    if (text.indexOf('[Interface]') === -1 || text.indexOf('[Peer]') === -1 || text.length > 65536) {
      return json(res, 400, { error: 'Invalid WireGuard config' });
    }
    try {
      mkdirp(DATA_DIR);
      var p = path.join(DATA_DIR, 'wg.conf');
      fs.writeFileSync(p, text);
      try { fs.chmodSync(p, 384); } catch (e) {}
      json(res, 200, { ok: true, saved: true });
    } catch (e) {
      json(res, 500, { error: 'Could not save WireGuard config' });
    }
  }

  var server = http.createServer(function (req, res) {
    setCors(res);
    // When bound to the LAN, only private/loopback clients may use the relay.
    try {
      var remote = String((req.socket && req.socket.remoteAddress) || '');
      if (!isPrivateHost(remote)) return json(res, 403, { error: 'Forbidden' });
    } catch (e) {}
    if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
    var parsed;
    try { parsed = urlMod.parse(req.url || '/', true); } catch (e) { return json(res, 400, { error: 'Bad request URL' }); }
    var pathname = parsed.pathname || '/';
    var query = parsed.query || {};
    try {
      if (req.method === 'GET' && pathname === '/status') return json(res, 200, statusObj());
      if (req.method === 'GET' && pathname === '/') {
        var accept = String((req.headers && req.headers.accept) || '');
        if (/text\/html/i.test(accept)) return proxySite(req, res);
        return json(res, 200, statusObj());
      }
      if (req.method === 'GET' && pathname === '/probe') return json(res, 200, probeObj());
      if (req.method === 'POST' && pathname === '/config') {
        return readBody(req, 1024 * 1024, function (e, buf) {
          if (e) return json(res, e.status || 400, { error: e.message });
          var body;
          try { body = JSON.parse(buf.toString('utf8') || '{}'); } catch (e2) { return json(res, 400, { error: 'Bad JSON' }); }
          applyConfig(body);
          json(res, 200, statusObj());
        });
      }
      if (req.method === 'POST' && pathname === '/wg') {
        return readBody(req, 1024 * 1024, function (e, buf) {
          if (e) return json(res, e.status || 400, { error: e.message });
          var body;
          try { body = JSON.parse(buf.toString('utf8') || '{}'); } catch (e2) { return json(res, 400, { error: 'Bad JSON' }); }
          saveWgConfig(body, res);
        });
      }
      if ((req.method === 'GET' || req.method === 'POST') && pathname === '/fetch') return handleFetch(req, res, query);
      if (req.method === 'GET' && pathname === '/stream') return handleStream(req, res, query);
      var reserved = { '/status': 1, '/probe': 1, '/config': 1, '/wg': 1, '/fetch': 1, '/stream': 1 };
      if (!reserved[pathname] && (req.method === 'GET' || req.method === 'HEAD' || req.method === 'POST')) {
        return proxySite(req, res);
      }
      return json(res, 404, { error: 'Not found' });
    } catch (e) {
      try { json(res, 500, { error: 'Relay error' }); } catch (e2) {}
    }
  });

  loadConfig();
  loadProxyCreds();
  mkdirp(DATA_DIR);
  checkHealth();
  setInterval(checkHealth, CHECK_MS);

  server.on('error', function (e) {
    try { console.log('TizenWatched relay error: ' + (e && e.code ? e.code : 'failed')); } catch (e2) {}
  });
  server.listen(RELAY_PORT, RELAY_HOST, function () {
    try { console.log('TizenWatched relay on ' + RELAY_HOST + ':' + RELAY_PORT + ' (vpn=' + cfg.vpn + ')'); } catch (e) {}
  });
})();

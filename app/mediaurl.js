/*
 * MediaURL / WATCHED addon client for the browser.
 * Speaks the same HTTP protocol as the WATCHED app's @mediaurl/client SDK.
 * Works in old Chromium (Tizen 3+) and in Node.js (for tests).
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.MediaURL = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var CLIENT_VERSION = '2.3.1';
  var DEFAULT_LANGUAGE = 'en';
  var DEFAULT_REGION = 'US';
  var transport = null;

  function setTransport(fn) { transport = fn || null; }
  function doFetch(url, opts) { return transport ? transport(url, opts) : fetch(url, opts); }

  function noop() {}
  function isArray(o) { return Object.prototype.toString.call(o) === '[object Array]'; }
  function extend(target) {
    for (var i = 1; i < arguments.length; i++) {
      var src = arguments[i];
      if (!src) continue;
      for (var key in src) {
        if (Object.prototype.hasOwnProperty.call(src, key)) target[key] = src[key];
      }
    }
    return target;
  }
  function clone(o) {
    if (o === undefined || o === null) return o;
    try { return JSON.parse(JSON.stringify(o)); } catch (e) { return o; }
  }
  function toArray(v) { return v === undefined || v === null ? [] : (isArray(v) ? v : [v]); }
  function escapeRegExp(s) { return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }
  function hash(str) {
    var h = 5381, i = 0;
    str = String(str || '');
    for (i = 0; i < str.length; i++) h = ((h << 5) + h + str.charCodeAt(i)) >>> 0;
    return h.toString(36);
  }
  function stripAddonUrl(url) {
    return String(url || '')
      .replace(/\/[^\/]+\.watched$/, '')
      .replace(/\/mediaurl[^\/]*\.json$/, '')
      .replace(/\/$/, '');
  }
  function isAbsoluteUrl(u) { return /^[a-z][a-z0-9+.-]*:\/\//i.test(u) || /^data:/i.test(u) || /^blob:/i.test(u); }
  function resolveRelative(base, rel) {
    if (rel === undefined || rel === null || typeof rel !== 'string') return rel;
    if (!rel || isAbsoluteUrl(rel)) return rel;
    if (rel.indexOf('//') === 0) {
      var m = /^(https?:)/i.exec(base || '');
      return (m ? m[1] : 'https:') + rel;
    }
    try {
      if (typeof URL !== 'undefined') return new URL(rel, (base || '') + '/').toString();
    } catch (e) {}
    if (rel.charAt(0) === '/') {
      var mm = /^(https?:\/\/[^\/]+)/i.exec(base || '');
      return (mm ? mm[1] : '') + rel;
    }
    return (base || '').replace(/\/+$/, '') + '/' + rel.replace(/^\/+/, '');
  }

  /* ---------------------------------------------------------------- */
  /* Settings / request defaults                                      */
  /* ---------------------------------------------------------------- */

  function requestDefaults(settings) {
    settings = settings || {};
    return {
      language: settings.language || DEFAULT_LANGUAGE,
      region: settings.region || DEFAULT_REGION
    };
  }
  function buildHeaders(settings) {
    var h = {};
    if (settings && settings.signature) {
      h['mediaurl-signature'] = settings.signature;
      h['watched-sig'] = settings.signature;
    }
    return h;
  }
  function selectTranslation(text, lang) {
    if (text === undefined || text === null) return '';
    if (typeof text === 'string') return text;
    if (typeof text !== 'object') return String(text);
    lang = lang || DEFAULT_LANGUAGE;
    if (text[lang]) return text[lang];
    var shortLang = String(lang).split('-')[0];
    if (text[shortLang]) return text[shortLang];
    if (text.en) return text.en;
    for (var k in text) {
      if (Object.prototype.hasOwnProperty.call(text, k) && typeof text[k] === 'string' && text[k]) return text[k];
    }
    return '';
  }

  /* ---------------------------------------------------------------- */
  /* HTTP                                                             */
  /* ---------------------------------------------------------------- */

  function postJSON(url, body, headers) {
    var h = { 'content-type': 'application/json; charset=utf-8' };
    extend(h, headers || {});
    var opts = { method: 'POST', headers: h, body: JSON.stringify(body || {}) };
    return doFetch(url, opts).then(function (res) {
      return res.text().then(function (text) {
        var data = null;
        try { if (text) data = JSON.parse(text); } catch (e) {}
        return { ok: res.status >= 200 && res.status < 300, status: res.status, url: res.url || url, text: text, data: data };
      });
    });
  }

  /* ---------------------------------------------------------------- */
  /* Addon URL candidates (like mutateUserInput in the SDK)           */
  /* ---------------------------------------------------------------- */

  function candidatesFromInput(input) {
    var out = [];
    function add(u) { if (u && out.indexOf(u) === -1) out.push(u); }
    var s = String(input || '').trim();
    if (!s) return out;
    s = s.replace(/^[a-z][a-z0-9+.-]*:\/\//i, function (m) { return m.toLowerCase(); });
    var hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(s);
    var bases = [];
    var path = '/', query = '', host = '', port = '';
    if (!hasScheme) {
      var m = /^([^\/:?#]+)(?::(\d+))?(\/[^?#]*)?(\?[^#]*)?/.exec(s);
      if (!m) return out;
      host = m[1];
      port = m[2] || '';
      path = m[3] || '/';
      query = m[4] || '';
      var isLocal = /^(localhost|127\.|192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/i.test(host);
      if (isLocal) {
        if (port === '80') bases.push('http://' + host + path + query);
        else if (port === '443') bases.push('https://' + host + path + query);
        else {
          bases.push('http://' + host + ':' + (port || '3000') + path + query);
          bases.push('https://' + host + (port ? ':' + port : '') + path + query);
          bases.push('http://' + host + (port ? ':' + port : '') + path + query);
        }
      } else {
        if (port === '80') bases.push('http://' + host + path + query);
        else if (port === '443') bases.push('https://' + host + path + query);
        else {
          bases.push('https://' + host + (port ? ':' + port : '') + path + query);
          bases.push('http://' + host + (port ? ':' + port : '') + path + query);
        }
      }
    } else {
      bases.push(s);
      var swapped = s.replace(/^https:/i, 'http:');
      if (swapped !== s) bases.push(swapped);
      swapped = s.replace(/^http:/i, 'https:');
      if (swapped !== s) bases.push(swapped);
    }
    bases.forEach(function (b) {
      var noQuery = b.split('#')[0].split('?')[0];
      var baseNoSlash = stripAddonUrl(noQuery);
      if (!/\/mediaurl\.json$/.test(noQuery) && !/\/addon\.watched$/.test(noQuery)) {
        add(baseNoSlash + '/mediaurl.json');
        add(baseNoSlash + '/addon.watched');
      }
      add(noQuery);
    });
    return out;
  }

  /* ---------------------------------------------------------------- */
  /* Addon model                                                      */
  /* ---------------------------------------------------------------- */

  function isLegacyAddon(p) {
    if (!p) return true;
    var v = p.sdkVersion;
    if (!v) return true;
    var m = /^(\d+)/.exec(String(v));
    return !m || parseInt(m[1], 10) < 2;
  }

  function normalizeSubtitle(s) {
    if (!s || typeof s !== 'object') return null;
    var o = clone(s);
    if (!o.id) o.id = hash(o.url);
    return o;
  }
  function normalizeSubtitles(list) {
    return toArray(list).map(normalizeSubtitle).filter(Boolean);
  }

  function absolutizeImage(base, val) {
    if (typeof val !== 'string' || !val) return val;
    if (isAbsoluteUrl(val)) return val;
    return resolveRelative(base, val);
  }

  function normalizeImages(addon, obj) {
    var base = firstEndpoint(addon);
    if (!base) return;
    if (obj.images) {
      ['logo', 'poster', 'backdrop', 'background'].forEach(function (k) {
        if (typeof obj.images[k] === 'string') obj.images[k] = absolutizeImage(base, obj.images[k]);
      });
    }
    if (typeof obj.logo === 'string') obj.logo = absolutizeImage(base, obj.logo);
    if (typeof obj.icon === 'string') obj.icon = absolutizeImage(base, obj.icon);
    if (typeof obj.poster === 'string') obj.poster = absolutizeImage(base, obj.poster);
  }

  function normalizeSource(addon, src, kind) {
    if (!src || typeof src !== 'object') return null;
    var base = firstEndpoint(addon);
    var o = clone(src);
    o.kind = kind || 'source';
    if (addon) o.addonId = o.addonId || addon.props.id;
    o.type = o.type || 'url';
    if (o.id === undefined || o.id === null || o.id === '') o.id = hash((o.addonId || '') + '|' + (o.url || ''));
    if (o.name !== undefined && o.name !== null) o.name = selectTranslation(o.name, addon ? addon._lang : DEFAULT_LANGUAGE);
    if (!o.name && addon) o.name = selectTranslation(addon.props.name, addon._lang || DEFAULT_LANGUAGE);
    if (o.subtitles) {
      o.subtitles = toArray(o.subtitles).map(function (s) {
        var ns = normalizeSubtitle(s);
        if (ns && base && typeof ns.url === 'string' && !isAbsoluteUrl(ns.url)) ns.url = resolveRelative(base, ns.url);
        return ns;
      }).filter(Boolean);
    }
    if (base && typeof o.icon === 'string' && o.icon && !isAbsoluteUrl(o.icon)) o.icon = resolveRelative(base, o.icon);
    if (!o.icon && addon) o.icon = addon.props.icon;
    return o;
  }

  function normalizeItem(addon, rawItem) {
    if (!rawItem || typeof rawItem !== 'object') return rawItem;
    var item = clone(rawItem);
    var base = firstEndpoint(addon);
    if (!item.type) item.type = (item.catalogId !== undefined || item.rootId !== undefined) ? 'directory' : 'movie';
    if (item.type === 'directory') {
      item.addonId = item.addonId || (addon ? addon.props.id : '');
      if (item.catalogId === undefined || item.catalogId === null) item.catalogId = (item.rootId !== undefined && item.rootId !== null) ? item.rootId : '';
      item.directoryId = item.id || '';
      if (!item.key) item.key = item.addonId + '/' + item.catalogId + '/' + item.directoryId;
      if (item.initialData && item.initialData.items) {
        item.initialData.items = toArray(item.initialData.items).map(function (i) { return normalizeItem(addon, i); });
      }
    } else {
      item.ids = item.ids || {};
      if (!item.key) {
        var addonId = addon ? addon.props.id : '';
        item.key = addonId + ':' + (item.ids[addonId] || item.ids.id || item.ids.imdb_id || item.ids.tmdb || item.name || '');
      }
    }
    normalizeImages(addon, item);
    if (item.sources) item.sources = toArray(item.sources).map(function (s) { return normalizeSource(addon, s, 'source'); }).filter(Boolean);
    if (item.videos) item.videos = toArray(item.videos).map(function (s) { return normalizeSource(addon, s, 'video'); }).filter(Boolean);
    if (item.type === 'series' && item.episodes) {
      item.episodes = toArray(item.episodes).map(function (ep) {
        var e = clone(ep);
        e.type = 'episode';
        e.ids = e.ids || {};
        if (e.sources) e.sources = toArray(e.sources).map(function (s) { return normalizeSource(addon, s, 'source'); }).filter(Boolean);
        if (!e.key) e.key = (item.key || '') + ':' + e.season + ':' + e.episode;
        return e;
      });
    }
    if (item.similarItems) item.similarItems = toArray(item.similarItems).map(function (s) { return normalizeItem(addon, s); });
    return item;
  }

  function normalizeAddon(props, endpoints) {
    var p = clone(props) || {};
    var eps = [];
    toArray(endpoints).concat(toArray(p.endpoints)).forEach(function (e) {
      if (!e) return;
      var c = stripAddonUrl(String(e));
      if (c && eps.indexOf(c) === -1) eps.push(c);
    });
    if (p.metadata && p.metadata.url) {
      var mu = stripAddonUrl(String(p.metadata.url));
      if (mu && eps.indexOf(mu) === -1) eps.push(mu);
    }
    p.endpoints = eps;
    if (p.flags) {
      if (p.adult === undefined) p.adult = p.flags.adult;
      if (p.devModeOnly === undefined) p.devModeOnly = p.flags.devModeOnly;
    }
    var actions = toArray(p.actions);
    var legacy = isLegacyAddon(p);
    if (legacy) {
      var idx = actions.indexOf('directory');
      if (idx !== -1) actions[idx] = 'catalog';
      if (p.rootDirectories && !toArray(p.catalogs).length) p.catalogs = p.rootDirectories;
      if (toArray(p.catalogs).length && (p.defaultDirectoryOptions || p.defaultDirectoryFeatures)) {
        p.catalogs = toArray(p.catalogs).map(function (c) {
          var o = clone(c);
          o.options = extend({}, p.defaultDirectoryOptions, o.options);
          o.features = extend({}, p.defaultDirectoryFeatures, o.features);
          return o;
        });
      }
      if (!toArray(p.pages).length && toArray(p.dashboards).length) {
        p.pages = [{ id: '', dashboards: toArray(p.dashboards) }];
      }
    }
    if (toArray(p.pages).length) {
      p.pages = toArray(p.pages).map(function (page) {
        var pg = clone(page) || {};
        pg.id = pg.id || '';
        pg.dashboards = toArray(pg.dashboards).map(function (d) {
          var x = clone(d) || {};
          if (!x.type) x.type = 'directory';
          if (x.type === 'directory') {
            if (x.catalogId === undefined || x.catalogId === null) x.catalogId = (x.rootId !== undefined && x.rootId !== null) ? x.rootId : '';
            if (x.config && x.config.showOnHomescreen !== undefined) x.hideOnHomescreen = !x.config.showOnHomescreen;
          }
          return x;
        });
        return pg;
      });
    }
    p.actions = actions;
    // Automatic triggers / url patterns (same as createAddon in the SDK)
    if (actions.indexOf('item') !== -1 || actions.indexOf('source') !== -1 || actions.indexOf('subtitle') !== -1) {
      var idTrigger = 'id/' + p.id;
      var triggers = toArray(p.triggers);
      if (triggers.indexOf(idTrigger) === -1) triggers.push(idTrigger);
      p.triggers = triggers;
    }
    if (actions.indexOf('resolve') !== -1) {
      var patterns = toArray(p.urlPatterns);
      [
        '^(watched-addon:)?' + escapeRegExp(p.id) + ':.*$',
        '^(mediaurl-addon:)?' + escapeRegExp(p.id) + ':.*$'
      ].forEach(function (pat) {
        if (patterns.indexOf(pat) === -1) patterns.push(pat);
      });
      p.urlPatterns = patterns;
    } else {
      p.urlPatterns = toArray(p.urlPatterns);
    }
    p.itemTypes = toArray(p.itemTypes);
    p.catalogs = toArray(p.catalogs);
    return { props: p, enabled: true };
  }

  function firstEndpoint(addon) {
    if (!addon) return '';
    var eps = toArray(addon.props && addon.props.endpoints);
    return eps.length ? eps[0] : '';
  }

  function getItemTypes(addon) {
    var p = addon.props;
    var set = {};
    toArray(p.itemTypes).forEach(function (t) { set[t] = 1; });
    toArray(p.catalogs).forEach(function (c) { toArray(c.itemTypes).forEach(function (t) { set[t] = 1; }); });
    return Object.keys(set);
  }

  function findCatalog(addon, catalogId) {
    var cats = toArray(addon.props.catalogs);
    if (!cats.length) return null;
    var id = catalogId === undefined || catalogId === null ? '' : String(catalogId);
    for (var i = 0; i < cats.length; i++) {
      if (String(cats[i].id || '') === id) return cats[i];
    }
    if (id === '' && cats.length === 1 && !cats[0].id) return cats[0];
    return null;
  }

  function getPages(addon) {
    var p = addon.props;
    if (toArray(p.pages).length) return toArray(p.pages);
    if (toArray(p.dashboards).length) return [{ id: '', dashboards: toArray(p.dashboards) }];
    if (toArray(p.actions).indexOf('catalog') !== -1) {
      var cats = toArray(p.catalogs);
      if (!cats.length) cats = [{ id: '', name: p.name }];
      return [{
        id: '',
        dashboards: cats.map(function (c) {
          return { type: 'directory', catalogId: c.id || '', id: '', name: c.name || p.name, options: c.options, features: c.features, itemTypes: c.itemTypes };
        })
      }];
    }
    return [];
  }

  function filterEnabledAddons(addons, settings) {
    settings = settings || {};
    return toArray(addons).filter(function (a) {
      if (!a || !a.props) return false;
      if (a.enabled === false) return false;
      if (a.props.adult) return false;
      if (a.props.devModeOnly && !settings.developerMode) return false;
      if (a.props.regions && a.props.regions.forbidden && isArray(a.props.regions.forbidden) && settings.region && a.props.regions.forbidden.indexOf(settings.region) !== -1) return false;
      if (a.props.flags && a.props.flags.adult) return false;
      return true;
    });
  }
  function findAddonById(addons, id) {
    var list = toArray(addons);
    for (var i = 0; i < list.length; i++) if (list[i].props && list[i].props.id === id) return list[i];
    return null;
  }

  /* ---------------------------------------------------------------- */
  /* Discovery                                                        */
  /* ---------------------------------------------------------------- */

  function tryEndpoint(url, common, settings) {
    return postJSON(url, common, buildHeaders(settings)).then(function (res) {
      var d = res.data;
      if (!d || typeof d !== 'object') throw new Error('Not a MediaURL response (HTTP ' + res.status + ')');
      if (d.type === 'server' && isArray(d.addons)) return { kind: 'server', ids: d.addons, url: res.url || url };
      if (typeof d.id === 'string' && (typeof d.name === 'string' || (d.name && typeof d.name === 'object'))) {
        return { kind: 'addon', props: d, url: res.url || url };
      }
      throw new Error('Not a MediaURL response (HTTP ' + res.status + (d && d.error ? ': ' + d.error : '') + ')');
    });
  }

  function fetchManifestAt(endpoint, common, settings) {
    var urls = [endpoint + '/mediaurl.json', endpoint + '/addon.watched'];
    var i = 0, lastErr = null;
    function next() {
      if (i >= urls.length) return Promise.reject(lastErr || new Error('No MediaURL manifest'));
      var u = urls[i++];
      return postJSON(u, common, buildHeaders(settings)).then(function (res) {
        var d = res.data;
        if (d && typeof d === 'object' && typeof d.id === 'string') return { props: d, url: res.url || u };
        throw new Error('Invalid addon manifest at ' + u);
      }).catch(function (err) { lastErr = err; return next(); });
    }
    return next();
  }

  function expandDiscoveryResult(result, settings, depth) {
    var common = requestDefaults(settings);
    if (result.kind === 'server') {
      var base = stripAddonUrl(String(result.url).split('?')[0]);
      return Promise.all(result.ids.map(function (id) {
        var ep = base + '/' + String(id).replace(/^\/+/, '');
        return fetchManifestAt(ep, common, settings).then(function (r) {
          var addon = normalizeAddon(r.props, [ep].concat(toArray(r.props.endpoints)));
          addon.enabled = true;
          return addon;
        }, function () { return null; });
      })).then(function (list) { return list.filter(Boolean); });
    }
    var props = result.props;
    var ep = stripAddonUrl(String(result.url).split('?')[0]);
    if (props.type === 'bundle' && depth < 2) {
      // Resolve bundle requirements that are direct URLs. ID based requirements need a repository.
      var reqs = toArray(props.requirements);
      var jobs = reqs.map(function (req) {
        var url = null;
        if (typeof req === 'string') {
          if (req.indexOf('://') !== -1 || req.indexOf('//') === 0) url = req;
        } else if (req && typeof req === 'object' && req.url) url = req.url;
        if (!url) return Promise.resolve([]);
        return discoverAddons(url, settings, depth + 1).then(function (r) { return r.addons; });
      });
      return Promise.all(jobs).then(function (lists) {
        var all = [];
        lists.forEach(function (l) { all = all.concat(l); });
        return all;
      });
    }
    var addon = normalizeAddon(props, [ep].concat(toArray(props.endpoints)));
    addon.enabled = true;
    return Promise.resolve([addon]);
  }

  function discoverAddons(userInput, settings, depth) {
    settings = settings || {};
    depth = depth || 0;
    var common = requestDefaults(settings);
    var candidates = candidatesFromInput(userInput);
    var errors = [];
    if (!candidates.length) return Promise.resolve({ addons: [], errors: ['Enter an addon URL'] });
    var attempts = candidates.map(function (u) {
      return tryEndpoint(u, common, settings).then(function (res) {
        return { ok: true, res: res };
      }, function (err) {
        errors.push(u + ': ' + (err && err.message ? err.message : String(err)));
        return { ok: false };
      });
    });
    return Promise.all(attempts).then(function (results) {
      var valid = [];
      var seenKeys = {};
      results.forEach(function (r) {
        if (!r.ok || !r.res) return;
        var key = r.res.kind + '|' + (r.res.kind === 'server' ? stripAddonUrl(String(r.res.url).split('?')[0]) : String(r.res.props.id));
        if (seenKeys[key]) return;
        seenKeys[key] = true;
        valid.push(r.res);
      });
      if (!valid.length) return { addons: [], errors: errors };
      // Prefer a real addon/server response over a plain URL pointing to a website
      return Promise.all(valid.map(function (r) { return expandDiscoveryResult(r, settings, depth); })).then(function (lists) {
        var all = [];
        var ids = {};
        lists.forEach(function (l) {
          l.forEach(function (a) {
            if (!a || !a.props || !a.props.id) return;
            if (ids[a.props.id] !== undefined) {
              // merge endpoints
              var old = all[ids[a.props.id]];
              toArray(a.props.endpoints).forEach(function (e) { if (old.props.endpoints.indexOf(e) === -1) old.props.endpoints.push(e); });
              return;
            }
            ids[a.props.id] = all.length;
            all.push(a);
          });
        });
        return { addons: all, errors: errors };
      });
    });
  }

  /* ---------------------------------------------------------------- */
  /* Action calls                                                     */
  /* ---------------------------------------------------------------- */

  function runFetchTask(d) {
    var pr = d.params || {};
    var opts = { method: pr.method || 'GET', headers: pr.headers || {}, redirect: pr.redirect || 'follow' };
    if (pr.body !== undefined && pr.body !== null) opts.body = pr.body;
    return doFetch(d.url, opts).then(function (res) {
      var headers = {};
      try { res.headers.forEach(function (v, k) { headers[k] = v; }); } catch (e) {}
      return res.text().then(function (text) {
        return { type: 'fetch', status: res.status, url: res.url || d.url, headers: headers, text: text };
      });
    });
  }

  function runTask(d) {
    if (!d || !d.type) return Promise.resolve({ error: 'Invalid task' });
    if (d.type === 'fetch') return runFetchTask(d);
    if (d.type === 'toast') return Promise.resolve({ type: 'toast' });
    if (d.type === 'notification') return Promise.resolve({ type: 'notification' });
    if (d.type === 'recaptcha') return Promise.resolve({ error: 'Captcha is not supported yet' });
    return Promise.resolve({ error: 'Unsupported task type: ' + d.type });
  }

  function handleAddonResponse(addon, action, url, data, settings, depth) {
    if (depth > 8) return Promise.reject(new Error('Too many task requests from addon'));
    if (data && data.kind === 'taskRequest') {
      return runTask(data.data).then(function (taskData) {
        var taskResponse = { kind: 'taskResponse', id: data.id, data: taskData };
        return postJSON(url, taskResponse, buildHeaders(settings)).then(function (res) {
          if (res.data === null || res.data === undefined) {
            throw new Error('Invalid task response (HTTP ' + res.status + ')');
          }
          return handleAddonResponse(addon, action, url, res.data, settings, depth + 1);
        });
      });
    }
    if (data && data.error) return Promise.reject(new Error(String(data.error)));
    return Promise.resolve(data);
  }

  function callAction(addon, action, input, settings) {
    settings = settings || {};
    var p = addon.props;
    var base = extend(requestDefaults(settings), input || {});
    base.clientVersion = CLIENT_VERSION;
    var legacy = isLegacyAddon(p);
    var eps = toArray(p.endpoints);
    var attempts = [];

    if (action === 'addon') {
      eps.forEach(function (ep) {
        var c = stripAddonUrl(ep);
        attempts.push({ url: c + '/mediaurl.json', body: base });
        attempts.push({ url: c + '/addon.watched', body: base });
      });
    } else if (action === 'catalog') {
      var modernBody = base;
      var legacyBody = clone(base);
      if (legacyBody.rootId === undefined) legacyBody.rootId = legacyBody.catalogId;
      delete legacyBody.catalogId;
      eps.forEach(function (ep) {
        var c = stripAddonUrl(ep);
        if (legacy) {
          attempts.push({ url: c + '/directory.watched', body: legacyBody });
          attempts.push({ url: c + '/mediaurl-catalog.json', body: modernBody });
          attempts.push({ url: c + '/catalog.watched', body: modernBody });
        } else {
          attempts.push({ url: c + '/mediaurl-catalog.json', body: modernBody });
          attempts.push({ url: c + '/catalog.watched', body: modernBody });
          attempts.push({ url: c + '/directory.watched', body: legacyBody });
        }
      });
    } else {
      eps.forEach(function (ep) {
        var c = stripAddonUrl(ep);
        if (legacy) {
          attempts.push({ url: c + '/' + action + '.watched', body: base });
          attempts.push({ url: c + '/mediaurl-' + action + '.json', body: base });
        } else {
          attempts.push({ url: c + '/mediaurl-' + action + '.json', body: base });
          attempts.push({ url: c + '/' + action + '.watched', body: base });
        }
      });
    }
    if (!attempts.length) return Promise.reject(new Error('Addon has no endpoint'));
    var i = 0, lastErr = null;
    function next() {
      if (i >= attempts.length) return Promise.reject(lastErr || new Error('No working endpoint found for "' + action + '"'));
      var a = attempts[i++];
      return postJSON(a.url, a.body, buildHeaders(settings)).then(function (res) {
        if (!res.ok && (res.data === null || res.data === undefined)) {
          throw new Error('HTTP ' + res.status + ' at ' + a.url);
        }
        return handleAddonResponse(addon, action, a.url, res.data, settings, 1);
      }).catch(function (err) {
        lastErr = err;
        return next();
      });
    }
    return next();
  }

  function callAddonAction(addon, action, input, settings) {
    return callAction(addon, action, input, settings).then(function (data) {
      if (action === 'addon' && data && typeof data === 'object' && typeof data.id === 'string') {
        var merged = normalizeAddon(data, toArray(addon.props.endpoints).concat(toArray(data.endpoints)));
        merged.enabled = addon.enabled !== false;
        return merged;
      }
      return data;
    });
  }

  /* ---------------------------------------------------------------- */
  /* High level helpers                                               */
  /* ---------------------------------------------------------------- */

  function fetchCatalog(addon, params, settings) {
    settings = settings || {};
    addon._lang = settings.language || DEFAULT_LANGUAGE;
    var input = {
      catalogId: params.catalogId || '',
      id: params.id || '',
      adult: !!params.adult,
      search: params.search || '',
      sort: params.sort || '',
      filter: params.filter || {},
      cursor: params.cursor === undefined ? null : params.cursor
    };
    return callAction(addon, 'catalog', input, settings).then(function (data) {
      var res = data || {};
      res.items = toArray(res.items).map(function (item) { return normalizeItem(addon, item); });
      if (res.nextCursor === undefined) res.nextCursor = null;
      return res;
    });
  }

  function getHomeSections(addons, settings) {
    settings = settings || {};
    var lang = settings.language || DEFAULT_LANGUAGE;
    var enabled = filterEnabledAddons(addons, settings);
    var sections = [];
    enabled.forEach(function (addon) {
      var pages = getPages(addon);
      pages.forEach(function (page) {
        var dashboards = toArray(page.dashboards).slice();
        for (var i = 0; i < dashboards.length; i++) {
          var d = dashboards[i];
          if (!d || typeof d !== 'object') continue;
          if (d.type === 'copyItems') {
            var target = findAddonById(enabled, d.addonId || addon.props.id);
            if (target) {
              var tpages = getPages(target).filter(function (p2) { return (p2.id || '') === (d.pageId || ''); });
              if (tpages.length) {
                var more = toArray(tpages[0].dashboards);
                dashboards = dashboards.slice(0, i).concat(more, dashboards.slice(i + 1));
                i--;
              }
            }
            continue;
          }
          if (['movie', 'series', 'channel', 'iptv'].indexOf(d.type) !== -1) {
            sections.push({
              type: 'items',
              key: addon.props.id + '/item/' + (d.key || d.name || i),
              addonId: addon.props.id,
              title: selectTranslation(d.name, lang) || selectTranslation(addon.props.name, lang),
              items: [normalizeItem(addon, d)]
            });
            continue;
          }
          // directory dashboard
          var ownerId = d.addonId || addon.props.id;
          var owner = findAddonById(enabled, ownerId) || addon;
          var catalogId = (d.catalogId !== undefined && d.catalogId !== null) ? d.catalogId : ((d.rootId !== undefined && d.rootId !== null) ? d.rootId : '');
          var catalog = findCatalog(owner, catalogId);
          var hidden = d.hideOnHomescreen === true || (d.config && d.config.showOnHomescreen === false);
          if (hidden) continue;
          var sectionName = selectTranslation(d.name, lang) ||
            (catalog ? selectTranslation(catalog.name, lang) : '') ||
            selectTranslation(owner.props.name, lang);
          var options = extend({}, catalog && catalog.options, d.options);
          var features = extend({}, catalog && catalog.features, d.features);
          sections.push({
            type: 'directory',
            key: ownerId + '/' + (page.id || '') + '/' + (d.id !== undefined ? d.id : '') + '/' + catalogId + '/' + sections.length,
            addonId: ownerId,
            title: sectionName,
            catalogId: catalogId,
            directoryId: d.id || '',
            args: d.args || {},
            options: options,
            features: features,
            initialData: d.initialData || null,
            itemTypes: toArray(d.itemTypes).length ? toArray(d.itemTypes) : (catalog ? toArray(catalog.itemTypes) : [])
          });
        }
      });
    });
    return sections;
  }

  function loadDirectory(addonsOrAddon, section, cursor, settings) {
    settings = settings || {};
    var addon = isArray(addonsOrAddon) ? findAddonById(addonsOrAddon, section.addonId) : addonsOrAddon;
    if (!addon) return Promise.reject(new Error('Addon not found: ' + section.addonId));
    addon._lang = settings.language || DEFAULT_LANGUAGE;
    if ((cursor === undefined || cursor === null) && section.initialData && toArray(section.initialData.items).length) {
      return Promise.resolve({
        items: toArray(section.initialData.items).map(function (i) { return normalizeItem(addon, i); }),
        nextCursor: section.initialData.nextCursor === undefined ? null : section.initialData.nextCursor,
        options: section.options,
        features: section.features
      });
    }
    var args = section.args || {};
    return fetchCatalog(addon, {
      catalogId: section.catalogId || '',
      id: section.directoryId || '',
      search: args.search !== undefined ? args.search : (section.search || ''),
      sort: args.sort || '',
      filter: args.filter || {},
      cursor: cursor === undefined ? null : cursor
    }, settings).then(function (res) {
      if (!res.options && section.options) res.options = section.options;
      if (!res.features && section.features) res.features = section.features;
      return res;
    });
  }

  function itemToRequest(addon, item, subItem, settings) {
    settings = settings || {};
    var lang = settings.language || DEFAULT_LANGUAGE;
    var p = addon.props;
    var ids = extend({}, item.ids || {});
    if (ids.id === undefined && ids[p.id] !== undefined) ids.id = ids[p.id];
    var req = {
      type: item.type,
      ids: ids,
      name: selectTranslation(item.name, lang),
      nameTranslations: item.nameTranslations,
      originalName: item.originalName,
      releaseDate: item.releaseDate,
      year: item.year,
      episode: {}
    };
    if (item.type === 'series' && subItem) {
      var sids = extend({}, subItem.ids || {});
      if (sids.id === undefined && sids[p.id] !== undefined) sids.id = sids[p.id];
      req.episode = {
        ids: sids,
        name: subItem.name !== undefined && subItem.name !== null ? selectTranslation(subItem.name, lang) : null,
        releaseDate: subItem.releaseDate,
        season: subItem.season,
        episode: subItem.episode
      };
    }
    return req;
  }

  function mergeSources(oldList, newList) {
    var map = {}, out = [];
    function add(s) {
      if (!s) return;
      var k = (s.addonId || '') + '|' + s.id + '|' + (s.type || 'url') + '|' + (s.url || '');
      if (!map[k]) { map[k] = s; out.push(s); }
      else map[k] = extend({}, map[k], s);
    }
    toArray(oldList).forEach(add);
    toArray(newList).forEach(add);
    return out;
  }

  function mergeItem(oldItem, newItem) {
    var out = extend({}, oldItem, newItem);
    out.ids = extend({}, oldItem.ids || {}, newItem.ids || {});
    if (oldItem.images || newItem.images) out.images = extend({}, oldItem.images || {}, newItem.images || {});
    if (oldItem.key) out.key = oldItem.key;
    if (oldItem.episodes || newItem.episodes) {
      var map = {}, order = [];
      function addEp(e) {
        if (!e) return;
        var k = (e.season !== undefined && e.season !== null ? e.season : '?') + '-' + (e.episode !== undefined && e.episode !== null ? e.episode : '?');
        if (!map[k]) { map[k] = e; order.push(k); }
        else map[k] = extend({}, map[k], e);
      }
      toArray(oldItem.episodes).forEach(addEp);
      toArray(newItem.episodes).forEach(addEp);
      out.episodes = order.map(function (k) { return map[k]; });
    }
    if (oldItem.sources || newItem.sources) out.sources = mergeSources(oldItem.sources, newItem.sources);
    if (oldItem.videos || newItem.videos) out.videos = mergeSources(oldItem.videos, newItem.videos);
    return out;
  }

  function applyItem(addons, item, settings) {
    settings = settings || {};
    var enabled = filterEnabledAddons(addons, settings);
    var ctx = filterAddons(enabled, { action: 'item', itemType: item.type, item: item });
    if (!ctx.length) return Promise.resolve(item);
    return Promise.all(ctx.map(function (addon) {
      addon._lang = settings.language || DEFAULT_LANGUAGE;
      var body = extend(requestDefaults(settings), itemToRequest(addon, item, null, settings));
      return callAction(addon, 'item', body, settings).then(function (data) {
        if (!data || typeof data !== 'object') return null;
        return { addon: addon, item: normalizeItem(addon, data) };
      }, function () { return null; });
    })).then(function (results) {
      var merged = clone(item);
      results.forEach(function (r) {
        if (r && r.item) merged = mergeItem(merged, r.item);
      });
      return merged;
    });
  }

  function getId(item, key) {
    if (!item || !item.ids) return undefined;
    if (item.ids[key] !== undefined) return item.ids[key];
    return undefined;
  }

  function getItemArg(item, subItem, arg) {
    var value;
    if (arg.indexOf('id/') === 0) {
      var k = arg.slice(3);
      value = getId(item, k);
      if (!value && item.type === 'series' && subItem) value = getId(subItem, k);
      return value;
    }
    if (['type', 'name', 'releaseDate', 'year', 'season', 'episode'].indexOf(arg) !== -1) {
      value = item[arg];
      if ((value === undefined || value === null || value === '') && item.type === 'series' && subItem) value = subItem[arg];
      return value;
    }
    value = getId(item, arg);
    if (!value && item.type === 'series' && subItem) value = getId(subItem, arg);
    return value;
  }

  function matchesTriggers(addon, item, subItem) {
    var triggers = toArray(addon.props.triggers);
    if (!triggers.length) return true;
    for (var i = 0; i < triggers.length; i++) {
      var args = isArray(triggers[i]) ? triggers[i] : [triggers[i]];
      var all = true;
      for (var j = 0; j < args.length; j++) {
        var v = getItemArg(item, subItem, args[j]);
        if (v === undefined || v === null || v === '') { all = false; break; }
      }
      if (all) return true;
    }
    return false;
  }

  function filterAddons(addons, opts) {
    opts = opts || {};
    return toArray(addons).filter(function (addon) {
      var p = addon.props;
      var actions = toArray(p.actions);
      if (opts.action && actions.indexOf(opts.action) === -1) return false;
      if (opts.itemType && getItemTypes(addon).indexOf(opts.itemType) === -1) return false;
      if (opts.item && !matchesTriggers(addon, opts.item, opts.subItem)) return false;
      if (opts.url !== undefined) {
        var patterns = toArray(p.urlPatterns);
        if (patterns.length) {
          var found = false;
          for (var k = 0; k < patterns.length; k++) {
            try { if (new RegExp(patterns[k]).test(opts.url)) { found = true; break; } } catch (e) {}
          }
          if (!found) return false;
        }
      }
      if (opts.captchaType && toArray(p.captchaTypes).indexOf(opts.captchaType) === -1) return false;
      return true;
    });
  }

  function getSources(addons, item, subItem, settings) {
    settings = settings || {};
    var lang = settings.language || DEFAULT_LANGUAGE;
    var result = [];
    function addSource(addon, raw, kind) {
      if (raw && raw.addonId === undefined && addon) raw = extend({}, raw, { addonId: addon.props.id });
      var s = normalizeSource(addon, raw, kind);
      if (!s) return;
      if (s.name !== undefined && s.name !== null) s.name = selectTranslation(s.name, lang);
      if (!s.name && addon) s.name = selectTranslation(addon.props.name, lang);
      // merge duplicates
      for (var i = 0; i < result.length; i++) {
        if (result[i].id === s.id && result[i].addonId === s.addonId && result[i].url === s.url) return;
      }
      result.push(s);
    }
    var inline = [];
    var exclusive = false;
    if (item.type === 'series') {
      if (subItem) {
        inline = toArray(subItem.sources);
        exclusive = !!subItem.sourcesExclusive;
      }
    } else {
      inline = toArray(item.sources);
      exclusive = !!item.sourcesExclusive;
    }
    inline.forEach(function (s) { addSource(null, s, 'source'); });
    if (exclusive) return Promise.resolve(result);
    var ctx = filterAddons(filterEnabledAddons(addons, settings), { action: 'source', itemType: item.type, item: item, subItem: subItem });
    return Promise.all(ctx.map(function (addon) {
      addon._lang = lang;
      var body = extend(requestDefaults(settings), itemToRequest(addon, item, subItem, settings));
      return callAction(addon, 'source', body, settings).then(function (data) {
        return { addon: addon, data: data };
      }, function () { return { addon: addon, error: true }; });
    })).then(function (list) {
      list.forEach(function (r) {
        if (!r.data) return;
        toArray(r.data).forEach(function (s) { addSource(r.addon, s, 'source'); });
      });
      return result;
    });
  }

  function getSubtitles(addons, item, subItem, source, settings) {
    settings = settings || {};
    var lang = settings.language || DEFAULT_LANGUAGE;
    var out = [], seen = {};
    function addSub(base, raw) {
      var s = normalizeSubtitle(raw);
      if (!s) return;
      if (base && typeof s.url === 'string' && !isAbsoluteUrl(s.url)) s.url = resolveRelative(base, s.url);
      if (s.name !== undefined && s.name !== null) s.name = selectTranslation(s.name, lang);
      var k = (s.language || '') + '|' + (s.type || '') + '|' + (s.url || '');
      if (seen[k]) return;
      seen[k] = 1;
      out.push(s);
    }
    if (source && source.subtitles) {
      var srcBase = source.addonId ? null : null;
      toArray(source.subtitles).forEach(function (s) { addSub(srcBase, s); });
    }
    if (source && source.subtitlesExclusive) return Promise.resolve(out);
    var ctx = filterAddons(filterEnabledAddons(addons, settings), { action: 'subtitle', itemType: item.type, item: item, subItem: subItem });
    return Promise.all(ctx.map(function (addon) {
      addon._lang = lang;
      var body = extend(requestDefaults(settings), itemToRequest(addon, item, subItem, settings));
      return callAction(addon, 'subtitle', body, settings).then(function (data) {
        if (!data) return;
        toArray(data).forEach(function (s) { addSub(firstEndpoint(addon), s); });
      }, function () {});
    })).then(function () { return out; });
  }

  function resolveChain(addons, resolvable, settings, depth) {
    depth = depth || 0;
    if (depth > 6) return Promise.resolve({ urls: [], error: 'Too many resolve steps' });
    var enabled = filterEnabledAddons(addons, settings);
    var ctx = filterAddons(enabled, { action: 'resolve', url: resolvable.url });
    if (!ctx.length) {
      return Promise.resolve({
        urls: [{
          url: resolvable.url,
          name: resolvable.name || '',
          quality: resolvable.quality || '',
          format: resolvable.format || '',
          headers: resolvable.headers || {}
        }],
        error: null
      });
    }
    var i = 0, lastErr = null;
    function tryNext() {
      if (i >= ctx.length) return Promise.resolve({ urls: [], error: lastErr || 'Resolve failed' });
      var addon = ctx[i++];
      addon._lang = settings.language || DEFAULT_LANGUAGE;
      var body = extend(requestDefaults(settings), { url: resolvable.url });
      return callAction(addon, 'resolve', body, settings).then(function (data) {
        if (!data) throw new Error('Nothing found');
        var list = toArray(data).map(function (r) {
          return typeof r === 'string' ? { url: r } : r;
        }).filter(function (r) { return r && typeof r === 'object' && r.url; });
        if (!list.length) throw new Error('Empty resolve response');
        var again = null;
        for (var k = 0; k < list.length; k++) {
          if (list[k].resolveAgain) { again = list[k]; break; }
        }
        if (again) {
          if (list.length > 1) throw new Error('Can not resolve chains with more than one item');
          return resolveChain(addons, {
            url: again.url,
            name: again.name || resolvable.name,
            headers: again.headers || resolvable.headers,
            quality: again.quality || resolvable.quality,
            format: again.format || resolvable.format
          }, settings, depth + 1);
        }
        return {
          urls: list.map(function (r) {
            return {
              url: r.url,
              name: r.name !== undefined && r.name !== null ? selectTranslation(r.name, settings.language || DEFAULT_LANGUAGE) : (resolvable.name || ''),
              quality: r.quality || '',
              format: r.format || resolvable.format || '',
              headers: r.headers || {}
            };
          }),
          error: null
        };
      }).catch(function (err) {
        lastErr = addon.props.id + ': ' + (err && err.message ? err.message : String(err));
        return tryNext();
      });
    }
    return tryNext();
  }

  function resolveSource(addons, source, settings) {
    return resolveChain(addons, {
      url: source.url,
      name: source.name,
      format: source.format,
      quality: source.quality,
      headers: source.headers || {}
    }, settings || {}, 0);
  }

  function isDirectStreamUrl(url) {
    return /\.(m3u8?|mp4|m4v|mkv|webm|mov|mpd|ts|flv)(\?|#|$)/i.test(String(url || ''));
  }

  return {
    CLIENT_VERSION: CLIENT_VERSION,
    setTransport: setTransport,
    requestDefaults: requestDefaults,
    buildHeaders: buildHeaders,
    selectTranslation: selectTranslation,
    stripAddonUrl: stripAddonUrl,
    resolveRelative: resolveRelative,
    candidatesFromInput: candidatesFromInput,
    normalizeAddon: normalizeAddon,
    normalizeItem: normalizeItem,
    discoverAddons: discoverAddons,
    callAddonAction: callAddonAction,
    fetchCatalog: fetchCatalog,
    getPages: getPages,
    getItemTypes: getItemTypes,
    findCatalog: findCatalog,
    findAddonById: findAddonById,
    filterEnabledAddons: filterEnabledAddons,
    getHomeSections: getHomeSections,
    loadDirectory: loadDirectory,
    applyItem: applyItem,
    itemToRequest: itemToRequest,
    filterAddons: filterAddons,
    getSources: getSources,
    getSubtitles: getSubtitles,
    resolveSource: resolveSource,
    isDirectStreamUrl: isDirectStreamUrl,
    hash: hash
  };
});

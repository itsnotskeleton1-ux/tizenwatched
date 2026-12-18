'use strict';
const assert = require('assert');
const { createMockAddon } = require('./mock-addon');
const M = require('../app/mediaurl.js');

function settings(extra) {
  return Object.assign({ language: 'en', region: 'US' }, extra || {});
}

(async () => {
  const modern = await createMockAddon({});
  const legacy = await createMockAddon({ legacy: true });
  const secured = await createMockAddon({ requireSignature: true, signature: 'TEST-SIG' });
  let passed = 0;
  async function test(name, fn) {
    try { await fn(); passed++; console.log('ok - ' + name); }
    catch (e) { console.error('FAIL - ' + name); console.error(e); process.exitCode = 1; }
  }

  await test('candidate URLs from input', async () => {
    const host = '127.0.0.1:' + modern.port;
    const c = M.candidatesFromInput(host);
    assert(c.indexOf('http://' + host + '/mediaurl.json') !== -1, 'missing local mediaurl.json candidate');
    assert(c.indexOf('http://' + host + '/addon.watched') !== -1, 'missing local addon.watched candidate');
    const c2 = M.candidatesFromInput(modern.base + '/mediaurl.json');
    assert(c2[0] === modern.base + '/mediaurl.json');
    assert(c2.indexOf('https://127.0.0.1:' + modern.port + '/mediaurl.json') !== -1);
  });

  let addon;
  await test('discover addon by host:port', async () => {
    const res = await M.discoverAddons('127.0.0.1:' + modern.port, settings());
    assert.strictEqual(res.addons.length, 1, 'errors: ' + res.errors.join('; '));
    addon = res.addons[0];
    assert.strictEqual(addon.props.id, 'mock');
    assert.strictEqual(addon.props.name, 'Mock Flix');
    assert(addon.props.endpoints.indexOf(modern.base) !== -1);
    assert(addon.props.triggers.indexOf('id/mock') !== -1);
    assert(addon.props.urlPatterns.some((p) => new RegExp(p).test('mock://stream/m1')));
  });

  await test('discover addon from full URL', async () => {
    const res = await M.discoverAddons(modern.base + '/mediaurl.json', settings());
    assert.strictEqual(res.addons.length, 1);
    assert.strictEqual(res.addons[0].props.id, 'mock');
    assert(res.addons[0].props.endpoints.indexOf(modern.base) !== -1, 'endpoint should be stripped: ' + res.addons[0].props.endpoints);
  });

  await test('discover fails with clear error for a website', async () => {
    const res = await M.discoverAddons('127.0.0.1:1', settings());
    assert.strictEqual(res.addons.length, 0);
    assert(res.errors.length > 0);
  });

  await test('home sections (hidden dashboard skipped, names translated)', async () => {
    const sections = M.getHomeSections([addon], settings());
    const titles = sections.map((s) => s.title);
    assert.deepStrictEqual(titles, ['Trending Movies', 'Series']);
    assert.strictEqual(sections[0].addonId, 'mock');
    assert.strictEqual(sections[0].catalogId, 'movies');
    assert.strictEqual(sections[0].directoryId, 'trending');
    assert.strictEqual(sections[1].catalogId, 'series');
  });

  await test('catalog pagination', async () => {
    const sections = M.getHomeSections([addon], settings());
    const p1 = await M.loadDirectory([addon], sections[0], null, settings());
    assert.strictEqual(p1.items.length, 4);
    assert.strictEqual(p1.items[0].type, 'directory');
    assert.strictEqual(p1.items[0].name.en, 'Action Picks');
    assert.strictEqual(p1.nextCursor, '4');
    assert(p1.items.every((i) => i.type === 'directory' || /^http:\/\/127\.0\.0\.1/.test(i.images.poster)));
    const p2 = await M.loadDirectory([addon], sections[0], p1.nextCursor, settings());
    assert.strictEqual(p2.items.length, 3);
    assert.strictEqual(p2.nextCursor, null);
    assert.strictEqual(p2.items[0].name, 'Tears of Steel');
    assert.strictEqual(p2.items[1].name, 'Cosmos Laundromat');
  });

  await test('nested directory', async () => {
    const res = await M.loadDirectory([addon], { addonId: 'mock', catalogId: 'movies', directoryId: 'action' }, null, settings());
    assert.strictEqual(res.items.length, 2);
    assert.strictEqual(res.items[0].name, 'Big Buck Bunny');
    assert(res.items[0].ids.mock === 'm1');
  });

  await test('search', async () => {
    const res = await M.loadDirectory([addon], { addonId: 'mock', catalogId: 'movies', directoryId: '', search: 'bunny' }, null, settings());
    assert.strictEqual(res.items.length, 1);
    assert.strictEqual(res.items[0].name, 'Big Buck Bunny');
  });

  await test('item action enriches movie and series', async () => {
    const movie = { type: 'movie', ids: { mock: 'm1' }, name: 'Big Buck Bunny', year: 2008 };
    const full = await M.applyItem([addon], movie, settings());
    assert(/description of Big Buck Bunny/.test(full.description));
    assert.strictEqual(full.images, undefined); // nothing new
    assert.strictEqual(full.ids.mock, 'm1');
    const series = { type: 'series', ids: { mock: 's1' }, name: 'Mock Series' };
    const fullSeries = await M.applyItem([addon], series, settings());
    assert.strictEqual(fullSeries.episodes.length, 3);
    assert.strictEqual(fullSeries.episodes[1].name, 'Second Episode');
    assert.strictEqual(fullSeries.episodes[1].episode, 2);
  });

  await test('sources for movie (inline-free, from addon, normalized)', async () => {
    const movie = { type: 'movie', ids: { mock: 'm1' }, name: 'Big Buck Bunny' };
    const sources = await M.getSources([addon], movie, null, settings());
    assert.strictEqual(sources.length, 5);
    const first = sources[0];
    assert.strictEqual(first.name, 'MockStream HD');
    assert.strictEqual(first.url, 'mock://stream/m1');
    assert.strictEqual(first.addonId, 'mock');
    assert.strictEqual(first.subtitles.length, 1);
    assert.strictEqual(first.subtitles[0].type, 'srt');
    assert.strictEqual(sources[4].type, 'externalUrl');
    assert.strictEqual(sources[4].url, 'https://example.com/');
  });

  await test('sources for a series episode', async () => {
    const series = { type: 'series', ids: { mock: 's1' }, name: 'Mock Series', episodes: [] };
    const full = await M.applyItem([addon], series, settings());
    const ep = full.episodes[0];
    const sources = await M.getSources([addon], full, ep, settings());
    assert.strictEqual(sources.length, 3);
    assert.strictEqual(sources[0].url, 'mock://stream/s1/s1e1');
    assert.strictEqual(sources[2].type, 'externalUrl');
  });

  await test('resolve source with headers', async () => {
    const res = await M.resolveSource([addon], { url: 'mock://stream/m1', name: 'MockStream HD' }, settings());
    assert.strictEqual(res.error, null);
    assert.strictEqual(res.urls.length, 1);
    assert.strictEqual(res.urls[0].url, modern.base + '/video.m3u8');
    assert.strictEqual(res.urls[0].quality, '1080p');
    assert.strictEqual(res.urls[0].headers['User-Agent'], 'MockPlayer/1');
    assert.strictEqual(res.urls[0].headers['Referer'], modern.base + '/');
  });

  await test('resolve chain with resolveAgain', async () => {
    const res = await M.resolveSource([addon], { url: 'mock://chain/m1' }, settings());
    assert.strictEqual(res.error, null);
    assert.strictEqual(res.urls[0].url, modern.base + '/video.m3u8');
    assert.strictEqual(res.urls[0].name, 'Resolved 1080p');
  });

  await test('resolve handles fetch task (taskRequest/taskResponse)', async () => {
    const res = await M.resolveSource([addon], { url: 'mock://task/m1' }, settings());
    assert.strictEqual(res.error, null, res.error || '');
    assert.strictEqual(res.urls[0].url, modern.base + '/video.m3u8');
    assert.strictEqual(res.urls[0].name, 'Task Resolved 720p');
    assert.strictEqual(res.urls[0].quality, '720p');
  });

  await test('direct stream URL without resolve addon passes through', async () => {
    const direct = modern.base + '/video.m3u8';
    const res = await M.resolveSource([addon], { url: direct, name: 'Direct' }, settings());
    assert.strictEqual(res.error, null);
    assert.strictEqual(res.urls[0].url, direct);
  });

  await test('subtitles from source and addon', async () => {
    const movie = { type: 'movie', ids: { mock: 'm1' }, name: 'Big Buck Bunny' };
    const sources = await M.getSources([addon], movie, null, settings());
    const subs = await M.getSubtitles([addon], movie, null, sources[0], settings());
    const langs = subs.map((s) => s.language).sort();
    assert.deepStrictEqual(langs, ['de', 'en']);
    const de = subs.find((s) => s.language === 'de');
    assert.strictEqual(de.url, modern.base + '/subs/de.vtt');
    assert.strictEqual(de.type, 'vtt');
  });

  await test('disabled addon is ignored', async () => {
    const off = Object.assign({}, addon, { enabled: false });
    assert.strictEqual(M.getHomeSections([off], settings()).length, 0);
    const movie = { type: 'movie', ids: { mock: 'm1' }, name: 'Big Buck Bunny' };
    const sources = await M.getSources([off], movie, null, settings());
    assert.strictEqual(sources.length, 0);
  });

  let legacyAddon;
  await test('discover legacy addon (addon.watched, no sdkVersion)', async () => {
    const res = await M.discoverAddons('127.0.0.1:' + legacy.port, settings());
    assert.strictEqual(res.addons.length, 1, 'errors: ' + res.errors.join('; '));
    legacyAddon = res.addons[0];
    assert.strictEqual(legacyAddon.props.id, 'legacy');
    assert(legacyAddon.props.actions.indexOf('catalog') !== -1, 'directory action should map to catalog');
    assert(legacyAddon.props.actions.indexOf('directory') === -1);
    assert.strictEqual(legacyAddon.props.catalogs.length, 1);
  });

  await test('legacy addon: home section, catalog via directory.watched, sources, resolve', async () => {
    const sections = M.getHomeSections([legacyAddon], settings());
    assert.strictEqual(sections.length, 1);
    assert.strictEqual(sections[0].title, 'Legacy Picks');
    assert.strictEqual(sections[0].catalogId, '');
    const dir = await M.loadDirectory([legacyAddon], sections[0], null, settings());
    assert.strictEqual(dir.items.length, 1);
    const item = dir.items[0];
    assert.strictEqual(item.name, 'Legacy Movie');
    assert.strictEqual(item.ids.legacy, 'l1');
    const full = await M.applyItem([legacyAddon], item, settings());
    assert(/legacy addon/.test(full.description));
    const sources = await M.getSources([legacyAddon], full, null, settings());
    assert.strictEqual(sources.length, 1);
    assert.strictEqual(sources[0].url, 'legacy://stream/l1');
    const res = await M.resolveSource([legacyAddon], sources[0], settings());
    assert.strictEqual(res.error, null, res.error || '');
    assert.strictEqual(res.urls[0].url, legacy.base + '/video.m3u8');
    assert.strictEqual(res.urls[0].quality, '720p');
  });

  let securedAddon;
  await test('secured addon: fails without signature, works with signature', async () => {
    const disc = await M.discoverAddons('127.0.0.1:' + secured.port, settings());
    assert.strictEqual(disc.addons.length, 1);
    securedAddon = disc.addons[0];
    const dir = { addonId: securedAddon.props.id, catalogId: 'movies', directoryId: 'trending' };
    let failed = false;
    try {
      await M.loadDirectory([securedAddon], dir, null, settings());
    } catch (e) { failed = true; }
    assert(failed, 'catalog should fail without signature');
    const ok = await M.loadDirectory([securedAddon], dir, null, settings({ signature: 'TEST-SIG' }));
    assert(ok.items.length > 0);
  });

  await modern.close();
  await legacy.close();
  await secured.close();
  console.log('\n' + passed + ' tests passed' + (process.exitCode ? ' (with failures)' : ''));
})().catch((e) => { console.error(e); process.exit(1); });

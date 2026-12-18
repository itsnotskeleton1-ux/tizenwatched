/*
 * Mock MediaURL/WATCHED addon server for tests and desktop UI testing.
 * No dependencies. Run: node test/mock-addon.js [port]
 * Starts a modern addon on port 3111 (or argv), a legacy addon on port+1.
 */
'use strict';
const http = require('http');

function readBody(req) {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', (c) => { data += c; });
    req.on('end', () => {
      if (!data) return resolve({});
      try { resolve(JSON.parse(data)); } catch (e) { resolve({}); }
    });
  });
}

function send(res, status, obj, type) {
  const headers = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'content-type, mediaurl-signature, watched-sig, user-agent',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Content-Type': type || 'application/json; charset=utf-8'
  };
  if (type === 'image/svg+xml') {
    headers['Cache-Control'] = 'max-age=3600';
  }
  res.writeHead(status, headers);
  if (typeof obj === 'string') res.end(obj);
  else res.end(JSON.stringify(obj));
}

function createData(base) {
  const movies = [
    { id: 'm1', name: 'Big Buck Bunny', year: 2008 },
    { id: 'm2', name: 'Sintel', year: 2010 },
    { id: 'm3', name: 'Elephants Dream', year: 2006 },
    { id: 'm4', name: 'Tears of Steel', year: 2012 },
    { id: 'm5', name: 'Cosmos Laundromat', year: 2015 },
    { id: 'm6', name: 'Spring', year: 2019 }
  ];
  function movieItem(m) {
    return {
      type: 'movie',
      ids: { mock: m.id },
      name: m.name,
      year: m.year,
      images: { poster: base + '/poster/' + m.id + '.svg' }
    };
  }
  function seriesItem() {
    return {
      type: 'series',
      ids: { mock: 's1' },
      name: 'Mock Series',
      year: 2021,
      images: { poster: base + '/poster/s1.svg' }
    };
  }
  return { movies, movieItem, seriesItem };
}

function createMockAddon(options) {
  options = options || {};
  const requireSignature = !!options.requireSignature;
  const signature = options.signature || 'TEST-SIG';
  const legacy = !!options.legacy;
  let base = '';

  const server = http.createServer(async (req, res) => {
    const url = req.url.split('?')[0];
    if (req.method === 'OPTIONS') return send(res, 204, '');
    if (req.method === 'GET' && url.startsWith('/poster/')) {
      const id = url.slice('/poster/'.length).replace(/[^a-z0-9]/gi, '');
      const hue = (id.charCodeAt(1) || 100) * 37 % 360;
      return send(res, 200,
        '<svg xmlns="http://www.w3.org/2000/svg" width="300" height="450"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="hsl(' + hue + ',45%,35%)"/><stop offset="1" stop-color="hsl(' + ((hue + 60) % 360) + ',45%,15%)"/></linearGradient></defs><rect width="300" height="450" fill="url(#g)"/><text x="150" y="240" font-family="sans-serif" font-size="64" font-weight="700" fill="#fff" text-anchor="middle" opacity=".85">' + id.toUpperCase() + '</text></svg>',
        'image/svg+xml');
    }
    if (req.method === 'GET' && url === '/challenge') return send(res, 200, 'MOCK-OK', 'text/plain');
    if (req.method === 'GET' && url === '/video.m3u8') {
      return send(res, 200, '#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:10\n#EXTINF:10,\nhttp://127.0.0.1/seg1.ts\n#EXT-X-ENDLIST\n', 'application/vnd.apple.mpegurl');
    }
    if (req.method === 'GET' && url === '/subs/en.srt') {
      return send(res, 200, '1\n00:00:01,000 --> 00:00:04,000\nMock subtitle\n', 'text/plain');
    }
    if (req.method !== 'POST') return send(res, 404, 'Not found', 'text/plain');
    const body = await readBody(req);

    // Addon discovery / manifest action: no signature needed
    if (url === '/addon.watched' || url === '/mediaurl.json') {
      if (legacy) {
        return send(res, 200, {
          id: 'legacy', name: 'Legacy Mock', version: '0.2.0',
          actions: ['directory', 'item', 'source', 'resolve'],
          itemTypes: ['movie'],
          rootDirectories: [{ id: '', name: 'Legacy Catalog' }],
          dashboards: [{ type: 'directory', rootId: '', name: { en: 'Legacy Picks' } }],
          triggers: ['id/legacy']
        });
      }
      return send(res, 200, {
        id: 'mock', name: 'Mock Flix', version: '1.0.0', sdkVersion: '2.3.1', type: 'worker',
        description: 'Mock addon for tests',
        actions: ['catalog', 'item', 'source', 'resolve', 'subtitle'],
        itemTypes: ['movie', 'series'],
        catalogs: [
          { id: 'movies', name: { en: 'Movies' }, features: { search: { enabled: true } } },
          { id: 'series', name: { en: 'Series' } }
        ],
        pages: [{
          id: 'home',
          dashboards: [
            { type: 'directory', id: 'trending', catalogId: 'movies', name: { en: 'Trending Movies' }, options: { shape: 'portrait', displayName: true } },
            { type: 'directory', id: 'shows', catalogId: 'series', name: { en: 'Series' } },
            { type: 'directory', id: 'search', catalogId: 'movies', name: { en: 'Search Movies' }, features: { search: { enabled: true } }, config: { showOnHomescreen: false } }
          ]
        }],
        triggers: ['id/mock']
      });
    }

    // signature check for everything else
    if (requireSignature) {
      const sig = req.headers['mediaurl-signature'] || req.headers['watched-sig'];
      if (sig !== signature) return send(res, 403, { error: 'Missing MediaURL signature' });
    }

    if (legacy) {
      if (url === '/directory.watched') {
        if (body.rootId === undefined) return send(res, 400, { error: 'rootId required' });
        return send(res, 200, {
          items: [{ type: 'movie', ids: { legacy: 'l1' }, name: 'Legacy Movie', images: { poster: base + '/poster/l1.svg' } }],
          nextCursor: null, rootId: ''
        });
      }
      if (url === '/item.watched') {
        if (body.ids && body.ids.legacy === 'l1') {
          return send(res, 200, { type: 'movie', ids: { legacy: 'l1' }, name: 'Legacy Movie', description: 'A movie from a legacy addon.' });
        }
        return send(res, 200, null);
      }
      if (url === '/source.watched') {
        return send(res, 200, [{ type: 'url', name: 'Legacy Stream', url: 'legacy://stream/l1' }]);
      }
      if (url === '/resolve.watched') {
        if (body.url === 'legacy://stream/l1') return send(res, 200, { url: base + '/video.m3u8', name: 'Legacy 720p', quality: '720p' });
        return send(res, 200, null);
      }
      return send(res, 404, { error: 'Unknown legacy action' });
    }

    const data = createData(base);

    if (url === '/mediaurl-catalog.json' || url === '/catalog.watched' || url === '/directory.watched') {
      const catalogId = body.catalogId !== undefined ? body.catalogId : body.rootId;
      const search = String(body.search || '').toLowerCase();
      const id = body.id || '';
      if (catalogId === 'series') {
        return send(res, 200, {
          items: [data.seriesItem()],
          nextCursor: null,
          options: { shape: 'portrait', displayName: true },
          features: { search: { enabled: false } }
        });
      }
      // movies catalog (also default catalog '')
      let list = data.movies.map(data.movieItem);
      if (id === 'action') {
        list = list.slice(0, 2);
        return send(res, 200, { items: list, nextCursor: null });
      }
      if (search) {
        list = list.filter((m) => m.name.toLowerCase().indexOf(search) !== -1);
        return send(res, 200, { items: list, nextCursor: null });
      }
      if (id === '' || id === 'trending' || id === 'search') {
        list = [{ type: 'directory', id: 'action', catalogId: 'movies', name: { en: 'Action Picks' }, images: { poster: base + '/poster/action.svg' } }].concat(list);
      }
      const cursor = body.cursor === null || body.cursor === undefined ? 0 : parseInt(body.cursor, 10) || 0;
      const pageSize = 4;
      const page = list.slice(cursor, cursor + pageSize);
      const next = cursor + pageSize < list.length ? String(cursor + pageSize) : null;
      return send(res, 200, {
        items: page, nextCursor: next,
        options: { shape: 'portrait', displayName: true },
        features: { search: { enabled: true } }
      });
    }

    if (url === '/mediaurl-item.json' || url === '/item.watched') {
      const mockId = body.ids && body.ids.mock;
      if (mockId === 's1' && body.type === 'series') {
        return send(res, 200, {
          type: 'series', ids: { mock: 's1' }, name: 'Mock Series',
          description: 'A series to test episodes and sources.',
          genres: ['Mystery'],
          episodes: [
            { ids: { mock: 's1' }, season: 1, episode: 1, name: 'Pilot' },
            { ids: { mock: 's1' }, season: 1, episode: 2, name: 'Second Episode' },
            { ids: { mock: 's1' }, season: 1, episode: 3, name: 'Finale' }
          ]
        });
      }
      const m = data.movies.find((x) => x.id === mockId);
      if (m) {
        return send(res, 200, {
          type: 'movie', ids: { mock: m.id }, name: m.name, year: m.year,
          description: 'This is the description of ' + m.name + '. A test movie for Tizen Watched.',
          genres: ['Animation', 'Short'], runtime: 600000,
          cast: [{ name: 'Mock Actor', character: 'Hero' }], director: ['Mock Director']
        });
      }
      return send(res, 200, null);
    }

    if (url === '/mediaurl-source.json' || url === '/source.watched') {
      const mockId = body.ids && body.ids.mock;
      if (body.type === 'series' && body.episode && body.episode.ids && body.episode.ids.mock === 's1') {
        var epTag = 'S' + body.episode.season + 'E' + body.episode.episode;
        return send(res, 200, [
          {
            type: 'url', name: 'Episode Stream ' + epTag,
            url: 'mock://stream/s1/s' + body.episode.season + 'e' + body.episode.episode,
            languages: ['en'], format: 'hls',
            subtitles: [{ language: 'en', type: 'srt', name: 'English', url: base + '/subs/en.srt' }]
          },
          { type: 'url', name: 'Episode HLS ' + epTag, url: base + '/video.m3u8', format: 'hls' },
          { type: 'externalUrl', name: 'Open Website', url: 'https://example.com/' }
        ]);
      }
      if (mockId) {
        return send(res, 200, [
          {
            type: 'url', name: 'MockStream HD', url: 'mock://stream/' + mockId,
            languages: ['en'], icon: base + '/poster/source.svg',
            subtitles: [{ language: 'en', type: 'srt', name: 'English', url: base + '/subs/en.srt' }]
          },
          { type: 'url', name: 'Task Fetch Stream', url: 'mock://task/' + mockId, format: 'hls' },
          { type: 'url', name: 'Chain Stream', url: 'mock://chain/' + mockId, format: 'hls' },
          { type: 'url', name: 'Direct HLS', url: base + '/video.m3u8', format: 'hls' },
          { type: 'externalUrl', name: 'Open Website', url: 'https://example.com/' }
        ]);
      }
      return send(res, 200, null);
    }

    // Task response posted back to the same resolve URL
    if (body && body.kind === 'taskResponse') {
      if (body.id === 'task-1' && body.data && body.data.type === 'fetch' && String(body.data.text).indexOf('MOCK-OK') !== -1) {
        return send(res, 200, { url: base + '/video.m3u8', name: 'Task Resolved 720p', quality: '720p', format: 'hls' });
      }
      return send(res, 200, { error: 'Task failed' });
    }

    if (url === '/mediaurl-resolve.json' || url === '/resolve.watched') {
      const u = body.url || '';
      if (u === base + '/challenge') return send(res, 200, { url: base + '/video.m3u8', name: 'Challenge Resolved' });
      if (u.indexOf('mock://stream/') === 0) {
        return send(res, 200, {
          url: base + '/video.m3u8', name: 'Resolved 1080p', quality: '1080p', format: 'hls',
          headers: { 'User-Agent': 'MockPlayer/1', 'Referer': base + '/' }
        });
      }
      if (u.indexOf('mock://chain/') === 0) {
        return send(res, 200, { url: 'mock://stream/chain', resolveAgain: true, name: 'Chain Step 1' });
      }
      if (u.indexOf('mock://task/') === 0) {
        return send(res, 200, {
          kind: 'taskRequest', id: 'task-1',
          data: { type: 'fetch', url: base + '/challenge', params: { method: 'GET', headers: {} } }
        });
      }
      return send(res, 200, null);
    }

    if (url === '/mediaurl-subtitle.json') {
      return send(res, 200, [{ language: 'de', type: 'vtt', name: 'Deutsch', url: base + '/subs/de.vtt' }]);
    }

    return send(res, 404, { error: 'Unknown action: ' + url });
  });

  return new Promise((resolve) => {
    server.listen(options.port === undefined ? 0 : options.port, '127.0.0.1', () => {
      const port = server.address().port;
      base = 'http://127.0.0.1:' + port;
      resolve({ server, port, base, close: () => new Promise((r) => server.close(r)) });
    });
  });
}

module.exports = { createMockAddon };

if (require.main === module) {
  (async () => {
    const port = parseInt(process.argv[2], 10) || 3111;
    const modern = await createMockAddon({ port });
    const legacy = await createMockAddon({ port: port + 1, legacy: true });
    console.log('Mock addon (modern): ' + modern.base);
    console.log('Mock addon (legacy): ' + legacy.base);
  })();
}

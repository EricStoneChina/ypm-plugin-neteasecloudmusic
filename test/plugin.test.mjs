import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

const pluginRoot = new URL('../', import.meta.url);
const apiOrigin = 'https://interface.music.163.com';
const streamPath = '/eapi/song/enhance/player/url/v1';
const lyricPath = '/eapi/song/lyric/v1';
const searchPath = '/eapi/cloudsearch/pc';

function reply(result, cookies = []) {
  return {
    ok: true,
    status: 200,
    json: async () => result,
    headers: { getSetCookie: () => cookies },
  };
}

function deferredResponse() {
  let resolve;
  const promise = new Promise((release) => { resolve = release; });
  return { promise, resolve };
}

function mockHost(t, ...responses) {
  const data = new Map();
  const calls = [];
  const storage = {
    get: (key) => structuredClone(data.get(key) ?? null),
    set: (key, value) => data.set(key, structuredClone(value)),
    remove: (key) => data.delete(key),
  };
  const originalHost = Object.getOwnPropertyDescriptor(globalThis, 'host');
  const originalFetch = globalThis.fetch;
  t.after(() => {
    if (originalHost) Object.defineProperty(globalThis, 'host', originalHost);
    else delete globalThis.host;
    globalThis.fetch = originalFetch;
    assert.equal(calls.length, responses.length, 'unexpected number of HTTP requests');
    for (const request of calls) {
      assert.equal(request.url.origin, apiOrigin);
      assert.equal(request.method, 'POST');
    }
  });

  globalThis.host = {
    storage,
    setting: () => '',
    language: () => 'zh-CN',
    t: (message) => message,
    crypto: {
      md5: () => '0'.repeat(32),
      // The test host encodes the input as hex so the fetch mock can inspect the payload.
      aesEcbEncrypt: (_key, message) => Buffer.from(message).toString('hex'),
    },
    spawn: () => assert.fail('plugin tried to launch an external process'),
  };

  globalThis.fetch = async (input, options) => {
    const url = new URL(input);
    const index = calls.length;
    const request = { url, method: options.method, cookie: options.headers.Cookie };
    calls.push(request);
    const message = Buffer.from(options.body.get('params'), 'hex').toString('utf8');
    const { header, e_r, ...params } = JSON.parse(message.slice(message.indexOf('{'), message.lastIndexOf('}') + 1));
    request.params = params;
    assert.ok(index < responses.length, `unexpected request for ${url.href}`);
    return responses[index];
  };

  return { calls, storage };
}

async function checkLocalModules(url, seen = new Set()) {
  if (seen.has(url.href)) return;
  seen.add(url.href);
  const source = await readFile(url, 'utf8');
  // Cover the literal imports used by the plugin, including local dependencies of the entry.
  const imports = /(?:^|\n)\s*(?:import\s+(?:[\w$*,{}\s]+?\s+from\s+)?|export\s+(?:\*|\{[^}]*\})(?:\s+as\s+[\w$]+)?\s+from\s+)["']([^"']+)["']/g;
  const dynamicImports = /\bimport\s*\(\s*["']([^"']+)["']/g;
  for (const [, specifier] of [...source.matchAll(imports), ...source.matchAll(dynamicImports)]) {
    assert.match(specifier, /^\.\.?\//, `${url.pathname} must use local modules`);
    await checkLocalModules(new URL(specifier, url), seen);
  }
}

test('manifest declares the standalone YesPlayMusic 3.x stream plugin', async () => {
  const manifest = JSON.parse(await readFile(new URL('plugin.json', pluginRoot), 'utf8'));
  assert.equal(manifest.id, 'ericstone.neteasecloudmusic');
  assert.equal(manifest.minAppVersion, '3.0.0');
  assert.equal(manifest.main, 'index.js');
  assert.equal(manifest.playback, 'stream');
  assert.ok(manifest.permissions?.network?.includes('interface.music.163.com'));
  assert.equal(manifest.permissions?.process, undefined);
  assert.equal(manifest.settings.some(({ key }) => key === 'cookie'), false);
  await checkLocalModules(new URL(manifest.main, pluginRoot));

  const plugin = await import('../index.js');
  for (const name of ['search', 'stream', 'lyrics']) assert.equal(typeof plugin[name], 'function', name);
});

test('search maps song metadata and indicates more results', async (t) => {
  const { calls } = mockHost(t, reply({
    code: 200,
    result: {
      songCount: 12,
      songs: [{
        id: 42,
        name: '离线样例',
        ar: [{ id: 7, name: '测试歌手' }],
        al: { id: 11, name: '测试专辑', picUrl: 'http://cover.example.test/album.png' },
        dt: 123_000,
      }],
    },
  }));
  const { search } = await import('../index.js');
  const result = await search({ query: '离线样例', kind: 'tracks', offset: 10 });

  assert.equal(calls[0].url.pathname, searchPath);
  assert.deepEqual(calls[0].params, { s: '离线样例', type: 1, limit: 50, offset: 10, total: true });
  assert.equal(result.total, 12);
  assert.equal(result.more, true);
  assert.equal(result.tracks.length, 1);
  const [track] = result.tracks;
  assert.equal(track.id, '42');
  assert.equal(track.name, '离线样例');
  assert.equal(track.duration, 123_000);
  assert.equal(track.artists[0].id, '7');
  assert.equal(track.album.id, '11');
  assert.equal(track.album.imageUrl, 'https://cover.example.test/album.png?param=512y512');
});

test('stream skips a preview and returns the full stream from a lower quality', async (t) => {
  const { calls } = mockHost(t,
    reply({ code: 200, data: [{ url: 'https://audio.example.test/preview.mp3', freeTrialInfo: { start: 0, end: 30 } }] }),
    reply({ code: 200, data: [{ url: 'http://audio.example.test/full.mp3', type: 'MP3', level: 'standard', br: 128_000, size: 1_024 }] }),
  );
  const { stream } = await import('../index.js');
  assert.deepEqual(await stream({ id: '42', quality: 'high' }), {
    url: 'https://audio.example.test/full.mp3',
    type: 'mp3',
    quality: 'standard',
    bitRate: 128,
    size: 1_024,
  });
  assert.deepEqual(calls.map(({ url }) => url.pathname), [streamPath, streamPath]);
  assert.deepEqual(calls.map(({ params }) => [JSON.parse(params.ids), params.level]), [
    [[42], 'exhigh'],
    [[42], 'standard'],
  ]);
});

test('stream reports unavailable when the last quality only offers a preview', async (t) => {
  const { calls } = mockHost(t, reply({
    code: 200,
    data: [{ url: 'https://audio.example.test/preview.mp3', freeTrialInfo: { start: 0, end: 30 } }],
  }));
  const { stream } = await import('../index.js');
  await assert.rejects(stream({ id: '42', quality: 'standard' }), { code: 'unavailable' });
  assert.equal(calls[0].url.pathname, streamPath);
});

test('stream reports unavailable for missing URLs and empty song-source data', async (t) => {
  const { calls } = mockHost(t,
    reply({ code: 200, data: [{ url: null }] }),
    reply({ code: 200, data: [] }),
  );
  const { stream } = await import('../index.js');
  await assert.rejects(stream({ id: '42', quality: 'high' }), { code: 'unavailable' });
  assert.deepEqual(calls.map(({ url }) => url.pathname), [streamPath, streamPath]);
});

test('lyrics returns the original text and optional translation', async (t) => {
  const lrc = '[00:01.00]离线歌词';
  const translation = '[00:01.00]Offline lyric';
  const { calls } = mockHost(t,
    reply({ code: 200, lrc: { lyric: lrc }, tlyric: { lyric: translation } }),
    reply({ code: 200 }),
  );
  const { lyrics } = await import('../index.js');

  assert.deepEqual(await lyrics({ id: '42' }), { lrc, translation });
  const empty = await lyrics({ id: '43' });
  assert.equal(empty.lrc, '');
  assert.equal(empty.translation, undefined);
  assert.deepEqual(calls.map(({ url, params }) => [url.pathname, params.id]), [
    [lyricPath, '42'],
    [lyricPath, '43'],
  ]);
});

test('a delayed Set-Cookie cannot restore a session after signOut', async (t) => {
  const delayed = deferredResponse();
  const { calls, storage } = mockHost(t, delayed.promise);
  const { signOut } = await import('../index.js');
  const { api } = await import('../client.js');
  storage.set('cookies', { MUSIC_U: 'mock-before-signout' });

  const oldRequest = api('/api/song/lyric', { id: '42' });
  await signOut();
  const result = { code: 200, lrc: { lyric: 'delayed response' } };
  delayed.resolve(reply(result, ['MUSIC_U=mock-stale; Path=/']));

  assert.deepEqual(await oldRequest, result);
  assert.match(calls[0].cookie, /(?:^|; )MUSIC_U=mock-before-signout(?:;|$)/);
  assert.equal(storage.get('cookies'), null);
});

test('a delayed Set-Cookie cannot change a new session after resetSession', async (t) => {
  const delayed = deferredResponse();
  const { calls, storage } = mockHost(t,
    delayed.promise,
    reply({ code: 200 }, ['MUSIC_U=mock-new-rotated; Path=/']),
  );
  const { api, resetSession } = await import('../client.js');
  storage.set('cookies', { MUSIC_U: 'mock-old' });

  const oldRequest = api('/api/song/lyric', { id: '42' });
  resetSession();
  storage.set('cookies', { MUSIC_U: 'mock-new', __csrf: 'mock-new-csrf' });
  try {
    await api('/api/song/lyric', { id: '43' });
  } finally {
    delayed.resolve(reply({ code: 200 }, [
      'MUSIC_U=mock-stale; Path=/',
      '__csrf=mock-stale-csrf; Path=/',
    ]));
    await oldRequest;
  }

  assert.match(calls[0].cookie, /(?:^|; )MUSIC_U=mock-old(?:;|$)/);
  assert.match(calls[1].cookie, /(?:^|; )MUSIC_U=mock-new(?:;|$)/);
  assert.deepEqual(storage.get('cookies'), { MUSIC_U: 'mock-new-rotated', __csrf: 'mock-new-csrf' });
});

test('QR sign-in persists the session only after account verification', async (t) => {
  const verification = deferredResponse();
  const verificationStarted = deferredResponse();
  const { calls, storage } = mockHost(t,
    reply({ code: 200, unikey: 'mock-qr' }),
    reply({ code: 803 }, ['MUSIC_U=mock-approved; Path=/']),
    verification.promise,
  );
  const fetchMock = globalThis.fetch;
  globalThis.fetch = (url, options) => {
    const response = fetchMock(url, options);
    if (new URL(url).pathname === '/eapi/w/nuser/account/get') verificationStarted.resolve();
    return response;
  };
  const originalTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (callback, delay, ...args) =>
    originalTimeout(callback, delay === 2000 ? 0 : delay, ...args);
  t.after(() => { globalThis.setTimeout = originalTimeout; });

  const prompts = [];
  globalThis.host.signInPrompt = (prompt) => prompts.push(prompt);
  const { signIn } = await import('../index.js');
  const signingIn = signIn();
  await verificationStarted.promise;
  assert.equal(storage.get('cookies'), null);
  verification.resolve(reply({ code: 200, profile: { userId: 12, nickname: '测试账号' } }));

  assert.deepEqual(await signingIn, { id: '12', name: '测试账号', imageUrl: '' });
  assert.equal(prompts[0].qr, 'https://music.163.com/login?codekey=mock-qr');
  assert.match(calls[2].cookie, /MUSIC_U=mock-approved/);
  assert.deepEqual(storage.get('cookies'), { MUSIC_U: 'mock-approved' });
});

function playlistResponse(ids, songs = ids.map(id => ({ id })), owner = 0, id = 22) {
  return reply({ code: 200, playlist: {
    id, name: 'Fixture playlist', creator: { userId: owner }, trackCount: ids.length,
    trackIds: ids.map(id => ({ id })), tracks: songs,
  } });
}

function accountResponse(id) {
  return reply({ code: 200, profile: { userId: id, nickname: 'Fixture' } });
}

test('large playlist preserves server order and positions of missing songs', async (t) => {
  const ids = Array.from({ length: 1203 }, (_, i) => 5000 + i);
  const details = ids.slice(1);
  const { calls } = mockHost(t, playlistResponse(ids, [{ id: ids[0] }]),
    ...[details.slice(0, 500), details.slice(500, 1000), details.slice(1000)].map(batch =>
      reply({ code: 200, songs: batch.filter(id => id !== 5610).reverse().map(id => ({ id, name: `Track ${id}` })) }),
    ),
  );
  const { playlist } = await import('../index.js');
  const result = await playlist({ id: '22' });
  assert.equal(result.trackCount, ids.length);
  assert.deepEqual(result.tracks.map(({ id }) => id), ids.map(String));
  assert.equal(result.tracks[610].unavailable, true);
  assert.equal(calls[0].params.n, 500);
  assert.deepEqual(calls.slice(1).map(call => JSON.parse(call.params.c).length), [500, 500, 202]);
});

test('red heart write refreshes both cached IDs and the ordered liked page', async (t) => {
  const lists = reply({ code: 200, playlist: [{ id: 22, specialType: 5 }], more: false });
  const { calls, storage } = mockHost(t, accountResponse(51), reply({ code: 200, ids: [42] }),
    lists, playlistResponse([42]), reply({ code: 200, songs: [{ id: 42 }] }),
    reply({ code: 200 }), reply({ code: 200, ids: [43, 42] }),
    lists, playlistResponse([43, 42]), reply({ code: 200, songs: [{ id: 42 }, { id: 43 }] }),
  );
  const invalidations = [];
  globalThis.host.cache = { invalidate: paths => invalidations.push(paths) };
  storage.set('cookies', { MUSIC_U: 'mock-liked' });
  const { like, isLiked, liked } = await import('../index.js');
  assert.equal((await isLiked({ ids: ['43'] }))['43'], false);
  assert.deepEqual((await liked()).tracks.map(({ id }) => id), ['42']);
  await like({ id: '43', on: true });
  assert.equal((await isLiked({ ids: ['43'] }))['43'], true);
  assert.deepEqual((await liked()).tracks.map(({ id }) => id), ['43', '42']);
  assert.deepEqual(calls[5].params, { alg: 'itembased', trackId: 43, like: true, time: '3' });
  assert.deepEqual(invalidations[0], ['lyrics', 'browse', 'playlist/sys-cloud']);
  assert.ok(invalidations[1].includes('library/tracks'));
});

test('playlist reorder sends the full ordered IDs after comparing against the server', async (t) => {
  const { calls, storage } = mockHost(t, accountResponse(52),
    playlistResponse([11, 12, 13], undefined, 52), playlistResponse([11, 12, 13], [], 52), reply({ code: 200 }),
  );
  storage.set('cookies', { MUSIC_U: 'mock-sort' });
  const { playlist, movePlaylistTrack } = await import('../index.js');
  await playlist({ id: '22' });
  await movePlaylistTrack({ id: '22', from: 0, to: 2 });
  assert.equal(calls[2].params.n, 0);
  assert.deepEqual(calls[3].params, { pid: '22', trackIds: '["12","13","11"]', op: 'update' });
});

test('playlist reorder rejects an order that changed on another device', async (t) => {
  const { storage } = mockHost(t, accountResponse(53),
    playlistResponse([11, 12, 13], undefined, 53), playlistResponse([12, 11, 13], [], 53),
  );
  storage.set('cookies', { MUSIC_U: 'mock-sort-stale' });
  const { playlist, movePlaylistTrack } = await import('../index.js');
  await playlist({ id: '22' });
  await assert.rejects(movePlaylistTrack({ id: '22', from: 0, to: 2 }), /顺序已变化/);
});

test('playlist reorder rejects overlap both before and after validation, then accepts a retry', async (t) => {
  const check = deferredResponse();
  const write = deferredResponse();
  const { calls, storage } = mockHost(t, accountResponse(71),
    playlistResponse([1, 2, 3], undefined, 71), check.promise, write.promise,
    playlistResponse([2, 3, 1], [], 71), reply({ code: 200 }),
  );
  storage.set('cookies', { MUSIC_U: 'fixture-overlap' });
  const { playlist, movePlaylistTrack } = await import('../index.js');
  await playlist({ id: '22' });
  const first = movePlaylistTrack({ id: '22', from: 0, to: 2 });
  const again = () => movePlaylistTrack({ id: 22, from: 1, to: 0 });
  await assert.rejects(again(), /正在排序.*重试/);
  assert.equal(calls.length, 3);
  check.resolve(playlistResponse([1, 2, 3], [], 71));
  await new Promise(setImmediate);
  assert.equal(calls[3].params.op, 'update');
  await assert.rejects(again(), /正在排序.*重试/);
  assert.equal(calls.filter(c => c.params.op === 'update').length, 1);
  write.resolve(reply({ code: 200 }));
  await first;
  await again();
  assert.equal(calls[5].params.trackIds, '["3","2","1"]');
});

test('playlist reorder releases its guard after validation and update failures', async (t) => {
  const detail = playlistResponse([1, 2], [], 72);
  const failed = reply({ code: 500, message: 'fixture error' });
  const { calls, storage } = mockHost(t, accountResponse(72),
    playlistResponse([1, 2], undefined, 72), failed, detail, failed, detail, reply({ code: 200 }),
  );
  storage.set('cookies', { MUSIC_U: 'fixture-retry' });
  const { playlist, movePlaylistTrack } = await import('../index.js');
  await playlist({ id: '22' });
  const move = () => movePlaylistTrack({ id: '22', from: 0, to: 1 });
  await assert.rejects(move(), /fixture error/);
  await assert.rejects(move(), /fixture error/);
  await move();
  assert.equal(calls[6].params.trackIds, '["2","1"]');
});

test('playlist reorder on another playlist can finish while metadata is pending', async (t) => {
  const check = deferredResponse();
  const { calls, storage } = mockHost(t, accountResponse(73),
    playlistResponse([1, 2], undefined, 73), playlistResponse([3, 4], undefined, 73, 23),
    check.promise, playlistResponse([3, 4], [], 73, 23), reply({ code: 200 }), reply({ code: 200 }),
    playlistResponse([4, 3], [], 73, 23), reply({ code: 200 }),
  );
  const invalidated = [];
  globalThis.host.cache = { invalidate: paths => invalidated.push(paths) };
  storage.set('cookies', { MUSIC_U: 'fixture-independent' });
  const { playlist, movePlaylistTrack } = await import('../index.js');
  await playlist({ id: '22' });
  await playlist({ id: '23' });
  const move = id => movePlaylistTrack({ id, from: 0, to: 1 });
  const first = move('22');
  await move('23');
  assert.equal(calls[5].params.pid, '23');
  check.resolve(playlistResponse([1, 2], [], 73));
  await first;
  assert.equal(calls[6].params.pid, '22');
  assert.deepEqual(invalidated.slice(-2), [['playlist/23'], ['playlist/22']]);
  await move('23');
  assert.equal(calls[8].params.trackIds, '["3","4"]');
});

test('playlist reorder is scoped to the account and late success cannot overwrite its replacement', async (t) => {
  const write = deferredResponse();
  const { calls, storage } = mockHost(t, accountResponse(74),
    playlistResponse([1, 2], undefined, 74), playlistResponse([1, 2], [], 74), write.promise,
    accountResponse(75), playlistResponse([3, 4], undefined, 75), playlistResponse([3, 4], [], 75),
    reply({ code: 200 }), playlistResponse([4, 3], [], 75), reply({ code: 200 }),
  );
  storage.set('cookies', { MUSIC_U: 'fixture-left' });
  const { playlist, movePlaylistTrack, signOut } = await import('../index.js');
  const move = () => movePlaylistTrack({ id: '22', from: 0, to: 1 });
  await playlist({ id: '22' });
  const old = move();
  await new Promise(setImmediate);
  assert.equal(calls[3].params.trackIds, '["2","1"]');
  await signOut();
  storage.set('cookies', { MUSIC_U: 'fixture-right' });
  await playlist({ id: '22' });
  await move();
  write.resolve(reply({ code: 200 }));
  await old;
  await move();
  assert.equal(calls[9].params.trackIds, '["3","4"]');
});

test('session expiry clears credentials and blocks subsequent library writes', async (t) => {
  const { storage } = mockHost(t, accountResponse(54), reply({ code: 301 }));
  storage.set('cookies', { MUSIC_U: 'mock-expiry' });
  const { like, account } = await import('../index.js');
  await assert.rejects(like({ id: '43', on: true }), { code: 'signIn' });
  assert.equal(storage.get('cookies'), null);
  assert.equal(await account(), null);
  await assert.rejects(like({ id: '43', on: true }), { code: 'signIn' });
});

test('an expired response from an old request cannot clear a new session', async (t) => {
  const delayed = deferredResponse();
  const { storage } = mockHost(t, delayed.promise);
  const { api, resetSession } = await import('../client.js');
  storage.set('cookies', { MUSIC_U: 'mock-stale' });
  const oldRequest = api('/api/nuser/account/get');
  resetSession();
  storage.set('cookies', { MUSIC_U: 'mock-current' });
  delayed.resolve(reply({ code: 301 }));
  await assert.rejects(oldRequest, { code: 'signIn' });
  assert.deepEqual(storage.get('cookies'), { MUSIC_U: 'mock-current' });
});

test('heart beat is exposed in the song menu for a signed-in playable track', async (t) => {
  const { storage } = mockHost(t);
  const { trackMenu, menuAction } = await import('../index.js');
  const track = { id: '42' };
  assert.equal(trackMenu({ track }).some(item => item.id === 'heartbeat'), false);
  storage.set('cookies', { MUSIC_U: 'mock-heart-beat-menu' });
  assert.equal(trackMenu({ track })[0].id, 'heartbeat');
  assert.equal(trackMenu({ track: { ...track, unavailable: true } }).some(item => item.id === 'heartbeat'), false);
  assert.deepEqual(await menuAction({ id: 'heartbeat', track }), {
    station: { id: 'heartbeat', seed: '42' }, name: '心动模式',
  });
});

test('the host station entry routes Heartbeat to its own recommendation API', async (t) => {
  const { calls, storage } = mockHost(t, accountResponse(55),
    reply({ code: 200, playlist: [{ id: 22, userId: 55, specialType: 5 }] }),
    reply({ code: 200, data: [{ songInfo: { id: 42 } }, { songInfo: { id: 43 } }] }),
  );
  storage.set('cookies', { MUSIC_U: 'mock-heartbeat-station' });
  const { station, dislike } = await import('../index.js');
  const batch = await station({ id: 'heartbeat', seed: '42' });
  assert.deepEqual(batch.tracks.map(({ id }) => id), ['42', '43']);
  assert.equal(calls[2].url.pathname, '/eapi/playmode/intelligence/list');
  assert.equal(calls[2].params.playlistId, '22');
  await assert.rejects(dislike({ id: '42', station: 'heartbeat' }), { code: 'unsupported' });
});

test('adding and removing a song refreshes the affected playlist after the server reply', async (t) => {
  const { calls, storage } = mockHost(t, accountResponse(56),
    reply({ code: 200 }), reply({ code: 200 }), reply({ code: 400, message: 'fixture failure' }),
  );
  const invalidations = [];
  globalThis.host.cache = { invalidate: paths => invalidations.push(paths) };
  storage.set('cookies', { MUSIC_U: 'mock-playlist-edit' });
  const { addToPlaylist, removeFromPlaylist } = await import('../index.js');
  await addToPlaylist({ id: '22', trackIds: ['42'] });
  await removeFromPlaylist({ id: '22', trackIds: ['42'] });
  await assert.rejects(addToPlaylist({ id: '22', trackIds: ['43'] }), /fixture failure/);
  assert.deepEqual(calls.slice(1).map(({ params }) => params.op), ['add', 'del', 'add']);
  assert.deepEqual(invalidations, [['lyrics', 'browse', 'playlist/sys-cloud'], ['library/playlists', 'playlist/22'], ['library/playlists', 'playlist/22']]);
});

test('upgrading refreshes old lyrics and cloud pages once even without an account', async (t) => {
  const { storage } = mockHost(t);
  storage.set('wordLyricsCache', true);
  const invalidations = [];
  globalThis.host.cache = { invalidate: path => invalidations.push(path) };
  const { account } = await import('../index.js');
  assert.equal(await account(), null);
  assert.equal(await account(), null);
  assert.deepEqual(invalidations, [['lyrics', 'browse', 'playlist/sys-cloud']]);
});

test('cloud discovery navigates beyond the old fixed page range', async (t) => {
  const { calls, storage } = mockHost(t, accountResponse(61), reply({
    code: 200, count: 10000, hasMore: true, data: [{ songId: '9007199254740993', songName: 'Cloud file' }],
  }));
  storage.set('cookies', { MUSIC_U: 'mock-cloud-pages' });
  const { browse } = await import('../index.js');
  const page = await browse({ page: 'cloud:6500' });
  assert.deepEqual(calls[1].params, { offset: 6500, limit: 50 });
  assert.equal(page.filters[0].find(({ selected }) => selected)?.title, '131');
  assert.deepEqual(page.filters[0][0], { title: '上一页', page: 'cloud:6450' });
  assert.deepEqual(page.filters[0].at(-1), { title: '下一页', page: 'cloud:6550' });
  assert.equal(page.sections[0].tracks[0].id, '9007199254740993');
});

test('cloud discovery returns to the last page after files were removed', async (t) => {
  const { calls, storage } = mockHost(t, accountResponse(62),
    reply({ code: 200, count: 52, data: [] }),
    reply({ code: 200, count: 52, data: [{ songId: '7' }, { songId: '8' }] }),
  );
  storage.set('cookies', { MUSIC_U: 'mock-cloud-last-page' });
  const { browse } = await import('../index.js');
  const result = await browse({ page: 'cloud:150' });
  assert.deepEqual(calls.slice(1).map(({ params }) => params.offset), [150, 50]);
  assert.equal(result.filters[0].find(({ selected }) => selected)?.title, '2');
  assert.equal(result.filters[0].some(({ title }) => title === '下一页'), false);
  assert.equal(result.sections[0].tracks.length, 2);
});

test('cloud library card describes a partial preview and keeps the service total', async (t) => {
  const { storage, calls } = mockHost(t, accountResponse(63),
    reply({ code: 200, count: 210, data: [{ songId: '7' }, { songId: '8' }], hasMore: true }),
  );
  storage.set('cookies', { MUSIC_U: 'mock-cloud-preview' });
  const { playlist } = await import('../index.js');
  const result = await playlist({ id: 'sys-cloud' });
  assert.equal(result.trackCount, 210);
  assert.match(result.description, /预览前 2 首/);
  assert.equal(result.tracks.length, 2);
  assert.deepEqual(calls[1].params, { offset: 0, limit: 200 });
});

test('plugin lyrics retrieves account cloud lyrics after empty public lyrics', async (t) => {
  const { storage, calls } = mockHost(t, reply({ code: 200, lrc: { lyric: '[00:00]暂无歌词' } }),
    reply({ code: 200, lrc: '[00:01.00]云盘内嵌歌词' }),
  );
  storage.set('cookies', { MUSIC_U: 'mock-cloud-own-lyrics' });
  storage.set('account', { id: '64' });
  const { lyrics } = await import('../index.js');
  assert.deepEqual(await lyrics({ id: '9007199254740993' }), { lrc: '[00:01.00]云盘内嵌歌词' });
  assert.equal(calls[1].url.pathname, '/eapi/cloud/lyric/get');
  assert.deepEqual(calls[1].params, { userId: '64', songId: '9007199254740993', lv: -1, kv: -1 });
});

test('MV menu looks up song metadata only after the user selects it', async (t) => {
  const { calls } = mockHost(t, reply({ code: 200, songs: [{ id: 42, mv: 156 }] }));
  const opened = [];
  globalThis.host.openURL = url => opened.push(url);
  const { trackMenu, menuAction } = await import('../index.js');
  const track = { id: '42' };
  assert.ok(trackMenu({ track }).some(item => item.id === 'open-mv'));
  assert.equal(calls.length, 0);
  assert.deepEqual(await menuAction({ id: 'open-mv', track }), {});
  assert.deepEqual(calls[0].params, { c: '[{"id":42}]' });
  assert.deepEqual(opened, ['https://music.163.com/#/mv?id=156']);
});

test('MV menu shows a message without opening a browser when no MV exists', async (t) => {
  mockHost(t, reply({ code: 200, songs: [{ id: 42, mv: 0 }] }));
  globalThis.host.openURL = () => assert.fail('No MV URL should be opened');
  const { menuAction } = await import('../index.js');
  assert.deepEqual(await menuAction({ id: 'open-mv', track: { id: '42' } }), { toast: '这首歌没有可打开的 MV' });
});

test('web sign-in verifies the official session before storing selected cookies', async (t) => {
  const { calls, storage } = mockHost(t, accountResponse(66));
  const opened = [];
  globalThis.host.setting = key => key === 'loginMethod' ? 'web' : '';
  globalThis.host.webSignIn = async options => {
    opened.push(options);
    assert.equal(storage.get('cookies'), null);
    return { cookie: 'analytics=mock-ignored; MUSIC_U=mock-approved; __csrf=mock-csrf' };
  };
  const { signIn } = await import('../index.js');
  assert.equal((await signIn()).id, '66');
  assert.deepEqual(opened, [{ url: 'https://music.163.com/', cookiesOf: 'https://music.163.com/', until: ['MUSIC_U'] }]);
  assert.equal(calls[0].url.pathname, '/eapi/w/nuser/account/get');
  assert.match(calls[0].cookie, /MUSIC_U=mock-approved/);
  assert.doesNotMatch(calls[0].cookie, /analytics/);
  assert.deepEqual(storage.get('cookies'), { MUSIC_U: 'mock-approved', __csrf: 'mock-csrf' });
});

test('failed web sign-in keeps the previously verified account', async (t) => {
  const { storage } = mockHost(t, reply({ code: 200, profile: null }));
  storage.set('cookies', { MUSIC_U: 'mock-previous' });
  globalThis.host.setting = () => 'web';
  globalThis.host.webSignIn = async () => ({ cookie: 'MUSIC_U=mock-rejected' });
  const { signIn } = await import('../index.js');
  await assert.rejects(signIn(), { code: 'signIn' });
  assert.deepEqual(storage.get('cookies'), { MUSIC_U: 'mock-previous' });
});

test('closing or lacking the web window gives the QR fallback instructions', async (t) => {
  const { storage } = mockHost(t);
  globalThis.host.setting = () => 'web';
  globalThis.host.webSignIn = async () => { throw new Error('mock host error'); };
  const { signIn } = await import('../index.js');
  await assert.rejects(signIn(), /切回扫码登录/);
  assert.equal(storage.get('cookies'), null);
});

test('web result cannot restore a session after sign-out', async (t) => {
  const pending = deferredResponse();
  const { storage } = mockHost(t);
  globalThis.host.setting = () => 'web';
  globalThis.host.webSignIn = () => pending.promise;
  const { signIn, signOut } = await import('../index.js');
  const signingIn = signIn();
  await signOut();
  pending.resolve({ cookie: 'MUSIC_U=mock-late' });
  await assert.rejects(signingIn, /登录已取消/);
  assert.equal(storage.get('cookies'), null);
});

test('podcast discovery is a selected guest tab with its own listing', async (t) => {
  mockHost(t, reply({ code: 200, djRadios: [{ id: 14, name: 'Fixture show' }] }),
    reply({ code: 200, categories: [{ id: 9, name: 'Fixture category' }] }),
  );
  const { browse } = await import('../index.js');
  const result = await browse({ page: 'podcasts' });
  assert.deepEqual(result.tabs.find(tab => tab.page === 'podcasts'), { title: '播客', page: 'podcasts', selected: true });
  assert.equal(result.sections[0].playlists[0].id, 'podcast-radio:14');
  assert.equal(result.filters[0][1].page, 'podcasts:9');
});

test('podcast episodes do not reach music-only account mutations', async (t) => {
  const { storage } = mockHost(t);
  storage.set('cookies', { MUSIC_U: 'mock-podcast' });
  const { lyrics, played, like, addToPlaylist, savePlaylist, trackMenu } = await import('../index.js');
  const id = 'podcast-program:42';
  const menu = trackMenu({ track: { id } });
  assert.ok(menu.hide.includes('like'));
  assert.ok(menu.hide.includes('addToPlaylist'));
  assert.deepEqual(await lyrics({ id }), { lrc: '' });
  await played({ id });
  await assert.rejects(like({ id, on: true }), { code: 'unsupported' });
  await assert.rejects(addToPlaylist({ id: '7', trackIds: [id] }), { code: 'unsupported' });
  await assert.rejects(savePlaylist({ id: 'podcast-radio:14', on: true }), { code: 'unsupported' });
});

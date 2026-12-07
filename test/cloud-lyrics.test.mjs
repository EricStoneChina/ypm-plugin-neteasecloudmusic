import assert from 'node:assert/strict';
import test from 'node:test';
import { lyricsWithCloudFallback } from '../cloud-lyrics.js';

const block = lyric => ({ lyric });

function setup(reply, userId = '42', songId = '9007199254740993') {
  const calls = [];
  const dependencies = {
    songId,
    getAccountId() {
      calls.push('account');
      return userId;
    },
    async api(path, params) {
      calls.push({ path, params });
      return typeof reply === 'function' ? reply() : reply;
    },
  };
  return { calls, run: online => lyricsWithCloudFallback(online, dependencies) };
}

const embedded = '[00:01.000]云盘歌词';
const translated = '[00:01.000]Embedded lyrics';

test('usable official LRC and structured YRC take priority', async () => {
  const { run, calls } = setup({ lrc: embedded });
  const lrc = '[00:02.000]在线歌词';
  const translation = '[00:02.000]Online lyrics';

  assert.deepEqual(await run({ lrc, tlyric: block(translation) }), { lrc, translation });
  assert.deepEqual(await run({
    lrc: block('[00:00]暂无歌词'),
    yrc: block('[2000,100](2000,100,0)在线歌词'),
    tlyric: block(translation),
    nolyric: true,
  }), {
    lrc: '[00:00]暂无歌词',
    translation,
    lines: [{
      start: 2000, end: 2100, text: '在线歌词', translation: 'Online lyrics',
      words: [{ start: 2000, end: 2100, text: '在线歌词' }],
    }],
  });
  assert.deepEqual(calls, []);
});

test('falls back for empty, metadata-only, placeholder and uncollected online lyrics', async () => {
  const fixtures = [
    {},
    { lrc: block('  '), tlyric: block('[00:01]Translation only') },
    { lrc: block('\ufeff[ti:Track]\r\n[ar:Artist]\r\n[00:00.00]') },
    { lrc: block('[00:00][00:01]暂无歌词\n[00:02]纯音乐，请欣赏。') },
    { lrc: block('[00:00]无歌词'), yrc: block('[0,100](0,100,0)纯音乐') },
    { lrc: block('[00:02]缓存歌词'), uncollected: true },
  ];
  const expectedCall = {
    path: '/api/cloud/lyric/get',
    params: { userId: '42', songId: '9007199254740993', lv: -1, kv: -1 },
  };
  for (const fixture of fixtures) {
    const { run, calls } = setup({ code: 200, lrc: embedded, tlyric: block(translated) });
    assert.deepEqual(await run(fixture), { lrc: embedded, translation: translated });
    assert.deepEqual(calls, ['account', expectedCall]);
  }
});

test('supports lyric blocks with string translations and omits blank translations', async () => {
  const cloud = { lrc: block(embedded), tlyric: translated };
  assert.deepEqual(await setup(cloud).run({ nolyric: true }), { lrc: embedded, translation: translated });
  assert.deepEqual(await setup({ ...cloud, tlyric: block(' \n ') }).run({}), { lrc: embedded });
});

test('requires valid account and track IDs before calling the API', async () => {
  for (const [userId, songId] of [[null, '7'], ['other', '7'], [0, '7'], ['42', 'invalid']]) {
    const { run, calls } = setup({ lrc: embedded }, userId, songId);
    assert.deepEqual(await run({}), { lrc: '' });
    assert.deepEqual(calls, ['account']);
  }
});

test('preserves official output when cloud lyrics are missing, unusable or unavailable', async () => {
  const lrc = '[ti:Track]\n[00:00]暂无歌词';
  const translation = '[00:00]No lyrics';
  const online = { lrc: block(lrc), tlyric: block(translation) };
  const fixtures = [
    null,
    { code: 404, lrc: embedded },
    { code: 200, tlyric: translated },
    { lrc: block(42) },
    { lrc: block('[00:00.000]纯音乐 请欣赏') },
    () => { throw new Error('offline'); },
  ];
  for (const fixture of fixtures) {
    assert.deepEqual(await setup(fixture).run(online), { lrc, translation });
  }
  let apiCalls = 0;
  const unavailableAccount = {
    songId: '7',
    getAccountId() { throw new Error('Account storage unavailable'); },
    api() { apiCalls++; },
  };
  assert.deepEqual(await lyricsWithCloudFallback(online, unavailableAccount), { lrc, translation });
  assert.equal(apiCalls, 0);
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { HEARTBEAT, createHeartbeat } from '../heartbeat.js';
import { track as trackOf } from '../models.js';

const favorites = { id: '100', specialType: 5, creator: { userId: 7 } };

function recommendation(id, privilege) {
  return { songInfo: { id, name: `song ${id}`, al: { name: 'album' }, privilege } };
}

function fixture({ data = [], ...overrides } = {}) {
  const requests = [];
  const heartbeat = createHeartbeat({
    api: async (path, params) => {
      requests.push({ path, params });
      return { data };
    },
    myId: async () => '7',
    rawPlaylists: async (uid) => {
      assert.equal(uid, '7');
      return [favorites];
    },
    recentInfo: async () => assert.fail('unexpected recent playback request'),
    likedList: async () => assert.fail('unexpected liked songs request'),
    songDetails: async () => assert.fail('unexpected seed details request'),
    trackOf,
    fail: (code, message) => { throw Object.assign(new Error(message), { code }); },
    ...overrides,
  });
  return { heartbeat, requests };
}

const idsOf = ({ tracks }) => tracks.map(({ id }) => id);

test('starts from the selected song using the account’s own favorites and the heartbeat API', async () => {
  const seed = '9007199254740993';
  const { heartbeat, requests } = fixture({
    rawPlaylists: async () => [
      { ...favorites, id: '99', creator: { userId: 8 } },
      { ...favorites, id: '101', specialType: 0 },
      { ...favorites, specialType: '5' },
    ],
    data: [recommendation(8), recommendation(seed), recommendation(9), recommendation(8)],
  });
  assert.equal(HEARTBEAT, 'heartbeat');
  const result = await heartbeat({ seed });
  assert.deepEqual(idsOf(result), [seed, '8', '9']);
  assert.equal(result.more, true);
  assert.deepEqual(requests, [{
    path: '/api/playmode/intelligence/list',
    params: { songId: seed, playlistId: '100', startMusicId: seed, type: 'fromPlayOne', count: 100 },
  }]);
});

test('loads missing seed details, then uses the queue tail as the next recommendation seed', async () => {
  const detailIds = [];
  const data = [recommendation(8), recommendation(9), recommendation(10)];
  const { heartbeat, requests } = fixture({
    data,
    songDetails: async (ids) => {
      detailIds.push(ids);
      return [{ id: ids[0], name: 'selected' }];
    },
  });
  const first = await heartbeat({ seed: '4' });
  assert.deepEqual(idsOf(first), ['4', '8', '9', '10']);
  data.push(recommendation(11));
  const next = await heartbeat({ seed: first.tracks.at(-1).id });
  assert.deepEqual(requests.map(({ params }) => [params.songId, params.startMusicId]), [['4', '4'], ['10', '10']]);
  assert.deepEqual(detailIds, [['4']]);
  // The host appends the next batch after dropping songs already queued.
  assert.deepEqual(idsOf(next), ['10', '8', '9', '11']);
  assert.deepEqual(idsOf(next).filter((id) => !idsOf(first).includes(id)), ['11']);
});

test('without an explicit seed it uses fresh recent playback without replaying the fallback song', async () => {
  const { heartbeat, requests } = fixture({
    data: [recommendation(8), recommendation(9)],
    recentInfo: async (force) => {
      assert.equal(force, true);
      return { tracks: [{ id: '2', unavailable: true }, { id: 'not-a-song' }, { id: '8' }] };
    },
  });
  assert.deepEqual(idsOf(await heartbeat()), ['9']);
  assert.equal(requests[0].params.songId, '8');
});

test('without recent songs it falls back to a valid liked song ID', async () => {
  const { heartbeat, requests } = fixture({
    data: [recommendation(8)],
    recentInfo: async () => ({ tracks: [] }),
    likedList: async () => ['0', '90'],
  });
  assert.deepEqual(idsOf(await heartbeat()), ['8']);
  assert.equal(requests[0].params.startMusicId, '90');
});

test('skips malformed, duplicate and unavailable recommendations using their privileges', async () => {
  const { heartbeat } = fixture({
    data: [null, { id: 6 }, recommendation(0), recommendation(7, { st: -1 }),
      recommendation(8, { pl: 0 }), recommendation(8, { pl: 128000 }), recommendation(8)],
    songDetails: async () => [{ id: '7', unavailable: true }],
  });
  assert.deepEqual(idsOf(await heartbeat({ seed: '7' })), ['8']);
});

test('reports an unavailable station for an empty, malformed or entirely unplayable batch', async () => {
  for (const data of [[], { list: [] }, [recommendation(8, { pl: 0 })]]) {
    const { heartbeat } = fixture({ data, songDetails: async () => [] });
    await assert.rejects(heartbeat({ seed: '7' }), { code: 'unavailable', message: '心动模式暂时没有可推荐的歌曲' });
  }
});

test('returns the playable seed alone when nothing else is available', async () => {
  const { heartbeat } = fixture({ data: [recommendation(7), recommendation(8, { pl: 0 })] });
  const result = await heartbeat({ seed: '7' });
  assert.deepEqual(idsOf(result), ['7']);
  assert.equal(result.more, false);
});

test('rejects invalid seeds, missing seeds and someone else’s favorites before requesting recommendations', async () => {
  const { heartbeat, requests } = fixture({
    rawPlaylists: async () => [{ ...favorites, creator: { userId: 8 } }],
  });
  await assert.rejects(heartbeat({ seed: 'sys-recent' }), { code: 'unavailable', message: '无效的网易云资源编号' });
  await assert.rejects(heartbeat({ seed: '4' }), { code: 'unavailable', message: '心动模式需要先收藏或播放一些歌曲' });
  assert.deepEqual(requests, []);

  const empty = fixture({ recentInfo: async () => ({ tracks: [] }), likedList: async () => [] });
  await assert.rejects(empty.heartbeat(), { code: 'unavailable', message: '心动模式需要先收藏或播放一些歌曲' });
  assert.deepEqual(empty.requests, []);
});

test('requires login and preserves a session error from the recent playback endpoint', async () => {
  const signIn = Object.assign(new Error('请先登录网易云音乐'), { code: 'signIn' });
  const rejectSignIn = async () => { throw signIn; };
  const signedOut = fixture({ myId: rejectSignIn, rawPlaylists: async () => assert.fail('must check login first') });
  await assert.rejects(signedOut.heartbeat({ seed: '4' }), signIn);
  assert.deepEqual(signedOut.requests, []);

  const expired = fixture({ recentInfo: rejectSignIn });
  await assert.rejects(expired.heartbeat(), signIn);
  assert.deepEqual(expired.requests, []);
});

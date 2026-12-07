import assert from "node:assert/strict";
import test from "node:test";
import { createPodcasts, PODCASTS_PAGE, isPodcastPage, isPodcastPlaylist, isPodcastTrack } from "../podcasts.js";
import { playlist, track } from "../models.js";

const radioId = "9007199254740993";
const episodeId = "901";
const audioId = "9007199254740995";
const radio = {
  id: radioId, name: "电台", picUrl: "http://images.test/radio.jpg", desc: "电台简介",
  dj: { userId: 77, nickname: "主播" }, programCount: 31, subed: true,
};
const program = {
  id: episodeId, name: "一期节目", description: "节目简介", radio: { id: radioId },
  coverUrl: "http://images.test/episode.jpg", mainSong: { id: audioId, name: "声音", duration: 120000 },
};
const catalog = "/api/djradio/hot/v1";
const categories = "/api/djradio/category/get";
const radioDetail = "/api/djradio/v2/get";
const programList = "/api/dj/program/byradio";
const programDetail = "/api/dj/program/detail";
const player = "/api/song/enhance/player/url/v1";
const audio = { id: audioId, code: 200, url: "http://audio.test/full.mp3", type: "MP3", br: 128000 };

function fixture(routes, options = {}) {
  const calls = [];
  const opened = [];
  const podcasts = createPodcasts({
    async api(path, params) {
      calls.push([path, params]);
      const response = routes[path];
      assert.notEqual(response, undefined, `unexpected request: ${path}`);
      return typeof response === "function" ? response(params) : response;
    },
    trackOf: track,
    playlistOf: playlist,
    t: (message, params) => message.replace(/\{(\w+)\}/g, (_, key) => params[key]),
    openURL: (url) => opened.push(url),
    ...options,
  });
  return { podcasts, calls, opened };
}

const unavailable = { code: "unavailable" };

test("catalog uses read-only playlist cards, category filters, and real next/previous pages", async () => {
  const category = { id: 2, name: "音乐播客" };
  const { podcasts, calls } = fixture({
    [catalog]: { djRadios: [radio, { id: 0 }, null], hasMore: true },
    [categories]: { categories: [category, { id: 0, name: "无效" }] },
    "/api/djradio/hot": { djRadios: [radio], hasMore: false },
  });
  const hot = await podcasts.browse({ page: PODCASTS_PAGE });
  const [card] = hot.sections[0].playlists;
  assert.equal(hot.sections[0].playlists.length, 1);
  assert.equal(card.id, `podcast-radio:${radioId}`);
  assert.equal(card.owner, "主播");
  assert.equal(card.trackCount, 31);
  assert.equal(card.fixed, true);
  assert.equal(card.mine, false);
  assert.equal(card.saved, false);
  assert.equal(hot.filters[0][0].selected, true);
  assert.equal(hot.filters[1][0].page, "podcasts:hot:30");
  assert.equal(isPodcastPage(hot.filters[1][0].page), true);
  assert.equal(isPodcastPlaylist(card.id), true);
  assert.equal(isPodcastPlaylist(radioId), false);
  const byCategory = await podcasts.browse({ page: hot.filters[0][1].page });
  assert.equal(byCategory.sections[0].title, category.name);
  assert.equal(byCategory.filters[0][1].selected, true);
  const hotPage2 = await podcasts.browse({ page: hot.filters[1][0].page });
  assert.equal(hotPage2.filters[1][0].page, PODCASTS_PAGE);
  assert.deepEqual(calls.filter(([path]) => path !== categories), [
    [catalog, { limit: 30, offset: 0 }],
    ["/api/djradio/hot", { cateId: "2", limit: 30, offset: 0 }],
    [catalog, { limit: 30, offset: 30 }],
  ]);
});

test("episode details preserve the real program ID and provide menu navigation after a reload", async () => {
  const { podcasts, calls, opened } = fixture({
    [radioDetail]: { data: radio },
    [programList]: ({ offset }) => offset === 0 ? { programs: [program], more: true } : {
      programs: [{ ...program, id: "902", mainSong: null }], more: false,
    },
  });
  const first = await podcasts.playlist({ id: `podcast-radio:${radioId}` });
  assert.equal(first.name, "电台 · 第 1 页");
  assert.match(first.description, /在节目右键菜单中翻页/);
  const [row] = JSON.parse(JSON.stringify(first.tracks));
  assert.equal(row.id, `podcast-program:${episodeId}`);
  assert.equal(row.name, "一期节目");
  assert.equal(row.url, `https://music.163.com/#/program?id=${episodeId}`);
  assert.equal(row.duration, 120000);
  assert.equal(row.unavailable, false);
  assert.equal(row.album.id, "");
  assert.equal(row.artists[0].id, "");
  assert.equal(isPodcastTrack(row.id), true);
  assert.equal(isPodcastTrack(audioId), false);
  const menu = podcasts.trackMenu({ track: row, playlist: "" });
  assert.deepEqual(menu.hide, ["like", "addToPlaylist", "similar", "dislike"]);
  const [next, web] = menu.items;
  assert.equal(next.title, "下一页");
  assert.deepEqual(podcasts.menuAction({ id: next.id, track: row }), { open: { kind: "playlist", id: next.id } });
  podcasts.menuAction({ id: web.id, track: row });
  assert.deepEqual(opened, [row.url]);
  const second = await podcasts.playlist({ id: next.id });
  assert.equal(second.name, "电台 · 第 2 页");
  assert.equal(second.tracks[0].unavailable, true);
  const [previous, page2Web] = podcasts.trackMenu({ track: second.tracks[0], playlist: second.id }).items;
  assert.equal(previous.title, "上一页");
  assert.equal(previous.id, first.id);
  assert.equal(page2Web.id, web.id);
  assert.throws(() => podcasts.menuAction({ id: next.id, track: second.tracks[0], playlist: second.id }), unavailable);
  assert.deepEqual(calls.filter(([path]) => path === programList).map(([, params]) => params), [
    { radioId, limit: 30, offset: 0, asc: false },
    { radioId, limit: 30, offset: 30, asc: false },
  ]);
});

test("playback rechecks the program and radio, then uses the exact mainSong ID", async () => {
  const { podcasts, calls } = fixture({
    [programDetail]: { program },
    [radioDetail]: { data: radio },
    [player]: { data: [{ ...audio, id: episodeId }, audio] },
  });
  const source = await podcasts.stream({ id: `podcast-program:${episodeId}` });
  assert.equal(source.url, "https://audio.test/full.mp3");
  assert.equal(source.type, "mp3");
  assert.equal(source.bitRate, 128);
  assert.deepEqual(calls, [
    [programDetail, { id: episodeId }],
    [radioDetail, { id: radioId }],
    [player, { ids: `[${audioId}]`, level: "standard", encodeType: "flac" }],
  ]);
});

test("unpaid programs and radios never reach the song player endpoint", async () => {
  const cases = [
    { program: { ...program, programFeeType: 1, buyed: false }, radio },
    { program, radio: { ...radio, feeInfo: { price: 900, buyed: false } } },
    { program: { ...program, canPlay: false }, radio },
    { program: { ...program, mainSong: { ...program.mainSong, fee: 4 }, buyed: false }, radio },
  ];
  for (const item of cases) {
    const { podcasts, calls } = fixture({
      [programDetail]: { program: item.program }, [radioDetail]: { data: item.radio },
    });
    await assert.rejects(podcasts.stream({ id: `podcast-program:${episodeId}` }), unavailable);
    assert.equal(calls.some(([path]) => path === player), false);
  }
});

test("purchased programs still require a successful full audio response", async () => {
  const variants = [
    { ...audio, code: 403 }, { ...audio, url: null }, { ...audio, id: episodeId },
    { ...audio, freeTrialInfo: { start: 0, end: 30000 } },
    { ...audio, freeTrialPrivilege: { listenType: 1 } }, { ...audio, url: "file:///stream" }, audio,
  ];
  for (const item of variants) {
    const { podcasts, calls } = fixture({
      [programDetail]: { program: { ...program, programFeeType: 1 } },
      [radioDetail]: { data: { ...radio, feeInfo: { price: 900, buyed: true } } },
      [player]: { data: [item] },
    });
    const stream = podcasts.stream({ id: `podcast-program:${episodeId}` });
    if (item === audio) assert.equal((await stream).url, "https://audio.test/full.mp3");
    else await assert.rejects(stream, unavailable);
    assert.equal(calls.at(-1)[0], player);
  }
});

test("an account change invalidates the playback permission check", async () => {
  let epoch = 0;
  const { podcasts, calls } = fixture({
    [programDetail]: { program },
    [radioDetail]: () => {
      epoch++;
      return { data: radio };
    },
  }, { sessionRevision: () => epoch });
  await assert.rejects(podcasts.stream({ id: `podcast-program:${episodeId}` }), unavailable);
  assert.equal(calls.some(([path]) => path === player), false);
});

test("invalid routes and missing audio IDs do not reach unrelated endpoints", async () => {
  const { podcasts, calls } = fixture({ [programDetail]: { program: { ...program, mainSong: null } } });
  await assert.rejects(podcasts.browse({ page: "podcasts:hot:7" }), unavailable);
  await assert.rejects(podcasts.playlist({ id: "podcast-radio:0" }), unavailable);
  await assert.rejects(podcasts.stream({ id: `podcast-program:${episodeId}:30` }), unavailable);
  await assert.rejects(podcasts.stream({ id: `podcast-program:${episodeId}` }), unavailable);
  assert.deepEqual(calls, [[programDetail, { id: episodeId }]]);
});

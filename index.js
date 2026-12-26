// 网易云音乐 for YesPlayMusic 3.x
//
// 本插件是社区维护的第三方音乐源插件，与网易公司、YesPlayMusic 官方均无关联。
//
// 所有请求走网易云 PC 客户端使用的 eapi 接口（见 client.js）。插件导出的函数名就是
// 宿主调用的操作名：不导出的功能界面上不会出现。每个函数收到一个参数对象，可以 async，
// 返回值需能 JSON 序列化。
//
// 默认在网易云音乐 App 扫码。也可在插件设置中选择宿主的网易云网页登录。

import { api, fail, hasSession, resetSession, saveSession, session, sessionRevision, verify, webSession } from "./client.js";
import * as model from "./models.js";
import { t } from "./i18n.js";
import { createHeartbeat, HEARTBEAT } from "./heartbeat.js";
import { lyricsWithCloudFallback } from "./cloud-lyrics.js";
import { createPodcasts, PODCASTS_PAGE, isPodcastPage, isPodcastPlaylist, isPodcastTrack } from "./podcasts.js";

const PAGE = 50;
const LIKED_PAGE = 500;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const offsetOf = (value) => Math.max(0, Math.floor(Number(value) || 0));

function requestId(id) {
  const value = Number(id);
  return Number.isSafeInteger(value) ? value : String(id);
}

function addedAt(value) {
  return typeof value === "number" && value > 0 ? new Date(value).toISOString() : undefined;
}

function entryTrack(id, added, byId) {
  const track = byId.get(id);
  return track
    ? { ...track, added: added || track.added }
    : { id, name: t("歌曲已不可用"), unavailable: true, added };
}

const needSignIn = () => fail("signIn", "请先登录网易云音乐");

// ── 账号状态（内存缓存） ──

let me = null; // { id, name, imageUrl }
let meToken = ""; // me 属于哪份登录状态（MUSIC_U）
let likedIds = null; // { uid, at, ids: string[] }
let savedAlbumIds = null; // { uid, ids: Set, complete: boolean }
let libraryRevision = 0;

function libraryStamp() {
  return `${sessionRevision()}:${libraryRevision}`;
}

function clearLibraryCache(...paths) {
  libraryRevision++;
  likedIds = null;
  favCache = null;
  likedPages.clear();
  listsCache = null;
  if (paths.length) host.cache?.invalidate?.(paths);
}

function resetAccountState() {
  clearLibraryCache();
  savedAlbumIds = null;
  recentCache = null;
  dailyCache = null;
  cloudCardCache = null;
}

const loggedIn = hasSession;

// ── 数据转换（在 model 基础上补充时长缓存，供上报听歌记录用） ──

const durations = new Map(); // 歌曲 id → 时长（秒）

function trackOf(s, privilege) {
  const tr = model.track(s, privilege);
  if (tr && tr.duration > 0) {
    if (durations.size > 50000) durations.clear();
    durations.set(tr.id, Math.round(tr.duration / 1000));
  }
  return tr;
}

function tracksOf(songs, privileges) {
  const pm = new Map((privileges || []).map((p) => [String(p.id), p]));
  return (songs || []).map((s) => trackOf(s, pm.get(String(s.id)))).filter(Boolean);
}

// 按 id 批量取歌曲详情，返回顺序与 ids 一致。调用方决定是否补上缺失的曲目。
async function songDetails(ids, deadline = Date.now() + 25_000) {
  const unique = [...new Set(ids.map(String))];
  const chunks = [];
  for (let i = 0; i < unique.length; i += 500) chunks.push(unique.slice(i, i + 500));
  const byId = new Map();
  let next = 0;
  async function worker() {
    while (next < chunks.length) {
      const chunk = chunks[next++];
      const load = () => {
        const remaining = deadline - Date.now();
        if (remaining <= 0) fail("failed", "歌单曲目读取超时，请重试");
        return api("/api/v3/song/detail", { c: JSON.stringify(chunk.map((id) => ({ id: requestId(id) }))) },
          { timeout: Math.min(9_000, remaining) });
      };
      const r = await load().catch((error) => {
        if (!error.retryable || Date.now() >= deadline) throw error;
        return load();
      });
      for (const tr of tracksOf(r.songs, r.privileges)) byId.set(tr.id, tr);
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, chunks.length) }, worker));
  return ids.map((id) => byId.get(String(id))).filter(Boolean);
}

// ── 账号 ──

export async function account() {
  if (host.cache?.invalidate && host.storage.get("wordLyricsCache") !== 3) {
    host.cache.invalidate(["lyrics", "browse", "playlist/sys-cloud"]);
    host.storage.set("wordLyricsCache", 3);
  }
  const run = signInRun;
  const token = session().MUSIC_U || "";
  if (!token) {
    me = null;
    meToken = "";
    return null;
  }
  const revision = sessionRevision();
  let r;
  try {
    r = await api("/api/nuser/account/get");
  } catch (error) {
    if (error.code !== "signIn") throw error;
  }
  if (run !== signInRun) return null;
  if (!r?.profile?.userId || !hasSession()) {
    if (sessionRevision() === revision) resetSession();
    me = null;
    meToken = "";
    resetAccountState();
    return null;
  }
  const next = { id: String(r.profile.userId), name: r.profile.nickname || "", imageUrl: r.profile.avatarUrl || "" };
  if (!me || me.id !== next.id) resetAccountState();
  me = next;
  meToken = session().MUSIC_U;
  return me;
}

async function myId() {
  const token = session().MUSIC_U || "";
  if (!token) throw needSignIn();
  if (!me || meToken !== token) await account();
  if (!me) throw needSignIn();
  return me.id;
}

// 每次登录一个编号。用户关掉登录窗口时宿主不会通知插件，上一次的轮询还在跑；
// 再点登录时让它停下，避免两边轮流改二维码。
let signInRun = 0;

export async function signIn() {
  const run = ++signInRun;

  const assertCurrent = () => {
    if (run !== signInRun) throw new Error(t("登录已取消"));
  };
  async function finish(cookies) {
    assertCurrent();
    if (!cookies.MUSIC_U) fail("signIn", "网易云未返回登录状态，请重试");
    const verified = await verify(cookies);
    assertCurrent();
    saveSession(verified);
    resetAccountState();
    host.cache?.invalidate?.();
    me = verified.account;
    meToken = verified.cookies.MUSIC_U;
    return me;
  }

  if (host.setting("loginMethod") === "web") {
    let response;
    try {
      response = await host.webSignIn({
        url: "https://music.163.com/",
        cookiesOf: "https://music.163.com/",
        until: ["MUSIC_U"],
      });
    } catch {
      assertCurrent();
      fail("signIn", "网页登录未完成或当前播放器不支持，可在插件设置切回扫码登录");
    }
    return finish(webSession(response?.cookie));
  }

  const deadline = Date.now() + 9.5 * 60 * 1000; // 宿主最多等 10 分钟
  while (Date.now() < deadline) {
    const k = await api("/api/login/qrcode/unikey", { type: 3 }, { cookies: {}, persist: false });
    assertCurrent();
    if (!k.unikey) fail("signIn", "未能生成登录二维码，请重试");
    const qr = `https://music.163.com/login?codekey=${encodeURIComponent(k.unikey)}`;
    host.signInPrompt({ qr, text: t("打开网易云音乐 App 扫码登录") });
    while (Date.now() < deadline) {
      await sleep(2000);
      assertCurrent();
      const { result, cookies } = await api(
        "/api/login/qrcode/client/login",
        { key: k.unikey, type: 3 },
        { raw: true, cookies: {}, persist: false, withCookies: true }
      );
      assertCurrent();
      const code = Number(result.code);
      if (code === 800) break; // 二维码过期，换一个
      if (code === 802) host.signInPrompt({ qr, text: t("已扫码，请在手机上确认") });
      if (code === 803) return finish(cookies);
      if (code === 8821) fail("signIn", "网易云要求安全验证，请先在网易云官方客户端完成验证后再试");
      if (code !== 801 && code !== 802) throw new Error(result.message || `QR: ${code}`);
    }
  }
  throw new Error(t("登录超时了，请再试一次"));
}

export async function signOut() {
  signInRun++;
  resetSession();
  me = null;
  meToken = "";
  resetAccountState();
  host.cache?.invalidate?.();
}

export async function profile() {
  const uid = await myId();
  const [r, lists, week, albums] = await Promise.all([
    api(`/api/v1/user/detail/${uid}`),
    rawPlaylists(uid),
    api("/api/v1/play/record", { uid, type: 1 }).catch(() => null), // 最近一周听得最多
    api("/api/album/sublist", { limit: 1, offset: 0, total: true }).catch(() => null), // 只要数量
  ]);
  const p = r.profile || {};
  const mine = (lists || []).map((x) => model.playlist(x, uid)).filter((x) => x.mine);
  const weekData = week?.weekData || [];
  const top = weekData
    .slice(0, 20)
    .map((x) => {
      const tr = trackOf(x.song);
      return tr ? { ...tr, plays: x.playCount || 0 } : null;
    })
    .filter(Boolean);

  // 本周最常听的歌手：把一周榜单里每首歌的播放次数按歌手汇总。
  const byArtist = new Map();
  for (const x of weekData) {
    const plays = Number(x.playCount) || 0;
    for (const a of x.song?.ar || []) {
      if (!a?.name) continue;
      const key = String(a.id || a.name);
      const cur = byArtist.get(key) || { artist: model.artist(a), plays: 0 };
      cur.plays += plays;
      byArtist.set(key, cur);
    }
  }
  const topArtists = [...byArtist.values()].sort((a, b) => b.plays - a.plays).slice(0, 5);

  const badges = [];
  if (r.level) badges.push(`Lv.${r.level}`);
  if (Number(p.vipType) > 0) badges.push(t("黑胶 VIP"));

  const facts = [
    { label: t("关注"), value: String(p.follows ?? 0) },
    { label: t("粉丝"), value: String(p.followeds ?? 0) },
  ];
  if (p.createTime) facts.push({ label: t("加入"), value: `${new Date(p.createTime).getFullYear()} 年` });

  return {
    name: p.nickname || me.name,
    imageUrl: p.avatarUrl ? String(p.avatarUrl).replace(/^http:/, "https:") : undefined,
    signature: p.signature || undefined,
    badges,
    facts,
    // 宿主最多画三张统计卡，点进去分别跳到音乐库对应的标签。
    stats: [
      { label: t("累计听歌"), value: r.listenSongs ?? 0, unit: t("首"), link: "songs" },
      { label: t("收藏专辑"), value: albums?.count ?? 0, link: "albums" },
      { label: t("我的歌单"), value: mine.length, link: "playlists" },
    ],
    topArtists: topArtists.length ? topArtists : undefined,
    topTracks: top.length ? { title: t("本周最常听"), tracks: top } : undefined,
    playlists: mine,
  };
}

// ── 发现 ──

// 榜单条目带上前三首歌：宿主的「榜单卡片」会把这几首直接列在卡片里。
// /api/toplist 只返回歌单本身（tracks 是 null），歌要另外取一次。
async function chartOf(x) {
  const r = await api("/api/v6/playlist/detail", { id: x.id, n: 3, s: 8 }, { timeout: 8000 }).catch(() => null);
  return { ...model.playlist(x, me?.id || ""), tracks: tracksOf(r?.playlist?.tracks).slice(0, 3) };
}

// 首页顺序：模式大卡 → 榜单卡 → 推荐歌单 → 新碟墙 → 新歌网格。
// 宿主能画的排布只有 modes / shelf / songs / charts / grid 五种，这里按视觉重量排。
export async function home() {
  const signed = loggedIn();
  const quiet = (p, label) =>
    p.catch((e) => {
      console.warn(label, e.message || e);
      return null;
    });
  const [daily, rec, fresh, discs, charts] = await Promise.all([
    signed ? quiet(dailyInfo(), "daily") : null,
    quiet(
      signed ? api("/api/v1/discovery/recommend/resource") : api("/api/personalized/playlist", { limit: 30, total: true, n: 1000 }),
      "recommend"
    ),
    quiet(api("/api/personalized/newsong", { type: "recommend", limit: 12, areaId: 0 }), "newsong"),
    quiet(api("/api/album/new", { area: "ALL", limit: 20, offset: 0, total: true }), "newalbum"),
    quiet(api("/api/toplist"), "toplist"),
  ]);
  if (!rec && !fresh && !discs && !charts) throw new Error(t("连不上网易云音乐"));

  const sections = [];
  const modes = [];
  if (signed) {
    if (daily?.tracks?.length) {
      modes.push({
        title: t("每日推荐"),
        subtitle: t("每天 6:00 更新"),
        imageUrl: daily.cover || undefined,
        tracks: daily.tracks,
      });
    }
    modes.push({ title: t("私人 FM"), subtitle: t("根据你的口味一直放下去"), station: "fm" });
    modes.push({ title: t("心动模式"), subtitle: t("用喜欢的歌曲发现更多相似音乐"), station: HEARTBEAT });
  }
  if (modes.length) sections.push({ style: "modes", modes });

  const top = (
    await Promise.all((charts?.list || []).filter((x) => x && x.id).slice(0, 4).map(chartOf))
  ).filter((x) => x.tracks.length);
  if (top.length) sections.push({ title: t("排行榜"), style: "charts", playlists: top });

  const lists = (rec?.recommend || rec?.result || []).map((x) => model.playlist(x, me?.id || ""));
  if (lists.length) sections.push({ title: t("推荐歌单"), style: "shelf", playlists: lists });

  const albums = (discs?.albums || []).map(model.album);
  if (albums.length) sections.push({ title: t("新碟上架"), style: "grid", albums });

  const tracks = (fresh?.result || []).map((x) => trackOf(x.song)).filter(Boolean);
  if (tracks.length) sections.push({ title: t("新歌速递"), style: "songs", tracks });

  return { title: t("网易云音乐"), sections };
}

// ── 发现页 ──
//
// 宿主 3.0.0 的侧边栏是固定的四个按钮，plugin.json 里的 navigation 不会出现在侧边栏；
// Browse 的 title / description / imageUrl 和 Section 的 links / morePage 也不会被画出来。
// 所以所有二级页面都必须挂在这一页的 tabs（组卡）和 filters（分类标签）上。

// 分类面板：和网易云的「更多分类」一致，先用 API 真实存在的分类名。
const GROUPS = [
  ["语种", ["华语", "欧美", "日语", "韩语", "粤语"]],
  ["风格", ["流行", "摇滚", "民谣", "电子", "说唱", "爵士", "古典", "轻音乐", "古风", "ACG", "民族"]],
  ["场景", ["清晨", "夜晚", "学习", "工作", "运动", "通勤", "旅行"]],
  ["情感", ["怀旧", "清新", "浪漫", "伤感", "治愈", "放松", "孤独"]],
  ["主题", ["影视原声", "游戏", "动漫", "校园", "雨天"]],
];

const QUICK = ["华语", "欧美", "日语", "流行", "摇滚", "民谣", "电子"];
const PL_ALL = "pl:全部";
const LISTENS = "listens";
const CLOUD_PAGE = 50;
const CLOUD_PREVIEW = 200;

function cloudOffset(page) {
  const offset = Number(String(page).split(":")[1] || 0);
  return Number.isSafeInteger(offset) && offset >= 0 ? offset : 0;
}

function cloudPageLink(offset) {
  return offset === 0 ? "cloud" : `cloud:${offset}`;
}

const catOf = (page) => (!page || page === PL_ALL ? "全部" : page.slice(3));

// ── 发现页顶部栏目（可以在插件设置里改顺序、改名、增减） ──
//
// 宿主的栏目栏不接受用户拖动，插件也不能往界面加控件；但栏目本身是插件给的
// tabs，所以把「显示哪几个、什么顺序、叫什么」做成设置项是可行的。
const TAB_DEFS = {
  pl: { title: () => t("歌单广场"), page: () => PL_ALL, needsSignIn: false },
  listens: { title: () => t("听歌记录"), page: () => LISTENS, needsSignIn: true },
  charts: { title: () => t("排行榜"), page: () => "charts", needsSignIn: false },
  new: { title: () => t("新碟上架"), page: () => "new", needsSignIn: false },
  cloud: { title: () => t("我的云盘"), page: () => "cloud", needsSignIn: true },
  podcasts: { title: () => t("播客"), page: () => PODCASTS_PAGE, needsSignIn: false },
};

const TAB_PRESETS = {
  "": ["pl", "listens", "charts", "new", "cloud", "podcasts"],
  compact: ["pl", "charts"],
  mine: ["pl", "listens", "cloud"],
};

// 把设置读成 [{ key, name }]；不认识的名字直接跳过，写错不会让发现页变空。
function tabSpec() {
  const preset = String(host.setting("tabs") || "");
  if (preset !== "custom") {
    return (TAB_PRESETS[preset] || TAB_PRESETS[""]).map((key) => ({ key, name: "" }));
  }
  const raw = String(host.setting("tabOrder") || "").trim();
  if (!raw) return TAB_PRESETS[""].map((key) => ({ key, name: "" }));
  return raw
    .split(/[,，;；\n]+/)
    .map((x) => x.trim())
    .filter(Boolean)
    .map((x) => {
      const i = x.indexOf("=");
      return i > 0 ? { key: x.slice(0, i).trim().toLowerCase(), name: x.slice(i + 1).trim() } : { key: x.toLowerCase(), name: "" };
    });
}

// 顶部导航必须每一页都带上：宿主的 tab 栏是用「当前这一页」的返回值画的，
// 少了它翻到二级页就只剩内容、没有回去了。
function bars(page, count = 0) {
  const signed = loggedIn();
  const onPl = !page || page.startsWith("pl:");
  const onListens = String(page).startsWith(LISTENS);

  const on = (key, pageOf) => {
    if (key === "pl") return onPl;
    if (key === "listens") return onListens;
    if (key === "cloud") return String(page).startsWith("cloud");
    if (key === "podcasts") return isPodcastPage(page);
    return String(page) === pageOf;
  };

  const tabs = [];
  for (const spec of tabSpec()) {
    const def = TAB_DEFS[spec.key];
    if (!def) continue;
    if (def.needsSignIn && !signed) continue;
    const target = def.page();
    tabs.push({ title: spec.name || def.title(), page: target, selected: on(spec.key, target) });
  }
  // 一个都没剩（比如全写错了）：至少把默认页的入口给回去。
  if (!tabs.length) tabs.push({ title: t("歌单广场"), page: PL_ALL, selected: onPl });

  // 听歌记录：网易云只回最近 300 次播放，翻不了更早，所以只有「按天」和「本周最常听」两个视图。
  if (onListens) {
    const week = String(page) === `${LISTENS}:week`;
    return {
      tabs,
      filters: [
        [
          { title: t("按天"), page: LISTENS, selected: !week },
          { title: t("本周最常听"), page: `${LISTENS}:week`, selected: week },
        ],
      ],
    };
  }

  if (onPl) {
    const cat = catOf(page);
    // 从分类面板里选的小众分类（比如「古风」）不在快捷行里，补一个进去，否则那一排没有选中态。
    const quick = cat !== "全部" && !QUICK.includes(cat) ? [cat, ...QUICK] : QUICK;
    const filters = [
      [
        { title: t("全部"), page: PL_ALL, selected: cat === "全部" },
        ...quick.map((c) => ({ title: t(c), page: `pl:${c}`, selected: c === cat })),
      ],
      [
        {
          title: t("更多分类"),
          groups: GROUPS.map(([name, opts]) => ({
            title: t(name),
            options: opts.map((o) => ({ title: t(o), page: `pl:${o}`, selected: o === cat })),
          })),
        },
      ],
    ];
    return { tabs, filters };
  }
  if (page === "cloud" || page.startsWith("cloud:")) {
    const current = Math.floor(cloudOffset(page) / CLOUD_PAGE);
    const pages = Math.ceil(count / CLOUD_PAGE);
    if (pages <= 1) return { tabs };
    const start = Math.max(0, Math.min(current - 2, pages - 5));
    const choices = [];
    if (current > 0) {
      choices.push({ title: t("上一页"), page: cloudPageLink((current - 1) * CLOUD_PAGE) });
    }
    for (let i = start; i < Math.min(pages, start + 5); i++) {
      choices.push({ title: String(i + 1), page: cloudPageLink(i * CLOUD_PAGE), selected: i === current });
    }
    if (current + 1 < pages) {
      choices.push({ title: t("下一页"), page: cloudPageLink((current + 1) * CLOUD_PAGE) });
    }
    return { tabs, filters: [choices] };
  }
  return { tabs };
}

// 听歌记录的时间戳是 UTC 毫秒，按北京时间分天。
const TZ = 8 * 3600 * 1000;

function dayOf(ms) {
  const d = new Date(ms + TZ);
  return { key: d.toISOString().slice(0, 10), m: d.getUTCMonth() + 1, d: d.getUTCDate() };
}

function dayLabel(g) {
  const today = dayOf(Date.now());
  const yesterday = dayOf(Date.now() - 86400000);
  const tail = g.key === today.key ? ` · ${t("今天")}` : g.key === yesterday.key ? ` · ${t("昨天")}` : "";
  const zh = String(host.language() || "zh").toLowerCase().startsWith("zh");
  return `${zh ? `${g.m}月${g.d}日` : g.key}${tail}`;
}

export async function browse({ page } = {}) {
  const p = String(page || "");
  if (isPodcastPage(p)) return { ...bars(p), ...await podcasts.browse({ page: p }) };

  // 听歌记录：按天分组的播放历史；另一个视图是本周播放次数排行。
  if (p === LISTENS || p === `${LISTENS}:week`) {
    if (p === `${LISTENS}:week`) {
      const uid = await myId();
      const r = await api("/api/v1/play/record", { uid, type: 1 });
      const tracks = (r.weekData || []).map((x) => trackOf(x.song)).filter(Boolean);
      if (!tracks.length) throw new Error(t("这里还没有内容"));
      return { ...bars(p), sections: [{ title: `${t("本周最常听")} · ${tracks.length}`, tracks }] };
    }
    const info = await recentInfo(true);
    const byDay = new Map();
    for (const it of info.items) {
      const g = dayOf(it.at);
      if (!byDay.has(g.key)) byDay.set(g.key, { ...g, tracks: [] });
      byDay.get(g.key).tracks.push(it.track);
    }
    const days = [...byDay.values()].sort((a, b) => (a.key < b.key ? 1 : -1));
    if (!days.length) throw new Error(t("这里还没有内容"));
    return {
      ...bars(p),
      sections: days.map((g) => ({ title: `${dayLabel(g)} · ${g.tracks.length}`, tracks: g.tracks })),
    };
  }

  if (p === "charts") {
    const r = await api("/api/toplist");
    const all = (r.list || []).filter((x) => x && x.id);
    // 只有前四张卡需要列歌，其余按普通卡片铺开，不多打四个请求。
    const feats = all.slice(0, 4);
    const head = (await Promise.all(feats.map(chartOf))).filter((x) => x.tracks.length);
    // 前四张卡列歌，其余按普通卡片铺开；总数收在 28 张以内，避免一页太多封面拖慢滚动。
    const rest = all.slice(feats.length, 28).map((x) => model.playlist(x, me?.id || ""));
    const sections = [{ title: t("排行榜"), style: "charts", playlists: head }];
    if (rest.length) sections.push({ title: t("更多榜单"), style: "grid", playlists: rest });
    return { ...bars(p), sections };
  }

  if (p === "new") {
    const r = await api("/api/album/new", { area: "ALL", limit: 50, offset: 0, total: true });
    const albums = (r.albums || []).map(model.album);
    return { ...bars(p), sections: [{ title: t("新碟上架"), style: "grid", albums }] };
  }

  if (p === "cloud" || p.startsWith("cloud:")) {
    await myId();
    let offset = Math.floor(cloudOffset(p) / CLOUD_PAGE) * CLOUD_PAGE;
    let result = await cloudPage(offset);
    if (result.total !== null && offset > 0 && offset >= result.total) {
      offset = Math.max(0, Math.ceil(result.total / CLOUD_PAGE) - 1) * CLOUD_PAGE;
      result = await cloudPage(offset);
    }
    const count = Math.max(result.total ?? offset + result.rows, result.more ? offset + CLOUD_PAGE + 1 : 0);
    return {
      ...bars(cloudPageLink(offset), count),
      sections: [{ title: t("我的云盘"), tracks: result.tracks }],
    };
  }

  // 歌单广场（默认页也是它）
  const cat = catOf(p);
  const r = await api("/api/playlist/list", { cat, order: "hot", limit: 60, offset: 0, total: true });
  return {
    ...bars(p || PL_ALL),
    sections: [{ style: "grid", playlists: (r.playlists || []).map((x) => model.playlist(x, me?.id || "")) }],
  };
}

const KINDS = { tracks: 1, albums: 10, artists: 100, playlists: 1000 };

export async function search({ query, kind = "tracks", offset = 0 }) {
  if (!query || !KINDS[kind]) return {};
  const r = await api("/api/cloudsearch/pc", { s: query, type: KINDS[kind], limit: PAGE, offset, total: true });
  const res = r.result || {};
  let out;
  if (kind === "tracks") out = { tracks: tracksOf(res.songs), total: res.songCount };
  if (kind === "albums") out = { albums: (res.albums || []).map(model.album), total: res.albumCount };
  if (kind === "artists") out = { artists: (res.artists || []).map(model.artist), total: res.artistCount };
  if (kind === "playlists") out = { playlists: (res.playlists || []).map((x) => model.playlist(x, me?.id || "")), total: res.playlistCount };
  const got = (out.tracks || out.albums || out.artists || out.playlists).length;
  out.total = out.total || 0;
  out.more = got > 0 && offset + got < out.total;
  return out;
}

export async function suggest({ query }) {
  if (!query) return [];
  const r = await api("/api/search/suggest/keyword", { s: query });
  return (r.result?.allMatch || []).map((x) => x.keyword).filter(Boolean);
}

export async function hotSearches() {
  const r = await api("/api/hotsearchlist/get");
  return (r.data || []).filter((x) => x.searchWord).map((x) => (x.content ? { word: x.searchWord, hint: x.content } : x.searchWord));
}

// ── 音乐库 ──

async function likedList(force = false) {
  const uid = await myId();
  if (!force && likedIds && likedIds.uid === uid && Date.now() - likedIds.at < 60_000) return likedIds.ids;
  const stamp = libraryStamp();
  const r = await api("/api/song/like/get", { uid });
  const ids = (r.ids || []).map(String);
  if (stamp === libraryStamp()) likedIds = { uid, at: Date.now(), ids };
  return ids;
}

// 已经取过的红心歌页：宿主切标签会重取，45 秒内直接给上次的结果，
// 免得每次切页都重新拉 531 首歌的详情。喜欢/取消喜欢时作废。
const likedPages = new Map(); // key = uid:offset

export async function liked({ offset = 0 } = {}) {
  const start = offsetOf(offset);
  const uid = await myId();
  const key = `${uid}:${start}`;
  const hit = likedPages.get(key);
  if (hit && Date.now() - hit.at < 45_000) return { tracks: hit.tracks, more: hit.more };

  const stamp = libraryStamp();
  const entries = await likedEntries();
  const page = entries.slice(start, start + LIKED_PAGE);
  const ids = page.map((e) => e.id);
  const tracks = new Map((await songDetails(ids)).map((track) => [track.id, track]));
  const out = {
    tracks: page.map(({ id, at }) => entryTrack(id, at, tracks)),
    more: start + page.length < entries.length,
  };
  if (stamp === libraryStamp()) {
    if (likedPages.size >= 8) likedPages.clear();
    likedPages.set(key, { at: Date.now(), ...out });
  }
  return out;
}

// 「我喜欢」的真实顺序和加入时间。
//
// 宿主的音乐库「歌曲」栏会按 added 倒序排、再按月分组（月份标题 + 当月曲数 +
// 「今天 / 3 天前 / 11月3日」）。只给歌曲 id 的话这些全落进「更早」一组、
// 日期列空白，整页看着就像没设计。所以顺序和 added 都从「我喜欢的音乐」这个
// 歌单本身取：/api/song/like/get 只返回一堆 id，没有时间也没有顺序。
let favCache = null; // { uid, at, entries: [{ id, at: ISO }] }

async function likedEntries(force = false) {
  const uid = await myId();
  if (!force && favCache && favCache.uid === uid && Date.now() - favCache.at < 60_000) return favCache.entries;
  const stamp = libraryStamp();
  const lists = await rawPlaylists(uid);
  const fav = (lists || []).find((x) => x && x.specialType === 5 && x.id);
  if (fav) {
    // n=0：只要 trackIds（顺序 + 加入时间），不要歌单里那几百首完整歌曲对象，
    // 响应从 1.2 MB / 600 ms 降到 85 KB / 80 ms。
    const r = await api("/api/v6/playlist/detail", { id: fav.id, n: 0, s: 8 });
    const ids = r.playlist?.trackIds || [];
    if (ids.length) {
      const entries = ids.map((e) => ({
        id: String(e.id),
        at: typeof e.at === "number" && e.at > 0 ? new Date(e.at).toISOString() : undefined,
      }));
      if (stamp === libraryStamp()) favCache = { uid, at: Date.now(), entries };
      return entries;
    }
  }
  // 拿不到歌单（接口变动 / 只是普通红心）时退回旧的 id 列表，至少歌是全的。
  const ids = await likedList(force);
  const entries = ids.map((id) => ({ id, at: undefined }));
  if (stamp === libraryStamp()) favCache = { uid, at: Date.now(), entries };
  return entries;
}

export async function isLiked({ ids }) {
  const songs = (ids || []).filter((id) => !isPodcastTrack(id));
  if (!loggedIn() || !songs.length) return {};
  const set = new Set(await likedList());
  return Object.fromEntries(songs.map((id) => [id, set.has(String(id))]));
}

function requireMusic(id) {
  if (isPodcastTrack(id) || isPodcastPlaylist(id)) fail("unsupported", "播客暂不支持此操作");
}

export async function like({ id, on }) {
  requireMusic(id);
  await myId();
  await api("/api/radio/like", { alg: "itembased", trackId: requestId(id), like: !!on, time: "3" });
  clearLibraryCache("library/tracks", "library/playlists", "playlist");
}

// 必须返回纯数组：宿主 3.0.0 的音乐库页把返回值直接当数组用，返回 { albums, more } 会报类型错误。
export async function savedAlbums({ offset = 0 } = {}) {
  const uid = await myId();
  const r = await api("/api/album/sublist", { limit: PAGE, offset, total: true });
  const list = (r.data || []).filter((a) => a && a.id);
  if (offset === 0 || !savedAlbumIds || savedAlbumIds.uid !== uid) savedAlbumIds = { uid, ids: new Set(), complete: false };
  for (const a of list) savedAlbumIds.ids.add(String(a.id));
  if (!list.length || r.hasMore === false) savedAlbumIds.complete = true;
  return list.map((a) => ({ ...model.album(a), saved: true }));
}

export async function saveAlbum({ id, on }) {
  const uid = await myId();
  await api(`/api/album/${on ? "sub" : "unsub"}`, { id });
  if (savedAlbumIds && savedAlbumIds.uid === uid) on ? savedAlbumIds.ids.add(String(id)) : savedAlbumIds.ids.delete(String(id));
}

export async function followArtist({ id, on }) {
  await myId();
  await api(`/api/artist/${on ? "sub" : "unsub"}`, { artistId: id, artistIds: `[${id}]` });
}

export async function recent() {
  await myId();
  return (await recentInfo()).tracks;
}

// 听歌记录接口不看 limit，一次就回 300 首；音乐库列表只需要封面和总数，
// 所以记一次缓存，避免每次打开音乐库都拉 300 首。
let recentCache = null;

async function recentInfo(force = false) {
  if (!force && recentCache && Date.now() - recentCache.at < 300_000) return recentCache;
  const revision = sessionRevision();
  const r = await api("/api/play-record/song/list", { limit: 300 });
  const items = [];
  for (const x of r.data?.list || []) {
    const track = trackOf(x.data);
    if (track) items.push({ track, at: Number(x.playTime) || 0 });
  }
  const result = { at: Date.now(), items, tracks: items.map((x) => x.track), total: Number(r.data?.total) || items.length };
  if (revision === sessionRevision()) recentCache = result;
  return result;
}

// 每日推荐：首页的大海报和音乐库里的固定歌单用同一份数据，取一次缓存 5 分钟。
let dailyCache = null;

async function dailyInfo(force = false) {
  if (!force && dailyCache && Date.now() - dailyCache.at < 300_000) return dailyCache;
  const revision = sessionRevision();
  const r = await api("/api/v3/discovery/recommend/songs");
  const songs = r.data?.dailySongs || [];
  const result = { at: Date.now(), tracks: tracksOf(songs, r.data?.privileges), cover: songs[0]?.al?.picUrl || "" };
  if (revision === sessionRevision()) dailyCache = result;
  return result;
}

async function cloudPage(offset, limit = CLOUD_PAGE) {
  const result = await api("/api/v1/cloud/get", { limit, offset });
  const items = Array.isArray(result.data) ? result.data : [];
  const count = Number(result.count);
  const total = result.count != null && Number.isSafeInteger(count) && count >= 0 ? count : null;
  return {
    total,
    rows: items.length,
    more: result.hasMore === true || result.more === true || total > offset + items.length,
    tracks: items.map(model.cloudTrack).filter((track) => track.id),
  };
}

// ── 音乐库里的「系统歌单」 ──
//
// 宿主的音乐库固定四个 tab（歌曲 / 专辑 / 歌单 / 艺人），插件加不了第五个；
// 但「歌单」这一栏显示的就是 playlists() 的返回值，所以把常用的入口做成几份
// 固定在前面的系统歌单。fixed 会让宿主不显示重命名、删除，也不会出现在
// 「加进歌单」的候选列表里。
const SYS_DAILY = "sys-daily";
const SYS_RECENT = "sys-recent";
const SYS_CLOUD = "sys-cloud";

function sysCard(id, name, count, cover, description) {
  return {
    id,
    name,
    description,
    mine: true,
    fixed: true,
    saved: false,
    trackCount: count || undefined,
    imageUrl: cover || undefined,
  };
}

// 云盘卡片（数量 + 第一张封面）也留 60 秒：宿主切标签会重取歌单列表，不该每次都多打一个请求。
let cloudCardCache = null; // { at, count, cover }

async function cloudCard() {
  if (cloudCardCache && Date.now() - cloudCardCache.at < 60_000) return cloudCardCache;
  const revision = sessionRevision();
  const page = await cloudPage(0, 1);
  const result = {
    at: Date.now(),
    count: page.total ?? page.rows,
    cover: page.tracks[0]?.album?.imageUrl,
  };
  if (revision === sessionRevision()) cloudCardCache = result;
  return result;
}

// 列表里的卡片只要封面和数量：云盘用 limit=1 拿封面 + count 拿总数，听歌记录和
// 每日推荐走缓存。
async function systemPlaylists() {
  if (!loggedIn()) return []; // 这些接口都要账号
  const [daily, rec, cloud] = await Promise.all([
    dailyInfo().catch(() => null),
    recentInfo().catch(() => null),
    cloudCard().catch(() => null),
  ]);
  const out = [];
  if (daily?.tracks?.length) {
    out.push(sysCard(SYS_DAILY, t("每日推荐"), daily.tracks.length, daily.tracks[0]?.album?.imageUrl, t("每天 6:00 更新")));
  }
  if (rec?.total) {
    out.push(sysCard(SYS_RECENT, t("最近播放"), rec.total, rec.tracks[0]?.album?.imageUrl, t("最近的听歌记录")));
  }
  if (cloud?.count) {
    out.push(sysCard(SYS_CLOUD, t("我的云盘"), cloud.count, cloud.cover, t("你上传到网易云的音乐")));
  }
  return out;
}

// 一首歌播放了：上报听歌记录。
export async function played({ id }) {
  if (!loggedIn() || isPodcastTrack(id)) return;
  await api("/api/feedback/weblog", {
    logs: JSON.stringify([
      {
        action: "play",
        json: {
          download: 0,
          end: "playend",
          id: Number(id),
          sourceId: "",
          time: durations.get(String(id)) || 240,
          type: "song",
          wifi: 0,
          source: "list",
          mainsite: 1,
          content: "",
        },
      },
    ]),
  });
}

// ── 专辑、歌手、歌单 ──

export async function album({ id }) {
  const uid = loggedIn() ? await myId().catch(() => "") : "";
  const known = uid && savedAlbumIds && savedAlbumIds.uid === uid && savedAlbumIds.complete ? savedAlbumIds.ids.has(String(id)) : null;
  const [r, dyn] = await Promise.all([
    api(`/api/v1/album/${id}`),
    uid && known === null ? api("/api/album/detail/dynamic", { id }).catch(() => null) : null,
  ]);
  if (!r.album) throw new Error(t("找不到这张专辑"));
  const a = model.album(r.album);
  if (known !== null) a.saved = known;
  else if (dyn && typeof dyn.isSub === "boolean") a.saved = dyn.isSub;
  return { album: a, tracks: tracksOf(r.songs) };
}

export async function artist({ id }) {
  // 专辑接口只取前两页（最多 100 张），并用较短超时：弱网下快速返回能拿到的数据，
  // 而不是死等重试拖到调用超时。
  const albumsAt = (offset) =>
    api(`/api/artist/albums/${id}`, { limit: 50, offset, total: true }, { timeout: 8000 }).catch(() => ({}));
  const [d, first, second, sim] = await Promise.all([
    api(`/api/v1/artist/${id}`),
    albumsAt(0),
    albumsAt(50),
    api("/api/discovery/simiArtist", { artistid: id }, { timeout: 5000 }).catch(() => ({})),
  ]);
  if (!d.artist) throw new Error(t("找不到这位歌手"));
  const discs = (first.hotAlbums || []).concat(second.hotAlbums || []);
  const seen = new Set();
  const albums = [];
  for (const x of discs) {
    if (!x || !x.id || seen.has(x.id)) continue;
    seen.add(x.id);
    albums.push(model.album(x));
  }
  return {
    artist: model.artist(d.artist),
    tracks: tracksOf(d.hotSongs),
    albums,
    related: (sim.artists || []).map(model.artist),
  };
}

// 用户的歌单列表。宿主每次切音乐库标签都可能把整份数据重取一次（见 refreshLibrary），
// 而 liked() 和 playlists() 都要它，所以留 60 秒；新建/改名/删除时立刻作废。
let listsCache = null; // { uid, at, list }

async function rawPlaylists(uid) {
  if (listsCache && listsCache.uid === uid && Date.now() - listsCache.at < 60_000) return listsCache.list;
  const stamp = libraryStamp();
  const all = [];
  for (let i = 0; i < 10; i++) {
    const r = await api("/api/user/playlist", { uid, limit: 1000, offset: all.length, includeVideo: true });
    all.push(...(r.playlist || []));
    if (!r.more || !(r.playlist || []).length) break;
  }
  if (stamp === libraryStamp()) listsCache = { uid, at: Date.now(), list: all };
  return all;
}

export async function playlists() {
  const uid = await myId();
  const [mine, sys] = await Promise.all([rawPlaylists(uid), systemPlaylists()]);
  return [...sys, ...mine.map((x) => model.playlist(x, uid))];
}

const playlistOrders = new Map();
// 同一宿主实例内，多个异步调用可以在等待服务器时交错执行。
const pendingMoves = new Set();

async function playlistMetadata(id, limit) {
  const result = await api("/api/v6/playlist/detail", { id, n: limit, s: 8 }, { timeout: 9_000 });
  const playlist = result.playlist;
  if (!playlist) fail("failed", "找不到这个歌单");
  return { playlist, privileges: result.privileges };
}

function playlistEntries(playlist) {
  if (Array.isArray(playlist.trackIds) && (playlist.trackIds.length || Number(playlist.trackCount) === 0)) {
    return playlist.trackIds;
  }
  return playlist.tracks || [];
}

// 按歌单的顺序还原曲目。详情已下架的歌曲保留原位置，避免排序时下标错位。
async function playlistDetail(id) {
  const deadline = Date.now() + 25_000;
  const { playlist: p, privileges } = await playlistMetadata(id, 500);
  const entries = playlistEntries(p);
  if (Number(p.trackCount) > entries.length) fail("failed", "网易云未返回完整歌单，请重试");
  const tracksById = new Map(tracksOf(p.tracks, privileges).map((track) => [track.id, track]));
  const ids = entries.map((entry) => String(entry.id));
  const missing = ids.filter((id) => !tracksById.has(id));
  for (const track of await songDetails(missing, deadline)) tracksById.set(track.id, track);
  const tracks = entries.map(({ id, at }) => entryTrack(String(id), addedAt(at), tracksById));
  return { p, tracks, ids };
}

export async function playlist({ id }) {
  if (isPodcastPlaylist(id)) return podcasts.playlist({ id });
  // 右键「歌曲信息」打开的伪歌单：一个页面装一首歌 + 多行简介。
  if (String(id).startsWith(INFO_PREFIX)) {
    const d = await songDetail(String(id).slice(INFO_PREFIX.length));
    const tr = d.track;
    return {
      id,
      name: d.song.name,
      description: d.lines.join("\n"),
      owner: (d.song.ar || []).map((a) => a.name).join(" / "),
      imageUrl: tr?.album?.imageUrl,
      trackCount: 1,
      mine: false,
      saved: false,
      fixed: true,
      tracks: tr ? [tr] : [],
    };
  }

  if (loggedIn()) await myId().catch(() => {}); // 需要知道「我」是谁才能判断是不是自己的歌单

  // 音乐库里的系统歌单：点开时现取，歌单列表里只放卡片所需的信息。
  if (id === SYS_DAILY) {
    const d = await dailyInfo(true);
    if (!d.tracks.length) throw new Error(t("这里还没有内容"));
    const cover = d.tracks[0]?.album?.imageUrl;
    return { ...sysCard(id, t("每日推荐"), d.tracks.length, cover, t("每天 6:00 更新")), tracks: d.tracks };
  }
  if (id === SYS_RECENT) {
    const info = await recentInfo(true);
    if (!info.tracks.length) throw new Error(t("这里还没有内容"));
    const cover = info.tracks[0]?.album?.imageUrl;
    return { ...sysCard(id, t("最近播放"), info.tracks.length, cover, t("最近的听歌记录")), tracks: info.tracks };
  }
  if (id === SYS_CLOUD) {
    await myId();
    const { tracks, more, total } = await cloudPage(0, CLOUD_PREVIEW);
    if (!tracks.length) throw new Error(t("这里还没有内容"));
    const cover = tracks.find((x) => x.album?.imageUrl)?.album.imageUrl;
    const description = more
      ? t("此处预览前 {count} 首，可在发现页的「我的云盘」翻页查看全部", { count: tracks.length })
      : t("你上传到网易云的音乐");
    return { ...sysCard(id, t("我的云盘"), total ?? tracks.length, cover, description), tracks };
  }

  const stamp = libraryStamp();
  const { p, tracks, ids } = await playlistDetail(id);
  const item = model.playlist(p, loggedIn() ? me?.id || "" : "");
  if (item.mine && !item.fixed && stamp === libraryStamp()) {
    if (playlistOrders.size >= 16) playlistOrders.delete(playlistOrders.keys().next().value);
    playlistOrders.set(String(id), { stamp, ids });
  }
  return { ...item, trackCount: tracks.length, tracks };
}

export async function savePlaylist({ id, on }) {
  requireMusic(id);
  await myId();
  await api(`/api/playlist/${on ? "subscribe" : "unsubscribe"}`, { id });
  clearLibraryCache("library/playlists", `playlist/${id}`);
}

export async function createPlaylist({ name }) {
  await myId();
  const r = await api("/api/playlist/create", { name, privacy: 0, type: "NORMAL" });
  if (!r.playlist) throw new Error(r.message || t("歌单没建成"));
  clearLibraryCache("library/playlists");
  return { ...model.playlist(r.playlist, me.id), mine: true, saved: false, fixed: false };
}

export async function renamePlaylist({ id, name }) {
  requireMusic(id);
  await myId();
  await api("/api/playlist/update/name", { id, name });
  clearLibraryCache("library/playlists", `playlist/${id}`);
}

export async function deletePlaylist({ id }) {
  requireMusic(id);
  await myId();
  await api("/api/playlist/remove", { ids: `[${id}]` });
  clearLibraryCache("library/playlists", `playlist/${id}`);
}

async function manipulate(op, id, trackIds) {
  requireMusic(id);
  for (const trackId of trackIds || []) requireMusic(trackId);
  await myId();
  await api("/api/playlist/manipulate/tracks", { op, pid: id, trackIds: JSON.stringify((trackIds || []).map(String)), imme: "true" });
  clearLibraryCache("library/playlists", `playlist/${id}`);
}

export async function addToPlaylist({ id, trackIds }) {
  await manipulate("add", id, trackIds);
}

export async function removeFromPlaylist({ id, trackIds }) {
  await manipulate("del", id, trackIds);
}

export async function movePlaylistTrack({ id, from, to }) {
  requireMusic(id);
  const epoch = sessionRevision();
  const uid = await myId();
  const sameAccount = () => epoch === sessionRevision() && uid === me?.id;
  if (!sameAccount()) fail("failed", "请重新打开歌单后再排序");
  const key = String(id);
  const moveKey = JSON.stringify([uid, key]);
  if (pendingMoves.has(moveKey)) fail("failed", "歌单正在排序，请稍后重试");
  pendingMoves.add(moveKey);
  try {
    const expected = playlistOrders.get(key);
    if (expected?.stamp !== libraryStamp()) fail("failed", "请重新打开歌单后再排序");
    const { playlist } = await playlistMetadata(id, 0);
    if (!sameAccount()) fail("failed", "请重新打开歌单后再排序");
    const item = model.playlist(playlist, uid);
    if (!item.mine || item.fixed) fail("failed", "这个歌单不支持排序");
    const ids = playlistEntries(playlist).map((entry) => String(entry.id));
    if (expected.stamp !== libraryStamp() || Number(playlist.trackCount) > ids.length ||
        ids.length !== expected.ids.length || ids.some((itemId, i) => itemId !== expected.ids[i])) {
      clearLibraryCache(`playlist/${id}`);
      fail("failed", "歌单顺序已变化，请重新打开后再排序");
    }
    if (![from, to].every((position) => Number.isInteger(position) && position >= 0 && position < ids.length)) {
      fail("failed", "歌单曲目位置无效");
    }
    if (from === to) return;
    const [moved] = ids.splice(from, 1);
    ids.splice(to, 0, moved);
    await api("/api/playlist/manipulate/tracks", { pid: id, trackIds: JSON.stringify(ids), op: "update" });
    if (!sameAccount()) return;
    const before = libraryStamp();
    clearLibraryCache(`playlist/${id}`);
    // 只变更了本歌单。其他歌单（包括正在核对顺序的请求）仍使用原来的曲目快照。
    const after = libraryStamp();
    for (const [other, order] of playlistOrders) {
      if (other !== key && order.stamp === before) order.stamp = after;
    }
    if (expected.stamp === before) playlistOrders.set(key, { stamp: after, ids });
  } finally {
    pendingMoves.delete(moveKey);
  }
}

// ── 播放 ──

const LEVELS = { hires: "hires", lossless: "lossless", high: "exhigh", standard: "standard" };
const LEVEL_ORDER = ["hires", "lossless", "high", "standard"];

export async function stream({ id, quality = "high" }) {
  if (isPodcastTrack(id)) return podcasts.stream({ id, quality });
  const setting = typeof host.setting === "function" ? host.setting("quality") : "";
  const selected = LEVEL_ORDER.includes(setting) ? setting : LEVEL_ORDER.includes(quality) ? quality : "high";
  const songId = Number(id);
  // 从所选档位往下尝试，没有完整音频时自动降级，不会用试听片段冒充完整歌曲。
  for (const candidate of LEVEL_ORDER.slice(LEVEL_ORDER.indexOf(selected))) {
    const level = LEVELS[candidate];
    const r = await api("/api/song/enhance/player/url/v1", { ids: JSON.stringify([songId]), level, encodeType: "flac" });
    const d = (r.data || [])[0];
    if (!d?.url || d.freeTrialInfo) continue;
    return {
      url: d.url.replace(/^http:/, "https:"),
      type: d.type ? String(d.type).toLowerCase() : undefined,
      quality: d.level || level,
      bitRate: d.br ? Math.round(d.br / 1000) : undefined,
      size: d.size || undefined,
    };
  }
  throw fail(
    "unavailable",
    loggedIn() ? t("这首歌放不了（无版权、仅限 VIP 或需单独购买）") : t("这首歌放不了，登录后再试试")
  );
}

export async function lyrics({ id }) {
  if (isPodcastTrack(id)) return { lrc: "" };
  const revision = sessionRevision();
  const result = await api("/api/song/lyric/v1", { id, cp: false, tv: 0, lv: 0, rv: 0, kv: 0, yv: 0, ytv: 0, yrv: 0 });
  return lyricsWithCloudFallback(result, {
    songId: id,
    getAccountId: () => loggedIn() && revision === sessionRevision()
      ? (host.storage.get("account")?.id ?? (meToken === session().MUSIC_U ? me?.id : null))
      : null,
    api: (path, params) => api(path, params, { cookies: session(), persist: false, timeout: 6_000 }),
  });
}

export async function similar({ id }) {
  if (isPodcastTrack(id)) return [];
  const r = await api("/api/v1/discovery/simiSong", { songid: id, limit: 50, offset: 0 });
  return (r.songs || []).map((s) => trackOf(s)).filter(Boolean);
}

const heartbeat = createHeartbeat({ api, myId, rawPlaylists, recentInfo, likedList, songDetails, trackOf, fail });
const podcasts = createPodcasts({ api, trackOf, playlistOf: model.playlist, t, openURL: (url) => host.openURL(url), sessionRevision });

export async function station({ id, seed }) {
  if (id === HEARTBEAT) return heartbeat({ seed: isPodcastTrack(seed) ? "" : seed ?? "" });
  if (id !== "fm") return { tracks: [] };
  await myId();
  const r = await api("/api/v1/radio/get");
  return { tracks: (r.data || []).map((s) => trackOf(s)).filter(Boolean), more: true };
}

export async function dislike({ id, station }) {
  requireMusic(id);
  if (station === HEARTBEAT) fail("unsupported", "心动模式不支持同步不喜欢的歌曲");
  await myId();
  await api("/api/radio/trash/add", { songId: id, alg: "RT", time: 25 });
}

// ── 评论 ──

function commentOf(c) {
  const reply = (c.beReplied || [])[0];
  return {
    id: String(c.commentId),
    text: c.content || "",
    user: c.user ? { id: String(c.user.userId), name: c.user.nickname || "", imageUrl: c.user.avatarUrl || undefined } : undefined,
    time: c.time,
    likes: c.likedCount,
    liked: c.liked === true,
    replyTo: reply
      ? { id: String(reply.beRepliedCommentId ?? ""), user: { name: reply.user?.nickname || "" }, text: reply.content || "" }
      : undefined,
  };
}

export async function comments({ id, sort = "hot", offset = 0 }) {
  if (isPodcastTrack(id)) return { comments: [], total: 0, more: false };
  const limit = 30;
  if (sort === "hot") {
    const r = await api(`/api/v1/resource/hotcomments/R_SO_4_${id}`, { rid: id, limit, offset, beforeTime: 0 });
    return { comments: (r.hotComments || []).map(commentOf), total: r.total, more: !!r.hasMore };
  }
  const r = await api(`/api/v1/resource/comments/R_SO_4_${id}`, { rid: id, limit, offset, beforeTime: 0 });
  return { comments: (r.comments || []).map(commentOf), total: r.total, more: !!r.more };
}

export async function postComment({ id, text, replyTo }) {
  requireMusic(id);
  await myId();
  const threadId = `R_SO_4_${id}`;
  const r = replyTo
    ? await api("/api/resource/comments/reply", { threadId, content: text, commentId: replyTo })
    : await api("/api/resource/comments/add", { threadId, content: text });
  return r.comment ? commentOf(r.comment) : null;
}

export async function likeComment({ id, commentId, on }) {
  requireMusic(id);
  await myId();
  await api(`/api/v1/comment/${on ? "like" : "unlike"}`, { threadId: `R_SO_4_${id}`, commentId });
}

// ── 歌曲右键菜单 ──

// ── 歌曲信息（右键） ──
//
// 播放页的四个栏目（歌词 / 评论 / 队列 / 相似）在宿主里是固定的枚举值，插件加不了
// 第五个；但播放页和所有列表都挂了歌曲右键菜单，所以「歌曲信息」只能从这里进。
// 网易云没有「录音室 / 现场」这种字段，版本是按歌名、专辑名、别名里的关键词推的。

const INFO_ACTION = "song-info";
const INFO_PREFIX = "info-";

const VERSION_HINTS = [
  [/(unplugged|不插电|不插電)/i, "不插电"],
  [/(\blive\b|现场|現場|演唱会|演唱會)/i, "现场版"],
  [/(instrumental|karaoke|off ?vocal|伴奏|纯音乐|純音樂)/i, "伴奏 / 纯音乐"],
  [/(acoustic|原声版|原聲版)/i, "原声版"],
  [/(remix|混音)/i, "混音版"],
  [/(\bdemo\b)/i, "Demo"],
  [/(cover|翻唱)/i, "翻唱"],
];

function versionOf(s) {
  const text = [s.name, s.al?.name, ...(s.alia || []), ...(s.tns || [])].filter(Boolean).join(" ");
  for (const [re, label] of VERSION_HINTS) if (re.test(text)) return t(label);
  return "";
}

function dateText(ms) {
  if (typeof ms !== "number" || !ms) return "";
  const d = new Date(ms + 8 * 3600 * 1000); // 网易云的日期是北京时间零点
  return Number.isNaN(d.getTime()) ? "" : d.toISOString().slice(0, 10);
}

async function rawSong(id) {
  const result = await api("/api/v3/song/detail", { c: JSON.stringify([{ id: requestId(id) }]) }, { timeout: 8_000 });
  return result.songs?.find((song) => String(song?.id) === String(id));
}

function mvUrl(song) {
  const mv = String(song?.mv || song?.mvid || "");
  return /^[1-9]\d*$/.test(mv) ? `https://music.163.com/#/mv?id=${mv}` : "";
}

async function songDetail(id) {
  const s = await rawSong(id);
  if (!s) throw new Error(t("找不到这首歌的信息"));

  // 唱片公司只有专辑接口里有，取不到就不写这一行。
  const albumDetail = s.al?.id
    ? await api(`/api/v1/album/${s.al.id}`, {}, { timeout: 6000 }).catch(() => null)
    : null;
  const company = albumDetail?.album?.company || "";
  const version = versionOf(s);
  const release = dateText(s.publishTime);
  const alias = [...(s.alia || []), ...(s.tns || [])].filter(Boolean);
  const videoUrl = mvUrl(s);
  const mm = s.dt ? `${Math.floor(s.dt / 60000)}:${String(Math.floor((s.dt % 60000) / 1000)).padStart(2, "0")}` : "";

  const lines = [
    release ? `${t("发行")}：${release}` : "",
    s.al?.name ? `${t("专辑")}：《${s.al.name}》${s.no ? ` · #${s.no}` : ""}` : "",
    version ? `${t("版本")}：${version}（${t("据名称判断")}）` : "",
    company ? `${t("唱片公司")}：${company}` : "",
    mm ? `${t("时长")}：${mm}` : "",
    alias.length ? `${t("别名")}：${alias.join(" / ")}` : "",
    videoUrl ? `MV ${videoUrl}` : "",
    `https://music.163.com/song?id=${s.id}`,
  ].filter(Boolean);

  return { song: s, lines, track: trackOf(s) };
}

export function trackMenu({ track, playlist } = {}) {
  if (isPodcastTrack(track?.id)) return podcasts.trackMenu({ track, playlist });
  const items = [
    { id: INFO_ACTION, title: t("歌曲信息"), icon: "info" },
    { id: "open-netease", title: t("在网易云音乐网页打开") },
  ];
  if (/^[1-9]\d*$/.test(String(track?.id ?? ""))) {
    items.push({ id: "open-mv", title: t("在网易云网页打开 MV") });
  }
  if (loggedIn() && track?.id && !track.unavailable) {
    items.unshift({ id: HEARTBEAT, title: t("从这里开始心动模式") });
  }
  return items;
}

export async function menuAction({ id: action, track, playlist }) {
  if (isPodcastTrack(track?.id)) return podcasts.menuAction({ id: action, track, playlist });
  if (action === HEARTBEAT) {
    if (!loggedIn()) needSignIn();
    return { station: { id: HEARTBEAT, seed: String(track.id) }, name: t("心动模式") };
  }
  if (action === "open-mv") {
    const id = String(track?.id ?? "");
    const url = /^[1-9]\d*$/.test(id) ? mvUrl(await rawSong(id)) : "";
    if (!url) return { toast: t("这首歌没有可打开的 MV") };
    host.openURL(url);
    return {};
  }
  // 弹一行提示或只进剪贴板都不够用，改成打开一个真正的页面：
  // 歌单详情页会把 description 渲染成可展开的简介文本，正好拿来放歌曲信息。
  if (action === INFO_ACTION) {
    return { open: { kind: "playlist", id: `${INFO_PREFIX}${track.id}` } };
  }
  if (action !== "open-netease") fail("unsupported", "未知的菜单操作");
  host.openURL(`https://music.163.com/song?id=${track.id}`);
  return {};
}

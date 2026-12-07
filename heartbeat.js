// 请求和响应契约参考 MIT 项目 youradoptyd/ypm-plugin-netease 的固定版本（未复制源码）。
// https://github.com/youradoptyd/ypm-plugin-netease/blob/fc4aba8e1eb5139987c8460d2c153f98aa143c71/index.js#L1012-L1081

export const HEARTBEAT = "heartbeat";

function musicId(value) {
  if (typeof value === "number" && Number.isSafeInteger(value)) value = String(value);
  if (typeof value !== "string") return "";
  const id = value.trim();
  return /^[1-9]\d*$/.test(id) ? id : "";
}

export function createHeartbeat({ api, myId, rawPlaylists, recentInfo, likedList, songDetails, trackOf, fail }) {
  return async function heartbeat({ seed = "" } = {}) {
    const uid = await myId();
    const explicit = seed !== "";
    let anchorId = musicId(seed);
    if (explicit && !anchorId) fail("unavailable", "无效的网易云资源编号");

    const playlists = await rawPlaylists(uid);
    const favorites = playlists.find((playlist) =>
      Number(playlist?.specialType) === 5 &&
      String(playlist.creator?.userId ?? playlist.userId ?? "") === String(uid) &&
      musicId(playlist.id)
    );
    if (!favorites) fail("unavailable", "心动模式需要先收藏或播放一些歌曲");

    if (!explicit) {
      // 最近播放缓存未按账号隔离，所以这里每次都重新取当前账号的记录。
      const recent = await recentInfo(true);
      for (const track of recent?.tracks || []) {
        if (track?.unavailable) continue;
        anchorId = musicId(track?.id);
        if (anchorId) break;
      }
      if (!anchorId) anchorId = (await likedList()).map(musicId).find(Boolean);
      if (!anchorId) fail("unavailable", "心动模式需要先收藏或播放一些歌曲");
    }

    const { data } = await api("/api/playmode/intelligence/list", {
      songId: anchorId,
      type: "fromPlayOne",
      playlistId: musicId(favorites.id),
      startMusicId: anchorId,
      count: 100,
    });
    let first;
    const recommendations = new Map();
    for (const entry of Array.isArray(data) ? data : []) {
      const song = entry?.songInfo;
      const id = musicId(song?.id);
      if (!id || recommendations.has(id)) continue;
      const track = trackOf(song, song.privilege);
      if (!track || track.unavailable) continue;
      if (id === anchorId) first ??= track;
      else recommendations.set(id, track);
    }

    // 首批把指定曲目放在队首。续批也会收到 seed，宿主按歌曲 ID 跳过队尾的重复曲目。
    const tracks = [...recommendations.values()];
    if (explicit) {
      if (!first) {
        const [song] = await songDetails([anchorId]);
        if (musicId(song?.id) === anchorId && !song.unavailable) first = song;
      }
      if (first) tracks.unshift(first);
    }
    if (!tracks.length) fail("unavailable", "心动模式暂时没有可推荐的歌曲");
    return { tracks, more: recommendations.size > 0 };
  };
}

import { lyricsOf } from './lyrics.js';

const LRC_TAGS = /^(?:\s*\[(?:\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?|[a-z][\w-]*:[^\]]*)\])+/i;
const PLACEHOLDER = /^(?:暂无歌词|无歌词|纯音乐(?:[，,]?\s*请欣赏)?)[。！!]?$/;

function lyricText(value) {
  const text = typeof value === 'string' ? value : value?.lyric;
  return typeof text === 'string' ? text : '';
}

function hasLyricText(source) {
  return source.split(/\r\n?|\n/).some(line => {
    const text = line.replace(LRC_TAGS, '').trim();
    return text !== '' && !PLACEHOLDER.test(text);
  });
}

function validId(value) {
  return typeof value === 'string' ? /^[1-9]\d*$/.test(value) : Number.isSafeInteger(value) && value > 0;
}

/** getAccountId returns the current signed-in account ID, or null when unavailable. */
export async function lyricsWithCloudFallback(online, { songId, getAccountId, api }) {
  const official = lyricsOf({
    ...online,
    lrc: { lyric: lyricText(online?.lrc) },
    tlyric: { lyric: lyricText(online?.tlyric) },
  });
  if (official.lines?.some(line => hasLyricText(line.text))) return official;
  if (!online?.nolyric && !online?.uncollected && hasLyricText(official.lrc)) return official;

  try {
    const userId = getAccountId();
    if (!validId(userId) || !validId(songId)) return official;

    // NetEase returns the extracted lyric text through its cloud lyrics endpoint.
    const cloud = await api('/api/cloud/lyric/get', { userId, songId, lv: -1, kv: -1 });
    if (cloud?.code != null && Number(cloud.code) !== 200) return official;

    const lrc = lyricText(cloud?.lrc);
    if (!hasLyricText(lrc)) return official;

    const translation = lyricText(cloud?.tlyric);
    return translation.trim() ? { lrc, translation } : { lrc };
  } catch {
    return official;
  }
}

const YRC_LINE = /^\s*\[(\d+),(\d+)\]\s*/;
const YRC_WORD = /\((-?\d+),(-?\d+),-?\d+\)/g;
const LRC_STAMP = /\s*\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/y;
const LRC_OFFSET = /^\s*\[offset:\s*([+-]?\d+)\s*\]/i;
const TRANSLATION_TOLERANCE_MS = 100;

function lyricText(block) {
  const text = block?.lyric;
  return typeof text === 'string' && text.trim() ? text : '';
}

function parseYrc(source) {
  const lines = [];
  for (const row of source.split(/\r?\n/)) {
    const header = YRC_LINE.exec(row);
    if (!header) continue;

    const start = Number(header[1]);
    const end = start + Number(header[2]);
    if (!Number.isSafeInteger(end)) continue;

    const body = row.slice(header[0].length);
    const markers = [...body.matchAll(YRC_WORD)];
    if (markers[0]?.index !== 0) continue;

    const words = [];
    for (const [index, marker] of markers.entries()) {
      const wordStart = Number(marker[1]);
      const duration = Number(marker[2]);
      const wordEnd = wordStart + duration;
      if (wordStart < 0 || duration < 0 || !Number.isSafeInteger(wordEnd)) break;
      const text = body.slice(marker.index + marker[0].length, markers[index + 1]?.index);
      words.push({ start: wordStart, end: wordEnd, text });
    }
    if (words.length !== markers.length) continue;

    const text = words.map(word => word.text).join('');
    if (text.trim()) lines.push({ start, end, text, words: words.filter(word => word.text) });
  }
  return lines.sort((a, b) => a.start - b.start);
}

function lrcTranslations(source) {
  const rows = source.split(/\r?\n/);
  let offset = 0;
  for (let index = rows.length - 1; index >= 0; index--) {
    const tag = LRC_OFFSET.exec(rows[index]);
    if (!tag) continue;
    const value = Number(tag[1]);
    if (Number.isSafeInteger(value)) offset = value;
    break;
  }

  const translations = new Map();
  for (const row of rows) {
    const starts = [];
    let textStart = 0;
    LRC_STAMP.lastIndex = 0;
    for (let stamp; (stamp = LRC_STAMP.exec(row)); ) {
      const fraction = (stamp[3] ?? '').padEnd(3, '0');
      const start = Number(stamp[1]) * 60000 + Number(stamp[2]) * 1000 + Number(fraction);
      starts.push(Math.min(2 ** 31, Math.max(0, start - offset)));
      textStart = LRC_STAMP.lastIndex;
    }
    const text = row.slice(textStart).replace(/<\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?>/g, '').trim();
    if (!text) continue;
    for (const start of starts) translations.set(start, text);
  }
  return translations;
}

function translationAt(translations, start) {
  const exact = translations.get(start);
  if (exact) return exact;
  // Use the host's LRC tolerance and prefer the earlier timestamp on ties.
  for (let delta = 1; delta <= TRANSLATION_TOLERANCE_MS; delta++) {
    const text = translations.get(start - delta) ?? translations.get(start + delta);
    if (text) return text;
  }
}

/** Converts a NetEase lyric API response into the YPM Lyrics model. */
export function lyricsOf(response) {
  const lrc = lyricText(response?.lrc);
  const tlyric = lyricText(response?.tlyric);
  const ytlrc = lyricText(response?.ytlrc);
  const ytlyric = lyricText(response?.ytlyric);
  const timedLrc = lrcTranslations(ytlrc);
  const legacyTimedLrc = lrcTranslations(ytlyric);
  const translation = tlyric || (timedLrc.size && ytlrc) || (legacyTimedLrc.size && ytlyric);
  const result = { lrc };
  if (translation) result.translation = translation;

  const lines = parseYrc(lyricText(response?.yrc));
  if (!lines.length) return result;

  // YPM uses structured lines directly, so it needs the translation on each line.
  const aligned = new Map(parseYrc(ytlrc).map(line => [line.start, line.text.trim()]));
  for (const [start, text] of timedLrc) aligned.set(start, text);
  const fallback = lrcTranslations(tlyric);
  for (const line of lines) {
    const text = translationAt(aligned, line.start)
      ?? translationAt(legacyTimedLrc, line.start)
      ?? translationAt(fallback, line.start);
    if (text) line.translation = text;
  }
  result.lines = lines;
  return result;
}

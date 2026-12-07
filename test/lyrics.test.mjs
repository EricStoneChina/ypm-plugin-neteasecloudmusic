import assert from 'node:assert/strict';
import test from 'node:test';
import { lyricsOf } from '../lyrics.js';

const lyric = text => ({ lyric: text });

function yrcLine(start, text) {
  return `[${start},200](${start},200,0)${text}`;
}

test('YRC preserves absolute millisecond timing, text spacing and lyric order', () => {
  const lrc = '[00:01.250]Hello 世界！\r\n[00:08.00]再见';
  const translation = '[00:01.250]你好，世界！';
  const yrc = [
    '\uFEFF{"t":0,"c":[{"tx":"作词：某人"}]}',
    '[ti:metadata]',
    '[8000,450](8000,0,0)再(8320,130,1)见',
    '[1250,750](1290,211,0)Hello (1520,320,0)世界！(1900,100,0)',
  ].join('\r\n');

  assert.deepEqual(lyricsOf({ yrc: lyric(yrc), lrc: lyric(lrc), tlyric: lyric(translation) }), {
    lrc,
    translation,
    lines: [
      {
        start: 1250, end: 2000, text: 'Hello 世界！', translation: '你好，世界！',
        words: [
          { start: 1290, end: 1501, text: 'Hello ' },
          { start: 1520, end: 1840, text: '世界！' },
        ],
      },
      {
        start: 8000, end: 8450, text: '再见',
        words: [
          { start: 8000, end: 8000, text: '再' },
          { start: 8320, end: 8450, text: '见' },
        ],
      },
    ],
  });
});

test('structured lines use YRC-aligned translations with per-line LRC fallback', () => {
  const tlyric = '[00:01.00]通用译文\n[00:03.04]回退译文';
  const result = lyricsOf({
    yrc: lyric([yrcLine(1000, 'First'), yrcLine(2000, 'Second'), yrcLine(3000, 'Third')].join('\n')),
    ytlrc: lyric('[00:01.00]对齐译文\n[2000,200](2000,100,0)第二(2100,100,0)句'),
    tlyric: lyric(tlyric),
  });

  assert.equal(result.translation, tlyric);
  assert.deepEqual(result.lines.map(line => line.translation), ['对齐译文', '第二句', '回退译文']);
});

test('translation accepts ytlyric, repeated LRC tags, fractions and offsets', () => {
  const ytlyric = [
    '[ti:Ignore me]',
    '[offset: +50]',
    '[00:01.5][00:02:050]重复 [00:33] 文本',
    '[00:03.000]较早',
    '[00:03.100]较晚',
    '[00:04.151]太远',
  ].join('\n');
  const result = lyricsOf({
    yrc: lyric([1450, 2000, 3000, 4000].map(start => yrcLine(start, 'Line')).join('\n')),
    ytlyric: lyric(ytlyric),
  });

  assert.equal(result.translation, ytlyric);
  assert.deepEqual(result.lines.map(line => line.translation), [
    '重复 [00:33] 文本', '重复 [00:33] 文本', '较早', undefined,
  ]);
});

test('malformed, metadata-only and textless YRC preserve the exact LRC fallback', () => {
  const lrc = '\ufeff[00:04]旧格式歌词\r\n';
  const translation = '  [00:04]Old lyric\r\n';
  const yrc = [
    '{"t":0,"c":[{"tx":"[123,456](123,456,0)fake"}]}',
    '[0,100]bare line',
    '[0,100](0,100,0)   ',
    '[0,100](0,50,0)有效(50,-1,0)坏时间',
    '[9007199254740991,10](0,10,0)unsafe line',
    '[0,100](9007199254740991,1,0)unsafe word',
  ].join('\n');

  assert.deepEqual(lyricsOf({ lrc: lyric(lrc), tlyric: lyric(translation), yrc: lyric(yrc) }), {
    lrc, translation,
  });
});

test('missing values, wrong types and instrumental responses are safe', () => {
  for (const input of [undefined, null, {}, { nolyric: true }, { uncollected: true }, {
    lrc: lyric(['[00:00]invalid']),
    tlyric: lyric({ text: 'invalid' }),
    yrc: lyric(123),
    ytlrc: lyric(true),
    ytlyric: '[00:00]invalid shape',
  }]) {
    assert.deepEqual(lyricsOf(input), { lrc: '' });
  }
});

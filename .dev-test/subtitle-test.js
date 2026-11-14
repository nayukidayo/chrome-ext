// 字幕解析 / 批量翻译 / 轨道选择回归测试
// 运行：node .dev-test/subtitle-test.js

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const SOURCE = fs.readFileSync(
  path.join(__dirname, '..', 'content', 'youtube-subtitles.js'),
  'utf8'
);

const sandbox = {
  console,
  setTimeout,
  clearTimeout,
  setInterval,
  clearInterval,
  requestAnimationFrame: () => 0,
  cancelAnimationFrame: () => {},
  URL,
  URLSearchParams,
  location: {
    hostname: 'example.com',
    pathname: '/',
    search: '',
    href: 'https://example.com/',
    origin: 'https://example.com'
  },
  window: {},
  document: null,
  chrome: null
};

vm.runInNewContext(SOURCE, sandbox, { filename: 'content/youtube-subtitles.js' });

const {
  parseTimedText,
  buildBatches,
  parseBatchTranslation,
  pickTrack,
  looksChinese,
  findCueIndexIn,
  lowerBoundStart,
  normalizeText
} = sandbox.__hymtSubtitleTest;

let pass = 0;
let fail = 0;

function check(label, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  console.log(
    `${ok ? 'PASS' : 'FAIL'}  ${label}: ${JSON.stringify(actual)}${
      ok ? '' : `  <- 期望 ${JSON.stringify(expected)}`
    }`
  );
  if (ok) pass += 1;
  else fail += 1;
}

function json3(events) {
  return JSON.stringify({ events });
}

console.log('— 文本归一化 —');

check('去零宽字符并合并空白', normalizeText('  你好\u200b\n世界  '), '你好 世界');
check('空值', normalizeText(null), '');

console.log('\n— JSON3 解析 —');

{
  const cues = parseTimedText(
    json3([
      { tStartMs: 0, dDurationMs: 2000, segs: [{ utf8: 'hello' }, { utf8: ' world' }] },
      { tStartMs: 2000, dDurationMs: 1000, segs: [{ utf8: 'again' }] },
      { tStartMs: 3000, segs: [{ utf8: 'later' }] },
      { tStartMs: 5000, dDurationMs: 1000, segs: [{ utf8: 'end' }] },
      { tStartMs: 6000, dDurationMs: 1000, segs: [{ utf8: '\n' }] },
      { tStartMs: -1, dDurationMs: 1000, segs: [{ utf8: 'bad' }] }
    ])
  );

  check('cue 数量', cues.length, 4);
  check('首条 start / end / text', cues[0], { start: 0, end: 2, text: 'hello world' });
  check('第二条', cues[1], { start: 2, end: 3, text: 'again' });
  check('缺时长用下一条 start', cues[2], { start: 3, end: 5, text: 'later' });
  check('最后一条', cues[3], { start: 5, end: 6, text: 'end' });
}

{
  const cues = parseTimedText(
    json3([
      { tStartMs: 0, dDurationMs: 5000, segs: [{ utf8: 'long' }] },
      { tStartMs: 2000, dDurationMs: 1000, segs: [{ utf8: 'next' }] }
    ])
  );
  check('重叠时截断到下一句', cues[0], { start: 0, end: 2, text: 'long' });
}

{
  const cues = parseTimedText(
    json3([
      { tStartMs: 1000, dDurationMs: 1000, segs: [{ utf8: 'same' }] },
      { tStartMs: 1000, dDurationMs: 1000, segs: [{ utf8: 'same' }] }
    ])
  );
  check('同起点同文本去重', cues.length, 1);
}

{
  let threw = false;
  try {
    parseTimedText('not json');
  } catch {
    threw = true;
  }
  check('坏 JSON 抛错', threw, true);
}

console.log('\n— 批处理分组 —');

{
  const cues = [{ text: 'aaaa' }, { text: 'bbbb' }, { text: 'cccc' }, { text: '' }];
  check('按条数分组', buildBatches([0, 1, 2, 3], cues, 2, 100), [
    [0, 1],
    [2]
  ]);
  check('按字符数分组', buildBatches([0, 1, 2], cues, 10, 8), [[0, 1], [2]]);
  check('超长单条独占一批', buildBatches([0], [{ text: 'x'.repeat(20) }], 10, 8), [[0]]);
}

console.log('\n— 批量译文解析 —');

check(
  '多种分隔符',
  parseBatchTranslation('1|你好\n2：世界\n3. 第三\n4 无分隔', 4),
  ['你好', '世界', '第三', null]
);
check('去引号', parseBatchTranslation('1|“你好”', 1), ['你好']);
check('乱序编号', parseBatchTranslation('2|二\n1|一', 2), ['一', '二']);
check('忽略越界编号', parseBatchTranslation('9|九\n1|一', 2), ['一', null]);

console.log('\n— 轨道选择 —');

const manualEn = {
  languageCode: 'en',
  kind: '',
  vssId: '.en',
  baseUrl: 'https://www.youtube.com/api/timedtext?v=x&lang=en'
};
const autoEn = {
  languageCode: 'en',
  kind: 'asr',
  vssId: 'a.en',
  baseUrl: 'https://www.youtube.com/api/timedtext?v=x&lang=en&kind=asr'
};
const translatedZh = {
  languageCode: 'zh-Hans',
  kind: '',
  vssId: 't.zh-Hans',
  baseUrl: 'https://www.youtube.com/api/timedtext?v=x&lang=zh-Hans&tlang=zh-Hans'
};
const manualZh = {
  languageCode: 'zh-Hans',
  kind: '',
  vssId: '.zh-Hans',
  baseUrl: 'https://www.youtube.com/api/timedtext?v=x&lang=zh-Hans'
};

check('优先当前非翻译轨道', pickTrack([manualEn, autoEn], manualEn, 'en'), manualEn);
check(
  '当前是 YouTube 翻译轨道时回到原音轨',
  pickTrack([manualEn, autoEn, translatedZh], translatedZh, 'en'),
  manualEn
);
check('原音轨没有人工字幕时选自动字幕', pickTrack([manualZh, autoEn], null, 'en'), autoEn);
check('没有匹配语言时选第一条人工字幕', pickTrack([manualZh, translatedZh], null, 'en'), manualZh);
check('空轨道', pickTrack([], null, 'en'), null);

console.log('\n— 中文判断 —');

check('中文', looksChinese('你好世界'), true);
check('英文', looksChinese('Hello world'), false);
check('日文假名', looksChinese('こんにちは世界'), false);
check('纯符号', looksChinese('[Music]'), false);

console.log('\n— 时间轴查找 —');

{
  const cues = [
    { start: 0, end: 2, text: 'a' },
    { start: 2, end: 4, text: 'b' },
    { start: 5, end: 6, text: 'c' }
  ];

  check('0.5 秒', findCueIndexIn(cues, 0.5), 0);
  check('2 秒', findCueIndexIn(cues, 2), 1);
  check('间隙返回 -1', findCueIndexIn(cues, 4.5), -1);
  check('5 秒', findCueIndexIn(cues, 5), 2);
  check('结束后返回 -1', findCueIndexIn(cues, 7), -1);
  check('lowerBound 命中', lowerBoundStart(cues, 2), 1);
  check('lowerBound 间隙', lowerBoundStart(cues, 4.5), 2);
  check('lowerBound 末尾', lowerBoundStart(cues, 9), 3);
}

console.log(`\n${pass} 项通过，${fail} 项失败`);
if (fail > 0) process.exitCode = 1;

// 翻译后台纯函数回归测试
// 运行：node .dev-test/translate-test.js

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const SOURCE = fs.readFileSync(path.join(__dirname, '..', 'background.js'), 'utf8');

const noop = () => {};
const asyncNoop = async () => {};

const sandbox = {
  console,
  URL,
  URLSearchParams,
  AbortSignal,
  setTimeout,
  clearTimeout,
  chrome: {
    storage: {
      local: {
        setAccessLevel: asyncNoop,
        get: async () => ({ apiKeys: { guangzhou: 'sk-test-key-123456', singapore: '' } }),
        set: asyncNoop,
        remove: asyncNoop
      }
    },
    proxy: {
      settings: {
        set: (_details, callback) => callback?.(),
        get: (_details, callback) => callback?.({ value: { mode: 'system' } }),
        onChange: { addListener: noop }
      }
    },
    action: {
      setBadgeText: asyncNoop,
      setBadgeBackgroundColor: asyncNoop,
      setTitle: asyncNoop
    },
    runtime: {
      lastError: undefined,
      onMessage: { addListener: noop },
      onInstalled: { addListener: noop },
      onStartup: { addListener: noop }
    },
    tabs: {
      query: async () => [],
      sendMessage: async () => undefined
    }
  }
};

vm.runInNewContext(SOURCE, sandbox, { filename: 'background.js' });

const {
  cleanTranslation,
  parseBatchOutput,
  buildBatchPrompt,
  normalizeSource,
  validateTranslationTexts,
  fetchTimedText,
  handleMessage
} = sandbox;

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

async function expectReject(label, task, includes) {
  try {
    await task();
    check(label, 'resolved', 'rejected');
  } catch (error) {
    const message = error?.message || String(error);
    check(label, includes ? message.includes(includes) : true, true);
  }
}

(async () => {
  console.log('— 译文清理 —');

  check('去掉前缀', cleanTranslation('译文：你好'), '你好');
  check('去掉引号', cleanTranslation('“你好”'), '你好');
  check('保留正文', cleanTranslation('你好，世界'), '你好，世界');

  console.log('\n— 批量译文解析 —');

  check(
    '多种分隔符',
    parseBatchOutput('1|你好\n2：世界\n3. 第三\n4 无分隔', 4),
    ['你好', '世界', '第三', null]
  );
  check('乱序编号', parseBatchOutput('2|二\n1|一', 2), ['一', '二']);
  check('忽略越界编号', parseBatchOutput('9|九\n1|一', 2), ['一', null]);

  console.log('\n— 提示词 / 文本规范化 —');

  {
    const prompt = buildBatchPrompt(['hello', 'world']);
    check('包含目标语言', prompt.includes('简体中文'), true);
    check('包含编号行', prompt.includes('1|hello') && prompt.includes('2|world'), true);
  }

  check('去零宽与空白', normalizeSource('  你好\u200b\n世界  '), '你好 世界');
  check('截断到 1000 字', normalizeSource('x'.repeat(1200)).length, 1000);

  console.log('\n— 输入校验 —');

  await expectReject('空数组', () => validateTranslationTexts([]), '没有可翻译');
  await expectReject('全空文本', () => validateTranslationTexts(['', ' ']), '没有可翻译');
  await expectReject(
    '超过 24 条',
    () => validateTranslationTexts(new Array(25).fill('a')),
    '最多'
  );

  console.log('\n— 字幕地址校验 —');

  await expectReject(
    '非 YouTube 域名',
    () => fetchTimedText('https://evil.example/api/timedtext?v=x'),
    '不允许'
  );
  await expectReject(
    '非 timedtext 路径',
    () => fetchTimedText('https://www.youtube.com/watch?v=x'),
    '不允许'
  );

  {
    let requested = '';
    sandbox.fetch = async (url) => {
      requested = url;
      return { ok: true, text: async () => '{"events":[]}' };
    };

    const result = await fetchTimedText('https://www.youtube.com/api/timedtext?v=x&lang=en');
    check('允许 YouTube timedtext', result, { text: '{"events":[]}' });
    check('追加 fmt=json3', new URL(requested).searchParams.get('fmt'), 'json3');
  }

  console.log('\n— 批量翻译与缓存 —');

  {
    let fetchCalls = 0;
    sandbox.fetch = async (_url, options) => {
      fetchCalls += 1;
      const body = JSON.parse(options.body);
      const prompt = body.messages[0].content;
      const lines = prompt
        .split('\n')
        .filter((line) => /^\d+\|/.test(line))
        .map((line) => {
          const [number, ...rest] = line.split('|');
          return `${number}|译:${rest.join('|')}`;
        });

      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            choices: [{ message: { content: lines.join('\n') } }]
          })
      };
    };

    const first = await handleMessage(
      { type: 'translate:texts', texts: ['hello', 'world'] },
      {}
    );
    check('返回逐条译文', first.translations, ['译:hello', '译:world']);
    check('失败计数为 0', first.failed, 0);
    check('调用一次接口', fetchCalls, 1);

    const second = await handleMessage(
      { type: 'translate:texts', texts: ['hello', 'world'] },
      {}
    );
    check('第二次命中缓存', second.translations, ['译:hello', '译:world']);
    check('缓存命中不再请求', fetchCalls, 1);
  }

  console.log(`\n${pass} 项通过，${fail} 项失败`);
  if (fail > 0) process.exitCode = 1;
})();

// 代理配置回归测试
// 运行：node .dev-test/proxy-test.js

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const SOURCE = fs.readFileSync(path.join(__dirname, '..', 'background.js'), 'utf8');

const noop = () => {};
const asyncNoop = async () => {};

const store = {};
const applied = [];
const settings = {
  value: { mode: 'fixed_servers' },
  levelOfControl: 'controllable_by_this_extension'
};

const sandbox = {
  console,
  URL,
  URLSearchParams,
  AbortSignal,
  setTimeout,
  clearTimeout,
  fetch: async () => {
    throw new Error('代理测试不应发起网络请求');
  },
  chrome: {
    storage: {
      local: {
        setAccessLevel: asyncNoop,
        get: async (defaults) => ({ ...defaults, ...store }),
        set: async (values) => Object.assign(store, values),
        remove: asyncNoop
      }
    },
    proxy: {
      settings: {
        set: (details, callback) => {
          applied.push(details.value);
          settings.value = details.value;
          callback?.();
        },
        get: (_details, callback) => callback?.({ ...settings }),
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

const context = vm.createContext(sandbox);
vm.runInContext(SOURCE, context, { filename: 'background.js' });

const { DEFAULT_PROXY_SERVER, PROXY_BYPASS_LIST } = vm.runInContext(
  '({ DEFAULT_PROXY_SERVER, PROXY_BYPASS_LIST })',
  context
);

const {
  parseProxyServer,
  formatProxyServer,
  buildProxyConfig,
  readProxyState,
  applyProxyMode,
  setProxyServer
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
  console.log('— 代理地址解析 —');

  check('默认地址', DEFAULT_PROXY_SERVER, 'http://127.0.0.1:10801');
  check('http 不写端口', parseProxyServer('http://127.0.0.1'), {
    scheme: 'http',
    host: '127.0.0.1',
    port: 80
  });
  check('https 带默认端口', parseProxyServer('https://127.0.0.1'), {
    scheme: 'https',
    host: '127.0.0.1',
    port: 443
  });
  check('省略协议按 http', parseProxyServer('127.0.0.1:7890'), {
    scheme: 'http',
    host: '127.0.0.1',
    port: 7890
  });
  check('IPv6 主机', formatProxyServer(parseProxyServer('http://[::1]:8080')), 'http://[::1]:8080');
  check('不支持 socks', parseProxyServer('socks://127.0.0.1:1080'), null);
  check('非法协议', parseProxyServer('ftp://127.0.0.1:21'), null);
  check('端口越界', parseProxyServer('http://127.0.0.1:0'), null);
  check('拒绝账号密码', parseProxyServer('http://user:pass@127.0.0.1:10801'), null);
  check('空地址', parseProxyServer('   '), null);

  console.log('\n— fixed_servers 配置 —');

  {
    const config = buildProxyConfig(parseProxyServer(DEFAULT_PROXY_SERVER));
    check('模式', config.mode, 'fixed_servers');
    check('singleProxy', config.rules.singleProxy, {
      scheme: 'http',
      host: '127.0.0.1',
      port: 10801
    });
    check('绕过翻译接口', config.rules.bypassList.includes('*.tencentmaas.com'), true);
    check('绕过列表一致', config.rules.bypassList, PROXY_BYPASS_LIST);
  }

  console.log('\n— 模式切换与状态 —');

  await applyProxyMode('proxy');
  check('默认状态', await readProxyState(), {
    mode: 'proxy',
    rawMode: 'fixed_servers',
    server: 'http://127.0.0.1:10801',
    bypass: PROXY_BYPASS_LIST,
    levelOfControl: 'controllable_by_this_extension'
  });

  check('走代理写入 fixed_servers', applied.at(-1), {
    mode: 'fixed_servers',
    rules: {
      singleProxy: { scheme: 'http', host: '127.0.0.1', port: 10801 },
      bypassList: PROXY_BYPASS_LIST
    }
  });

  check('直连写入 direct', (await applyProxyMode('direct'), applied.at(-1)), { mode: 'direct' });

  await expectReject('拒绝未知模式', () => applyProxyMode('system'), '不支持');

  settings.value = { mode: 'system' };
  check('system 视为扩展之外', (await readProxyState()).mode, 'other');

  console.log('\n— 修改代理地址 —');

  await applyProxyMode('proxy');
  check(
    '修改后立即生效',
    (await setProxyServer('127.0.0.1:7890'), applied.at(-1)).rules.singleProxy,
    { scheme: 'http', host: '127.0.0.1', port: 7890 }
  );
  check('持久化到 storage', store.proxyServer, 'http://127.0.0.1:7890');
  check('返回规范化地址', (await readProxyState()).server, 'http://127.0.0.1:7890');

  await expectReject('拒绝非法地址', () => setProxyServer('socks://127.0.0.1:1080'), '格式不正确');

  console.log(`\n${pass} 项通过，${fail} 项失败`);
  if (fail > 0) process.exitCode = 1;
})();

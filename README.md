# 工具箱（Chrome 扩展）

Manifest V3 扩展，包含三个功能位：

| 功能 | 状态 | 说明 |
| --- | --- | --- |
| 1. 代理切换 | ✅ | 在「走代理（默认 `http://127.0.0.1:10801`）」与「直连」之间一键切换 |
| 2. YouTube 字幕翻译 | ✅ | 自动把 YouTube 字幕翻译为简体中文，只显示译文；播放器右下角「译」按钮可切回原文 |
| 3. 鼠标手势 | ✅ | 按住右键划动：下右关闭页面、左上恢复页面、上下刷新、左后退、右前进、上左/上右切换标签页、上回到顶部、下滚动到底部 |

## 安装

1. 打开 `chrome://extensions/`，右上角开启「开发者模式」。
2. 点击「加载已解压的扩展程序」，选择本目录。
3. 点击工具栏图标打开弹窗。

## API Key

YouTube 字幕翻译使用腾讯云 TokenHub 的 `hy-mt2-lite` 模型。TokenHub 按地域分成两个相互独立的站点，
API Key **不互通**（只能用对应地域的 Key 调用对应地域的地址）：

| 地域 | 默认地址 | 备用地址 |
| --- | --- | --- |
| 广州 | `https://tokenhub.tencentmaas.com` | `https://tokenhub.tencentmaas.cn` |
| 新加坡 | `https://tokenhub-intl.tencentmaas.com` | `https://tokenhub-intl.tencentmaas.cn` |

在**弹窗 →「YouTube 字幕翻译」→ 广州 / 新加坡** 两个输入框中分别填写，回车或失焦即保存：

```
广州     sk-xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx
新加坡   sk-xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx
```

- 至少填一个；只填一个时不会随机、也不会切换，失败就直接报错。
- 保存后输入框清空，占位符变为密钥掩码（如 `sk-z…hTHK`），方便确认已生效。
- 密钥保存在 `chrome.storage.local`，并通过 `setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' })`
  限制为扩展后台 / 弹窗可读；YouTube 内容脚本与网页脚本都拿不到密钥。
- 已打开的 YouTube 页面会自动重新检查 Key 状态，不必刷新。

## 功能说明

### 1. 代理切换

弹窗中「走代理 / 直连」二选一，通过 `chrome.proxy.settings` 的 `regular` 作用域生效：

- 走代理：`fixed_servers` + `singleProxy`，默认地址 `http://127.0.0.1:10801`，可在弹窗中修改；
  只支持 `http` / `https` 两种协议。
- 直连：`{ mode: "direct" }`，所有请求都不走代理。

走代理时附带 `bypassList`：TokenHub 翻译接口（`*.tencentmaas.com` / `*.tencentmaas.cn`）与本地地址
（`localhost`、`127.0.0.1`、`[::1]`、`<local>`）直连，代理未启动时也能正常翻译。

工具栏角标显示当前状态（`代理` / `直连`）。
如果代理设置已被其他扩展或系统策略接管（`levelOfControl` 不是本扩展可控），弹窗会提示并禁用按钮。

### 2. YouTube 字幕翻译

- **自动开启**：进入 `youtube.com/watch` 视频后，如果视频有字幕轨道且已配置 API Key，
  自动选择与原音轨语言一致的字幕轨道并开始翻译。弹窗总开关与播放器按钮共享设置，默认开启。
- **只显示译文**：字幕浮层替换原生字幕；目标语言固定为**简体中文**，不提供切换。
- **播放器按钮**：YouTube 播放器右下角控制栏新增「译」按钮：
  - 高亮：翻译开启；
  - 点击：关闭翻译，恢复 YouTube 原生字幕（原文）；再点一次重新翻译。
  - 未配置 Key / 视频无字幕时，按钮提示原因。
- **预翻译**：读取字幕轨道的 JSON3 数据，预先翻译当前进度之后约 90 秒的 cue；
  暂停、广告、页面隐藏时不发新请求。当前 cue 译文未就绪时先显示原文，译文到达后原地替换。
- **缓存**：后台按「目标语言 + 原文」缓存译文，拖动进度条、重看同一段不会重复计费。
- **直播 / 读取失败**：自动降级为监听原生字幕 DOM 的实时翻译模式，仍然只显示中文译文。
- **广告 / 切视频 / 全屏**：广告时暂时恢复原生字幕；SPA 切换视频自动重建；全屏下浮层跟随播放器。
- **不翻译**：原文本身已经是中文（或日文假名）时直接显示原文，不调用接口。

请求仍由后台 Service Worker 发出，内容脚本只发消息：

```
POST https://tokenhub.tencentmaas.com/v1/chat/completions        # 广州
POST https://tokenhub-intl.tencentmaas.com/v1/chat/completions   # 新加坡
Authorization: Bearer <该地域的 key>
{
  "model": "hy-mt2-lite",
  "messages": [{ "role": "user",
    "content": "请把下面的字幕逐条翻译为简体中文。\n要求：只输出译文；每条对应一行；保持编号；使用「编号|译文」的格式……\n1|...\n2|..." }],
  "stream": false
}
```

### 3. 鼠标手势

按住鼠标**右键**在页面中划动，松手后执行对应动作，拖动过程中会显示蓝色轨迹：

| 手势 | 动作 | 实现方式 |
| --- | --- | --- |
| 下右 | 关闭当前页面 | 后台 `chrome.tabs.remove` |
| 左上 | 打开刚关闭的页面 | 后台 `chrome.sessions.restore` |
| 上下 | 刷新页面 | 后台 `chrome.tabs.reload` |
| 左 | 后退（上一页） | 后台 `chrome.tabs.goBack` |
| 右 | 前进（下一页） | 后台 `chrome.tabs.goForward` |
| 上左 | 切换到左边的标签页 | 后台 `chrome.tabs.query` + `chrome.tabs.update` |
| 上右 | 切换到右边的标签页 | 后台 `chrome.tabs.query` + `chrome.tabs.update` |
| 上 | 整个页面滚动到顶部 | 顶层框架内容脚本 `scrollTo({ top: 0, behavior: 'smooth' })` |
| 下 | 整个页面滚动到底部 | 顶层框架内容脚本 `scrollTo({ top: scrollHeight, behavior: 'smooth' })` |

切换标签页时按当前窗口的标签顺序找相邻标签；已经在最左 / 最右时绕到另一端，方便连续切换。

识别细节：

- **数字小键盘方向**：以指针为原点，按小键盘方位记录方向（指针在 5）：

  ```
  7 8 9
  4 5 6
  1 2 3
  ```

  上 / 下 / 左 / 右（8 / 2 / 4 / 6）各占 **40°**（坐标轴左右各 20°），
  斜方向（7 / 9 / 1 / 3）各占 **50°**，八个扇形正好铺满一圈；
  鼠标向右拖动记 6，向左上拖动记 7。连续的同方向只记一次。
- **一段手势**：数字序列只能包含 8 / 2 / 4 / 6，起手是斜方向直接无效。
- **多段手势**：两个正方向之间最多夹一个斜方向（7 / 9 / 1 / 3），且必须和两边都有联系：
  斜方向要落在两个正方向的旋转路径上。所以「下右」是 `[2,6]` 或 `[2,3,6]`，
  「上左」是 `[8,4]` 或 `[8,7,4]`，「上右」是 `[8,6]` 或 `[8,9,6]`；
  `[2,1,6]` 这种另一侧的斜方向不算；180° 掉头（上下 / 左右）两条路径等长，斜方向在哪一侧都接受。
- **严格判定**：轨迹先按 Ramer–Douglas–Peucker 简化（容差 12px）再切成方向段，
  **每个方向段都要达到 20px**；任何一段太短都直接判为无效，不会被忽略——
  例如「先向右拖 15px 再向下」不会误触发「下」。
- **不看总轨迹长度**：只按各方向段的长度判定，不要求总长达到某个值。
- **轨迹浮层始终在最上层**：手势起自 iframe 时，轨迹点通过 `postMessage` 逐级转发到顶层框架
  （每级按 iframe 的位置换算坐标），由顶层统一绘制，不会被 iframe 的边界裁掉；右键菜单也由顶层负责拦截。
- **拦截右键菜单**：按住右键拖动到**轨迹出现**（累计移动 ≥ 10px）才拦掉网页原生右键菜单（不要求匹配到手势）；
  轨迹还没出现就松手（包括完全没移动、以及按下时的手抖）一律按普通右键点击处理，照常弹出菜单。
- **轨迹显示**：绘制在全屏 SVG 浮层（自定义元素 + Shadow DOM + 构造式样式表）上，
  蓝色单色实线，无描边也无渐变，松手后立即消失（无淡出动画）。
- **仅右键**：不影响左键点击、选区与链接拖拽。
- **开关**：弹窗中的鼠标手势卡片可随时启用 / 停用，设置保存在 `chrome.storage.sync`。
- 页面内的 iframe 也生效（`all_frames`）；手势动作需要标签页信息的由内容脚本发消息给后台执行，
  刷新、关闭与切换标签页针对整个标签页而不是单个 iframe。
- 「上」/「下」只滚动整个页面，不会去滚鼠标下方的内部滚动容器（如评论列表、侧栏）。
  在 iframe 内划「上」/「下」时，子框架会把动作转给后台、再由后台通知顶层框架滚动。

## 权限说明

| 权限 | 用途 |
| --- | --- |
| `proxy` | 切换代理模式（fixed_servers / direct） |
| `storage` | 保存鼠标手势开关、字幕翻译开关与 TokenHub API Key |
| `sessions` | 恢复最近关闭的标签页（`chrome.sessions`） |
| `host_permissions`：TokenHub 四个域名 | 后台调用 `hy-mt2-lite` 翻译 |
| `host_permissions`：`https://www.youtube.com/*` | 后台抓取 YouTube 字幕文件（`/api/timedtext`） |
| `content_scripts` 的 `<all_urls>` | 在所有网页监听右键手势 |
| `content_scripts` 的 `youtube.com/*` | 播放器桥接（MAIN world）与字幕浮层 |

## 目录结构

```
manifest.json
background.js                    # Service Worker：代理切换 + 字幕翻译后台 + 手势动作
content/
  gesture.js                     # 右键手势识别、轨迹浮层、整页滚动
  youtube-player-bridge.js       # MAIN world：读取 / 设置 YouTube 播放器字幕轨道
  youtube-subtitles.js           # 字幕解析、预翻译、浮层、播放器按钮、实时降级
popup/
  popup.html / popup.css / popup.js
icons/                           # 16/32/48/128 图标
.dev-test/gesture-test.js        # 手势识别回归测试：node .dev-test/gesture-test.js
.dev-test/subtitle-test.js       # 字幕解析回归测试：node .dev-test/subtitle-test.js
.dev-test/translate-test.js      # 翻译后台回归测试：node .dev-test/translate-test.js
.dev-test/proxy-test.js          # 代理配置回归测试：node .dev-test/proxy-test.js
.dev-test/serve.js               # 临时静态文件服务，便于端到端调试
```

## 已知限制

- 最低支持 Chrome 156（`minimum_chrome_version`），轨迹浮层依赖 Shadow DOM 与构造式样式表。
- YouTube 的播放器对象与 `ytp-*` 类名不是稳定 API；如果 YouTube 改版导致轨道读取或按钮注入失败，
  字幕翻译会降级或暂时不可用，需要更新选择器。
- 部分视频的 `timedtext` 地址带有时效 / 签名校验（`pot`）；读取失败时自动切换为实时 DOM 翻译，
  延迟会比预翻译模式高。
- 自动字幕按短句切分，翻译质量受断句影响；模型按批次接收上下文，但仍可能出现句子割裂。
- 只覆盖 `youtube.com/watch` 页面；Shorts、嵌入式播放器与 YouTube Music 暂不支持。
- 自动翻译会消耗 TokenHub 配额：默认只预取约 90 秒、串行请求并复用缓存；可在弹窗或播放器中随时关闭。
- Chrome 不允许在 `chrome://`、Chrome 应用商店等特权页面注入内容脚本，鼠标手势在这些页面不可用。
- 手势依赖鼠标事件：触屏、部分仅支持触控笔的设备无法使用；macOS 上右键菜单在按下时就弹出，手势体验可能不完整。
- 代理地址默认为 `http://127.0.0.1:10801`，只支持 `http` / `https`（可省略协议，按 `http` 处理）；不支持 socks 与带账号密码的代理。

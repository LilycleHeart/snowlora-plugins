# 开发规范

写给写 SnowLora 插件的人：运行环境、入口写法、和页面通信、样式 token、动效、安全、日志、调试、代码风格。

用词：**必须** / **不得** / **应当** / **可以**，理由跟在每条后面。

## 1. 运行环境

- **宿主**：QQ 9.9.x（QQNT，Electron 40）。`snowlora.exe` 按 `snowlora.json` 里的规则匹配窗口（`process_name: QQ.exe`、`window_class: Chrome_WidgetWin_1`、`title_contains`），命中后把规则里的 `script` 注入 QQ 的 **Electron 主进程**执行。
- **注入可能重复**：规则带 `triggers: ["existing", "window_created"]`，启动时已有的窗口和之后新建的窗口都会触发；多条规则还可能指向同一个脚本（琉璃主题的三条规则都跑 `load.js`）。因此入口脚本**必须**用全局标记做单例，例如 `if (globalThis.__myPlugin) return;`。
- **主进程能拿到什么**：`require('electron')` 的 `app`、`BrowserWindow`、`webContents`、`shell`、`ipcMain` 等，以及全部 Node 内置模块。
- **渲染层没有这些**：页面里既没有 Node 也没有 Electron。要读文件、发网络请求、开外部浏览器，都只能回主进程做（见第 3 节）。
- **注入时机由脚本自己决定**：主进程脚本要主动监听 `did-finish-load` / `dom-ready`，并在窗口已经加载完成时立即执行一次（`wc.isLoading()` 为 false）。只挂监听会漏掉已加载完的窗口。
- **全局对象 `snowlora`**：现有插件只用到两个字段——`snowlora.script`（当前脚本的绝对路径）和 `snowlora.window`（窗口句柄，十六进制字符串，设置页用它精确找到自己所在窗口）。其余字段没有文档，**不得**依赖；需要什么自己用 Electron API 拿。
- **`require` 要自己造**：注入时脚本不一定处于标准 CommonJS 上下文，`__dirname` 可能不存在或指向别处。统一用
  `const require = process.getBuiltinModule('module').createRequire(snowlora.script);`
  插件根目录用 `path.dirname(snowlora.script)`，不要用 `__dirname`。
- **没有热卸载**：改代码后**必须**重启 QQ。SnowLora 不重载脚本。唯一的例外是设置窗里的脚本：重新打开设置窗就会重新注入。

## 2. 入口脚本模板

最小可运行骨架，模式照 `assets/snowlora-settings/main.js`：注入只处理 `#/setting` 窗口，页面桥走 console token，方法走白名单。写新插件时复制它改名字。

```js
// <插件名> · 主进程入口
// 由 SnowLora 注入到 QQ 主进程执行。同一进程可能被注入多次，用全局标记做单例。
"use strict";

if (globalThis.__demoPlugin) return;
globalThis.__demoPlugin = true;

// 注入时没有可靠的 __dirname，用 snowlora.script 造 require。
const require = process.getBuiltinModule('module').createRequire(snowlora.script);
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { app, BrowserWindow } = require('electron');

const root = path.dirname(snowlora.script);
const DATA = path.join(app.getPath('userData'), 'snowlora', 'demo-plugin');
const LOG = path.join(DATA, 'plugin.log');
const RENDERER_FILE = path.join(root, 'renderer.js');
const TOKEN = '__SNOWLORA_DEMO_' + crypto.randomUUID().replace(/-/g, '') + '__';

function log(message) {
  try {
    fs.mkdirSync(DATA, { recursive: true });
    fs.appendFileSync(LOG, new Date().toISOString() + ' ' + message + '\n');
  } catch (e) {}
}

// 白名单：key 就是页面被允许调用的方法名，其他名字一律忽略。
const methods = {
  info: () => ({ electron: process.versions.electron }),
};

// 注入到页面里的桥。请求走 console token，回复走 executeJavaScript。
function bootstrap() {
  return `(() => {
  if (window.__demoBridge) return;
  const TOKEN = ${JSON.stringify(TOKEN)};
  const pending = new Map();
  let seq = 0;
  function request(method, args) {
    return new Promise((resolve, reject) => {
      const id = ++seq;
      const timer = setTimeout(() => { pending.delete(id); reject(new Error('主进程响应超时')); }, 30000);
      pending.set(id, { resolve, reject, timer });
      console.debug(TOKEN + JSON.stringify({ id: id, method: method, args: args || [] }));
    });
  }
  window.__demoBridge = {
    resolve(id, payload) {
      const task = pending.get(id);
      if (!task) return;
      pending.delete(id);
      clearTimeout(task.timer);
      if (payload && payload.error) task.reject(new Error(payload.error));
      else task.resolve(payload ? payload.result : undefined);
    }
  };
  window.demoPlugin = { info: () => request('info') };
})();`;
}

function reply(wc, id, payload) {
  wc.executeJavaScript(
    'window.__demoBridge && window.__demoBridge.resolve(' + id + ',' + JSON.stringify(payload) + ')'
  ).catch(() => {});
}

function inject(wc) {
  let source = '';
  try {
    source = fs.readFileSync(RENDERER_FILE, 'utf8');
  } catch (e) {
    log('renderer missing: ' + e.message);
    return;
  }
  wc.executeJavaScript(bootstrap())
    .then(() => wc.executeJavaScript(source))
    .catch(e => log('inject failed: ' + e.message));
}

function setup(wc) {
  if (!wc || wc.isDestroyed() || wc.__demoPlugin) return;
  if (!String(wc.getURL()).includes('#/setting')) return; // 只处理设置窗，#/main 等窗口跳过
  wc.__demoPlugin = true;
  wc.on('console-message', details => {
    try {
      const message = details && details.message;
      if (typeof message !== 'string' || !message.startsWith(TOKEN)) return;
      if (details.frame && details.frame !== wc.mainFrame) return; // 只认主框架
      const req = JSON.parse(message.slice(TOKEN.length));
      if (!Number.isSafeInteger(req.id) || !req.id || !Object.hasOwn(methods, req.method)) return;
      Promise.resolve(methods[req.method](req.args || [], wc))
        .then(result => reply(wc, req.id, { result: result === undefined ? null : result }))
        .catch(e => reply(wc, req.id, { error: (e && e.message) || String(e) }));
    } catch (e) {
      log('bridge parse failed: ' + e.message);
    }
  });
  wc.on('did-finish-load', () => inject(wc));
  wc.on('dom-ready', () => inject(wc));
  if (!wc.isLoading()) inject(wc); // 已经加载完的窗口不会再有事件
}

// 进程内已有窗口先挂一遍；之后新建的窗口靠 SnowLora 再次触发本脚本。
for (const win of BrowserWindow.getAllWindows()) setup(win.webContents);
```

需要精确定位「自己所在的窗口」时（比如设置页要弹文件对话框、父窗口必须是当前设置窗），照 `snowlora-settings` 的 `findWindow()`：拿 `snowlora.window` 和 `win.getNativeWindowHandle()` 比对，再回退到「URL 含 `#/setting` 的窗口」。

## 3. 和页面通信的推荐方式

SnowLora 没有 preload / IPC 注入点，所以页面与主进程之间**必须**走 console token 桥：

1. 主进程生成一次性随机 token（`crypto.randomUUID()` 去掉横线），注入时拼进页面桥；
2. 页面用 `console.debug(TOKEN + JSON.stringify({ id, method, args }))` 发请求；
3. 主进程在 `wc.on('console-message', details)` 里校验：前缀是 token、`details.frame === wc.mainFrame`、`id` 是安全正整数、`method` 在白名单里；
4. 主进程用 `wc.executeJavaScript('window.__xxxBridge.resolve(id, payload)')` 回传结果，`payload.error` 表示失败。

规则：

- **不得**新增 preload、**不得**改 QQ 的 IPC、**不得**用 `webContents.send` 传业务数据（那需要一个页面侧监听器，而页面侧没有 preload）。
- 方法名**必须**走白名单（`Object.hasOwn(methods, name)`），否则等于给页面开放了一个任意调用入口。
- 参数**必须**校验：页面只能传 id、布尔、字符串这类不透明值。**不得**接受页面传来的下载地址、文件路径、要执行的代码。
- 每个方法**应当**有自己的超时（设置页的做法：`installPlugin` 300 秒、`catalog` 20 秒、其余 30 秒）。长任务超时设长，别让页面假装失败后主进程还在跑。
- 页面桥做幂等：已经注入过就 `return`（`if (window.__demoBridge) return;`），`did-finish-load` 和 `dom-ready` 会重复触发。
- 消息长度给个上限（琉璃主题用 4 MB），避免一条超大 console 消息把主进程拖住。

**网络请求只能在主进程发**。页面要数据，就加一个桥接方法回主进程取。这样渲染层始终拿不到任意 URL、任意路径和 `fs`。

## 4. 样式与设计 token

琉璃主题在 `assets/qqnt-liuli-theme/assets/palette.css`（色板）和 `liuli.css`（材质、圆角、阴影）里定义了一套 `--ll-*` 变量，`motion.css` 定义时长与缓动。插件**应当**直接用这套变量，而不是自己写死颜色。

**硬规则**：

- 颜色、圆角、阴影一律写成 `var(--ll-xxx, 兜底值)`。琉璃主题被禁用时变量不存在，兜底值保证页面还能看。
- 暗色**不要**自己写 `body[q-theme='dark']` 分支。`palette.css` 已经按亮/暗两套切换，用变量就自动跟着变。
- 需要拼接透明色时用「分量变量」：`rgba(var(--ll-brand-rgb), 0.18)`、`rgba(var(--ll-tint-rgb), 0.07)`。
- 插件自有类名**必须**带前缀（`qe-`、`ll-` 之类），别污染 QQ 的 `q-*` / `setting-*`。

### 4.1 品牌与强调色

| token | 用途 |
|---|---|
| `--ll-brand` | 主色，按钮/选中/强调文字的基色 |
| `--ll-brand-rgb` | 主色 RGB 分量，用来拼 `rgba()` 透明层 |
| `--ll-brand-hover` / `--ll-brand-pressed` | 悬停 / 按下态 |
| `--ll-brand-tint` | 主色浅底，选中项背景 |
| `--ll-brand-weak` | 更弱的主色容器（大面积淡底） |
| `--ll-brand-line` | 主色描边、焦点环 |
| `--ll-on-brand` | 落在主色上的文字/图标 |
| `--ll-secondary` / `--ll-tertiary` | 次要色 / 三级色，用于分类标记 |

### 4.2 文字（玻璃上的前景色）

| token | 用途 |
|---|---|
| `--ll-on-glass` | 主文字，标题与正文 |
| `--ll-on-glass-rgb` | 主文字的 RGB 分量（拼半透明文字/图标） |
| `--ll-on-glass-2` | 次要文字、说明、未选中导航项 |
| `--ll-on-glass-2-rgb` | 同上，分量 |
| `--ll-on-glass-3` | 三级文字、占位符 |
| `--ll-on-glass-4` | 最弱一级，仅用于分隔性文字 |

### 4.3 表面色

| token | 用途 |
|---|---|
| `--ll-app-bg` | 应用底色（无壁纸时的底） |
| `--ll-surface-low` / `-mid` / `-high` / `-highest` | 由低到高的表面层级 |
| `--ll-surface-1` / `-2` / `-3` / `-4` | 带色相的表面层，用于卡片叠加 |
| `--ll-popup-bg` | 弹层、菜单底色 |

### 4.4 描边与分隔

| token | 用途 |
|---|---|
| `--ll-stroke-1` | 强描边、可交互控件的边框 |
| `--ll-stroke-2` | 常规边框、输入框边界 |
| `--ll-hairline` | 发丝线（展开/收起的分隔） |

### 4.5 语义色

| token | 用途 |
|---|---|
| `--ll-danger` | 危险/删除文字与图标 |
| `--ll-danger-bg` | 危险底色 |

### 4.6 材质（毛玻璃）

| token | 用途 |
|---|---|
| `--ll-acrylic` | 材质底色 RGB 分量，配 `--ll-material-opacity` 使用 |
| `--ll-acrylic-low` / `--ll-acrylic-high` | 更薄 / 更厚的材质底 |
| `--ll-material-opacity` | 材质不透明度，设置页的「不透明度」滑条改的就是它 |
| `--ll-material-blur` | 模糊参数，`blur(18px) saturate(1.6)` |
| `--ll-tint-rgb` | 提亮/叠加色分量（hover 底色） |
| `--ll-specular` | 高光色分量（玻璃边缘反光） |
| `--ll-noise` | 噪点贴图，压住毛玻璃的色带 |
| `--ll-scrim-rgb` / `--ll-scrim-alpha` | 遮罩色与强度 |

承载层写法固定为「底色跟随 `--ll-material-opacity` + 一层 `--ll-material-blur`」，**不要**自己写死 alpha：`settings-page.css` 里写过死 0.66 的教训是——设置页的不透明度滑条拖了没反应，两处观感不一致。

`layout.css` 里还有一层组合变量，可以直接用：

| token | 用途 |
|---|---|
| `--ll-card-bg` / `--ll-float-bg` / `--ll-menu-bg` | 卡片 / 浮层 / 菜单的完整底色（噪点 + 材质） |
| `--ll-card-blur-strong` | 卡片用的强模糊 `blur(40px) saturate(1.6)` |
| `--ll-float-blur` | 浮层模糊，等同 `--ll-material-blur` |
| `--ll-card-shadow` / `--ll-float-shadow` | 卡片 / 浮层阴影（含品牌辉光） |
| `--ll-glow-brand` | 品牌辉光，强度可被 `--ll-glow-strength` 覆盖 |
| `--ll-pill-opacity` | 胶囊/药丸按钮的不透明度（由材质不透明度推导） |
| `--ll-dock-gap` | 停靠元素之间的间距（8px） |

### 4.7 圆角

| token | 值 | 用途 |
|---|---|---|
| `--ll-radius` | 14px | 卡片、面板、对话框 |
| `--ll-radius-sm` | 10px | 按钮、输入框、导航项 |
| `--ll-radius-xs` | 7px | 标签、小徽章、内嵌小块 |

### 4.8 阴影

| token | 用途 |
|---|---|
| `--ll-shadow` | 常规投影（贴近表面的元素） |
| `--ll-shadow-float` | 浮层投影（菜单、弹出的卡片） |
| `--ll-shadow-rgb` | 阴影 RGB 分量，自己算投影时用 |

### 4.9 动效

| token | 值 | 用途 |
|---|---|---|
| `--ll-dur-fast` | 140ms | hover、按下、颜色变化 |
| `--ll-dur` | 220ms | 默认时长，位移与展开 |
| `--ll-ease` | `cubic-bezier(0.22, 1, 0.36, 1)` | 出现、展开、位移 |
| `--ll-ease-spring` | `cubic-bezier(0.3, 1.35, 0.45, 1)` | 点按回弹（会过冲，只用于小元素） |

## 5. 动效规范

**时长**：小交互 140ms（`--ll-dur-fast`），常规 220ms（`--ll-dur`），入场动画可以到 260ms（`markdown.css` 的消息入场用 260ms）。超过 300ms 在 QQ 里会明显觉得卡。

**缓动**：默认 `cubic-bezier(0.22, 1, 0.36, 1)`（`--ll-ease`）。回弹只在按钮这类小元素上用 `--ll-ease-spring`，别给面板加过冲。

**已知踩坑（都是实机踩出来的，按原样执行）**：

1. **不要对带 `backdrop-filter` 的元素做 `opacity`、`transform`、`clip-path` 动画**，否则毛玻璃会失效或闪烁。要动就对它的子元素做。`overflow: clip` 是安全的（它不建立新的合成层语义）。
   —— 承载层负责模糊，动画只碰承载层内部的子元素。
2. **入场动画的 `fill-mode` 用 `backwards`，不要用 `forwards` 或 `both`**，原因同上：`forwards`/`both` 会在动画结束后把合成层的属性留住，毛玻璃持续异常。琉璃主题在 `motion.css` 里就是这么改的（#49 群语音成员不显示、#52 都跟这条有关）。
3. **QQ 在点击后大约 250ms 内会阻塞主线程**，所以退出动画**必须**在 `pointerdown` 时就开始，不要等 `click`。等 click 再动，动画会晚一拍，看起来像卡了一下。
4. `transition` 只写需要的属性，不要 `all`：`all` 会把 `backdrop-filter` 之类不该动的属性也带进去。
5. 动画中间不要改 `display`（`display: none` 不参与过渡），用 `visibility` 或提前挂载。

## 6. 设置窗（`#/setting`）的约定

设置窗是插件挂设置界面的地方，结构比较脆，按实测的 DOM 来：

```
#app → DIV → .setting-layout
                 ├ .setting-tab → .nav-bar → .nav-item / .nav-item-active
                 └ .setting-main → .setting-title
                                 → .setting-main__content → .q-scroll-view
```

挂一个设置页的常规做法（`qq-enhance` 和 `snowlora-settings` 都这么做）：`clone` 一个 `.nav-item` 插进 `.nav-bar`，往 `.setting-main__content` 里插自己的 `.q-scroll-view`，点自己的导航项时切 `display`。元素没到齐就重试（qq-enhance 是 250ms × 60 次），不要假设注入时 DOM 已经就绪。

**标题**：

- 标题结构是 `<div.setting-title><div.icon-area/> 文本 <!--v-if--></div>`。
- 改标题**必须**改 `icon-area` 之后的那个文本节点：`[...title.childNodes].find(n => n.nodeType === 3 && n.nodeValue.trim())`。**不得**用 `title.childNodes[1]`：它是 `icon-area` 本身，改了标题会变成「插件名通用」（琉璃和 SnowLora 设置页都踩过）。**不得**整体替换 `innerHTML`，`icon-area` 归 QQ 管。
- 离开该页时**必须**把原文本写回去。Vue 只在标题值变化时重绘，用户切回进入前的同一页时，它不会帮你改回来。

**类名**：

- 琉璃主题会对设置窗 `.setting-main` 下**所有类名包含 `label`、`name`、`title`** 的元素强制
  `color: var(--ll-on-glass) !important`。插件自己的设置页类名**必须**避开这三个词（用 `qe-…`、`ll-…` 这类前缀 + 别的词），否则文字颜色会被主题吃掉，看不出状态区别。
- 确实需要自己控制颜色时，只能靠**更高优先级 + `!important`** 盖回去，例如 `#app .qe-settings .qe-row-caption { color: … !important; }`。普通选择器压不过主题的 `!important`。

**注入时机**：设置窗里的脚本在每次重新打开设置窗时重新注入；主进程脚本不会。

## 7. 安全规范

浓缩版；完整条款见 [plugin-spec.md](plugin-spec.md) 第 11 节。

- 只用 Node 内置模块和 `electron`。**不得**带 npm 依赖、原生模块、可执行文件——插件没有安装步骤和依赖解析。
- 网络请求只在主进程发；只允许 https，跳转有白名单主机与次数上限。
- 页面与主进程之间只走 console token 桥；方法白名单 + 参数校验；页面**不得**能指定任意 URL、路径、`fs`。
- 数据只写 `%APPDATA%\QQ\snowlora\<id>\`。**不得**写 QQ 安装目录，**不得**改 `assets\` 里别的插件。
- 调试用的监听端口默认关闭，发布包里保持 `enabled: false`。
- 日志**不得**记录消息正文、用户标识、token。

## 8. 日志写到哪里

统一放在 QQ 的 userData 下：`app.getPath('userData')\snowlora\<id>\`。插件 README 里记录的路径是 `%APPDATA%\QQ\snowlora\…`（即 userData 为 `%APPDATA%\QQ`）；实际位置以 `app.getPath('userData')` 的返回值为准，不要硬编码盘符前的目录。现有插件的落点：

| 插件 | 日志路径 | 说明 |
|---|---|---|
| `qq-enhance` | `%APPDATA%\QQ\snowlora\qq-enhance\plugin.log` | 配置也在同目录 `config.json` |
| `snowlora-settings` | `%APPDATA%\QQ\snowlora\snowlora-settings.log` | 本体，文件直接放在 `snowlora\` 下 |

写法：`fs.mkdirSync(dir, { recursive: true })` + `fs.appendFileSync(LOG, new Date().toISOString() + ' ' + message + '\n')`，整段包 `try/catch` 并把异常吞掉——日志失败绝不能影响 QQ。

- **不得**把日志写进插件目录：更新时插件目录是整目录替换，日志会跟着丢。
- 记里程碑和失败原因（`inject failed: …`、`bridge parse failed: …`、`upstream …`），不要记每条消息。
- 日志不轮转，插件自己控制量。

## 9. 调试方法

- **看规则有没有生效**：打开 `%LOCALAPPDATA%\SnowLora\snowlora.json`，确认 `script` 已展开成 `./assets/<id>/<脚本>`，且 `enabled` 是 `true`。
- **设置窗里的脚本**：重新打开设置窗就会重新注入，不用重启 QQ；主进程脚本改了**必须**重启 QQ。
- **改完没反应**：先看日志，再看是不是被单例标记挡住了（旧的 `globalThis.__xxx` / `wc.__xxx` 还在）。
- **不要留在发布包里**：调试用的日志、截图、`snowlora-status*.json`、`*.bak`。

## 10. 代码风格

- 注释用**简体中文**，解释「为什么」而不是复述代码。
- **CommonJS**，不引入构建步骤。不要 `import` / `export`；需要模块就用 `createRequire(snowlora.script)` 拿；纯逻辑模块用 `.cjs`（琉璃的 `resources.cjs`、`zip.cjs` 就是这样）。
- 缩进 2 空格，单引号，语句结尾不加分号以外的东西；沿用 `snowlora-settings/main.js` 与 `qq-enhance/main.js` 的风格。
- 文件分工：`main.js` 主进程、`renderer.js` 页面侧（主进程读成字符串再 `executeJavaScript`）、`settings-ui.js` 设置页挂载、`settings-hook.js` 设置窗的注入钩子。
- 文件名里不出现版本号和日期。
- 顶层用单例标记 `if (globalThis.__xxx) return;`（主进程）与 `if (window.__xxx) return;`（页面）。
- 异常一律在插件内部消化并记日志，**不得**让异常冒到 SnowLora：注入失败、桥解析失败都属于「记一条日志然后继续」。
- 不写死路径；安装根用 `path.dirname(snowlora.script)` 反推（上两级才是安装根），数据目录用 `app.getPath('userData')`。
- 需要读写 `snowlora.json` 时**不要**自己写：规则由设置页按 `snowlora-plugin.json` 合并，插件碰它等于和安装器抢同一个文件。

## 11. 提交前自检清单

- [ ] `snowlora-plugin.json` 的 `id` 与目录名一致，非 `snowlora-settings`，符合 `^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`
- [ ] `version` 符合版本号正则，且比上一版大；改了版本号的地方都同步了（含脚本里的版本常量）
- [ ] `name` ≤ 24、`description` ≤ 80、`author` ≤ 32 个字符（按 Unicode 码点计；索引条目用的是同一套上限）
- [ ] `rules[].name` 在本插件内唯一，没和其他插件重名
- [ ] `rules[].script` 是相对路径，指向的文件真实存在
- [ ] 入口脚本有单例标记，重复注入不会重复初始化
- [ ] `require` 用 `createRequire(snowlora.script)` 拿，没有依赖 `__dirname`
- [ ] 桥接方法在白名单里，参数做了校验；页面拿不到任意 URL / 路径 / `fs`
- [ ] 网络请求只在主进程，只走 https
- [ ] 数据只写 `%APPDATA%\QQ\snowlora\<id>\`，没往插件目录或 QQ 安装目录写
- [ ] 样式一律 `var(--ll-xxx, 兜底值)`，没有写死颜色，没有自己写暗色分支
- [ ] 没对带 `backdrop-filter` 的元素做 `opacity` / `transform` / `clip-path` 动画
- [ ] 入场动画 `fill-mode` 是 `backwards`
- [ ] 退出动画在 `pointerdown` 就开始，不等 `click`
- [ ] 插件自己的设置页类名避开了 `label`、`name`、`title` 这三个词（琉璃会强制改 `color`）
- [ ] 在设置窗里改了标题的话，离开时还原了
- [ ] 只用 Node 内置模块，没有 npm 依赖、原生模块、可执行文件
- [ ] 日志路径在 `%APPDATA%\QQ\snowlora\<id>\`，日志里没有敏感内容
- [ ] 调试开关（比如监听端口）默认关闭
- [ ] 重启 QQ 后实测过：注入成功、开关有效、禁用后页面仍能看
- [ ] 打包前清掉 `*.log`、`out/`、`*.bak`、`*.original.js`、`snowlora-status*.json`（`tools/pack-plugin.mjs` 会自动排除这些，以及 `.git/`、`.github/`、`node_modules/`、`.DS_Store`、`Thumbs.db`）

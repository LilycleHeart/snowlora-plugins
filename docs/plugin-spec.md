# 插件规范

本文规定 SnowLora 插件长什么样：目录结构、自描述文件、版本号、规则展开、安装与更新时的配置合并、发布包格式。

规范用词：**必须**（强制）、**不得**（禁止）、**应当**（默认这么做，有理由可以例外）、**可以**（可选）。每条规则后面写的是原因。

依据：`snowlora-installer/docs/plugin-update-contract.md`（接口约定，最权威）、`snowlora-installer/snowlora.template.json`、`probe/SnowLora-ported/assets/*/snowlora-plugin.json`。

## 1. 术语

- **本体**：`snowlora.exe`、`runtime\`、`assets\snowlora-settings\`（设置页 = 插件管理器）。本体由安装器安装和升级。
- **安装根**：`%LOCALAPPDATA%\SnowLora\`。
- **插件**：安装根下 `assets\<id>\` 的一个目录。
- **索引**：本仓库根目录的 `plugins.json`，设置页的在线更新源。
- **开发者仓库**：插件源码和 release 所在的 GitHub 仓库，索引条目的 `repo` 指向它。

## 2. 目录结构

```
%LOCALAPPDATA%\SnowLora\
├─ snowlora.exe
├─ snowlora.json                  规则文件；安装器与设置页会改写它
├─ runtime\
├─ assets\
│  ├─ snowlora-settings\          本体（设置页），不算插件，保留 id
│  └─ <id>\                       插件目录
│     ├─ snowlora-plugin.json     必须存在
│     ├─ main.js                  入口脚本（名字自由，见 rules[].script）
│     └─ …                        其他脚本、CSS、资源
└─ .updates\                      安装器/设置页使用：download、staging、backup、tmp
```

- 插件**必须**是一个完整目录，放在 `assets\<id>\`。目录名**必须**与 `snowlora-plugin.json` 里的 `id` 完全一致（安装器按目录名找插件、按 id 建目录）。
- `snowlora-plugin.json` **必须**位于插件目录根部。没有它的目录不会被识别为插件。
- 插件**不得**依赖 `assets\` 之外的相对路径，也**不得**把文件写到 `assets\<id>\` 之外（运行时数据写到 `%APPDATA%\QQ\snowlora\<id>\`，见开发规范）。安装器替换插件目录时是整目录搬移，目录外的东西不会被带走也不会被清理。
- 插件**不得**直接读写 `.updates\`。它属于安装流程，随时可能被清理。

## 3. `snowlora-plugin.json`

UTF-8 编码；允许 BOM（读取时会剥掉）。示例取 `qq-enhance` 的原文：

```json
{
  "schema": 1,
  "id": "qq-enhance",
  "name": "QQ 增强",
  "description": "消息与界面的实用增强",
  "version": "1.3.0+snowlora.1",
  "minSnowLora": "0.3.0",
  "rules": [
    { "name": "qq-enhance", "title_contains": "QQ", "script": "main.js", "enabled": true },
    { "name": "qq-enhance-settings", "title_contains": "设置", "script": "settings-hook.js", "enabled": true }
  ]
}
```

### 3.1 顶层字段

| 字段 | 类型 | 必填 | 取值规则 |
|---|---|---|---|
| `schema` | integer | 必须 | 固定 `1`。当前安装器不校验这个值，它只用于以后区分格式；仍然**必须**写 `1`。 |
| `id` | string | 必须 | 见第 4 节。**必须**与目录名相同；**不得**为 `snowlora-settings`。 |
| `name` | string | 必须 | 1–24 个字符（按 Unicode 码点计），显示在插件卡片和索引里。 |
| `author` | string | 可以 | 作者名，1–32 个字符（按 Unicode 码点计）。索引条目的 `author` 缺省时由打包工具从这里取，也可以在打包时用 `--author` 覆盖。 |
| `description` | string | 可以 | 一句话说明，显示在卡片副标题，0–80 个字符（按 Unicode 码点计）。缺省视为空串。 |
| `version` | string | 必须 | 见第 5 节。打包脚本缺少它直接报错，安装时也会校验。 |
| `minSnowLora` | string | 可以 | 最低兼容的本体版本，见第 10 节。缺省表示不检查兼容性。 |
| `rules` | array | 必须 | 至少一条。没有规则等于装了个不会被注入的目录；`rules` 不是数组时安装报错。 |

未列出的字段会被安装器忽略（不报错、不写进 `snowlora.json`）。**不得**依赖未知字段传递任何配置。

### 3.2 `rules[]` 字段

| 字段 | 类型 | 必填 | 取值规则 |
|---|---|---|---|
| `name` | string | 必须 | 规则名。**必须**在同一个插件内唯一，**不得**与其他插件重名。它是用户开关状态的锚点，也直接写进 `snowlora.json` 的 `rules[].name`；重名会互相顶掉。 |
| `title_contains` | string | 可以 | 窗口标题包含这个子串时才注入。非空字符串；缺省为 `"QQ"`。现有取值只有 `"QQ"` 和 `"设置"` 两种。 |
| `script` | string | 必须 | 相对插件目录的脚本路径，例如 `main.js`、`scripts/hook.js`。不得是绝对路径、不得以 `/` 或 `\` 开头、不得含盘符（`C:`）、不得含 `..` 段。反斜杠会被归一成正斜杠。 |
| `enabled` | boolean | 可以 | 该规则在**首次安装**时是否启用，缺省 `true`。更新已有插件时这个值被忽略（见第 7 节）。 |

`script` 指向的文件**必须**在插件目录里真实存在——安装器不检查文件是否存在，但规则展开后 SnowLora 找不到脚本这条规则就不会生效。

## 4. id 规则

正则：

```
^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$
```

- 长度 1–64；首字符必须是字母或数字；其余只能是字母、数字、`.`、`_`、`-`。
- **不得**包含空格、斜杠、中文、`..`，也**不得**以 `.` 或 `-` 开头。
- id 比较**不区分大小写**（合并规则时按小写比对），所以 `QQ-Enhance` 与 `qq-enhance` 视为同一个插件。**必须**统一使用全小写。
- 保留 id：**`snowlora-settings`**（不区分大小写）。这是本体设置页，**不得**被插件占用；设置页也不允许安装、更新、回滚或禁用这个 id（会直接报错「SnowLora 本体不能在这里安装或修改」）。

原因：id 同时是目录名和规则脚本前缀 `./assets/<id>/`，一旦出现分隔符或 `..`，路径展开就会跑出安装根。

当前索引收录的插件 id 为 `qqnt-liuli-theme`。

## 5. 版本号规则

版本号是 semver 加一个 SnowLora 构建号后缀。正则：

```
^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+snowlora\.(\d+))?$
```

示例：`1.3.5+snowlora.1`、`1.0.0`、`1.4.0-beta.2+snowlora.3`。

比较顺序：

1. 依次比较 `major`、`minor`、`patch`；
2. 预发布段：没有预发布段的版本**大于**有预发布段的；两段都有时按点分段比较，纯数字段按数值比、字母段按字典序比、数字段小于字母段；
3. 最后比较 `+snowlora.N` 的 N，缺省为 0（所以 `1.3.5` < `1.3.5+snowlora.1`）。

解析失败（不符合上面的正则）的版本视为**未知**：界面原样显示文本，不提示更新，也不参与比较。**不得**依赖这种版本号判断新旧。

什么时候加 `+snowlora.N`：

- 版本号前半段跟着上游走。从上游 `qqnt-liuli-theme` v1.3.5 移植过来就是 `1.3.5+snowlora.1`。
- 只改 SnowLora 适配层（不改上游功能）时递增 N：`1.3.5+snowlora.1` → `1.3.5+snowlora.2`。这样一个上游版本能发多次适配版。
- 上游功能本身升级时才动前三段：`1.3.5+snowlora.2` → `1.3.6+snowlora.1`。
- **必须**保证每次发布的版本号比上一次大，否则设置页永远判定为「已是最新」。发布包里 `snowlora-plugin.json` 的 `version` 与索引条目的 `version` **必须**完全一致（含 `+snowlora.N`）。

## 6. 规则展开

设置页安装时把 `rules[]` 展开成 `snowlora.json` 的规则条目：

- `script` 展开为 `"./assets/<id>/" + script`，分隔符一律正斜杠；
- 补上固定字段：`"process_name": "QQ.exe"`、`"window_class": "Chrome_WidgetWin_1"`、`"runtime": "qq"`、`"triggers": ["existing", "window_created"]`；
- `title_contains` 原样带上（缺省 `"QQ"`）；
- `enabled` 直接作为首次安装的默认值。

`qq-enhance` 的第一条规则展开后：

```json
{
  "name": "qq-enhance",
  "process_name": "QQ.exe",
  "window_class": "Chrome_WidgetWin_1",
  "title_contains": "QQ",
  "runtime": "qq",
  "triggers": ["existing", "window_created"],
  "enabled": true,
  "script": "./assets/qq-enhance/main.js"
}
```

要点：

- 插件**不得**自己往 `snowlora.json` 里写规则，规则表以 `snowlora-plugin.json` 为唯一来源。手写进去、名字又不在规则表里的规则，会在下一次更新时被当作废弃规则删掉。
- 固定字段**不得**在 `snowlora-plugin.json` 里重复声明（写了也会被忽略）。想要别的 `title_contains`，改 `title_contains` 即可。
- 已装插件的 `enabled` 由用户在设置页拨动，**不得**靠改 `snowlora-plugin.json` 去覆盖它——改 `enabled` 只影响**新装**的机器。

## 7. 更新时的配置合并

安装/更新成功后，安装器按下列语义改写 `snowlora.json` 的 `rules`：

1. **归属判断**：`script` 以 `./assets/<id>/` 开头（不区分大小写）的规则属于这个插件。归属看脚本路径，不看规则名。
2. **删除**：属于本插件、但新规则表里已经没有的规则，直接删掉。
3. **同名保留开关**：新旧同名的规则保留用户在 `snowlora.json` 里的 `enabled`，其余字段（`title_contains`、`script`、`triggers` 等）取新值。
4. **新增**：新规则表里多出来的规则，用 `snowlora-plugin.json` 里的 `enabled` 作为初始值，追加到列表里。
5. **不动别人**：其他插件的规则、以及 `snowlora.json` 的其他顶层字段（例如 `shell_debounce_ms`）原样保留。
6. **原子写入**：先写 `snowlora.json.tmp` 再改名，避免写一半留下坏文件。

由此推出的插件侧约束：

- 规则名是用户开关状态的锚点。**不得**随意改规则名或删规则——改名等于把用户的选择重置成默认值。
- **不得**让不同插件用相同的规则名，否则合并时互相覆盖。
- **应当**只保留真正需要的规则。每多一条规则，更新时被删除或新增的机会就多一分。
- 从别的插件目录改 script 到本插件目录（或反向）会让归属判断换家，**不得**这么做。
- 每次安装前都要重新拉索引（设置页会强制刷新），避免用缓存里的旧 `sha256` 装上一个已经换过的包。

## 8. zip 包格式与限制

发布包是单个 zip，文件名 `<id>-<version>.zip`（版本里的 `+` 原样保留在文件名里，URL 里要编码成 `%2B`）。

结构：

- 插件目录里的文件**直接位于 zip 根部**，不要套一层 `<id>/` 目录；
- zip 根部**必须**有 `snowlora-plugin.json`；
- 其中 `id`、`version` **必须**与索引条目的 `id`、`version` 完全一致，不一致直接拒绝安装（「安装包内容与索引不一致」）。

限制：

| 项 | 限制 |
|---|---|
| zip 文件大小 | ≤ 20 MB |
| 解压后总大小 | ≤ 60 MB |
| 条目数 | ≤ 2000 |
| 压缩方式 | 只用 stored(0) 或 deflate(8) |
| zip64 | 不得使用 |
| 加密 | 不得使用（不支持 flag 位 0x0001 / 0x0040） |
| 分卷 | 不得使用 |
| zip 注释 | 可以，但中央目录必须完整 |

路径限制（任一条命中就整包拒绝，且在写文件之前就拒绝）：

- 不得使用绝对路径（以 `/` 或 `\` 开头）；
- 不得含盘符（`C:` 形式）；
- 不得含 `..` 段；
- 不得含 NUL 字符；
- `/` 和 `\` 都当分隔符处理；
- 所有解压输出路径**必须**落在 staging 目录之内。

打包排除项（`tools/pack-plugin.mjs`，插件源码目录里不要留这些）：`*.log`、名为 `out` 的目录、`*.bak`、`*.original.js`、`snowlora-status*.json`。工具另外还会排除 `.git/`、`.github/`、`node_modules/`、`.DS_Store`、`Thumbs.db`。

`zip` 里**不得**放原生模块（`.node`）、可执行文件或 npm 依赖目录，理由见第 11 节。

## 9. 插件索引 `plugins.json`（schema 2）

本仓库根目录的 `plugins.json` 是索引，不放 zip。固定地址：

```
https://raw.githubusercontent.com/LilycleHeart/snowlora-plugins/main/plugins.json
```

- 每条记录一个插件的**最新版本**。zip 在开发者自己的 GitHub 仓库 release 里，`url` 指向那里，不经过本仓库。
- 开发者发版后向本仓库提 PR，只改自己那一条（`version`、`url`、`sha256`、`size`、`notes` 等）。PR 合并后用户才看得到这个版本。
- `sha256` 由索引锁定版本：开发者事后替换 release 里的文件，用户下载时校验会失败、装不上。
- 机器可读定义是 [index.schema.json](index.schema.json)（draft 2020-12）；权威字段规则见 `snowlora-installer/docs/plugin-update-contract.md` 第 3 节。

```json
{
  "schema": 2,
  "updatedAt": "2026-11-10T09:00:00Z",
  "snowlora": {
    "version": "0.3.0",
    "url": "https://github.com/SnowLuma/SnowLora/releases/latest"
  },
  "plugins": [
    {
      "id": "qq-enhance",
      "name": "QQ 增强",
      "author": "LilycleHeart",
      "repo": "LilycleHeart/qq-enhance-snowlora",
      "description": "消息与界面的实用增强",
      "version": "1.3.0+snowlora.2",
      "minSnowLora": "0.3.0",
      "url": "https://github.com/LilycleHeart/qq-enhance-snowlora/releases/download/v1.3.0%2Bsnowlora.2/qq-enhance-1.3.0%2Bsnowlora.2.zip",
      "sha256": "64 位小写十六进制",
      "size": 123456,
      "notes": "更新说明（纯文本，可多行）"
    }
  ]
}
```

| 字段 | 类型 | 必填 | 规则 |
|---|---|---|---|
| `schema` | integer | 必须 | 固定 `2`。设置页遇到别的值时整份索引按「更新源暂不可用」处理。 |
| `updatedAt` | string | 必须 | UTC 时间，`yyyy-MM-ddTHH:mm:ssZ`（可带小数秒）。每次改条目都要更新。 |
| `snowlora.version` | string | 必须 | 生成本次索引时的本体版本，只用于本体更新提示。 |
| `snowlora.url` | string | 必须 | 本体发布页。 |
| `plugins` | array | 必须 | 必须是数组，不是数组时整份索引判为格式错误。 |
| `plugins[].id` | string | 必须 | 同第 4 节；不能是 `snowlora-settings`（不区分大小写）；必须全小写；索引内不得重复（不区分大小写，重复时整份索引无效）。 |
| `plugins[].name` | string | 必须 | 1–24 个字符，按 Unicode 码点计。 |
| `plugins[].author` | string | 必须 | 1–32 个字符，按 Unicode 码点计。缺少时设置页跳过这一条，因为用户装第三方插件前要能看到作者。 |
| `plugins[].repo` | string | 必须 | `owner/name`，两段都匹配 `^[A-Za-z0-9_.-]{1,100}$`；指向插件源码 / release 所在的开发者仓库。 |
| `plugins[].description` | string | 可以 | 0–80 个字符，按 Unicode 码点计。 |
| `plugins[].version` | string | 必须 | 最新版本，必须能被第 5 节的正则解析，且与 zip 里 `snowlora-plugin.json` 的 `version` 完全一致。 |
| `plugins[].minSnowLora` | string | 可以 | 见第 10 节。 |
| `plugins[].url` | string | 必须 | 必须匹配 `^https://github\.com/<owner>/<repo>/releases/download/<tag>/<文件名>\.zip$`，其中 `<owner>/<repo>` 必须和 `repo` 字段一致（不区分大小写）；不得带 query、hash、凭据、端口。 |
| `plugins[].sha256` | string | 必须 | 64 位小写十六进制，下载后强校验。 |
| `plugins[].size` | integer | 必须 | 字节数，正整数，≤ 20 MB。下载后与实际大小比对。 |
| `plugins[].notes` | string | 可以 | 纯文本，可以多行，0–2000 个字符（按 Unicode 码点计）。 |

- 长度一律按 Unicode 码点计（`😀` 算 1 个字符），和 JSON Schema 的 `maxLength` 一致。
- 单条校验失败时设置页**跳过该条**，并在开发者信息里列出 id 和原因，不影响其他条目；`id` 重复时整份索引无效。
- 索引整体大小上限 **1 MB**。设置页缓存 10 分钟，`catalog(force=true)` 跳过缓存；安装前总是重新拉取索引。
- 网络白名单：索引只从 `raw.githubusercontent.com` 取；zip 第一跳必须是 `github.com`，跳转后只允许 `objects.githubusercontent.com`、`release-assets.githubusercontent.com`，每一跳都重新检查主机（`node tools/validate-index.mjs --download` 按这条更严格的规则检查）。
- zip 结构：插件目录里的文件**直接位于 zip 根部**，zip 根部必须有 `snowlora-plugin.json`，且其中的 `id`、`version` 和索引条目一致；`name` ≤ 24、`description` ≤ 80 个字符，`author` 可选、≤ 32 个字符。
- 校验脚本：`node tools/validate-index.mjs plugins.json [--download] [--only <id,...>]`。默认只做静态检查；`--download` 下载并校验 zip。CI 在 PR 上跑同样的检查。

## 10. 兼容性 `minSnowLora`

- 插件**可以**声明 `minSnowLora`，表示需要的最低本体版本。缺省表示不检查。
- 判定：本体版本 ≥ `minSnowLora` 才允许安装；版本比较按第 5 节，任一端解析失败就不比较（放行）。
- 不满足时：在线安装返回「需要 SnowLora X 或更新版本」；本地安装在选择文件时仍返回成功并附带 `incompatible`，真正点安装时才拒绝。这样页面能先告诉用户缺什么。
- `minSnowLora` 只拦安装，不拦启用。已经装好的插件即使本体降级也照样能开关——**不应当**指望它做降级保护。
- 当前索引中的 `qqnt-liuli-theme` 声明的最低版本为 `0.3.0`。

## 11. 安全要求

- **只能用 Node 内置模块**（`node:fs`、`node:path`、`node:crypto`、`node:http` 等）和 Electron 的 `require('electron')`。**不得**带 npm 依赖、原生模块（`.node`）或可执行文件：插件是扔进用户 QQ 进程里跑的脚本，没有安装步骤，也没有依赖解析。
- 网络请求**只能**在主进程里发。渲染层**不得**拿到任意 URL、文件路径或 `fs` 能力。
- 页面与主进程之间的每个桥接方法**必须**走白名单（用 `Object.hasOwn` 检查方法名），并**必须**校验参数类型与取值。渲染层能传的只有插件 id 这类不透明量，**不得**接受渲染层传入的下载地址、目标路径。
- 下载**必须**走 https；跳转最多 5 次，且每一跳的主机必须在 `github.com`、`objects.githubusercontent.com`、`release-assets.githubusercontent.com` 之内。
- 下载完成**必须**先校验 `sha256`（索引给了 `size` 时一并校验），不通过就删除下载文件并报错，不得解压。
- 解压**必须**先做第 8 节的路径检查，且所有输出**必须**落在 staging 目录内。
- 插件**不得**修改 QQ 安装目录里的任何文件；**不得**把数据写到 `assets\<id>\` 和 `%APPDATA%\QQ\snowlora\<id>\` 之外。
- 任何监听端口的调试能力**必须**默认关闭，并在发布包中保持禁用（`enabled: false`）。
- 日志**不得**记录消息正文、用户标识、token 等敏感内容。日志只用于定位流程问题。

## 12. 待定项

- 单个插件目录的体积建议上限（安装流程只限制 zip 20 MB / 解压后 60 MB）。

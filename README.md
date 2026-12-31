# snowlora-plugins

`LilycleHeart/snowlora-plugins` 是 SnowLora 的**公开插件索引仓库**。本仓库维护 `plugins.json`、插件规范、开发与上架文档和校验工具。插件源码和 zip 发布在各开发者自己的 GitHub 仓库。

SnowLora 是 QQNT（QQ 9.9.x，Electron 40）的外部注入器：`snowlora.exe` 按安装根下 `snowlora.json` 里的规则，把脚本注入 QQ 的 Electron 主进程。插件就是安装根 `%LOCALAPPDATA%\SnowLora\assets\<id>\` 下的一个目录。设置页 `assets\snowlora-settings` 属于本体，不算插件；插件开关、在线安装、更新、回滚、本地 zip 安装都由它负责。

## 索引怎么工作

- 设置页可匿名读取 `main` 分支根目录的索引：

  ```
  https://raw.githubusercontent.com/LilycleHeart/snowlora-plugins/main/plugins.json
  ```

- 索引里每条记录一个插件的**最新版本**：开发者仓库（`repo`）、zip 下载地址（`url`）、`sha256`、`size`、更新说明。
- zip 从开发者仓库的 release 下载（`https://github.com/<owner>/<repo>/releases/download/<tag>/<文件名>.zip`），不经过本仓库。
- 设置页下载后先校验 `sha256` 和 `size`，一致才解压安装。`sha256` 由索引锁定：开发者事后替换 release 里的文件，用户这边会校验失败、装不上。
- 开发者每发布一个版本，就向本仓库提一个 PR，只改索引里自己那一条。PR 合并后用户才看得到这个版本。

索引格式定义见 [docs/plugin-spec.md](docs/plugin-spec.md) 第 9 节和 [docs/index.schema.json](docs/index.schema.json)；权威规则是 `snowlora-installer/docs/plugin-update-contract.md` 第 3 节。

## 怎么上架 / 更新插件

1. 在**开发者自己的仓库**里改好版本号、本地测试（含用设置页「从本地安装」装一遍 zip）；
2. 用 `node tools/pack-plugin.mjs` 打包，得到 `<id>-<version>.zip` 和 `<id>-<version>.index-entry.json`；
3. 在**自己的仓库**创建 release（tag 建议 `v<version>`），上传 zip；
4. 把 `<id>-<version>.index-entry.json` 里的条目粘进本仓库 `plugins.json`，同时更新 `updatedAt`；
5. 本地跑 `node tools/validate-index.mjs plugins.json --download --only <id>`；
6. 提 PR，等 CI 通过、维护者审核后合并。

完整步骤、撤回方式和首次上架要求见 [docs/submit.md](docs/submit.md)。

## 插件列表

当前索引收录琉璃主题和 QQ 增强，均需 SnowLora `0.3.0` 或更高版本。

| id | 名称 | 当前版本 | 用途 | 安装器是否随附 |
|---|---|---|---|---|
| `qqnt-liuli-theme` | 琉璃主题 | `1.3.5+snowlora.47` | 毛玻璃风格的 QQNT 主题，支持壁纸、配色和动效 | 是，可在线更新 |
| `qq-enhance` | [QQ 增强](https://github.com/LilycleHeart/qqnt-enhance/releases/latest) | `1.4.0+snowlora.3` | 消息、输入和本地表情增强 | 否，可在线安装和更新 |

## 从本地安装

离线安装或安装索引之外的插件时，在设置页选择「从本地安装」，打开开发者发布的 `<id>-<version>.zip`。核对页面上的插件 id、名称、版本及文件来源，再确认安装。设置页会提示「来自本地文件，未经校验」，确认后仍会安全解压、备份和合并规则，并支持回滚。

## 目录结构

```
snowlora-plugins/
├─ plugins.json                    索引：设置页读取的文件，也是本仓库唯一的发布数据
├─ README.md
├─ docs/
│  ├─ plugin-spec.md               插件规范（自描述清单、zip、索引格式）
│  ├─ index.schema.json            plugins.json 的 JSON Schema（draft 2020-12）
│  ├─ snowlora-plugin.schema.json  snowlora-plugin.json 的 JSON Schema
│  ├─ development.md               开发规范（入口写法、token、动效、安全、调试）
│  └─ submit.md                    发布与上架（打包、release、提 PR、撤回）
├─ tools/
│  ├─ validate-index.mjs           索引校验脚本（静态检查 + --download 下载校验）
│  ├─ validate-index.test.mjs      校验脚本的自测（node:test）
│  ├─ pack-plugin.mjs              插件打包（生成 zip 与索引条目，跨平台、零依赖）
│  └─ pack-plugin.test.mjs         打包工具的自测（node:test）
└─ .github/
   ├─ workflows/validate.yml       PR 里跑自测 + 校验索引
   └─ PULL_REQUEST_TEMPLATE.md     上架 / 更新 PR 的模板
```

本仓库**不放**插件源码、zip、release 附件。插件源码一个插件一个仓库，由各自的开发者维护。

## 本地校验

```powershell
# 只做静态检查（不联网）
node tools/validate-index.mjs plugins.json

# 只检查自己那个条目：下载 zip、校验 sha256 / size / zip 结构 / 自描述清单
node tools/validate-index.mjs plugins.json --download --only qqnt-liuli-theme

# 校验脚本和打包工具的自测（在仓库根目录跑）
node --test tools/validate-index.test.mjs tools/pack-plugin.test.mjs
```

需要 Node 18+，零依赖。CI（`.github/workflows/validate.yml`）在 PR 里跑自测，并对 `plugins.json` 里的每个条目下载校验。

## 文档索引

| 文档 | 内容 | 谁该读 |
|---|---|---|
| [docs/plugin-spec.md](docs/plugin-spec.md) | 插件目录结构、`snowlora-plugin.json` 字段、id 与版本号规则、规则展开与配置合并、zip 与索引格式、安全要求 | 写插件的人、改设置页/安装器的人 |
| [docs/index.schema.json](docs/index.schema.json) | `plugins.json` 的机器可读定义 | 提索引 PR 的人、改设置页的人 |
| [docs/snowlora-plugin.schema.json](docs/snowlora-plugin.schema.json) | `snowlora-plugin.json` 的机器可读定义 | 写插件的人 |
| [docs/development.md](docs/development.md) | 主进程入口模板、console token 桥、设计 token 清单、动效与踩坑经验、日志与调试、提交前自检 | 写插件的人 |
| [docs/submit.md](docs/submit.md) | 改版本号、本地测试、`tools/pack-plugin.mjs`、在自己仓库发 release、改索引、提 PR、撤回 | 发版的人 |

## 致谢

本索引里的插件运行于 SnowLora 加载器。加载器由 MliKiowa 开发，SnowLuma 维护，采用 MIT 许可。[SnowLora 加载器仓库](https://github.com/SnowLuma/SnowLora)

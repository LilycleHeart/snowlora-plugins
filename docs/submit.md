# 发布与上架

从改版本号到用户能在设置页看到新版。全过程按顺序走，不要跳步。

插件源码和 release 都在**开发者自己的 GitHub 仓库**里。先在自己的仓库发 release，然后向公开索引仓库 `LilycleHeart/snowlora-plugins` 提 PR 更新 `plugins.json`。

## 1. 改版本号

1. 改插件自己的 `snowlora-plugin.json` 里的 `version`（例如 `1.3.5+snowlora.1` → `1.3.5+snowlora.2`）。规则见 [plugin-spec.md](plugin-spec.md) 第 5 节：
   - 只改 SnowLora 适配层 → 递增 `+snowlora.N`；
   - 上游功能升级 → 动前三段并回到 `+snowlora.1`；
   - **必须**比上一版大，否则设置页判定「已是最新」。
2. 插件脚本里如果写死了版本常量，**必须**同步。目前 `qq-enhance/main.js` 有：`const BUILD = '1.3.0+snowlora.1';`。
3. 检查长度上限：`name` ≤ 24、`description` ≤ 80、`author` ≤ 32 个字符（按 Unicode 码点计）。清单没写 `author` 时用打包命令的 `--author`，两者都没有就报错。

## 2. 本地测试

在没有实机验证之前不要打包。把插件目录同步到安装根再重启 QQ：

```powershell
# 安装根默认是 %LOCALAPPDATA%\SnowLora；把插件源码目录复制到 assets\<id>\
# /MIR 会删掉目标里多出来的文件，确认目录对得上再跑
robocopy "<插件源码目录>" "$env:LOCALAPPDATA\SnowLora\assets\<id>" /MIR

# 重启 QQ 才生效（没有热卸载）；也可以直接从开始菜单重新打开 QQ
Get-Process QQ -ErrorAction SilentlyContinue | Stop-Process -Force
Start-Process "$env:ProgramFiles\Tencent\QQNT\QQ.exe"
```

逐项确认：

- [ ] 插件出现在设置页的插件列表里，名称、描述、版本号显示正确
- [ ] 开关能拨动，重启 QQ 后状态保持
- [ ] 功能点实测：主窗、设置窗、独立聊天窗里该有的都有
- [ ] 禁用插件后 QQ 仍正常（页面没有残留、没有报错）
- [ ] 日志里没有新的 `inject failed` / `bridge parse failed`
- [ ] 如果本次改了 `minSnowLora`，用一个更旧的本体版本确认会被拦住

**用 zip 走一遍本地安装**。先按第 3 节打包，然后在设置页点「从本地安装」，选生成的 zip，确认摘要信息正确、能装、能回滚。

## 3. 打包

用 `tools/pack-plugin.mjs`（Node 18+，零依赖，自带 zip 写入，不需要 PowerShell）。在本仓库根目录运行，插件目录指向你自己的源码目录：

```powershell
node tools/pack-plugin.mjs <插件目录> --repo <owner/name> `
  [--tag <tag>] [--author <name>] [--notes-file <path>] [--out <dir>]
```

| 参数 | 默认值 | 说明 |
|---|---|---|
| `<插件目录>` | **必填** | 含 `snowlora-plugin.json` 的插件目录 |
| `--repo` | **必填** | 开发者仓库 `owner/name`。索引条目的 `repo` 字段和 `url` 前缀都用它 |
| `--tag` | `v<version>` | release tag |
| `--author` | 清单里的 `author` | 作者名。清单里也没有 `author` 时必须给，否则报错 |
| `--notes-file` | 空 | 更新说明文件，内容写进索引条目的 `notes` |
| `--out` | `./dist` | 产物目录，不存在会自动建 |

产物：

- `<id>-<version>.zip`：版本里的 `+` 原样保留在文件名里；
- `<id>-<version>.index-entry.json`：单个索引条目，字段顺序与 [plugin-spec.md](plugin-spec.md) 第 9 节一致，直接粘进 `plugins.json`。

工具会先按清单预检：`id` 规则与保留 id `snowlora-settings`、`version` 正则、`rules` 非空且 `script` 指向真实存在的文件、`name` ≤ 24 / `description` ≤ 80 / `author` ≤ 32（按 Unicode 码点计）。任何一项不满足都直接报错退出。

zip 的写法：文件直接在 zip 根部、条目名用正斜杠、按路径排序；deflate 压缩、不用 zip64、不加密；时间戳固定成 1980-01-01 00:00，所以同样的输入每次打出的 zip 字节完全一致。排除项：`*.log`、名为 `out` 的目录、`*.bak`、`*.original.js`、`snowlora-status*.json`，另外还会排除 `.git/`、`.github/`、`node_modules/`、`.DS_Store`、`Thumbs.db`。

生成的 `url` 是：

```
https://github.com/<repo>/releases/download/<tag>/<文件名>
```

tag 和文件名里的 `+` 会编码成 `%2B`（不编码会被当成空格，下载 404）。打包完成后工具会调用 `tools/validate-index.mjs` 的 zip 解析器和条目校验函数对产物自检，任何一项不通过都报错退出。

示例（只发 `qq-enhance`）：

```powershell
node tools/pack-plugin.mjs .\qq-enhance-snowlora `
  --repo LilycleHeart/qq-enhance-snowlora `
  --author LilycleHeart `
  --notes-file .\notes.md
```

跑完会打印两个产物的路径，以及两步手动操作：在自己仓库执行 `gh release create`，把条目粘进本仓库的 `plugins.json`。

维护者另有一份 PowerShell 版脚本，产物和本工具一致。

## 4. 在自己的仓库创建 release

tag 用 `--tag` 的值（默认 `v<version>`）。`+` 保留在 tag 里（git tag 允许），URL 里已由工具编码成 `%2B`。tag、文件名要与索引条目里的 `url` 完全对应。

先写发布说明到一个文件（例如 `dist\notes.md`），然后按工具打印的格式执行：

```powershell
gh release create "v1.3.0+snowlora.2" --repo LilycleHeart/qq-enhance-snowlora `
  --title "v1.3.0+snowlora.2" `
  --latest=false `
  --notes-file "dist\notes.md" `
  "dist\qq-enhance-1.3.0+snowlora.2.zip"
```

`--latest=false` 不能漏：同一个仓库可能还有面向其他平台（例如 LiteLoader）的 release，不要让 SnowLora 版抢走 latest。

要点：

- release **必须正式发布**，不要用 `--draft`：索引里的地址直接指向 tag，draft 的资产对匿名请求是 404。
- 资产名必须和 zip 文件名一致（工具生成的名字），不要改名。索引里的 `url` 写死了文件名。
- 发完之后不要替换 release 里的 zip：索引里的 `sha256` / `size` 已经锁定。要修就发新版本。

## 5. 把条目粘进索引

打开本仓库的 `plugins.json`：

1. 把 `<id>-<version>.index-entry.json` 里的对象**整条**换成自己那一条（`name`、`author`、`repo`、`description`、`version`、`url`、`sha256`、`size`、`notes` 一起换，不要只改 `version`）。
2. 把自己那条排在数组末尾（或保持原有顺序，能一眼看出改动即可）。
3. 更新顶层的 `updatedAt` 为当前 UTC 时间，例如 `2026-11-10T09:30:00Z`。
4. 不要改 `schema`，不要改别人的条目，不要手工改 `sha256` / `size`。
5. 保持 2 空格缩进和文件末尾换行，工具生成的条目本身就是 2 空格缩进；别把整个文件重新格式化。

## 6. 本地校验

在 `snowlora-plugins` 目录下：

```powershell
node tools/validate-index.mjs plugins.json --download --only qq-enhance
```

看到 `✓ qq-enhance 1.3.0+snowlora.2` 和「通过 1，失败 0」即可。`--download` 会真的下载 zip，校验大小 / sha256 / zip 结构 / 清单 id 和 version。没有网络时可以先跑不带 `--download` 的静态检查。

## 7. 提 PR

标题建议 `update <id> <version>`（首次上架用 `add <id> <version>`）。PR 模板里填：插件 id、版本、release 链接、这次改了什么；逐项勾选自检。

CI（`.github/workflows/validate.yml`）会对 `plugins.json` 和 `tools/**` 的改动运行：

```powershell
node --test tools/validate-index.test.mjs tools/pack-plugin.test.mjs
node tools/validate-index.mjs plugins.json --download
```

CI 通过、维护者审核后合并。合并后用户才能看到这个版本。

## 8. 合并后在设置页验证

- raw 地址有 CDN 缓存，合并后几分钟内可能还读到旧索引；
- 设置页自己还有 10 分钟缓存，点更新区的「重试」可跳过（`catalog(force=true)`）。

逐项确认：

- [ ] 打开 QQ 设置 → SnowLora 页，更新区不再显示「更新源暂不可用」
- [ ] 卡片显示的「最新」版本与索引一致，本次没改版的插件显示「已是最新」
- [ ] 点更新，进度走完 `download` → `verify` → `extract` → `swap` → `config`，没有报错
- [ ] 页面顶部出现「重启 QQ 后生效」
- [ ] 重启 QQ 后功能正常，插件卡片显示的已装版本是新的
- [ ] 「回滚」可用（说明备份目录已生成）

出现「更新源暂不可用」时，先检查设置页配置的索引地址能否匿名访问，再看 `%APPDATA%\QQ\snowlora\snowlora-settings.log`。如果索引可读但安装失败，检查下载地址里的 tag，以及 zip 里的 `id`、`version` 是否和索引一致。[公开索引](https://raw.githubusercontent.com/LilycleHeart/snowlora-plugins/main/plugins.json)

## 撤回版本

提 PR 把条目改回上一版本（`version`、`url`、`sha256`、`size`、`notes` 一起改），或者删掉这个条目。合并后新用户就看不到这一版了。

已经装上新版的用户**不会自动降级**：索引只在发现更高版本时提示更新，版本回退不在语义里。要让他们退回去，只能让他们用设置页「从本地安装」装旧 zip，或等下个正式版。

只是 zip 有问题时：在自己仓库发一个新版本（重新打包、重新算 `sha256`），再提 PR 更新条目。**不要**只替换 release 资产而不改索引——`sha256` 对不上，所有人都会装不上。

## 首次上架额外要求

- 源码仓库公开；
- README 写清插件做什么；
- 留下作者联系方式（GitHub issue / 邮箱都可以）。

PR 模板里的「首次提交时附上源码仓库链接」就是给这一步用的。

## 维护者审核要点

- **清单**：`id`、`name`、`version`、`minSnowLora` 与 zip 里的 `snowlora-plugin.json` 一致，长度没超限；
- **权限**：没有申请超出插件需要的权限，桥接方法都在白名单里；
- **网络请求**：只允许 https，主机在白名单内，没有隐蔽上报；
- **可执行文件**：没有可执行文件、原生模块（`.node`）、npm 依赖；
- **sha256 / size**：由 `tools/pack-plugin.mjs` 生成，和 release 里的 zip 实际一致。

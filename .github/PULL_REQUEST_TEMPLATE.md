## 插件 id

<!-- 例如 qq-enhance。必须与 zip 里 snowlora-plugin.json 的 id 一致。 -->

## 版本

<!-- 例如 1.3.0+snowlora.3。必须与 zip 里 snowlora-plugin.json 的 version 一致，且比索引里上一版大。 -->

## Release 链接

<!-- 指向你自己仓库里的 release，例如 https://github.com/<owner>/<repo>/releases/tag/v1.3.0%2Bsnowlora.3 -->

## 这次改了什么

<!-- 一到三行。会作为审核参考；更新说明写在 plugins.json 条目的 notes 里。 -->

## 自检

- [ ] sha256 由 `tools/pack-plugin.mjs` 生成（没有手写、没有从别的文件复制）
- [ ] 已在本机用设置页「从本地安装」装过这个 zip（能装、能回滚）
- [ ] 新版本的 `minSnowLora` 正确
- [ ] 没有加入网络请求、可执行文件、原生模块
- [ ] 首次提交时附上源码仓库链接

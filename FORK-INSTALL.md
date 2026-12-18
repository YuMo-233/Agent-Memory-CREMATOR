# Fork 安装说明（YuMo-233/Agent-Memory-CREMATOR）

本 fork 的 `main` 是面向 DSH 0.3.0 的即装版本：基于上游最新 `main`（`0.2.6`，已合并 #18 / #20 / #22 及后续 dev 修复），并额外加入尚未合并的 PR #24（预取等待窗口），包版本标记为 `0.2.8-fork.1`。

| PR | 能力 | 相关配置（fork 默认值） |
| --- | --- | --- |
| #18 | T2 折叠保留检查点卡文本 | `tieredCompaction.carryCheckpoints`（默认 `true`） |
| #20 | T1 将检查点卡烧成可回捞 receipt | 随 `pruneAskScope: expanded` 生效（默认配置已是 `expanded`） |
| #22 | T1 阈值前非阻断预取 | `prunePrefetch`（**fork 默认 `true`**）、`prunePrefetchRatio`（默认 `0.8`） |
| #24 | 触发点/宿主压缩点等待在途预取 | `prunePrefetchWaitMs`（**fork 默认 `10000` 毫秒，即 10 秒**；`0` 关闭等待） |

**开关默认全开，无需额外配置**：安装后 `prunePrefetch: true`、`prunePrefetchRatio: 0.8`、`prunePrefetchWaitMs: 10000` 直接生效。想关闭预取或等待时，在 profile 的插件配置里覆盖 `cremator` 的对应项即可（例如 `prunePrefetch: false` 或 `prunePrefetchWaitMs: 0`）。

`cremator-dsh` 的发布包（tarball）通过 `bundledDependencies` 内置了同版本 `@cremator/core`（`0.2.8-fork.1`），安装时不需要、也不会从 npm 拉取 fork 的核心包。

## 方式 A（推荐）：下载 Release 附件安装

前置：Node `>=22.16.0 <23.0.0 || >=24.0.0`，DSH 0.3.0 可用，`pnpm` 在 `PATH` 中。

1. 下载 Release 附件 `v0.2.8-fork.1` 里的 `cremator-dsh-0.2.8-fork.1.tgz` 及其 `SHA256SUMS.txt`，并核对：

   ```sh
   sha256sum -c SHA256SUMS.txt
   ```

2. 如果该 profile 里已经装了旧的 `cremator-dsh`：先备份 profile 目录里的 `package.json`、`cordis.patch.yml`、`pnpm-lock.yaml`，再移除旧包；从未装过可跳过：

   ```sh
   dsh plugin --profile web remove cremator-dsh
   ```

   （把 `web` 换成实际 profile 名。desktop profile 请使用桌面端自带的命令并先完全退出桌面端。）

3. 安装 tarball（必须给**绝对路径**）：

   ```sh
   dsh plugin --profile web add "$HOME/cremator-dsh-0.2.8-fork.1.tgz"
   ```

4. 验收（命令成功 ≠ 安装成功）：

   - `dsh plugin` 退出码为 0；profile 的 `package.json` 里 `dependencies` 出现 `cremator-dsh`，`dsh.profile.bundles` 里有 `cremator-dsh`。
   - profile 内 `node_modules/cremator-dsh/package.json` 的 `version` 是 `0.2.8-fork.1`（`node_modules/cremator-dsh` 是指向 pnpm store 的符号链接，直接读即可）。
   - 随包捆绑的 core 版本也是 `0.2.8-fork.1`：

     ```sh
     python3 -c "import json; print(json.load(open('<profile-dir>/node_modules/cremator-dsh/node_modules/@cremator/core/package.json'))['version'])"
     ```

   - 产物包含全部 fork 代码：

     ```sh
     grep -c prunePrefetch <profile-dir>/node_modules/cremator-dsh/dist/plugin.js
     grep -c prunePrefetchWaitMs <profile-dir>/node_modules/cremator-dsh/dist/plugin.js
     grep -c checkpoint-card <profile-dir>/node_modules/cremator-dsh/dist/plugin.js
     grep -c carryCheckpoints <profile-dir>/node_modules/cremator-dsh/node_modules/@cremator/core/dist/prune/window-trigger.js
     ```

     四个计数都应大于 0（非零即为命中了 fork 代码，不必手动删旧版）。
   - 确认默认开关是开的（不写配置也应如此）：

     ```sh
     grep -c 'prunePrefetch ?? true' <profile-dir>/node_modules/cremator-dsh/dist/plugin.js
     ```

     计数应大于 0。
   - 重启 DSH 后，插件页能看到 CREMATOR，设置页可打开，日志无加载报错。

5. 回滚到官方版本：

   ```sh
   dsh plugin --profile web remove cremator-dsh
   dsh plugin --profile web add cremator-dsh
   ```

## 方式 B：从源码构建安装

```sh
git clone -b main https://github.com/YuMo-233/Agent-Memory-CREMATOR.git
cd Agent-Memory-CREMATOR
npm ci
npm run build
npm pack        # 生成 cremator-dsh-0.2.8-fork.1.tgz（已内置 @cremator/core）
dsh plugin --profile web add "$PWD/cremator-dsh-0.2.8-fork.1.tgz"
```

## 配置与代价说明

- 四个新行为默认全部开启，保持与上游相同的 `cordis.patch.yml` 默认配置即可，无需额外配置。
- 预取开启后，每个 T1 窗口会多出一次提前的判定询问；结果就绪前上下文发生变化时该结果会被丢弃（已发出的询问仍可能计费）。
- 到达 T1 触发线或宿主压缩点而预取仍未返回时，当前步骤最多等待 `prunePrefetchWaitMs`（默认 `10000` 毫秒）；设为 `0` 可恢复“立即取消并同步清理”的行为。轮次结束时的提交不会等待；`fold-holds-t1` 被折叠挡住 T1 时也不等待。

## 与其它 DSH 插件共存

其它 DSH 插件（包括支持 DSH 0.3.0 的 live 1.1.21+）都是独立 bundle，与本 fork 的安装互不影响，安装先后顺序不限，也不需要互相修改配置。

## 已知边界

- 本 fork 仅用于自用安装；对应修复仍以上游 PR #18 / #20 / #22 / #24 的评审结果为准。
- 沙箱外完整测试需已安装的 DSH 宿主；本分支上 `npm test` 的失败项与上游 `main` 在本环境中的既有失败一致。

# 这是 9 号机 DSH 的现役运行时仓

> 2026-11-13 起，本仓是 **DSH 0.2.2-rc.3 + 用户自改** 的合并基线，运行目录 `/home/dingx/dsh`。
> 原 `~/dsh-022-pretest` 已封存为 `~/dsh-archive-rc2-20261113`（rc.2 线，含全部历史提交），只作回滚备用，**不要直接删**。

## 它是什么

- **运行方式**：`dsh-web.service` 以 tsx 源码模式直接运行本仓 `apps/cli/src/bin.ts`（`node --import tsx/esm`），**改这里的源码 = 直接改生产**，无需构建。
- **dsh 版本**：0.2.2-rc.3（上游 tag `dsh-v0.2.2-rc.3`）+ 本地自改（自建插件包 8 个、agent-presets、连接层/系统提示词/子代理/模型选择等 20 处改动）。
- **端口**：3080（dsh web 主入口）、3081（dsh-pocket LAN 桥）。3083（扩展配置面板）是独立目录 `/home/dingx/config-ui-3083`，不属于本仓。
- **数据**：家目录 `~/.dsh`（会话、记忆、技能、插件、模型、预设），**不在本仓**；换程序目录不换家目录，所以会话和记忆不丢。

## 2026-11-13 升级到 rc.3 的做法（可复现）

1. 以 rc.2 为基线取「用户自改」差异：新增 144 个文件、修改 24 个文件、删除 50 个文件。
2. 新增文件按原样落地；修改文件逐个三方合并（基线 rc.2 / 己方 rc.3 / 对方用户版）。
3. **那 50 个「删除」全部保留上游版本**——它们是用户 `.gitignore` 新增规则（`packages/*/*/src/**/*.d.ts`、`.dsh/`）导致重建运行时快照时漏掉的生成文件与测试样本，不是有意删除功能。
4. 4 处冲突手工处置：CLI 包依赖（上下游新增项并存）、两份配置目录文档（用上游 `pnpm gen-config-catalog` 重新生成）、依赖锁文件（重新生成）。
5. 合并结果固化为提交 `db59aa6140`；配置文档与锁文件为 `377794e8fb`。

## 依赖约定（重要）

- 本仓 `node_modules/` 不会自动更新，需要依赖时手动执行：
  ```bash
  cd /home/dingx/dsh && CI=true pnpm install --no-frozen-lockfile
  ```
- 改 `packages/**` 下的插件代码后通常需要 `pnpm build`（否则插件 import 失败），或确认该插件走 tsx 直读。
- **`pnpm build` 同时是本仓自建插件与 rc.3 兼容性的一道硬检查**：10 道关卡（native 插件、Host 类型声明、host 编译、Host 打包、host 聚合检查、Desktop 打包、client 编译、Client 打包、Web 构建、client 聚合检查）全过才算跑通。

## 其它约定

- 活配置（settings.yaml / .credentials.yaml / dsh.env / agent-presets）在 `/home/dingx/.dsh/`，**不在本仓**。
- 本仓 `.dsh-memory/` 是记忆插件的写入目录（`user-entries.md`），**跟着程序目录走**，换目录时必须一起搬。
- guard 策略清单（主 agent 可改写范围）在 `/home/dingx/DSF-work/docs/主agent可改写文件清单.yaml`，本仓 `.git/` 已在该清单黑名单内。
- 回滚用封存目录：`/home/dingx/dsh-archive-rc2-20261113`（`~/bin/rollback.sh` 已指向它）。
- `~/bin/dsh-lan` 是旁路脚本（systemd 才是真跑法），已把默认目录改成本仓。

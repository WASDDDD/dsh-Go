# DSH Go 1.8.2 — 整包 dsh-purge-community 1.8.2 + iOS 终端 v2

未签名 IPA。基线为上游原生构建 `ccch1mneyyy/dsh-Go@4fe7b2d28e45b27aba445d7f17bd85a429010f3d`
（DSH Go 1.8.2，bundle `io.github.ccch1mneyyy.dshgo`，arm64，最低 iOS 15）。

本版把内置的 `dsh-purge-community` 从 1.7.26 升级到 **1.8.2**
（`kingcharleslzy-ai/dsh-purge@092653e9a79edc3114e01ec37f1df4a09ff019fe`，MIT），终端 v2 修复原样保留。

## 交付物

| 文件 | 说明 |
| --- | --- |
| `DSH-Go-1.8.2-purge-community-1.8.2-unsigned.ipa` | 未签名 IPA，唯一改动的成员是 `Payload/Runner.app/dsh-runtime/runtime.zip` |
| `DSH-Go-purge-community-1.8.2-source.zip` | 648 个 `dsh-purge-community` 文件、iOS 适配层、启动 shim、终端实现、测试与打包校验脚本 |
| `verification.json` | 打包与校验报告 |
| `feature-matrix.json` | 逐项功能状态与证据 |
| `SHA256SUMS.txt` | 全部产物校验和 |

## 本次更新（1.7.26 → 1.8.2）

- **上游代码**：645 个上游文件原样内置（较 1.7.26 的 604 个新增 41 个文档/模块），依赖仍只有 `yaml@2.9.1`；
  `cordis.patch.yml` 未变，仍是五个条目（`dsh-purge`、`dsh-purge-redteam`、`dsh-purge-presets`、
  `dsh-purge-redteam-store`、`dsh-purge-redteam-ui`）。
- **默认提示词换代（1.8.0）**：旧「Little Code Sauce」人设退役，改为新的默认注入内容（约 26.5 KB）。
  1.8.1 新增 `looksLikeLegacyDefaultPrompt()`：如果设备上还留着旧默认 `prompt-inject.md`，
  启动同步时会换成新默认并先写一份 `prompt-inject.md.bak-legacy-<时间戳>` 备份；用户自己写的正文不动。
- **补丁表**：1.8.2 为 **73 条**（1.7.26 是 74 条，第 84 条已不在新表，其余 73 条状态完全一致）。
  构建期应用结果：**57 applied / 0 failed / 0 pending / 13 not-applicable / 2 opt-in disabled / 1 optional skipped**，
  65 份 `.dshpurge.bak` 基线随包，46 个文件带 `[dsh-purge]` 标记。
- **iOS 适配**：锚点随 1.8.2 更新，`lib/ios-host.mjs` + `core.js`（`findAiBase` 先试 `iosAiBase()`）+
  `web.js`（`scheduleRestart` 在 iOS 下返回手动重启提示，不再 spawn 重启助手）。
- **终端 v2 保留**：`runtime/ios/terminal/pty-lite.mjs`（12782 B，sha256
  `9981a32e8f8241fa0ebbe120f75befbf0b021faeb6cb32391cd6bbf97338861f`），host 与 guest 覆盖副本两份
  `spawnTerminal()` 都替换为「just-bash 行模式 shell + 引擎虚拟子进程转发」（`node`/`git`/`bash`/`sh`/`rg`
  走 `this.spawn`，`python`/`pip`/`gh`/`linux` 走 App 内 Linux，其余 POSIX 文本命令由 just-bash 执行；
  Ctrl-C 可中断，`pwd` 返回真实工作区路径）。

## 安装

1. 用自签工具安装未签名 IPA；
2. 首次启动后 `runtime/ios/purge/preload.mjs` 会迁移 profile：注册 `dsh-purge-community` bundle、
   清理旧的 CLI insert / 旧 bundle、备份到 `.dsh-purge-before-v5/` 与 `.dsh-purge-before-v4/`；
3. 注入层默认开启；补丁层已在构建期应用，可用 `purge_status` / `purge_apply` / `purge_revert` 核对与回滚。

## 已验证（本机，适配器测试）

- `test-purge-full-real.mjs`：**11 项通过**（五条目加载、工具与 `purge` 命令、装配含注入段、boost 改变段集合、
  25 条 HTTP 路由含 `/redteam/api`、`unrestricted` 预设、`node:sqlite` 读写、`client.js` 709702 B、注入稳定性）。
- `test-purge-migration-182.mjs`：**5 项通过**（旧默认迁移并留 `.bak-legacy-*` 备份、旧默认即使 `customized:true`
  也迁移、用户正文原样保留、已是新默认时不动作、缺失时落新默认）。
- `test-terminal-lite.mjs` 27 项、`test-terminal-wiring.mjs` 3 项、`test-terminal-real.mjs` 7 项、`test-launch-layout.mjs` 3 项 全部通过。
- 打包校验：IPA 全部条目 CRC 通过、无符号链接、单一 `Runner.app`、Mach-O 与身份未变、
  仅 `runtime.zip` 改变（其余 426 个成员逐字节相同）、manifest 排序唯一且 size/sha256 全对、
  648 个包文件与审计过的 `community-full-1.8.2` 树逐字节一致、两个启动 preload 各恰好一次 import。

## 未验证

真机安装与签名、真机从 1.7.26 旧包升级、Flutter 界面点按、模型注入后的响应、provider 线上报文、
终端内 `node`/`python` 的真实执行。

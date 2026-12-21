# Proposal: 字幕校验-校正闭环（verify-correct-loop）

## Why

115 线上实测（v0.2.2，2026-12-21）暴露了三条标准的落地缺口：

- **#5 时间轴准确**：首轮 sweep 对 416 条 covered 全部验完，检出 **8 条 shifted**（The Expanse 7 集 + 狂赌之渊2，偏移 −3.8s ~ +4.4s），但**一条都没被修正**——`correct`/`revert` 后的重检接线没传校验选项（#16），云盘上会去抽整片内嵌轨；同时没有「shifted → 自动平移 → 重检」的闭环（#18）。
- **#17 成本止损**：371 条 unverifiable 里 300 条无参考源，其中 275 条是 >2.5GB 或缺 `duration_sec` 的条目——音频档对它们每条空烧 60s（两窗各 30s 超时）只落一个 unverifiable。
- **#4 时效**：新片落盘后的校验/校正仍要排队；校正后重检还会被 4K 重码流拖住。

用户要求（通用流程）：OpenSpec 提案 → 审查 2~3 轮 → 实施、测试 → 归档 → PR 合流 → 部署 → 回归测试。

## What Changes

- **统一校验执行器（verify runner）**：把部署侧校验策略（`VERIFY_SKIP_EMBEDDED_TIER`、`VERIFY_AUDIO_TIER`、音频窗口字节预算守卫）收进一份共享实现；daemon 巡检（sweep）与 dashboard 的 `correct`/`revert` 重检共用。落地后手动校正/撤销在云盘上只走音频窗口路径，不再抽整片内嵌轨。
- **音频档止损（#17）**：音频窗口解码失败/超时即停止后续窗口（首窗失败不再试第二窗）；缺 `duration_sec` 且 `size` 可用时先 ffprobe 现探（15s 硬上限）并写回 `files.duration_sec`，再按 64MiB 窗口字节预算决定是否跳过（4K 重码流秒级跳过，不烧解码）。
- **自动校正闭环（#18，默认关闭）**：`VERIFY_AUTO_CORRECT=1` 时，对高置信的音频档 `shifted` 字幕执行「平移（`shiftTiming`，保留 `.scout-backup`）→ 同策略重检 → 落库」；门槛：|offset| ≥ 500ms 且（≥2 个可靠窗口一致，差 ≤300ms，最高 r ≥ 0.50；或单窗 r ≥ 0.65 且 prominence ≥ 0.30）。已有备份跳过、重检仍 shifted 不二次平移、平移成功但重检失败时写 `unverifiable` 兜底（不留旧 `shifted`）。
- **结构化音频证据**：音频档结果附带可靠窗口的 `{startMs, offsetMs, r, prominence}` 列表（`VerifyOutcome.audio`，不落库），供自动校正判定「两窗一致」而不是解析 detail 字符串。
- 文档与配置样例：README / `.env.example` / `docker-compose.yml` 增加 `VERIFY_AUTO_CORRECT`。

**非 BREAKING**：不新增/修改 DB 表结构；不改 API 路径与 DTO；`VERIFY_AUTO_CORRECT` 默认关闭。已有 8 条 shifted 不会自动被 sweep 重选（候选查询只选未校验/`unverifiable` 冷却到期的行），它们在本轮部署后通过既有手动校正接口处理并验证写盘链路。

## Capabilities

**New Capabilities**

- `subtitle-verification` — 字幕时间轴校验的部署级策略一致性（巡检与校正后重检共用）、音频兜底的解码止损与缺失时长探测/写回
- `subtitle-auto-correct` — 高置信 shifted 字幕的自动校正闭环（门槛、备份、重检、幂等、兜底）

**Modified Capabilities**

（无。仓库首次引入 OpenSpec，`openspec/specs/` 为空。）

## Impact

- **代码**
  - 新增 `src/subtitleVerify/verifyRunner.ts`（env 常量/解析 + 共享校验执行器：metadata 查询、duration 探测写回、音频预算守卫）
  - 新增 `src/subtitleVerify/autoCorrect.ts`（门槛判定 + 校正执行）
  - 修改 `src/subtitleVerify/audioAlign.ts`（首窗解码失败止损；返回可靠窗口证据）
  - 修改 `src/subtitleVerify/verifySubtitle.ts`（`VerifyOutcome.audio` 透传）
  - 修改 `src/subtitleVerify/verifySweep.ts`（`onVerified` 后处理钩子，位于单条 90s 超时之外）
  - 修改 `src/v2/daemonV2.ts`（改用 shared runner；`VERIFY_AUTO_CORRECT` 接线到 `onVerified`）
  - 修改 `src/cli/watchWiring.ts`（env 常量化/re-export，新增 auto-correct 开关 getter）
  - 修改 `src/dashboard/server.ts`（`reverify` 默认接 shared runner）
  - 文档：`README.md`、`.env.example`、`docker-compose.yml`
- **数据**：仅新增写回 `files.duration_sec`（已有列）；不改 `subtitle_verify` schema。
- **部署**：115 升级镜像到 v0.2.3，新增 env `VERIFY_AUTO_CORRECT=1`（先手动验证校正链路再开启）；回归包含 The Expanse 各集校正、4K 重检止损与时长写回。
- **关联 issue**：Closes #16、#17、#18；Refs #4、#5、#6。

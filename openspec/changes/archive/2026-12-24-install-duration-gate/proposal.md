# Proposal: 错版字幕硬门（install-duration-gate）

## Why

2026-12-23/24 item 720 `Project Hail Mary` 实测：错版 `.zh-Hans.srt`（1826 cues，末 cue 9073.1s，比视频 9397s 短 324s）被 `install_subtitle` 照装落盘，同目录与正确 `.ass` 并存。v0.2.5（#22 D4）把时长覆盖度做成**非阻断 warning**（`facts` + `warnings`），agent 仍可把它装上。用户 2026-12-24 明确原则：**错版字幕不能用，留着也没用** → 把时长覆盖度从 warning 升级为装盘前硬门（issue #26）。

## What Changes

- **装盘前时长硬门（`install_subtitle`）**：在 `install()` 之前对 staged 候选算 `lastCueSec`；与目标视频 `duration_sec` 比对，`shortfallSec = durationSec - lastCueSec > max(60 秒, durationSec × 2%)` → **拒绝安装**（不写盘、不覆盖），返回 error 含 `lastCueSec/durationSec/shortfallSec` 并提示换候选。
- **阈值内的候选**：照常安装；成功结果继续带 `facts {lastCueSec,durationSec,shortfallSec}` 与一行日志；不再产生 `warnings` 字段（超阈值已拒装，warning 路径不存在）。
- **无法判定时放行**：缺 `duration_sec` 或候选解析不出任何 cue（cueCount=0）→ 不阻断、不带 facts（不误杀）。
- **顺序不变**：路径校验 → H1 冲突 → 同语言幂等门 → 时长硬门 → `install()`；成功装盘后的处理（facts 日志）保留。
- 文档：README「装盘幂等与覆盖确认」补「末 cue 显著短于片长（> max(60s,2%)）的候选直接拒装」。

**非 BREAKING**：无 schema/API/DTO 变更；`install_subtitle` 只是把已有 warning 变成拒绝；不影响正常时长字幕（含片尾 credits 未被翻译的常见差异，阈值 max(60s, 2%) 不变）。

## Capabilities

**New Capabilities**

（无）

**Modified Capabilities**

- `subtitle-install` — 修改「装盘时长覆盖度事实记录」：由「照装 + warnings」改为「超阈值 MUST 拒装；阈值内照装并返回 facts；无法判定放行」

## Impact

- 代码：`src/agent/findSubtitleWorker.tools.ts`（把 `inspectSubtitle` + facts 计算移到 `install()` 之前、超阈值 return error；成功返回去掉 `warnings`）；`README.md`。
- 测试：`src/agent/findSubtitleWorker.tools.test.ts`（原「照装但带 warning」改断言拒装且未写盘；边界 60 装/61 拒；正常含 facts；缺时长/无 cue 放行）。
- 数据：无变更（720 错版已于 2026-12-24 00:29 手工删除；全库 94 目录扫描无其它同语言多份残留）。
- 部署：随下一 patch（v0.2.7）发布；115 无需改 env。
- 回归：单元/CI 覆盖（装盘硬门在 115 上无错版可装，线上以健康/boot/日志正常 + 既有测试基线为准）。
- 关联 issue：Refs #26

# 设计：内嵌参照改用对白轨（v0.2.10 回归修复）

## 根因

`probeEmbeddedLastCueSec` 对全部非图片文本轨取**最大**末句。VisionQuest E01 的内嵌字幕有两条英文字幕轨：
普通对白轨末句 2907.9s（与候选一致）与 SDH 轨末句 2991.8s（对白后还有 `[buzzing]` 00:48:38、`[phone ringing]` 00:49:50）。
取最大 → 2991.8 - 2907.9 = 83.9s > 60s 容差 → 仍然拒装（线上 10:28 实测日志 `embeddedLastCue=2991.8s`）。

## 方案

1. `src/files/streamProbe.ts`：`EmbeddedSubtitleTrack` 增加可选 `title?: string`、`forced?: boolean`
   （ffprobe `tags.title`、`disposition.forced===1` 时带上；缺省不出现，旧断言不变）。同步更新有 title 的既有测试期望。
2. `src/files/embeddedReference.ts`：
   - 文本轨过滤：`!isImageBased && codec !== null`，再排除 forced（`forced===true` 或标题 `/forced/i`）。
   - 对白轨优先：标题匹配听障（`sdh` / `hearing impaired` / `closed captions` / 独立 `cc`）的轨先排除；
     若排除后为空，退回全部非 forced 文本轨（只用 SDH 的情况）。
   - 多轨取**较小**末句（`min`），空输出轨（fromSec 后无 cue）忽略；全部为空 → `lastCueSec:null`。
   - 其余（每轨 12s 超时、最多 6 轨、任一执行失败/解析失败 → `available:false`、`-ss -copyts`）不变。
3. `findSubtitleWorker.tools.ts`：逻辑不变（仍按 `ref.lastCueSec - lastCueSec <= 60` 判），只更新注释里的「多条轨取最大值」为对白轨口径。
4. 规格：`subtitle-install` 的错版门槛要求改写为「对白轨（非 forced/非 SDH，只有 SDH 时退回）」与 min 口径。

## 评审记录

### 第 1 轮

1. **[P1] SDH 轨不能进对白参照** — 采纳：优先排除标题标了 SDH / Hearing Impaired / Closed Captions / CC 的轨；
   只有没有别的文本轨才退回 SDH（否则无参照 → 旧门槛拒装，也不会放过真错版）。
2. **[P1] forced 轨必须排除** — 采纳：ffprobe `disposition.forced===1` 或标题含 Forced 都排除；
   否则 forced 轨早结束会让「min」变成极小值 → 错误放行短版。
3. **[P1] 多对白轨取 max 还是 min** — 采纳 min（较早结束的那条）：多出的片尾歌词/说明只会让某轨更晚，
   min 避免被拖晚；真正对话没结束的对白轨不会早于对话实际结束。
4. **[P2] 标题缺失（无法识别 SDH）怎么办** — 不标 SDH 时按对白轨参与，但取 min：SDH 通常更晚，不会抬高 min；可接受。

### 第 2 轮

1. **[P1] 改 `EmbeddedSubtitleTrack` 会不会破坏旧测试/调用方** — 采纳：只在新字段有值时展开加入（`...(title?{title}:{})`），
   `toEqual` 的旧形状不受影响；唯一带 title 的 `streamProbe.test` 期望同步补 title。
2. **[P2] 某个文本轨空输出（fromSec 后无 cue）** — 采纳：忽略该轨（不算 0，不当失败）；全部为空 → null → 放行。
3. **[P2] 某轨 ffmpeg 失败/输出解析失败** — 采纳：`available:false`（保守回旧门槛），与上一版一致。
4. **[P2] 回归用例** — 采纳：新增 E01 场景测试（SDH 2991.8 vs 对白 2907.9 → 取 2907.9）、forced 排除测试、仅 SDH 退回测试。

### 第 3 轮

1. **[P2] 规格要求文本 ≤500 字符（strict 校验）** — 采纳：改写后控制长度并保留全部旧 scenario 名。
2. **[P2] 测试样例需带 disposition/title** — 采纳：embeddedReference.test 的 fake ffprobe JSON 增加 `tags.title` 与 `disposition.forced`。
3. **[P2] 线上验证** — v0.2.11 部署后重取 E01，期望日志 `duration fact ACCEPT ... embeddedRef=2907.9s`、行变 covered；再逐集取 E02–E07。

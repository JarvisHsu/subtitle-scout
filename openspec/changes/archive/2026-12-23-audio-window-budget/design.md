# Design: 音频校验窗口预算放宽与可调（audio-window-budget）

## Context

- `subtitle_verify`（12-23 23:05 副本）：417 条 = aligned 38 / shifted 6 / unverifiable 373（301 `no reference source` + 72 sibling weak）。
- 301 条 no-ref 按 `estWindowBytes = size/duration × 65s` 分桶：≤64MiB 42；64–128MiB 38；128–192MiB 92；192–256MiB 79；256–512MiB 37；>512MiB 10；缺 duration 3 → **209 条（38+92+79）被 64MiB 预算挡掉**。
- 预算实现：`src/subtitleVerify/audioAlign.ts` `AUDIO_MAX_WINDOW_BYTES = 64MiB`（line ~111）；`findAudioOffset` 在 `sizeBytes` 与 `durationSec` 都有效时算 `(sizeBytes / durationSec) * ((windowMs + 2 * padMs) / 1000)`，超预算直接 `note('skipped: window ~…MB > budget …MB')` 返回 null（lines ~507-519）。
- 时限：`AUDIO_DECODE_TIMEOUT_MS=30_000`、`AUDIO_TOTAL_BUDGET_MS=60_000`、首窗 decode 失败即 `break`；`verifySweep` 单条 90s 超时。
- 线上 115 容器实测（2026-12-23 23:49–23:53，与 `decodeAudioWindow` 同参数 `-nostdin -v error -ss <start> -t 65 -i <path> -vn -ac 1 -ar 8000 -f s16le -`，冷读，输出均为 1,040,000 B = 65s×8kHz×2B）：

| 样本 | 大小 / 时长（均码率） | 估算窗 | 实测 65s 解码 |
|---|---|---|---|
| The.Expanse.S06E06 2160p WEB-DL DDP5.1 2Audio | 9.88GB / 3823.7s（20.7Mbps） | 168MiB | **13.3s** |
| Marvel's The Punisher S01E13 2160p WEBRip DDP Atmos | 13.62GB / 3250s（33.5Mbps） | 260MiB | **25.3s** |

- 依赖注入：`VerifyRunnerDeps` 有 `skipEmbeddedTier()/audioTier()` getter；`verifyPolicyFromEnv(env)` 返回这两个 getter（dashboard `server.ts:600` 直接 `...verifyPolicyFromEnv(env)` 展开给 `createVerifyRunner`）；daemon 在 `daemonV2.ts:3947-3956` 构造同一 runner，getter 来自 `DaemonV2Deps.verifySkipEmbeddedTier / verifyAudioTier`，`watchWiring.ts:163-165` 从 `process.env` 读取并赋值。
- README 行 30 有音频档描述（无具体字节数）；`.env.example:46-54`、`docker-compose.yml:59-63` 已列 `VERIFY_*` 变量。

## Goals / Non-Goals

**Goals**

- 把默认窗口预算调到有实测依据的值（192MiB），让估算 64–192MiB 的 4K WEB-DL 条目进入音频兜底。
- 预算可由 `VERIFY_AUDIO_MAX_WINDOW_MB`（MB，正数含小数）覆盖，非法值回落默认。
- 保持所有超时/止损/门槛不变；所有新行为离线单测可测。

**Non-Goals**

- 不动 `AUDIO_DECODE_TIMEOUT_MS` / `AUDIO_TOTAL_BUDGET_MS` / `AUDIO_MAX_WINDOWS` / 相关系数门槛 / 自动校正门槛。
- 不改 `verifySweep` 候选查询、冷却窗（7 天）与每轮预算。
- 不做 192–256MiB 档的默认放行（260MB 实测 25.3s 贴近 30s 上限）——留给 env 调参。
- 不改重码流 REMUX（>500MiB）的处理（仍预算跳过）。
- 不改 dashboard UI / API / DB schema。

## Decisions

### D1 — 默认预算 64MiB → 192MiB

- `audioAlign.ts`：`export const AUDIO_MAX_WINDOW_BYTES = 192 * 1024 * 1024`。
- 选择 192 而非 256 的依据：168MiB 档 13.3s（余量 ~2.2×），260MiB 档 25.3s（距 30s 仅 4.7s）→ 192MiB 覆盖 64–192 档（实测最慢应 ~≤18s），把 192–256 档留给显式 env 调整。
- 更新注释：保留 12-20 旧记录（已标注为「当日观测」），追加 12-23 两次实测与结论（AGENTS.md：被推翻的旧结论保留原文并标注）。

### D2 — `VERIFY_AUDIO_MAX_WINDOW_MB` 解析（`verifyRunner.ts`）

```ts
export const VERIFY_AUDIO_MAX_WINDOW_MB_ENV = 'VERIFY_AUDIO_MAX_WINDOW_MB'
export const AUDIO_MAX_WINDOW_BYTES_DEFAULT = AUDIO_MAX_WINDOW_BYTES  // 192MiB alias（可省）
export function audioMaxWindowBytesFromEnv(env: NodeJS.ProcessEnv): number | null {
  const raw = env[VERIFY_AUDIO_MAX_WINDOW_MB_ENV]
  if (raw === undefined || raw.trim() === '') return null
  const mb = Number(raw)
  if (!Number.isFinite(mb) || mb <= 0) return null
  return Math.round(mb * 1024 * 1024)
}
```
- 非法/缺省返回 `null` → 调用方不传 `maxWindowBytes` → `findAudioOffset` 用 `AUDIO_MAX_WINDOW_BYTES`（192MiB）。
- 单位 MB（与 README/ops 文档叙述一致，写 `128` 就是 128MiB）。

### D3 — 透传链路（单一开关路径，dashboard 与 daemon 同源）

- `VerifyRunnerDeps.audioMaxWindowBytes?: () => number | null`。
- `createVerifyRunner` 构造 `findAudioOffset(vp, spans, { sizeBytes, durationSec, onNote, ...(maxWindowBytes != null ? { maxWindowBytes } : {}) })`，其中 `const mw = deps.audioMaxWindowBytes?.() ?? null` 每次调用现读（与 `audioTier()` 同口径）。
- `verifyPolicyFromEnv(env)` 返回值增加 `audioMaxWindowBytes: () => audioMaxWindowBytesFromEnv(env)` → dashboard `server.ts` 的 `...verifyPolicyFromEnv(env)` 自动带上（字段名与 `VerifyRunnerDeps` 对齐）。
- `DaemonV2Deps.verifyAudioMaxWindowBytes?: () => number | null`；`maybeVerifySweep` 的 runner deps 加 `audioMaxWindowBytes: () => this.deps.verifyAudioMaxWindowBytes?.() ?? null`。
- `watchWiring.ts`：import `audioMaxWindowBytesFromEnv`（+ 重导出 `VERIFY_AUDIO_MAX_WINDOW_MB_ENV`）；deps 加 `verifyAudioMaxWindowBytes: () => audioMaxWindowBytesFromEnv(process.env)`。
- 备选：在 `findAudioOffset` 里直接读 `process.env` —— 否，破坏注入/测试与 dashboard 的 `DashboardOpts.env` 口径。

### D4 — 不发生变化的约束（写进测试守着）

- `AUDIO_DECODE_TIMEOUT_MS=30_000`、`AUDIO_TOTAL_BUDGET_MS=60_000`（audioAlign.test 既有断言保留）。
- `findAudioOffset` 的 `opts.maxWindowBytes` 仍可被单测直接指定（既有用法不变；只改默认常量）。
- 预算公式不变：`(sizeBytes / durationSec) * ((windowMs + 2 * padMs) / 1000)`。

### D5 — 文档

- `.env.example`：在 VERIFY 组加 `#   VERIFY_AUDIO_MAX_WINDOW_MB=192  音频兜底单窗字节预算（MB；缺省/非法回落 192，实测 168MiB 窗 ~13s）` + `VERIFY_AUDIO_MAX_WINDOW_MB=`。
- `docker-compose.yml`：environment 加 `VERIFY_AUDIO_MAX_WINDOW_MB: ${VERIFY_AUDIO_MAX_WINDOW_MB:-}`。
- `README.md` 行 30 的音频档括号内补「窗口字节预算默认 192MiB，`VERIFY_AUDIO_MAX_WINDOW_MB` 可调」。
- 115 `02-deployment.yaml` 本次不加该 env（走默认 192MiB）；ops README 的 v0.2.6 小节记录「如需 256 再在该清单加 env」。

## Risks

| 风险 | 缓解 / 说明 |
|---|---|
| Quark 读速波动 → 4K 窗口解码撞 30s 超时 | 既有 30s 单窗超时 + 首窗失败即止损；最坏浪费 30s 仍落 `unverifiable`（与现状相同），不会拖穿 90s/条 |
| 更多条目进入音频档 → verify sweep 单轮变慢（20 条/轮、8min 预算） | 仅 64–192MiB 档首次重检时有额外耗时；7 天冷却窗下是渐进的；预算耗尽自然停轮（既有行为） |
| 192–256MiB 档（79 条）仍被默认挡住 | 留给 `VERIFY_AUDIO_MAX_WINDOW_MB=256` 调参；先观察 168MiB 档稳定性再决定 |
| 260MiB 档实测 25.3s 若被放入（env=256）可能偶发超时 | 文档注明「接近 30s 上限，谨慎」；默认不冒进 |
| 测试硬编码 64MB 断言破裂 | 本 change 明确更新 `audioAlign.test.ts`（常量断言、预算用例数据：8GB/5000s 104MB → 16GB/5000s 208MB）与 `verifyRunner.test.ts`（`budget 64MB` 文案 → `budget 192MB`，fixture 4GB/2000s 136MB → 8GB/2000s 260MB） |

## 评审记录

### 第 1 轮评审（初稿 → 修订）

1. **[P1] 64→192 而非 256**：260MB 窗实测 25.3s 距 30s 只差 4.7s，Quark 抖动就会超时；默认取 192MiB，把 256 留给 env。**已按此定 D1。**
2. **[P1] env 非法值必须回落默认**：`Number('')=0`、`Number('0')=0`、`Number('abc')=NaN`——直接 `Math.round(mb*1024*1024)` 会得到 0/NaN 预算，前者把所有条目跳过、后者比较恒 false（全放行）。**定 D2：只接受有限正数，否则返回 null → 用默认 192MiB。**
3. **[P1] dashboard 与 daemon 必须同源**：`server.ts` 用 `...verifyPolicyFromEnv(env)` 展开，getter 名必须与 `VerifyRunnerDeps` 同字段名 `audioMaxWindowBytes`；否则 dashboard 重检会静默退回 64/默认。**已在 D3 明确字段名与展开方式。**
4. **[P2] 「每次调用现读 env」**：与 `audioTier()` 的 getter 口径一致（测试可替换 env 后立即生效）；`verifyAudioMaxWindowBytes` 走 getter 而非值。**已写入 D3。**
5. **[P2] 文档里旧 64MiB 字样的位置**：README 行 30 未写具体数字但描述「按窗口字节预算跳过 4K 重码流」需补默认值；`.env.example`/`docker-compose.yml` 要加变量。**D5 已覆盖。**

### 第 2 轮评审（边界与回归）

1. **[P1] `findAudioOffset` 的 `maxWindowBytes` 未传时行为**：`opts.maxWindowBytes ?? AUDIO_MAX_WINDOW_BYTES`——runner 只在 `mw != null` 时传键（`...(mw != null ? { maxWindowBytes: mw } : {})`），避免显式传 `undefined` 改变既有默认（其实 `??` 也会兜住，但显式 spread 更不易被将来改坏）。**D3 已定。**
2. **[P2] 单位一致性**：env 为 MB；`note('skipped: window ~XMB > budget YMB')` 用 `Math.round(maxWindowBytes/1048576)`，默认 192 → `budget 192MB`；测试按此更新。**已入 tasks。**
3. **[P2] `audioAlign.test.ts` 既有断言**：`expect(AUDIO_MAX_WINDOW_BYTES).toBe(64 * 1024 * 1024)` 与 8GB/5000s 用例（估 104MB 原 >64 现在 <192）会反；改为 192MiB 断言 + 用例改 16GB/5000s（208MB）；另加一个「192MiB 内（9.88GB/3824s ≈168MiB）不跳过」的注入 decode 用例。**已列 tasks 2.1。**
4. **[P2] `verifyRunner.test.ts` 既有预算用例**（4GB/2000s ≈136MB 断言 `budget 64MB`）：136MB 在 192 下不再跳过 → 改 fixture 为 8GB/2000s（≈260MB）断言 `budget 192MB`；新增 `VERIFY_AUDIO_MAX_WINDOW_MB=64` 时 136MB 被跳过、非法值回落默认、`verifyPolicyFromEnv` getter 现读。**已列 tasks 2.2。**
5. **[P2] daemon 侧旧测试是否受影响**：`daemonV2` 的 mkDeps 不注入 `verifyAudioMaxWindowBytes` → runner getter 返回 null → 默认 192；daemon 测试里若通过 `findAudioOffset` 注入检查预算？grep 无预算相关断言。**确认无需改 daemonV2 测试，但实施时以实际跑测为准。**

### 第 3 轮评审（收敛确认）

1. **[P2] 回归验证路径**：线上 373 条 unverifiable 处于 7 天冷却（12-27 后自然到期）；为即时验证，部署后从 DB 删除 1–2 条 4K（估算 128–192MiB 档，如 item 709）的 `subtitle_verify` 行让 sweep 立即重检，观察日志出现 `window@…`（不再 `skipped`）与库写入结果；该操作只动派生校验记录，重算即可恢复。**已列 tasks workflow。**
2. **[P2] 不加 115 deployment env**：默认值即生效；`02-deployment.yaml` 不改 env（只改镜像 tag 0.2.6）——若把 `VERIFY_AUDIO_MAX_WINDOW_MB` 写上，将来改默认值会被部署 env 钉死。**已写入 D5。**
3. **[P3] 变量命名**：`VERIFY_AUDIO_MAX_WINDOW_MB`（单位写在名字里）；常量 `VERIFY_AUDIO_MAX_WINDOW_MB_ENV`；解析函数 `audioMaxWindowBytesFromEnv`。**定稿。**
4. **结论**：无阻塞项；改动集中在 4 个源文件 + 2 个测试文件 + 3 处文档 + openspec，可进入实施。

---

**评审状态**：3 轮完成，0 阻塞；按 `tasks.md` 实施。

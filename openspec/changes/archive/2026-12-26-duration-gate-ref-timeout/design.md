# 设计：冷读等待预算（#35 回归修复 2）

## 根因

`embeddedReference.ts` 的 `timeout = opts?.timeoutMs ?? 12_000`、`maxTracks = opts?.maxTracks ?? 6`。
115 Pod 实测冷读 E03 抽取需 44 秒、E04 ffprobe 区间 34.5 秒（热缓存 2.9 秒）→ 12 秒超时 → `available:false` →
E03/E05 被旧门槛拒装。`probeEmbeddedSubtitles`（ffprobe 列轨）本身很快，保持其默认 15 秒不变（只给 ffmpeg 提高等待）。

## 方案

- `embeddedReference.ts`：`timeout` 默认 12_000 → **90_000**；`maxTracks` 默认 6 → **3**。更新头注释与 opts 注释。
- 不改调用方、不改判定口径、不改返回契约。
- 规格：`subtitle-install` 新增 ADDED 要求「内嵌对白参照探测的等待预算」。

## 评审记录

### 第 1 轮

1. **[P1] 90 秒是否太长会拖死 worker** — 权衡：冷读实测 44 秒，90 秒留 ~2x 余量；只有「候选明显偏短」才会进入探测，
   每集最多一次；正常安装零开销。最多 3 条对白轨 → 单次安装最坏 270 秒，但现实几乎都是 1 条。
2. **[P1] ffprobe 的 15 秒默认会不会被误伤** — 核实：调用 `probeEmbeddedSubtitles` 时传的是未定义的 `opts.timeoutMs`，
   仍用它的默认 15 秒（ffprobe 只读头部，毫秒级），不受影响。
3. **[P2] 超时后行为不变** — 保持 `available:false` → 旧门槛拒装，不产生「放行错版」风险。

### 第 2 轮

1. **[P1] 多对白轨时 3 条上限的副作用** — 只用前 3 条的对白末句取 min；若有第 4 条对白轨且更早结束没被看到，
   会以更晚的 min 判定 → 更保守（更可能拒装，不会误放行）。可接受。
2. **[P2] 测试要验证预算真的传给 execFile** — fake exec 捕获 options.timeout；默认 90000、自定义 1234 透传；
   4 条对白轨只调用前 3 条。

### 第 3 轮

1. **[P2] 规格 strict 校验** — 新 requirement 文本控制在 500 字符内。
2. **[P2] 回归路径** — v0.2.12 部署后重取 E03/E05；E02 因挂载层 rename 偶发失败（日志成功但文件被清），一并重取；
   E04/E06/E07 逐集取。每次取件后等 task 完成后（轮询状态，不并发）。

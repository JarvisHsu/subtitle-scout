# 设计：错版门槛用内嵌字幕核对（#35）

## 根因

`src/agent/findSubtitleWorker.tools.ts` 的 `install_subtitle`（#26 加的门）：候选 `lastCueSec` 与 `durationSec`
差 `shortfallSec > max(60, dur×2%)` 就拒装。它假设「好字幕一定写到片尾」，但剧集/电影片尾常有几分钟没有对白
（音乐/演职员表）。VisionQuest E01 被拒候选末句 2907.9s、内嵌英文字幕末句 2907.9s（分秒不差）、片长 3201s：
候选是对的，只是片尾 293 秒没台词。E02 同样（2419.9s == 2419.9s，片长 2706s）。

## 方案

### 1. 新模块 `src/files/embeddedReference.ts`

```ts
export interface EmbeddedLastCueResult {
  available: boolean          // false = 不可用（无文本轨/全图片轨/探测失败）→ 调用方退回旧门槛
  lastCueSec: number | null   // true 时：fromSec 之后仍存在的最晚 cue 结束秒；null = 之后没有任何 cue
}

export async function probeEmbeddedLastCueSec(
  videoPath: string,
  fromSec: number,
  opts?: { ffmpegPath?; ffprobePath?; timeoutMs?; execFileImpl?; importFfprobeStatic?; maxTracks? }
): Promise<EmbeddedLastCueResult>
```

- 轨道清单：复用 `streamProbe.probeEmbeddedSubtitles`（ffprobe `-show_streams -select_streams s`）。返回 `null` → `{available:false}`；
  `[]` 或全部 `isImageBased`（PGS/DVD 图形字幕）→ `{available:false}`（无可用文本参照）。
- 文本轨（按 ffprobe 数组下标即 ffmpeg `0:s:<idx>`）：最多 `maxTracks=6` 条，逐条跑
  `ffmpeg -nostdin -v error -ss <fromSec> -copyts -i <video> -map 0:s:<idx> -f srt pipe:1`，超时 12s/轨，buffer 8MB。
  - `-copyts` 必须带：不带的话 `-ss` 后时间戳从 0 重新计，最后一句会被读成「很短」，导致比对错乱。
  - 空输出（exit 0）= 该轨在 `fromSec` 之后没有 cue → 记 `null`（不抬高最大值）。
  - 进程报错/超时/输出非空但解析不出时间 → 该轨未知 → 整体 `{available:false}`（保守，回退旧门槛拒装）。
- SRT 时间解析：`HH:MM:SS[,.]mmm --> HH:MM:SS[,.]mmm`，取 end 最大值（秒，保留 1 位小数）。

### 2. `install_subtitle`（`findSubtitleWorker.tools.ts`）

- `InstallSubtitleDeps` 增加可选注入 `probeEmbeddedEnd?: (videoPath, fromSec) => Promise<EmbeddedLastCueResult>`；
  默认实现 = `probeEmbeddedLastCueSec`（生产走真实 ffprobe/ffmpeg；单测用桩，避免 spawn）。
- 只在 `shortfallSec > max(60, dur×2%)` 时（即将拒装）才调用，`fromSec = max(0, lastCueSec - 60)`：
  - `ref.available && (ref.lastCueSec === null || ref.lastCueSec - lastCueSec <= 60)` → 放行：
    `facts = {...facts, embeddedLastCueSec: ref.lastCueSec}`，装盘成功后日志：
    `[subtitle-install] duration fact ACCEPT: <file> lastCue=… duration=… shortfall=… embeddedRef=…`；
  - 否则拒装（含旧 error 文案；参考可用且比候选晚时追加 `; embedded subtitle continues to Xs`），日志带 `embeddedRef=unavailable` 或参考末句。
- 阈值内 / 缺时长 / 读不出 cue / 正常安装：**完全不调用探针**，`facts` 形状与原来一致。

### 3. 文档

- `README.md` 第 17 行（宁可没有也不装错）补半句：片尾本来没有对白的会用内嵌字幕核对后放行。
- `docs/manual.md` 第 33 行同步。

## 测试计划

- `src/files/embeddedReference.test.ts`（新）：fake execFileImpl 模拟 ffprobe JSON 与 ffmpeg srt：
  多轨取最大、跳过图片轨、全图片轨→available false、ffprobe 失败→false、某轨 ffmpeg 失败→false、
  空输出→available true/lastCueSec null、逗号/点毫秒解析。
- `src/agent/findSubtitleWorker.tools.test.ts`：mkTool 默认注入 `available:false` 桩；新增
  「片尾无对白放行 + facts.embeddedLastCueSec」「内嵌继续→拒装」「available true 且无 cue→放行」；
  正常覆盖用例加探针未被调用的断言。

## 评审记录

### 第 1 轮

1. **[P1] 只取一条内嵌轨会被 forced 轨骗过（forced 结束早，会放行真正短一截的候选）** — 采纳：遍历全部非图片文本轨取最晚结束时间；
   只有所有可用参考都比候选晚 ≤60s 才放行。
2. **[P1] `-ss` 不配 `-copyts` 时间戳会从 0 重算，末句被读成几分钟** — 采纳：命令固定 `-ss … -copyts`；
   115 实测 E01（fromSec 2700）输出 `00:48:06–00:48:27,917` 绝对时间，与内嵌末句一致。
3. **[P1] 探测失败/超时不能当成「没有对白」** — 采纳：区分 `available:false`（失败/无文本轨）与 `lastCueSec:null`
   （读了、确认 fromSec 之后无 cue）；前者回退旧门槛拒装。
4. **[P2] 性能：不能每次装盘都去解内嵌字幕** — 采纳：仅在 shortfall 超阈值时探测；每轨 12s 超时、最多 6 轨；
   正常安装零开销。
5. **[P2] 视频路径要用 target 的 outDir+videoFilename（同同语言门），不是 staged 文件** — 采纳。
6. **[P2] 放行也要留痕** — 采纳：`facts.embeddedLastCueSec` + 成功日志 `ACCEPT`；拒绝日志带参考信息。

### 第 2 轮

1. **[P1] 参考容差不能用片长 2%（长片会放到 144s，真错版可能漏网）** — 采纳：参考容差固定 60 秒，与旧阈值独立。
2. **[P1] `fromSec` 取 `lastCueSec - 60` 的边界**：参考若恰好在候选末句附近结束，该 cue 落在 fromSec 之后可见；
   若参考更早结束则 fromSec 之后无 cue → `lastCueSec:null` → 放行（参考比候选还短，没问题）。
3. **[P2] 多条文本轨里有的抽失败、有的成功** → 采纳：只要有任一文本轨探测失败即 `available:false`（未知→保守拒装）。
4. **[P2] SRT 解析兼容 `,` / `.` 毫秒、小时位数不限** — 采纳。
5. **[P2] `InstallSubtitleDeps` 可选注入，旧调用方/测试零改动** — 采纳。

### 第 3 轮

1. **[P2] 单测不能真的 spawn ffmpeg** — 采纳：`mkTool` 默认注桩 `available:false`；
   新模块用 `execFileImpl` 注入模拟；另给一个真实命令拼装断言（检查 `-copyts`、`0:s:<idx>`、`-ss` 参数）。
2. **[P2] 日志别打两行** — 采纳：放行时只在装盘成功后打一行 `ACCEPT`（替换原 `duration fact:` 行）；
   正常安装仍打原 `duration fact:` 行。
3. **[P2] 文档口径** — README 与 manual 各改一句；不改阈值说明。
4. **[P2] 线上回归方式** — 部署后用按需取件接口 `POST /api/v2/subtitle/fetch {workId:"tmdb:213375", season:1, episode:1}`
   单集验证（不触发整轮巡检，避免连带重搜上海滩 25 集）；通过后再逐集取 2–7。

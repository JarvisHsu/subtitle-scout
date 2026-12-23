# Design: 版本不对的字幕不装（install-duration-gate）

## Context

- 现在 `install_subtitle`（`src/agent/findSubtitleWorker.tools.ts`）在 **安装成功之后** 才算「字幕最后一句话的时间 vs 影片时长」：差得太多只往结果里塞一个 `warnings` 提醒，文件照样装进影片目录（v0.2.5 的 #22 D4）。
- 12 月 23 日《挽救计划》（第 720 条）实测：错版字幕最后一句话在 9073.1 秒，影片 9397 秒，短 324 秒；正确的那份到 9373.4 秒（只短 24 秒）。结果两份并排装进同一个目录。
- 判断所需的数据都已经有了：目标视频的 `duration_sec`（v0.2.5 起 `install_subtitle` 的 targets 带 `durationSec`），候选字幕解析用现成的 `inspectSubtitle()`（返回 `cueCount`、`lastCueMs`）。
- 阈值沿用 v0.2.5：`shortfallSec > Math.max(60, durationSec * 0.02)`（短 60 秒以上且超过片长 2%，两个条件都满足才算「短了一截」）。

## 目标 / 不做的事

**要做到**

- 装之前先判断；判定「短了一截」就 **不装**，告诉程序原因，让它换一份候选。
- 判断不了的（拿不到影片时长、字幕读不出内容）一律放行，避免误杀。
- 正常安装的结果照旧带 `facts`（字幕结束秒数、影片时长、差多少秒）和一行日志。
- README 里相关说明改成大白话。

**不做**

- 不改长短阈值，不改同语言查重、同名覆盖保护、路径检查。
- 不清理已经装好的旧字幕（这批已经手工处理，全库扫过没有别的重复字幕）。
- 不改校验（verify）那套逻辑。

## 设计决定

### D1：在真正写文件之前判断

- 把原来「装完后算 `facts`」那段挪到 `install()` 之前，直接读刚下载到临时目录的候选文件（`stagedPath`）——安装会把文件移走，所以必须在安装前读。
- 计算：`lastCueSec = round(lastCueMs / 100) / 10`，`shortfallSec = round((durationSec - lastCueSec) * 10) / 10`。
- 如果 `shortfallSec > Math.max(60, durationSec * 0.02)`：写一行 `[subtitle-install] duration fact REJECT: ...` 日志，然后返回
  `error: "refusing to install: subtitle looks like a wrong/incomplete version (ends at <lastCueSec>s, <shortfallSec>s short of video duration <durationSec>s) — pick another candidate"`。
  不写文件、不覆盖已有文件，返回里没有 `path`。
- 没超阈值：照常 `install()`；成功后返回 `{ path, facts }`（`facts = { lastCueSec, durationSec, shortfallSec }`）并写一行 `[subtitle-install] duration fact: ...`。
- `warnings` 字段去掉：超过阈值已经拒装，未超过也不需要提醒。

### D2：判断不了就放行

- `durationSec` 不是有限正数（为空/0）→ 不计算 `facts`，直接按原流程安装。
- `inspectSubtitle()` 返回 `cueCount === 0` 或 `lastCueMs == null`（空文件、读不出来、不是字幕）→ 同样不拦。
- 整个计算包在 `try/catch` 里：读字幕/解析出任何异常都当作「判断不了」，继续安装，绝不让附加检查把正常安装弄挂。

### D3：和其他检查的先后顺序

现有顺序保持不变：路径检查 → 同名文件已存在（H1 提示）→ 同语言已有字幕（v0.2.5 加的）→ **新增的时长检查** → `install()` 真正写文件。
这样同名/同语言这类明确冲突仍先报原有提示；时长检查不写盘，失败无副作用。

### D4：失败提示与日志

- 返回 `{ error: ... }`（没有 `path`），文案带三个数字，方便程序/人判断换多长的候选。
- 日志：拒绝 `[subtitle-install] duration fact REJECT: <file> lastCue=..s duration=..s shortfall=..s`；成功 `[subtitle-install] duration fact: <file> lastCue=..s duration=..s shortfall=..s`。

### D5：文档

- README「装盘幂等与覆盖确认」那条里，「时长覆盖度事实（短于片长过短时带 warning，不阻断）」改成大白话：「最后一句话比影片结尾早 60 秒以上且超过片长 2% 的字幕，安装前直接拒绝（避免装错版本）」。

## 风险与取舍

| 风险 | 说明 / 处理 |
|---|---|
| 有些正常字幕本来就不翻译片尾演职员表，可能短于 60 秒或 2%，会不会被误拒？ | 阈值「短 60 秒以上 **且** 超过片长 2%」已经容忍常见片尾：45 分钟剧集要短 60 秒才触发；2 小时电影要短 144 秒才触发。真短了也会打日志 `REJECT`，上线后看日志有没有正常字幕被拒；有就再调阈值（另开小改动）。按「错版不能用」的原则，宁可少一份也不装错版。 |
| 读文件/解析出错把正常安装搞挂 | 整个计算 try/catch，出错就当判断不了放行（D2） |
| 顺序变化导致旧提示消失 | 时长检查放在同名/同语言检查之后，旧提示都还在（D3） |
| 旧测试期望「照装 + warning」 | 本改动更新 3 条测试：短 324s 改期望拒装且不写盘；边界 61s 拒装、60s 放行；正常只断言 `facts`。 |

## 评审记录

### 第 1 轮评审

1. **要读对文件**：v0.2.5 的代码在装盘后读 `result.path`（因为原临时文件被移走）；改成装前判断就必须读 `stagedPath`。已写进 D1。
2. **拒装返回值不能带 `path`**：之前成功返回 `{ path, facts }`；拒装时若误带字段，调用方可能以为装好了。D1 明确只返回 `error`。
3. **旧测试会挂**：`findSubtitleWorker.tools.test.ts` 里「短 324s 照装带 warning」「61s 告警」「正常无 warning」三条要改；缺时长/无 cue 放行两条保留。已列 tasks。
4. **术语太多，README/issue 要通俗**：用户明确不喜欢满篇术语——README 与 issue 用「影片、字幕最后一句话、长了短了」这类说法，内部函数名/字段名只在必要处用反引号标出。已在 D5 与 issue #26 落地。

### 第 2 轮评审

1. **边界**：阈值是「严格大于」才拒：短 60 秒整放行、短 61 秒拒（视频 1000 秒、2%=20，取 60）。测试覆盖 60/61。
2. **缺时长/无 cue 是否误拒**：不拒也不写 `facts`，正常安装（与 v0.2.5 一致）。测试保留。
3. **`warnings` 字段去留**：去掉（拒装后不会再有「超过阈值但仍安装」这条路径）；成功返回只有 `path` + 可选 `facts`。测试里断言 `warnings` 不存在。
4. **日志是增益**：拒绝/成功各打一行（含三个数字），照排障时能直接搜 `duration fact`。

### 第 3 轮评审

1. **测试清单**：① 短 324s → error、无 `path`、目录里没有文件、error 文案含 9073.1/9397/323.9；② 正常短 5s → 成功、facts 正确、无 warnings；③ 边界 60s 成功 / 61s 拒；④ 缺时长或 cueCount=0 → 成功、无 facts。全部离线、不依赖外网。
2. **回归**：`tsc` + 相关测试 + 全量 vitest 对比 Windows 基线；CI 为准。
3. **发布与回归**：v0.2.7 部署 115；线上无错版可装，功能以单元/CI 覆盖 + 服务健康/启动日志正常为准；观察后续日志里 `duration fact REJECT` 是否只出现在真错版上。
4. **结论**：无阻塞，可按 tasks 实施。

---

**评审状态**：3 轮完成，0 阻塞。

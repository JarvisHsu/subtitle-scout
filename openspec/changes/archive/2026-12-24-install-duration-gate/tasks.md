# Tasks: install-duration-gate

## 1. 安装前判断（`src/agent/findSubtitleWorker.tools.ts`）

- [x] 1.1 把「读候选字幕 + 算 `facts`」挪到 `install()` 之前，读 `stagedPath`（不是 `result.path`）；算出 `lastCueSec` / `shortfallSec`。
- [x] 1.2 如果 `shortfallSec > Math.max(60, durationSec * 0.02)`：写 `[subtitle-install] duration fact REJECT: ...` 日志并 `return { error: 'refusing to install: subtitle looks like a wrong/incomplete version (ends at <lastCueSec>s, <shortfallSec>s short of video duration <durationSec>s) — pick another candidate' }`（不写盘、无 `path`）。
- [x] 1.3 未超阈值照常安装，成功后返回 `{ path, facts }` 并写 `[subtitle-install] duration fact: ...` 日志；去掉 `warnings` 字段。
- [x] 1.4 判断不了（`durationSec` 无效 / `cueCount===0` / `lastCueMs==null` / 异常）一律放行，不带 `facts`。验证：`npx tsc --noEmit`。

## 2. 测试（`src/agent/findSubtitleWorker.tools.test.ts`）

- [x] 2.1 原「短 324s 照装带 warning」改为：返回 error、无 `path`、目录里没有写文件、error 含 `9073.1` / `9397` / `323.9`。
- [x] 2.2 边界：视频 1000 秒、字幕到 940（短 60）→ 装成功；到 939（短 61）→ 拒装不写盘。
- [x] 2.3 正常覆盖（短 23.6 秒）→ 成功、`facts` 正确、无 `warnings`。
- [x] 2.4 缺 `durationSec` 或 cueCount=0 → 成功、无 `facts`、无 `warnings`。
- [x] 2.5 跑 `npx vitest run src/agent/findSubtitleWorker.tools.test.ts src/agent/findSubtitleWorker.test.ts`（2 条 symlink EPERM 是 Windows 既有，其余全过）。

## 3. 文档与归档

- [x] 3.1 README「装盘幂等与覆盖确认」改成通俗说法，并写明「最后一句话比影片结尾早 60 秒以上且超过片长 2% 的字幕，安装前直接拒绝」。
- [x] 3.2 本地全量 `npx vitest run` 对比 Windows 基线（改前 143 failed 左右）。
- [x] 3.3 `openspec validate install-duration-gate --strict` → `openspec archive install-duration-gate --yes`（delta 合入 `openspec/specs/subtitle-install/spec.md`）。

## Workflow follow-up

- 提交分支 `fix/install-duration-gate` → PR（`Closes #26`，用通俗中文写）→ CI 绿 → squash 合 main。
- tag `v0.2.7` + Release → 镜像构建 → 115 直拉 → `02-deployment.yaml` 只改镜像 tag → apply → Pod Running、health OK、启动无报错。
- 线上回归：查看启动/维护日志无异常；后续若出现 `duration fact REJECT` 日志核对是否确实是版本不对的字幕。issue #26 评论并关闭；ops README + memory 记一条。

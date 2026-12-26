# 设计：装盘落盘确认与重试（#42 / C6）

## 改动点

1. `src/agent/findSubtitleWorker.tools.ts`
   - 新常量 `INSTALL_CONFIRM_DELAYS_MS = [400, 1200]`、`INSTALL_MAX_ATTEMPTS = 2`。
   - 默认确认器：
     ```ts
     async function confirmInstallVisible(path: string): Promise<boolean> {
       for (const delay of INSTALL_CONFIRM_DELAYS_MS) {
         await new Promise(r => setTimeout(r, delay))
         try { if (statSync(path).size > 0) return true } catch { /* 尚未可见 */ }
       }
       return false
     }
     ```
   - `InstallSubtitleDeps` 增：
     - `confirmInstall?: (path: string) => Promise<boolean>`（默认 `confirmInstallVisible`）
     - `installFile?: (stagedPath: string, finalPath: string) => Promise<InstallResult | InstallConflict>`（默认 `install`）
     - `installAttempts?: number`（默认 2）
   - `install_subtitle` 装盘段改造：
     ```ts
     const retryPath = `${stagedPath}.retry`
     let installedPath: string | null = null
     try {
       for (let attempt = 1; attempt <= maxAttempts; attempt++) {
         if (attempt > 1) writeFileSync(retryPath, rawForFingerprint)
         const r = await installFile(attempt === 1 ? stagedPath : retryPath, finalPath)
         if ('conflict' in r) return 既有冲突 error
         if (await confirmInstall(r.path)) { installedPath = r.path; break }
         console.error(`[subtitle-install] install confirm failed (attempt ${attempt}/${maxAttempts}): ${finalPath}`)
       }
     } finally { try { if (existsSync(retryPath)) unlinkSync(retryPath) } catch {} }
     if (!installedPath) return { error: `installed subtitle is not visible at ${finalPath} after ${maxAttempts} attempts — refusing to report success` }
     ```
   - 后面指纹记账 / `facts` 日志 / 返回值改用 `installedPath`（而不是未确认的 `result.path`）。
   - 装入 import：`writeFileSync, statSync, existsSync, unlinkSync`。

2. 测试 `src/agent/findSubtitleWorker.tools.test.ts`
   - 夹具 `mkTool` 默认注入 `confirmInstall: async () => true`（老用例零延迟、零行为变化）。
   - 新增：首次不可见 + 重试可见：注入 `installFile`（第一次不写文件只返回 `{path}`；第二次写文件返回 `{path}`）与 `confirmInstall: p => existsSync(p)` → 返回 path。断言两次调用、`.retry` 清理。
   - 新增：两次不可见 → 返回 error 匹配 `not visible` + `after 2 attempts`，目标目录无文件，指纹表为空。
   - 新增：首次可见 → `installFile` 只调一次（正常不重试）。
   - 保留既有 H1 冲突用例（默认 `confirmInstall` 即时 true，不影响冲突在第一次就返回）。

## 评审记录（3 轮）

**第 1 轮**
- 问题：rclone rename 成功时 VFS 缓存里 `existsSync` 立即为真；若只做一次同步 stat 等于「只看 VFS 缓存成功」。→ 默认确认器改为延迟 400ms 后再 stat（仍不可见则再等 1200ms 复查），给异步远端 MOVE 失败留出暴露时间；测试通过 `confirmInstall` 注入精确控制。
- 问题：首次失败后 `stagedPath` 已被 rename 移走（缓存文件也可能被清），直接重试没有源文件。→ 首次装盘前已有 `rawForFingerprint` 字节，重试前写入 `stagedPath + '.retry'` 再 `install`；`finally` 清理。
- 问题：重试遇到目标已存在（conflict）怎么办？→ 保持 H1 语义：返回冲突 error，不覆盖。

**第 2 轮**
- 问题：默认延迟会拖慢每份字幕装盘、也拖慢测试。→ 生产每份字幕最多 0.4s（正常首次可见即返回）；测试夹具注入即时确认器，零额外耗时。
- 问题：不可见重试会不会把「文件其实已存在只是 size=0」当失败？→ 视为不可见并重试；若第二次 `install` 见目标存在会返回 conflict → 如实冲突 error，不静默覆盖。
- 问题：确认失败后会不会污染 `installedFingerprints`？→ 只有 `installedPath` 确认成功后才写指纹、才打 facts 日志、才返回 path；失败路径提前 return error。

**第 3 轮**
- 问题：只能发现短时间内的远端 MOVE 失败，落盘后很久才消失的情况怎么办？→ 既有装盘后复核阶梯负责把 `covered` 回退为 NULL；#43 自动补漏负责到点自动重取。本次文档写清边界，不夸大覆盖。
- 问题：事实日志（duration fact）在重试时打几次？→ 只在最终确认成功时打一次，保持日志口径不变。
- 问题：重试次数/延迟是否可配？→ 次数可用 `installAttempts` 注入（测试「重试耗尽」用 2 次默认即可）；延迟用默认常量，避免新增无依据 env。

## 风险与边界

- 确认器只能观察本机挂载可见性（VFS 缓存）；若远端延迟数分钟才失败，本次确认仍可能通过，由复核阶梯 + 自动补漏兜底，不假装 100% 覆盖。
- 增加每份字幕约 0.4s 的确认等待；批量巡检一次处理多集时可接受。

import { readdirSync, type Dirent } from 'node:fs'
import { readdir as readdirAsync } from 'node:fs/promises'
import { join, extname } from 'node:path'
import { isJunkDirName } from '../core/mediaContext.js'

/**
 * B1: self-hosted periodic filesystem scan + diff detection.
 *
 * 清算波 R-6（A-F9/C-A4）：本模块曾经还导出一个 `makeSelfScan` 编排函数（walk → diff against
 * LibraryRepo.knownPaths() → recognize() whatever's new）+ 它的 SelfScanDeps/SelfScanResult
 * 类型——去 Jellyfin 化 T4 把它的唯一生产调用点（daemon.ts 的 B2 self-scan refresh-bridge）
 * 折叠进了 v2/ingest.ts 的统一 ingest 心跳（daemon.ts 头注释："机械 scan()...+ B2 self-scan
 * refresh-bridge 两条独立分支"已删除），production 自此零调用点，随死器官处决整体删除。
 * 本文件仍导出的 walkVideoFiles/isVideoFile（内部）/
 * SELF_SCAN_DEFAULT_INTERVAL_MS 是活体——v2/ingest.ts、v2/realignLibraryPort.ts、
 * v2/daemonV2.ts 仍在用同一份遍历实现（走盘）。至于那个心跳间隔常量：第 7 步 B 组删掉
 * v2/daemon.ts 与 cli/index.ts 的 ingestEveryMs 之后，它已无生产消费者——详见常量自身的
 * 注释（刻意保留的理由写在那里）。
 */

/**
 * No single exported "video extensions" constant exists in this codebase to reuse: the closest
 * thing is `VIDEO_EXT_RE` in src/files/libraryRealign.ts (mkv|mp4|avi|ts|m2ts), but it's a
 * private, unexported module-local const, and touching libraryRealign.ts is out of scope here.
 * scripts/live-recognize.ts hit the exact same gap and settled on a permissive superset (adds
 * wmv/flv/webm) as its own script-local const with the same reasoning; this list is duplicated
 * from there rather than imported, since live-recognize.ts's version isn't exported either (and
 * is itself explicitly a one-shot evidence script, not something a daemon module should depend
 * on). If a third place ever needs this list, that's the signal to finally extract a shared
 * exported constant — not before.
 */
const DEFAULT_VIDEO_EXTS = new Set(['mkv', 'mp4', 'avi', 'ts', 'm2ts', 'wmv', 'flv', 'webm'])

function isVideoFile(path: string): boolean {
  return DEFAULT_VIDEO_EXTS.has(extname(path).slice(1).toLowerCase())
}

/**
 * Default recursive walker: plain node:fs, no dependency. Same "skip and warn on unreadable
 * subtree rather than abort the whole pass" behavior as scripts/live-recognize.ts's walk(), plus
 * the isJunkDirName exclusion that script doesn't need (a one-shot evidence run over an
 * operator-chosen root doesn't loop back over its own daemon-created staging/build dirs forever;
 * a recurring self-scan tick would, without this).
 *
 * 2026-09-16 整合：垃圾目录判据原先在本文件内私有（isJunkDir），现已提到 core/mediaContext.ts
 * 的 isJunkDirName —— stagingSandbox 的 findStagingHusks 需要同一个剪枝谓词，而它对
 * `daemon/` 有依赖禁忌（见 patches §0 分层实测）。判据逐字等价，本文件不再保留副本。
 *
 * Exported (去 Jellyfin 化 P3, design §P3) so v2/ingest.ts's `makeIngestPass` and
 * v2/realignLibraryPort.ts can reuse the exact same walk — one filesystem-walking implementation,
 * not two quietly drifting apart. (清算波 R-6/A-F9: this module's own `makeSelfScan` wrapper that
 * used to default to this walker has since been retired — see the file header comment.)
 */
export function walkVideoFiles(root: string): string[] {
  const out: string[] = []
  walk(root, out)
  return out
}

function walk(dir: string, out: string[]): void {
  let entries: Dirent[]
  try {
    entries = readdirSync(dir, { withFileTypes: true })
  } catch (e) {
    console.error(`self-scan: skip unreadable path ${dir}: ${e instanceof Error ? e.message : String(e)}`)
    return
  }
  for (const entry of entries) {
    if (isJunkDirName(entry.name)) continue
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      walk(full, out)
    } else if (entry.isFile() && isVideoFile(full)) {
      out.push(full)
    }
  }
}

/** 并发读目录数上限。取 8 的理由：
 *  · 云盘（夸克 FUSE/WebDAV）上每次 readdir 都是一次网络往返，串行会把「1092 个文件」放大成
 *    十几分钟——这正是 R3 要修的现象；并行能显著压缩墙钟。
 *  · 但也不能无限：远端通常按连接数限流，开太多会互相拖慢甚至触发 429。
 *    8 是本仓其它并发点（提字幕的 down_concurrency=3、缩略图 concurrency=16）之间的折中。 */
export const WALK_CONCURRENCY = 8

/**
 * **异步版**走盘（R3，2026-12-08）。与 `walkVideoFiles` 逐字等价的遍历语义
 * （同样的垃圾目录剪枝、同样的扩展名过滤、同样的"不可读子树跳过而不中断整轮"），
 * 唯一的区别是它把 `readdirSync` 换成了 `readdir`，**不再阻塞事件循环**。
 *
 * ## 为什么必须要有它（实测事故）
 *
 * 生产媒体挂在夸克 FUSE 上，`readdirSync` 一次约 20~500ms。同步递归走 1092 个文件时，
 * Node 单线程被彻底占住：**dashboard 不响应 HTTP（curl 返回 000）、日志一行不打**，
 * 一次扫描实测 >10 分钟。2026-12-08 修好挂载后的首轮扫描就是这样，用户界面上看起来
 * "服务挂了"，其实只是被同步 I/O 卡住。
 *
 * 遍历期间 stdout 的 `self-scan: skip unreadable path` 与同步版保持同一措辞——
 * 下游排障脚本按这行文本找不可读子树，换措辞等于让它们静默失效。
 */
export async function walkVideoFilesAsync(root: string, concurrency = WALK_CONCURRENCY): Promise<string[]> {
  const out: string[] = []
  const dirs: string[] = [root]
  let inFlight = 0
  let settled = false

  return new Promise<string[]>((resolve) => {
    const pump = (): void => {
      if (settled) return
      if (dirs.length === 0 && inFlight === 0) {
        settled = true
        resolve(out)
        return
      }
      while (inFlight < concurrency && dirs.length > 0) {
        const dir = dirs.shift() as string
        inFlight++
        readdirAsync(dir, { withFileTypes: true })
          .then((entries) => {
            for (const entry of entries) {
              if (isJunkDirName(entry.name)) continue
              const full = join(dir, entry.name)
              if (entry.isDirectory()) {
                dirs.push(full)
              } else if (entry.isFile() && isVideoFile(full)) {
                out.push(full)
              }
            }
          })
          .catch((e: unknown) => {
            console.error(
              `self-scan: skip unreadable path ${dir}: ${e instanceof Error ? e.message : String(e)}`,
            )
          })
          .finally(() => {
            inFlight--
            pump()
          })
      }
    }
    pump()
  })
}

/**
 * One source of truth for the ingest heartbeat interval (SCAN_INTERVAL_MS env + settings
 * scan_interval_ms). Picking the default here — rather than leaving it to whichever call site
 * first needs a number — means any future caller imports the same constant instead of two
 * modules quietly drifting apart.
 *
 * 第 7 步 B 组：原注释说它与 `DaemonDeps.reconcileEveryMs in src/v2/daemon.ts` 同形——那个
 * 文件与类型已整体删除，且 cli/index.ts 侧唯一消费它的 `ingestEveryMs` 字段随同一批清理
 * 消失（daemonV2 走的是自己的 INSPECT_INTERVAL_MS 日巡检时间门，不读这个常量）。
 * 本常量今天的真实消费者只剩 daemon/selfScan.test.ts 的那条值断言——**刻意保留不删**：
 * 它是 15 分钟这个数字的单一真相点，spec 的 scan_interval_ms 设置键仍以它为默认语义
 * （dashboard 的 apiV2 settings 白名单里 scan_interval_ms 仍可写），删掉等于让那个键失去
 * 文档化的默认值。属于"旧 ingest 心跳整体退役"决策的范围，本组只报告、不动手。
 */
export const SELF_SCAN_DEFAULT_INTERVAL_MS = 15 * 60_000

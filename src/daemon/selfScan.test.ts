import { describe, it, expect } from 'vitest'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { walkVideoFiles, walkVideoFilesAsync, SELF_SCAN_DEFAULT_INTERVAL_MS } from './selfScan.js'

describe('SELF_SCAN_DEFAULT_INTERVAL_MS', () => {
  // 第 7 步 B 组：本常量**已无生产消费者**（v2/daemon.ts 与 cli/index.ts 的 ingestEveryMs 一并
  // 删除），故用例名不再宣称它是"某处接线所依据的唯一真相"——那句话此前与 selfScan.ts 模块
  // 头注释里"已无生产消费者"的交代互相矛盾。现在只钉住数值本身（刻意保留的理由见常量注释）。
  it('is 15 minutes — the value itself (no production consumer since step 7 group B; kept deliberately, see the constant\'s own comment)', () => {
    expect(SELF_SCAN_DEFAULT_INTERVAL_MS).toBe(15 * 60_000)
  })
})

// 清算波 R-6（A-F9/C-A4）：makeSelfScan（B1 的整个 walk→diff→recognize 编排，含它的
// SelfScanDeps/SelfScanResult 类型）已随死器官处决——production 唯一调用点（B2 self-scan
// refresh-bridge）早已折叠进 v2/ingest.ts 的统一 ingest 心跳。这个 describe 块原先借
// makeSelfScan(...).tick() 间接验证 walkVideoFiles 的真实文件系统行为（递归、扩展名过滤、
// 排除 dot-dir/@ 前缀目录）——这是 walkVideoFiles 唯一未被 mock 掉、真正走硬盘的测试点
// （v2/ingest.test.ts、v2/realignLibraryPort.test.ts 里的同名 listVideoFiles 全部是注入的
// mock）。walkVideoFiles 本身仍是活体（v2/ingest.ts、v2/realignLibraryPort.ts 直接消费），
// 迁到直接调用它本身，不再经过已死的 makeSelfScan 包装层。
describe('walkVideoFiles (real fs walk)', () => {
  it('recurses into real directories, filters by video extension, and excludes dot-dirs', () => {
    const root = mkdtempSync(join(tmpdir(), 'selfscan-'))

    // Plain video file at top level
    writeFileSync(join(root, 'movie.mkv'), '')
    // Non-video file — must be filtered out
    writeFileSync(join(root, 'notes.txt'), '')

    // Nested video file — recursion must reach it
    mkdirSync(join(root, 'Show', 'Season 01'), { recursive: true })
    writeFileSync(join(root, 'Show', 'Season 01', 'ep1.mp4'), '')

    // Dot-dir (daemon's own staging/build dirs, or any other hidden dir) must be excluded
    // entirely — including video-looking files inside it.
    mkdirSync(join(root, '.subtitle-staging', 'job1'), { recursive: true })
    writeFileSync(join(root, '.subtitle-staging', 'job1', 'ghost.mkv'), '')

    // '@eaDir'-style NAS junk dirs must also be excluded.
    mkdirSync(join(root, '@eaDir'), { recursive: true })
    writeFileSync(join(root, '@eaDir', 'thumb.mkv'), '')

    const paths = walkVideoFiles(root).sort()

    expect(paths).toEqual([join(root, 'Show', 'Season 01', 'ep1.mp4'), join(root, 'movie.mkv')].sort())
  })
})

// R3（2026-12-08）：异步走盘必须与同步版**逐字等价**。
// 动机是实测事故：生产媒体挂在夸克 FUSE 上，readdirSync 一次 20~500ms，同步遍历 1092 个文件
// 会把 Node 事件循环占死十几分钟——期间 dashboard 返回 000、日志一行不打。异步版换上之后
// 遍历语义不能有任何漂移（剪枝/过滤/不可读子树跳过），否则"扫到的文件集合"会悄悄变化，
// 而差集删除逻辑依赖这个集合的准确性（R8 的"一次删光全库"防线）。
describe('walkVideoFilesAsync (R3：不阻塞事件循环，语义与同步版等价)', () => {
  const buildTree = (): string => {
    const root = mkdtempSync(join(tmpdir(), 'selfscan-async-'))
    writeFileSync(join(root, 'movie.mkv'), '')
    writeFileSync(join(root, 'notes.txt'), '')
    mkdirSync(join(root, 'Show', 'Season 01'), { recursive: true })
    writeFileSync(join(root, 'Show', 'Season 01', 'ep1.mp4'), '')
    mkdirSync(join(root, '.subtitle-staging', 'job1'), { recursive: true })
    writeFileSync(join(root, '.subtitle-staging', 'job1', 'ghost.mkv'), '')
    mkdirSync(join(root, '@eaDir'), { recursive: true })
    writeFileSync(join(root, '@eaDir', 'thumb.mkv'), '')
    return root
  }

  it('与同步版返回完全相同的集合（递归 / 扩展名过滤 / 垃圾目录剪枝）', async () => {
    const root = buildTree()
    const sync = walkVideoFiles(root).sort()
    const async_ = (await walkVideoFilesAsync(root)).sort()
    expect(async_).toEqual(sync)
    expect(async_).toEqual(
      [join(root, 'Show', 'Season 01', 'ep1.mp4'), join(root, 'movie.mkv')].sort(),
    )
  })

  it('并发度可注入，且不同并发度结果一致（顺序无关）', async () => {
    const root = buildTree()
    const a = (await walkVideoFilesAsync(root, 1)).sort()
    const b = (await walkVideoFilesAsync(root, 32)).sort()
    expect(a).toEqual(b)
  })

  it('根目录不可读 → 返回空数组而不抛（与同步版同口径：跳过不中断）', async () => {
    const missing = join(tmpdir(), 'selfscan-async-does-not-exist-12345')
    await expect(walkVideoFilesAsync(missing)).resolves.toEqual([])
  })

  it('空目录 → 空数组，且会正常 settle（不会挂住）', async () => {
    const root = mkdtempSync(join(tmpdir(), 'selfscan-async-empty-'))
    await expect(walkVideoFilesAsync(root)).resolves.toEqual([])
  })
})

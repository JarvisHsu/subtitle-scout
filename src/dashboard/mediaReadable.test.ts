import { describe, it, expect } from 'vitest'
import { aggregateMediaReadable, computeMediaReadable, buildRootHealth, buildReadinessHint } from './server.js'

/** R6（2026-12-08）：媒体可读性聚合判据。
 *
 * 动机是 INC-5：夸克 cookie 过期后挂载变空，扫描 0 个文件、字幕全线停摆 **9 天**，
 * 而容器 healthcheck 探的是 `/api/v2/auth/status`（进程活着就 200）⇒ 全程显示 healthy。
 * 这个聚合函数是 `/api/v2/ready` 的判据，职责就一条：把 `roots[]` 的三态折成
 * "能不能读媒体"的布尔三态，供健康检查消费。
 *
 * 最要紧的一条纪律：**null（不知道）绝不许折成 true**，否则本函数要防的那句假话原地复活。
 */
describe('aggregateMediaReadable（R6：媒体可读性三态聚合）', () => {
  const ok = (path: string): { path: string; ok: boolean | null; lastError: string | null; lastCheckedAt: number | null } =>
    ({ path, ok: true, lastError: null, lastCheckedAt: 1 })
  const bad = (path: string): { path: string; ok: boolean | null; lastError: string | null; lastCheckedAt: number | null } =>
    ({ path, ok: false, lastError: 'suspected mount failure', lastCheckedAt: 1 })
  const unknown = (path: string): { path: string; ok: boolean | null; lastError: string | null; lastCheckedAt: number | null } =>
    ({ path, ok: null, lastError: null, lastCheckedAt: null })

  it('没有任何根 → null（用户还没配库，不是故障）', () => {
    expect(aggregateMediaReadable([])).toBeNull()
  })

  it('全部已知好 → true', () => {
    expect(aggregateMediaReadable([ok('/a'), ok('/b')])).toBe(true)
  })

  it('🔴 任意一个根已知坏 → false（INC-5 的形状：只有一个根读不了，另一个正常）', () => {
    expect(aggregateMediaReadable([ok('/a'), bad('/b')])).toBe(false)
  })

  it('🔴 有根未知、其余已知好 → null，不许折成 true', () => {
    expect(aggregateMediaReadable([ok('/a'), unknown('/b')])).toBeNull()
  })

  it('坏与未知并存 → false 优先（已知的坏是硬事实）', () => {
    expect(aggregateMediaReadable([unknown('/a'), bad('/b')])).toBe(false)
  })
})

describe('computeMediaReadable（从 media_roots 行直算）', () => {
  it('last_error 非空且判决新鲜 → false', () => {
    const now = 1_000_000
    const rows = [
      { path: '/a', last_error: null, last_checked_at: now - 1000 },
      { path: '/b', last_error: '扫出 0 个媒体文件，疑似挂载异常', last_checked_at: now - 1000 },
    ]
    expect(computeMediaReadable(rows, now)).toBe(false)
  })

  it('判决陈旧（超过 2 个巡检周期）→ null，因为"上一轮扫描的结论"已经不是当前结论', () => {
    const now = 10_000_000_000
    const rows = [{ path: '/a', last_error: 'boom', last_checked_at: 0 }]
    expect(computeMediaReadable(rows, now)).toBeNull()
  })

  it('与 buildRootHealth 同源：两者对同一批行给出一致的 per-root 判决', () => {
    const now = 1_000_000
    const rows = [{ path: '/a', last_error: null, last_checked_at: now - 1 }]
    expect(buildRootHealth(rows, now)[0].ok).toBe(true)
    expect(computeMediaReadable(rows, now)).toBe(true)
  })
})

describe('G-26: ready 503 must carry an actionable human-readable hint', () => {
  it('ENOTCONN -> says mount is disconnected and watchdog will fix it', () => {
    const h = buildReadinessHint([{ path: '/mnt/quark/a', lastError: 'read error ENOTCONN' }])
    expect(h).toContain('mount-watchdog')
  })
  it('401/cookie -> points at upstream session/credentials', () => {
    const h = buildReadinessHint([{ path: '/mnt/quark', lastError: 'WebDAV 401 Unauthorized' }])
    expect(h).toContain('cookie')
  })
  it('UNKNOWN error -> passes through verbatim, never invents a cause', () => {
    const raw = 'some totally unknown failure'
    expect(buildReadinessHint([{ path: '/mnt/quark', lastError: raw }])).toBe(raw)
  })
  it('no failing roots -> null', () => {
    expect(buildReadinessHint([])).toBeNull()
  })
})
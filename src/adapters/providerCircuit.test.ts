import { describe, it, expect } from 'vitest'
import { ProviderCircuit, runSearch, type FetchAdapter } from './fetchLib.js'
import type { SubtitleCandidate } from '../core/schemas.js'

/** R9（2026-12-09）：轮内片源熔断。
 *
 * 生产实测：一轮字幕工作里同一个死片源会被逐条重复调用——每个作品、每一集都重新试一次，
 * 实测白烧约 35% 的搜索预算。这些用例钉住四条判据：
 *   ① 连续失败到阈值才熔断（一次抖动不算死）；
 *   ② 熔断后再 `runSearch` 根本不调用该适配器（省掉的是真实网络/付费调用）；
 *   ③ 一次成功就清零（源活过来了就该立刻恢复）；
 *   ④ 全部片源都被熔断时抛的错误文案必须能区分"没配"与"这轮全熔断"。
 */
const cand = (id: string): SubtitleCandidate => ({ provider: 'x', providerId: id } as unknown as SubtitleCandidate)

const failing = (name: string, counter: { n: number }): FetchAdapter => ({
  name,
  enabled: () => true,
  search: async () => { counter.n++; throw new Error('boom') },
  resolve: async () => { throw new Error('unused') },
}) as unknown as FetchAdapter

const ok = (name: string, counter: { n: number }): FetchAdapter => ({
  name,
  enabled: () => true,
  search: async () => { counter.n++; return [cand(name + '-1')] },
  resolve: async () => { throw new Error('unused') },
}) as unknown as FetchAdapter

describe('ProviderCircuit（R9 轮内熔断）', () => {
  it('连续失败到阈值才熔断', () => {
    const c = new ProviderCircuit(3)
    expect(c.noteFailure('a')).toBe(false)
    expect(c.noteFailure('a')).toBe(false)
    expect(c.noteFailure('a')).toBe(true)     // 第 3 次把它熔断，且只在这一次返回 true
    expect(c.isOpen('a')).toBe(true)
    expect(c.noteFailure('a')).toBe(false)    // 已熔断，不重复报
  })

  it('一次成功就清零（源活过来立刻恢复）', () => {
    const c = new ProviderCircuit(2)
    c.noteFailure('a')
    c.noteSuccess('a')
    expect(c.isOpen('a')).toBe(false)
    expect(c.noteFailure('a')).toBe(false)    // 重新从 1 计，不该立刻熔断
  })
})

describe('runSearch + ProviderCircuit（R9）', () => {
  it('🔴 熔断后不再调用该片源：3 次失败后第 4 次搜索只调另一个源', async () => {
    const bad = { n: 0 }
    const good = { n: 0 }
    const circuit = new ProviderCircuit(3)
    const adapters = [failing('dead', bad), ok('alive', good)]

    for (let i = 0; i < 3; i++) await runSearch({ queries: ['q'] } as never, adapters, () => {}, {}, circuit)
    expect(bad.n).toBe(3)
    expect(circuit.isOpen('dead')).toBe(true)

    await runSearch({ queries: ['q'] } as never, adapters, () => {}, {}, circuit)
    expect(bad.n, '🔴 第 4 次不许再碰死片源').toBe(3)
    expect(good.n).toBe(4)
  })

  it('不传 circuit 时行为与改造前完全一致（向后兼容）', async () => {
    const bad = { n: 0 }
    const good = { n: 0 }
    const adapters = [failing('dead', bad), ok('alive', good)]
    for (let i = 0; i < 5; i++) await runSearch({ queries: ['q'] } as never, adapters, () => {})
    expect(bad.n, '没有 circuit 就该每次都试（既有调用点不受影响）').toBe(5)
    expect(good.n).toBe(5)
  })

  it('全部片源被熔断 → 错误文案区分"没配"与"本轮全熔断"', async () => {
    const circuit = new ProviderCircuit(1)
    const counter = { n: 0 }
    const adapters = [failing('dead', counter)]
    await expect(runSearch({ queries: ['q'] } as never, adapters, () => {}, {}, circuit))
      .rejects.toThrow(/all providers failed/)
    await expect(runSearch({ queries: ['q'] } as never, adapters, () => {}, {}, circuit))
      .rejects.toThrow(/open-circuit/)
  })

  it('熔断发生的那一刻会发一条 provider_error（可观测，不是静默跳过）', async () => {
    const circuit = new ProviderCircuit(1)
    const events: string[] = []
    const adapters = [failing('dead', { n: 0 }), ok('alive', { n: 0 })]
    await runSearch({ queries: ['q'] } as never, adapters, (e) => events.push(JSON.stringify(e)), {}, circuit)
    expect(events.some((e) => e.includes('open-circuit'))).toBe(true)
  })
})

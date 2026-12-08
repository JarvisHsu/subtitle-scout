import { describe, it, expect, beforeEach, afterEach } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AssrtClient, AssrtApiError, ASSRT_TOKEN_INVALID } from './assrt.js'

/** 生产默认限速是 5 次/分钟（两次调用要等 ~12s），会把用例拖到 vitest 10s 超时。
 *  熔断逻辑与限速无关，这里注入零延迟 limiter，让"发没发请求"这个判据变快、变准。 */
const FAST_LIMITER = { wait: async (): Promise<void> => {} } as unknown as ConstructorParameters<
  typeof AssrtClient
>[0]['limiter']

/** R8（2026-12-09）：ASSRT token 失效熔断。
 *
 * 生产实测：token 过期后 ASSRT 一直回 20001（invalid token），而调用方每找一个作品照样发一次
 * **付费** API 请求 —— 一轮里 52/52 次片源失败全是它。这不是瞬时故障，重试/换词/换作品都不会
 * 变好。本组用例钉住三件事：
 *   ① 见过 20001 之后，冷却期内**不再发网络请求**；
 *   ② 抛出的错误形状不变（上层 per-adapter catch / provider_error 通路不需要改）；
 *   ③ 冷却到期后会自动再试一次（换 token 不必重启进程）。
 */
describe('AssrtClient · R8 token 失效熔断', () => {
  let dir: string
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'assrt-r8-')) })
  afterEach(() => { rmSync(dir, { recursive: true, force: true }) })

  const jsonRes = (body: unknown) => ({ json: async () => body }) as unknown as Response

  it('🔴 见过 20001 后，冷却期内第二次调用不再发网络请求', async () => {
    let calls = 0
    const client = new AssrtClient({
      token: 'dead',
      cacheDir: dir,
      limiter: FAST_LIMITER,
      // 冷却设得足够长，确保第二次调用一定落在闸内
      tokenInvalidCooldownMs: 60_000,
      fetchImpl: (async () => { calls++; return jsonRes({ status: ASSRT_TOKEN_INVALID }) }) as unknown as typeof fetch,
    })

    await expect(client.search('x')).rejects.toBeInstanceOf(AssrtApiError)
    expect(calls, '第一次必须真的发出去（熔断是靠"撞上"打开的，不是凭猜）').toBe(1)

    await expect(client.search('y')).rejects.toBeInstanceOf(AssrtApiError)
    expect(calls, '🔴 熔断生效：第二次调用不许再发网络请求').toBe(1)
  })

  it('非 20001 的业务错误不触发熔断（不能把普通失败当凭据问题）', async () => {
    let calls = 0
    const client = new AssrtClient({
      token: 'ok',
      cacheDir: dir,
      limiter: FAST_LIMITER,
      fetchImpl: (async () => { calls++; return jsonRes({ status: 30000 }) }) as unknown as typeof fetch,
    })
    await expect(client.search('a')).rejects.toBeInstanceOf(AssrtApiError)
    await expect(client.search('b')).rejects.toBeInstanceOf(AssrtApiError)
    expect(calls, '两次都该真的发出去').toBe(2)
  })

  it('冷却到期后自动再试一次（换 token 不需要重启进程）', async () => {
    let calls = 0
    const client = new AssrtClient({
      token: 'dead',
      cacheDir: dir,
      limiter: FAST_LIMITER,
      tokenInvalidCooldownMs: 0,   // 立刻到期
      fetchImpl: (async () => { calls++; return jsonRes({ status: ASSRT_TOKEN_INVALID }) }) as unknown as typeof fetch,
    })
    await expect(client.search('a')).rejects.toBeInstanceOf(AssrtApiError)
    await expect(client.search('b')).rejects.toBeInstanceOf(AssrtApiError)
    expect(calls, '冷却=0 时每次都该真的发出去').toBe(2)
  })

  it('熔断期间也不读磁盘缓存（凭据失效时缓存只会给出过期答案）', async () => {
    let calls = 0
    const client = new AssrtClient({
      token: 'dead',
      cacheDir: dir,
      limiter: FAST_LIMITER,
      tokenInvalidCooldownMs: 60_000,
      fetchImpl: (async () => { calls++; return jsonRes({ status: ASSRT_TOKEN_INVALID }) }) as unknown as typeof fetch,
    })
    await expect(client.search('same')).rejects.toBeInstanceOf(AssrtApiError)
    // 同一参数再次调用：若走了缓存/网络都会另算一次；熔断下应直接抛且 calls 不变
    await expect(client.search('same')).rejects.toBeInstanceOf(AssrtApiError)
    expect(calls).toBe(1)
  })
})

import { candidateKey, type CandidateRef, type SubtitleCandidate } from '../core/schemas.js'

export interface FetchArgs {
  queries: string[]
  imdb?: string
  /** id 索引型源（SubDL tmdb_id）的精准检索通道——探偵ときたら实案（tmdb:262377）：film_name
   *  英文名反复 "can't find film" 而 tmdb_id 逐集命中。照 imdb 先例由 agent 显式传参（任务
   *  itemId 形如 tmdb:<id>，事实就在 agent 手里），不做 deps 自动注入。 */
  tmdb?: string
  year?: number
  season?: number
  episode?: number
  filename?: string
  languages?: string[]   // lowercase; adapters default ['zh-cn','zh-tw']
}
export type FetchEvent =
  /** droppedEntries：per-entry fail-soft 过滤丢弃的条目数（见 adapters/providers/assrt.ts /
   *  opensubtitles.ts 的 filterMalformedSubs / filterMalformedOsData）。可选——大多数 api_call
   *  没有触发过滤。MINOR-1 review finding：这个字段之前只停在 provider client 的 onApiCall
   *  回调形状上，从未声明到 FetchEvent，journal 消费方（cli/index.ts）读不到它。 */
  | { event: 'api_call'; provider: string; endpoint: string; status: number | null; durationMs: number; error?: string; droppedEntries?: number }
  /** code/resetAt：OpenSubtitles 配额耗尽契约（见 adapters/providers/opensubtitles.ts 的
   *  OsQuotaExhaustedError）。可选——大多数 provider_error 没有配额语义，只带 provider/message。 */
  | { event: 'provider_error'; provider: string; message: string; code?: string; resetAt?: string | null }
  /** 信息性事件，不是失败：本次调用成功了，只是响应体里带了值得留意的信号（如 OS 下载成功但
   *  remaining<=0，提前预警下一次调用会撞配额）。journal/dashboard 消费方必须把它当成功路径的
   *  旁注渲染，不能算作 provider_error——否则一次成功下载在日志里显示成一个错误步骤
   *  （review finding：journal honesty）。同样带可选 code/resetAt，形状与 provider_error 对齐。 */
  | { event: 'provider_notice'; provider: string; message: string; code?: string; resetAt?: string | null }

/** provider_error 事件 → 消费方（journal 等）载荷：把 code/resetAt 随 provider/message 一并转发，
 *  避免各消费方各自 duck-type 读取 FetchEvent 上的可选字段。 */
export function providerErrorFields(
  e: Extract<FetchEvent, { event: 'provider_error' }>,
): { provider: string; message: string; code?: string; resetAt?: string | null } {
  return { provider: e.provider, message: e.message, code: e.code, resetAt: e.resetAt }
}

/** provider_notice 事件 → 消费方载荷，字段规则同 providerErrorFields（见上）；
 *  单独声明是为了让调用方按 event 分支各自持有类型化的 Extract，不必手写 duck-typing。 */
export function providerNoticeFields(
  e: Extract<FetchEvent, { event: 'provider_notice' }>,
): { provider: string; message: string; code?: string; resetAt?: string | null } {
  return { provider: e.provider, message: e.message, code: e.code, resetAt: e.resetAt }
}

export interface FetchAdapter {
  name: string   // equals the ProviderName it emits
  enabled: (args: FetchArgs, env: NodeJS.ProcessEnv) => boolean
  search: (args: FetchArgs, emit: (e: FetchEvent) => void) => Promise<SubtitleCandidate[]>
  resolve: (ref: CandidateRef, emit: (e: FetchEvent) => void) => Promise<{ url: string; filename?: string; headers?: Record<string, string> }>
}

/** A4: historical per-provider default when the caller doesn't specify languages — matches
 *  FetchArgs.languages's own documented "adapters default ['zh-cn','zh-tw']" convention. Every
 *  dispatch path that reaches runSearch (historically: pipeline.ts → providerPort.ts →
 *  subtitle-fetch.ts subprocess — both pipeline.ts and providerPort.ts were deleted in the
 *  old-pipeline retirement; today: the v3 find-subtitle worker's search_source tool, whose
 *  `languages` param the MODEL decides whether to pass; the standalone `subtitle-fetch` CLI
 *  without --languages) can leave args.languages undefined. A language-gated adapter (assrt —
 *  see assrtAdapter.ts, a China-only source) must not silently drop out of an un-annotated
 *  search just because nobody happened to say "zh" out loud — used ONLY to compute which
 *  adapters are `enabled` below, so it never overrides an adapter's own internal default for the
 *  args its search() actually receives. */
const DEFAULT_ENABLED_CHECK_LANGUAGES = ['zh']

/** Round-robin merge of per-provider candidate arrays (one array per adapter, in `enabled` order).
 *  Replaces a naive concatenation that ordered the result set by adapter fan-out order
 *  (assrt→opensubtitles→zimuku→subhd), which let a high-volume provider bury a low-volume one past
 *  the agent's pagination window. The Rig 2026-07-20 regression: opensubtitles returned 50
 *  wrong-show results, pushing zimuku's single exact-match season pack (钻井.The.Rig.S01…TRUFFLE)
 *  to rank 66 — the find-subtitle worker (list_candidates offset 0 limit 50) never saw it and
 *  judged the season unavailable despite a legitimate pack existing. Interleaving surfaces every
 *  provider's TOP results in the first ranks. Pure reordering: drops nothing, every candidate stays
 *  reachable via pagination; NOT a relevance gate (north star #2 — deterministic checks never
 *  gatekeep "is this the right subtitle"; this only orders for visibility, and does not score match
 *  quality). Each provider's own internal ordering is preserved within its round-robin slot. */
export function interleaveByProvider(perProvider: SubtitleCandidate[][]): SubtitleCandidate[] {
  const out: SubtitleCandidate[] = []
  const maxLen = perProvider.reduce((m, a) => Math.max(m, a.length), 0)
  for (let i = 0; i < maxLen; i++) {
    for (const arr of perProvider) {
      if (i < arr.length) out.push(arr[i])
    }
  }
  return out
}

/**
 * R9（2026-12-09）：**轮内片源熔断**。
 *
 * 修的是什么（生产实测）：一轮字幕工作里同一个死片源会被**逐条重复调用**——每个作品、每一集
 * 都重新试一次，实测白烧掉约 **35%** 的搜索预算。与 R8 的区别：R8 是 ASSRT 凭证类错误的
 * **进程级**熔断（在 client 内部）；这里是**跨 provider 的通用轮内熔断**（在调度层），
 * 覆盖超时、DNS 失败、站点 5xx、限流等"这轮里不会自己好"的所有形态。
 *
 * 语义刻意保守：
 *  · 连续失败 `threshold` 次才熔断（默认 3）——单次抖动不算死；
 *  · 一次成功就清零（它活过来了）；
 *  · `isOpen` 只影响本轮（实例由调用方按"轮"创建，不跨轮复用）。
 *
 * 为什么不在这里加冷却时间：轮的边界由调用方决定，加时间门会让"下一轮"仍然跳过一个已经
 * 恢复的源。跨轮的记忆属于 R8 那一层（进程级），两层职责不重叠。
 */
export class ProviderCircuit {
  private fails = new Map<string, number>()
  private opened = new Set<string>()
  constructor(private readonly threshold = 3) {}

  /** 记一次失败；返回 true 表示**这一次把它熔断了**（调用方据此只打一条日志）。 */
  noteFailure(name: string): boolean {
    if (this.opened.has(name)) return false
    const n = (this.fails.get(name) ?? 0) + 1
    this.fails.set(name, n)
    if (n >= this.threshold) {
      this.opened.add(name)
      return true
    }
    return false
  }

  noteSuccess(name: string): void {
    this.fails.delete(name)
    this.opened.delete(name)
  }

  isOpen(name: string): boolean {
    return this.opened.has(name)
  }

  /** 本轮被熔断的片源名（排障/日志用）。 */
  openedNames(): string[] {
    return [...this.opened]
  }
}

export async function runSearch(
  args: FetchArgs, adapters: FetchAdapter[], emit: (e: FetchEvent) => void, env: NodeJS.ProcessEnv = process.env,
  circuit?: ProviderCircuit,
): Promise<SubtitleCandidate[]> {
  const gateArgs = args.languages?.length ? args : { ...args, languages: DEFAULT_ENABLED_CHECK_LANGUAGES }
  const enabled = adapters.filter(a => a.enabled(gateArgs, env) && !(circuit?.isOpen(a.name) ?? false))
  // 零 provider ≠ "诚实无结果"：配置缺失必须 fail-fast（CLI exit 1 → pipeline 'error'，不写负缓存）。
  // f0ab58b 删除了 assemble() 的 requireEnv 启动守卫后，这里是防"静默毒库"的唯一防线。
  //
  // R9：全部片源都被熔断也算"没 provider"——但错误文案要能区分"你压根没配"与"这轮里全被熔断了"，
  // 否则运维看到同一句话会去翻设置页，而问题在片源可用性。
  if (enabled.length === 0) {
    if (circuit && circuit.openedNames().length > 0) {
      throw new Error(
        `all providers open-circuit for this run: ${circuit.openedNames().join(', ')}`
        + ' — they failed repeatedly earlier in this run; next run will retry them',
      )
    }
    throw new Error('no providers configured — add an ASSRT or OpenSubtitles key, or enable Zimuku, in Settings')
  }
  const failures: { provider: string; message: string }[] = []
  const results = await Promise.all(enabled.map(a =>
    a.search(args, emit).then(r => {
      circuit?.noteSuccess(a.name)
      return r
    }).catch(e => {
      emit({ event: 'provider_error', provider: a.name, message: String(e) })
      failures.push({ provider: a.name, message: String(e) })
      if (circuit?.noteFailure(a.name)) {
        emit({
          event: 'provider_error',
          provider: a.name,
          message: `open-circuit after repeated failures in this run — skipping it for the rest of the run`,
        })
      }
      return [] as SubtitleCandidate[]
    })))
  // 全部启用的 provider 都失败 ≠ "确实没有字幕"：整体抛错（CLI exit 1 → pipeline 'error'，不写负缓存）。
  // 部分失败仍 fail-soft——活着的 provider 结果照常返回。
  if (failures.length === enabled.length) {
    throw new Error(`all providers failed: ${failures.map(f => `${f.provider}: ${f.message}`).join('; ')}`)
  }
  // Round-robin interleave (not results.flat() concatenation) so a low-volume provider's precise
  // result isn't buried past the agent's pagination window by a high-volume one — see
  // interleaveByProvider (The Rig 2026-07-20 regression). Dedup by candidateKey keeps first
  // occurrence, preserving the interleaved order; cross-provider keys never collide.
  const byKey = new Map<string, SubtitleCandidate>()
  for (const c of interleaveByProvider(results)) if (!byKey.has(candidateKey(c))) byKey.set(candidateKey(c), c)
  const merged = [...byKey.values()]
  // F2 日字源优先级:ja 搜索时把 jimaku(日字专门站)候选移到最前。真机实测 OS 也收 ja 且
  // 可能抢跑,其日字质量曾触发 critic held,而 jimaku 同集 installed——机械重排(不评对错),
  // 只影响展示/候选顺序,归属判断仍归 agent/质量闸(北极星#2)。
  if ((args.languages ?? []).some((l) => /^(ja|jpn|jp)([-_]|$)/i.test(l))) {
    return merged.sort((a, b) => (a.provider === 'jimaku' ? 0 : 1) - (b.provider === 'jimaku' ? 0 : 1))
  }
  return merged
}

export async function runResolve(
  ref: CandidateRef, adapters: FetchAdapter[], emit: (e: FetchEvent) => void = () => {},
): Promise<{ url: string; filename?: string; headers?: Record<string, string> }> {
  if (adapters.length === 0) {
    throw new Error('no providers configured — add an ASSRT or OpenSubtitles key, or enable Zimuku, in Settings')
  }
  const adapter = adapters.find(a => a.name === ref.provider)
  if (!adapter) throw new Error(`no adapter for provider ${ref.provider}`)
  return adapter.resolve(ref, emit)
}

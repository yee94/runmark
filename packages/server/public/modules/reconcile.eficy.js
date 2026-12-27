import { component, computed, signal, effect } from 'eficy'

const PanelGlass = globalThis.RunmarkGlass?.PanelGlass || (() => null)

const GlassButton = globalThis.RunmarkGlass?.RunmarkButton || 'button'

/**
 * 对账中心：把「账为什么对不上、要做什么」一页说清。
 *
 * 先给结论（status + hints），再给四个维度（覆盖率 / 失败 / 定价盲区 / 数据完整性）。
 * 补账按批手动触发，展开缺口即可只补当前这一批。
 */

const formatTokens = (value) => {
  const n = Number(value || 0)
  if (!n) return '0'
  if (n >= 1e9) return (n / 1e9).toFixed(2) + ' B'
  if (n >= 1e6) return (n / 1e6).toFixed(2) + ' M'
  if (n >= 1e3) return (n / 1e3).toFixed(1) + ' K'
  return String(n)
}

const formatMoney = (value) => {
  const n = Number(value || 0)
  if (!n) return '$0'
  if (n >= 1000) return '$' + n.toLocaleString(undefined, { maximumFractionDigits: 0 })
  return '$' + n.toFixed(2)
}

const STATUS_META = {
  ok: { label: '账已平', tone: 'ok' },
  pending: { label: '补账进行中', tone: 'pending' },
  attention: { label: '需要处理', tone: 'attention' },
}

export function createReconcilePage(ctx) {
  const { apiFetch } = ctx

  const report = signal(null)
  const loading = signal(true)
  const error = signal('')
  const actionMessage = signal('')
  const busy = signal(false)

  // 缺口下钻：按 kind 拉一页缺口会话，并可只补这一批
  const gapOpen = signal('')
  const gapRows = signal({ summary: [], matter: [] })
  const gapTotal = signal({ summary: 0, matter: 0 })
  const gapLoading = signal('')
  const skipExpanded = signal(false)
  let pollTimer = null

  const stopPolling = () => {
    if (pollTimer) { clearInterval(pollTimer); pollTimer = null }
  }

  const syncPolling = (data) => {
    const active = data && (
      data.status === 'pending'
      || Number(data.progress?.summary?.running || 0) > 0
      || Number(data.progress?.matter?.running || 0) > 0
    )
    if (active && !pollTimer) {
      pollTimer = setInterval(() => {
        if (typeof document !== 'undefined' && document.hidden) return
        if (typeof location !== 'undefined' && !String(location.hash || '').startsWith('#/reconcile')) {
          stopPolling()
          return
        }
        void load()
      }, 5000)
    } else if (!active) {
      stopPolling()
    }
  }

  const load = async () => {
    try {
      const res = await apiFetch('/v1/reconcile')
      if (!res.ok) throw new Error('加载失败 (' + res.status + ')')
      const data = await res.json()
      report.value = data
      error.value = ''
      syncPolling(data)
    } catch (err) {
      error.value = err?.message || String(err)
      stopPolling()
    } finally {
      loading.value = false
    }
  }

  // 一次性动作：批量重试 / 调并发。成功后重新拉报告，让界面立即反映变化。
  const runAction = async (label, fn) => {
    if (busy.value) return
    busy.value = true
    actionMessage.value = ''
    try {
      const message = await fn()
      actionMessage.value = label + '：' + message
      await load()
    } catch (err) {
      actionMessage.value = label + '失败：' + (err?.message || String(err))
    } finally {
      busy.value = false
    }
  }

  const toggleGap = async (kind) => {
    if (gapOpen.value === kind) { gapOpen.value = ''; return }
    gapOpen.value = kind
    if (gapRows.value[kind]?.length) return
    gapLoading.value = kind
    try {
      const res = await apiFetch('/v1/backfill/status?kind=' + kind + '&batch=' + (kind === 'matter' ? 6 : 10))
      const data = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(data.error || '请求失败')
      gapRows.value = { ...gapRows.value, [kind]: data.sessionIds || [] }
      gapTotal.value = { ...gapTotal.value, [kind]: Number(data.total || 0) }
    } catch (err) {
      actionMessage.value = '读取缺口失败：' + (err?.message || String(err))
    } finally {
      gapLoading.value = ''
    }
  }

  // 只补当前展示的这批，避免一次性把全部历史缺口丢给模型
  const backfillKind = (kind) => runAction('补账', async () => {
    const res = await apiFetch('/v1/backfill/run', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind, batch: kind === 'matter' ? 6 : 10 }),
    })
    const data = await res.json().catch(() => ({}))
    if (!res.ok) throw new Error(data.error || '请求失败')
    if (data.started === false) return '没有可补的会话'
    gapRows.value = { ...gapRows.value, [kind]: [] }
    return '已入队，正在处理'
  })

  const retryBucket = (bucket) => runAction('重试失败批次', async () => {
    const sessionIds = Array.isArray(bucket.session_ids) ? bucket.session_ids : []
    if (!sessionIds.length) return '该失败桶已无未补会话'
    const res = await apiFetch('/v1/backfill/run', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: bucket.kind, session_ids: sessionIds }),
    })
    const data = await res.json().catch(() => ({}))
    if (!res.ok) throw new Error(data.error || '请求失败')
    if (data.started === false) return '没有可重试的会话'
    return `已入队 ${sessionIds.length} 个会话`
  })

  const skipBucket = (bucket) => runAction('标记跳过', async () => {
    const sessionIds = Array.isArray(bucket.session_ids) ? bucket.session_ids : []
    if (!sessionIds.length) return '没有可标记的会话'
    const res = await apiFetch('/v1/backfill/skip', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: bucket.kind, session_ids: sessionIds, reason: 'content_unrecoverable' }),
    })
    const data = await res.json().catch(() => ({}))
    if (!res.ok) throw new Error(data.error || '请求失败')
    gapRows.value = { ...gapRows.value, [bucket.kind]: [] }
    return `已跳过 ${Number(data.marked || 0)} 个会话`
  })

  const runReprice = () => runAction('重新计价', async () => {
    const res = await apiFetch('/v1/pricing/reprice', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    })
    const data = await res.json().catch(() => ({}))
    if (!res.ok) throw new Error(data.error || '请求失败')
    const updated = Number(data.updated_turns ?? data.updated ?? 0)
    return `已更新 ${updated.toLocaleString()} 条 turn`
  })

  if (typeof effect === 'function') {
    effect(() => { void load() })
  }

  const StatusBanner = component(() => {
    const data = report.value
    if (!data) return null
    const meta = STATUS_META[data.status] || STATUS_META.attention
    return (
      <div className={'reconcile-status reconcile-status--' + meta.tone}>
        <PanelGlass />
        <div className="reconcile-status-head">
          <span className="reconcile-status-dot" />
          <strong>{meta.label}</strong>
          <span className="reconcile-status-time">更新于 {new Date(data.generated_at).toLocaleTimeString()}</span>
        </div>
        <ul className="reconcile-hints">
          {(data.hints || []).map((hint, idx) => <li key={idx}>{hint}</li>)}
        </ul>
      </div>
    )
  })

  const CoverageCard = component(() => {
    const data = report.value
    if (!data) return null
    const rows = data.coverage || []
    const allSkipped = rows.flatMap((row) => (row.skipped_reasons || []).map((r) => ({ ...r, kind: row.kind })))
    const skippedTotal = rows.reduce((sum, row) => sum + Number(row.skipped || 0), 0)
    return (
      <div className="panel-card reconcile-card">
        <PanelGlass />
        <div className="reconcile-card-head">
          <span>覆盖率</span>
          <span className="reconcile-card-sub">有内容的顶层会话</span>
          <GlassButton type="button" className="reconcile-btn" disabled={busy.value} onClick={() => load()}>刷新</GlassButton>
        </div>
        {rows.map((row) => {
          const label = row.kind === 'summary' ? '会话摘要' : '事项归档'
          const total = Number(row.total_sessions || 0)
          const covered = Number(row.covered || 0)
          const missing = Number(row.missing || 0)
          const inProgress = Number(row.in_progress || 0)
          const pct = Number(row.percent || 0)
          return (
            <div className="reconcile-row" key={row.kind}>
              <div className="reconcile-row-top">
                {row.kind === 'matter' ? (
                  <a className="reconcile-row-label reconcile-row-label--link" href="#/matters" title="前往事项归档页">{label} ↗</a>
                ) : (
                  <span className="reconcile-row-label">{label}</span>
                )}
                <span className="reconcile-row-value">
                  {covered.toLocaleString()} / {total.toLocaleString()}
                  <span className={'reconcile-pct' + (missing === 0 ? ' reconcile-pct--ok' : '')}> {pct}%</span>
                </span>
              </div>
              <div className="reconcile-bar">
                <div className={'reconcile-bar-fill' + (missing === 0 ? ' reconcile-bar-fill--ok' : '')} style={{ width: pct + '%' }} />
              </div>
              <div className="reconcile-row-foot">
                {inProgress > 0 ? (
                  <span className="reconcile-inprogress">正在归档 {inProgress.toLocaleString()} 个</span>
                ) : null}
                {missing > 0 ? (
                  <button type="button" className="reconcile-missing reconcile-gap-toggle" aria-expanded={gapOpen.value === row.kind} onClick={() => toggleGap(row.kind)}>
                    {gapOpen.value === row.kind ? '▾' : '▸'} 待补 {missing.toLocaleString()} 个
                  </button>
                ) : inProgress === 0 ? (
                  <span className="reconcile-done">已全部完成</span>
                ) : null}
              </div>
              {gapOpen.value === row.kind && missing > 0 ? (
                <div className="reconcile-gap-detail">
                  <div className="reconcile-inline-note">
                    按会话开始时间从旧到新，共 {Number(gapTotal.value[row.kind] || missing).toLocaleString()} 个待补；
                    最近 15 分钟活跃的会话留给实时链路，不在此列。
                  </div>
                  {gapLoading.value === row.kind ? (
                    <div className="reconcile-inline-hint">读取缺口…</div>
                  ) : (gapRows.value[row.kind] || []).length ? (
                    <div className="reconcile-gap-list">
                      {(gapRows.value[row.kind] || []).map((sid) => (
                        <a key={sid} className="reconcile-gap-row" href={'#/sessions/' + encodeURIComponent(sid)} title={sid}>
                          {sid}
                        </a>
                      ))}
                    </div>
                  ) : (
                    <div className="reconcile-inline-hint">没有可展示的会话</div>
                  )}
                  <div className="reconcile-gap-actions">
                    <GlassButton type="button" className="reconcile-btn" disabled={busy.value} onClick={() => backfillKind(row.kind)}>
                      {busy.value ? '处理中…' : '补这一批'}
                    </GlassButton>
                  </div>
                </div>
              ) : null}
            </div>
          )
        })}
        {skippedTotal > 0 ? (
          <div className="reconcile-skip-block">
            <button type="button" className="reconcile-skip-toggle" aria-expanded={skipExpanded.value} onClick={() => { skipExpanded.value = !skipExpanded.value }}>
              {skipExpanded.value ? '▾' : '▸'} 业务性跳过 {skippedTotal.toLocaleString()} 个会话（不算缺口）
            </button>
            {skipExpanded.value ? (
              <div className="reconcile-skip-detail">
                <div className="reconcile-inline-note">
                  这些会话有内容，但被判定为「不需要单独归档成事项」，因此不计入分母、也不再重试。
                </div>
                {allSkipped.map((item, idx) => (
                  <div className="reconcile-fail-row" key={idx}>
                    <span className="reconcile-fail-reason" title={item.label}>{item.label}</span>
                    <span className="reconcile-fail-count">{Number(item.count).toLocaleString()}</span>
                  </div>
                ))}
              </div>
            ) : null}
          </div>
        ) : null}
        <div className="reconcile-row-foot reconcile-row-foot--meta">
          {rows.some((row) => Number(row.missing || 0) > 0)
            ? <span>展开上方「待补」可按批补账，每批从最旧的会话开始</span>
            : <span>账已平：所有会话都有摘要和事项</span>}
        </div>
      </div>
    )
  })

  const FailuresCard = component(() => {
    const data = report.value
    if (!data) return null
    const buckets = data.failures || []
    // 没有增量失败时整卡不显示：空卡片只占位置，没有可操作内容
    if (buckets.length === 0) return null
    return (
      <div className="panel-card reconcile-card">
        <PanelGlass />
        <div className="reconcile-card-head">
          <span>增量失败</span>
          <span className="reconcile-card-sub">失败会话已自动后置，避免卡住后续补账</span>
        </div>
        {buckets.slice(0, 6).map((b, idx) => (
          <div className="reconcile-fail-row" key={idx}>
            <span className={'reconcile-tag reconcile-tag--' + (b.action === 'retry' ? 'retry' : 'skip')}>
              {b.action === 'retry' ? '可重试' : '内容性'}
            </span>
            <span className="reconcile-fail-reason" title={b.reason}>{b.reason}</span>
            <span className="reconcile-fail-count">{b.count}</span>
            {Array.isArray(b.session_ids) && b.session_ids.length > 0 ? (
              b.action === 'retry' ? (
                <GlassButton type="button" className="reconcile-btn" disabled={busy.value} onClick={() => retryBucket(b)}>重试</GlassButton>
              ) : (
                <GlassButton type="button" className="reconcile-btn" disabled={busy.value} onClick={() => skipBucket(b)}>跳过</GlassButton>
              )
            ) : null}
          </div>
        ))}
      </div>
    )
  })

  const PricingCard = component(() => {
    const data = report.value
    if (!data) return null
    const pricing = data.pricing || {}
    const gaps = pricing.gaps || []
    const unknown = gaps.filter((g) => g.kind !== 'route-alias')
    const aliases = gaps.filter((g) => g.kind === 'route-alias')
    return (
      <div className="panel-card reconcile-card">
        <PanelGlass />
        <div className="reconcile-card-head">
          <span>定价覆盖</span>
          <span className={'reconcile-card-sub' + (gaps.length ? ' reconcile-card-sub--warn' : '')}>
            {gaps.length === 0
              ? '全部可定价'
              : (unknown.length ? `${unknown.length} 个真实模型缺价` : '')
                + (unknown.length && aliases.length ? ' · ' : '')
                + (aliases.length ? `${aliases.length} 个旧路由别名` : '')}
          </span>
          {gaps.length > 0 ? (
            <GlassButton type="button" className="reconcile-btn" disabled={busy.value} onClick={() => runReprice()}>重新计价</GlassButton>
          ) : null}
        </div>
        {gaps.length === 0 ? (
          <div className="reconcile-empty">所有有 token 的模型都能算出费用</div>
        ) : (
          <>
            <div className="reconcile-inline-note">
              漏计 <strong>{formatTokens(pricing.uncovered_tokens)}</strong> tokens · 约 <strong>{formatMoney(pricing.estimated_missing_usd)}</strong>
            </div>
            {unknown.length > 0 ? (
              <>
                <div className="reconcile-sub-label">真实模型缺价 · 补定价后 reprice</div>
                {unknown.slice(0, 5).map((g, idx) => (
                  <div className="reconcile-fail-row" key={'u' + idx}>
                    <span className="reconcile-fail-reason" title={g.provider + '/' + g.model}>
                      {g.provider} / {g.model}
                    </span>
                    <span className="reconcile-fail-count">{formatTokens(g.total_tokens)}</span>
                  </div>
                ))}
              </>
            ) : null}
            {aliases.length > 0 ? (
              <>
                <div className="reconcile-sub-label">路由别名残留 · 需回填真实模型</div>
                {aliases.slice(0, 4).map((g, idx) => (
                  <div className="reconcile-fail-row" key={'a' + idx}>
                    <span className="reconcile-fail-reason" title={g.provider + '/' + g.model}>
                      {g.provider} / {g.model}
                    </span>
                    <span className="reconcile-fail-count">{formatTokens(g.total_tokens)}</span>
                  </div>
                ))}
              </>
            ) : null}
          </>
        )}
      </div>
    )
  })

  const IntegrityCard = component(() => {
    const data = report.value
    if (!data) return null
    const issues = data.integrity || []
    const billing = issues.filter((i) => i.affects_billing)
    const cosmetic = issues.filter((i) => !i.affects_billing)
    return (
      <div className="panel-card reconcile-card">
        <PanelGlass />
        <div className="reconcile-card-head">
          <span>数据完整性</span>
          <span className={'reconcile-card-sub' + (billing.length ? ' reconcile-card-sub--warn' : '')}>
            {issues.length === 0
              ? '无异常'
              : billing.length
                ? billing.length + ' 项影响金额'
                : issues.length + ' 项不影响金额'}
          </span>
        </div>
        {issues.length === 0 ? (
          <div className="reconcile-empty">没有发现脏数据</div>
        ) : issues.map((issue, idx) => (
          <div className="reconcile-issue" key={idx}>
            <div className="reconcile-issue-top">
              <span className={'reconcile-issue-label' + (issue.affects_billing ? '' : ' reconcile-issue-label--muted')}>
                {issue.affects_billing ? '' : '· '}{issue.label}
              </span>
              <span className={'reconcile-issue-count' + (issue.affects_billing ? '' : ' reconcile-issue-count--muted')}>
                {Number(issue.count).toLocaleString()}
              </span>
            </div>
            <div className="reconcile-issue-detail">{issue.detail}</div>
            <div className={'reconcile-issue-action' + (issue.affects_billing ? ' reconcile-issue-action--warn' : '')}>
              {issue.action}
            </div>
          </div>
        ))}
        {cosmetic.length > 0 && billing.length === 0 ? (
          <div className="reconcile-row-foot reconcile-row-foot--meta">
            以上均不影响 token / 费用统计，可忽略。
          </div>
        ) : null}
      </div>
    )
  })

  const Page = component(() => {
    if (loading.value) {
      return <div className="reconcile-shell"><div className="reconcile-loading">正在对账…</div></div>
    }
    if (error.value) {
      return (
        <div className="reconcile-shell">
          <div className="reconcile-error">
            {error.value}
            <GlassButton type="button" className="reconcile-btn" onClick={() => load()}>重试</GlassButton>
          </div>
        </div>
      )
    }
    return (
      <div className="reconcile-shell fade-up">
        <div className="reconcile-head">
          <h2 className="reconcile-title">对账中心</h2>
        </div>
        {actionMessage.value ? <div className="reconcile-action-hint" role="status">{actionMessage.value}</div> : null}
        <StatusBanner />
        <div className="reconcile-grid">
          <CoverageCard />
          <PricingCard />
          <FailuresCard />
          <IntegrityCard />
        </div>
      </div>
    )
  })

  return { Page, reload: load }
}

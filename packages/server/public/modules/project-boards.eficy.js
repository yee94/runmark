import { component, computed, effect, peek, signal } from 'eficy'
import * as shadcnUi from 'shadcn'

const PanelGlass = globalThis.RunmarkGlass?.PanelGlass || (() => null)

const GlassButton = globalThis.RunmarkGlass?.RunmarkButton || 'button'

const {
  Button,
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} = shadcnUi
const DialogContent = globalThis.RunmarkGlass?.glassDialog(shadcnUi.DialogContent) || shadcnUi.DialogContent
const Input = globalThis.RunmarkGlass?.glassField(shadcnUi.Input) || shadcnUi.Input
const {
  Plus,
  ExternalLink,
  RefreshCw,
  Pause,
  Play,
  Trash2,
  Copy,
  Check,
  Search,
  FolderGit2,
  Globe,
} = shadcnUi.Lucide

export function createProjectBoardsPage({
  apiFetch,
  activeTab,
  SectionTitle,
  EmptyState,
  formatTokens,
  formatCost,
  formatDateTime,
  formatRelativeTime,
}) {
  const boards = signal([])
  const candidates = signal([])
  const loading = signal(false)
  const error = signal('')
  const needsLogin = signal(false)
  const signingIn = signal(false)
  const busyId = signal('')
  const copiedId = signal('')
  const createOpen = signal(false)
  const createQuery = signal('')
  const creatingId = signal('')
  const deleteTarget = signal(null)
  const deleting = signal(false)
  const publicationTarget = signal(null)
  const publication = signal(null)
  const publicationEndpoint = signal('')
  const publicationToken = signal('')
  const publicationMinutes = signal('10')
  const publicationBusy = signal(false)
  const publicationError = signal('')
  let loadVersion = 0

  async function request(path, options) {
    const res = await apiFetch(path, options)
    const data = await res.json().catch(() => ({}))
    if (res.status === 401) {
      needsLogin.value = true
      throw new Error(path.startsWith('/auth/login') ? '访问密码不正确' : '请登录后管理项目看板')
    }
    if (!res.ok) throw new Error(data.error || '请求失败，请稍后重试')
    return data
  }

  async function loadBoards() {
    const version = ++loadVersion
    loading.value = true
    error.value = ''
    try {
      const [list, cand] = await Promise.all([
        request('/v1/project-boards/admin'),
        request('/v1/project-boards/candidates'),
      ])
      if (version !== loadVersion) return
      needsLogin.value = false
      boards.value = Array.isArray(list) ? list : []
      candidates.value = Array.isArray(cand) ? cand : []
    } catch (e) {
      if (version === loadVersion) error.value = e.message || '加载失败'
    } finally {
      if (version === loadVersion) loading.value = false
    }
  }

  async function signIn(event) {
    event.preventDefault()
    if (peek(signingIn)) return
    const form = event.currentTarget
    const password = new FormData(form).get('password')
    signingIn.value = true
    error.value = ''
    try {
      await request('/auth/login?scope=project-board', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password }),
      })
      form.reset()
      await loadBoards()
    } catch (e) {
      error.value = e.message
    } finally {
      signingIn.value = false
    }
  }

  async function createBoard(projectId) {
    if (!projectId || peek(creatingId)) return
    creatingId.value = projectId
    error.value = ''
    try {
      await request('/v1/project-boards', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ project_id: projectId }),
      })
      createOpen.value = false
      createQuery.value = ''
      await loadBoards()
    } catch (e) {
      error.value = e.message || '生成看板失败'
    } finally {
      creatingId.value = ''
    }
  }

  async function toggleEnabled(item) {
    if (!item || peek(busyId)) return
    busyId.value = item.project_id
    error.value = ''
    try {
      await request('/v1/project-boards/' + encodeURIComponent(item.project_id), {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: !item.enabled }),
      })
      await loadBoards()
    } catch (e) {
      error.value = e.message || '状态切换失败'
    } finally {
      busyId.value = ''
    }
  }

  async function confirmDelete() {
    const target = peek(deleteTarget)
    if (!target || peek(deleting)) return
    deleting.value = true
    error.value = ''
    try {
      await request('/v1/project-boards/' + encodeURIComponent(target.project_id), {
        method: 'DELETE',
      })
      deleteTarget.value = null
      await loadBoards()
    } catch (e) {
      error.value = e.message || '删除失败'
    } finally {
      deleting.value = false
    }
  }

  async function copyBoardLink(projectId) {
    if (peek(busyId)) return
    busyId.value = projectId
    error.value = ''
    try {
      const share = await request('/v1/project-boards/' + encodeURIComponent(projectId) + '/shares', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ hours: 24 }),
      })
      const url = new URL(share.path, window.location.origin).href
      try {
        await navigator.clipboard.writeText(url)
        copiedId.value = projectId
        setTimeout(() => {
          if (peek(copiedId) === projectId) copiedId.value = ''
        }, 1800)
      } catch {
        window.prompt('复制只读分享链接（有效期 24 小时）', url)
      }
    } catch (e) {
      error.value = e.message
    } finally {
      busyId.value = ''
    }
  }

  const publicationDirty = computed(() => {
    const saved = publication.value
    return !saved || publicationEndpoint.value.trim() !== saved.endpoint ||
      Number(publicationMinutes.value) !== saved.interval_minutes || Boolean(publicationToken.value.trim())
  })

  async function loadPublication(item, open = false) {
    if (peek(publicationBusy)) return
    if (open) {
      publicationTarget.value = item
      publication.value = null
      publicationToken.value = ''
    }
    await updatePublication(item, undefined, open || !peek(publication))
  }

  async function updatePublication(item, change, fillForm = false) {
    publicationBusy.value = true
    publicationError.value = ''
    try {
      const data = await request('/v1/public-stats/boards/' + encodeURIComponent(item.project_id), change && {
        method: change.method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(change.data),
      })
      if (peek(publicationTarget)?.project_id !== item.project_id) return
      publication.value = data
      if (fillForm) {
        publicationEndpoint.value = data.endpoint
        publicationMinutes.value = String(data.interval_minutes)
        publicationToken.value = ''
      }
      if (change) void loadBoards()
    } catch (e) {
      publicationError.value = e.message || '无法读取公网发布配置'
    } finally {
      publicationBusy.value = false
    }
  }

  function savePublication(event) {
    event.preventDefault()
    const target = peek(publicationTarget)
    if (!target || peek(publicationBusy)) return
    void updatePublication(target, { method: 'PUT', data: {
      endpoint: peek(publicationEndpoint),
      token: peek(publicationToken),
      interval_minutes: Number(peek(publicationMinutes)),
    } }, true)
  }

  const availableCandidates = computed(() => {
    const q = createQuery.value.trim().toLowerCase()
    return candidates.value
      .filter((item) => !item.generated)
      .filter((item) => !q || String(item.name || '').toLowerCase().includes(q) || String(item.repo || '').toLowerCase().includes(q))
  })

  const runningCount = computed(() => boards.value.filter((b) => b.enabled).length)
  const stoppedCount = computed(() => boards.value.filter((b) => !b.enabled).length)

  effect(() => {
    if (activeTab.value === 'projects') {
      void loadBoards()
    }
  })

  const ProjectBoardsPage = component(() => (
    <div className="session-table-panel panel-card fade-up">
      <PanelGlass />
      <div className="session-table-head">
        <SectionTitle
          title="项目实况看板"
          subtitle="按需生成与启停项目实时看板，点击预览进入大盘模式"
        />
        <div className="project-board-admin-actions">
          <span className="count-chip">
            {'运行中 ' + runningCount.value + (stoppedCount.value > 0 ? ' · 已停止 ' + stoppedCount.value : '')}
          </span>
          <GlassButton as={Button}
            size="sm"
            variant="ghost"
            onClick={() => void loadBoards()}
            disabled={loading.value}
            aria-label="刷新列表"
          >
            <RefreshCw size={14} className={loading.value ? 'animate-spin' : ''} />
          </GlassButton>
          <GlassButton as={Button}
            size="sm"
            disabled={needsLogin.value}
            onClick={() => {
              createQuery.value = ''
              createOpen.value = true
              void loadBoards()
            }}
          >
            <Plus size={14} style={{ marginRight: '4px' }} />
            新增看板
          </GlassButton>
        </div>
      </div>

      {error.value ? (
        <div className="project-board-admin-error" role="alert">
          {error.value}
        </div>
      ) : null}

      {needsLogin.value ? (
        <form className="project-board-admin-empty project-board-admin-actions" onSubmit={signIn}>
          <Input name="password" type="password" aria-label="访问密码" placeholder="访问密码" autoComplete="current-password" required />
          <GlassButton as={Button} type="submit" size="sm" disabled={signingIn.value}>登录</GlassButton>
        </form>
      ) : boards.value.length === 0 && !loading.value ? (
        <div className="project-board-admin-empty">
          <EmptyState message="尚未生成任何项目实况看板，点击右上角「新增看板」按需创建" />
        </div>
      ) : (
        <div className="project-board-table-scroll">
          <div className="project-board-table">
            <div className="session-header project-board-grid">
              <div>项目 / 仓库</div>
              <div>状态</div>
              <div style={{ textAlign: 'right' }}>今日 Token</div>
              <div style={{ textAlign: 'right' }}>今日费用</div>
              <div style={{ textAlign: 'right' }}>事项</div>
              <div style={{ textAlign: 'right' }}>最近活跃</div>
              <div style={{ textAlign: 'right' }}>操作</div>
            </div>
            <div className={'session-list' + (loading.value ? ' session-list--loading' : '')}>
              {boards.value.map((item) => {
                const isBusy = busyId.value === item.project_id
                const isCopied = copiedId.value === item.project_id
                const previewHref = '/projects/#project=' + encodeURIComponent(item.project_id)
                return (
                  <div
                    key={item.project_id}
                    className={'session-row project-board-grid project-board-row' + (!item.enabled ? ' project-board-row--stopped' : '')}
                  >
                    <div className="project-board-identity">
                      <div className="project-board-name-line">
                        <FolderGit2 size={14} style={{ color: item.enabled ? 'var(--brand-blue)' : 'var(--text-muted)', flexShrink: 0 }} />
                        <span className="project-board-name" title={item.name}>{item.name}</span>
                        {item.active_sessions > 0 && item.enabled ? (
                          <span className="project-board-live-chip">{item.active_sessions + ' 活跃'}</span>
                        ) : null}
                      </div>
                      <span className="project-board-repo" title={item.repo || item.project_id}>
                        {item.repo || item.project_id}
                      </span>
                    </div>

                    <div>
                      <span className={'project-board-status ' + (item.enabled ? 'project-board-status--on' : 'project-board-status--off')}>
                        <i />
                        {item.enabled ? '运行中' : '已停止'}
                      </span>
                    </div>

                    <div className="session-number-col digits" style={{ color: item.today_tokens > 0 ? 'var(--text-primary)' : 'var(--text-muted)' }}>
                      {formatTokens(item.today_tokens)}
                    </div>

                    <div className="session-number-col session-cost-col digits">
                      {formatCost(item.today_cny)}
                    </div>

                    <div className="session-number-col digits">
                      {item.active_matters + ' / ' + item.total_matters}
                    </div>

                    <div className="session-muted-col project-board-activity" title={item.last_activity_at ? formatDateTime(item.last_activity_at) : ''}>
                      {item.last_activity_at ? formatRelativeTime(item.last_activity_at) : '—'}
                    </div>

                    <div className="project-board-row-actions">
                      {item.enabled ? (
                        <a
                          className="project-board-action-btn project-board-action-btn--primary"
                          href={previewHref}
                          target="_blank"
                          rel="noopener noreferrer"
                          title="在新标签页打开实况看板"
                        >
                          <ExternalLink size={12} />
                          <span>预览</span>
                        </a>
                      ) : (
                        <span className="project-board-action-btn project-board-action-btn--disabled" title="启用后可预览">
                          <ExternalLink size={12} />
                          <span>预览</span>
                        </span>
                      )}

                      {item.enabled ? (
                        <GlassButton
                          type="button"
                          className="project-board-action-btn"
                          disabled={isBusy}
                          onClick={() => void copyBoardLink(item.project_id)}
                          title="生成并复制只读分享链接，有效期 24 小时"
                        >
                          {isCopied ? <Check size={12} /> : <Copy size={12} />}
                          <span>{isCopied ? '已复制' : '分享'}</span>
                        </GlassButton>
                      ) : null}

                      <GlassButton
                        type="button"
                        className={'project-board-action-btn' + (item.enabled && item.publication_enabled ? ' project-board-action-btn--enable' : '')}
                        onClick={() => void loadPublication(item, true)}
                        title={item.publication_enabled === null ? '未配置公网发布' : item.enabled && item.publication_enabled ? '正在发布到公网' : '公网发布已停止'}
                      >
                        <Globe size={12} />
                        <span>公网发布</span>
                      </GlassButton>

                      <GlassButton
                        type="button"
                        className={'project-board-action-btn ' + (item.enabled ? 'project-board-action-btn--warn' : 'project-board-action-btn--enable')}
                        disabled={isBusy}
                        onClick={() => void toggleEnabled(item)}
                      >
                        {item.enabled ? <Pause size={12} /> : <Play size={12} />}
                        <span>{isBusy ? '处理中' : item.enabled ? '停止' : '启用'}</span>
                      </GlassButton>

                      <GlassButton
                        type="button"
                        className="project-board-action-btn project-board-action-btn--danger"
                        disabled={isBusy}
                        onClick={() => { deleteTarget.value = item }}
                        title="移除看板配置"
                      >
                        <Trash2 size={12} />
                      </GlassButton>
                    </div>
                  </div>
                )
              })}
            </div>
          </div>
        </div>
      )}

      <Dialog open={Boolean(publicationTarget.value)} onOpenChange={(open) => {
        if (!open && !peek(publicationBusy)) {
          publicationTarget.value = null
          publicationToken.value = ''
        }
      }}>
        <DialogContent className="project-board-dialog">
          <DialogHeader className="project-board-dialog-header">
            <DialogTitle className="project-board-dialog-title">公网发布</DialogTitle>
            <DialogDescription className="project-board-dialog-desc">{publicationTarget.value?.repo}</DialogDescription>
          </DialogHeader>
          <form onSubmit={savePublication} className="project-board-publication-form">
            <div className="project-board-dialog-body project-board-publication-body">
              {publicationError.value ? <p className="project-board-publication-error" role="alert">{publicationError.value}</p> : null}
              {publication.value ? (
                <>
                  <div className="project-board-publication-status" role="status">
                    <div>
                      <span className={'project-board-status ' + (publication.value.running || (publication.value.enabled && publication.value.board_enabled) ? 'project-board-status--on' : 'project-board-status--off')}>
                        <i />
                        {publication.value.running ? '同步中' : !publication.value.configured ? '未配置' : !publication.value.enabled ? (publication.value.last_published_at ? '已停发' : '待启用') : !publication.value.board_enabled ? '看板已停止' : publication.value.last_error ? '同步失败' : '发布已启用'}
                      </span>
                      <span className="project-board-publication-meta">{publication.value.last_published_at ? '最近上报 ' + formatDateTime(publication.value.last_published_at) : '尚无上报记录'}</span>
                    </div>
                    <GlassButton as={Button} type="button" size="sm" variant="ghost" onClick={() => void loadPublication(publicationTarget.value)} disabled={publicationBusy.value} aria-label="刷新发布状态">
                      <RefreshCw size={14} />
                    </GlassButton>
                  </div>
                  {publication.value.last_error ? <p className="project-board-publication-error">{publication.value.last_error}</p> : null}
                  <label className="project-board-publication-field">
                    <span>上报地址</span>
                    <Input type="url" placeholder="https://stats.example.com/api/ingest" value={publicationEndpoint.value} onChange={(e) => { publicationEndpoint.value = e.target.value }} required />
                  </label>
                  <label className="project-board-publication-field">
                    <span>上报密钥</span>
                    <Input type="password" autoComplete="new-password" placeholder={publication.value.has_token ? '已保存，留空保留原密钥' : 'Cloudflare Worker 的 INGEST_TOKEN'} value={publicationToken.value} onChange={(e) => { publicationToken.value = e.target.value }} />
                  </label>
                  <div className="project-board-publication-details">
                    <label className="project-board-publication-field">
                      <span>同步间隔（分钟）</span>
                      <Input type="number" min="0.25" max="1440" step="any" value={publicationMinutes.value} onChange={(e) => { publicationMinutes.value = e.target.value }} required />
                    </label>
                    <a href="#/help?article=public-stats" onClick={() => { publicationTarget.value = null }}>部署说明</a>
                  </div>
                  <p className="project-board-publication-meta">启用后公开此仓库的实时用量、费用、模型和事项标题。停发会保留公网历史。</p>
                </>
              ) : publicationBusy.value ? <p className="project-board-publication-meta">正在加载发布配置…</p> : (
                <GlassButton as={Button} type="button" variant="outline" size="sm" onClick={() => void loadPublication(publicationTarget.value)}>重新加载</GlassButton>
              )}
            </div>
            <DialogFooter className="project-board-dialog-footer">
              {publication.value?.configured ? (
                <GlassButton as={Button} type="button" variant={publication.value.enabled ? 'outline' : 'default'} size="sm"
                  disabled={publicationBusy.value || (!publication.value.enabled && (publicationDirty.value || !publication.value.board_enabled || !publication.value.has_token))}
                  onClick={() => { void updatePublication(publicationTarget.value, { method: 'PATCH', data: { enabled: !publication.value.enabled } }) }}>
                  {publication.value.enabled ? '停止发布' : '启用发布'}
                </GlassButton>
              ) : null}
              <GlassButton as={Button} type="submit" variant={publicationDirty.value ? 'default' : 'outline'} size="sm" disabled={publicationBusy.value || !publication.value || !publicationDirty.value}>保存配置</GlassButton>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {/* 新增看板弹窗 */}
      <Dialog open={createOpen.value} onOpenChange={(open) => { createOpen.value = open }}>
        <DialogContent className="project-board-dialog">
          <DialogHeader className="project-board-dialog-header">
            <DialogTitle className="project-board-dialog-title">新增项目实况看板</DialogTitle>
            <DialogDescription className="project-board-dialog-desc">
              选择已有代码仓库生成实时看板；只有已启用的项目看板才对外开放预览并由状态智能体自动跟进。
            </DialogDescription>
          </DialogHeader>

          <div className="project-board-dialog-body">
            <div className="project-board-dialog-search">
              <Search size={14} className="project-board-dialog-search-icon" />
              <Input
                className="project-board-dialog-input"
                aria-label="搜索项目" placeholder="搜索项目名称或仓库路径"
                value={createQuery.value}
                onChange={(e) => { createQuery.value = e.target.value }}
              />
            </div>

            <div className="project-board-candidate-list">
              {availableCandidates.value.length === 0 ? (
                <div className="project-board-candidate-empty">
                  {candidates.value.every((c) => c.generated) ? '所有已接入仓库都已生成看板' : '没有匹配的项目'}
                </div>
              ) : (
                availableCandidates.value.map((cand) => {
                  const isCreating = creatingId.value === cand.id
                  return (
                    <div key={cand.id} className="project-board-candidate-row">
                      <div className="project-board-candidate-info">
                        <span className="project-board-candidate-name" title={cand.name}>{cand.name}</span>
                        <span className="project-board-candidate-repo" title={cand.repo || cand.id}>{cand.repo || cand.id}</span>
                      </div>
                      <GlassButton
                        type="button"
                        className="project-board-action-btn project-board-action-btn--primary"
                        disabled={Boolean(creatingId.value)}
                        onClick={() => void createBoard(cand.id)}
                      >
                        {isCreating ? '生成中…' : '生成看板'}
                      </GlassButton>
                    </div>
                  )
                })
              )}
            </div>
          </div>

          <DialogFooter className="project-board-dialog-footer">
            <DialogClose asChild>
              <GlassButton as={Button} variant="ghost" size="sm">关闭</GlassButton>
            </DialogClose>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* 删除确认弹窗 */}
      <Dialog open={Boolean(deleteTarget.value)} onOpenChange={(open) => { if (!open) deleteTarget.value = null }}>
        <DialogContent className="project-board-dialog project-board-dialog--sm">
          <DialogHeader className="project-board-dialog-header">
            <DialogTitle className="project-board-dialog-title">移除项目看板</DialogTitle>
            <DialogDescription className="project-board-dialog-desc">
              {'确定移除「' + (deleteTarget.value?.name || '') + '」的实况看板配置吗？移除后该项目的看板链接和已创建分享链接都会失效，但不会删除历史会话和事项记录。'}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter className="project-board-dialog-footer">
            <GlassButton as={Button} variant="ghost" size="sm" onClick={() => { deleteTarget.value = null }} disabled={deleting.value}>
              取消
            </GlassButton>
            <GlassButton as={Button} variant="destructive" size="sm" onClick={() => void confirmDelete()} disabled={deleting.value}>
              {deleting.value ? '移除中…' : '确认移除'}
            </GlassButton>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  ))

  return ProjectBoardsPage
}

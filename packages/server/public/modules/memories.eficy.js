import { component, effect, peek, signal } from 'eficy'
import * as shadcnUi from 'shadcn'

const PanelGlass = globalThis.RunmarkGlass?.PanelGlass || (() => null)

const GlassButton = globalThis.RunmarkGlass?.RunmarkButton || shadcnUi.Button
const GlassLens = globalThis.RunmarkGlass?.GlassLens || null

const { Button, Input, Popover, PopoverTrigger, PopoverContent, Command, CommandInput, CommandList, CommandEmpty, CommandItem, Dialog, DialogHeader, DialogTitle, DialogDescription, DialogClose } = shadcnUi
const DialogContent = globalThis.RunmarkGlass?.glassDialog(shadcnUi.DialogContent) || shadcnUi.DialogContent
const { RefreshCw, Settings2, Check, ChevronsUpDown, Search, SlidersHorizontal, ChevronDown, ArrowUpRight, Globe2, Folder, X } = shadcnUi.Lucide
const ShareIcon = shadcnUi.Lucide.Share2 || shadcnUi.Lucide.Network || Globe2
const OrbitIcon = shadcnUi.Lucide.Orbit || Globe2
const CloudIcon = shadcnUi.Lucide.Cloud || shadcnUi.Lucide.Sparkles || Search
const ResetIcon = shadcnUi.Lucide.RotateCcw || RefreshCw
const ExpandIcon = shadcnUi.Lucide.Maximize2 || ArrowUpRight
const ShrinkIcon = shadcnUi.Lucide.Minimize2 || X
const PlayIcon = shadcnUi.Lucide.Play || ArrowUpRight
const PauseIcon = shadcnUi.Lucide.Pause || X
const TYPES = { user: '用户偏好', feedback: '协作反馈', project: '项目约束', reference: '资料入口' }
const TYPE_COLORS = { project: '#4ce8c2', feedback: '#b68bff', user: '#6be8ff', reference: '#ffb86b' }
const VIZ_MODES = [
  { key: 'graph', label: '知识图谱' },
  { key: 'planet', label: '记忆星球' },
  { key: 'cloud', label: '概念词云' },
]

function spaceLabel(item) {
  if (item.scope === 'global') return '全局记忆'
  if (item.context?.repo_url) return item.context.repo_url.replace(/^[a-z]+:\/\//i, '')
  return item.label
}

function shortProjectLabel(item) {
  return spaceLabel(item)?.split('/').filter(Boolean).pop() || '项目记忆'
}

function createMemoryPicker(label, onChange) {
  const open = signal(false)
  return component(({ value, options, placeholder, className = '' }) => <Popover open={open.value} onOpenChange={value => { open.value = value }}>
    <PopoverTrigger role="combobox" aria-label={label} aria-expanded={open.value} disabled={!options.length} className={'memory-picker ' + className} title={options.find(item => item.value === value)?.label}>
      <span>{options.find(item => item.value === value)?.label || placeholder || label}</span><ChevronsUpDown size={14} />
    </PopoverTrigger>
    <PopoverContent align="start" sideOffset={4} className="memory-picker-popover">
      <PanelGlass overlay />
      <Command>
        <CommandInput aria-label={'搜索' + label} placeholder={'搜索' + label + '…'} />
        <CommandList><CommandEmpty>没有匹配项</CommandEmpty>
          {options.map(item => <CommandItem key={item.value} className={item.separatorBefore ? 'memory-picker-project-start' : undefined} value={item.label + ' ' + item.value} onSelect={() => { onChange(item.value); open.value = false }}>
            <span className="memory-picker-option" title={item.label}>{item.label}</span><Check size={14} className={item.value === value ? 'memory-picker-check' : 'memory-picker-check invisible'} />
          </CommandItem>)}
        </CommandList>
      </Command>
    </PopoverContent>
  </Popover>)
}

export function createMemoriesPage({ apiFetch, activeTab, navigate, selectedAgentId, formatDateTime }) {
  const spaces = signal([])
  const scopeKind = signal('all')
  const agentKey = signal('')
  const spaceId = signal('')
  const items = signal([])
  const query = signal('')
  const appliedQuery = signal('')
  const type = signal('')
  const status = signal('active')
  const sort = signal('updated')
  const cursor = signal(null)
  const detail = signal(null)
  const detailOpen = signal(false)
  const detailError = signal('')
  const indexText = signal('')
  const mode = signal('detail')
  const config = signal(null)
  const loading = signal(false)
  const detailLoading = signal(false)
  const saving = signal(false)
  const error = signal('')
  const vizMode = signal('graph')
  const vizExpanded = signal(false)
  const vizSpinning = signal(true)
  const vizFocusScope = signal('')
  const vizHoverScope = signal('')
  const vizTopic = signal('')
  const vizTooltip = signal(null)
  const vizStats = signal({ hubs: 0, edges: 0, terms: 0, topHubs: [] })
  const vizHydrating = signal(false)
  let vizController = null
  let listVersion = 0
  let detailVersion = 0
  let searchTimer = null
  let composing = false
  let detailTrigger = null

  function toggleFocusScope(scopeId) {
    const next = peek(vizFocusScope) === scopeId ? '' : scopeId
    vizFocusScope.value = next
    vizController?.focusScope(next)
  }

  function toggleTopic(term) {
    vizTopic.value = peek(vizTopic) === term ? '' : term
  }

  function mountVizCanvas(canvas) {
    if (!canvas) {
      vizController?.destroy()
      vizController = null
      return
    }
    const viz = globalThis.RunmarkMemoryViz
    if (!viz) return
    vizController?.destroy()
    vizController = viz.createController(canvas, {
      onHover(info) { vizTooltip.value = info },
      onSelectMemory(item) { openMemory(item) },
      onSelectScope(scopeId) { toggleFocusScope(scopeId) },
      onSelectTopic(term) { toggleTopic(term) },
    })
    vizSpinning.value = vizController.isSpinning()
    vizController.setMode(peek(vizMode))
    const m = vizController.setData(peek(items), peek(spaces))
    vizStats.value = { hubs: m.hubs.length, edges: m.edges.length, terms: m.terms.length, topHubs: m.hubs.slice(0, 14) }
    vizController.setHighlightScope(peek(vizHoverScope) || peek(vizFocusScope))
    vizController.setSelectedTopic(peek(vizTopic))
    globalThis.RunmarkAmbient?.syncPanels?.()
  }

  function cancelSearch() {
    clearTimeout(searchTimer)
    searchTimer = null
  }

  function searchInput(event) {
    query.value = event.target.value
    cancelSearch()
    if (composing || event.isComposing || event.nativeEvent?.isComposing) return
    searchTimer = setTimeout(() => {
      searchTimer = null
      if (peek(activeTab) === 'memories' && !peek(detailOpen)) void loadMemories()
    }, 300)
  }

  async function request(path, options) {
    const response = await apiFetch(path, options)
    const data = await response.json()
    if (response.status === 401) throw new Error('登录已过期，请刷新页面后通过全站入口登录。')
    if (!response.ok) throw Object.assign(new Error(data.error || '请求失败，请重试'), {status: response.status})
    return data
  }

  function availableSpaces() {
    return peek(spaces).filter(item => (item.agent_key || '') === peek(agentKey))
  }

  function selectSpace() {
    if (!availableSpaces().some(item => item.id === peek(spaceId))) spaceId.value = ''
  }

  function scope() {
    if (peek(scopeKind) === 'all') return new URLSearchParams({view: 'all', agent_key: peek(agentKey)})
    if (peek(scopeKind) === 'global') return new URLSearchParams({scope: 'global', agent_key: peek(agentKey)})
    if (peek(scopeKind) === 'project' && !peek(spaceId)) return new URLSearchParams({view: 'projects', agent_key: peek(agentKey)})
    const space = peek(spaces).find(item => item.id === peek(spaceId))
    return space ? new URLSearchParams(Object.entries(space.context).filter(([, value]) => value != null)) : null
  }

  function openMemory(item, event) {
    cancelSearch()
    detailTrigger = event?.currentTarget || null
    detailOpen.value = true
    void readMemory(item)
  }

  function setDetailOpen(open) {
    detailOpen.value = open
    if (!open) {
      ++detailVersion
      detailLoading.value = false
      if (peek(activeTab) === 'memories' && peek(query).trim() !== peek(appliedQuery)) searchInput({target: {value: peek(query)}})
    }
  }

  async function readMemory(item) {
    const version = ++detailVersion
    mode.value = 'detail'
    detail.value = item
    detailError.value = ''
    detailLoading.value = false
    const params = new URLSearchParams({view: 'all', agent_key: item.agent_key || '', usage: 'inspect'})
    if (item?.status === 'forgotten') return
    detailLoading.value = true
    try {
      const data = await request('/v1/memories/' + encodeURIComponent(item.id) + '?' + params)
      if (version === detailVersion) detail.value = data
    } catch (e) {
      if (version === detailVersion) detailError.value = e.status === 410 ? '这条记忆已被遗忘，正文已移除。' : e.status === 404 ? '未找到这条记忆，请返回列表重新选择。' : e.message
    } finally {
      if (version === detailVersion) detailLoading.value = false
    }
  }

  async function loadMemories(more = false) {
    if (!more) { cancelSearch(); appliedQuery.value = peek(query).trim() }
    const version = ++listVersion
    if (!more) ++detailVersion
    const params = scope()
    error.value = ''
    if (!more) { detailError.value = ''; detailLoading.value = false }
    if (!more) { mode.value = 'detail'; items.value = []; detail.value = null; cursor.value = null }
    if (!params) { loading.value = false; return }
    params.set('status', peek(status))
    params.set('query', peek(appliedQuery))
    if (peek(type)) params.set('type', peek(type))
    if (peek(sort) !== 'updated') params.set('sort', peek(sort))
    if (typeof window !== 'undefined') params.set('limit', '200')
    if (more && peek(cursor)) params.set('cursor', peek(cursor))
    loading.value = true
    try {
      const data = await request('/v1/memories?' + params)
      if (version !== listVersion) return
      const merged = more ? [...peek(items), ...data.items] : data.items
      items.value = merged
      cursor.value = data.next_cursor
      // 浏览器端无检索词时静默补齐剩余分页（上限 600 条），让星系图谱、星球与词云一次呈现完整记忆全貌。
      if (typeof window !== 'undefined' && !more && !peek(appliedQuery) && data.next_cursor && merged.length < 600) {
        void (async () => {
          vizHydrating.value = true
          let nextCur = data.next_cursor
          let acc = merged
          try {
            while (nextCur && acc.length < 600 && version === listVersion && peek(activeTab) === 'memories') {
              const p = scope()
              if (!p) break
              p.set('status', peek(status))
              p.set('query', '')
              if (peek(type)) p.set('type', peek(type))
              if (peek(sort) !== 'updated') p.set('sort', peek(sort))
              p.set('limit', '200')
              p.set('cursor', nextCur)
              const pageData = await request('/v1/memories?' + p)
              if (version !== listVersion) return
              acc = [...acc, ...pageData.items]
              nextCur = pageData.next_cursor
              items.value = acc
              cursor.value = nextCur
            }
          } catch {}
          finally {
            if (version === listVersion) vizHydrating.value = false
          }
        })()
      }
    } catch (e) { if (version === listVersion) error.value = e.message }
    finally { if (version === listVersion) loading.value = false }
  }

  async function load() {
    loading.value = true
    error.value = ''
    try {
      const catalog = await request('/v1/memories/scopes')
      spaces.value = catalog.items
      if (peek(agentKey) && !catalog.items.some(item => item.agent_key === peek(agentKey))) agentKey.value = ''
      selectSpace()
      await Promise.all([
        loadMemories(),
        request('/v1/agents/agent-memory-extraction/config').then(data => { config.value = data }).catch(e => { error.value = e.message }),
      ])
    } catch (e) { error.value = e.message; loading.value = false }
  }

  async function toggleExtraction() {
    saving.value = true
    error.value = ''
    try {
      await request('/v1/agents/agent-memory-extraction/config', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled: !peek(config)?.enabled }) })
      config.value = await request('/v1/agents/agent-memory-extraction/config')
    } catch (e) { error.value = e.message }
    finally { saving.value = false }
  }

  async function showIndex() {
    const params = scope()
    if (!params) return
    const version = ++detailVersion
    mode.value = 'index'
    detailLoading.value = true
    detailError.value = ''
    indexText.value = ''
    try {
      const data = await request('/v1/memories/index?' + params)
      if (version === detailVersion) indexText.value = data.markdown || '当前范围没有有效记忆。'
    } catch (e) { if (version === detailVersion) detailError.value = e.message }
    finally { if (version === detailVersion) detailLoading.value = false }
  }

  function configureAgent() {
    selectedAgentId.value = 'agent-memory-extraction'
    navigate('agent-config')
  }

  function changeScope(value) {
    scopeKind.value = value === 'all' || value === 'global' ? value : 'project'
    spaceId.value = value === 'all' || value === 'global' || value === 'projects' ? '' : value
    void loadMemories()
  }

  function resetFilters() {
    scopeKind.value = 'all'
    spaceId.value = ''
    agentKey.value = ''
    type.value = ''
    status.value = 'active'
    query.value = ''
    vizFocusScope.value = ''
    vizTopic.value = ''
    void loadMemories()
  }

  const ScopePicker = createMemoryPicker('适用范围', changeScope)
  const AgentPicker = createMemoryPicker('Agent 范围', value => { agentKey.value = value; selectSpace(); void loadMemories() })
  const TypePicker = createMemoryPicker('记忆类型', value => { type.value = value; void loadMemories() })
  const StatusPicker = createMemoryPicker('记忆状态', value => { status.value = value; void loadMemories() })
  const SortPicker = createMemoryPicker('排序方式', value => { sort.value = value; void loadMemories() })

  effect(() => { if (activeTab.value === 'memories') void load(); else { cancelSearch(); setDetailOpen(false); vizTooltip.value = null } })
  effect(() => {
    const list = items.value
    const sp = spaces.value
    if (!vizController) return
    const m = vizController.setData(list, sp)
    vizStats.value = { hubs: m.hubs.length, edges: m.edges.length, terms: m.terms.length, topHubs: m.hubs.slice(0, 14) }
    if (peek(vizFocusScope) && !m.hubByScope.has(peek(vizFocusScope))) vizFocusScope.value = ''
  })
  effect(() => { const m = vizMode.value; vizController?.setMode(m) })
  effect(() => { const s = vizHoverScope.value || vizFocusScope.value; vizController?.setHighlightScope(s) })
  effect(() => { const t = vizTopic.value; vizController?.setSelectedTopic(t) })
  effect(() => {
    void vizExpanded.value
    if (vizController) setTimeout(() => { vizController?.resize(); globalThis.RunmarkAmbient?.syncPanels?.() }, 60)
  })

  return component(() => {
    const available = spaces.value.filter(item => (item.agent_key || '') === agentKey.value)
    const selectedSpaces = available.filter(item => (scopeKind.value === 'all' || item.scope === scopeKind.value) && (!spaceId.value || item.id === spaceId.value))
    const counts = selectedSpaces.reduce((total, item) => ({active_count: total.active_count + item.active_count, forgotten_count: total.forgotten_count + item.forgotten_count}), {active_count: 0, forgotten_count: 0})
    const agents = [...new Set(spaces.value.map(item => item.agent_key).filter(Boolean))].sort()
    const current = detail.value
    const currentSpace = spaces.value.find(space => space.id === current?.project_id)
    const filterCount = Number(!!agentKey.value) + Number(!!type.value) + Number(status.value !== 'active')
    const hasFilters = scopeKind.value !== 'all' || filterCount > 0 || !!appliedQuery.value || !!vizFocusScope.value || !!vizTopic.value
    const hasViz = !!globalThis.RunmarkMemoryViz
    const focusScope = vizFocusScope.value
    const activeTopic = vizTopic.value
    const filteredItems = (focusScope || activeTopic)
      ? items.value.filter(item => {
          if (focusScope) {
            const sid = item.scope === 'global' ? 'global' : (item.project_id || 'unknown')
            if (sid !== focusScope) return false
          }
          if (activeTopic) {
            const tokens = globalThis.RunmarkMemoryViz?.extractTokens(item) || []
            const lower = activeTopic.toLowerCase()
            if (!tokens.some(t => t.toLowerCase() === lower) && !String(item.description || '').toLowerCase().includes(lower) && !String(item.name || '').toLowerCase().includes(lower)) return false
          }
          return true
        })
      : items.value
    const tip = vizTooltip.value
    const stats = vizStats.value
    const activeMode = vizMode.value
    return <section className="memory-page">
      <header className="memory-heading">
        <div><h1>记忆<span className="memory-total">{counts.active_count}</span></h1><p>已记住的偏好、协作约定与项目知识。</p></div>
        <div className="memory-actions">
          {config.value ? <span className={'memory-extraction-state' + (config.value.enabled ? ' enabled' : '')}><i />{config.value.enabled ? '自动提取已开启' : '自动提取已关闭'}</span> : null}
          <GlassButton as={Button} size="sm" variant="ghost" onClick={() => load()} disabled={loading.value} aria-label="刷新记忆"><RefreshCw size={15} /></GlassButton>
          <Popover><PopoverTrigger className="memory-tool-trigger" aria-label="记忆管理"><Settings2 size={15} /><span>管理</span></PopoverTrigger><PopoverContent align="end" className="memory-manage-popover"><PanelGlass overlay />
            <GlassButton as={Button} size="sm" variant="ghost" onClick={toggleExtraction} disabled={saving.value || !config.value} aria-pressed={!!config.value?.enabled}>{saving.value ? '保存中…' : config.value?.enabled ? '关闭自动提取' : '开启自动提取'}</GlassButton>
            <GlassButton as={Button} size="sm" variant="ghost" onClick={configureAgent}>记忆提取设置</GlassButton>
            <GlassButton as={Button} size="sm" variant="ghost" onClick={showIndex}>查看短索引</GlassButton>
          </PopoverContent></Popover>
        </div>
      </header>
      {error.value ? <div className="memory-error" role="alert">{error.value}</div> : null}
      <div className="memory-toolbar">
        <PanelGlass />
        <form className="memory-search" onSubmit={event => { event.preventDefault(); if (!composing) void loadMemories() }}><Search size={16} /><Input aria-label="搜索记忆" placeholder="搜索偏好、约定或项目知识…" value={query.value} onInput={searchInput} onCompositionStart={() => { composing = true; cancelSearch() }} onCompositionEnd={event => { composing = false; searchInput(event) }} /><GlassButton as={Button} size="sm" type="submit" variant="ghost">搜索</GlassButton></form>
        <ScopePicker className="memory-scope-picker" value={spaceId.value || (scopeKind.value === 'project' ? 'projects' : scopeKind.value)} options={[{value: 'all', label: '所有范围'}, {value: 'global', label: '全局记忆'}, {value: 'projects', label: '所有项目'}, ...available.filter(item => item.scope === 'project').map((item, index) => ({value: item.id, label: spaceLabel(item), separatorBefore: index === 0}))]} />
        <Popover><PopoverTrigger className={'memory-tool-trigger' + (filterCount ? ' active' : '')}><SlidersHorizontal size={15} />筛选{filterCount ? <span className="memory-filter-count">{filterCount}</span> : null}</PopoverTrigger><PopoverContent align="end" className="memory-filter-popover"><PanelGlass overlay />
          <label>归属 Agent</label><AgentPicker value={agentKey.value} options={[{value: '', label: '共享记忆'}, ...agents.map(key => ({value: key, label: key}))]} />
          <label>内容类型</label><TypePicker value={type.value} options={[{value: '', label: '全部类型'}, ...Object.entries(TYPES).map(([value, label]) => ({value, label}))]} />
          <label>记忆状态</label><StatusPicker value={status.value} options={[{value: 'active', label: '有效记忆 · ' + counts.active_count}, {value: 'forgotten', label: '已遗忘 · ' + counts.forgotten_count}]} />
        </PopoverContent></Popover>
      </div>
      {hasViz ? <section className={'memory-viz-stage' + (vizExpanded.value ? ' memory-viz-stage--expanded' : '')} aria-label="记忆可视化观测台">
        <PanelGlass />
        <div className="memory-viz-hud-top">
          <div className="memory-viz-tabs" data-glass-host="" role="tablist" aria-label="可视化模式">
            {GlassLens ? <GlassLens value={activeMode} orientation="horizontal" /> : null}
            {VIZ_MODES.map(m => <button key={m.key} type="button" role="tab" aria-selected={activeMode === m.key} className={'memory-viz-tab' + (activeMode === m.key ? ' is-active' : '')} onClick={() => { vizMode.value = m.key }}>
              {activeMode === m.key ? <span data-glass-highlight="" /> : null}
              <span className="memory-viz-tab-inner">
                {m.key === 'graph' ? <ShareIcon size={13} /> : m.key === 'planet' ? <OrbitIcon size={13} /> : <CloudIcon size={13} />}
                <span>{m.label}</span>
              </span>
            </button>)}
          </div>
          <div className="memory-viz-legend" aria-label="按类型筛选">
            {Object.entries(TYPES).map(([key, label]) => <button key={key} type="button" className={'memory-viz-legend-pill' + (type.value === key ? ' is-active' : '')} onClick={() => { type.value = type.value === key ? '' : key; void loadMemories() }}>
              <i style={{ background: TYPE_COLORS[key] }} /><span>{label}</span>
            </button>)}
          </div>
          <div className="memory-viz-tools">
            {activeMode === 'planet' ? <button type="button" className="memory-viz-icon-btn" title={vizSpinning.value ? '暂停自转' : '继续自转'} aria-label={vizSpinning.value ? '暂停自转' : '继续自转'} onClick={() => { if (vizController) vizSpinning.value = vizController.toggleSpin() }}>{vizSpinning.value ? <PauseIcon size={13} /> : <PlayIcon size={13} />}</button> : null}
            {activeMode !== 'cloud' ? <button type="button" className="memory-viz-icon-btn" title="重置视角" aria-label="重置视角" onClick={() => { vizFocusScope.value = ''; vizController?.resetView() }}><ResetIcon size={13} /></button> : null}
            <button type="button" className="memory-viz-icon-btn" title={vizExpanded.value ? '收起画布' : '展开画布'} aria-label={vizExpanded.value ? '收起画布' : '展开画布'} onClick={() => { vizExpanded.value = !vizExpanded.value }}>{vizExpanded.value ? <ShrinkIcon size={13} /> : <ExpandIcon size={13} />}</button>
          </div>
        </div>
        <div className="memory-viz-canvas-wrap">
          <canvas className="memory-viz-canvas" ref={mountVizCanvas} />
          {!items.value.length && !loading.value ? <div className="memory-viz-empty">当前筛选下暂无可视化的记忆节点</div> : null}
          {activeTopic ? <div className="memory-viz-active-topic"><span>概念聚焦：{activeTopic}</span><span className="digits">{filteredItems.length} 条</span><button type="button" aria-label="清除概念筛选" onClick={() => { vizTopic.value = '' }}><X size={12} /></button></div> : null}
          {tip ? <div className="memory-viz-tooltip" style={{ left: tip.x + 'px', top: tip.y + 'px' }}>
            {tip.kind === 'node' ? <>
              <div className="memory-viz-tip-head"><span className="memory-viz-tip-type" style={{ color: tip.node.color }}><i style={{ background: tip.node.color }} />{TYPES[tip.node.type] || '记忆'}</span><span className="memory-viz-tip-scope">{tip.node.scopeLabel}</span></div>
              <p className="memory-viz-tip-desc">{tip.node.item.status === 'forgotten' ? tip.node.item.name : tip.node.item.description}</p>
              <div className="memory-viz-tip-meta"><span>召回 {tip.node.recall} 次</span>{tip.node.degree ? <span>关联 {tip.node.degree} 条</span> : null}<span className="memory-viz-tip-cta">点击查看正文</span></div>
            </> : tip.kind === 'hub' ? <>
              <div className="memory-viz-tip-head"><span className="memory-viz-tip-type" style={{ color: tip.hub.color }}><i style={{ background: tip.hub.color }} />{tip.hub.isGlobal ? '全局记忆核' : '项目星团'}</span><span className="memory-viz-tip-scope">{tip.hub.count} 条</span></div>
              <p className="memory-viz-tip-desc">{tip.hub.label}</p>
              <div className="memory-viz-tip-meta"><span>累计召回 {tip.hub.totalRecall} 次</span><span className="memory-viz-tip-cta">点击聚焦此范围</span></div>
            </> : tip.kind === 'word' ? <>
              <div className="memory-viz-tip-head"><span className="memory-viz-tip-type" style={{ color: tip.word.color }}><i style={{ background: tip.word.color }} />高频概念</span><span className="memory-viz-tip-scope">{tip.word.count} 条记忆</span></div>
              <p className="memory-viz-tip-desc">{tip.word.term}</p>
              <div className="memory-viz-tip-meta"><span>累计召回 {tip.word.totalRecall} 次</span>{tip.word.topScopes?.length ? <span>{tip.word.topScopes.join(' / ')}</span> : null}<span className="memory-viz-tip-cta">点击筛选相关记忆</span></div>
            </> : null}
          </div> : null}
        </div>
        <div className="memory-viz-hud-bottom">
          <div className="memory-viz-scope-rail" aria-label="记忆星团快捷聚焦">
            <button type="button" className={'memory-viz-scope-chip' + (!focusScope ? ' is-active' : '')} onMouseEnter={() => { vizHoverScope.value = '' }} onClick={() => { vizFocusScope.value = ''; vizController?.resetView() }}>
              <span>全部星域</span><span className="digits">{items.value.length}</span>
            </button>
            {stats.topHubs.map(h => <button key={h.scopeId} type="button" className={'memory-viz-scope-chip' + (focusScope === h.scopeId ? ' is-active' : '')} onMouseEnter={() => { vizHoverScope.value = h.scopeId }} onMouseLeave={() => { vizHoverScope.value = '' }} onClick={() => toggleFocusScope(h.scopeId)}>
              <i style={{ background: h.color }} /><span>{h.label}</span><span className="digits">{h.count}</span>
            </button>)}
          </div>
          <div className="memory-viz-telemetry digits">
            <span>{items.value.length} 节点</span>
            {activeMode === 'cloud' ? <span>{stats.terms} 概念</span> : <span>{stats.edges} 关联</span>}
            <span className="memory-viz-hint">{activeMode === 'graph' ? '滚轮缩放 · 拖拽节点' : activeMode === 'planet' ? '拖拽旋转星球 · 点击星标' : '点击词条筛选相关记忆'}</span>
            {vizHydrating.value ? <span className="memory-viz-hydrating">同步全量…</span> : null}
          </div>
        </div>
      </section> : null}
      <div className="memory-feed-heading">
        <h2>{status.value === 'forgotten' ? '已遗忘的记忆' : hasFilters ? '筛选结果' : '最近记住的事'}<span>{filteredItems.length ? '已显示 ' + filteredItems.length + ' 条' : ''}</span></h2>
        {hasFilters ? <GlassButton as={Button} size="sm" variant="ghost" onClick={resetFilters}><X size={13} />清除筛选</GlassButton> : null}<SortPicker value={sort.value} options={[{value: 'updated', label: '最近更新'}, {value: 'recall_asc', label: '召回次数从少到多'}, {value: 'recall_desc', label: '召回次数从多到少'}]} />
      </div>
      {mode.value === 'index' ? <section className="memory-index" aria-label="记忆短索引"><PanelGlass /><div><h2>记忆短索引</h2><GlassButton as={Button} size="sm" variant="ghost" aria-label="关闭短索引" onClick={() => { ++detailVersion; detailLoading.value = false; mode.value = 'detail'; detail.value = null }}><X size={15} /></GlassButton></div>{detailLoading.value ? <p className="memory-muted">读取中…</p> : detailError.value ? <p role="alert" className="memory-error">{detailError.value}</p> : <pre className="memory-code">{indexText.value}</pre>}</section> : null}
      <div className="memory-feed" aria-label="记忆列表" aria-busy={loading.value}>
        {loading.value && !filteredItems.length ? <div className="memory-placeholder" role="status"><PanelGlass />正在读取记忆…</div> : null}
        {!loading.value && !filteredItems.length ? <div className="memory-placeholder"><PanelGlass /><h3>{hasFilters ? '没有匹配的记忆' : '还没有记忆'}</h3><p>{hasFilters ? '试试其他关键词，或清除筛选条件。' : '在对话中说「请记住」，把值得下次继续使用的偏好和约定留在这里。'}</p></div> : null}
        {filteredItems.map(item => {
          const space = spaces.value.find(space => space.id === item.project_id)
          const project = space || {label: item.project_id}
          const recall = item.recall_count || 0
          return <article key={item.id} className="memory-card" data-type={item.type}>
            <PanelGlass />
            <button className="memory-card-summary" aria-haspopup="dialog" onClick={event => openMemory(item, event)}>
              <div className="memory-card-top"><span className="memory-type"><i />{TYPES[item.type]}</span><span className="memory-card-scope" title={item.scope === 'global' ? '适用于所有项目' : spaceLabel(project)}>{item.scope === 'global' ? <Globe2 size={12} /> : <Folder size={12} />}{item.scope === 'global' ? '全局记忆' : shortProjectLabel(project)}</span></div>
              <h3>{item.status === 'forgotten' ? item.name : item.description}</h3>
              <div className="memory-card-id" title={item.name}>{item.name}</div>
              <div className="memory-card-footer"><time dateTime={item.updated_at}>{formatDateTime(item.updated_at)}</time><span className={recall >= 10 ? 'memory-recall-hot' : undefined} title={item.last_recalled_at ? '最近召回：' + formatDateTime(item.last_recalled_at) : '尚无召回记录'}>召回 {recall} 次</span><span>{item.agent_key || ''}</span><span className="memory-read-label">查看详情<ArrowUpRight size={13} /></span></div>
            </button>
          </article>
        })}
      </div>
      {cursor.value ? <div className="memory-load-more"><GlassButton as={Button} size="sm" variant="outline" disabled={loading.value} onClick={() => loadMemories(true)}>{loading.value ? '正在读取…' : '查看更多记忆'}<ChevronDown size={14} /></GlassButton></div> : null}
      <Dialog open={detailOpen.value} onOpenChange={setDetailOpen}><DialogContent className="memory-detail-dialog" data-type={current?.type} onCloseAutoFocus={event => { if (detailTrigger?.isConnected) { event.preventDefault(); detailTrigger.focus({preventScroll: true}) } }}>
        <div className="memory-dialog-content" aria-live="polite" aria-busy={detailLoading.value}>
          <div className="memory-dialog-split">
            <div className="memory-dialog-main">
              <DialogHeader className="memory-dialog-header">
                {current ? <div className="memory-card-top"><span className="memory-type"><i />{TYPES[current.type]}</span><span className="memory-card-scope" title={currentSpace ? spaceLabel(currentSpace) : ''}>{current.scope === 'global' ? <Globe2 size={13} /> : <Folder size={13} />}{current.scope === 'global' ? '全局记忆' : shortProjectLabel(currentSpace || {label: current.project_id})}</span></div> : null}
                <DialogTitle className="memory-dialog-title">{current ? current.status === 'forgotten' ? current.name : current.description : '记忆详情'}</DialogTitle>
                <DialogDescription className="memory-dialog-id">{current?.name}</DialogDescription>
                {current ? <div className="memory-dialog-meta"><time dateTime={current.updated_at}>{formatDateTime(current.updated_at)}</time><span>r{current.revision}</span><span>召回 {current.recall_count || 0} 次{current.last_recalled_at ? ' · 最近 ' + formatDateTime(current.last_recalled_at) : ''}</span>{current.agent_key ? <span>{current.agent_key}</span> : null}</div> : null}
              </DialogHeader>
              <div className="memory-dialog-body-wrap">
                {detailLoading.value ? <p className="memory-muted" role="status">正在读取正文…</p> : detailError.value ? <div className="memory-error" role="alert">{detailError.value}<GlassButton as={Button} size="sm" variant="ghost" onClick={() => readMemory(current)}>重试</GlassButton></div> : current?.status === 'forgotten' ? <p className="memory-muted">正文已移除。如需恢复，请在新对话中明确要求重新保存完整事实。</p> : current ? <div className="memory-body">{current.body}</div> : null}
              </div>
            </div>
            <section className="memory-dialog-sources" aria-label="来源与修订历史">
              <h3>来源与修订<span className="digits">{current?.sources?.length || 0} 条记录</span></h3>
              <div className="memory-sources">
                {detailLoading.value ? <p className="memory-muted">读取历史记录…</p> : !(current?.sources || []).length ? <p className="memory-muted">暂无来源与修订记录。</p> : (current.sources || []).map(source => <div key={source.revision} className="memory-source-card">
                  <div className="memory-source-head"><span className="memory-source-rev digits">r{source.revision}</span><time>{formatDateTime(source.created_at)}</time>{source.available ? <a href={'#/sessions/' + encodeURIComponent(source.session_id)}>来源会话<ArrowUpRight size={12} /></a> : <span className="memory-muted">来源已不可用</span>}</div>
                  {source.assessment ? <details className="memory-assessment"><summary>判断依据</summary><blockquote>{source.assessment.quote}</blockquote><p>留存：{source.assessment.retention_reason}</p><p>范围：{source.assessment.scope_reason}</p></details> : null}
                </div>)}
              </div>
            </section>
          </div>
        </div>
        <div className="memory-dialog-footer"><DialogClose asChild><GlassButton as={Button} size="sm" variant="outline">关闭</GlassButton></DialogClose></div>
      </DialogContent></Dialog>
      <details className="memory-help"><PanelGlass /><summary>范围与使用方式</summary><p>记忆跨机器共享。全局适用于所有项目；项目随仓库共享。选择命名 Agent 后，只查看它的专属记忆。内容类型与适用范围相互独立。</p><p>召回次数从该功能启用后开始统计，包括接口读取正文和自动召回返回的正文；短索引、列表、管理页面查看及后台整理不计入。次数不能直接代表记忆的重要性。</p><p>自动提取处理开启后的新增对话。OpenCode V2 配置 <code>memoryEnabled=true</code> 后，新会话一次加载适用范围的短索引，详情按需读取。当前明确要求和当前事实始终优先。</p></details>
    </section>
  })
}

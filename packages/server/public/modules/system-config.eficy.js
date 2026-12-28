import { batch, component, computed, effect, peek, signal } from 'eficy'

const PanelGlass = globalThis.RunmarkGlass?.PanelGlass || (() => null)

const GlassButton = globalThis.RunmarkGlass?.RunmarkButton || 'button'

const CURSOR_CONFIG_ID = 'cursor-billing'
const BRIDGE_ID = 'runmark-bridge'

export function createSystemConfigPage(ctx) {
  const {
    apiFetch,
    selectedProviderId,
    expandedHistoryIds,
    advancedOpen,
    openConfig,
    activeTab,
    cursorStatus,
    cursorDialogOpen,
    providerDialogOpen,
    fetchCursorStatus,
    SectionTitle,
    Button,
    Input,
    Label,
    Dialog,
    DialogClose,
    DialogContent,
    DialogDescription,
    DialogFooter,
    DialogHeader,
    DialogTitle,
  } = ctx

  const providers = signal([])
  const models = signal([])
  const bridge = signal(null)
  const bridgeNotice = signal('')
  const bridgeNoticeTone = signal('info')
  const bridgeAction = signal('')
  const mergeRecords = signal(null)
  const bridgeDeviceBusyId = signal('')
  const inviteCode = signal('')
  const inviteExpiresAt = signal('')
  const inviteCopied = signal(false)
  const inviteNow = signal(Date.now())
  let inviteDevices = []
  const joinCode = signal('')
  const limitDraft = signal('')
  const secondsDraft = signal('')
  const settingsDirty = signal(false)
  const removeDeviceTarget = signal(null)
  const removeDeviceError = signal('')
  const bridgeSelected = computed(() => selectedProviderId.value === BRIDGE_ID)
  let focusedSection = ''
  effect(() => {
    if (activeTab.value !== 'system-config' || !bridgeSelected.value || !bridge.value) {
      focusedSection = ''
      return
    }
    const id = Object.keys(expandedHistoryIds.value).at(-1)
    const target = advancedOpen.value ? 'bridge-advanced' : id ? `bridge-device-${id}` : ''
    if (!target) { focusedSection = ''; return }
    if (target === focusedSection) return
    const frame = requestAnimationFrame(() => {
      const section = document.getElementById(target)
      if (!section) return
      focusedSection = target
      section.scrollIntoView({ block: 'center' })
    })
    return () => cancelAnimationFrame(frame)
  })
  let bridgeLoading = false
  let copyResetTimer = 0

  function parseStrictInt(raw) {
    const text = String(raw ?? '').trim()
    if (!/^\d+$/.test(text)) return null
    const num = Number(text)
    return Number.isSafeInteger(num) ? num : null
  }

  function safeInt(val, min, max, fallback) {
    const num = Number(val)
    if (!Number.isInteger(num) || num < min || num > max) return fallback
    return num
  }

  function formatBytes(bytes) {
    const n = Math.max(0, Number(bytes) || 0)
    if (n >= 1073741824) return (n / 1073741824).toFixed(2) + ' GiB'
    if (n >= 1048576) return (n / 1048576).toFixed(1) + ' MiB'
    if (n >= 1024) return Math.round(n / 1024) + ' KiB'
    return n + ' B'
  }

  function formatBridgeTime(iso) {
    if (!iso) return '暂无'
    const dt = new Date(iso)
    if (Number.isNaN(dt.getTime())) return '暂无'
    const now = new Date()
    const sameDay = dt.getFullYear() === now.getFullYear() && dt.getMonth() === now.getMonth() && dt.getDate() === now.getDate()
    const hh = String(dt.getHours()).padStart(2, '0')
    const mm = String(dt.getMinutes()).padStart(2, '0')
    const ss = String(dt.getSeconds()).padStart(2, '0')
    if (sameDay) return '今天 ' + hh + ':' + mm + ':' + ss
    return `${dt.getFullYear()}/${String(dt.getMonth() + 1).padStart(2, '0')}/${String(dt.getDate()).padStart(2, '0')} ${hh}:${mm}`
  }

  function formatCountdown(ms) {
    const sec = Math.max(0, Math.ceil(ms / 1000))
    const m = Math.floor(sec / 60)
    const s = sec % 60
    return String(m).padStart(2, '0') + ':' + String(s).padStart(2, '0')
  }

  const historyLabels = {
    sessions:'会话', messages:'消息', turns:'推理', tool_calls:'工具调用', native_sessions:'原生会话',
    otlp_projections:'追踪关联', ingest_events:'上报事件', matter_archives:'事项', matter_sessions:'事项会话',
    matter_workflow:'事项状态', matter_workflow_events:'状态变更', memories:'记忆', memory_sources:'记忆来源',
    memory_operations:'记忆操作', memory_recall_stats:'召回统计', session_summaries:'会话摘要',
    project_boards:'项目看板', bridge_conflicts:'冲突版本',
  }
  const historyPct = p => p.total ? Math.min(100, Math.floor(p.done * 1000 / p.total) / 10) : 0
  const historyCount = p => `${p.done.toLocaleString()} / ${p.total.toLocaleString()}`
  function historyEta(seconds) {
    if (!seconds) return '估算中'
    const minutes = Math.ceil(seconds / 60)
    if (seconds < 60) return `约 ${seconds} 秒`
    if (minutes < 60) return `约 ${minutes} 分钟`
    return `约 ${Math.floor(minutes / 60)} 小时` + (minutes % 60 ? ` ${minutes % 60} 分钟` : '')
  }
  function progressSummary(item) {
    if (item?.scanning) return {isBaseline:false,pct:0,primary:'合并历史',detail:'保留两端已有记录'}
    if (item?.pending) return {isBaseline:false,pct:0,primary:`待上传 ${item.pending} 条`,detail:'本机已保存，连接后自动合并'}
    const total = Math.max(0, Number(item?.total) || 0)
    const bytes = Math.max(0, Number(item?.bytes) || 0)
    if (total > 0) {
      const pct = Math.min(100, Math.max(0, Math.round((bytes / total) * 100)))
      return {
        isBaseline: true,
        pct,
        primary: `首次同步 ${pct}%`,
        detail: `${formatBytes(Math.min(bytes, total))} / ${formatBytes(total)}`,
      }
    }
    const pending = item?.remaining ?? Math.max(0, (Number(item?.head) || 0) - (Number(item?.cursor) || 0))
    if (pending > 0) {
      return {
        isBaseline: false,
        pct: 0,
        primary: `待同步 ${pending} 条`,
        detail: item?.enabled === false ? '恢复后继续同步' : '正在接收更新',
      }
    }
    if (item?.lastOk && !item.error && item.enabled && !/中断|重试/.test(item.phase)) {
      return {
        isBaseline: false,
        pct: 100,
        primary: '已同步',
        detail: '暂无待同步变更',
      }
    }
    return {
      isBaseline: false,
      pct: 0,
      primary: item?.enabled === false ? '已暂停' : '等待连接',
      detail: '连接后自动同步',
    }
  }

  function bridgeStateClass(item, isPrimaryOverview = false) {
    if (!item) return 'provider-config-state'
    const phase = String(item.phase || '')
    if (item.error || /中断|失败|异常|错误/.test(phase)) return 'provider-config-state provider-config-state--err'
    if (/重试|过期/.test(phase)) return 'provider-config-state provider-config-state--warn'
    if (item.enabled === false || /暂停|未配对|待配对/.test(phase)) return 'provider-config-state'
    if (isPrimaryOverview) {
      const devices = Array.isArray(item.devices) ? item.devices : []
      if (item.lastOk || devices.some((d) => d.enabled && d.lastOk && !d.error) || /已连接|同步中|已同步|正常/.test(phase)) {
        return 'provider-config-state provider-config-state--ok'
      }
      return 'provider-config-state'
    }
    if (item.lastOk || /已连接|同步中|已同步|校验基线|接收基线|生成基线/.test(phase)) {
      return 'provider-config-state provider-config-state--ok'
    }
    return 'provider-config-state'
  }

  function syncSettingsDraftFromStatus(status, force = false) {
    if (!status) return
    if (!force && peek(settingsDirty)) return
    batch(() => {
      limitDraft.value = String(safeInt(status.limitKiB, 64, 16384, 512))
      secondsDraft.value = String(safeInt(status.seconds, 1, 3600, 5))
      settingsDirty.value = false
    })
  }

  function applyBridgeStatus(status, { forceDraft = false } = {}) {
    if (peek(inviteCode) && (!status.enabled || status.devices?.some(d => !inviteDevices.includes(d.id)))) {
      inviteCode.value = ''
      inviteExpiresAt.value = ''
      setBridgeNotice(status.enabled ? '新设备已连接' : '')
    }
    bridge.value = status
    syncSettingsDraftFromStatus(status, forceDraft)
  }

  function setBridgeNotice(message, tone = 'info') {
    batch(() => {
      bridgeNotice.value = message
      bridgeNoticeTone.value = tone
    })
  }

  async function postBridge(action, body = {}) {
    const res = await apiFetch('/v1/bridge/' + action, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Runmark-Admin': 'bridge' },
      body: JSON.stringify(body),
    })
    const data = await res.json().catch(() => ({}))
    if (!res.ok) throw new Error(data.error || '操作失败，请稍后重试')
    return data
  }

  async function loadBridge(silent = false) {
    if (bridgeLoading) return
    bridgeLoading = true
    try {
      const res = await apiFetch('/v1/bridge/status', { cache: 'no-store' })
      if (res.status === 404) {
        bridge.value = null
        if (peek(selectedProviderId) === BRIDGE_ID) {
          const fallback = peek(providers)[0]?.id || CURSOR_CONFIG_ID
          openConfig(fallback, {}, { replace: true })
        }
        return
      }
      if (!res.ok) {
        if (!silent) setBridgeNotice('暂时无法读取同步状态', 'error')
        return
      }
      const status = await res.json()
      applyBridgeStatus(status)
      if (peek(bridgeNoticeTone) === 'error' && peek(bridgeNotice) === '暂时无法读取同步状态') {
        setBridgeNotice('', 'info')
      }
    } catch {
      if (!silent) setBridgeNotice('暂时无法读取同步状态', 'error')
    } finally {
      bridgeLoading = false
    }
  }

  effect(() => {
    if (activeTab.value !== 'system-config') return
    loadBridge(true)
    const timer = setInterval(() => {
      if (peek(activeTab) === 'system-config' && peek(bridgeSelected)) {
        loadBridge(true)
      }
    }, 2000)
    return () => clearInterval(timer)
  })

  effect(() => {
    const expires = inviteExpiresAt.value
    if (!expires) return
    inviteNow.value = Date.now()
    const timer = setInterval(() => {
      const now = Date.now()
      inviteNow.value = now
      if (now >= new Date(expires).getTime()) clearInterval(timer)
    }, 1000)
    return () => clearInterval(timer)
  })

  async function createBridgeInvite() {
    if (peek(bridgeAction)) return
    bridgeAction.value = 'invite'
    setBridgeNotice('', 'info')
    try {
      const data = await postBridge('invite', {})
      inviteDevices = (peek(bridge)?.devices || []).map(d => d.id)
      clearTimeout(copyResetTimer)
      batch(() => {
        inviteCode.value = data.code || ''
        inviteExpiresAt.value = data.expiresAt || ''
        inviteCopied.value = false
        inviteNow.value = Date.now()
      })
      loadBridge(true)
    } catch (err) {
      setBridgeNotice(err.message || '生成配对码失败', 'error')
    } finally {
      bridgeAction.value = ''
    }
  }

  async function copyInviteCode() {
    const code = peek(inviteCode)
    if (!code) return
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(code)
      } else {
        const ta = document.createElement('textarea')
        ta.value = code
        ta.setAttribute('readonly', '')
        ta.style.position = 'fixed'
        ta.style.opacity = '0'
        document.body.appendChild(ta)
        ta.select()
        const ok = document.execCommand('copy')
        document.body.removeChild(ta)
        if (!ok) throw new Error('copy failed')
      }
      inviteCopied.value = true
      clearTimeout(copyResetTimer)
      copyResetTimer = setTimeout(() => { inviteCopied.value = false }, 2200)
    } catch {
      setBridgeNotice('复制失败，请手动选中配对码复制', 'error')
    }
  }

  async function submitJoinCode(e) {
    if (e && typeof e.preventDefault === 'function') e.preventDefault()
    const code = peek(joinCode).trim()
    if (!code) {
      setBridgeNotice('请先粘贴另一台设备生成的配对码', 'error')
      return
    }
    if (peek(bridgeAction)) return
    bridgeAction.value = 'join'
    setBridgeNotice('', 'info')
    try {
      const status = await postBridge('join', { code })
      batch(() => {
        joinCode.value = ''
        applyBridgeStatus(status, { forceDraft: true })
      })
      setBridgeNotice('配对成功，正在同步', 'ok')
    } catch (err) {
      setBridgeNotice(err.message || '配对失败，请确认配对码是否有效', 'error')
    } finally {
      bridgeAction.value = ''
    }
  }

  async function triggerBridgeSync() {
    if (peek(bridgeAction)) return
    bridgeAction.value = 'sync'
    setBridgeNotice('', 'info')
    try {
      const status = await postBridge('sync', {})
      applyBridgeStatus(status)
      setBridgeNotice('已触发立即同步', 'ok')
    } catch (err) {
      setBridgeNotice(err.message || '触发同步失败', 'error')
    } finally {
      bridgeAction.value = ''
    }
  }

  async function toggleBridgeEnabled() {
    const info = peek(bridge)
    if (!info || peek(bridgeAction)) return
    bridgeAction.value = 'toggle'
    setBridgeNotice('', 'info')
    try {
      const nextEnabled = !info.enabled
      const status = await postBridge('settings', {
        limitKiB: safeInt(info.limitKiB, 64, 16384, 512),
        seconds: safeInt(info.seconds, 1, 3600, 5),
        enabled: nextEnabled,
      })
      applyBridgeStatus(status)
      setBridgeNotice(nextEnabled ? '已恢复同步' : '已暂停同步', 'ok')
    } catch (err) {
      setBridgeNotice(err.message || '切换同步状态失败', 'error')
    } finally {
      bridgeAction.value = ''
    }
  }

  function validateSettingsDraft(info) {
    const replica = info?.role !== 'primary'
    const limitKiB = parseStrictInt(limitDraft.value)
    if (limitKiB === null || limitKiB < 64 || limitKiB > 16384) {
      return { valid: false, message: '传输上限需为 64–16384 之间的整数（KiB/s）' }
    }
    if (replica) {
      const seconds = parseStrictInt(secondsDraft.value)
      if (seconds === null || seconds < 1 || seconds > 3600) {
        return { valid: false, message: '同步间隔需为 1–3600 之间的整数（秒）' }
      }
      return { valid: true, limitKiB, seconds }
    }
    return { valid: true, limitKiB, seconds: safeInt(info?.seconds, 1, 3600, 5) }
  }

  async function saveBridgeSettings(e) {
    if (e && typeof e.preventDefault === 'function') e.preventDefault()
    const info = peek(bridge)
    if (!info || peek(bridgeAction)) return
    const check = validateSettingsDraft(info)
    if (!check.valid) {
      setBridgeNotice(check.message, 'error')
      return
    }
    bridgeAction.value = 'settings'
    setBridgeNotice('', 'info')
    try {
      const status = await postBridge('settings', {
        limitKiB: check.limitKiB,
        seconds: check.seconds,
        enabled: Boolean(info.enabled),
      })
      applyBridgeStatus(status, { forceDraft: true })
      setBridgeNotice('高级设置已保存', 'ok')
    } catch (err) {
      setBridgeNotice(err.message || '保存设置失败', 'error')
    } finally {
      bridgeAction.value = ''
    }
  }

  function toggleHistoryExpanded(deviceId) {
    const cur = peek(expandedHistoryIds)
    openConfig(BRIDGE_ID, { ...cur, [deviceId]: !cur[deviceId] }, { advanced: peek(advancedOpen) })
  }

  async function mutateBridgeDevice(device, action) {
    if (!device?.id || peek(bridgeDeviceBusyId)) return
    bridgeDeviceBusyId.value = device.id
    if (action === 'remove') removeDeviceError.value = ''
    setBridgeNotice('', 'info')
    try {
      const status = await postBridge('device', { id: device.id, action })
      applyBridgeStatus(status)
      if (action === 'remove') {
        removeDeviceTarget.value = null
        removeDeviceError.value = ''
        const curExpanded = peek(expandedHistoryIds)
        if (curExpanded[device.id]) {
          const nextExpanded = { ...curExpanded }
          delete nextExpanded[device.id]
          if (peek(bridgeSelected)) openConfig(BRIDGE_ID, nextExpanded, { replace: true, advanced: peek(advancedOpen) })
        }
        setBridgeNotice(`已移除设备「${device.name || '未命名设备'}」`, 'ok')
      } else {
        setBridgeNotice(action === 'pause' ? `已暂停「${device.name || '未命名设备'}」同步` : `已恢复「${device.name || '未命名设备'}」同步`, 'ok')
      }
    } catch (err) {
      const msg = err.message || '设备操作失败'
      if (action === 'remove') removeDeviceError.value = msg
      else setBridgeNotice(msg, 'error')
    } finally {
      bridgeDeviceBusyId.value = ''
    }
  }

  const BridgePanel = component(() => {
    const info = bridge.value
    if (!info) return null
    const replica = info.role === 'replica'
    const peer = info.role === 'peer'
    const devices = Array.isArray(info.devices) ? info.devices : []
    const paired = Boolean(info.paired)
    const action = bridgeAction.value
    const busy = Boolean(action)
    const deviceBusy = bridgeDeviceBusyId.value
    const statusClass = bridgeStateClass(info, !replica)

    const code = inviteCode.value
    const expiresAtMs = inviteExpiresAt.value ? new Date(inviteExpiresAt.value).getTime() : 0
    const remainingMs = expiresAtMs ? Math.max(0, expiresAtMs - inviteNow.value) : 0
    const inviteExpired = Boolean(code && expiresAtMs && remainingMs <= 0)

    const settingsValidation = validateSettingsDraft(info)
    const activeDeviceCount = devices.filter((d) => d.enabled).length
    const replicaProg = progressSummary(info)

    const limitEffective = safeInt(info.limitKiB, 64, 16384, 512)
    const secondsEffective = safeInt(info.seconds, 1, 3600, 5)
    const advancedSummary = replica || peer
      ? `限速 ${limitEffective} KiB/s · 每 ${secondsEffective} 秒同步`
      : `限速 ${limitEffective} KiB/s（所有设备共享）`

    return (
      <section className="provider-editor panel-card">
        <PanelGlass />
        <div className="provider-editor-head">
          <div>
            <div className="agent-editor-kicker">Runmark</div>
            <h3>跨机同步</h3>
            <p>
              {peer ? '对话、记忆和事项会双向合并，并继续同步到双方已配对的其他设备。' : '对话、事项和记忆在已配对设备间端到端加密同步。'}
            </p>
          </div>
          <span className={statusClass}>{info.phase || (info.enabled ? '已启用' : '已暂停')}</span>
        </div>

        {!replica ? (
          <>
            <div className="bridge-hero-card">
              <div className="bridge-hero-top">
                <div className="cursor-config-main">
                  <ConfigIcon type="sync" />
                  <div>
                    <div className="cursor-config-title">配对新设备</div>
                    <div className="cursor-config-sub">将配对码粘贴到另一台设备。每个码限用一次，10 分钟内有效。</div>
                  </div>
                </div>
                <div className="bridge-hero-actions">
                  {devices.length ? <GlassButton
                    type="button"
                    className="mock-action-btn"
                    disabled={busy}
                    onClick={() => toggleBridgeEnabled()}
                  >
                    {action === 'toggle' ? '处理中…' : (info.enabled ? '暂停同步' : '恢复同步')}
                  </GlassButton> : null}
                  <GlassButton
                    type="button"
                    className="mock-action-btn mock-action-btn--primary"
                    disabled={busy || (!info.enabled && !!devices.length)}
                    onClick={() => createBridgeInvite()}
                  >
                    {action === 'invite' ? '生成中…' : (code && !inviteExpired ? '重新生成' : '生成配对码')}
                  </GlassButton>
                </div>
              </div>

              {code ? (
                <div className={'bridge-invite-box' + (inviteExpired ? ' bridge-invite-box--expired' : '')}>
                  <div className="bridge-invite-code-row">
                    <div
                      className="bridge-code-display"
                      tabIndex={0}
                      role="textbox"
                      aria-readonly="true"
                      aria-label="一次性配对码"
                      onClick={(e) => {
                        const sel = window.getSelection()
                        if (!sel) return
                        const range = document.createRange()
                        range.selectNodeContents(e.currentTarget)
                        sel.removeAllRanges()
                        sel.addRange(range)
                      }}
                    >
                      {code}
                    </div>
                    <GlassButton
                      type="button"
                      className={'mock-action-btn' + (inviteCopied.value ? ' bridge-copy-btn--ok' : ' mock-action-btn--primary')}
                      disabled={inviteExpired}
                      onClick={() => copyInviteCode()}
                    >
                      {inviteCopied.value ? '已复制' : '复制配对码'}
                    </GlassButton>
                  </div>
                  <div className="bridge-invite-meta">
                    <span className="bridge-invite-timer">
                      <i className={'bridge-dot' + (inviteExpired ? ' bridge-dot--warn' : ' bridge-dot--live')} />
                      {inviteExpired
                        ? '配对码已过期，请点击上方「生成配对码」重新获取'
                        : `一次有效 · 剩余 ${formatCountdown(remainingMs)}`}
                    </span>
                    <button
                      type="button"
                      className="bridge-text-btn"
                      onClick={() => {
                        batch(() => {
                          inviteCode.value = ''
                          inviteExpiresAt.value = ''
                          inviteCopied.value = false
                        })
                      }}
                    >
                      收起
                    </button>
                  </div>
                </div>
              ) : null}

              {!info.enabled && devices.length ? (
                <div className="bridge-inline-hint">所有设备已暂停同步。</div>
              ) : null}
            </div>

            <div className="model-list-panel">
              <div className="agent-block-head">
                <SectionTitle
                  title="已配对设备"
                  subtitle={devices.length ? `共 ${devices.length} 台设备 · ${activeDeviceCount} 台已启用` : '在另一台设备粘贴配对码后，设备会显示在这里'}
                />
                {peer && devices.length > 0 ? <GlassButton className="mock-action-btn" disabled={busy || !info.enabled} onClick={() => triggerBridgeSync()}>立即同步</GlassButton> : null}
              </div>

              {devices.length ? (
                <>
                  <div className="bridge-device-header">
                    <span>设备</span>
                    <span>同步进度</span>
                    <span>最近通信</span>
                    <span>状态</span>
                    <span className="bridge-col-right">操作</span>
                  </div>
                  {devices.map((d) => {
                    const prog = progressSummary(d)
                    const scans = d.history?.directions || []
                    const hasHistory = scans.length > 0
                    const historyOpen = hasHistory && Boolean(expandedHistoryIds.value[d.id])
                    const drawerId = `bridge-history-${d.id}`
                    const rowBusy = deviceBusy === d.id
                    const deviceName = d.name || '未命名设备'
                    return (
                      <div key={d.id} id={`bridge-device-${d.id}`} className={'bridge-device-item' + (historyOpen ? ' bridge-device-item--open' : '')}>
                        <div className="bridge-device-row">
                          <div className="bridge-device-name-cell">
                            <ConfigIcon type="device" />
                            <div className="bridge-device-name-copy">
                              <span className="bridge-device-name">{deviceName}</span>
                              {d.error ? <span className="bridge-device-error" title={d.error}>{d.error}</span> : null}
                            </div>
                          </div>
                          <div className="bridge-device-progress">
                            {hasHistory ? (
                              <button
                                type="button"
                                className={'bridge-progress-trigger' + (historyOpen ? ' bridge-progress-trigger--open' : '')}
                                aria-expanded={historyOpen}
                                aria-controls={drawerId}
                                aria-label={`${historyOpen ? '收起' : '展开'} ${deviceName} 历史同步明细`}
                                title={historyOpen ? '收起同步明细' : '查看同步明细'}
                                onClick={() => toggleHistoryExpanded(d.id)}
                              >
                                <span className="bridge-progress-bars">
                                  {scans.map((s) => {
                                    const pct = historyPct(s)
                                    const dirLabel = scans.length > 1
                                      ? (s.direction === 'sending' ? '发送' : '接收')
                                      : (s.direction === 'sending' ? '发送进度' : '接收进度')
                                    return (
                                      <span className="bridge-mini-progress" key={s.direction}>
                                        <span className="bridge-mini-progress-label">
                                          <span className="bridge-mini-progress-title">{dirLabel}</span>
                                          <b className="digits">{pct}%</b>
                                        </span>
                                        <span className="bridge-progress-track" role="progressbar" aria-label={`${dirLabel}历史扫描进度`} aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100}>
                                          <span
                                            className={'bridge-progress-fill' + (s.direction === 'receiving' ? ' bridge-progress-fill--recv' : '')}
                                            style={{ width: `${pct}%` }}
                                          />
                                        </span>
                                      </span>
                                    )
                                  })}
                                </span>
                                <span className="bridge-progress-caret" aria-hidden="true">
                                  <svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                                    <path d="m6 9 6 6 6-6" />
                                  </svg>
                                </span>
                              </button>
                            ) : prog.isBaseline ? (
                              <div className="bridge-mini-progress">
                                <div className="bridge-mini-progress-label">
                                  <span>{prog.primary}</span>
                                  <small>{prog.detail}</small>
                                </div>
                                <div className="bridge-progress-track" role="progressbar" aria-valuenow={prog.pct} aria-valuemin={0} aria-valuemax={100}>
                                  <div className="bridge-progress-fill" style={{ width: `${prog.pct}%` }} />
                                </div>
                              </div>
                            ) : (
                              <span className="bridge-device-progress-text">{prog.primary}</span>
                            )}
                          </div>
                          <span className="bridge-device-time">{formatBridgeTime(d.lastOk)}</span>
                          <span className="bridge-device-status">
                            <span className={bridgeStateClass(d)}>{d.phase || (d.enabled ? '等待连接' : '已暂停')}</span>
                          </span>
                          <span className="bridge-device-actions">
                            <GlassButton
                              type="button"
                              className="mock-action-btn mock-action-btn--sm"
                              disabled={Boolean(deviceBusy) || busy}
                              onClick={() => mutateBridgeDevice(d, d.enabled ? 'pause' : 'resume')}
                            >
                              {rowBusy ? '处理中…' : (d.enabled ? '暂停' : '恢复')}
                            </GlassButton>
                            <GlassButton
                              type="button"
                              className="mock-action-btn mock-action-btn--sm mock-action-btn--danger"
                              disabled={Boolean(deviceBusy) || busy}
                              onClick={() => { removeDeviceError.value = ''; removeDeviceTarget.value = d }}
                            >
                              移除
                            </GlassButton>
                          </span>
                        </div>
                        {historyOpen ? (
                          <div id={drawerId} className="bridge-history-drawer" role="region" aria-label={`${deviceName} 历史同步明细`}>
                            <div className="bridge-history-telemetry">
                              <div className="bridge-history-telemetry-title">
                                <span>历史同步明细</span>
                                {scans.length > 1 ? <span className="bridge-history-tag">双向</span> : null}
                              </div>
                              <div className="bridge-history-telemetry-meta">
                                <span className="bridge-history-metric" title="本次服务启动以来，该设备双向收发的加密数据量及近期平均速度">
                                  <span>本次传输</span>
                                  <b className="digits">{formatBytes(d.history?.bytes)}</b>
                                </span>
                                <span className="bridge-history-sep" aria-hidden="true">·</span>
                                <span className="bridge-history-metric" title="本次服务启动以来，该设备双向收发的加密数据量及近期平均速度">
                                  <span>速率</span>
                                  <b className="digits">{formatBytes(d.history?.speed)}/s</b>
                                </span>
                                <button
                                  type="button"
                                  className="bridge-text-btn bridge-history-collapse"
                                  onClick={() => toggleHistoryExpanded(d.id)}
                                >
                                  收起
                                </button>
                              </div>
                            </div>
                            <div className="bridge-history-sections">
                              {scans.map((s) => {
                                const dirText = s.direction === 'sending' ? '发送' : '接收'
                                const part = Array.isArray(s.parts) ? s.parts.find((p) => p.table === s.current) : null
                                const visibleParts = Array.isArray(s.parts) ? s.parts.filter((p) => p.total > 0) : []
                                const currentLabel = historyLabels[s.current] || s.current
                                return (
                                  <div key={s.direction} className="bridge-history-section">
                                    <div className="bridge-history-dir-head">
                                      <div className="bridge-history-dir-main">
                                        <span className={'bridge-history-dir-dot' + (s.direction === 'receiving' ? ' bridge-history-dir-dot--recv' : '')} aria-hidden="true" />
                                        <span className="bridge-history-dir-name">{dirText}</span>
                                        <b className="bridge-history-dir-pct digits">{historyPct(s)}%</b>
                                        {part ? (
                                          <span className="bridge-history-current">
                                            <span className="bridge-history-sep" aria-hidden="true">·</span>
                                            <span>当前 {currentLabel}</span>
                                            <b className="digits">{historyPct(part)}%</b>
                                            <span className="bridge-history-current-count digits">({historyCount(part)} 条)</span>
                                          </span>
                                        ) : null}
                                      </div>
                                      <div className="bridge-history-dir-stats digits">
                                        <span>总计 {historyCount(s)} 条</span>
                                        {d.phase === '合并历史' ? (
                                          <span className="bridge-history-eta" title="根据近一分钟扫描条数估算，数据类型变化时会调整">
                                            {s.eta ? '剩余' + historyEta(s.eta) : '正在估算剩余时间'}
                                          </span>
                                        ) : null}
                                      </div>
                                    </div>
                                    {visibleParts.length ? (
                                      <div className="bridge-history-parts">
                                        {visibleParts.map((p) => {
                                          const pct = historyPct(p)
                                          const isCurrent = p.table === s.current
                                          const isDone = !isCurrent && p.done >= p.total && p.total > 0
                                          const stateCls = isCurrent
                                            ? ' bridge-history-part--current'
                                            : isDone
                                              ? ' bridge-history-part--done'
                                              : ' bridge-history-part--pending'
                                          return (
                                            <div key={p.table} className={'bridge-history-part' + stateCls}>
                                              <span className="bridge-history-part-dot" aria-hidden="true" />
                                              <span className="bridge-history-part-name" title={historyLabels[p.table] || p.table}>
                                                {historyLabels[p.table] || p.table}
                                              </span>
                                              <span className="bridge-history-part-count digits">{historyCount(p)}</span>
                                              <b className="bridge-history-part-pct digits">{pct}%</b>
                                              {pct > 0 ? (
                                                <span className="bridge-history-part-bar" aria-hidden="true">
                                                  <span style={{ width: `${pct}%` }} />
                                                </span>
                                              ) : null}
                                            </div>
                                          )
                                        })}
                                      </div>
                                    ) : (
                                      <div className="bridge-history-empty">暂无可统计的分项记录</div>
                                    )}
                                  </div>
                                )
                              })}
                            </div>
                          </div>
                        ) : null}
                      </div>
                    )
                  })}
                </>
              ) : (
                <div className="empty-state">暂无已配对设备</div>
              )}
            </div>
          </>
        ) : null}
        {peer || (replica && !paired) ? (
          <form className="bridge-hero-card" onSubmit={submitJoinCode}>
            <div className="cursor-config-main">
              <ConfigIcon type="sync" />
              <div>
                <div className="cursor-config-title">已有配对码</div>
                <div className="cursor-config-sub">粘贴另一台设备生成的配对码，只与可信设备配对。</div>
              </div>
            </div>
            <div className="bridge-join-row">
              <div className="mock-field bridge-join-field">
                <Label htmlFor="bridge-join-code">配对码</Label>
                <Input
                  id="bridge-join-code"
                  value={joinCode.value}
                  placeholder="粘贴一次性配对码"
                  autoComplete="off"
                  spellCheck={false}
                  onInput={(e) => { joinCode.value = e.target.value }}
                />
              </div>
              <GlassButton
                type="submit"
                className="mock-action-btn mock-action-btn--primary bridge-join-submit"
                disabled={busy || !joinCode.value.trim()}
              >
                {action === 'join' ? '配对中…' : '立即配对'}
              </GlassButton>
            </div>
          </form>
        ) : replica ? (
          <div className="bridge-hero-card">
            <div className="bridge-hero-top">
              <div className="cursor-config-main">
                <ConfigIcon type="sync" />
                <div>
                  <div className="cursor-config-title">
                    {!info.enabled ? '主站同步已暂停' : info.error ? '主站连接异常' : '已连接到主站'}
                  </div>
                  <div className="cursor-config-sub">
                    {!info.enabled
                      ? '恢复后从上次位置继续。'
                      : '本机可离线写入，重连后自动合并两边的变更。'}
                  </div>
                </div>
              </div>
              <div className="bridge-hero-actions">
                <GlassButton
                  type="button"
                  className="mock-action-btn"
                  disabled={busy}
                  onClick={() => toggleBridgeEnabled()}
                >
                  {action === 'toggle' ? '处理中…' : (info.enabled ? '暂停同步' : '恢复同步')}
                </GlassButton>
                <GlassButton
                  type="button"
                  className="mock-action-btn mock-action-btn--primary"
                  disabled={busy || !info.enabled}
                  title={!info.enabled ? '同步已暂停，请先恢复同步' : undefined}
                  onClick={() => triggerBridgeSync()}
                >
                  {action === 'sync' ? '同步中…' : '立即同步'}
                </GlassButton>
              </div>
            </div>

            {replicaProg.isBaseline ? (
              <div className="bridge-progress-block">
                <div className="bridge-progress-head">
                  <span>首次同步</span>
                  <span>{replicaProg.detail} · {replicaProg.pct}%</span>
                </div>
                <div className="bridge-progress-track" role="progressbar" aria-valuenow={replicaProg.pct} aria-valuemin={0} aria-valuemax={100}>
                  <div className="bridge-progress-fill" style={{ width: `${replicaProg.pct}%` }} />
                </div>
              </div>
            ) : null}

            <div className={'cursor-status-grid bridge-status-grid' + (replicaProg.isBaseline ? ' bridge-status-grid--initial' : '')}>
              {!replicaProg.isBaseline ? <span>
                <b>{replicaProg.primary}</b>
                <small>{replicaProg.detail}</small>
              </span> : null}
              <span>
                <b>{formatBridgeTime(info.lastOk)}</b>
                <small>最近成功通信</small>
              </span>
              <span>
                <b>{limitEffective} KiB/s</b>
                <small>{info.enabled ? `每 ${secondsEffective} 秒自动检查` : `已暂停 · 间隔 ${secondsEffective} 秒`}</small>
              </span>
            </div>

            <div className="bridge-footnote">如需解除当前设备配对，请在主站的已配对设备列表中移除。</div>
          </div>
        ) : null}

        {info.conflicts > 0 ? <div className="bridge-hero-card">
          <div className="bridge-hero-top">
            <div><b>已保留 {info.conflicts} 个并发版本</b><div className="cursor-config-sub">同一字段有不同修改，当前值保留，其他版本可查看。</div></div>
            <GlassButton className="mock-action-btn" onClick={async () => {
              if (mergeRecords.value) { mergeRecords.value = null; return }
              const res = await apiFetch('/v1/bridge/conflicts')
              if (res.ok) mergeRecords.value = await res.json()
            }}>{mergeRecords.value ? '收起' : '查看最近版本'}</GlassButton>
          </div>
          {mergeRecords.value?.map(row => <details key={row.id}><summary>{formatBridgeTime(row.created_at)} · {({memory:'记忆',matter:'事项',ingest:'对话'})[row.entity]} · {row.record_id}</summary><pre style={{whiteSpace:'pre-wrap',overflowWrap:'anywhere'}}>{JSON.stringify(JSON.parse(row.alternative),null,2)}</pre></details>)}
        </div> : null}
        {info.error ? (
          <div className="bridge-feedback bridge-feedback--error" role="alert">
            <span>{info.error}</span>
          </div>
        ) : null}

        {bridgeNotice.value && bridgeNotice.value !== info.error ? (
          <div className={'bridge-feedback bridge-feedback--' + bridgeNoticeTone.value} role="status">
            <span>{bridgeNotice.value}</span>
          </div>
        ) : null}

        <div id="bridge-advanced" className="model-list-panel bridge-advanced-panel">
          <button
            type="button"
            className="bridge-advanced-toggle"
            aria-expanded={advancedOpen.value}
            onClick={() => openConfig(BRIDGE_ID, peek(expandedHistoryIds), { advanced: !peek(advancedOpen) })}
          >
            <div className="bridge-advanced-heading">
              <span className="bridge-advanced-title">高级设置</span>
              <span className="bridge-advanced-summary">{advancedSummary}</span>
            </div>
            <span className={'bridge-advanced-chevron' + (advancedOpen.value ? ' bridge-advanced-chevron--open' : '')}>
              <span>{advancedOpen.value ? '收起' : '展开'}</span>
              <svg xmlns="http://www.w3.org/2000/svg" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <path d="m6 9 6 6 6-6" />
              </svg>
            </span>
          </button>

          {advancedOpen.value ? (
            <form className="bridge-advanced-body" onSubmit={saveBridgeSettings}>
              <div className="system-form-grid bridge-advanced-grid">
                <div className={'mock-field' + (!replica && !peer ? ' system-form-wide' : '')}>
                  <Label htmlFor="bridge-limit-kib">传输上限（KiB/s）</Label>
                  <Input
                    id="bridge-limit-kib"
                    type="number"
                    min="64"
                    max="16384"
                    step="1"
                    value={limitDraft.value}
                    placeholder="512"
                    onInput={(e) => {
                      limitDraft.value = e.target.value
                      settingsDirty.value = true
                    }}
                  />
                  <span className="bridge-field-hint">
                    范围 64–16384 KiB/s，本机发送上限由所有连接共享。
                  </span>
                </div>

                {replica || peer ? (
                  <div className="mock-field">
                    <Label htmlFor="bridge-seconds">同步间隔（秒）</Label>
                    <Input
                      id="bridge-seconds"
                      type="number"
                      min="1"
                      max="3600"
                      step="1"
                      value={secondsDraft.value}
                      placeholder="5"
                      onInput={(e) => {
                        secondsDraft.value = e.target.value
                        settingsDirty.value = true
                      }}
                    />
                    <span className="bridge-field-hint">范围 1–3600 秒，本机按此周期发起同步。</span>
                  </div>
                ) : null}
              </div>

              <div className="system-action-row bridge-advanced-actions">
                <span className={!settingsValidation.valid ? 'bridge-validation-err' : undefined}>
                  {!settingsValidation.valid
                    ? settingsValidation.message
                    : settingsDirty.value
                      ? '有未保存的修改（后台刷新不会覆盖当前输入）'
                      : '参数实时生效于后续同步传输'}
                </span>
                <div className="mock-head-actions">
                  <GlassButton
                    type="button"
                    className="mock-action-btn"
                    disabled={busy || !settingsDirty.value}
                    onClick={() => syncSettingsDraftFromStatus(info, true)}
                  >
                    重置
                  </GlassButton>
                  <GlassButton
                    type="submit"
                    className="mock-action-btn mock-action-btn--primary"
                    disabled={busy || !settingsValidation.valid}
                  >
                    {action === 'settings' ? '保存中…' : '保存设置'}
                  </GlassButton>
                </div>
              </div>
            </form>
          ) : null}
        </div>
      </section>
    )
  })
  const providerDraft = signal({
    name: 'DeepSeek',
    type: 'openai',
    base_url: 'https://api.deepseek.com',
    api_key: '',
    model: 'deepseek-chat',
    purpose: '默认总结与归档',
  })
  const providerSaving = signal(false)
  const providerTesting = signal(false)
  const providerMessage = signal('')
  const providerEditDraft = signal({
    id: '',
    name: '',
    type: 'openai',
    base_url: '',
    api_key: '',
  })
  const providerEditSaving = signal(false)
  const providerEditTesting = signal(false)
  const providerEditMessage = signal('')
  const modelDialogOpen = signal(false)
  const modelDraft = signal({
    provider_id: '',
    model: 'gpt-4.1',
    purpose: '默认总结与归档',
  })
  const modelSaving = signal(false)
  const modelDeletingId = signal('')
  const deleteTarget = signal(null)
  const modelMessage = signal('')

  async function loadSystemConfig() {
    const data = await apiFetch('/v1/system-config').then((r) => r.json()).catch(() => ({ providers: [], models: [] }))
    providers.value = (data.providers || []).map((p) => ({
      ...p,
      baseUrl: p.base_url,
      keyState: p.key_state === 'configured' ? '已配置' : '未配置',
      statusLabel: p.status === 'available' ? '可用' : p.status,
    }))
    models.value = (data.models || []).map((m) => ({
      ...m,
      providerId: m.provider_id,
      enabled: !!m.enabled,
    }))
  }

  effect(() => {
    if (activeTab.value !== 'system-config') return
    const id = selectedProviderId.value
    if (id === BRIDGE_ID || id === CURSOR_CONFIG_ID) return
    const provider = providers.value.find(p => p.id === id)
    if (provider) syncProviderEditDraft(provider)
    else if (providers.value.length) queueMicrotask(() => {
      if (peek(selectedProviderId) === id && peek(providers).length) openConfig(peek(providers)[0].id, {}, { replace: true })
    })
  })

  function syncProviderEditDraft(provider = providerById(selectedProviderId.value)) {
    if (!provider?.id) return
    providerEditDraft.value = {
      id: provider.id,
      name: provider.name || '',
      type: provider.type || 'openai',
      base_url: provider.baseUrl || provider.base_url || '',
      api_key: '',
    }
    providerEditMessage.value = ''
  }

  function patchProviderEditDraft(patch) {
    providerEditDraft.value = { ...providerEditDraft.value, ...patch }
  }

  effect(() => {
    if (activeTab?.value !== 'system-config') return
    loadSystemConfig()
  })

  function providerById(id) {
    return providers.value.find((p) => p.id === id) || providers.value[0] || {}
  }

  function patchProviderDraft(patch) {
    providerDraft.value = { ...providerDraft.value, ...patch }
  }

  function patchModelDraft(patch) {
    modelDraft.value = { ...modelDraft.value, ...patch }
  }

  function openProviderDialog(prefill = {}) {
    providerDraft.value = {
      name: prefill.name || 'DeepSeek',
      type: prefill.type || 'openai',
      base_url: prefill.baseUrl || prefill.base_url || 'https://api.deepseek.com',
      api_key: '',
      model: prefill.model || 'deepseek-chat',
      purpose: prefill.purpose || '默认总结与归档',
    }
    providerMessage.value = ''
    providerDialogOpen.value = true
  }

  function openModelDialog(provider = selectedProvider.value) {
    modelDraft.value = {
      provider_id: provider.id || providers.value[0]?.id || '',
      model: 'gpt-4.1',
      purpose: '默认总结与归档',
    }
    modelMessage.value = ''
    modelDialogOpen.value = true
  }

  async function testProviderDraft() {
    const draft = providerDraft.value
    providerTesting.value = true
    providerMessage.value = ''
    try {
      const res = await apiFetch('/v1/system-config/providers/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(draft),
      })
      const data = await res.json().catch(() => ({}))
      providerMessage.value = data.ok ? '连接成功' : (data.message || '连接失败')
    } finally {
      providerTesting.value = false
    }
  }

  async function testProviderEdit() {
    const draft = providerEditDraft.value
    const provider = selectedProvider.value
    const modelForTest = models.value.find((m) => m.providerId === provider.id)?.model
    if (!modelForTest) {
      providerEditMessage.value = '请先添加至少一个模型后再测试连接'
      return
    }
    providerEditTesting.value = true
    providerEditMessage.value = ''
    try {
      const useStoredKey = !draft.api_key
      const url = useStoredKey
        ? '/v1/system-config/providers/' + encodeURIComponent(draft.id) + '/test'
        : '/v1/system-config/providers/test'
      const payload = {
        base_url: draft.base_url,
        model: modelForTest,
      }
      if (!useStoredKey) payload.api_key = draft.api_key
      const res = await apiFetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      })
      const data = await res.json().catch(() => ({}))
      providerEditMessage.value = data.ok ? '连接成功' : (data.message || '连接失败')
    } finally {
      providerEditTesting.value = false
    }
  }

  async function saveProviderEdit() {
    const draft = providerEditDraft.value
    if (!draft.id || !draft.name || !draft.base_url) {
      providerEditMessage.value = '请填写 Provider Name 和 Base URL'
      return
    }
    providerEditSaving.value = true
    providerEditMessage.value = ''
    try {
      const body = {
        name: draft.name,
        type: draft.type,
        base_url: draft.base_url,
      }
      if (draft.api_key) body.api_key = draft.api_key
      const res = await apiFetch('/v1/system-config/providers/' + encodeURIComponent(draft.id), {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) {
        providerEditMessage.value = data.error || '保存失败'
        return
      }
      providerEditMessage.value = '已保存'
      await loadSystemConfig()
    } finally {
      providerEditSaving.value = false
    }
  }

  async function saveProviderDraft() {
    const draft = providerDraft.value
    providerSaving.value = true
    providerMessage.value = ''
    try {
      const res = await apiFetch('/v1/system-config/providers', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(draft),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) {
        providerMessage.value = data.error || '保存失败'
        return
      }
      providerDialogOpen.value = false
      await loadSystemConfig()
      if (data.providerId) openConfig(data.providerId)
    } finally {
      providerSaving.value = false
    }
  }

  async function saveModelDraft() {
    const draft = modelDraft.value
    modelSaving.value = true
    modelMessage.value = ''
    try {
      const res = await apiFetch('/v1/system-config/models', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(draft),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) {
        modelMessage.value = data.error || '保存模型失败'
        return
      }
      modelDialogOpen.value = false
      await loadSystemConfig()
      openConfig(draft.provider_id)
    } finally {
      modelSaving.value = false
    }
  }

  async function deleteModel(model) {
    if (!model || modelDeletingId.value) return
    modelDeletingId.value = model.id
    modelMessage.value = ''
    try {
      const res = await apiFetch('/v1/system-config/models/' + encodeURIComponent(model.id), { method: 'DELETE' })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) {
        modelMessage.value = data.error || '删除模型失败'
        return
      }
      deleteTarget.value = null
      modelMessage.value = '模型已删除'
      await loadSystemConfig()
    } catch {
      modelMessage.value = '无法确认删除结果，请刷新模型列表后重试。'
    } finally {
      modelDeletingId.value = ''
    }
  }

  const selectedProvider = computed(() => {
    return providerById(selectedProviderId.value)
  })

  const selectedConfigKind = computed(() => {
    return bridgeSelected.value ? 'bridge' : selectedProviderId.value === CURSOR_CONFIG_ID ? 'cursor' : 'provider'
  })

  const ConfigIcon = component(({ type }) => (
    <span className={'config-glyph config-glyph--' + (type || 'provider')}>
      <svg xmlns="http://www.w3.org/2000/svg" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
        {type === 'model' ? (
          <>
            <rect width="16" height="16" x="4" y="4" rx="2" />
            <path d="M9 9h6v6H9z" />
            <path d="M15 2v2" />
            <path d="M9 2v2" />
          </>
        ) : type === 'key' ? (
          <>
            <circle cx="7.5" cy="15.5" r="5.5" />
            <path d="M21 2l-9.6 9.6" />
            <path d="M15.5 7.5l3 3L22 7" />
          </>
        ) : type === 'sync' ? (
          <>
            <path d="M3 12a9 9 0 0 1 15-6.7L21 8" />
            <path d="M21 3v5h-5" />
            <path d="M21 12a9 9 0 0 1-15 6.7L3 16" />
            <path d="M8 16H3v5" />
          </>
        ) : type === 'device' ? (
          <>
            <rect width="18" height="12" x="3" y="4" rx="2" />
            <path d="M2 20h20" />
          </>
        ) : (
          <>
            <path d="M12 2v20" />
            <path d="M2 12h20" />
            <circle cx="12" cy="12" r="9" />
          </>
        )}
      </svg>
    </span>
  ))

  const ProviderRow = component(({ provider }) => {
    const active = selectedConfigKind.value === 'provider' && selectedProviderId.value === provider.id
    return (
      <div
        className={'provider-config-row' + (active ? ' provider-config-row--active' : '')}
        onClick={() => openConfig(provider.id)}
      >
        <div className="provider-config-main">
          <ConfigIcon type="provider" />
          <div className="provider-config-copy">
            <div className="provider-config-name">{provider.name}</div>
            <div className="provider-config-url">{provider.baseUrl}</div>
          </div>
        </div>
        <span className={'provider-config-state' + (provider.status === 'available' ? ' provider-config-state--ok' : '')}>{provider.statusLabel || provider.status}</span>
      </div>
    )
  })

  const CursorConfigRow = component(() => {
    const cursor = cursorStatus.value || {}
    const cursorReady = !!cursor.hasCookies && !!cursor.available
    const active = selectedConfigKind.value === 'cursor'
    const state = cursor.syncing ? '同步中' : (cursorReady ? '可用' : '待配置')
    return (
      <div
        className={'provider-config-row' + (active ? ' provider-config-row--active' : '')}
        onClick={() => openConfig(CURSOR_CONFIG_ID)}
      >
        <div className="provider-config-main">
          <ConfigIcon type="key" />
          <div className="provider-config-copy">
            <div className="provider-config-name">Cursor 账单同步</div>
            <div className="provider-config-url">cursor.com usage reconciliation</div>
          </div>
        </div>
        <span className={'provider-config-state' + (cursorReady ? ' provider-config-state--ok' : '')}>{state}</span>
      </div>
    )
  })

  const CursorConfigPanel = component(() => {
    const cursor = cursorStatus.value || {}
    const cursorReady = !!cursor.hasCookies && !!cursor.available
    const cursorState = cursor.syncing ? '同步中' : (cursorReady ? '可用' : '待配置')
    return (
      <section className="provider-editor panel-card">
        <PanelGlass />
        <div className="provider-editor-head">
          <div>
            <div className="agent-editor-kicker">Cursor</div>
            <h3>Cursor 账单同步</h3>
            <p>配置 Cursor Session Token 后，后台会拉取账单并对账到会话。</p>
          </div>
          <span className={'provider-config-state' + (cursorReady ? ' provider-config-state--ok' : '')}>{cursorState}</span>
        </div>

        <div className="cursor-config-panel cursor-config-panel--standalone">
          <div className="cursor-config-main">
            <ConfigIcon type="key" />
            <div>
              <div className="cursor-config-title">Session Token</div>
              <div className="cursor-config-sub">Token 只用于服务端代理拉取 Cursor usage events；前端不回显明文。</div>
            </div>
          </div>
          <div className="cursor-config-meta">
            <span className={'provider-config-state' + (cursor.hasCookies ? ' provider-config-state--ok' : '')}>{cursor.hasCookies ? '已配置' : '未配置'}</span>
            <GlassButton
              className="mock-action-btn"
              onClick={() => { cursorDialogOpen.value = true; fetchCursorStatus() }}
            >
              配置账单
            </GlassButton>
          </div>
        </div>

        <div className="model-list-panel">
          <div className="agent-block-head">
            <SectionTitle title="Sync Status" subtitle="Cursor 对账任务状态" />
            <GlassButton className="mock-action-btn mock-action-btn--sm" onClick={() => fetchCursorStatus()}>刷新状态</GlassButton>
          </div>
          <div className="cursor-status-grid">
            <span><b>{cursor.pendingQueue ?? 0}</b><small>Pending Queue</small></span>
            <span><b>{cursor.pendingEnrich ?? 0}</b><small>Pending Enrich</small></span>
            <span><b>{cursor.totalEvents ?? 0}</b><small>Usage Events</small></span>
            <span><b>{cursor.authExpired ? 'Yes' : 'No'}</b><small>Auth Expired</small></span>
          </div>
        </div>
      </section>
    )
  })

  const ProviderCreateDialog = component(() => (
    <Dialog open={providerDialogOpen.value} onOpenChange={(v) => { providerDialogOpen.value = v }}>
      <DialogContent style={{ maxWidth: '560px' }}>
        <DialogHeader>
          <DialogTitle>新增 Provider</DialogTitle>
          <DialogDescription>
            保存后，智能体就可以从模型列表中选择这个模型。
          </DialogDescription>
        </DialogHeader>

        <div className="provider-create-dialog">
          <div className="provider-create-note">
            <ConfigIcon type="provider" />
            <span>在这里统一维护服务地址和密钥，智能体配置页只显示模型。</span>
          </div>

          <div className="provider-modal-form provider-modal-form--two">
            <div className="mock-field">
              <Label htmlFor="system-config-1">Provider Name</Label>
              <Input id="system-config-1" value={providerDraft.value.name} placeholder="DeepSeek" onInput={(e) => patchProviderDraft({ name: e.target.value })} />
            </div>
            <div className="mock-field">
              <Label htmlFor="system-config-2">Type</Label>
              <select id="system-config-2" className="mock-select" value={providerDraft.value.type} onChange={(e) => patchProviderDraft({ type: e.target.value })}>
                <option value="openai">OpenAI Compatible</option>
              </select>
            </div>
            <div className="mock-field provider-modal-form-wide">
              <Label htmlFor="system-config-3">Base URL</Label>
              <Input id="system-config-3" value={providerDraft.value.base_url} placeholder="https://api.deepseek.com" onInput={(e) => patchProviderDraft({ base_url: e.target.value })} />
            </div>
            <div className="mock-field provider-modal-form-wide">
              <Label htmlFor="system-config-4">API Key</Label>
              <Input id="system-config-4" type="password" value={providerDraft.value.api_key} placeholder="ac:..." onInput={(e) => patchProviderDraft({ api_key: e.target.value })} />
            </div>
          </div>

          <div className="provider-modal-divider" />

          <div className="provider-modal-form provider-modal-form--two">
            <div className="mock-field">
              <Label htmlFor="system-config-5">Default Model</Label>
              <Input id="system-config-5" value={providerDraft.value.model} placeholder="deepseek-chat" onInput={(e) => patchProviderDraft({ model: e.target.value })} />
            </div>
            <div className="mock-field">
              <Label htmlFor="system-config-6">Alias</Label>
              <Input id="system-config-6" value={providerDraft.value.purpose} placeholder="默认总结与归档" onInput={(e) => patchProviderDraft({ purpose: e.target.value })} />
            </div>
          </div>
          {providerMessage.value ? <div className="provider-create-note"><ConfigIcon type="key" /><span>{providerMessage.value}</span></div> : null}
        </div>

        <DialogFooter style={{ gap: '8px', flexWrap: 'wrap' }}>
          <GlassButton as={Button} variant="outline" onClick={() => testProviderDraft()} disabled={providerTesting.value || providerSaving.value}>{providerTesting.value ? 'Testing…' : 'Test Connection'}</GlassButton>
          <GlassButton as={Button} onClick={() => saveProviderDraft()} disabled={providerSaving.value || providerTesting.value}>{providerSaving.value ? '保存中…' : '保存 Provider'}</GlassButton>
          <DialogClose asChild>
            <GlassButton as={Button} variant="ghost">关闭</GlassButton>
          </DialogClose>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  ))

  const ModelCreateDialog = component(() => (
    <Dialog open={modelDialogOpen.value} onOpenChange={(v) => { modelDialogOpen.value = v }}>
      <DialogContent style={{ maxWidth: '520px' }}>
        <DialogHeader>
          <DialogTitle>新增模型</DialogTitle>
          <DialogDescription>
            将模型添加到选定 Provider 下。智能体配置页只会从这里的 Model List 选择模型。
          </DialogDescription>
        </DialogHeader>

        <div className="provider-create-dialog">
          <div className="provider-create-note">
            <ConfigIcon type="model" />
            <span>模型会绑定到已有 Provider；Provider 的 Base URL 与 API Key 继续由系统配置统一维护。</span>
          </div>

          <div className="provider-modal-form">
            <div className="mock-field">
              <Label htmlFor="system-config-7">Provider</Label>
              <select id="system-config-7" className="mock-select" value={modelDraft.value.provider_id} onChange={(e) => patchModelDraft({ provider_id: e.target.value })}>
                {providers.value.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
              </select>
            </div>
            <div className="mock-field">
              <Label htmlFor="system-config-8">Model Name</Label>
              <Input id="system-config-8" value={modelDraft.value.model} placeholder="gpt-4.1" onInput={(e) => patchModelDraft({ model: e.target.value })} />
            </div>
            <div className="mock-field">
              <Label htmlFor="system-config-9">用途</Label>
              <Input id="system-config-9" value={modelDraft.value.purpose} placeholder="默认总结与归档" onInput={(e) => patchModelDraft({ purpose: e.target.value })} />
            </div>
          </div>
          {modelMessage.value ? <div className="provider-create-note"><ConfigIcon type="key" /><span>{modelMessage.value}</span></div> : null}
        </div>

        <DialogFooter style={{ gap: '8px', flexWrap: 'wrap' }}>
          <GlassButton as={Button} onClick={() => saveModelDraft()} disabled={modelSaving.value || !modelDraft.value.provider_id}>{modelSaving.value ? '保存中…' : '保存模型'}</GlassButton>
          <DialogClose asChild>
            <GlassButton as={Button} variant="ghost">关闭</GlassButton>
          </DialogClose>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  ))

  const SystemConfigPage = component(() => {
    const provider = selectedProvider.value
    const providerModels = models.value.filter((m) => m.providerId === provider.id)
    return (
      <div className="mock-page fade-up">
        <div className="mock-page-head">
          <h2 className="mock-title">系统配置</h2>
          <div className="mock-head-actions">
            <GlassButton
              className="mock-action-btn"
              onClick={() => openProviderDialog()}
            >
              新增 Provider
            </GlassButton>
            <GlassButton className="mock-action-btn" onClick={() => { loadSystemConfig(); loadBridge() }}>刷新</GlassButton>
          </div>
        </div>

        <div className="system-config-layout">
          <aside className="provider-list-panel panel-card">
            <PanelGlass />
            <div className="compact-list-head">
              <span>系统配置</span>
              <small>{providers.value.length + (bridge.value ? 2 : 1)}</small>
            </div>
            <div className="system-config-group-label">Providers</div>
            {providers.value.map((p) => <ProviderRow key={p.id} provider={p} />)}
            <div className="system-config-group-label">Integrations</div>
            <CursorConfigRow />
            {bridge.value ? (() => {
              const b = bridge.value
              const isPrimary = b.role !== 'replica'
              const count = Array.isArray(b.devices) ? b.devices.length : 0
              const sub = count ? `已配对 ${count} 台设备` : '设备配对与同步'
              return (
                <button
                  type="button"
                  className={'provider-config-row' + (bridgeSelected.value ? ' provider-config-row--active' : '')}
                  onClick={() => { openConfig(BRIDGE_ID); loadBridge(true) }}
                >
                  <div className="provider-config-main">
                    <ConfigIcon type="sync" />
                    <div className="provider-config-copy">
                      <div className="provider-config-name">跨机同步</div>
                      <div className="provider-config-url">{sub}</div>
                    </div>
                  </div>
                  <span className={bridgeStateClass(b, isPrimary)}>{b.phase || (b.enabled ? '已启用' : '已暂停')}</span>
                </button>
              )
            })() : null}
          </aside>

          {bridgeSelected.value ? <BridgePanel /> : selectedConfigKind.value === 'cursor' ? <CursorConfigPanel /> : (
          <section className="provider-editor panel-card">
            <PanelGlass />
            <div className="provider-editor-head">
              <div>
                <div className="agent-editor-kicker">Provider</div>
                <h3>{provider.name || 'Provider'}</h3>
                <p>管理兼容 OpenAI 接口的服务地址、密钥和可用模型。</p>
              </div>
              <span className={'provider-config-state' + (provider.status === 'available' ? ' provider-config-state--ok' : '')}>{provider.statusLabel || provider.status}</span>
            </div>

            <div className="system-form-grid">
              <div className="mock-field">
                <Label htmlFor="system-config-10">Provider Name</Label>
                <Input id="system-config-10" value={providerEditDraft.value.name} placeholder="DeepSeek" onInput={(e) => patchProviderEditDraft({ name: e.target.value })} />
              </div>
              <div className="mock-field">
                <Label htmlFor="system-config-11">Type</Label>
                <select id="system-config-11" className="mock-select" value={providerEditDraft.value.type} onChange={(e) => patchProviderEditDraft({ type: e.target.value })}>
                  <option value="openai">OpenAI Compatible</option>
                </select>
              </div>
              <div className="mock-field system-form-wide">
                <Label htmlFor="system-config-12">Base URL</Label>
                <Input id="system-config-12" value={providerEditDraft.value.base_url} placeholder="https://api.deepseek.com" onInput={(e) => patchProviderEditDraft({ base_url: e.target.value })} />
              </div>
              <div className="mock-field system-form-wide">
                <Label htmlFor="system-config-13">API Key</Label>
                <Input id="system-config-13"
                  type="password"
                  value={providerEditDraft.value.api_key}
                  placeholder={provider.keyState === '已配置' ? '已配置，留空则不修改' : '未配置，请输入 API Key'}
                  onInput={(e) => patchProviderEditDraft({ api_key: e.target.value })}
                />
              </div>
            </div>

            <div className="system-action-row">
              <span><ConfigIcon type="key" />密钥只在系统配置维护，智能体配置不会直接展示 Provider。</span>
              <div className="mock-head-actions">
                <GlassButton className="mock-action-btn" onClick={() => syncProviderEditDraft()} disabled={providerEditSaving.value || providerEditTesting.value}>重置</GlassButton>
                <GlassButton className="mock-action-btn" onClick={() => testProviderEdit()} disabled={providerEditTesting.value || providerEditSaving.value}>{providerEditTesting.value ? '测试中…' : 'Test Connection'}</GlassButton>
                <GlassButton className="mock-action-btn mock-action-btn--primary" onClick={() => saveProviderEdit()} disabled={providerEditSaving.value || providerEditTesting.value}>{providerEditSaving.value ? '保存中…' : '保存 Provider'}</GlassButton>
              </div>
            </div>
            {providerEditMessage.value ? <div className="provider-create-note"><ConfigIcon type="key" /><span>{providerEditMessage.value}</span></div> : null}

            <div className="model-list-panel">
              <div className="agent-block-head">
                <SectionTitle title="Model List" subtitle="智能体页面可选择的模型" />
                <GlassButton className="mock-action-btn mock-action-btn--sm" onClick={() => openModelDialog(provider)}>新增模型</GlassButton>
              </div>
              <div className="model-config-header">
                <span>模型</span>
                <span>用途</span>
                <span>Provider</span>
                <span>状态</span>
                <span>操作</span>
              </div>
              {providerModels.map((m) => (
                <div key={m.id} className="model-config-row">
                  <span><ConfigIcon type="model" />{m.model}</span>
                  <span>{m.purpose}</span>
                  <span>{provider.name}</span>
                  <span className={m.enabled ? 'provider-config-state provider-config-state--ok' : 'provider-config-state'}>{m.enabled ? '启用' : '停用'}</span>
                  <span className="model-config-actions">
                    <GlassButton className="mock-action-btn mock-action-btn--sm mock-action-btn--danger" disabled={!!modelDeletingId.value} onClick={() => { modelMessage.value = ''; deleteTarget.value = m }}>
                      {modelDeletingId.value === m.id ? '删除中' : '删除'}
                    </GlassButton>
                  </span>
                </div>
              ))}
              {providerModels.length ? null : <div className="empty-state">当前 Provider 还没有模型。</div>}
              {modelMessage.value ? <div className="model-list-message">{modelMessage.value}</div> : null}
            </div>
          </section>
          )}
        </div>
        <ProviderCreateDialog />
        <ModelCreateDialog />
        <Dialog open={!!deleteTarget.value} onOpenChange={open => { if (!open && !modelDeletingId.value) deleteTarget.value = null }}>
          <DialogContent style={{ maxWidth: '420px' }}>
            <DialogHeader>
              <DialogTitle>删除模型</DialogTitle>
              <DialogDescription>确定从模型列表移除「{deleteTarget.value?.model}」吗？</DialogDescription>
            </DialogHeader>
            {modelMessage.value ? <p role="alert">{modelMessage.value}</p> : null}
            <DialogFooter>
              <GlassButton as={Button} variant="ghost" disabled={!!modelDeletingId.value} onClick={() => { deleteTarget.value = null }}>取消</GlassButton>
              <GlassButton as={Button} data-danger="" disabled={!!modelDeletingId.value} onClick={() => deleteModel(deleteTarget.value)}>{modelDeletingId.value ? '删除中…' : '确认删除'}</GlassButton>
            </DialogFooter>
          </DialogContent>
        </Dialog>
        <Dialog open={!!removeDeviceTarget.value} onOpenChange={open => { if (!open && !bridgeDeviceBusyId.value) { removeDeviceTarget.value = null; removeDeviceError.value = '' } }}>
          <DialogContent style={{ maxWidth: '420px' }}>
            <DialogHeader>
              <DialogTitle>移除同步设备</DialogTitle>
              <DialogDescription>
                确定移除「{removeDeviceTarget.value?.name || '未命名设备'}」吗？该设备将停止同步，已保存的数据仍会保留。
              </DialogDescription>
            </DialogHeader>
            {removeDeviceError.value ? <p className="bridge-dialog-error" role="alert">{removeDeviceError.value}</p> : null}
            <DialogFooter>
              <GlassButton as={Button} variant="ghost" disabled={!!bridgeDeviceBusyId.value} onClick={() => { removeDeviceTarget.value = null; removeDeviceError.value = '' }}>取消</GlassButton>
              <GlassButton as={Button} data-danger="" disabled={!!bridgeDeviceBusyId.value} onClick={() => mutateBridgeDevice(removeDeviceTarget.value, 'remove')}>
                {bridgeDeviceBusyId.value ? '移除中…' : '确认移除'}
              </GlassButton>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      </div>
    )
  })

  return SystemConfigPage
}

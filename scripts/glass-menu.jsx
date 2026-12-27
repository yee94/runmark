import { GlassPopupAnchor, GlassPopupSurface, useGlassPopup } from './glass-popup'
import { GlassButton } from './glass-button'
import { GlassCard } from './glass-card'
import { GlassLayer } from './glass-layer'

const motion = matchMedia('(prefers-reduced-motion: reduce)')
function subscribe(listener) {
  motion.addEventListener('change', listener)
  return () => motion.removeEventListener('change', listener)
}
const cardOptics = {
  // 外轮廓由 CSS 统一绘制，WebGL 只负责内侧折射与高光。
  tintColor: '#222326', dark: { tintColor: '#222326', outlineAlpha: 0 }, borderAlpha: 0,
  bendMode: 'bezel', bezelPx: 12, refraction: 1.65, dispersion: 0,
  rim: 0, rimShine: .1, light: .22, inner: .25, caustic: .25, reflection: .22,
  frostMix: 0, frostEdge: 0, mirror: 0, cursorLight: false,
}

// 页面卡片共享网格渲染器；浮层还需要折射下面的内容，单独交给 GlassCard。
export function PanelGlass({ overlay = false }) {
  const reduced = window.React.useSyncExternalStore(subscribe, () => motion.matches)
  if (overlay) return reduced ? null : <GlassCard aria-hidden="true" className="overlay-glass" blur={0} tint={.94} optics={cardOptics} />
  return <runmark-panel aria-hidden="true" class="panel-glass" />
}
export const RunmarkButton = window.React.forwardRef(({ as: Element = 'button', ...props }, ref) => {
  const reduced = window.React.useSyncExternalStore(subscribe, () => motion.matches)
  const button = <Element {...props} ref={ref} />
  return reduced ? button : <GlassButton asChild tint={.16}>{button}</GlassButton>
})

// 同一时刻只有焦点所在的表单项需要交互光照，保留原控件的输入法、校验和 ref。
export function glassField(Control) {
  return window.React.forwardRef(({ onFocus, onBlur, ...props }, ref) => {
    const [active, setActive] = useState(false)
    const reduced = window.React.useSyncExternalStore(subscribe, () => motion.matches)
    return <span className="glass-field" data-glass-host="">
      {active && !reduced && <GlassLayer material="tinted" swell={false} pull={false} />}
      <Control {...props} ref={ref} onFocus={e => { setActive(true); onFocus?.(e) }} onBlur={e => { setActive(false); onBlur?.(e) }} />
    </span>
  })
}

// 受控弹窗没有 DialogTrigger，关闭时把焦点还给打开它的控件。
export function glassDialog(Content) {
  return function GlassDialog({ children, onOpenAutoFocus, onCloseAutoFocus, ...props }) {
    const trigger = useRef(null)
    return <Content {...props} onOpenAutoFocus={event => {
      trigger.current = document.activeElement
      onOpenAutoFocus?.(event)
    }} onCloseAutoFocus={event => {
      onCloseAutoFocus?.(event)
      if (!event.defaultPrevented && trigger.current?.isConnected && trigger.current !== document.body) {
        event.preventDefault()
        trigger.current.focus({ preventScroll: true })
      }
    }}>
      <PanelGlass overlay />
      {children}
    </Content>
  }
}

// 复用 GlassInput 的分离水滴，输入值与组合输入仍由页面原有表单控制。
export function SearchField({ label, value, change, submit, disabled, placeholder }) {
  const input = useRef(null)
  const reduced = window.React.useSyncExternalStore(subscribe, () => motion.matches)
  const filled = !!value
  return <div className="glass-search" data-glass-host="" data-filled={filled}>
    {!reduced && <GlassLayer material="tinted" swell={false} droplet={filled ? 'apart' : 'merged'} />}
    <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" stroke="currentColor" fill="none" strokeWidth="2"><circle cx="10" cy="10" r="7"/><path d="m15 15 6 6"/></svg>
    <input ref={input} className="session-search-input" type="search" aria-label={label} placeholder={placeholder}
      disabled={disabled} value={value} onChange={e => change(e.target.value)} onKeyDown={e => {
        if (e.nativeEvent.isComposing || e.keyCode === 229) return
        if (e.key === 'Enter') submit()
      }}/>
    <button data-glass-drop="" type="button" aria-label="清空输入" disabled={!filled || disabled} aria-hidden={!filled}
      onClick={() => { change(''); input.current?.focus() }}>×</button>
  </div>
}

// 复用上游 GlassMenu / GlassSelect 的两种形变，保持 Dashboard 的 React 18 运行时。
const { useEffect, useRef, useState } = window.React
const narrow = matchMedia('(max-width: 900px)')
export function RunmarkMenu({ children, label, options, value, select, enabled }) {
  const sidebar = !options
  const popup = useGlassPopup({ opening: sidebar ? 'grow' : 'stretch', tempo: 'quick' })
  const root = useRef(null)
  const toggle = useRef(null)
  const [open, setOpen] = useState(sidebar && !narrow.matches)
  const [mounted, setMounted] = useState(open)
  const [above, setAbove] = useState(false)
  const floating = !sidebar || narrow.matches
  const items = () => [...root.current.querySelectorAll('[role=menuitemradio],.sidebar-nav-item')]
  function show(next) {
    if (next) {
      setMounted(true)
      setAbove(!sidebar && toggle.current.getBoundingClientRect().bottom + 115 > innerHeight)
    }
    setOpen(next)
  }
  useEffect(() => {
    if (!sidebar) return
    const resize = () => show(!narrow.matches)
    narrow.addEventListener('change', resize)
    return () => narrow.removeEventListener('change', resize)
  }, [sidebar])
  useEffect(() => {
    if (!open) {
      if (!enabled || root.current.querySelector('[data-glass-off]')) setMounted(false)
      else {
        const timer = setTimeout(() => setMounted(false), 900)
        return () => clearTimeout(timer)
      }
      return
    }
    if (!floating) return
    const outside = e => { if (!root.current.contains(e.target)) show(false) }
    document.addEventListener('pointerdown', outside)
    document.addEventListener('focusin', outside)
    root.current.querySelector('[aria-checked=true],[aria-current=page]')?.focus({ preventScroll: true })
    return () => {
      document.removeEventListener('pointerdown', outside)
      document.removeEventListener('focusin', outside)
    }
  }, [open, floating, enabled])
  function keys(e) {
    if (e.key === 'Escape' && open) {
      show(false)
      toggle.current.focus()
    }
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return
    e.preventDefault()
    if (!open) return show(true)
    const list = items()
    const current = list.indexOf(document.activeElement)
    const pos = e.key === 'Home' ? 0 : e.key === 'End' ? list.length - 1 : (current + (e.key === 'ArrowUp' ? -1 : 1) + list.length) % list.length
    list[pos]?.focus()
  }
  return <div ref={root} className={sidebar ? 'menu-rail' : 'menu-select'} data-expanded={open || mounted} onKeyDown={keys}>
    <button type="button" ref={toggle} className="menu-toggle" data-glass-host="" aria-expanded={open}
      aria-label={sidebar ? (open ? '收起导航' : '展开导航') : `${label}，${options.find(o => o.k === value)?.label}`}
      aria-haspopup={sidebar ? undefined : 'menu'} onClick={() => show(!open)}>
      {enabled && <GlassPopupAnchor popup={popup} />}
      {sidebar ? <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7"><rect x="2" y="4" width="20" height="16" rx="4"/><path d="M9 4v16"/></svg> : <><span>{options.find(o => o.k === value)?.label}</span><svg width="12" height="12" viewBox="0 0 12 12"><path d="m2 4 4 4 4-4" stroke="currentColor" fill="none"/></svg></>}
    </button>
    {mounted && <div className="menu-surface" data-glass-popup={enabled ? '' : undefined} data-glass-skip=""
      data-side={above ? 'top' : 'bottom'} data-open={open ? '' : undefined} data-ending-style={open ? undefined : ''}
      inert={open ? undefined : ''} onAnimationEnd={e => { if (!open && e.animationName === 'glass-hold') setMounted(false) }}>
      {enabled && <GlassPopupSurface popup={popup} />}
      {sidebar ? <div className="menu-scroll" data-glass-list="" onClick={e => {
        if (floating && e.target.closest('.sidebar-nav-item')) { show(false); toggle.current.focus() }
      }}>{children}</div> : <div role="menu" aria-label={label}>
        {options.map(({ k, label }, i) => <button type="button" role="menuitemradio" key={k} aria-checked={value === k}
          data-glass-item="" style={{ '--glass-i': i }} tabIndex={-1} onClick={() => { select(k); show(false); toggle.current.focus() }}>
          {label}<span>{value === k ? '✓' : ''}</span>
        </button>)}
      </div>}
    </div>}
  </div>
}

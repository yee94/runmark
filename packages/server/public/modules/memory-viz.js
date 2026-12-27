// Runmark 记忆可视化引擎：知识图谱（力导星系）、3D 记忆星球、中英双语概念词云。
// 纯 Canvas2D 高分屏渲染，避免与背景 WebGL2 抢占上下文，同时保证中文排版锐利清晰。

const TYPE_META = {
  project: { label: '项目约束', color: '#4ce8c2', rgb: [76, 232, 194] },
  feedback: { label: '协作反馈', color: '#b68bff', rgb: [182, 139, 255] },
  user: { label: '用户偏好', color: '#6be8ff', rgb: [107, 232, 255] },
  reference: { label: '资料入口', color: '#ffb86b', rgb: [255, 184, 107] },
}

const DEFAULT_TYPE = TYPE_META.project

const ZH_STOP = new Set([
  '用于', '适用', '适用于', '后续', '不要', '默认', '需要', '所有', '可以', '避免', '保持', '优先',
  '直接', '进行', '处理', '相关', '以及', '如果', '时候', '统一', '明确', '支持', '使用', '确保',
  '禁止', '必须', '仅在', '包括', '通过', '基于', '作为', '关于', '不能', '不再', '改为', '或者',
  '而是', '但是', '因为', '所以', '应该', '已经', '没有', '一个', '这些', '那些', '这样', '其他',
  '其它', '当前', '本次', '任务', '问题', '方式', '内容', '信息', '规则', '场景', '原则', '策略',
  '部分', '情况', '之前', '之后', '同时', '并且', '而且', '只有', '只要', '比如', '例如', '等等',
  '之类', '各种', '每次', '再次', '重新', '自动', '手动', '不得', '不可', '不会', '不是', '就是',
  '还是', '什么', '怎么', '如何', '是否', '以及', '其中', '目前', '主要', '核心', '具体', '一般',
  '通常', '尽量', '建议', '要求', '约定', '说明', '注意', '提供', '包含', '涉及', '存在', '发生',
  '实现', '完成', '执行', '调用', '返回', '读取', '写入', '修改', '改动', '调整', '新增', '删除',
  '保留', '移除', '采用', '选择', '判断', '检查', '确认', '验证', '开始', '结束', '继续', '等待',
  '用户', '项目', '记忆', '同类', '类似', '对应', '指定', '独立', '完整', '真实', '正常', '有效',
  '明显', '简单', '通用', '特殊', '不同', '相同', '一致', '各自', '全部', '全局', '本地', '本机',
  '这里', '那里', '这种', '那种', '每个', '每次', '单独', '额外', '多余', '必要', '合理', '正确',
  '错误', '失败', '成功', '正常', '异常', '输出', '输入', '结果', '状态', '数据', '文件', '路径',
  '字段', '配置', '功能', '能力', '模块', '系统', '服务', '工具', '接口', '页面', '内容', '展示',
  '显示', '记录', '保存', '更新', '创建', '生成', '加载', '获取', '发送', '接收', '运行', '启动',
  '关闭', '开启', '启用', '停用', '恢复', '清理', '整理', '优化', '提升', '降低', '减少', '增加',
  '这类', '已有', '既有', '不用', '普通', '面向', '固定', '内部', '行为', '操作', '目标', '设置',
  '环境', '连接', '描述', '模式', '覆写', '覆盖', '历史', '请求', '回复', '程序', '客户', '渠道',
  '扩展', '版本', '原生', '入口', '定位', '主动', '驱动', '边界', '提示', '技术', '业务', '后台',
  '也不', '只做', '一次', '自身', '现有', '正式', '方向', '对外',
])

const ZH_COMPOUNDS = [
  '小程序', '微信哇', '企业微信', '液态玻璃', '子代理', '知识图谱', '热力图', '项目实况',
  '公网看板', '对账中心', '帮助中心', '工作流', '自动提取', '记忆提取', '服务通知', '主动推荐',
  '真机测试', '真机调试', '端到端', '性能自评', '绩效自评', '同事互评', '技术方案', '设计文档',
  '协议文档', '长记忆', '短期记忆', '长期记忆', '工具调用', '代码审查', '提示词', '单元测试',
  '移动端', '桌面端', '指纹浏览器', '系统代理', '防泄漏', '配图', '脱敏', '召回', '归档', '看板',
  '插件', '网关', '编译', '打包', '部署', '签名', '公证', '代理', '缓存', '渲染', '动效', '边框',
]

const EN_STOP = new Set([
  'the', 'and', 'for', 'not', 'only', 'with', 'from', 'that', 'this', 'are', 'was', 'were',
  'default', 'use', 'using', 'used', 'avoid', 'non', 'all', 'auto', 'fix', 'mode', 'file', 'files',
  'data', 'code', 'type', 'list', 'item', 'items', 'page', 'view', 'user', 'users', 'project',
  'memory', 'memories', 'rule', 'rules', 'config', 'setting', 'settings', 'keep', 'skip', 'first',
  'when', 'then', 'than', 'into', 'over', 'under', 'without', 'after', 'before', 'about', 'more',
  'less', 'most', 'same', 'other', 'each', 'must', 'should', 'never', 'always', 'direct', 'directly',
  'global', 'local', 'shared', 'common', 'base', 'core', 'main', 'full', 'new', 'old', 'current',
  'update', 'create', 'delete', 'remove', 'check', 'verify', 'test', 'tests', 'run', 'build', 'app',
  'server', 'client', 'state', 'status', 'info', 'text', 'name', 'title', 'label', 'key', 'value',
  'path', 'url', 'link', 'true', 'false', 'null', 'none', 'set', 'get', 'add', 'per', 'via', 'out',
  'off', 'one', 'two', 'min', 'max', 'top', 'sub', 'pre', 'post', 'self', 'own', 'real', 'raw',
  'pro', 'dev', 'src', 'dist', 'log', 'logs', 'err', 'error', 'msg', 'task', 'tasks', 'work', 'flow',
  'style', 'design', 'layout', 'panel', 'card', 'tab', 'btn', 'button', 'icon', 'icons', 'color',
  'size', 'width', 'height', 'line', 'row', 'col', 'box', 'bar', 'dot', 'tag', 'id', 'ids',
])

const CANONICAL_TERMS = {
  yuri: 'Yuri',
  opencode: 'OpenCode',
  runmark: 'Runmark',
  magpie: 'Magpie',
  claude: 'Claude',
  codex: 'Codex',
  cursor: 'Cursor',
  deepseek: 'DeepSeek',
  eficy: 'Eficy',
  shadcn: 'shadcn',
  mcp: 'MCP',
  gui: 'GUI',
  cli: 'CLI',
  api: 'API',
  sdk: 'SDK',
  ssh: 'SSH',
  sql: 'SQL',
  sqlite: 'SQLite',
  webgl: 'WebGL',
  webgl2: 'WebGL2',
  clash: 'Clash',
  flclash: 'FlClash',
  github: 'GitHub',
  docker: 'Docker',
  swift: 'Swift',
  ios: 'iOS',
  macos: 'macOS',
  react: 'React',
  bun: 'Bun',
  node: 'Node',
  workflow: 'Workflow',
  agent: 'Agent',
  subagent: 'Subagent',
  skill: 'Skill',
  skills: 'Skill',
  hook: 'Hook',
  hooks: 'Hook',
  pr: 'PR',
  ci: 'CI',
  cd: 'CD',
  ui: 'UI',
  ux: 'UX',
  ai: 'AI',
  llm: 'LLM',
  otlp: 'OTLP',
  cdp: 'CDP',
  rpc: 'RPC',
  qps: 'QPS',
  sku: 'SKU',
  uin: 'UIN',
  proxy: 'Proxy',
  ceshiwa: '微信哇',
  mmbiz: 'mmbiz',
  workbuddy: 'WorkBuddy',
  codebuddy: 'CodeBuddy',
  obsidian: 'Obsidian',
  testflight: 'TestFlight',
  devcloud: 'DevCloud',
  poseidon: 'Poseidon',
  langfuse: 'Langfuse',
  wecom: '企业微信',
  wechat: '微信',
  miniprogram: '小程序',
  wxa: '小程序',
}

const SHORT_LATIN_ALLOW = new Set(['AI', 'UI', 'UX', 'CI', 'CD', 'PR', 'DB', 'OS'])

const zhSegmenter = typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function'
  ? new Intl.Segmenter('zh-CN', { granularity: 'word' })
  : null

function hashStr(str) {
  let h = 2166136261
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return (h >>> 0) / 4294967295
}

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v
}

function rgba(rgb, a) {
  return `rgba(${rgb[0]},${rgb[1]},${rgb[2]},${a.toFixed(3)})`
}

function scopeShortName(item, spaceMap) {
  if (item.scope === 'global') return '全局记忆'
  const space = spaceMap.get(item.project_id)
  const raw = space?.context?.repo_url
    ? space.context.repo_url.replace(/^[a-z]+:\/\//i, '')
    : (space?.label || item.project_id || '项目记忆')
  return raw.split('/').filter(Boolean).pop() || '项目记忆'
}

export function extractTokens(item) {
  const found = new Set()
  const desc = String(item?.description || '')
  const slug = String(item?.name || '')

  // 0. 优先识别完整领域复合词（如「小程序」「服务通知」「子代理」），避免被分词拆碎
  for (let i = 0; i < ZH_COMPOUNDS.length; i++) {
    const phrase = ZH_COMPOUNDS[i]
    if (desc.includes(phrase)) found.add(phrase)
  }

  // 1. 提取中文词元（优先使用原生 Intl.Segmenter）
  if (zhSegmenter) {
    for (const seg of zhSegmenter.segment(desc)) {
      if (!seg.isWordLike) continue
      const raw = seg.segment.trim()
      if (!raw) continue
      if (/^[\u4e00-\u9fff]+$/.test(raw)) {
        if (raw.length >= 2 && raw.length <= 6 && !ZH_STOP.has(raw)) {
          found.add(raw)
        }
      } else if (/^[A-Za-z][A-Za-z0-9._-]{1,22}$/.test(raw)) {
        const lower = raw.toLowerCase()
        if (EN_STOP.has(lower)) continue
        const canon = CANONICAL_TERMS[lower] || (raw.length >= 3 ? raw : raw.toUpperCase())
        if (canon.length >= 3 || SHORT_LATIN_ALLOW.has(canon) || /[\u4e00-\u9fff]/.test(canon)) {
          found.add(canon)
        }
      }
    }
  } else {
    const matches = desc.match(/[\u4e00-\u9fff]{2,5}|[A-Za-z][A-Za-z0-9_-]{1,20}/g) || []
    for (const raw of matches) {
      if (/^[\u4e00-\u9fff]+$/.test(raw)) {
        if (!ZH_STOP.has(raw)) found.add(raw)
      } else {
        const lower = raw.toLowerCase()
        if (!EN_STOP.has(lower)) found.add(CANONICAL_TERMS[lower] || raw)
      }
    }
  }

  // 2. 从 kebab-case 标识中补充高信息量领域词（如 ceshiwa / webgl / proxy / testflight）
  for (const part of slug.toLowerCase().split(/[^a-z0-9]+/)) {
    if (!part || /^\d+$/.test(part) || EN_STOP.has(part)) continue
    if (CANONICAL_TERMS[part]) {
      found.add(CANONICAL_TERMS[part])
    } else if (part.length >= 4 && found.size < 10) {
      found.add(part)
    }
  }

  return [...found]
}

function shortMemoryTitle(item) {
  const raw = String(item.status === 'forgotten' ? item.name : (item.description || item.name || '')).trim()
  const cut = raw.split(/[：:。；;，,\n]/)[0].trim() || raw
  return cut.length > 18 ? cut.slice(0, 17) + '…' : cut
}

export function buildMemoryModel(items, spaces = []) {
  const spaceMap = new Map()
  for (const s of spaces || []) spaceMap.set(s.id, s)

  const list = Array.isArray(items) ? items : []
  const hubsMap = new Map()
  const docFreq = new Map()
  const nodes = []
  let maxRecall = 1

  for (let i = 0; i < list.length; i++) {
    const item = list[i]
    const recall = Number(item.recall_count || 0)
    if (recall > maxRecall) maxRecall = recall
    const scopeId = item.scope === 'global' ? 'global' : (item.project_id || 'unknown')
    const scopeLabel = scopeShortName(item, spaceMap)
    const meta = TYPE_META[item.type] || DEFAULT_TYPE
    const tokens = extractTokens(item)
    for (const t of tokens) docFreq.set(t, (docFreq.get(t) || 0) + 1)

    let hub = hubsMap.get(scopeId)
    if (!hub) {
      hub = {
        id: 'hub:' + scopeId,
        scopeId,
        label: scopeLabel,
        isGlobal: item.scope === 'global',
        count: 0,
        totalRecall: 0,
        typeCounts: {},
        nodeIndices: [],
      }
      hubsMap.set(scopeId, hub)
    }
    hub.count += 1
    hub.totalRecall += recall
    hub.typeCounts[item.type] = (hub.typeCounts[item.type] || 0) + 1
    hub.nodeIndices.push(i)

    nodes.push({
      idx: i,
      id: item.id,
      item,
      scopeId,
      scopeLabel,
      type: item.type || 'project',
      color: meta.color,
      rgb: meta.rgb,
      recall,
      tokens,
      shortTitle: shortMemoryTitle(item),
      radius: 3.4,
      degree: 0,
      neighbors: new Set(),
      edgeTerms: new Map(),
      // Graph coords
      x: 0,
      y: 0,
      vx: 0,
      vy: 0,
      // 3D sphere coords (unit sphere + altitude)
      sx: 0,
      sy: 0,
      sz: 1,
      alt: 1,
    })
  }

  for (const n of nodes) {
    const heat = Math.sqrt(n.recall / Math.max(maxRecall, 1))
    n.heat = heat
    n.radius = 2.6 + heat * 4.8
    n.alt = 1.0 + Math.log1p(n.recall) * 0.036
  }

  // Sort hubs: global first, then by count desc
  const hubs = [...hubsMap.values()].sort((a, b) => {
    if (a.isGlobal !== b.isGlobal) return a.isGlobal ? -1 : 1
    return b.count - a.count
  })

  for (const h of hubs) {
    let domType = 'project'
    let best = -1
    for (const [k, v] of Object.entries(h.typeCounts)) {
      if (v > best) { best = v; domType = k }
    }
    const meta = TYPE_META[domType] || DEFAULT_TYPE
    h.color = h.isGlobal ? '#6be8ff' : meta.color
    h.rgb = h.isGlobal ? [107, 232, 255] : meta.rgb
    h.radius = clamp(8 + Math.sqrt(h.count) * 1.45, 9, 21)
    h.x = 0
    h.y = 0
    h.vx = 0
    h.vy = 0
    h.anchorX = 0
    h.anchorY = 0
    h.sx = 0
    h.sy = 1
    h.sz = 0
  }

  const hubByScope = new Map(hubs.map(h => [h.scopeId, h]))

  // Build sparse, high-signal semantic & same-session edges
  const edges = []
  const edgeKeys = new Set()
  const addEdge = (a, b, kind, weight, shared) => {
    const i1 = a < b ? a : b
    const i2 = a < b ? b : a
    const key = i1 + ':' + i2
    if (edgeKeys.has(key)) return
    edgeKeys.add(key)
    edges.push({ a: i1, b: i2, kind, weight, shared })
    nodes[i1].neighbors.add(i2)
    nodes[i2].neighbors.add(i1)
    nodes[i1].degree++
    nodes[i2].degree++
    if (shared?.length) {
      nodes[i1].edgeTerms.set(i2, shared)
      nodes[i2].edgeTerms.set(i1, shared)
    }
  }

  // 1) Same origin_session_id chains (tight, real provenance links)
  const bySession = new Map()
  for (const n of nodes) {
    const sid = n.item.origin_session_id
    if (!sid) continue
    let arr = bySession.get(sid)
    if (!arr) { arr = []; bySession.set(sid, arr) }
    arr.push(n.idx)
  }
  for (const group of bySession.values()) {
    if (group.length < 2 || group.length > 10) continue
    for (let i = 0; i < group.length - 1; i++) {
      addEdge(group[i], group[i + 1], 'session', 1.0, ['同源会话'])
    }
  }

  // 2) Rare-keyword IDF semantic links (max 2 strongest per node to avoid hairball)
  const N = Math.max(nodes.length, 1)
  const tokenToNodes = new Map()
  const maxDf = Math.max(14, Math.floor(N * 0.16))
  for (const n of nodes) {
    for (const t of n.tokens) {
      const df = docFreq.get(t) || 0
      if (df < 2 || df > maxDf) continue
      let arr = tokenToNodes.get(t)
      if (!arr) { arr = []; tokenToNodes.set(t, arr) }
      arr.push(n.idx)
    }
  }

  const pairScores = new Map()
  for (const [term, arr] of tokenToNodes.entries()) {
    if (arr.length < 2 || arr.length > 36) continue
    const idf = Math.log((N + 1) / (arr.length + 1))
    for (let i = 0; i < arr.length; i++) {
      for (let j = i + 1; j < arr.length; j++) {
        const a = arr[i], b = arr[j]
        const key = a < b ? `${a}:${b}` : `${b}:${a}`
        let entry = pairScores.get(key)
        if (!entry) { entry = { a: a < b ? a : b, b: a < b ? b : a, score: 0, terms: [] }; pairScores.set(key, entry) }
        entry.score += idf
        if (entry.terms.length < 3) entry.terms.push(term)
      }
    }
  }

  const candidates = [...pairScores.values()]
    .filter(e => e.terms.length >= 2 || e.score >= 2.65)
    .sort((a, b) => b.score - a.score)

  const semDeg = new Uint8Array(nodes.length)
  for (const c of candidates) {
    if (semDeg[c.a] >= 2 || semDeg[c.b] >= 2) continue
    if (edges.length >= Math.min(480, nodes.length * 1.4)) break
    addEdge(c.a, c.b, 'semantic', clamp(c.score / 5, 0.35, 1), c.terms)
    semDeg[c.a]++
    semDeg[c.b]++
  }

  // 3) Word Cloud terms ranked by count × recall heat
  const termAgg = new Map()
  for (const n of nodes) {
    for (const t of n.tokens) {
      let entry = termAgg.get(t)
      if (!entry) {
        entry = {
          term: t,
          count: 0,
          totalRecall: 0,
          typeCounts: {},
          scopes: new Map(),
          nodeIndices: [],
        }
        termAgg.set(t, entry)
      }
      entry.count++
      entry.totalRecall += n.recall
      entry.typeCounts[n.type] = (entry.typeCounts[n.type] || 0) + 1
      entry.scopes.set(n.scopeLabel, (entry.scopes.get(n.scopeLabel) || 0) + 1)
      entry.nodeIndices.push(n.idx)
    }
  }

  const minTermCount = nodes.length >= 16 ? 2 : 1
  const terms = [...termAgg.values()]
    .filter(e => e.count >= minTermCount)
    .map(e => {
      let domType = 'project', best = -1
      for (const [k, v] of Object.entries(e.typeCounts)) {
        if (v > best) { best = v; domType = k }
      }
      const meta = TYPE_META[domType] || DEFAULT_TYPE
      const topScopes = [...e.scopes.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map(s => s[0])
      const score = e.count * (1 + Math.log1p(e.totalRecall) * 0.48)
      return {
        term: e.term,
        count: e.count,
        totalRecall: e.totalRecall,
        score,
        type: domType,
        color: meta.color,
        rgb: meta.rgb,
        topScopes,
        nodeIndices: e.nodeIndices,
        nodeSet: new Set(e.nodeIndices),
      }
    })
    .sort((a, b) => b.score - a.score)
    .slice(0, 82)

  // Assign initial spatial layouts for both Graph & 3D Planet
  layoutInitialGraph(hubs, nodes, hubByScope)
  layoutSphere(hubs, nodes, hubByScope)

  return { nodes, hubs, hubByScope, edges, terms, maxRecall }
}

function layoutInitialGraph(hubs, nodes, hubByScope) {
  const hubCount = hubs.length
  const golden = Math.PI * (3 - Math.sqrt(5))
  // 宽屏星系布局：大星团充裕排布在横宽主带，全局记忆居于枢纽，避免簇间相互重叠。
  hubs.forEach((h, i) => {
    h.clusterR = 28 + Math.sqrt(h.count) * 10.5
    if (i === 0 && h.isGlobal && hubCount > 1) {
      h.anchorX = 0
      h.anchorY = 0
    } else {
      const ringIdx = h.isGlobal ? i : (hubs[0]?.isGlobal ? i - 1 : i)
      const isMajor = h.count >= 15
      if (hubCount <= 1) {
        h.anchorX = 0
        h.anchorY = 0
      } else if (isMajor) {
        const majorHubs = hubs.filter(x => !x.isGlobal && x.count >= 15)
        const mIdx = Math.max(0, majorHubs.indexOf(h))
        const mTotal = Math.max(majorHubs.length, 1)
        const angle = (mIdx / mTotal) * Math.PI * 2 - Math.PI * 0.62
        const dist = 255 + Math.min(h.count, 80) * 0.7
        h.anchorX = Math.cos(angle) * dist * 1.48
        h.anchorY = Math.sin(angle) * dist * 0.92
      } else {
        const minorHubs = hubs.filter(x => !x.isGlobal && x.count < 15)
        const sIdx = Math.max(0, minorHubs.indexOf(h))
        const sTotal = Math.max(minorHubs.length, 1)
        const angle = (sIdx / sTotal) * Math.PI * 2 + 0.35
        const dist = 420 + (sIdx % 2) * 65
        h.anchorX = Math.cos(angle) * dist * 1.44
        h.anchorY = Math.sin(angle) * dist * 0.86
      }
    }
    h.x = h.anchorX
    h.y = h.anchorY
  })

  for (const h of hubs) {
    const nCount = h.nodeIndices.length
    const baseR = h.clusterR || (28 + Math.sqrt(nCount) * 10.5)
    h.nodeIndices.forEach((ni, k) => {
      const node = nodes[ni]
      const a = k * golden + hashStr(node.id) * 0.4
      const frac = Math.sqrt((k + 0.6) / Math.max(nCount, 1))
      // 高召回记忆靠枢纽更近、权重更突出
      const r = baseR * (0.28 + frac * 0.85) * (1 - node.heat * 0.20)
      node.x = h.x + Math.cos(a) * r
      node.y = h.y + Math.sin(a) * r
      node.vx = 0
      node.vy = 0
    })
  }
}

function layoutSphere(hubs, nodes, hubByScope) {
  const count = Math.max(hubs.length, 1)
  const goldenAngle = Math.PI * (3 - Math.sqrt(5))
  // 按大陆规模均衡散布到整个 360° 球面（大星团交替分布在赤道与南北中纬，避免挤在北极）
  const majorHubs = hubs.filter(h => h.count >= 12)
  const minorHubs = hubs.filter(h => h.count < 12)

  majorHubs.forEach((h, i) => {
    const total = Math.max(majorHubs.length, 1)
    const lon = (i / total) * Math.PI * 2 + 0.25
    // 在赤道与中纬间交错分布，让正面与背面始终充满光亮大陆
    const lat = i === 0 ? 0.12 : ((i % 2 === 1 ? 1 : -1) * (0.28 + ((i >> 1) % 2) * 0.22))
    const cosL = Math.cos(lat)
    h.sx = Math.sin(lon) * cosL
    h.sy = Math.sin(lat)
    h.sz = Math.cos(lon) * cosL
  })

  minorHubs.forEach((h, i) => {
    const total = Math.max(minorHubs.length, 1)
    const band = i % 2 === 0 ? 1 : -1
    const lat = band * (0.42 + ((i * 0.37) % 0.48))
    const lon = i * goldenAngle * 1.45 + 0.8
    const cosL = Math.cos(lat)
    h.sx = Math.sin(lon) * cosL
    h.sy = Math.sin(lat)
    h.sz = Math.cos(lon) * cosL
  })

  if (count === 1 && hubs[0]) {
    hubs[0].sx = 0; hubs[0].sy = 0.12; hubs[0].sz = 0.992
  }

  // 在对应范围大陆极点周围按球面切空间螺旋铺展节点
  for (const h of hubs) {
    const nx = h.sx, ny = h.sy, nz = h.sz
    const upX = Math.abs(ny) < 0.9 ? 0 : 1
    const upY = Math.abs(ny) < 0.9 ? 1 : 0
    const upZ = 0
    let ux = upY * nz - upZ * ny
    let uy = upZ * nx - upX * nz
    let uz = upX * ny - upY * nx
    const uLen = Math.hypot(ux, uy, uz) || 1
    ux /= uLen; uy /= uLen; uz /= uLen
    const vx = ny * uz - nz * uy
    const vy = nz * ux - nx * uz
    const vz = nx * uy - ny * ux

    const capMax = clamp(0.16 + Math.sqrt(h.nodeIndices.length) * 0.068, 0.18, 0.78)
    h.nodeIndices.forEach((ni, k) => {
      const node = nodes[ni]
      const a = k * goldenAngle + hashStr(node.id) * 0.5
      const dist = capMax * Math.sqrt((k + 0.5) / Math.max(h.nodeIndices.length, 1))
      const sinD = Math.sin(dist)
      const cosD = Math.cos(dist)
      const cosA = Math.cos(a)
      const sinA = Math.sin(a)
      let px = nx * cosD + (ux * cosA + vx * sinA) * sinD
      let py = ny * cosD + (uy * cosA + vy * sinA) * sinD
      let pz = nz * cosD + (uz * cosA + vz * sinA) * sinD
      const pLen = Math.hypot(px, py, pz) || 1
      node.sx = px / pLen
      node.sy = py / pLen
      node.sz = pz / pLen
    })
  }
}

export function createController(canvas, callbacks = {}) {
  const ctx = canvas.getContext('2d')
  const reducedMotion = typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches

  let width = 800
  let height = 520
  let dpr = Math.min(window.devicePixelRatio || 1, 2)
  let mode = 'graph' // 'graph' | 'planet' | 'cloud'
  let model = buildMemoryModel([], [])
  let highlightScopeId = ''
  let selectedTopic = ''
  let spinning = !reducedMotion
  let destroyed = false
  let rafId = 0
  let lastFrame = 0
  let time = 0

  // Graph camera & physics state
  let camX = 0, camY = 0, camZoom = 1
  let targetCamX = 0, targetCamY = 0, targetCamZoom = 1
  let simAlpha = 0
  let dragKind = null // 'pan' | 'node' | 'hub' | 'planet'
  let dragTarget = null
  let pointerDown = false
  let downX = 0, downY = 0
  let lastX = 0, lastY = 0
  let movedDist = 0
  let hover = null // { kind: 'node'|'hub'|'word', data, x, y }

  // Planet 3D rotation state
  let rotY = 0.28
  let rotX = 0.16
  let velY = 0
  let velX = 0
  let targetRotY = null
  let targetRotX = null
  let planetZoom = 1
  let targetPlanetZoom = 1
  let projectedNodes = []
  let projectedHubs = []

  // Ambient subtle starfield (screen-normalized)
  const bgStars = Array.from({ length: 76 }, (_, i) => ({
    x: hashStr('sx' + i),
    y: hashStr('sy' + i),
    r: 0.55 + hashStr('sr' + i) * 1.15,
    a: 0.08 + hashStr('sa' + i) * 0.24,
    phase: hashStr('sp' + i) * Math.PI * 2,
  }))

  // Word cloud packed layout cache
  let cloudBoxes = []
  let cloudLayoutKey = ''

  function emitTooltip(next) {
    callbacks.onHover?.(next)
  }

  function resize() {
    if (destroyed) return
    const rect = canvas.parentElement?.getBoundingClientRect() || canvas.getBoundingClientRect()
    width = Math.max(300, Math.round(rect.width))
    height = Math.max(320, Math.round(rect.height))
    dpr = Math.min(window.devicePixelRatio || 1, 2)
    canvas.width = Math.round(width * dpr)
    canvas.height = Math.round(height * dpr)
    canvas.style.width = width + 'px'
    canvas.style.height = height + 'px'
    cloudLayoutKey = ''
    if (mode === 'cloud') layoutCloud()
    if (mode === 'graph') fitGraphCamera(true)
    scheduleFrame()
  }

  function fitGraphCamera(instant = false) {
    if (!model.nodes.length) {
      targetCamX = 0; targetCamY = 0; targetCamZoom = 1
      if (instant) { camX = 0; camY = 0; camZoom = 1 }
      return
    }
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity
    for (const n of model.nodes) {
      if (n.x < minX) minX = n.x
      if (n.x > maxX) maxX = n.x
      if (n.y < minY) minY = n.y
      if (n.y > maxY) maxY = n.y
    }
    for (const h of model.hubs) {
      if (h.x < minX) minX = h.x
      if (h.x > maxX) maxX = h.x
      if (h.y < minY) minY = h.y
      if (h.y > maxY) maxY = h.y
    }
    const spanX = Math.max(220, maxX - minX + 120)
    const spanY = Math.max(180, maxY - minY + 120)
    const padW = Math.max(220, width - 84)
    const padH = Math.max(180, height - 118)
    targetCamX = (minX + maxX) / 2
    targetCamY = (minY + maxY) / 2
    targetCamZoom = clamp(Math.min(padW / spanX, padH / spanY), 0.45, 1.55)
    if (instant) {
      camX = targetCamX
      camY = targetCamY
      camZoom = targetCamZoom
    }
  }

  function focusScope(scopeId) {
    if (!scopeId) {
      resetView()
      return
    }
    const hub = model.hubByScope.get(scopeId)
    if (!hub) return
    if (mode === 'graph') {
      targetCamX = hub.x
      targetCamY = hub.y
      const spread = 95 + Math.sqrt(hub.count) * 18
      targetCamZoom = clamp(Math.min(width, height) / (spread * 2.6), 0.9, 2.2)
    } else if (mode === 'planet') {
      // 将大陆极点旋转至屏幕正前方 (0, 0, 1)
      targetRotY = -Math.atan2(hub.sx, hub.sz)
      targetRotX = Math.asin(clamp(hub.sy, -0.92, 0.92))
      targetPlanetZoom = 1.15
      velX = 0; velY = 0
    }
    scheduleFrame()
  }

  function resetView() {
    if (mode === 'graph') {
      fitGraphCamera(false)
    } else if (mode === 'planet') {
      targetRotX = 0.16
      targetRotY = null
      targetPlanetZoom = 1
      velX = 0; velY = 0
    }
    scheduleFrame()
  }

  // ─── Force Simulation Step (Spatial Grid Accelerated) ───
  function stepGraph(alpha) {
    const { nodes, hubs, hubByScope, edges } = model
    if (!nodes.length) return

    // 1. Hub soft anchor + hub-hub repulsion (ensures clusters never collide)
    for (let i = 0; i < hubs.length; i++) {
      const h = hubs[i]
      if (dragKind === 'hub' && dragTarget === h) continue
      h.vx += (h.anchorX - h.x) * 0.032 * alpha
      h.vy += (h.anchorY - h.y) * 0.032 * alpha
      for (let j = i + 1; j < hubs.length; j++) {
        const o = hubs[j]
        let dx = o.x - h.x, dy = o.y - h.y
        let d2 = dx * dx + dy * dy + 1
        const minDist = (h.clusterR || 60) + (o.clusterR || 60) + 76
        if (d2 < minDist * minDist) {
          const d = Math.sqrt(d2)
          const f = ((minDist - d) / d) * 0.16 * alpha
          h.vx -= dx * f; h.vy -= dy * f
          o.vx += dx * f; o.vy += dy * f
        }
      }
      h.vx *= 0.80; h.vy *= 0.80
      h.x += h.vx; h.y += h.vy
    }

    // 2. Spatial grid repulsion among memory nodes
    const cellSize = 44
    const grid = new Map()
    for (let i = 0; i < nodes.length; i++) {
      const n = nodes[i]
      const cx = Math.floor(n.x / cellSize)
      const cy = Math.floor(n.y / cellSize)
      const key = cx * 73856093 ^ cy * 19349663
      let bucket = grid.get(key)
      if (!bucket) { bucket = []; grid.set(key, bucket) }
      bucket.push(i)
    }

    for (let i = 0; i < nodes.length; i++) {
      const n = nodes[i]
      const cx = Math.floor(n.x / cellSize)
      const cy = Math.floor(n.y / cellSize)
      for (let gx = cx - 1; gx <= cx + 1; gx++) {
        for (let gy = cy - 1; gy <= cy + 1; gy++) {
          const bucket = grid.get(gx * 73856093 ^ gy * 19349663)
          if (!bucket) continue
          for (let bi = 0; bi < bucket.length; bi++) {
            const j = bucket[bi]
            if (j <= i) continue
            const o = nodes[j]
            let dx = o.x - n.x
            let dy = o.y - n.y
            let d2 = dx * dx + dy * dy
            if (d2 < 0.01) { dx = (hashStr(n.id + j) - 0.5) * 2; dy = (hashStr(o.id + i) - 0.5) * 2; d2 = dx * dx + dy * dy + 0.1 }
            const minSep = n.radius + o.radius + 9.5
            if (d2 < 1900) {
              const d = Math.sqrt(d2)
              let push = (26 / (d2 + 18)) * alpha
              if (d < minSep) push += ((minSep - d) / d) * 0.42 * alpha
              const fx = (dx / d) * push * d
              const fy = (dy / d) * push * d
              n.vx -= fx; n.vy -= fy
              o.vx += fx; o.vy += fy
            }
          }
        }
      }
    }

    // 3. Hub attraction (keeps clusters tidy and legible)
    for (let i = 0; i < nodes.length; i++) {
      const n = nodes[i]
      const hub = hubByScope.get(n.scopeId)
      if (!hub) continue
      const dx = hub.x - n.x
      const dy = hub.y - n.y
      const d = Math.hypot(dx, dy) || 1
      const targetDist = (hub.clusterR || 48) * (0.85 - n.heat * 0.25)
      const k = d > targetDist ? 0.052 : 0.016
      const pull = (d - targetDist * 0.58) * k * alpha
      n.vx += (dx / d) * pull
      n.vy += (dy / d) * pull
    }

    // 4. Semantic & session spring links
    for (let i = 0; i < edges.length; i++) {
      const e = edges[i]
      const a = nodes[e.a], b = nodes[e.b]
      const sameHub = a.scopeId === b.scopeId
      const dx = b.x - a.x, dy = b.y - a.y
      const d = Math.hypot(dx, dy) || 1
      const rest = sameHub ? 32 : 120
      const strength = (sameHub ? 0.022 : 0.0055) * e.weight * alpha
      const f = (d - rest) * strength
      const fx = (dx / d) * f, fy = (dy / d) * f
      a.vx += fx; a.vy += fy
      b.vx -= fx; b.vy -= fy
    }

    // 5. Integrate velocities
    for (let i = 0; i < nodes.length; i++) {
      const n = nodes[i]
      if (dragKind === 'node' && dragTarget === n) { n.vx = 0; n.vy = 0; continue }
      n.vx *= 0.80
      n.vy *= 0.80
      n.x += clamp(n.vx, -18, 18)
      n.y += clamp(n.vy, -18, 18)
    }
  }

  function warmStartGraph() {
    for (let i = 0; i < 72; i++) {
      stepGraph(Math.max(0.08, 1 - i / 85))
    }
    simAlpha = 0.28
    fitGraphCamera(true)
  }

  // ─── Word Cloud Archimedean Spiral Packing ───
  function layoutCloud() {
    const key = `${width}x${height}:${model.terms.length}:${model.terms[0]?.term || ''}`
    if (cloudLayoutKey === key) return
    cloudLayoutKey = key
    cloudBoxes = []
    if (!model.terms.length) return

    const cx = width / 2
    const cy = height / 2 + 8
    const maxScore = model.terms[0].score || 1
    const minScore = model.terms[model.terms.length - 1].score || 0
    const span = Math.max(0.001, maxScore - minScore)
    const placed = []
    const padX = 9
    const padY = 5
    const safeTop = 44
    const safeBottom = height - 42
    const safeLeft = 24
    const safeRight = width - 24
    const aspect = clamp((width - 60) / Math.max(240, height - 96), 1.3, 2.55)

    ctx.save()
    for (let i = 0; i < model.terms.length; i++) {
      const t = model.terms[i]
      const norm = Math.pow((t.score - minScore) / span, 0.58)
      const fontSize = Math.round(clamp(13 + norm * (width < 640 ? 24 : 38), 12, 52))
      const weight = norm > 0.62 ? 680 : norm > 0.28 ? 560 : 460
      ctx.font = `${weight} ${fontSize}px -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", sans-serif`
      const metrics = ctx.measureText(t.term)
      const tw = Math.ceil(metrics.width)
      const th = Math.ceil(fontSize * 1.18)

      let placedBox = null
      const startAngle = hashStr(t.term) * Math.PI * 2
      for (let step = 0; step < 540; step++) {
        const theta = startAngle + step * 0.24
        const r = step * 0.92
        const x = cx + Math.cos(theta) * r * aspect
        const y = cy + Math.sin(theta) * r
        const x0 = x - tw / 2 - padX
        const y0 = y - th / 2 - padY
        const x1 = x + tw / 2 + padX
        const y1 = y + th / 2 + padY
        if (x0 < safeLeft || x1 > safeRight || y0 < safeTop || y1 > safeBottom) continue
        let hit = false
        for (let p = 0; p < placed.length; p++) {
          const b = placed[p]
          if (x0 < b.x1 && x1 > b.x0 && y0 < b.y1 && y1 > b.y0) { hit = true; break }
        }
        if (!hit) {
          placedBox = {
            term: t,
            x, y, tw, th, x0, y0, x1, y1,
            fontSize, weight, norm,
          }
          placed.push(placedBox)
          break
        }
      }
      if (placedBox) cloudBoxes.push(placedBox)
    }
    ctx.restore()
  }

  // ─── Coordinate Transforms ───
  function worldToScreen(wx, wy) {
    return [
      (wx - camX) * camZoom + width / 2,
      (wy - camY) * camZoom + height / 2 + 6,
    ]
  }

  function screenToWorld(sx, sy) {
    return [
      (sx - width / 2) / camZoom + camX,
      (sy - height / 2 - 6) / camZoom + camY,
    ]
  }

  function rotate3D(x, y, z, rx, ry) {
    const cy = Math.cos(ry), sy = Math.sin(ry)
    const x1 = x * cy + z * sy
    const z1 = -x * sy + z * cy
    const cx = Math.cos(rx), sx = Math.sin(rx)
    const y2 = y * cx - z1 * sx
    const z2 = y * sx + z1 * cx
    return [x1, y2, z2]
  }

  // ─── Shared Helpers ───
  function getTopicNodeSet() {
    if (!selectedTopic) return null
    const found = model.terms.find(t => t.term === selectedTopic)
    if (found) return found.nodeSet
    const lower = selectedTopic.toLowerCase()
    const set = new Set()
    for (const n of model.nodes) {
      if (n.tokens.some(t => t.toLowerCase() === lower) || String(n.item.description || '').toLowerCase().includes(lower)) {
        set.add(n.idx)
      }
    }
    return set
  }

  function drawBackdropStars() {
    for (let i = 0; i < bgStars.length; i++) {
      const s = bgStars[i]
      const twinkle = 0.72 + 0.28 * Math.sin(time * 0.9 + s.phase)
      ctx.fillStyle = `rgba(218, 232, 255, ${(s.a * twinkle).toFixed(3)})`
      ctx.beginPath()
      ctx.arc(s.x * width, s.y * height, s.r, 0, Math.PI * 2)
      ctx.fill()
    }
  }

  // ─── Render Mode 1: Knowledge Graph (Force Constellation) ───
  function renderGraph() {
    const { nodes, hubs, hubByScope, edges } = model
    drawBackdropStars()

    // Subtle world-space celestial reticle
    ctx.save()
    const [ox, oy] = worldToScreen(0, 0)
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.028)'
    ctx.lineWidth = 1
    for (const r of [140, 290, 460]) {
      ctx.beginPath()
      ctx.arc(ox, oy, r * camZoom, 0, Math.PI * 2)
      ctx.stroke()
    }
    ctx.beginPath()
    ctx.moveTo(ox - 540 * camZoom, oy); ctx.lineTo(ox + 540 * camZoom, oy)
    ctx.moveTo(ox, oy - 540 * camZoom); ctx.lineTo(ox, oy + 540 * camZoom)
    ctx.stroke()
    ctx.restore()

    if (!nodes.length) return

    const topicSet = getTopicNodeSet()
    const hoveredNode = hover?.kind === 'node' ? hover.data : null
    const hoveredHub = hover?.kind === 'hub' ? hover.data : null
    const activeScope = hoveredHub?.scopeId || highlightScopeId || ''
    const hasFocus = !!(hoveredNode || activeScope || topicSet)

    const isNodeLit = (n) => {
      if (hoveredNode) return n.idx === hoveredNode.idx || hoveredNode.neighbors.has(n.idx)
      if (activeScope) return n.scopeId === activeScope
      if (topicSet) return topicSet.has(n.idx)
      return true
    }

    // 1. Subtle cluster nebulae behind major hubs
    for (const h of hubs) {
      if (h.count < 2) continue
      const [hx, hy] = worldToScreen(h.x, h.y)
      const nr = (48 + Math.sqrt(h.count) * 14) * camZoom
      if (hx + nr < 0 || hx - nr > width || hy + nr < 0 || hy - nr > height) continue
      const lit = !hasFocus || activeScope === h.scopeId || (hoveredNode && hoveredNode.scopeId === h.scopeId)
      const grad = ctx.createRadialGradient(hx, hy, 2, hx, hy, nr)
      grad.addColorStop(0, rgba(h.rgb, lit ? 0.085 : 0.022))
      grad.addColorStop(0.55, rgba(h.rgb, lit ? 0.026 : 0.006))
      grad.addColorStop(1, rgba(h.rgb, 0))
      ctx.fillStyle = grad
      ctx.beginPath()
      ctx.arc(hx, hy, nr, 0, Math.PI * 2)
      ctx.fill()
    }

    // 2. Hub-to-memory delicate filaments
    ctx.lineWidth = 0.8
    for (const n of nodes) {
      const h = hubByScope.get(n.scopeId)
      if (!h) continue
      const lit = isNodeLit(n) && (!hoveredNode || n.idx === hoveredNode.idx)
      if (hasFocus && !lit) continue
      const [hx, hy] = worldToScreen(h.x, h.y)
      const [nx, ny] = worldToScreen(n.x, n.y)
      ctx.strokeStyle = rgba(n.rgb, hoveredNode?.idx === n.idx ? 0.38 : activeScope ? 0.16 : 0.065)
      ctx.beginPath()
      ctx.moveTo(hx, hy)
      ctx.lineTo(nx, ny)
      ctx.stroke()
    }

    // 3. Semantic & same-session curved cross-edges
    for (const e of edges) {
      const a = nodes[e.a], b = nodes[e.b]
      const focusedEdge = hoveredNode
        ? (e.a === hoveredNode.idx || e.b === hoveredNode.idx)
        : activeScope
          ? (a.scopeId === activeScope || b.scopeId === activeScope)
          : topicSet
            ? (topicSet.has(e.a) && topicSet.has(e.b))
            : false
      if (hasFocus && !focusedEdge) continue
      const [ax, ay] = worldToScreen(a.x, a.y)
      const [bx, by] = worldToScreen(b.x, b.y)
      const mx = (ax + bx) / 2
      const my = (ay + by) / 2
      const dx = bx - ax, dy = by - ay
      const curve = a.scopeId === b.scopeId ? 0.12 : 0.18
      const cx = mx - dy * curve
      const cy = my + dx * curve
      ctx.lineWidth = focusedEdge ? (e.kind === 'session' ? 1.55 : 1.25) : (a.scopeId === b.scopeId ? 0.65 : 0.85)
      const rgb = e.kind === 'session' ? [107, 232, 255] : a.rgb
      ctx.strokeStyle = rgba(rgb, focusedEdge ? 0.66 : (a.scopeId === b.scopeId ? 0.08 : 0.145))
      ctx.beginPath()
      ctx.moveTo(ax, ay)
      ctx.quadraticCurveTo(cx, cy, bx, by)
      ctx.stroke()

      // Highlight shared concept badge on hovered node's direct links
      if (hoveredNode && focusedEdge && e.shared?.length) {
        const lx = 0.25 * ax + 0.5 * cx + 0.25 * bx
        const ly = 0.25 * ay + 0.5 * cy + 0.25 * by
        const tag = e.shared[0]
        ctx.font = '500 10px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif'
        const tw = ctx.measureText(tag).width + 10
        ctx.fillStyle = 'rgba(18, 20, 24, 0.88)'
        ctx.strokeStyle = rgba(rgb, 0.42)
        ctx.lineWidth = 0.8
        ctx.beginPath()
        ctx.roundRect(lx - tw / 2, ly - 8.5, tw, 17, 8.5)
        ctx.fill()
        ctx.stroke()
        ctx.fillStyle = 'rgba(238, 244, 255, 0.92)'
        ctx.textAlign = 'center'
        ctx.textBaseline = 'middle'
        ctx.fillText(tag, lx, ly + 0.5)
      }
    }

    // 4. Memory star nodes
    for (const n of nodes) {
      const [sx, sy] = worldToScreen(n.x, n.y)
      const r = n.radius * clamp(Math.pow(camZoom, 0.62), 0.7, 1.85)
      if (sx + r * 3 < 0 || sx - r * 3 > width || sy + r * 3 < 0 || sy - r * 3 > height) continue
      const lit = isNodeLit(n)
      const isSelf = hoveredNode?.idx === n.idx
      const alpha = isSelf ? 1 : lit ? (0.48 + n.heat * 0.52) : 0.11

      // Warm halo for recalled or hovered nodes
      if ((lit && n.recall >= 5) || isSelf) {
        const glowR = r * (isSelf ? 3.8 : 2.5 + n.heat * 0.8)
        const grad = ctx.createRadialGradient(sx, sy, r * 0.2, sx, sy, glowR)
        grad.addColorStop(0, rgba(n.rgb, isSelf ? 0.45 : 0.22 * n.heat))
        grad.addColorStop(1, rgba(n.rgb, 0))
        ctx.fillStyle = grad
        ctx.beginPath()
        ctx.arc(sx, sy, glowR, 0, Math.PI * 2)
        ctx.fill()
      }

      ctx.fillStyle = rgba(n.rgb, alpha)
      ctx.beginPath()
      ctx.arc(sx, sy, isSelf ? r * 1.25 : r, 0, Math.PI * 2)
      ctx.fill()

      // Specular bright core on hot or hovered stars
      if (lit && (n.heat > 0.32 || isSelf)) {
        ctx.fillStyle = `rgba(255, 255, 255, ${(isSelf ? 0.9 : 0.55 * n.heat).toFixed(3)})`
        ctx.beginPath()
        ctx.arc(sx, sy, Math.max(1.2, r * 0.36), 0, Math.PI * 2)
        ctx.fill()
      }

      // Outer orbit ring on hovered or top-recalled memories
      if (isSelf || (lit && n.recall >= 20)) {
        ctx.strokeStyle = rgba(n.rgb, isSelf ? 0.85 : 0.35)
        ctx.lineWidth = isSelf ? 1.4 : 0.9
        ctx.beginPath()
        ctx.arc(sx, sy, (isSelf ? r * 1.25 : r) + 3.2, 0, Math.PI * 2)
        ctx.stroke()
      }
    }

    // 5. Scope Hub celestial anchors
    const labelRects = []
    const canPlaceRect = (x0, y0, x1, y1) => {
      for (let i = 0; i < labelRects.length; i++) {
        const b = labelRects[i]
        if (x0 < b[2] && x1 > b[0] && y0 < b[3] && y1 > b[1]) return false
      }
      labelRects.push([x0, y0, x1, y1])
      return true
    }

    for (const h of hubs) {
      const [hx, hy] = worldToScreen(h.x, h.y)
      if (hx < -80 || hx > width + 80 || hy < -60 || hy > height + 60) continue
      const lit = !hasFocus || activeScope === h.scopeId || (hoveredNode && hoveredNode.scopeId === h.scopeId)
      const hr = clamp(h.radius * Math.pow(camZoom, 0.45), 6.5, 19)

      // Outer orbital ring
      ctx.strokeStyle = rgba(h.rgb, lit ? 0.42 : 0.10)
      ctx.lineWidth = hoveredHub?.scopeId === h.scopeId ? 1.8 : 1.1
      ctx.beginPath()
      ctx.arc(hx, hy, hr + 3.5, 0, Math.PI * 2)
      ctx.stroke()

      // Translucent obsidian hub disc
      ctx.fillStyle = lit ? 'rgba(20, 23, 28, 0.86)' : 'rgba(20, 23, 28, 0.42)'
      ctx.beginPath()
      ctx.arc(hx, hy, hr, 0, Math.PI * 2)
      ctx.fill()
      ctx.strokeStyle = rgba(h.rgb, lit ? 0.72 : 0.16)
      ctx.lineWidth = 1.2
      ctx.stroke()

      // Inner dot
      ctx.fillStyle = rgba(h.rgb, lit ? 0.95 : 0.25)
      ctx.beginPath()
      ctx.arc(hx, hy, Math.max(2.2, hr * 0.26), 0, Math.PI * 2)
      ctx.fill()

      // Hub pill label
      if (lit || h.count >= 4 || camZoom > 1.1) {
        const text = `${h.label} · ${h.count}`
        ctx.font = '600 11px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif'
        const tw = ctx.measureText(text).width + 14
        const th = 20
        const lx = hx - tw / 2
        const ly = hy - hr - th - 6
        if (canPlaceRect(lx - 2, ly - 2, lx + tw + 2, ly + th + 2) || hoveredHub?.scopeId === h.scopeId) {
          ctx.fillStyle = lit ? 'rgba(18, 21, 26, 0.82)' : 'rgba(18, 21, 26, 0.42)'
          ctx.strokeStyle = rgba(h.rgb, lit ? 0.34 : 0.10)
          ctx.lineWidth = 0.9
          ctx.beginPath()
          ctx.roundRect(lx, ly, tw, th, 10)
          ctx.fill()
          ctx.stroke()
          ctx.fillStyle = lit ? 'rgba(242, 246, 255, 0.94)' : 'rgba(200, 210, 224, 0.36)'
          ctx.textAlign = 'center'
          ctx.textBaseline = 'middle'
          ctx.fillText(text, hx, ly + th / 2 + 0.5)
        }
      }
    }

    // 6. Progressive memory labels (on hover, zoomed-in inspection, or small filtered sets)
    const labelCandidates = [...nodes]
      .filter(n => isNodeLit(n) && (hoveredNode ? (n.idx === hoveredNode.idx || hoveredNode.neighbors.has(n.idx)) : (camZoom > 1.32 || nodes.length <= 24)))
      .sort((a, b) => (b.idx === hoveredNode?.idx ? 999 : 0) - (a.idx === hoveredNode?.idx ? 999 : 0) || b.recall - a.recall)
      .slice(0, camZoom > 1.32 ? 42 : 10)

    ctx.font = '500 10.5px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif'
    ctx.textAlign = 'left'
    ctx.textBaseline = 'middle'
    for (const n of labelCandidates) {
      const [sx, sy] = worldToScreen(n.x, n.y)
      if (sx < 14 || sx > width - 48 || sy < 52 || sy > height - 48) continue
      const r = n.radius * clamp(Math.pow(camZoom, 0.62), 0.7, 1.85)
      const label = n.shortTitle
      const tw = ctx.measureText(label).width
      const x0 = sx + r + 7
      const y0 = sy - 9
      if (!canPlaceRect(x0 - 4, y0 - 2, x0 + tw + 10, y0 + 20)) continue
      ctx.fillStyle = 'rgba(15, 18, 23, 0.80)'
      ctx.beginPath()
      ctx.roundRect(x0 - 5, y0, tw + 10, 18, 6)
      ctx.fill()
      ctx.fillStyle = hoveredNode?.idx === n.idx ? '#ffffff' : 'rgba(232, 238, 248, 0.88)'
      ctx.fillText(label, x0, sy + 0.5)
    }
  }

  // ─── Render Mode 2: 3D Celestial Memory Planet ───
  function renderPlanet() {
    const { nodes, hubs, edges } = model
    drawBackdropStars()

    const cx = width / 2
    const cy = height / 2 + 4
    const R = Math.min(width, height) * 0.355 * planetZoom
    const fov = R * 3.4

    const project = (x, y, z, alt = 1) => {
      const [rx, ry, rz] = rotate3D(x * alt, y * alt, z * alt, rotX, rotY)
      const scale = fov / (fov - rz * R)
      return {
        x: cx + rx * R * scale,
        y: cy - ry * R * scale,
        z: rz,
        scale,
      }
    }

    // 1. Atmospheric outer corona
    const corona = ctx.createRadialGradient(cx, cy, R * 0.78, cx, cy, R * 1.34)
    corona.addColorStop(0, 'rgba(96, 178, 255, 0.08)')
    corona.addColorStop(0.55, 'rgba(130, 110, 255, 0.035)')
    corona.addColorStop(1, 'rgba(0, 0, 0, 0)')
    ctx.fillStyle = corona
    ctx.beginPath()
    ctx.arc(cx, cy, R * 1.34, 0, Math.PI * 2)
    ctx.fill()

    // 2. Obsidian-sapphire planet sphere body
    const sphereGrad = ctx.createRadialGradient(
      cx - R * 0.34, cy - R * 0.34, R * 0.08,
      cx, cy, R
    )
    sphereGrad.addColorStop(0, 'rgba(38, 48, 66, 0.52)')
    sphereGrad.addColorStop(0.58, 'rgba(18, 22, 30, 0.76)')
    sphereGrad.addColorStop(0.92, 'rgba(12, 15, 22, 0.88)')
    sphereGrad.addColorStop(1, 'rgba(107, 232, 255, 0.22)')
    ctx.fillStyle = sphereGrad
    ctx.beginPath()
    ctx.arc(cx, cy, R, 0, Math.PI * 2)
    ctx.fill()

    // Fresnel specular rim
    ctx.strokeStyle = 'rgba(165, 215, 255, 0.16)'
    ctx.lineWidth = 1.2
    ctx.beginPath()
    ctx.arc(cx, cy, R, 0, Math.PI * 2)
    ctx.stroke()

    // 3. Latitude & Longitude graticule
    ctx.save()
    ctx.beginPath()
    ctx.arc(cx, cy, R, 0, Math.PI * 2)
    ctx.clip()

    const drawCurve3D = (pts, strokeFront, strokeBack, lw = 0.7) => {
      ctx.lineWidth = lw
      for (let i = 0; i < pts.length - 1; i++) {
        const a = pts[i], b = pts[i + 1]
        const zAvg = (a.z + b.z) * 0.5
        ctx.strokeStyle = zAvg >= 0 ? strokeFront : strokeBack
        ctx.beginPath()
        ctx.moveTo(a.x, a.y)
        ctx.lineTo(b.x, b.y)
        ctx.stroke()
      }
    }

    // Latitudes
    for (const latDeg of [-60, -30, 0, 30, 60]) {
      const lat = (latDeg * Math.PI) / 180
      const cosL = Math.cos(lat), sinL = Math.sin(lat)
      const pts = []
      for (let s = 0; s <= 48; s++) {
        const lon = (s / 48) * Math.PI * 2
        pts.push(project(Math.cos(lon) * cosL, sinL, Math.sin(lon) * cosL, 1))
      }
      const isEq = latDeg === 0
      drawCurve3D(pts, isEq ? 'rgba(160,215,255,0.14)' : 'rgba(255,255,255,0.055)', 'rgba(255,255,255,0.015)', isEq ? 1 : 0.65)
    }
    // Longitudes
    for (let m = 0; m < 8; m++) {
      const lon = (m / 8) * Math.PI
      const pts = []
      for (let s = 0; s <= 36; s++) {
        const lat = (s / 36) * Math.PI * 2
        pts.push(project(Math.cos(lat) * Math.cos(lon), Math.sin(lat), Math.cos(lat) * Math.sin(lon), 1))
      }
      drawCurve3D(pts, 'rgba(255,255,255,0.048)', 'rgba(255,255,255,0.012)', 0.65)
    }
    ctx.restore()

    // Tilted celestial orbital ring
    const ringPts = []
    for (let s = 0; s <= 64; s++) {
      const a = (s / 64) * Math.PI * 2
      const rx = Math.cos(a) * 1.24
      const rz = Math.sin(a) * 1.24
      const tilt = 0.32
      ringPts.push(project(rx, Math.sin(a) * tilt, rz, 1))
    }
    drawCurve3D(ringPts, 'rgba(120, 210, 255, 0.14)', 'rgba(120, 210, 255, 0.03)', 0.9)

    if (!nodes.length) {
      projectedNodes = []
      projectedHubs = []
      return
    }

    const topicSet = getTopicNodeSet()
    const hoveredNode = hover?.kind === 'node' ? hover.data : null
    const hoveredHub = hover?.kind === 'hub' ? hover.data : null
    const activeScope = hoveredHub?.scopeId || highlightScopeId || ''
    const hasFocus = !!(hoveredNode || activeScope || topicSet)

    const isNodeLit = (n) => {
      if (hoveredNode) return n.idx === hoveredNode.idx || hoveredNode.neighbors.has(n.idx)
      if (activeScope) return n.scopeId === activeScope
      if (topicSet) return topicSet.has(n.idx)
      return true
    }

    // Project all nodes & hubs
    projectedNodes = nodes.map(n => {
      const base = project(n.sx, n.sy, n.sz, 1.0)
      const tip = project(n.sx, n.sy, n.sz, n.alt)
      return { node: n, base, tip, z: tip.z, x: tip.x, y: tip.y }
    })

    projectedHubs = hubs.map(h => {
      const p = project(h.sx, h.sy, h.sz, 1.04)
      return { hub: h, ...p }
    })

    // 4. Great-circle elevated 3D arcs for semantic/session edges
    for (const e of edges) {
      const pa = projectedNodes[e.a]
      const pb = projectedNodes[e.b]
      const focusedEdge = hoveredNode
        ? (e.a === hoveredNode.idx || e.b === hoveredNode.idx)
        : activeScope
          ? (pa.node.scopeId === activeScope || pb.node.scopeId === activeScope)
          : topicSet
            ? (topicSet.has(e.a) && topicSet.has(e.b))
            : false
      if (hasFocus && !focusedEdge) continue
      if (!focusedEdge && pa.z < -0.15 && pb.z < -0.15) continue

      const mx = (pa.node.sx + pb.node.sx) * 0.5
      const my = (pa.node.sy + pb.node.sy) * 0.5
      const mz = (pa.node.sz + pb.node.sz) * 0.5
      const mLen = Math.hypot(mx, my, mz) || 1
      const arcAlt = 1.14 + (1 - clamp(mLen, 0, 1)) * 0.24
      const mid = project(mx / mLen, my / mLen, mz / mLen, arcAlt)

      const depthAlpha = clamp((Math.max(pa.z, pb.z) + 0.5) / 1.5, 0.08, 1)
      const rgb = e.kind === 'session' ? [107, 232, 255] : pa.node.rgb
      ctx.strokeStyle = rgba(rgb, focusedEdge ? 0.74 * depthAlpha : 0.18 * depthAlpha)
      ctx.lineWidth = focusedEdge ? 1.55 : 0.85
      ctx.beginPath()
      ctx.moveTo(pa.x, pa.y)
      ctx.quadraticCurveTo(mid.x, mid.y, pb.x, pb.y)
      ctx.stroke()
    }

    // 5. Sort back-to-front and render stars + altitude beacons
    const sorted = [...projectedNodes].sort((a, b) => a.z - b.z)
    for (const p of sorted) {
      const n = p.node
      const lit = isNodeLit(n)
      const isSelf = hoveredNode?.idx === n.idx
      const frontFactor = clamp((p.z + 0.65) / 1.65, 0.14, 1)
      const r = clamp(n.radius * 0.78 * p.tip.scale * (0.65 + 0.45 * frontFactor), 1.8, 11)
      const alpha = isSelf ? 1 : lit ? (0.16 + frontFactor * (0.44 + n.heat * 0.40)) : 0.06 * frontFactor

      // Altitude beacon stem for recalled stars on the front hemisphere
      if (p.z > -0.05 && n.recall >= 3 && (lit || isSelf)) {
        ctx.strokeStyle = rgba(n.rgb, isSelf ? 0.85 : 0.35 * frontFactor)
        ctx.lineWidth = isSelf ? 1.5 : 0.9
        ctx.beginPath()
        ctx.moveTo(p.base.x, p.base.y)
        ctx.lineTo(p.x, p.y)
        ctx.stroke()
      }

      if ((p.z > 0 && lit && n.recall >= 5) || isSelf) {
        const gr = r * (isSelf ? 4.0 : 2.6)
        const g = ctx.createRadialGradient(p.x, p.y, r * 0.2, p.x, p.y, gr)
        g.addColorStop(0, rgba(n.rgb, isSelf ? 0.50 : 0.28 * frontFactor * n.heat))
        g.addColorStop(1, rgba(n.rgb, 0))
        ctx.fillStyle = g
        ctx.beginPath()
        ctx.arc(p.x, p.y, gr, 0, Math.PI * 2)
        ctx.fill()
      }

      ctx.fillStyle = rgba(n.rgb, alpha)
      ctx.beginPath()
      ctx.arc(p.x, p.y, isSelf ? r * 1.3 : r, 0, Math.PI * 2)
      ctx.fill()

      if (p.z > 0.15 && lit && (n.heat > 0.35 || isSelf)) {
        ctx.fillStyle = `rgba(255,255,255,${(isSelf ? 0.92 : 0.6 * frontFactor).toFixed(3)})`
        ctx.beginPath()
        ctx.arc(p.x, p.y, Math.max(1.1, r * 0.36), 0, Math.PI * 2)
        ctx.fill()
      }
    }

    // 6. Front-hemisphere continent labels
    const labelRects = []
    const canPlace = (x0, y0, x1, y1) => {
      for (const b of labelRects) {
        if (x0 < b[2] && x1 > b[0] && y0 < b[3] && y1 > b[1]) return false
      }
      labelRects.push([x0, y0, x1, y1])
      return true
    }

    const frontHubs = [...projectedHubs].filter(p => p.z > 0.08).sort((a, b) => b.z - a.z)
    ctx.font = '600 11px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif'
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    for (const p of frontHubs) {
      const h = p.hub
      const lit = !hasFocus || activeScope === h.scopeId
      const fade = clamp((p.z - 0.08) / 0.52, 0.2, 1) * (lit ? 1 : 0.3)
      const text = `${h.label} · ${h.count}`
      const tw = ctx.measureText(text).width + 14
      const th = 20
      const lx = p.x - tw / 2, ly = p.y - th / 2
      if (!canPlace(lx - 2, ly - 2, lx + tw + 2, ly + th + 2) && activeScope !== h.scopeId) continue
      ctx.fillStyle = `rgba(16, 19, 25, ${(0.80 * fade).toFixed(3)})`
      ctx.strokeStyle = rgba(h.rgb, 0.42 * fade)
      ctx.lineWidth = 0.9
      ctx.beginPath()
      ctx.roundRect(lx, ly, tw, th, 10)
      ctx.fill()
      ctx.stroke()
      ctx.fillStyle = `rgba(244, 248, 255, ${(0.95 * fade).toFixed(3)})`
      ctx.fillText(text, p.x, p.y + 0.5)
    }
  }

  // ─── Render Mode 3: Bilingual Semantic Word Cloud ───
  function renderCloud() {
    layoutCloud()
    drawBackdropStars()
    if (!cloudBoxes.length) return

    const hoveredWord = hover?.kind === 'word' ? hover.data : null
    const activeTerm = hoveredWord?.term?.term || selectedTopic || ''

    // Draw subtle co-occurrence filaments from hovered/selected word to related words
    const focusBox = activeTerm ? cloudBoxes.find(b => b.term.term === activeTerm) : null
    if (focusBox) {
      const focusSet = focusBox.term.nodeSet
      for (const b of cloudBoxes) {
        if (b === focusBox) continue
        let overlap = 0
        for (const id of b.term.nodeSet) if (focusSet.has(id)) overlap++
        if (overlap < 1) continue
        ctx.strokeStyle = rgba(focusBox.term.rgb, clamp(0.14 + overlap * 0.08, 0.14, 0.48))
        ctx.lineWidth = clamp(0.8 + overlap * 0.28, 0.8, 2.2)
        ctx.beginPath()
        ctx.moveTo(focusBox.x, focusBox.y)
        const mx = (focusBox.x + b.x) / 2
        const my = (focusBox.y + b.y) / 2 - 14
        ctx.quadraticCurveTo(mx, my, b.x, b.y)
        ctx.stroke()
      }
    }

    for (const b of cloudBoxes) {
      const t = b.term
      const isHovered = hoveredWord?.term?.term === t.term
      const isSelected = selectedTopic === t.term
      let isRelated = false
      if (focusBox && b !== focusBox) {
        for (const id of b.term.nodeSet) {
          if (focusBox.term.nodeSet.has(id)) { isRelated = true; break }
        }
      }
      const dimmed = !!focusBox && !isHovered && !isSelected && !isRelated

      // Subtle floating frosted pill behind hovered or selected word
      if (isHovered || isSelected) {
        const px = 11, py = 5
        ctx.fillStyle = isSelected ? rgba(t.rgb, 0.16) : 'rgba(255, 255, 255, 0.075)'
        ctx.strokeStyle = rgba(t.rgb, isSelected ? 0.62 : 0.42)
        ctx.lineWidth = 1.1
        ctx.beginPath()
        ctx.roundRect(b.x - b.tw / 2 - px, b.y - b.th / 2 - py, b.tw + px * 2, b.th + py * 2, (b.th + py * 2) / 2)
        ctx.fill()
        ctx.stroke()
      }

      // Soft bloom behind top-ranked concepts
      if (!dimmed && (b.norm > 0.58 || isHovered || isSelected)) {
        const gr = Math.max(b.tw * 0.55, b.fontSize * 1.4)
        const grad = ctx.createRadialGradient(b.x, b.y, 2, b.x, b.y, gr)
        grad.addColorStop(0, rgba(t.rgb, isHovered || isSelected ? 0.22 : 0.09))
        grad.addColorStop(1, rgba(t.rgb, 0))
        ctx.fillStyle = grad
        ctx.beginPath()
        ctx.arc(b.x, b.y, gr, 0, Math.PI * 2)
        ctx.fill()
      }

      const scale = isHovered ? 1.07 : 1
      ctx.save()
      ctx.translate(b.x, b.y)
      if (scale !== 1) ctx.scale(scale, scale)
      ctx.font = `${b.weight} ${b.fontSize}px -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", sans-serif`
      ctx.textAlign = 'center'
      ctx.textBaseline = 'middle'
      const alpha = isHovered || isSelected ? 1 : dimmed ? 0.22 : (0.58 + b.norm * 0.42)
      ctx.fillStyle = rgba(t.rgb, alpha)
      ctx.fillText(t.term, 0, 1)
      ctx.restore()
    }
  }

  // ─── Hit Testing ───
  function hitTest(sx, sy) {
    if (mode === 'graph') {
      // Check memory nodes first
      let bestNode = null, bestDist = 14
      for (const n of model.nodes) {
        const [nx, ny] = worldToScreen(n.x, n.y)
        const r = n.radius * clamp(Math.pow(camZoom, 0.62), 0.7, 1.85)
        const d = Math.hypot(sx - nx, sy - ny)
        if (d <= Math.max(10, r + 5) && d < bestDist) {
          bestDist = d
          bestNode = { kind: 'node', data: n, x: nx, y: ny }
        }
      }
      if (bestNode) return bestNode
      // Check hubs
      for (const h of model.hubs) {
        const [hx, hy] = worldToScreen(h.x, h.y)
        const hr = clamp(h.radius * Math.pow(camZoom, 0.45), 6.5, 19)
        if (Math.hypot(sx - hx, sy - hy) <= hr + 8) {
          return { kind: 'hub', data: h, x: hx, y: hy }
        }
      }
      return null
    }

    if (mode === 'planet') {
      let best = null, bestScore = Infinity
      for (const p of projectedNodes) {
        if (p.z < -0.18) continue
        const d = Math.hypot(sx - p.x, sy - p.y)
        if (d <= 14) {
          const score = d - p.z * 4
          if (score < bestScore) {
            bestScore = score
            best = { kind: 'node', data: p.node, x: p.x, y: p.y }
          }
        }
      }
      if (best) return best
      for (const p of projectedHubs) {
        if (p.z < 0.08) continue
        if (Math.abs(sx - p.x) <= 52 && Math.abs(sy - p.y) <= 14) {
          return { kind: 'hub', data: p.hub, x: p.x, y: p.y }
        }
      }
      return null
    }

    if (mode === 'cloud') {
      for (const b of cloudBoxes) {
        if (sx >= b.x0 + 3 && sx <= b.x1 - 3 && sy >= b.y0 + 2 && sy <= b.y1 - 2) {
          return { kind: 'word', data: b, x: b.x, y: b.y - b.th / 2 }
        }
      }
      return null
    }
    return null
  }

  // ─── Animation Loop ───
  function renderFrame(now) {
    rafId = 0
    if (destroyed || document.hidden) return
    const dt = Math.min(0.05, (now - (lastFrame || now)) / 1000)
    lastFrame = now
    time += dt

    let needMore = false

    if (mode === 'graph') {
      if (simAlpha > 0.004) {
        stepGraph(simAlpha)
        simAlpha *= dragKind === 'node' || dragKind === 'hub' ? 0.985 : 0.945
        needMore = true
      }
      if (Math.abs(camX - targetCamX) > 0.25 || Math.abs(camY - targetCamY) > 0.25 || Math.abs(camZoom - targetCamZoom) > 0.002) {
        camX += (targetCamX - camX) * 0.16
        camY += (targetCamY - camY) * 0.16
        camZoom += (targetCamZoom - camZoom) * 0.16
        needMore = true
      }
    } else if (mode === 'planet') {
      if (targetRotY !== null) {
        let diffY = targetRotY - rotY
        while (diffY > Math.PI) diffY -= Math.PI * 2
        while (diffY < -Math.PI) diffY += Math.PI * 2
        rotY += diffY * 0.12
        if (Math.abs(diffY) < 0.006) { rotY = targetRotY; targetRotY = null }
        else needMore = true
      } else if (pointerDown && dragKind === 'planet') {
        needMore = true
      } else {
        if (Math.abs(velY) > 0.0002 || Math.abs(velX) > 0.0002) {
          rotY += velY
          rotX = clamp(rotX + velX, -1.25, 1.25)
          velY *= 0.92
          velX *= 0.92
          needMore = true
        }
        if (spinning && !hover) {
          rotY += 0.0024 * (dt * 60)
          needMore = true
        }
      }
      if (targetRotX !== null) {
        rotX += (targetRotX - rotX) * 0.12
        if (Math.abs(targetRotX - rotX) < 0.004) { rotX = targetRotX; targetRotX = null }
        else needMore = true
      }
      if (Math.abs(planetZoom - targetPlanetZoom) > 0.002) {
        planetZoom += (targetPlanetZoom - planetZoom) * 0.14
        needMore = true
      }
    }

    ctx.save()
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.clearRect(0, 0, width, height)
    if (mode === 'graph') renderGraph()
    else if (mode === 'planet') renderPlanet()
    else renderCloud()
    ctx.restore()

    if (needMore) scheduleFrame()
  }

  function scheduleFrame() {
    if (destroyed || rafId) return
    rafId = requestAnimationFrame(renderFrame)
  }

  // ─── Pointer Interaction ───
  function getLocalPos(e) {
    const rect = canvas.getBoundingClientRect()
    return [e.clientX - rect.left, e.clientY - rect.top]
  }

  function onPointerDown(e) {
    if (e.button !== 0) return
    const [sx, sy] = getLocalPos(e)
    pointerDown = true
    downX = lastX = sx
    downY = lastY = sy
    movedDist = 0
    canvas.setPointerCapture?.(e.pointerId)

    const hit = hitTest(sx, sy)
    if (mode === 'graph') {
      if (hit?.kind === 'node') { dragKind = 'node'; dragTarget = hit.data }
      else if (hit?.kind === 'hub') { dragKind = 'hub'; dragTarget = hit.data }
      else { dragKind = 'pan'; dragTarget = null }
    } else if (mode === 'planet') {
      dragKind = 'planet'
      targetRotY = null
      targetRotX = null
      velX = 0; velY = 0
    } else {
      dragKind = null
    }
    canvas.style.cursor = dragKind === 'pan' || dragKind === 'planet' ? 'grabbing' : 'pointer'
    scheduleFrame()
  }

  function onPointerMove(e) {
    const [sx, sy] = getLocalPos(e)
    const dx = sx - lastX
    const dy = sy - lastY
    lastX = sx
    lastY = sy

    if (pointerDown) {
      movedDist += Math.hypot(dx, dy)
      if (mode === 'graph') {
        if (dragKind === 'pan') {
          camX -= dx / camZoom
          camY -= dy / camZoom
          targetCamX = camX
          targetCamY = camY
        } else if (dragKind === 'node' || dragKind === 'hub') {
          const [wx, wy] = screenToWorld(sx, sy)
          dragTarget.x = wx
          dragTarget.y = wy
          if (dragKind === 'hub') {
            dragTarget.anchorX = wx
            dragTarget.anchorY = wy
          }
          simAlpha = Math.max(simAlpha, 0.35)
        }
        scheduleFrame()
        return
      }
      if (mode === 'planet') {
        const dRotY = dx * 0.0075
        const dRotX = dy * 0.0065
        rotY += dRotY
        rotX = clamp(rotX + dRotX, -1.25, 1.25)
        velY = dRotY * 0.72
        velX = dRotX * 0.72
        scheduleFrame()
        return
      }
    }

    const next = hitTest(sx, sy)
    const prevKey = hover ? `${hover.kind}:${hover.kind === 'word' ? hover.data.term.term : hover.data.id}` : ''
    const nextKey = next ? `${next.kind}:${next.kind === 'word' ? next.data.term.term : next.data.id}` : ''
    hover = next
    canvas.style.cursor = next ? 'pointer' : (mode === 'cloud' ? 'default' : 'grab')
    if (nextKey !== prevKey) {
      if (next) {
        emitTooltip({
          kind: next.kind,
          x: clamp(next.x, 120, width - 120),
          y: clamp(next.y, 64, height - 48),
          node: next.kind === 'node' ? next.data : null,
          hub: next.kind === 'hub' ? next.data : null,
          word: next.kind === 'word' ? next.data.term : null,
        })
      } else {
        emitTooltip(null)
      }
      scheduleFrame()
    }
  }

  function onPointerUp(e) {
    if (!pointerDown) return
    const [sx, sy] = getLocalPos(e)
    const wasClick = movedDist < 6
    pointerDown = false
    dragKind = null
    dragTarget = null
    canvas.releasePointerCapture?.(e.pointerId)

    const hit = hitTest(sx, sy)
    canvas.style.cursor = hit ? 'pointer' : (mode === 'cloud' ? 'default' : 'grab')

    if (wasClick && hit) {
      if (hit.kind === 'node') {
        callbacks.onSelectMemory?.(hit.data.item)
      } else if (hit.kind === 'hub') {
        callbacks.onSelectScope?.(hit.data.scopeId)
      } else if (hit.kind === 'word') {
        callbacks.onSelectTopic?.(hit.data.term.term)
      }
    }
    scheduleFrame()
  }

  function onPointerLeave() {
    if (!pointerDown && hover) {
      hover = null
      emitTooltip(null)
      scheduleFrame()
    }
  }

  function onWheel(e) {
    if (mode === 'cloud') return
    e.preventDefault()
    const [sx, sy] = getLocalPos(e)
    const factor = Math.exp(-e.deltaY * 0.0014)
    if (mode === 'graph') {
      const [wx, wy] = screenToWorld(sx, sy)
      const nextZoom = clamp(targetCamZoom * factor, 0.38, 4.4)
      targetCamZoom = nextZoom
      camZoom = nextZoom
      camX = wx - (sx - width / 2) / camZoom
      camY = wy - (sy - height / 2 - 6) / camZoom
      targetCamX = camX
      targetCamY = camY
    } else if (mode === 'planet') {
      targetPlanetZoom = clamp(targetPlanetZoom * factor, 0.68, 2.2)
    }
    scheduleFrame()
  }

  function onVisChange() {
    if (!document.hidden) scheduleFrame()
  }

  canvas.addEventListener('pointerdown', onPointerDown)
  canvas.addEventListener('pointermove', onPointerMove)
  canvas.addEventListener('pointerup', onPointerUp)
  canvas.addEventListener('pointercancel', onPointerUp)
  canvas.addEventListener('pointerleave', onPointerLeave)
  canvas.addEventListener('wheel', onWheel, { passive: false })
  document.addEventListener('visibilitychange', onVisChange)

  const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(() => resize()) : null
  if (ro && canvas.parentElement) ro.observe(canvas.parentElement)
  resize()

  return {
    setData(items, spaces) {
      model = buildMemoryModel(items, spaces)
      cloudLayoutKey = ''
      hover = null
      emitTooltip(null)
      warmStartGraph()
      if (mode === 'cloud') layoutCloud()
      scheduleFrame()
      return model
    },
    setMode(nextMode) {
      if (mode === nextMode) return
      mode = nextMode
      hover = null
      emitTooltip(null)
      canvas.style.cursor = mode === 'cloud' ? 'default' : 'grab'
      if (mode === 'cloud') layoutCloud()
      if (mode === 'graph') fitGraphCamera(false)
      scheduleFrame()
    },
    setHighlightScope(scopeId) {
      if (highlightScopeId === scopeId) return
      highlightScopeId = scopeId || ''
      scheduleFrame()
    },
    focusScope,
    setSelectedTopic(term) {
      if (selectedTopic === term) return
      selectedTopic = term || ''
      scheduleFrame()
    },
    resetView,
    toggleSpin() {
      spinning = !spinning
      scheduleFrame()
      return spinning
    },
    isSpinning() {
      return spinning
    },
    getModel() {
      return model
    },
    resize,
    destroy() {
      destroyed = true
      if (rafId) cancelAnimationFrame(rafId)
      ro?.disconnect()
      canvas.removeEventListener('pointerdown', onPointerDown)
      canvas.removeEventListener('pointermove', onPointerMove)
      canvas.removeEventListener('pointerup', onPointerUp)
      canvas.removeEventListener('pointercancel', onPointerUp)
      canvas.removeEventListener('pointerleave', onPointerLeave)
      canvas.removeEventListener('wheel', onWheel)
      document.removeEventListener('visibilitychange', onVisChange)
    },
  }
}

window.RunmarkMemoryViz = {
  TYPE_META,
  extractTokens,
  buildMemoryModel,
  createController,
}

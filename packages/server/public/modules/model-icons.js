/** 模型图标匹配逻辑（对齐 shared/model-id canonicalize，长名优先） */
const MODEL_ICON_BASE = [
  'claudecodeinternal', 'codexinternal', 'codebuddy', 'geminicli',
  'claude', 'composer', 'cursor', 'deepseek', 'doubao', 'gemini', 'gemma',
  'glm', 'gpt', 'grok', 'hunyuan', 'hy', 'imate', 'kimi', 'knot', 'longcat',
  'minimax', 'qwen', 'seed', 'tapd', 'with', 'yuanbao', 'claw', 'echo', 'gongfeng'
];
const MODEL_ICON_NAMES = MODEL_ICON_BASE.slice().sort((a, b) => b.length - a.length);
const MODEL_ICON_EXT = {}
MODEL_ICON_BASE.forEach((name) => {
  MODEL_ICON_EXT[name] = name === 'knot' || name === 'cursor' ? 'png' : 'svg'
})
MODEL_ICON_EXT.unknown = 'svg'
/** 品牌别名 → 已有图标文件（对齐 model-id / 定价族） */
const MODEL_ICON_ALIASES = {
  hy3: 'hy',
  hunyuan3: 'hy',
  hunyuan: 'hy',
  moonshot: 'kimi',
  anthropic: 'claude',
  openai: 'gpt',
  xai: 'grok',
  google: 'gemini',
  aliyun: 'qwen',
  zhipu: 'glm',
}
const MODEL_CHANNEL_SUFFIXES = [
  '-volc-ioa', '-ioa', '-official', '-external', '-internal', '-preview',
]

export function normalizeModelKey(name) {
  return String(name || '').trim().toLowerCase()
}

function stripModelName(name) {
  return normalizeModelKey(name).replace(/[^a-z0-9]/g, '')
}

/** 对齐 shared canonicalizeModelId：剥渠道后缀后再匹配品牌图标 */
function canonicalizeModelForIcon(model) {
  let current = normalizeModelKey(model).replace(/[._]/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '')
  let changed = true
  while (changed) {
    changed = false
    for (const suffix of MODEL_CHANNEL_SUFFIXES) {
      if (current.endsWith(suffix) && current.length > suffix.length) {
        current = current.slice(0, -suffix.length)
        changed = true
        break
      }
    }
  }
  if (/(^|-)\d+m$/.test(current)) current = current.replace(/-\d+m$/, '')
  if (MODEL_ICON_ALIASES[current]) return MODEL_ICON_ALIASES[current]
  // hy3 / hunyuan-3 等短别名
  if (current === 'hy3' || current === 'hunyuan-3' || current === 'hunyuan3') return 'hy'
  return current
}

function modelIconFile(icon) {
  const mapped = MODEL_ICON_ALIASES[icon] || icon
  const ext = MODEL_ICON_EXT[mapped] || 'svg'
  return '/model-icons/' + mapped + '.' + ext
}

function matchIconFromStripped(stripped) {
  if (!stripped) return null
  const key = stripped.toLowerCase()
  for (const icon of MODEL_ICON_NAMES) {
    const iconKey = icon.toLowerCase()
    if (key.includes(iconKey)) return icon
  }
  if (key.length >= 3) {
    for (const icon of MODEL_ICON_NAMES) {
      const iconKey = icon.toLowerCase()
      if (iconKey.includes(key)) return icon
    }
  }
  let best = null
  let bestLen = 0
  for (const icon of MODEL_ICON_NAMES) {
    const iconKey = icon.toLowerCase()
    let prefixLen = 0
    const minLen = Math.min(key.length, iconKey.length)
    for (let i = 0; i < minLen; i++) {
      if (key[i] !== iconKey[i]) break
      prefixLen++
    }
    if (prefixLen >= 3 && prefixLen > bestLen) {
      bestLen = prefixLen
      best = icon
    }
  }
  return best
}

export function resolveModelIconUrl(modelName, providerName) {
  const keys = []
  const canonical = canonicalizeModelForIcon(modelName)
  const modelKey = stripModelName(canonical)
  const rawKey = stripModelName(modelName)
  const providerKey = stripModelName(providerName)
  if (modelKey) keys.push(modelKey)
  if (rawKey && rawKey !== modelKey) keys.push(rawKey)
  if (providerKey) keys.push(providerKey)
  if (modelKey && providerKey) keys.push(providerKey + modelKey, modelKey + providerKey)
  for (const stripped of keys) {
    const icon = matchIconFromStripped(stripped)
    if (icon) return modelIconFile(icon)
  }
  // o 系列（o3 / o4-mini）归到 gpt
  if (/(^|-)o\d/.test(canonical) || /^o\d/.test(modelKey)) return modelIconFile('gpt')
  return modelIconFile('unknown')
}

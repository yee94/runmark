// 展墙拼豆动态背景（参考 Yuri 6 组展览场景）与卡片 12px 液态玻璃边缘折射共用一张 WebGL2 画布。
// Pass 1：将展墙微渐变 + 父子关节绑定的拼豆 SVG 纹理渲染到离屏 FBO；
// Pass 2：全屏输出背景 + 1 次 instanced 绘制所有可见卡片的 12px 折射带（直接采样 FBO）。
// 滚动期间若背景帧未到刷新间隔则跳过 Pass 1，直接复用 FBO 更新卡片折射位置。

import {
  AMBIENT_SCENES,
  SCENE_PROFILES,
  buildArtworkSvg,
  isAmbientSceneId,
  pickBackdropScene,
  resolveElementDimensions,
  sampleTrack,
  seedFromKey,
} from './ambient-scenes.js'

const STORAGE_ENABLED = 'runmark.ambient.enabled'
const STORAGE_MODE = 'runmark.ambient.mode'

const canvas = document.getElementById('ambient-canvas')
const gl = canvas.getContext('webgl2', { alpha: false, antialias: false, depth: false, preserveDrawingBuffer: true })
const motion = matchMedia('(prefers-reduced-motion: reduce)')
const panels = new Set()
const batch = new Float32Array(64 * 4)

// --- Shaders ---

// 1) 展墙底色（极淡雅暗灰基底 + 场景专属低饱和缓慢呼吸氛围光，无生硬网格）
const wallVert = `#version 300 es
out vec2 uv;
void main() {
  uv = vec2(gl_VertexID & 1, gl_VertexID >> 1);
  gl_Position = vec4(uv * vec2(2., -2.) + vec2(-1., 1.), 0., 1.);
}`

const wallFrag = `#version 300 es
precision highp float;
in vec2 uv;
uniform vec3 baseColor;
uniform vec3 tintA;
uniform vec3 tintB;
uniform vec2 centerA;
uniform vec2 centerB;
uniform float strength;
out vec4 color;
void main() {
  float dA = length((uv - centerA) * vec2(1.25, 1.0));
  float dB = length((uv - centerB) * vec2(1.15, 1.0));
  float gA = exp(-dA * dA * 2.4);
  float gB = exp(-dB * dB * 2.8);
  vec3 c = baseColor + (tintA * gA + tintB * gB) * strength;
  // 极轻微暗角，增强展墙深邃层次
  float vig = 1.0 - smoothstep(0.55, 1.35, length(uv - vec2(0.5)));
  c *= mix(0.88, 1.0, vig);
  color = vec4(c, 1.0);
}`

// 2) 拼豆 / 柔光 / 星点图层（2x3 仿射矩阵确保父子 rigMotion 精确咬合）
const spriteVert = `#version 300 es
uniform vec2 viewport;
uniform vec2 elemSize;
uniform vec3 row0;
uniform vec3 row1;
out vec2 uv;
void main() {
  uv = vec2(gl_VertexID & 1, gl_VertexID >> 1);
  vec2 local = uv * elemSize;
  vec2 p = vec2(dot(row0.xy, local) + row0.z, dot(row1.xy, local) + row1.z);
  gl_Position = vec4(p / viewport * vec2(2., -2.) + vec2(-1., 1.), 0., 1.);
}`

const spriteFrag = `#version 300 es
precision highp float;
in vec2 uv;
uniform sampler2D tex;
uniform float alpha;
out vec4 color;
void main() {
  vec4 s = texture(tex, uv);
  color = vec4(s.rgb, s.a * alpha);
}`

// 3) 屏幕输出 + 12px 液态玻璃卡片边缘真实折射（采样 FBO 纹理）
const compositeVert = `#version 300 es
uniform vec2 viewport;
uniform vec4 boxes[64];
uniform int background;
out vec2 point;
flat out vec4 box;
void main() {
  vec2 uv = vec2(gl_VertexID & 1, gl_VertexID >> 1);
  point = uv * viewport;
  int strip = gl_InstanceID - background;
  box = vec4(0.);
  if (strip >= 0) {
    box = boxes[strip / 4];
    int side = strip % 4;
    vec2 band = min(vec2(22.), box.zw * .5);
    vec2 size = side < 2 ? vec2(box.z, band.y) : vec2(band.x, box.w - 2. * band.y);
    vec2 offset = side < 2 ? vec2(0., float(side) * (box.w - band.y))
                           : vec2(float(side - 2) * (box.z - band.x), band.y);
    point = box.xy + offset + size * uv;
  }
  gl_Position = vec4(point / viewport * vec2(2., -2.) + vec2(-1., 1.), 0., 1.);
}`

const compositeFrag = `#version 300 es
precision highp float;
in vec2 point;
flat in vec4 box;
uniform vec2 viewport;
uniform sampler2D sceneTex;
out vec4 color;
void main() {
  vec2 sampleAt = point;
  float shine = 0.;
  if (box.z > 0.) {
    vec2 halfSize = box.zw * .5;
    vec2 local = point - box.xy - halfSize;
    float radius = min(22., min(halfSize.x, halfSize.y));
    vec2 q = abs(local) - halfSize + radius;
    vec2 arc = max(q, 0.);
    float depth = radius - length(arc) - min(max(q.x, q.y), 0.);
    if (depth < 0. || depth >= 12.) discard;
    vec2 normal = sign(local) * normalize(arc + vec2(1e-5));
    // Liquid Glass 的 12px bezel 折射曲线，直接采样 FBO 中的拼豆与光影
    float x = depth / 12.;
    float pull = 10.5 * (1. - sqrt((2. - x) * x));
    sampleAt -= normal * pull;
    // 与 148° 展墙受光方向一致的细腻玻璃折光：左上轻高光、右下微反光，去掉均匀白边感
    float dir = -(normal.x * 0.56 + normal.y * 0.83);
    float keyLight = max(0., dir);
    float bounceLight = max(0., -dir);
    shine = (0.008 + 0.042 * keyLight + 0.016 * bounceLight) * pow(1. - x, 3.2);
  }
  vec2 uv = clamp(sampleAt / viewport, 0.001, 0.999);
  vec3 c = texture(sceneTex, vec2(uv.x, 1.0 - uv.y)).rgb;
  color = vec4(c + shine, 1.0);
}`

function compileProgram(vsSrc, fsSrc, uniformNames) {
  const program = gl.createProgram()
  for (const [type, src] of [[gl.VERTEX_SHADER, vsSrc], [gl.FRAGMENT_SHADER, fsSrc]]) {
    const shader = gl.createShader(type)
    gl.shaderSource(shader, src)
    gl.compileShader(shader)
    gl.attachShader(program, shader)
    gl.deleteShader(shader)
  }
  gl.linkProgram(program)
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    console.warn('Runmark ambient:', gl.getProgramInfoLog(program))
    gl.deleteProgram(program)
    return null
  }
  const loc = Object.fromEntries(uniformNames.map(n => [n, gl.getUniformLocation(program, n)]))
  return { program, loc }
}

let programs = null
let sceneFbo = null
let sceneTex = null
const texCache = new Map() // key -> { tex, width, height, ready }

function initGl() {
  if (!gl) return false
  const wall = compileProgram(wallVert, wallFrag, ['baseColor', 'tintA', 'tintB', 'centerA', 'centerB', 'strength'])
  const sprite = compileProgram(spriteVert, spriteFrag, ['viewport', 'elemSize', 'row0', 'row1', 'tex', 'alpha'])
  const composite = compileProgram(compositeVert, compositeFrag, ['viewport', 'sceneTex', 'background', 'boxes[0]'])
  if (!wall || !sprite || !composite) return false
  programs = { wall, sprite, composite }
  sceneFbo = gl.createFramebuffer()
  sceneTex = gl.createTexture()
  gl.bindTexture(gl.TEXTURE_2D, sceneTex)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
  texCache.clear()
  return true
}

function resizeFbo(w, h) {
  if (!gl || !sceneFbo || !sceneTex) return
  gl.bindTexture(gl.TEXTURE_2D, sceneTex)
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, null)
  gl.bindFramebuffer(gl.FRAMEBUFFER, sceneFbo)
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, sceneTex, 0)
  gl.bindFramebuffer(gl.FRAMEBUFFER, null)
}

function ensureArtworkTexture(sceneId, artworkKey) {
  const key = `${sceneId}:${artworkKey}`
  let entry = texCache.get(key)
  if (entry) return entry
  entry = { tex: null, width: 1, height: 1, ready: false }
  texCache.set(key, entry)
  const { width, height, svg } = buildArtworkSvg(sceneId, artworkKey)
  entry.width = width
  entry.height = height
  const img = new Image()
  img.decoding = 'async'
  img.onload = () => {
    if (!gl || !programs) return
    const tex = gl.createTexture()
    gl.bindTexture(gl.TEXTURE_2D, tex)
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, img)
    entry.tex = tex
    entry.ready = true
    sceneDirty = true
    schedule()
  }
  img.src = 'data:image/svg+xml,' + encodeURIComponent(svg)
  return entry
}

function preloadScene(sceneId) {
  const profile = SCENE_PROFILES[sceneId]
  if (!profile) return
  for (const el of profile.elements) {
    for (const part of el.parts) ensureArtworkTexture(sceneId, part.artworkKey)
  }
}

// --- 2D 仿射矩阵工具：[a, b, c, d, tx, ty] ---
function mulMat(m1, m2) {
  return [
    m1[0] * m2[0] + m1[2] * m2[1],
    m1[1] * m2[0] + m1[3] * m2[1],
    m1[0] * m2[2] + m1[2] * m2[3],
    m1[1] * m2[2] + m1[3] * m2[3],
    m1[0] * m2[4] + m1[2] * m2[5] + m1[4],
    m1[1] * m2[4] + m1[3] * m2[5] + m1[5],
  ]
}

function makeTransform(sample, ox, oy) {
  const rad = (sample.rot || 0) * Math.PI / 180
  const cos = Math.cos(rad)
  const sin = Math.sin(rad)
  const sx = sample.sx ?? 1
  const sy = sample.sy ?? 1
  const a = cos * sx
  const b = sin * sx
  const c = -sin * sy
  const d = cos * sy
  const tx = ox + (sample.tx || 0) - (a * ox + c * oy)
  const ty = oy + (sample.ty || 0) - (b * ox + d * oy)
  return [a, b, c, d, tx, ty]
}

// 同步混合 idle 与 loading 两条轨迹的振幅，相位连续无跳帧
function sampleBlended(idleTrack, loadingTrack, animMs, mix) {
  if (!idleTrack && !loadingTrack) return { tx: 0, ty: 0, rot: 0, sx: 1, sy: 1, op: 1 }
  if (!loadingTrack || mix <= 0.001) return sampleTrack(idleTrack, animMs)
  if (!idleTrack) return sampleTrack(loadingTrack, animMs)
  const sIdle = sampleTrack(idleTrack, animMs)
  const mappedMs = animMs * (loadingTrack.duration / Math.max(1, idleTrack.duration))
  const sLoad = sampleTrack(loadingTrack, mappedMs)
  const lerp = (x, y) => x + (y - x) * mix
  return {
    tx: lerp(sIdle.tx, sLoad.tx),
    ty: lerp(sIdle.ty, sLoad.ty),
    rot: lerp(sIdle.rot, sLoad.rot),
    sx: lerp(sIdle.sx, sLoad.sx),
    sy: lerp(sIdle.sy, sLoad.sy),
    op: lerp(sIdle.op, sLoad.op),
  }
}

// --- 状态管理（开关、场景、模型意境、加载态联动） ---
function readStorage(key, fallback) {
  try { return localStorage.getItem(key) ?? fallback } catch { return fallback }
}
function writeStorage(key, value) {
  try { localStorage.setItem(key, value) } catch {}
}

let enabled = readStorage(STORAGE_ENABLED, 'true') !== 'false'
let mode = 'auto'
try { localStorage.removeItem(STORAGE_MODE) } catch {}

const sessionSceneCache = new Map()
const defaultAutoSeed = Math.floor(Math.random() * 0xffffffff)
let currentCtx = { loading: false, sessionId: '', model: '', provider: '' }
let autoSceneId = pickBackdropScene(defaultAutoSeed)
let autoAffinityLocked = false
let activeSceneId = mode === 'auto' ? autoSceneId : mode
const listeners = new Set()

function notify() {
  const snap = getState()
  for (const fn of listeners) fn(snap)
}

function getState() {
  return { enabled, mode, sceneId: activeSceneId, scenes: AMBIENT_SCENES }
}

function resolveActiveScene() {
  if (mode !== 'auto') return mode
  const sid = String(currentCtx.sessionId || '').trim()
  if (sid) {
    let locked = sessionSceneCache.get(sid)
    if (!locked) {
      locked = pickBackdropScene(seedFromKey(sid), { model: currentCtx.model, provider: currentCtx.provider })
      sessionSceneCache.set(sid, locked)
    }
    return locked
  }
  return autoSceneId
}

let sceneFade = 1
function syncScene(forceFade = false) {
  const next = resolveActiveScene()
  if (next !== activeSceneId) {
    activeSceneId = next
    sceneFade = 0
    sceneDirty = true
    if (enabled) preloadScene(activeSceneId)
    notify()
    schedule()
  } else if (forceFade) {
    sceneDirty = true
    schedule()
  }
}

// --- 渲染调度与性能控制 ---
let width = 1, height = 1
let frame = 0, timer = 0, rest = 0
let lastNow = 0, lastScenePaint = 0, lastScrollAt = 0, animMs = 0
let loadingMix = 0
let paused = false
let measure = true
let sceneDirty = true
let visible = []
let stageLeft = 0

function layoutChanged() {
  measure = true
  schedule()
}

function updateStageBounds() {
  const rail = document.querySelector('.menu-rail')
  const next = width > 900 && rail ? Math.max(0, Math.min(260, Math.round(rail.getBoundingClientRect().right))) : 0
  if (next !== stageLeft) {
    stageLeft = next
    sceneDirty = true
  }
}

function schedule() {
  if (!programs || document.hidden || paused || frame) return
  clearTimeout(timer)
  timer = 0
  frame = requestAnimationFrame(render)
}

function roleOpacity(role, mobile, mix) {
  const scale = mobile ? 0.84 : 1
  if (role === 'light') return (0.50 + 0.44 * mix) * scale
  if (role === 'glint') return (0.30 + 0.34 * mix) * scale
  // 卡片底色约 68% 遮盖，留白处保持淡雅不抢眼，透过玻璃隐约可见并在 12px 边缘产生真实折射
  if (role === 'hero') return (0.30 + 0.16 * mix) * scale
  return (0.22 + 0.13 * mix) * scale
}

function paintSceneToFbo(now) {
  const profile = SCENE_PROFILES[activeSceneId] || SCENE_PROFILES['whale-deep']
  const wall = profile.wall
  const mobile = width < 600
  const tSec = animMs * 0.001

  gl.bindFramebuffer(gl.FRAMEBUFFER, sceneFbo)
  gl.viewport(0, 0, canvas.width, canvas.height)
  gl.disable(gl.BLEND)

  // 1. 展墙基底
  const wProg = programs.wall
  gl.useProgram(wProg.program)
  gl.uniform3fv(wProg.loc.baseColor, wall.base)
  gl.uniform3fv(wProg.loc.tintA, wall.tintA)
  gl.uniform3fv(wProg.loc.tintB, wall.tintB)
  gl.uniform2f(wProg.loc.centerA, 0.28 + 0.14 * Math.sin(tSec * 0.11), 0.18 + 0.10 * Math.cos(tSec * 0.14))
  gl.uniform2f(wProg.loc.centerB, 0.78 + 0.12 * Math.cos(tSec * 0.09), 0.78 + 0.10 * Math.sin(tSec * 0.12))
  gl.uniform1f(wProg.loc.strength, enabled ? (0.82 + 0.28 * loadingMix) * sceneFade : 0.35)
  gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)

  // 2. 拼豆微雕塑与柔光图层
  if (enabled && sceneFade > 0.005) {
    const sProg = programs.sprite
    gl.useProgram(sProg.program)
    gl.uniform2f(sProg.loc.viewport, width, height)
    gl.uniform1i(sProg.loc.tex, 0)
    gl.enable(gl.BLEND)
    gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ZERO, gl.ONE)

    const sLeft = stageLeft
    const sTop = width <= 900 ? 52 : 0
    const sW = Math.max(280, width - sLeft)
    const sH = Math.max(320, height - sTop)

    for (const el of profile.elements) {
      if (mobile && !el.mobileVisible) continue
      const baseOp = roleOpacity(el.role, mobile, loadingMix) * sceneFade
      if (baseOp <= 0.002) continue

      let elemW = width, elemH = height, left = 0, top = 0
      if (el.anchor !== 'fill' && el.size) {
        const d = resolveElementDimensions(el.size, sW, sH, mobile)
        elemW = d.width
        elemH = d.height
        const ox = el.x * sW
        const oy = el.y * sH
        if (el.anchor === 'top-left') { left = sLeft + ox; top = sTop + oy }
        else if (el.anchor === 'top-right') { left = sLeft + sW - ox - elemW; top = sTop + oy }
        else if (el.anchor === 'bottom-left') { left = sLeft + ox; top = sTop + sH - oy - elemH }
        else if (el.anchor === 'bottom-right') { left = sLeft + sW - ox - elemW; top = sTop + sH - oy - elemH }
        else if (el.anchor === 'top-center') { left = sLeft + (sW - elemW) * 0.5; top = sTop + oy }
        else if (el.anchor === 'bottom-center') { left = sLeft + (sW - elemW) * 0.5; top = sTop + sH - oy - elemH }
      }

      let rigMat = [1, 0, 0, 1, left, top]
      let rigOp = 1
      if (el.rigMotion) {
        const rigSample = motion.matches
          ? { tx: 0, ty: 0, rot: 0, sx: 1, sy: 1, op: 1 }
          : sampleBlended(el.rigMotion.idle, el.rigMotion.loading, animMs, loadingMix)
        const [rx, ry] = el.rigMotion.transformOrigin || [0.5, 0.5]
        rigMat = mulMat(rigMat, makeTransform(rigSample, rx * elemW, ry * elemH))
        rigOp = rigSample.op
      }

      for (const part of el.parts) {
        const texEntry = ensureArtworkTexture(activeSceneId, part.artworkKey)
        if (!texEntry.ready || !texEntry.tex) continue

        let drawW = elemW, drawH = elemH
        let partBaseMat = rigMat
        if (el.anchor === 'fill') {
          if (el.fit === 'cover') {
            const sc = Math.max(width / texEntry.width, height / texEntry.height)
            drawW = texEntry.width * sc
            drawH = texEntry.height * sc
          } else {
            const sc = Math.min(width / texEntry.width, height / texEntry.height)
            drawW = texEntry.width * sc
            drawH = texEntry.height * sc
          }
          partBaseMat = [1, 0, 0, 1, (width - drawW) * 0.5, 0]
        }

        const pSample = motion.matches
          ? { tx: 0, ty: 0, rot: 0, sx: 1, sy: 1, op: 1 }
          : sampleBlended(part.idle, part.loading, animMs, loadingMix)
        const [px, py] = part.transformOrigin || [0.5, 0.5]
        const finalMat = mulMat(partBaseMat, makeTransform(pSample, px * drawW, py * drawH))
        const totalOp = baseOp * rigOp * pSample.op
        if (totalOp <= 0.002) continue

        gl.activeTexture(gl.TEXTURE0)
        gl.bindTexture(gl.TEXTURE_2D, texEntry.tex)
        gl.uniform2f(sProg.loc.elemSize, drawW, drawH)
        gl.uniform3f(sProg.loc.row0, finalMat[0], finalMat[2], finalMat[4])
        gl.uniform3f(sProg.loc.row1, finalMat[1], finalMat[3], finalMat[5])
        gl.uniform1f(sProg.loc.alpha, totalOp)
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)
      }
    }
    gl.disable(gl.BLEND)
  }

  gl.bindFramebuffer(gl.FRAMEBUFFER, null)
  lastScenePaint = now
  sceneDirty = false
}

function syncViewportSize() {
  const cw = Math.max(1, canvas.clientWidth)
  const ch = Math.max(1, canvas.clientHeight)
  if (cw === width && ch === height && canvas.width > 1 && canvas.height > 1) return false
  width = cw
  height = ch
  const scale = Math.min(devicePixelRatio || 1, 1.5, Math.sqrt(1350000 / (width * height)))
  canvas.width = Math.max(2, Math.round(width * scale))
  canvas.height = Math.max(2, Math.round(height * scale))
  resizeFbo(canvas.width, canvas.height)
  sceneDirty = true
  measure = true
  return true
}

function render(now) {
  frame = 0
  if (!programs || paused || document.hidden) return

  // 视口/移动端仿真尺寸变化时同步画布坐标系，避免折射带与卡片错位
  syncViewportSize()

  const dt = lastNow ? Math.min(now - lastNow, 120) : 0
  lastNow = now

  const targetLoad = currentCtx.loading ? 1 : 0
  const loadStep = 1 - Math.exp(-dt / 320)
  const prevMix = loadingMix
  loadingMix += (targetLoad - loadingMix) * loadStep
  if (Math.abs(loadingMix - targetLoad) < 0.002) loadingMix = targetLoad
  if (loadingMix !== prevMix) sceneDirty = true

  if (sceneFade < 1) {
    sceneFade = Math.min(1, sceneFade + dt / 420)
    sceneDirty = true
  }

  const animate = enabled && !motion.matches
  const interval = loadingMix > 0.05 ? 32 : 55
  if (animate) animMs += dt * (1 + 0.72 * loadingMix)

  if (measure) {
    updateStageBounds()
    visible = []
    for (const el of panels) {
      const r = el.getBoundingClientRect()
      if (r.bottom <= 0 || r.top >= height || !r.width || !r.height) continue
      visible.push(r.left, r.top, r.width, r.height)
    }
    measure = false
  }

  // Pass 1：仅在需要更新背景（场景变化、动画节流间隔到达）且非主动滚动帧时重绘 FBO
  const scrolling = now - lastScrollAt < 120
  if (sceneDirty || (animate && !scrolling && now - lastScenePaint >= interval - 4)) {
    paintSceneToFbo(now)
  }

  // Pass 2：屏幕输出 + 所有可见卡片 12px 真实折射带
  const cProg = programs.composite
  gl.bindFramebuffer(gl.FRAMEBUFFER, null)
  gl.viewport(0, 0, canvas.width, canvas.height)
  gl.useProgram(cProg.program)
  gl.activeTexture(gl.TEXTURE0)
  gl.bindTexture(gl.TEXTURE_2D, sceneTex)
  gl.uniform1i(cProg.loc.sceneTex, 0)
  gl.uniform2f(cProg.loc.viewport, width, height)

  for (let offset = 0; offset < visible.length || offset === 0; offset += batch.length) {
    const size = Math.min(batch.length, visible.length - offset)
    for (let i = 0; i < size; i++) batch[i] = visible[offset + i]
    if (size) gl.uniform4fv(cProg.loc['boxes[0]'], batch, 0, size)
    const background = offset === 0 ? 1 : 0
    gl.uniform1i(cProg.loc.background, background)
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, size + background)
  }

  if (animate || sceneFade < 1 || loadingMix !== targetLoad) {
    timer = setTimeout(schedule, sceneFade < 1 ? 16 : interval)
  }
}

function resize() {
  if (!programs) return
  syncViewportSize()
  layoutChanged()
}

// --- Custom element & lifecycle ---
const sizes = new ResizeObserver(layoutChanged)
sizes.observe(canvas)
if (!customElements.get('runmark-panel')) {
  customElements.define('runmark-panel', class extends HTMLElement {
    connectedCallback() {
      panels.add(this)
      sizes.observe(this)
      if (programs) this.dataset.glassReady = ''
      layoutChanged()
    }
    disconnectedCallback() {
      panels.delete(this)
      sizes.unobserve(this)
      layoutChanged()
    }
  })
}

canvas.addEventListener('webglcontextlost', event => {
  event.preventDefault()
  programs = null
  canvas.hidden = true
  for (const el of panels) delete el.dataset.glassReady
})
canvas.addEventListener('webglcontextrestored', () => {
  if (initGl()) {
    canvas.hidden = false
    for (const el of panels) el.dataset.glassReady = ''
    if (enabled) preloadScene(activeSceneId)
    resize()
  }
})

window.addEventListener('scroll', () => {
  lastScrollAt = performance.now()
  layoutChanged()
  clearTimeout(rest)
  rest = setTimeout(() => window.dispatchEvent(new Event('runmark-grid-rest')), 140)
}, { passive: true, capture: true })

new MutationObserver(() => {
  paused = !!document.querySelector('[data-slot="dialog-content"]')
  if (!paused) {
    lastNow = performance.now()
    layoutChanged()
  }
}).observe(document.body, { childList: true })

motion.addEventListener('change', () => {
  sceneDirty = true
  schedule()
})
window.addEventListener('resize', resize)
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) {
    lastNow = performance.now()
    sceneDirty = true
    layoutChanged()
  }
})
document.addEventListener('animationend', layoutChanged, true)
document.addEventListener('transitionend', event => {
  if (['width', 'height', 'transform', 'flex-basis'].includes(event.propertyName)) {
    sceneDirty = true
    layoutChanged()
  }
}, true)

// --- Public API for Dashboard ---
window.RunmarkAmbient = {
  SCENES: AMBIENT_SCENES,
  getState,
  subscribe(fn) {
    listeners.add(fn)
    return () => listeners.delete(fn)
  },
  setEnabled(next) {
    const val = !!next
    if (val === enabled) return
    enabled = val
    writeStorage(STORAGE_ENABLED, val ? 'true' : 'false')
    if (enabled) {
      sceneFade = 0
      preloadScene(activeSceneId)
    }
    sceneDirty = true
    notify()
    schedule()
  },
  setMode(nextMode) {
    const resolved = nextMode === 'auto' || isAmbientSceneId(nextMode) ? nextMode : 'auto'
    if (resolved === mode) return
    mode = resolved
    writeStorage(STORAGE_MODE, mode)
    syncScene(true)
    notify()
  },
  syncPanels() {
    lastScrollAt = performance.now()
    layoutChanged()
  },
  setContext(ctx = {}) {
    const nextLoading = !!ctx.loading
    const nextSessionId = String(ctx.sessionId || '').trim()
    const nextModel = String(ctx.model || '').trim()
    const nextProvider = String(ctx.provider || '').trim()
    const changed = nextLoading !== currentCtx.loading
      || nextSessionId !== currentCtx.sessionId
      || nextModel !== currentCtx.model
      || nextProvider !== currentCtx.provider
    currentCtx = { loading: nextLoading, sessionId: nextSessionId, model: nextModel, provider: nextProvider }
    // 首次获得 Top 模型信息时，在自动模式下做一次柔和的模型意境匹配（之后不中途乱切）
    if (!autoAffinityLocked && !nextSessionId && (nextModel || nextProvider)) {
      autoAffinityLocked = true
      autoSceneId = pickBackdropScene(defaultAutoSeed, { model: nextModel, provider: nextProvider })
    }
    if (changed) {
      syncScene()
      if (programs && !document.hidden && !paused) schedule()
    }
  },
}

if (initGl()) {
  canvas.hidden = false
  if (enabled) preloadScene(activeSceneId)
  resize()
} else {
  canvas.hidden = true
}
window.dispatchEvent(new Event('runmark-ambient-ready'))

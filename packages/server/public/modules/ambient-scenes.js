// 6 组拼豆动态展览场景（参考 Yuri 动态背景设计）：
// 空心拼豆圆环 + 左上高光弧、父子关节 rigMotion 绑定、严格克制的光影与模型意境柔和打分。

export const AMBIENT_SCENES = [
  { id: 'whale-deep', label: '深海鲸鱼' },
  { id: 'mist-peaks', label: '云雾山峦' },
  { id: 'bamboo-grove', label: '墨绿竹林' },
  { id: 'desk-figurine', label: '桌面手办' },
  { id: 'arcane-magic', label: '星光魔法' },
  { id: 'wind-chime', label: '玻璃风铃' },
]

export const AMBIENT_SCENE_IDS = AMBIENT_SCENES.map(s => s.id)
const SCENE_ID_SET = new Set(AMBIENT_SCENE_IDS)

export function isAmbientSceneId(value) {
  return typeof value === 'string' && SCENE_ID_SET.has(value)
}

const BEAD_ARTWORKS = {
  // 1. 深海鲸鱼：共享精确网格 (14, 18), pitch 10.0
  'whale-body': {
    viewWidth: 380, viewHeight: 224, ox: 14, oy: 18, pitch: 10.0,
    rows: [
      '......4...4........................',
      '.....4.4.4.4.......................',
      '........4..........................',
      '...................................',
      '.....22222222......................',
      '...221111111122....................',
      '..211111111111122..................',
      '.211111111111111122................',
      '.11111111111111111122..............',
      '.1111411111111111111122............',
      '.111151111111111111111122..........',
      '.1111111111111111111111112.........',
      '.2444444444444322211111112.........',
      '..43434343434343322222222..........',
      '....4444444444433322...............',
    ],
  },
  'whale-tail': {
    viewWidth: 380, viewHeight: 224, ox: 264, oy: 68, pitch: 10.0,
    rows: [
      '.......44.',
      '.....4322.',
      '....32112.',
      '...21112..',
      '..21112...',
      '.21112....',
      '2111222...',
      '.2211112..',
      '...221112.',
      '.....3223.',
      '.......44.',
    ],
  },
  'whale-fin': {
    viewWidth: 380, viewHeight: 224, ox: 124, oy: 148, pitch: 10.0,
    rows: [
      '.22.......',
      '..212.....',
      '...212....',
      '....322...',
      '.....433..',
    ],
  },
  'whale-bubbles': {
    viewWidth: 112, viewHeight: 244, ox: 12, oy: 12, pitch: 9.6,
    rows: [
      '.....4...', '.........', '..44.....', '.4..4....', '..44.....',
      '.........', '......3..', '.........', '...3.....', '.........',
      '....33...', '...3..3..', '....33...', '.........', '.3.......',
      '.........', '.....4...', '.........', '..4......',
    ],
  },

  // 2. 云雾山峦
  'peaks-far': {
    viewWidth: 560, viewHeight: 176, ox: 14, oy: 14, pitch: 10.4,
    rows: [
      '................44..................................',
      '...............4334.................................',
      '..............43..34......................44........',
      '.............33....33....................4334.......',
      '............33......33..................43..34......',
      '...........33........33................33....33.....',
      '..........33..........33..............33......33....',
      '.........33............33............33........33...',
    ],
  },
  'peaks-mist': {
    viewWidth: 560, viewHeight: 176, ox: 14, oy: 82, pitch: 10.4,
    rows: [
      '........4444444....................444444...........',
      '....444433333334444............4444333333444........',
      '................44444444444444444...................',
    ],
  },
  'peaks-near': {
    viewWidth: 560, viewHeight: 176, ox: 14, oy: 52, pitch: 10.4,
    rows: [
      '.......44...........................................',
      '......4224....................................44....',
      '.....221122..................................4224...',
      '....211121122...............................221122..',
      '...21112..21122..........222...............21112112.',
      '..21112....211122......2211122............21112..211',
      '.21112..2...2111122...2111211122.........21112....21',
      '21112........2111112221112..211122......21112..2...2',
      '1122....2.....22111111112....2111122...21112........',
      '2....2.....2.....2211122..2...2211112221122....2....',
    ],
  },
  'sky-cloud': {
    viewWidth: 166, viewHeight: 68, ox: 12, oy: 10, pitch: 9.6,
    rows: [
      '.....444.......',
      '...44333444....',
      '.443333333344..',
      '44333333333344.',
    ],
  },
  'peak-sun': {
    viewWidth: 78, viewHeight: 78, ox: 10, oy: 10, pitch: 9.6,
    rows: [
      '.5555.', '544445', '544445', '544445', '544445', '.5555.',
    ],
  },

  // 3. 墨绿竹林
  'bamboo-stalk-main': {
    viewWidth: 268, viewHeight: 420, ox: 14, oy: 14, pitch: 8.4,
    rows: [
      '........3.....................',
      '.......23...4.................',
      '......21...32.................',
      '....4.21..21..................',
      '...32.44.21..43...............',
      '..21..2121..322...............',
      '......21...21.................',
      '......21......................',
      '......21......................',
      '......21......................',
      '.....444......................',
      '......21..34..................',
      '....4.21.21...................',
      '...32.2121...43...............',
      '..21..21....322...............',
      '.32...21...21.................',
      '......21......................',
      '.....444......................',
      '......21......................',
      '......21...4..................',
      '...43.21..32..................',
      '..322.21.21..43...............',
      '.21...2121..322...............',
      '......21......................',
      '.....444......................',
      '.....21.......................',
      '.....21.......................',
      '.....21.......................',
      '.....21.......................',
      '.....21.......................',
      '....444.......................',
      '.....21.......................',
      '.....21.......................',
      '.....21.......................',
      '.....21.......................',
      '.....21.......................',
      '....444.......................',
      '....21........................',
      '....21........................',
      '....21........................',
      '....21........................',
      '....21........................',
      '...444........................',
      '....21........................',
      '....21........................',
      '....21........................',
      '....21........................',
    ],
  },
  'bamboo-stalk-side': {
    viewWidth: 268, viewHeight: 420, ox: 14, oy: 98, pitch: 8.4,
    rows: [
      '....................4.........',
      '...................32...4.....',
      '..................21...32.....',
      '................4.21..21......',
      '...............32.44.21.......',
      '..............21..3221........',
      '..................32..........',
      '..................32..........',
      '..................32..........',
      '.................444..........',
      '..................32...43.....',
      '...............4..32..322.....',
      '..............32..32.21.......',
      '.............21...3221........',
      '..................32..........',
      '..................32..........',
      '.................444..........',
      '..................32..........',
      '..................32..........',
      '..................32..........',
      '..................32..........',
      '..................32..........',
      '.................444..........',
      '.................32...........',
      '.................32...........',
      '.................32...........',
      '.................32...........',
      '.................32...........',
      '................444...........',
      '.................32...........',
      '.................32...........',
      '.................32...........',
      '.................32...........',
      '.................32...........',
      '................444...........',
      '.................32...........',
      '.................32...........',
    ],
  },
  'bamboo-leaf-a': {
    viewWidth: 96, viewHeight: 68, ox: 10, oy: 10, pitch: 8.6,
    rows: ['......43.', '....4322.', '..32112..', '.32123...', '432......'],
  },
  'bamboo-leaf-b': {
    viewWidth: 84, viewHeight: 60, ox: 10, oy: 10, pitch: 8.4,
    rows: ['.43.....', '..3223..', '...2112.', '....3234'],
  },

  // 4. 桌面手办
  'figurine-body': {
    viewWidth: 212, viewHeight: 266, ox: 20, oy: 14, pitch: 8.4,
    rows: [
      '....................', '....................', '....................',
      '....................', '....................', '....................',
      '....................', '....................', '....................',
      '....................', '....................', '....................',
      '....................',
      '......22444422......',
      '....332111111233....',
      '...34211155111243...',
      '...34211155111243...',
      '...34211111111243...',
      '...34.21144112.43...',
      '...33.22111122.33...',
      '......22222222......',
      '......211..112......',
      '......211..112......',
      '.....2211..1122.....',
      '.....4444..4444.....',
      '..3333333333333333..',
      '.322222222222222223.',
      '..5555555555555555..',
    ],
  },
  'figurine-head': {
    viewWidth: 212, viewHeight: 266, ox: 20, oy: 14, pitch: 8.4,
    rows: [
      '.........55.........',
      '.........55.........',
      '.........22.........',
      '.....3333333333.....',
      '...33444444444433...',
      '..3442222222222443..',
      '.534211111111112435.',
      '.534214411114412435.',
      '.534214511114512435.',
      '.534211111111112435.',
      '..3442222222222443..',
      '...33444444444433...',
      '.....3322222233.....',
    ],
  },
  'figurine-cube': {
    viewWidth: 68, viewHeight: 68, ox: 10, oy: 10, pitch: 8.6,
    rows: ['..444.', '.43354', '.43554', '.42224', '..222.'],
  },
  'desk-blocks': {
    viewWidth: 140, viewHeight: 120, ox: 14, oy: 14, pitch: 8.8,
    rows: [
      '........555...', '.......54445..', '........555...', '..............',
      '..33333.......', '..34443..2222.', '..34443..2332.', '..33333..2222.',
      '..............', '.222222222222.',
    ],
  },

  // 5. 星光魔法
  'wizard-hat': {
    viewWidth: 274, viewHeight: 226, ox: 14, oy: 14, pitch: 9.2,
    rows: [
      '.............222.............',
      '...........221112............',
      '..........2111112............',
      '.........2111122.............',
      '........2111112..............',
      '........2115112..............',
      '.......211111112.............',
      '.......211111112.............',
      '......21111411112............',
      '......21111111112............',
      '.....2111111111112...........',
      '.....5555545455555...........',
      '.....5555544455555...........',
      '...22211111111111222.........',
      '.221111111111111111122.......',
      '22222222222222222222222......',
      '..3333333333333333333........',
    ],
  },
  'magic-wand': {
    viewWidth: 274, viewHeight: 226, ox: 198, oy: 23.2, pitch: 9.2,
    rows: [
      '....5...', '...545..', '.5544455', '..54445.', '...545..',
      '..5.2.5.', '...2....', '..2.....', '.2......', '2.......', '2.......',
    ],
  },
  'magic-potion': {
    viewWidth: 148, viewHeight: 190, ox: 16, oy: 14, pitch: 9.2,
    rows: [
      '....5....4..', '......4.....', '....5555....', '....5555....',
      '...444444...', '....4..4....', '....4..4....', '...43..34...',
      '..43....34..', '.43.2222.34.', '.4.211412.4.', '.4.215112.4.',
      '.4.211152.4.', '..4211124...', '...42224....', '....444.....',
    ],
  },

  // 6. 玻璃风铃
  'chime-bell': {
    viewWidth: 174, viewHeight: 378, ox: 14, oy: 2, pitch: 8.6,
    rows: [
      '........3........', '........3........', '........3........',
      '........3........', '........3........', '........3........',
      '.......444.......', '.....4433344.....', '...44322.22344...',
      '..4322.....2234..', '..322.......223..', '.322....5....223.',
      '.322...545...223.', '.3252...3...2523.', '.433222232222334.',
      '........3........', '........3........',
    ],
  },
  'chime-tanzaku': {
    viewWidth: 174, viewHeight: 378, ox: 14, oy: 139.6, pitch: 8.6,
    rows: [
      '........3........', '........3........', '......44444......',
      '......4...4......', '......4.3.4......', '......4.5.4......',
      '......4.3.4......', '......4...4......', '......4.2.4......',
      '......4.3.4......', '......4...4......', '......4.5.4......',
      '......4...4......', '......44444......', '........5........',
      '........5........',
    ],
  },
  'paper-boat': {
    viewWidth: 184, viewHeight: 118, ox: 14, oy: 14, pitch: 8.8,
    rows: [
      '.........4.........', '........434........', '.......43234.......',
      '......4321234......', '.....432111234.....', '.44443211511234444.',
      '..333322111223333..', '...2222222222222...', '.....111111111.....',
      '...................', '..333...333...333..',
    ],
  },
  'breeze-petals': {
    viewWidth: 170, viewHeight: 130, ox: 14, oy: 14, pitch: 9.0,
    rows: [
      '............54...', '...........54....', '.................',
      '.................', '..43.............', '...43............',
      '.................', '.................', '.........43......',
      '........43.......',
    ],
  },
}

// 展墙色板：极淡雅暗黑画廊基底 + 每套场景各自的低饱和氛围调色
export const SCENE_PROFILES = {
  'whale-deep': {
    id: 'whale-deep',
    wall: { base: [0.062, 0.068, 0.082], tintA: [0.040, 0.082, 0.115], tintB: [0.028, 0.056, 0.084] },
    palette: {
      primary: '#66A6CC', secondary: '#93C7E0', soft: '#C3E1EE',
      highlight: '#EFF6F9', accent: '#E2EFF5', shine: '#FFFFFF',
      glowPrimary: '#DBF1FA', glowSecondary: '#73B0CF',
    },
    elements: [
      {
        id: 'surface-shimmer', role: 'light', anchor: 'fill', x: 0, y: 0, fit: 'cover', mobileVisible: true,
        parts: [
          {
            id: 'shafts-a', artworkKey: 'light:underwater-shimmer-a',
            idle: { duration: 24800, keyframes: [{ translateX: -12, opacity: 0.56 }, { translateX: 12, opacity: 1 }, { translateX: -12, opacity: 0.56 }] },
            loading: { duration: 14400, keyframes: [{ translateX: -18, opacity: 0.5 }, { translateX: 18, opacity: 1 }, { translateX: -18, opacity: 0.5 }] },
          },
          {
            id: 'shafts-b', artworkKey: 'light:underwater-shimmer-b',
            idle: { duration: 29600, keyframes: [{ translateX: 14, opacity: 0.94 }, { translateX: -14, opacity: 0.48 }, { translateX: 14, opacity: 0.94 }] },
            loading: { duration: 17200, keyframes: [{ translateX: 22, opacity: 1 }, { translateX: -22, opacity: 0.42 }, { translateX: 22, opacity: 1 }] },
          },
        ],
      },
      {
        id: 'caustic-glints', role: 'glint', anchor: 'fill', x: 0, y: 0, fit: 'contain', mobileVisible: true,
        parts: [
          {
            id: 'glints-a', artworkKey: 'glint:water-glints-a',
            idle: { duration: 11400, keyframes: [{ translateY: 4, opacity: 0.22 }, { translateY: -4, opacity: 1 }, { translateY: 4, opacity: 0.22 }] },
            loading: { duration: 6600, keyframes: [{ translateY: 6, opacity: 0.18 }, { translateY: -6, opacity: 1 }, { translateY: 6, opacity: 0.18 }] },
          },
          {
            id: 'glints-b', artworkKey: 'glint:water-glints-b',
            idle: { duration: 14600, keyframes: [{ translateY: -3, opacity: 0.92 }, { translateY: 5, opacity: 0.18 }, { translateY: -3, opacity: 0.92 }] },
            loading: { duration: 8400, keyframes: [{ translateY: -5, opacity: 1 }, { translateY: 7, opacity: 0.16 }, { translateY: -5, opacity: 1 }] },
          },
        ],
      },
      {
        id: 'whale-hero', role: 'hero', anchor: 'bottom-right', x: 0.03, y: 0.08,
        size: { widthRatio: 0.36, minWidth: 236, maxWidth: 420, aspectRatio: 380 / 224 },
        fit: 'contain', mobileVisible: true,
        rigMotion: {
          transformOrigin: [0.48, 0.52],
          idle: { duration: 26800, keyframes: [{ translateX: 12, translateY: 6, rotate: -1.3 }, { translateX: -16, translateY: -9, rotate: 1.3 }, { translateX: 12, translateY: 6, rotate: -1.3 }] },
          loading: { duration: 15800, keyframes: [{ translateX: 18, translateY: 9, rotate: -2.2 }, { translateX: -24, translateY: -13, rotate: 2.2 }, { translateX: 18, translateY: 9, rotate: -2.2 }] },
        },
        parts: [
          {
            id: 'tail', artworkKey: 'bead:whale-tail', transformOrigin: [0.708, 0.594],
            idle: { duration: 11200, keyframes: [{ rotate: -2.6 }, { rotate: 3.0 }, { rotate: -2.6 }] },
            loading: { duration: 6600, keyframes: [{ rotate: -4.6 }, { rotate: 5.2 }, { rotate: -4.6 }] },
          },
          { id: 'body', artworkKey: 'bead:whale-body' },
          {
            id: 'fin', artworkKey: 'bead:whale-fin', transformOrigin: [0.366, 0.683],
            idle: { duration: 13400, keyframes: [{ rotate: -2.5 }, { rotate: 2.9 }, { rotate: -2.5 }] },
            loading: { duration: 7800, keyframes: [{ rotate: -4.4 }, { rotate: 5.0 }, { rotate: -4.4 }] },
          },
        ],
      },
      {
        id: 'whale-bubbles', role: 'secondary', anchor: 'bottom-left', x: 0.03, y: 0.10,
        size: { widthRatio: 0.09, minWidth: 62, maxWidth: 108, aspectRatio: 112 / 244 },
        fit: 'contain', mobileVisible: true,
        parts: [{
          id: 'stream', artworkKey: 'bead:whale-bubbles',
          idle: { duration: 21400, keyframes: [{ translateY: 22, opacity: 0.22 }, { translateY: 0, opacity: 1 }, { translateY: -26, opacity: 0.16 }, { translateY: 22, opacity: 0.22 }] },
          loading: { duration: 12400, keyframes: [{ translateY: 30, opacity: 0.18 }, { translateY: 0, opacity: 1 }, { translateY: -34, opacity: 0.14 }, { translateY: 30, opacity: 0.18 }] },
        }],
      },
    ],
  },

  'mist-peaks': {
    id: 'mist-peaks',
    wall: { base: [0.062, 0.068, 0.076], tintA: [0.044, 0.072, 0.082], tintB: [0.066, 0.056, 0.048] },
    palette: {
      primary: '#629AA6', secondary: '#8FBBC2', soft: '#C0D7DB',
      highlight: '#EEF0EB', accent: '#E2A478', shine: '#FFFFFF',
      glowPrimary: '#E3D4BC', glowSecondary: '#9AB8BE',
    },
    elements: [
      {
        id: 'mountain-range', role: 'hero', anchor: 'bottom-center', x: 0, y: 0.03,
        size: { widthRatio: 0.72, minWidth: 300, maxWidth: 760, aspectRatio: 560 / 176, maxHeightRatio: 0.34 },
        fit: 'contain', mobileVisible: true,
        parts: [
          {
            id: 'far-peaks', artworkKey: 'bead:peaks-far',
            idle: { duration: 30000, keyframes: [{ translateX: -7, opacity: 0.72 }, { translateX: 7, opacity: 0.9 }, { translateX: -7, opacity: 0.72 }] },
            loading: { duration: 17400, keyframes: [{ translateX: -12, opacity: 0.66 }, { translateX: 12, opacity: 0.95 }, { translateX: -12, opacity: 0.66 }] },
          },
          {
            id: 'valley-mist', artworkKey: 'bead:peaks-mist',
            idle: { duration: 23600, keyframes: [{ translateX: 16, opacity: 0.45 }, { translateX: -16, opacity: 0.98 }, { translateX: 16, opacity: 0.45 }] },
            loading: { duration: 13800, keyframes: [{ translateX: 26, opacity: 0.38 }, { translateX: -26, opacity: 1 }, { translateX: 26, opacity: 0.38 }] },
          },
          {
            id: 'near-peaks', artworkKey: 'bead:peaks-near',
            idle: { duration: 32000, keyframes: [{ translateX: 4 }, { translateX: -4 }, { translateX: 4 }] },
            loading: { duration: 18400, keyframes: [{ translateX: 7 }, { translateX: -7 }, { translateX: 7 }] },
          },
        ],
      },
      {
        id: 'peak-sun', role: 'secondary', anchor: 'top-right', x: 0.12, y: 0.06,
        size: { widthRatio: 0.056, minWidth: 42, maxWidth: 66, aspectRatio: 1 },
        fit: 'contain', mobileVisible: true,
        parts: [{
          id: 'disc', artworkKey: 'bead:peak-sun', transformOrigin: [0.5, 0.5],
          idle: { duration: 21000, keyframes: [{ scale: 0.97, opacity: 0.78 }, { scale: 1.03, opacity: 1 }, { scale: 0.97, opacity: 0.78 }] },
          loading: { duration: 12000, keyframes: [{ scale: 0.94, opacity: 0.72 }, { scale: 1.06, opacity: 1 }, { scale: 0.94, opacity: 0.72 }] },
        }],
      },
      {
        id: 'sky-cloud', role: 'secondary', anchor: 'top-right', x: 0.04, y: 0.11,
        size: { widthRatio: 0.145, minWidth: 102, maxWidth: 170, aspectRatio: 166 / 68 },
        fit: 'contain', mobileVisible: true,
        parts: [{
          id: 'cloud', artworkKey: 'bead:sky-cloud',
          idle: { duration: 27600, keyframes: [{ translateX: -12, opacity: 0.65 }, { translateX: 16, opacity: 1 }, { translateX: -12, opacity: 0.65 }] },
          loading: { duration: 16000, keyframes: [{ translateX: -18, opacity: 0.58 }, { translateX: 24, opacity: 1 }, { translateX: -18, opacity: 0.58 }] },
        }],
      },
    ],
  },

  'bamboo-grove': {
    id: 'bamboo-grove',
    wall: { base: [0.060, 0.068, 0.068], tintA: [0.042, 0.080, 0.068], tintB: [0.056, 0.068, 0.052] },
    palette: {
      primary: '#66A684', secondary: '#91C4A5', soft: '#C0DEC9',
      highlight: '#ECECDA', accent: '#D6C68C', shine: '#FFFFFF',
      glowPrimary: '#BDD6C7', glowSecondary: '#98B8A6',
    },
    elements: [
      {
        id: 'bamboo-grove-left', role: 'hero', anchor: 'bottom-left', x: 0.01, y: 0.02,
        size: { widthRatio: 0.22, minWidth: 146, maxWidth: 268, aspectRatio: 268 / 420, maxHeightRatio: 0.62 },
        fit: 'contain', mobileVisible: true,
        parts: [
          {
            id: 'stalk-side', artworkKey: 'bead:bamboo-stalk-side', transformOrigin: [0.601, 1.0],
            idle: { duration: 21800, keyframes: [{ rotate: 1.4, opacity: 0.72 }, { rotate: -1.8, opacity: 0.84 }, { rotate: 1.4, opacity: 0.72 }] },
            loading: { duration: 12600, keyframes: [{ rotate: 2.4, opacity: 0.68 }, { rotate: -3.0, opacity: 0.88 }, { rotate: 2.4, opacity: 0.68 }] },
          },
          {
            id: 'stalk-main', artworkKey: 'bead:bamboo-stalk-main', transformOrigin: [0.193, 1.0],
            idle: { duration: 18400, keyframes: [{ rotate: -1.6 }, { rotate: 2.2 }, { rotate: -1.6 }] },
            loading: { duration: 10600, keyframes: [{ rotate: -3.0 }, { rotate: 3.6 }, { rotate: -3.0 }] },
          },
        ],
      },
      {
        id: 'leaf-drift-1', role: 'secondary', anchor: 'bottom-right', x: 0.04, y: 0.16,
        size: { widthRatio: 0.08, minWidth: 56, maxWidth: 94, aspectRatio: 96 / 68 },
        fit: 'contain', mobileVisible: true,
        parts: [{
          id: 'leaf-a', artworkKey: 'bead:bamboo-leaf-a', transformOrigin: [0.5, 0.5],
          idle: { duration: 21400, keyframes: [{ translateX: -14, translateY: -24, rotate: -10, opacity: 0.25 }, { translateX: 10, translateY: 0, rotate: 8, opacity: 1 }, { translateX: -8, translateY: 24, rotate: -6, opacity: 0.22 }, { translateX: -14, translateY: -24, rotate: -10, opacity: 0.25 }] },
          loading: { duration: 12400, keyframes: [{ translateX: -20, translateY: -32, rotate: -16, opacity: 0.2 }, { translateX: 14, translateY: 0, rotate: 12, opacity: 1 }, { translateX: -12, translateY: 32, rotate: -10, opacity: 0.18 }, { translateX: -20, translateY: -32, rotate: -16, opacity: 0.2 }] },
        }],
      },
      {
        id: 'leaf-drift-2', role: 'secondary', anchor: 'top-right', x: 0.05, y: 0.26,
        size: { widthRatio: 0.068, minWidth: 48, maxWidth: 80, aspectRatio: 84 / 60 },
        fit: 'contain', mobileVisible: false,
        parts: [{
          id: 'leaf-b', artworkKey: 'bead:bamboo-leaf-b', transformOrigin: [0.5, 0.5],
          idle: { duration: 24800, keyframes: [{ translateX: 10, translateY: -20, rotate: 8, opacity: 0.22 }, { translateX: -10, translateY: 4, rotate: -9, opacity: 0.92 }, { translateX: 8, translateY: 22, rotate: 6, opacity: 0.2 }, { translateX: 10, translateY: -20, rotate: 8, opacity: 0.22 }] },
          loading: { duration: 14400, keyframes: [{ translateX: 16, translateY: -28, rotate: 14, opacity: 0.18 }, { translateX: -14, translateY: 6, rotate: -14, opacity: 1 }, { translateX: 12, translateY: 30, rotate: 10, opacity: 0.16 }, { translateX: 16, translateY: -28, rotate: 14, opacity: 0.18 }] },
        }],
      },
    ],
  },

  'desk-figurine': {
    id: 'desk-figurine',
    wall: { base: [0.065, 0.066, 0.075], tintA: [0.068, 0.062, 0.078], tintB: [0.074, 0.058, 0.052] },
    palette: {
      primary: '#739CC2', secondary: '#BEAC98', soft: '#DCD3C6',
      highlight: '#F2EFE9', accent: '#E48466', shine: '#FFFFFF',
      glowPrimary: '#DFCEAF', glowSecondary: '#A8BBC7',
    },
    elements: [
      {
        id: 'figurine-hero', role: 'hero', anchor: 'bottom-right', x: 0.035, y: 0.06,
        size: { widthRatio: 0.17, minWidth: 122, maxWidth: 204, aspectRatio: 212 / 266 },
        fit: 'contain', mobileVisible: true,
        rigMotion: {
          transformOrigin: [0.5, 0.94],
          idle: { duration: 20400, keyframes: [{ scaleY: 1.0 }, { scaleY: 1.012 }, { scaleY: 1.0 }] },
          loading: { duration: 11800, keyframes: [{ scaleY: 1.0 }, { scaleY: 1.022 }, { scaleY: 1.0 }] },
        },
        parts: [
          { id: 'body', artworkKey: 'bead:figurine-body' },
          {
            id: 'head', artworkKey: 'bead:figurine-head', transformOrigin: [0.491, 0.458],
            idle: { duration: 16400, keyframes: [{ rotate: -2.6 }, { rotate: 3.0 }, { rotate: 0 }, { rotate: -2.6 }] },
            loading: { duration: 9400, keyframes: [{ rotate: -4.8 }, { rotate: 5.2 }, { rotate: 0 }, { rotate: -4.8 }] },
          },
        ],
      },
      {
        id: 'figurine-cube', role: 'secondary', anchor: 'bottom-right', x: 0.19, y: 0.30,
        size: { widthRatio: 0.048, minWidth: 38, maxWidth: 58, aspectRatio: 1 },
        fit: 'contain', mobileVisible: true,
        parts: [{
          id: 'cube', artworkKey: 'bead:figurine-cube', transformOrigin: [0.5, 0.5],
          idle: { duration: 15200, keyframes: [{ translateY: 6, rotate: -6, opacity: 0.72 }, { translateY: -8, rotate: 6, opacity: 1 }, { translateY: 6, rotate: -6, opacity: 0.72 }] },
          loading: { duration: 8800, keyframes: [{ translateY: 10, rotate: -12, opacity: 0.64 }, { translateY: -12, rotate: 12, opacity: 1 }, { translateY: 10, rotate: -12, opacity: 0.64 }] },
        }],
      },
      {
        id: 'desk-blocks', role: 'secondary', anchor: 'top-left', x: 0.24, y: 0.02,
        size: { widthRatio: 0.115, minWidth: 82, maxWidth: 136, aspectRatio: 140 / 120 },
        fit: 'contain', mobileVisible: false,
        parts: [{
          id: 'blocks', artworkKey: 'bead:desk-blocks',
          idle: { duration: 22000, keyframes: [{ translateY: 3, opacity: 0.74 }, { translateY: -4, opacity: 1 }, { translateY: 3, opacity: 0.74 }] },
          loading: { duration: 12800, keyframes: [{ translateY: 5, opacity: 0.68 }, { translateY: -6, opacity: 1 }, { translateY: 5, opacity: 0.68 }] },
        }],
      },
    ],
  },

  'arcane-magic': {
    id: 'arcane-magic',
    wall: { base: [0.064, 0.062, 0.082], tintA: [0.068, 0.056, 0.110], tintB: [0.076, 0.064, 0.056] },
    palette: {
      primary: '#8B7EC8', secondary: '#B1A4DE', soft: '#D8D1EE',
      highlight: '#F3F0FA', accent: '#ECC67A', shine: '#FFFFFF',
      glowPrimary: '#F7E0A4', glowSecondary: '#B9ABE6',
    },
    elements: [
      {
        id: 'wizard-hat-hero', role: 'hero', anchor: 'bottom-right', x: 0.03, y: 0.07,
        size: { widthRatio: 0.23, minWidth: 162, maxWidth: 268, aspectRatio: 274 / 226 },
        fit: 'contain', mobileVisible: true,
        rigMotion: {
          transformOrigin: [0.44, 0.58],
          idle: { duration: 21000, keyframes: [{ translateY: 5, rotate: -1.4 }, { translateY: -7, rotate: 1.4 }, { translateY: 5, rotate: -1.4 }] },
          loading: { duration: 12000, keyframes: [{ translateY: 8, rotate: -2.4 }, { translateY: -11, rotate: 2.4 }, { translateY: 8, rotate: -2.4 }] },
        },
        parts: [
          { id: 'hat', artworkKey: 'bead:wizard-hat' },
          {
            id: 'wand', artworkKey: 'bead:magic-wand', transformOrigin: [0.80, 0.34],
            idle: { duration: 13200, keyframes: [{ translateY: 3, rotate: -3.2 }, { translateY: -5, rotate: 3.8 }, { translateY: 3, rotate: -3.2 }] },
            loading: { duration: 7400, keyframes: [{ translateY: 5, rotate: -5.8 }, { translateY: -8, rotate: 6.4 }, { translateY: 5, rotate: -5.8 }] },
          },
        ],
      },
      {
        id: 'magic-sparks', role: 'glint', anchor: 'bottom-right', x: 0.03, y: 0.07,
        size: { widthRatio: 0.23, minWidth: 162, maxWidth: 268, aspectRatio: 274 / 226 },
        fit: 'contain', mobileVisible: true,
        parts: [{
          id: 'sparks', artworkKey: 'glint:magic-sparks', transformOrigin: [0.5, 0.5],
          idle: { duration: 11800, keyframes: [{ scale: 0.94, opacity: 0.28 }, { scale: 1.06, opacity: 1 }, { scale: 0.94, opacity: 0.28 }] },
          loading: { duration: 6600, keyframes: [{ scale: 0.9, opacity: 0.22 }, { scale: 1.1, opacity: 1 }, { scale: 0.9, opacity: 0.22 }] },
        }],
      },
      {
        id: 'magic-potion', role: 'secondary', anchor: 'top-left', x: 0.03, y: 0.08,
        size: { widthRatio: 0.115, minWidth: 82, maxWidth: 138, aspectRatio: 148 / 190 },
        fit: 'contain', mobileVisible: true,
        parts: [{
          id: 'flask', artworkKey: 'bead:magic-potion', transformOrigin: [0.5, 0.62],
          idle: { duration: 18400, keyframes: [{ translateY: 4, rotate: -2.0 }, { translateY: -6, rotate: 2.2 }, { translateY: 4, rotate: -2.0 }] },
          loading: { duration: 10600, keyframes: [{ translateY: 7, rotate: -3.6 }, { translateY: -9, rotate: 3.8 }, { translateY: 7, rotate: -3.6 }] },
        }],
      },
    ],
  },

  'wind-chime': {
    id: 'wind-chime',
    wall: { base: [0.062, 0.068, 0.078], tintA: [0.044, 0.074, 0.094], tintB: [0.072, 0.056, 0.058] },
    palette: {
      primary: '#72AAC4', secondary: '#A5CDDE', soft: '#D3E4EC',
      highlight: '#F2EFE8', accent: '#E2847A', shine: '#FFFFFF',
      glowPrimary: '#EFE6D5', glowSecondary: '#A8C7D6',
    },
    elements: [
      {
        id: 'chime-pendant', role: 'hero', anchor: 'top-left', x: 0.27, y: 0,
        size: { widthRatio: 0.125, minWidth: 88, maxWidth: 150, aspectRatio: 174 / 378 },
        fit: 'contain', mobileVisible: true,
        rigMotion: {
          transformOrigin: [0.501, 0],
          idle: { duration: 16400, keyframes: [{ rotate: -2.2 }, { rotate: 2.6 }, { rotate: -2.2 }] },
          loading: { duration: 9400, keyframes: [{ rotate: -4.0 }, { rotate: 4.5 }, { rotate: -4.0 }] },
        },
        parts: [
          { id: 'bell', artworkKey: 'bead:chime-bell' },
          {
            id: 'tanzaku', artworkKey: 'bead:chime-tanzaku', transformOrigin: [0.501, 0.381],
            idle: { duration: 13800, keyframes: [{ rotate: 2.8 }, { rotate: -3.2 }, { rotate: 2.8 }] },
            loading: { duration: 8000, keyframes: [{ rotate: 5.0 }, { rotate: -5.4 }, { rotate: 5.0 }] },
          },
        ],
      },
      {
        id: 'paper-boat', role: 'secondary', anchor: 'bottom-right', x: 0.035, y: 0.08,
        size: { widthRatio: 0.145, minWidth: 102, maxWidth: 168, aspectRatio: 184 / 118 },
        fit: 'contain', mobileVisible: true,
        parts: [{
          id: 'boat', artworkKey: 'bead:paper-boat', transformOrigin: [0.5, 0.68],
          idle: { duration: 20400, keyframes: [{ translateX: -8, translateY: 2, rotate: -1.6 }, { translateX: 10, translateY: -3, rotate: 1.8 }, { translateX: -8, translateY: 2, rotate: -1.6 }] },
          loading: { duration: 11800, keyframes: [{ translateX: -14, translateY: 4, rotate: -2.8 }, { translateX: 16, translateY: -5, rotate: 3.0 }, { translateX: -14, translateY: 4, rotate: -2.8 }] },
        }],
      },
      {
        id: 'breeze-petals', role: 'secondary', anchor: 'bottom-left', x: 0.03, y: 0.14,
        size: { widthRatio: 0.135, minWidth: 94, maxWidth: 156, aspectRatio: 170 / 130 },
        fit: 'contain', mobileVisible: false,
        parts: [{
          id: 'petals', artworkKey: 'bead:breeze-petals',
          idle: { duration: 19600, keyframes: [{ translateX: -10, translateY: 8, opacity: 0.32 }, { translateX: 14, translateY: -8, opacity: 0.94 }, { translateX: -10, translateY: 8, opacity: 0.32 }] },
          loading: { duration: 11400, keyframes: [{ translateX: -16, translateY: 12, opacity: 0.26 }, { translateX: 22, translateY: -12, opacity: 1 }, { translateX: -16, translateY: 12, opacity: 0.26 }] },
        }],
      },
    ],
  },
}

// 渲染哑光空心拼豆圆环 + 左上高光弧
function renderPerlerBeads(spec, palette) {
  const toneMap = { '1': palette.primary, '2': palette.secondary, '3': palette.soft, '4': palette.highlight, '5': palette.accent }
  const r = Number((spec.pitch * 0.325).toFixed(2))
  const strokeW = Number((spec.pitch * 0.3).toFixed(2))
  const shineR = Number((spec.pitch * 0.28).toFixed(2))
  const ringsByColor = new Map()
  const shineArcs = []

  for (let y = 0; y < spec.rows.length; y++) {
    const row = spec.rows[y]
    const cy = spec.oy + y * spec.pitch + spec.pitch * 0.5
    for (let x = 0; x < row.length; x++) {
      const color = toneMap[row[x]]
      if (!color) continue
      const cx = spec.ox + x * spec.pitch + spec.pitch * 0.5
      let group = ringsByColor.get(color)
      if (!group) ringsByColor.set(color, (group = []))
      group.push(`<circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="${r}"/>`)
      shineArcs.push(`M${(cx - spec.pitch * 0.22).toFixed(1)} ${(cy - spec.pitch * 0.16).toFixed(1)}A${shineR} ${shineR} 0 0 1 ${(cx + spec.pitch * 0.12).toFixed(1)} ${(cy - spec.pitch * 0.24).toFixed(1)}`)
    }
  }

  let out = ''
  for (const [color, circles] of ringsByColor) {
    out += `<g stroke="${color}" stroke-width="${strokeW}">${circles.join('')}</g>`
  }
  if (shineArcs.length) {
    out += `<path d="${shineArcs.join('')}" stroke="${palette.shine}" stroke-opacity="0.52" stroke-width="${(spec.pitch * 0.088).toFixed(2)}" stroke-linecap="round"/>`
  }
  return {
    width: spec.viewWidth,
    height: spec.viewHeight,
    svg: `<svg xmlns="http://www.w3.org/2000/svg" width="${spec.viewWidth}" height="${spec.viewHeight}" viewBox="0 0 ${spec.viewWidth} ${spec.viewHeight}" fill="none">${out}</svg>`,
  }
}

function renderSoftLightSvg(kind, palette) {
  const c1 = palette.glowPrimary
  const c2 = palette.glowSecondary
  const stops = peak =>
    `<stop offset="0%" stop-color="${c1}" stop-opacity="${peak.toFixed(4)}"/>` +
    `<stop offset="22%" stop-color="${c1}" stop-opacity="${(peak * 0.68).toFixed(4)}"/>` +
    `<stop offset="44%" stop-color="${c2}" stop-opacity="${(peak * 0.34).toFixed(4)}"/>` +
    `<stop offset="66%" stop-color="${c2}" stop-opacity="${(peak * 0.13).toFixed(4)}"/>` +
    `<stop offset="84%" stop-color="${c2}" stop-opacity="${(peak * 0.032).toFixed(4)}"/>` +
    `<stop offset="100%" stop-color="${c2}" stop-opacity="0"/>`

  if (kind === 'underwater-shimmer-a') {
    return {
      width: 1200, height: 800,
      svg: `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="800" viewBox="0 0 1200 800">` +
        `<defs><radialGradient id="ws-s" cx="50%" cy="50%" r="50%">${stops(0.11)}</radialGradient>` +
        `<radialGradient id="ws-a" cx="50%" cy="50%" r="50%">${stops(0.095)}</radialGradient></defs>` +
        `<ellipse cx="560" cy="-30" rx="580" ry="300" fill="url(#ws-s)"/>` +
        `<g transform="translate(440 40) rotate(-17)"><ellipse cx="0" cy="0" rx="200" ry="410" fill="url(#ws-a)"/></g>` +
        `<g transform="translate(770 20) rotate(-13)"><ellipse cx="0" cy="0" rx="165" ry="350" fill="url(#ws-a)" opacity="0.72"/></g></svg>`,
    }
  }
  return {
    width: 1200, height: 800,
    svg: `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="800" viewBox="0 0 1200 800">` +
      `<defs><radialGradient id="ws-b" cx="50%" cy="50%" r="50%">${stops(0.088)}</radialGradient></defs>` +
      `<g transform="translate(610 55) rotate(-15)"><ellipse cx="0" cy="0" rx="220" ry="430" fill="url(#ws-b)"/></g>` +
      `<g transform="translate(275 10) rotate(-19)"><ellipse cx="0" cy="0" rx="145" ry="310" fill="url(#ws-b)" opacity="0.68"/></g></svg>`,
  }
}

function renderGlintSvg(kind, palette) {
  const star = palette.glowPrimary
  const halo = palette.glowSecondary
  const sparkle = (cx, cy, r, op = 1) =>
    `<circle cx="${cx}" cy="${cy}" r="${(r * 2.6).toFixed(1)}" fill="url(#gl)" opacity="${(op * 0.34).toFixed(3)}"/>` +
    `<path fill="${star}" opacity="${(op * 0.84).toFixed(3)}" d="M${cx} ${(cy - r).toFixed(1)}Q${(cx + r * 0.16).toFixed(1)} ${(cy - r * 0.16).toFixed(1)} ${(cx + r).toFixed(1)} ${cy}Q${(cx + r * 0.16).toFixed(1)} ${(cy + r * 0.16).toFixed(1)} ${cx} ${(cy + r).toFixed(1)}Q${(cx - r * 0.16).toFixed(1)} ${(cy + r * 0.16).toFixed(1)} ${(cx - r).toFixed(1)} ${cy}Q${(cx - r * 0.16).toFixed(1)} ${(cy - r * 0.16).toFixed(1)} ${cx} ${(cy - r).toFixed(1)}Z"/>`
  const defs = `<defs><radialGradient id="gl" cx="50%" cy="50%" r="50%"><stop offset="0%" stop-color="${star}" stop-opacity="1"/><stop offset="42%" stop-color="${halo}" stop-opacity="0.32"/><stop offset="100%" stop-color="${halo}" stop-opacity="0"/></radialGradient></defs>`

  if (kind === 'water-glints-a') {
    const body = sparkle(295, 118, 7.2, 0.94) + sparkle(492, 86, 5.2, 0.78) + sparkle(676, 152, 8.0, 1.0) + sparkle(566, 232, 4.8, 0.68) + sparkle(388, 198, 4.4, 0.62)
    return { width: 1000, height: 500, svg: `<svg xmlns="http://www.w3.org/2000/svg" width="1000" height="500" viewBox="0 0 1000 500">${defs}${body}</svg>` }
  }
  if (kind === 'water-glints-b') {
    const body = sparkle(372, 102, 5.0, 0.8) + sparkle(604, 112, 6.8, 0.92) + sparkle(452, 206, 5.8, 0.82) + sparkle(738, 210, 4.6, 0.7) + sparkle(248, 184, 4.0, 0.58)
    return { width: 1000, height: 500, svg: `<svg xmlns="http://www.w3.org/2000/svg" width="1000" height="500" viewBox="0 0 1000 500">${defs}${body}</svg>` }
  }
  const body = sparkle(210, 32, 6.8, 0.96) + sparkle(258, 76, 4.8, 0.82) + sparkle(178, 66, 4.4, 0.76) + sparkle(44, 52, 5.2, 0.84)
  return { width: 274, height: 226, svg: `<svg xmlns="http://www.w3.org/2000/svg" width="274" height="226" viewBox="0 0 274 226">${defs}${body}</svg>` }
}

export function buildArtworkSvg(sceneId, artworkKey) {
  const palette = SCENE_PROFILES[sceneId].palette
  if (artworkKey.startsWith('light:')) return renderSoftLightSvg(artworkKey.slice(6), palette)
  if (artworkKey.startsWith('glint:')) return renderGlintSvg(artworkKey.slice(6), palette)
  const name = artworkKey.startsWith('bead:') ? artworkKey.slice(5) : artworkKey
  return renderPerlerBeads(BEAD_ARTWORKS[name], palette)
}

export function resolveElementDimensions(size, stageW, stageH, mobile) {
  const safeW = Math.max(320, stageW)
  const safeH = Math.max(360, stageH)
  const scale = mobile ? 0.82 : 1
  const minW = Math.round(size.minWidth * scale)
  const maxW = Math.round(size.maxWidth * scale)
  let width = Math.max(minW, Math.min(maxW, Math.round(safeW * size.widthRatio)))
  let height = Math.round(width / size.aspectRatio)
  const maxAllowedH = Math.round(safeH * (size.maxHeightRatio ?? 0.56))
  if (height > maxAllowedH) {
    height = maxAllowedH
    width = Math.round(height * size.aspectRatio)
  }
  return { width, height }
}

function easeInOut(t) {
  return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2
}

export function sampleTrack(track, elapsedMs) {
  if (!track || !track.keyframes?.length) return { tx: 0, ty: 0, rot: 0, sx: 1, sy: 1, op: 1 }
  const frames = track.keyframes
  if (frames.length === 1) {
    const f = frames[0]
    return { tx: f.translateX ?? 0, ty: f.translateY ?? 0, rot: f.rotate ?? 0, sx: f.scaleX ?? f.scale ?? 1, sy: f.scaleY ?? f.scale ?? 1, op: f.opacity ?? 1 }
  }
  const dur = Math.max(1, track.duration)
  const phase = ((elapsedMs % dur) + dur) % dur / dur
  const segs = frames.length - 1
  const scaled = phase * segs
  const idx = Math.min(segs - 1, Math.floor(scaled))
  const localT = track.easing === 'linear' ? scaled - idx : easeInOut(scaled - idx)
  const a = frames[idx]
  const b = frames[idx + 1]
  const lerp = (x, y) => x + (y - x) * localT
  return {
    tx: lerp(a.translateX ?? 0, b.translateX ?? 0),
    ty: lerp(a.translateY ?? 0, b.translateY ?? 0),
    rot: lerp(a.rotate ?? 0, b.rotate ?? 0),
    sx: lerp(a.scaleX ?? a.scale ?? 1, b.scaleX ?? b.scale ?? 1),
    sy: lerp(a.scaleY ?? a.scale ?? 1, b.scaleY ?? b.scale ?? 1),
    op: lerp(a.opacity ?? 1, b.opacity ?? 1),
  }
}

// 模型意境柔和打分（与 Yuri 保持一致，基础权重 1，向相关意境场景温和倾斜）
const TOKEN_SCORES = {
  deepseek: { 'whale-deep': 10 }, deep: { 'whale-deep': 6 }, ocean: { 'whale-deep': 6 }, whale: { 'whale-deep': 8 }, orca: { 'whale-deep': 7 },
  mistral: { 'wind-chime': 10 }, haiku: { 'wind-chime': 8 }, zephyr: { 'wind-chime': 7 }, breeze: { 'wind-chime': 6 }, flash: { 'wind-chime': 2 }, lite: { 'wind-chime': 2 }, mini: { 'wind-chime': 2 },
  claude: { 'bamboo-grove': 7, 'wind-chime': 3 }, glm: { 'bamboo-grove': 7, 'mist-peaks': 3 }, seed: { 'bamboo-grove': 7, 'desk-figurine': 2 }, sonnet: { 'bamboo-grove': 4 }, zen: { 'bamboo-grove': 6 },
  hunyuan: { 'mist-peaks': 9, 'bamboo-grove': 2 }, qwen: { 'mist-peaks': 7, 'arcane-magic': 3 }, llama: { 'mist-peaks': 8 }, ernie: { 'mist-peaks': 7, 'bamboo-grove': 3 }, carbon: { 'mist-peaks': 3, 'desk-figurine': 2 },
  kimi: { 'arcane-magic': 9, 'mist-peaks': 2 }, gemini: { 'arcane-magic': 8, 'desk-figurine': 2 }, gemma: { 'arcane-magic': 8 }, opus: { 'arcane-magic': 7, 'mist-peaks': 3 }, neon: { 'arcane-magic': 4 }, helium: { 'arcane-magic': 4 }, hydrogen: { 'arcane-magic': 4 }, antigravity: { 'arcane-magic': 4, 'desk-figurine': 3 },
  grok: { 'desk-figurine': 9, 'arcane-magic': 3 }, gpt: { 'desk-figurine': 8 }, codex: { 'desk-figurine': 8 }, cursor: { 'desk-figurine': 8 }, codebuddy: { 'desk-figurine': 8 }, doubao: { 'desk-figurine': 7, 'wind-chime': 2 }, minimax: { 'desk-figurine': 7, 'wind-chime': 2 }, coder: { 'desk-figurine': 4 },
}

export function seedFromKey(key) {
  let hash = 2166136261
  for (let i = 0; i < key.length; i++) {
    hash ^= key.charCodeAt(i)
    hash = Math.imul(hash, 16777619)
  }
  hash ^= hash >>> 16
  hash = Math.imul(hash, 0x85ebca6b)
  hash ^= hash >>> 13
  hash = Math.imul(hash, 0xc2b2ae35)
  hash ^= hash >>> 16
  return hash >>> 0
}

export function pickBackdropScene(seed, modelHint) {
  const scores = Object.fromEntries(AMBIENT_SCENE_IDS.map(id => [id, 1]))
  const raw = `${modelHint?.provider || ''} ${modelHint?.model || ''}`.toLowerCase()
  const tokens = Array.from(new Set(raw.replace(/([a-z])(\d)/g, '$1 $2').replace(/(\d)([a-z])/g, '$1 $2').split(/[^a-z0-9]+/).filter(Boolean)))
  let hasAffinity = false
  for (const token of tokens) {
    const bonus = TOKEN_SCORES[token]
    if (!bonus) continue
    hasAffinity = true
    for (const [id, v] of Object.entries(bonus)) scores[id] = Math.min(18, scores[id] + v)
  }
  const unit = typeof seed === 'number' && Number.isFinite(seed) ? (seed >>> 0) / 4294967296 : Math.random()
  if (!hasAffinity) return AMBIENT_SCENE_IDS[Math.floor(unit * AMBIENT_SCENE_IDS.length) % AMBIENT_SCENE_IDS.length]
  const weights = AMBIENT_SCENE_IDS.map(id => scores[id])
  let cursor = Math.min(Math.max(unit, 0), 0.9999999999) * weights.reduce((a, b) => a + b, 0)
  for (let i = 0; i < weights.length; i++) {
    cursor -= weights[i]
    if (cursor < 0) return AMBIENT_SCENE_IDS[i]
  }
  return AMBIENT_SCENE_IDS[0]
}

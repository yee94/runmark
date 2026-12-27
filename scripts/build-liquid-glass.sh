#!/usr/bin/env bash
# Dashboard 直接分发静态文件。仅更新上游版本时重新生成，复用页面加载的 React。
set -euo pipefail
revision=ce60ac1563d41a28db965233eeb793e6608b7774
out="$(dirname "$0")/../packages/server/public/modules/liquid-glass.js"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
source_dir=${1:-$work/upstream}
if [[ -z ${1:-} ]]; then
  git init -q "$source_dir"
  git -C "$source_dir" fetch --depth=1 https://github.com/bilalgursen/liquid-glass.git "$revision"
fi
for file in engine.ts dom-snapshot.ts glass-layer.tsx glass-lens.tsx glass-card.tsx glass-popup.tsx glass-button.tsx glass-counter.tsx; do
  git -C "$source_dir" show "$revision:src/components/liquid-glass/$file" > "$work/$file"
done
# 长表格和文档只需绘制背景网格，限制离屏缓冲的像素预算。
sed -i.bak 's/const dpr = Math.min(window.devicePixelRatio || 1, 2)/const dpr = Math.min(window.devicePixelRatio || 1, v.canvas.parentElement?.classList.contains("panel-glass") ? 1.25 : 2, 4096 \/ Math.max(m.width, m.height), Math.sqrt(1400000 \/ (m.width * m.height)))/' "$work/engine.ts"
sed -i.bak 's/<GlassLayer material={material}/<GlassLayer except="#app" material={material}/' "$work/glass-card.tsx"
# 卡片用固定像素的折射宽度。控件跟随页面滚动，停稳后再采样；弹层开合仍由引擎逐帧绘制。
sed -i.bak -e 's/const bevelWidth = tuned?.bendMode/const bevelWidth = tuned?.bezelPx != null ? Math.min(tuned.bezelPx, w \/ 2, h \/ 2) : tuned?.bendMode/' \
  "$work/glass-layer.tsx"
sed -i.bak "s/'scroll', onScroll/'runmark-grid-rest', onScroll/g" "$work/glass-layer.tsx" "$work/glass-popup.tsx"
# 保留透镜折射，取消额外的环境镜像采样及其交叉淡入。
sed -i.bak 's/m.tune?.mirror ?? 1/m.tune?.mirror ?? 0/g' "$work/engine.ts"
# 常驻菜单沿用卡片的 #222326 底色；浮层提高遮盖率，避免下方文字重叠。
sed -i.bak -e 's/blur: 10.25, frostMix: 0.89, frostEdge: 1.15/blur: 0, frostMix: 0, frostEdge: 0/' \
  -e 's/darkTint: 0.6, dark: \[0, 0, 0\]/darkTint: 0.94, dark: [34\/255, 35\/255, 38\/255]/' \
  -e 's/darkAlpha: 0.79/darkAlpha: 0.26/' \
  -e 's/cardCover = light ? CARD.tint : CARD.darkTint/cardCover = light ? CARD.tint : grows \&\& innerWidth > 900 ? 0.68 : CARD.darkTint/' "$work/glass-popup.tsx"
# 使用 asChild 复用现有按钮的行为和布局，去掉上游默认的 UI SDK 与 Tailwind 依赖。
sed -i.bak -e "s|import { Button } from '@ui-sdk/react/button'|const Button = 'button'|" -e 's/^  const classes = .*/  const classes = "rm-button"/' "$work/glass-button.tsx"
# 直接使用 Dashboard 已格式化的金额、百分比和 Token 单位。
sed -i.bak 's/const text = new Intl.NumberFormat(locales, format).format(value)/const text = String(value)/' "$work/glass-counter.tsx"
cat > "$work/tsconfig.json" <<'EOF'
{"compilerOptions":{"jsx":"react","paths":{"react":["./react.js"]}}}
EOF
echo 'export const {Children,cloneElement,createContext,isValidElement,useEffect,useLayoutEffect,useRef,useState,useSyncExternalStore,useMemo} = window.React' > "$work/react.js"
cp "$(dirname "$0")/glass-menu.jsx" "$work/glass-menu.jsx"
cat > "$work/index.js" <<'EOF'
import { GlassLayer } from './glass-layer'
import { GlassCard } from './glass-card'
import { GlassLens } from './glass-lens'
import { GlassCounter } from './glass-counter'
import { RunmarkMenu, RunmarkButton, PanelGlass, SearchField, glassField, glassDialog } from './glass-menu'
window.RunmarkGlass = { GlassLayer, GlassLens, GlassCard, RunmarkMenu, RunmarkButton, GlassCounter, PanelGlass, SearchField, glassField, glassDialog }
EOF
{
  echo "/*! https://github.com/bilalgursen/liquid-glass @ $revision"
  git -C "$source_dir" show "$revision:LICENSE"
  echo '*/'
  bun build "$work/index.js" --target=browser --format=iife --minify
} > "$work/bundle.js"
cp "$work/bundle.js" "$out"

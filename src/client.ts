import * as PIXI from 'pixi.js';
import { Viewport } from 'pixi-viewport';
import { nearSegmentEndpoint, normalizeLayerName } from './constants.js';
import { parseBoard } from './parser.js';
import { toPx, drawBoard, drawWires, drawVias, drawPolyfills, drawComponent, drawComponentDrills, drawComponentPthPinsOnly } from './renderer.js';
import { showWarnBanner, createLayerPanel, createExportPanel, showEmptyHint, createStatusBar, createHoverTooltip } from './ui.js';
import type { BoardData, SelectionData } from './types.js';

// ---- 几何工具：线段与矩形精确相交 ----
function pointInRect(px: number, py: number, r: { wx1: number; wx2: number; wy1: number; wy2: number }) {
  return px >= r.wx1 && px <= r.wx2 && py >= r.wy1 && py <= r.wy2;
}
function segIntersect(ax: number, ay: number, bx: number, by: number, cx: number, cy: number, dx: number, dy: number) {
  const d1x = bx - ax, d1y = by - ay, d2x = dx - cx, d2y = dy - cy;
  const cross = d1x * d2y - d1y * d2x;
  if (cross === 0) return false;
  const t = ((cx - ax) * d2y - (cy - ay) * d2x) / cross;
  const s = ((cx - ax) * d1y - (cy - ay) * d1x) / cross;
  return t >= 0 && t <= 1 && s >= 0 && s <= 1;
}
function segmentIntersectsRect(x1: number, y1: number, x2: number, y2: number, r: { wx1: number; wx2: number; wy1: number; wy2: number }) {
  if (pointInRect(x1, y1, r) || pointInRect(x2, y2, r)) return true;
  // 矩形四条边
  return segIntersect(x1, y1, x2, y2, r.wx1, r.wy1, r.wx2, r.wy1)
      || segIntersect(x1, y1, x2, y2, r.wx2, r.wy1, r.wx2, r.wy2)
      || segIntersect(x1, y1, x2, y2, r.wx2, r.wy2, r.wx1, r.wy2)
      || segIntersect(x1, y1, x2, y2, r.wx1, r.wy2, r.wx1, r.wy1);
}

// ---- 组件入口 ----
export default function DsnPreview(props: { dsnText: string; onSelectionChange?: (sel: SelectionData) => void }) {
  const wrap = document.createElement('div');
  wrap.style.cssText = 'width:100%;height:100%;overflow:hidden;background:#1e1e1e;position:relative;';

  let app: PIXI.Application | null = null;
  let viewport: Viewport | null = null;
  let resizeObs: ResizeObserver | null = null;
  let warnBanner: HTMLDivElement | null = null;
  let emptyHint: HTMLDivElement | null = null;
  let layerPanel: HTMLDivElement | null = null;
  let statusBar: HTMLDivElement | null = null;
  let tooltip: HTMLDivElement | null = null;
  let tooltipAPI: ReturnType<typeof createHoverTooltip> | null = null;
  let statusAPI: ReturnType<typeof createStatusBar> | null = null;
  let hoverHighlightWires: Set<number> = new Set();  // 高亮走线索引
  let hoverOutlineRef: PIXI.Graphics | null = null;

  // 选中状态
  const selectedIdx: Set<number> = new Set();     // 元件
  const selectedWireIdx: Set<number> = new Set(); // 走线
  const selectedViaIdx: Set<number> = new Set();  // 过孔
  let selectionOutline: PIXI.Graphics | null = null;
  let selectBox: PIXI.Graphics | null = null;  // 拖拽框选的临时矩形
  let isSelecting = false;
  let selectStartMil = { x: 0, y: 0 };

  // 右键菜单相关
  let rightDownX = 0, rightDownY = 0;  // 右键按下位置（用于区分单击/拖拽）
  let contextMenu: HTMLDivElement | null = null;
  const RIGHT_CLICK_THRESHOLD = 5;  // 像素，小于此值算单击

  function hideContextMenu() {
    if (contextMenu && wrap.contains(contextMenu)) wrap.removeChild(contextMenu);
    contextMenu = null;
  }

  function showContextMenu(screenX: number, screenY: number) {
    hideContextMenu();
    const m = document.createElement('div');
    m.style.cssText = [
      'position:absolute',
      'left:' + (screenX - wrap.getBoundingClientRect().left) + 'px',
      'top:' + (screenY - wrap.getBoundingClientRect().top) + 'px',
      'z-index:9999',
      'background:#2a2a2a',
      'border:1px solid #4a4a4a',
      'border-radius:4px',
      'padding:4px 0',
      'min-width:140px',
      'box-shadow:0 2px 10px rgba(0,0,0,0.5)',
      'font-size:12px',
      'font-family:system-ui,sans-serif',
      'color:#e0e0e0',
      'cursor:default',
      'user-select:none',
    ].join(';');
    const addItem = (text: string, onClick: () => void) => {
      const item = document.createElement('div');
      item.textContent = text;
      item.style.cssText = 'padding:6px 14px;white-space:nowrap;cursor:pointer;';
      item.addEventListener('mouseenter', () => { item.style.background = '#3a6ea5'; });
      item.addEventListener('mouseleave', () => { item.style.background = ''; });
      item.addEventListener('click', () => { hideContextMenu(); onClick(); });
      m.appendChild(item);
    };
    // 暂时只有：全选
    addItem('全选', () => {
      if (!boardData) return;
      selectedIdx.clear(); selectedWireIdx.clear(); selectedViaIdx.clear();
      for (let i = 0; i < boardData.components.length; i++) {
        const c = boardData.components[i];
        if (c.side === 'front' && enabledLayers.has('top_copper')) selectedIdx.add(i);
        else if (c.side === 'back' && enabledLayers.has('bottom_copper')) selectedIdx.add(i);
      }
      for (let i = 0; i < boardData.wires.length; i++) {
        const w = boardData.wires[i];
        if (!w.layer) continue;
        if (enabledLayers.has(normalizeLayerName(w.layer))) selectedWireIdx.add(i);
      }
      for (let i = 0; i < boardData.vias.length; i++) {
        const v = boardData.vias[i];
        const s = (v.startLayer || '').toLowerCase();
        const e = (v.endLayer || '').toLowerCase();
        // start/end 都空视为通孔，只要有可见层就选
        if ((!s && !e && enabledLayers.size > 0)
            || (s && enabledLayers.has(s))
            || (e && enabledLayers.has(e))) {
          selectedViaIdx.add(i);
        }
      }
      drawSelectionOutline();
      emitSelection();
    });
    wrap.appendChild(m);
    contextMenu = m;
  }

  function emitSelection() {
    if (!boardData) return;
    const indices = [...selectedIdx];
    const refs = indices.map(i => boardData.components[i]?.refdes).filter(Boolean) as string[];
    const components = indices.map(i => boardData.components[i]).filter(Boolean);
    const wireIndices = [...selectedWireIdx];
    const viaIndices = [...selectedViaIdx];
    props.onSelectionChange?.({ indices, refs, components, wireIndices, viaIndices });
    (wrap as any).__selection = { indices, refs, components, wireIndices, viaIndices };
  }

  function drawSelectionOutline() {
    if (!viewport || !boardData) return;
    if (selectionOutline) { viewport.removeChild(selectionOutline); selectionOutline.destroy(); selectionOutline = null; }
    const s = boardData.unitScale;
    const g = new PIXI.Graphics();

    // 器件高亮（主视觉：金色轮廓 + 半透明填充）
    if (selectedIdx.size > 0) {
      for (const i of selectedIdx) {
        const comp = boardData.components[i];
        if (!comp) continue;
        const cx = comp.x * s;
        const cy = -comp.y * s;
        const radians = (-comp.rotation * Math.PI) / 180;
        const cosR = Math.cos(radians), sinR = Math.sin(radians);
        // 先把 outlinePoint 绕原点旋转，再加 comp 坐标
        const toWorld = (p: { x: number; y: number }) => {
          const lx = p.x * s, ly = -p.y * s;  // local，Y 翻转
          return { x: cx + lx * cosR - ly * sinR, y: cy + lx * sinR + ly * cosR };
        };
        if (comp.image?.outlinePoints?.length) {
          g.beginFill(0xffcc33, 0.2);
          g.lineStyle(3, 0xffdd55, 1);
          for (const path of comp.image.outlinePoints) {
            const first = toWorld(path[0]);
            g.moveTo(first.x, first.y);
            for (let k = 1; k < path.length; k++) {
              const pt = toWorld(path[k]);
              g.lineTo(pt.x, pt.y);
            }
            g.closePath();
          }
          g.endFill();
        } else {
          const box = 50 * s;
          g.beginFill(0xffcc33, 0.2);
          g.lineStyle(3, 0xffdd55, 1);
          g.drawRect(cx - box, cy - box, box * 2, box * 2);
          g.endFill();
        }
      }
    }

    // 走线高亮（次要：细线 + 低 alpha）
    if (selectedWireIdx.size > 0) {
      for (const i of selectedWireIdx) {
        const w = boardData.wires[i];
        if (!w) continue;
        const a = toPx(w.x1, w.y1, s);
        const b = toPx(w.x2, w.y2, s);
        const baseW = Math.max(0.5, (w.width ?? 10) * s);
        g.lineStyle(Math.max(1.5, baseW * 1.2), 0xffcc33, 0.7);
        g.moveTo(a.x, a.y); g.lineTo(b.x, b.y);
      }
    }

    // 过孔高亮（次要：单圈）
    if (selectedViaIdx.size > 0) {
      for (const i of selectedViaIdx) {
        const v = boardData.vias[i];
        if (!v) continue;
        const vpx = v.x * s, vpy = -v.y * s;
        const ringR = Math.max(10, v.padstack ? 18 : 12) * s;
        g.lineStyle(2.5, 0xffcc33, 0.85);
        g.drawCircle(vpx, vpy, ringR);
      }
    }

    if (selectedIdx.size === 0 && selectedWireIdx.size === 0 && selectedViaIdx.size === 0) return;
    selectionOutline = g;
    viewport.addChild(g);
  }

  // 渲染状态
  let boardData: BoardData | null = null;
  let enabledLayers = new Set<string>();

  function clearOverlays() {
    warnBanner?.remove(); warnBanner = null;
    emptyHint?.remove(); emptyHint = null;
    layerPanel?.remove(); layerPanel = null;
    tooltip?.remove(); tooltip = null; tooltipAPI = null;
    hoverHighlightWires.clear();
  }
  function destroy() {
    clearOverlays();
    statusBar?.remove(); statusBar = null; statusAPI = null;
    if (resizeObs) { resizeObs.disconnect(); resizeObs = null; }
    if (app) { app.destroy(true); app = null; }
    viewport = null;
    boardData = null;
  }

  function initPixi() {
    if (app) return;
    const w = wrap.clientWidth || 800;
    const h = wrap.clientHeight || 600;

    app = new PIXI.Application({
      width: w, height: h,
      backgroundColor: 0x1e1e1e,
      antialias: true,
      resolution: window.devicePixelRatio || 1,
      autoDensity: true,
      clearBeforeRender: true,
      preserveDrawingBuffer: true,
    });
    app.view.style.width = '100%';
    app.view.style.height = '100%';
    wrap.appendChild(app.view as HTMLCanvasElement);

    viewport = new Viewport({
      screenWidth: w, screenHeight: h,
      worldWidth: null, worldHeight: null,
      // 不传 events，让 pixi-viewport 完全不参与 pointer 事件处理（避开 isInteractive 兼容问题）
      // 自己用 DOM wheel + pointer 事件接管交互
    });
    app.stage.addChild(viewport);

    // viewport 只做 transform 容器，所有交互自己接管
    viewport.eventMode = 'none';
  }

  // 渲染缓存：基础层只在 layer toggle 时重建，hover 状态不触发全量重渲
  let cachedBaseLayer: PIXI.Container | null = null;
  let cachedWireHighlight: PIXI.Graphics | null = null;

  function buildBaseLayer(): PIXI.Container {
    const container = new PIXI.Container();

    // 板框
    const bd = new PIXI.Graphics();
    drawBoard(bd, boardData);
    container.addChild(bd);

    // 铜皮 polyfill
    const pg = new PIXI.Graphics();
    drawPolyfills(pg, boardData.polys, boardData.unitScale, enabledLayers);
    container.addChild(pg);

    // 布线（基础层，无 hover 高亮）
    const wg = new PIXI.Graphics();
    drawWires(wg, boardData.wires, boardData.unitScale, enabledLayers);
    container.addChild(wg);

    // 器件（本体按 side 过滤，PTH pin pads 跨层显示）
    const pthPinsG = new PIXI.Graphics();
    const anyCopperVisible = enabledLayers.has('top_copper') || enabledLayers.has('bottom_copper') || [...enabledLayers].some(n => n.startsWith('in'));
    for (const comp of boardData.components) {
      const showComp = (comp.side === 'front' && enabledLayers.has('top_copper'))
                    || (comp.side === 'back' && enabledLayers.has('bottom_copper'));
      if (showComp) {
        const cnode = new PIXI.Container();
        drawComponent(cnode, comp, boardData.unitScale, boardData.padstacks);
        container.addChild(cnode);
      } else if (anyCopperVisible && comp.image) {
        // 元件被 side 过滤，但 PTH pin（有 drill）的焊盘金属在所有 copper 层显示
        drawComponentPthPinsOnly(pthPinsG, comp, boardData.unitScale, boardData.padstacks);
      }
    }
    if (pthPinsG.geometry.graphicsData.length > 0) container.addChild(pthPinsG);

    // component pin 钻孔（始终可见）
    const dg = new PIXI.Graphics();
    drawComponentDrills(dg, boardData.components, boardData.unitScale, boardData.padstacks);
    container.addChild(dg);

    // 过孔（最顶层，蓝色金属焊盘压在 pin hole 上面）
    const vg = new PIXI.Graphics();
    drawVias(vg, boardData.vias, boardData.unitScale, enabledLayers, boardData.padstacks);
    container.addChild(vg);

    return container;
  }

  function buildWireHighlight(): PIXI.Graphics {
    const g = new PIXI.Graphics();
    if (hoverHighlightWires.size === 0) return g;
    for (const idx of hoverHighlightWires) {
      const w = boardData.wires[idx];
      if (!w) continue;
      const a = toPx(w.x1, w.y1, boardData.unitScale);
      const b = toPx(w.x2, w.y2, boardData.unitScale);
      const wPx = Math.max(0.5, (w.width ?? 10) * boardData.unitScale);
      g.lineStyle(wPx * 2.5, 0xffcc33, 1);
      g.moveTo(a.x, a.y); g.lineTo(b.x, b.y);
      g.lineStyle(wPx * 4, 0xffcc33, 0.25);
      g.moveTo(a.x, a.y); g.lineTo(b.x, b.y);
    }
    return g;
  }

  function rerenderLayers() {
    if (!app || !viewport || !boardData) return;
    viewport.removeChildren();

    if (cachedBaseLayer) { cachedBaseLayer.destroy({ children: true }); cachedBaseLayer = null; }
    cachedBaseLayer = buildBaseLayer();
    viewport.addChild(cachedBaseLayer);

    if (cachedWireHighlight) { cachedWireHighlight.destroy(); cachedWireHighlight = null; }
  }

  function ensureHoverOverlay() {
    if (!viewport) return;
    if (cachedWireHighlight) { viewport.removeChild(cachedWireHighlight); cachedWireHighlight.destroy(); cachedWireHighlight = null; }
    const newHL = buildWireHighlight();
    cachedWireHighlight = newHL;
    viewport.addChild(newHL);
  }

  async function render() {
    if (!app || !viewport) return;
    viewport.removeChildren();
    clearOverlays();

    try {
      const data = await parseBoard(props.dsnText ?? '');
      boardData = data;
      enabledLayers = new Set(data.layers.map(l => l.name.toLowerCase()));

      if (data.warnings.length > 0) {
        warnBanner = showWarnBanner(wrap, data.warnings);
      }

      if (data.boundary.length === 0 && data.components.length === 0 && data.wires.length === 0 && data.vias.length === 0 && data.polys.length === 0) {
        emptyHint = showEmptyHint(wrap, '未找到可渲染的图形数据');
        return;
      }

      // Layer 切换面板（单选模式）
      if (data.layers.length > 0 || data.vias.length > 0 || data.polys.length > 0) {
        layerPanel = createLayerPanel(wrap, data.layers, (set) => {
          enabledLayers = new Set([...set].map(n => n.toLowerCase()));
          rerenderLayers();
        });
      }

      // --- 键盘快捷键 ---
      if (!(window as any).__dsnKeyHandlerRegistered) {
        (window as any).__dsnKeyHandlerRegistered = true;
        const onKey = (ev: KeyboardEvent) => {
          if (!boardData || !layerPanel) return;
          const layers = boardData.layers;
          const key = ev.key.toLowerCase();
          const target = ev.target as HTMLElement;
          if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA')) return;

          if (/^[1-9]$/.test(key)) {
            // 快捷键 1-9 = 单选该层
            const idx = parseInt(key, 10) - 1;
            if (idx < layers.length) {
              const name = layers[idx].name.toLowerCase();
              enabledLayers = new Set<string>([name]);
              syncLayerPanelRadios();
              rerenderLayers();
            }
          } else if (key === '0') {
            // 0 = 全关
            enabledLayers.clear();
            syncLayerPanelRadios(); rerenderLayers();
          } else if (key === 'a') {
            // A = 全部层
            enabledLayers = new Set(layers.map(l => l.name.toLowerCase()));
            syncLayerPanelRadios(); rerenderLayers();
          } else if (key === 'e') {
            // E = 导出 PNG
            if (app) {
              const png = app.renderer.plugins.extract.image(app.stage, 'image/png', 1);
              const a = document.createElement('a');
              a.href = png.src; a.download = 'dsn-preview.png'; a.click();
            }
          } else if (key === 'escape') {
            tooltipAPI?.hide();
            if (selectedIdx.size > 0 || selectedWireIdx.size > 0 || selectedViaIdx.size > 0) {
              selectedIdx.clear(); selectedWireIdx.clear(); selectedViaIdx.clear();
              drawSelectionOutline(); emitSelection();
            }
          }
        };
        window.addEventListener('keydown', onKey);
      }

      function syncLayerPanelRadios() {
        if (!layerPanel || !boardData) return;
        const radios = layerPanel.querySelectorAll('label input[type=radio]') as NodeListOf<HTMLInputElement>;
        const layers = boardData.layers;
        // 判断当前是"全部层"还是"单选某层"
        const allNames = layers.map(l => l.name.toLowerCase());
        const hasAll = allNames.every(n => enabledLayers.has(n));
        const single = allNames.find(n => enabledLayers.has(n) && n !== 'top_copper' && n !== 'bottom_copper')
                     || (enabledLayers.size === 1 && allNames.includes([...enabledLayers][0]!));
        radios.forEach(r => {
          if (r.value === '__all__') r.checked = hasAll;
          else r.checked = !!single && r.value.toLowerCase() === single;
        });
      }

      // 导出按钮（PNG 可用；SVG 待重构数据结构后启用）
      createExportPanel(wrap, () => {
        const png = app!.renderer.plugins.extract.image(app!.stage, 'image/png', 1);
        const a = document.createElement('a');
        a.href = png.src; a.download = 'dsn-preview.png'; a.click();
      }, () => { /* SVG 占位，待实现 */ });

      // 所有渲染层（背景+板框+铜皮+过孔+布线+器件）
      cachedBaseLayer = buildBaseLayer();
      viewport.addChild(cachedBaseLayer);

      // 自动 fit：只用板框边界，避免板外杂散对象把视图拉偏
      let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
      const accumulate = (pts: { x: number; y: number }[]) => {
        for (const p of pts) {
          const px = p.x * data.unitScale;
          const py = -p.y * data.unitScale;
          minX = Math.min(minX, px); maxX = Math.max(maxX, px);
          minY = Math.min(minY, py); maxY = Math.max(maxY, py);
        }
      };
      accumulate(data.boundary);

      if (isFinite(minX) && (maxX - minX) > 1 && (maxY - minY) > 1) {
        viewport.fit(true, maxX - minX, maxY - minY);
        viewport.moveCenter((minX + maxX) / 2, (minY + maxY) / 2);
      } else {
        viewport.fitWorld(true);
      }

      // === 状态栏 ===
      statusAPI = createStatusBar(wrap);
      statusBar = statusAPI.el;
      tooltipAPI = createHoverTooltip(wrap);
      tooltip = tooltipAPI.el;

      const initZoom = viewport.scale.x;
      statusAPI.update(initZoom, 0, 0, data.dsnUnit);

      // 鼠标事件
      const canvas = app.view as HTMLCanvasElement;
      canvas.style.cursor = 'crosshair';

      function clearHover() {
        hoverHighlightWires.clear();
        tooltipAPI?.hide();
        if (hoverOutlineRef && viewport) {
          viewport.removeChild(hoverOutlineRef);
          hoverOutlineRef.destroy();
          hoverOutlineRef = null;
        }
        ensureHoverOverlay();
      }

      let domMouseX = -1, domMouseY = -1;
      let panning = false, panStartX = 0, panStartY = 0, vpStartX = 0, vpStartY = 0;
      let lastMilX = NaN, lastMilY = NaN, lastScale = NaN;

      // 滚轮缩放（鼠标位置为中心）
      canvas.addEventListener('wheel', (e) => {
        e.preventDefault();
        if (!viewport) return;
        const rect = canvas.getBoundingClientRect();
        const mx = e.clientX - rect.left, my = e.clientY - rect.top;
        const prevScale = viewport.scale.x;
        const factor = e.deltaY > 0 ? 0.9 : 1.1;
        const newScale = Math.max(0.01, Math.min(20, prevScale * factor));
        const wp = viewport.toWorld({ x: mx, y: my });
        viewport.scale.set(newScale);
        const wp2 = viewport.toWorld({ x: mx, y: my });
        viewport.position.x += (wp2.x - wp.x) * newScale;
        viewport.position.y += (wp2.y - wp.y) * newScale;
      }, { passive: false });

      // 禁用右键菜单 + 左键选择 / 右键平移
      canvas.addEventListener('contextmenu', (e) => e.preventDefault());
      // 点击 wrap 其他地方自动隐藏右键菜单（但点击菜单项本身不隐藏，由菜单项自己处理）
      wrap.addEventListener('pointerdown', (e) => {
        if (e.button === 0 || e.button === 2) {
          if (contextMenu && contextMenu.contains(e.target as Node)) return;  // 在菜单项上 → 不拦截
          hideContextMenu();
        }
      });

      // 屏幕坐标 → mil 坐标
      const toMil = (clientX: number, clientY: number) => {
        if (!viewport || !boardData) return { x: 0, y: 0 };
        const rect = canvas.getBoundingClientRect();
        const wp = viewport.toWorld({ x: clientX - rect.left, y: clientY - rect.top });
        return { x: wp.x / boardData.unitScale, y: -wp.y / boardData.unitScale };
      };

      // 命中元件（bbox 粗筛 + 精确 bbox + 层过滤）
      const hitComp = (milX: number, milY: number): number => {
        const bboxes = boardData!.compBBoxes;
        for (let i = 0; i < bboxes.length; i++) {
          const b = bboxes[i];
          if (milX >= b.wx1 && milX <= b.wx2 && milY >= b.wy1 && milY <= b.wy2) {
            const c = boardData!.components[i];
            // 层过滤：front 元件需 top_copper 可见，back 元件需 bottom_copper 可见
            if (c.side === 'front' && !enabledLayers.has('top_copper')) continue;
            if (c.side === 'back' && !enabledLayers.has('bottom_copper')) continue;
            return i;
          }
        }
        return -1;
      };

      // 命中过孔（bbox 粗筛 + 中心距离精确 + 层过滤）
      const VIA_R = 25;
      const hitVia = (milX: number, milY: number): number => {
        const bboxes = boardData!.viaBBoxes;
        for (let i = 0; i < bboxes.length; i++) {
          const b = bboxes[i];
          if (milX >= b.wx1 && milX <= b.wx2 && milY >= b.wy1 && milY <= b.wy2) {
            const v = boardData!.vias[i];
            const dx = milX - v.x, dy = milY - v.y;
            if (dx * dx + dy * dy <= VIA_R * VIA_R) {
              // 层过滤：via 跨多层，只要起止层任一可见即命中
              const s = (v.startLayer || '').toLowerCase();
              const e = (v.endLayer || '').toLowerCase();
              if (!s && !e) return i;
              if (s && enabledLayers.has(s)) return i;
              if (e && enabledLayers.has(e)) return i;
            }
          }
        }
        return -1;
      };

      // 命中走线（bbox 粗筛 + 点到线段距离精确 + 层过滤）
      const hitWire = (milX: number, milY: number): number => {
        const bboxes = boardData!.wireBBoxes;
        for (let i = 0; i < bboxes.length; i++) {
          const b = bboxes[i];
          if (milX >= b.wx1 && milX <= b.wx2 && milY >= b.wy1 && milY <= b.wy2) {
            const w = boardData!.wires[i];
            // 层过滤
            if (w.layer && !enabledLayers.has(normalizeLayerName(w.layer))) continue;
            const tol = (w.width ?? 10) / 2 + 10;
            if (pointToSegDist(milX, milY, w.x1, w.y1, w.x2, w.y2) <= tol) return i;
          }
        }
        return -1;
      };

      // 点到线段距离（mil 单位）
      function pointToSegDist(px: number, py: number, x1: number, y1: number, x2: number, y2: number): number {
        const dx = x2 - x1, dy = y2 - y1;
        const len2 = dx * dx + dy * dy;
        if (len2 < 1e-10) {
          const ex = px - x1, ey = py - y1; return Math.sqrt(ex * ex + ey * ey);
        }
        let t = ((px - x1) * dx + (py - y1) * dy) / len2;
        t = Math.max(0, Math.min(1, t));
        const fx = x1 + t * dx - px, fy = y1 + t * dy - py;
        return Math.sqrt(fx * fx + fy * fy);
      }

      // pointerdown 统一分发
      let downMil = { x: 0, y: 0 };
      canvas.addEventListener('pointerdown', (e) => {
        if (!viewport || !boardData) return;
        const mil = toMil(e.clientX, e.clientY);
        downMil = mil;

        if (e.button === 2) {
          // 右键平移 / 单击菜单（靠移动距离区分）
          rightDownX = e.clientX; rightDownY = e.clientY;
          panning = false;  // 先不开启，等 move 距离够了再开
          panStartX = e.clientX; panStartY = e.clientY;
          vpStartX = viewport.position.x; vpStartY = viewport.position.y;
          canvas.setPointerCapture(e.pointerId);
          canvas.style.cursor = 'crosshair';  // 默认手型，移动够了再变 grabbing
          hideContextMenu();
        } else if (e.button === 0) {
          // 左键：单击 or 框选（先不立即选中，等 move 距离判断）
          isSelecting = true;
          selectStartMil = mil;
          canvas.setPointerCapture(e.pointerId);
        }
      });

      canvas.addEventListener('pointermove', (e) => {
        const rect = canvas.getBoundingClientRect();
        domMouseX = e.clientX - rect.left;
        domMouseY = e.clientY - rect.top;

        if (!viewport || !boardData) return;

        if (panning) {
          viewport.position.x = vpStartX + (e.clientX - panStartX);
          viewport.position.y = vpStartY + (e.clientY - panStartY);
          return;
        }

        // 右键：移动够远才激活拖拽（否则是单击）
        if (e.buttons === 2 && !panning) {
          const dr = Math.hypot(e.clientX - rightDownX, e.clientY - rightDownY);
          if (dr > RIGHT_CLICK_THRESHOLD) {
            panning = true;
            canvas.style.cursor = 'grabbing';
          }
          return;
        }

        if (isSelecting) {
          const curMil = toMil(e.clientX, e.clientY);
          const dx = Math.abs(curMil.x - selectStartMil.x);
          const dy = Math.abs(curMil.y - selectStartMil.y);

          // 拖动距离 > 50 mil 才认为是框选（不是单击）
          if (selectBox || (dx > 50 || dy > 50)) {
            // 画/更新虚线矩形
            const s = boardData.unitScale;
            const x1 = Math.min(selectStartMil.x, curMil.x) * s;
            const y1 = -Math.max(selectStartMil.y, curMil.y) * s;  // mil Y 翻转
            const w = Math.abs(curMil.x - selectStartMil.x) * s;
            const h = Math.abs(curMil.y - selectStartMil.y) * s;
            if (!selectBox) {
              selectBox = new PIXI.Graphics();
              viewport.addChild(selectBox);
            }
            selectBox.clear();
            selectBox.lineStyle(1.5, 0xffffff, 0.8);
            selectBox.beginFill(0xffffff, 0.08);
            selectBox.drawRect(x1, y1, w, h);
            selectBox.endFill();
          }
        }
      });

      canvas.addEventListener('pointerup', (e) => {
        if (panning) { panning = false; canvas.style.cursor = 'crosshair'; return; }
        // 右键单击 → 弹菜单
        if (e.button === 2) {
          const dr = Math.hypot(e.clientX - rightDownX, e.clientY - rightDownY);
          if (dr <= RIGHT_CLICK_THRESHOLD) showContextMenu(e.clientX, e.clientY);
          return;
        }
        if (!isSelecting) return;
        isSelecting = false;

        if (!viewport || !boardData) { selectBox = null; return; }

        const curMil = toMil(e.clientX, e.clientY);
        const dx = Math.abs(curMil.x - selectStartMil.x);
        const dy = Math.abs(curMil.y - selectStartMil.y);
        const SHIFT = e.shiftKey;

        if (selectBox) {
          // 框选模式：comp + wire + via（对齐 KiCad 默认 Selection Filter 全选）
          selectBox.destroy(); selectBox = null;
          const wx1 = Math.min(selectStartMil.x, curMil.x);
          const wx2 = Math.max(selectStartMil.x, curMil.x);
          const wy1 = Math.min(selectStartMil.y, curMil.y);
          const wy2 = Math.max(selectStartMil.y, curMil.y);

          const compHits: number[] = [];
          for (let i = 0; i < boardData.compBBoxes.length; i++) {
            const b = boardData.compBBoxes[i];
            if (!(b.wx2 >= wx1 && b.wx1 <= wx2 && b.wy2 >= wy1 && b.wy1 <= wy2)) continue;
            const c = boardData.components[i];
            if (c.side === 'front' && !enabledLayers.has('top_copper')) continue;
            if (c.side === 'back' && !enabledLayers.has('bottom_copper')) continue;
            compHits.push(i);
          }
          const wireHits: number[] = [];
          const selRect = { wx1, wx2, wy1, wy2 };
          for (let i = 0; i < boardData.wires.length; i++) {
            const w = boardData.wires[i];
            if (w.layer && !enabledLayers.has(normalizeLayerName(w.layer))) continue;
            if (segmentIntersectsRect(w.x1, w.y1, w.x2, w.y2, selRect)) wireHits.push(i);
          }
          const viaHits: number[] = [];
          for (let i = 0; i < boardData.viaBBoxes.length; i++) {
            const b = boardData.viaBBoxes[i];
            if (!(b.wx2 >= wx1 && b.wx1 <= wx2 && b.wy2 >= wy1 && b.wy1 <= wy2)) continue;
            const v = boardData.vias[i];
            const s = (v.startLayer || '').toLowerCase();
            const e = (v.endLayer || '').toLowerCase();
            if (s && !enabledLayers.has(s) && e && !enabledLayers.has(e)) continue;
            viaHits.push(i);
          }

          if (!SHIFT) { selectedIdx.clear(); selectedWireIdx.clear(); selectedViaIdx.clear(); }
          for (const i of compHits) selectedIdx.add(i);
          for (const i of wireHits) selectedWireIdx.add(i);
          for (const i of viaHits) selectedViaIdx.add(i);
        } else if (dx <= 50 && dy <= 50) {
          // 单击模式（KiCad 风格优先级：comp > wire > via）
          let hitType: 'comp' | 'wire' | 'via' | null = null;
          let hitIdx = -1;

          const hc = hitComp(downMil.x, downMil.y);
          if (hc >= 0) { hitType = 'comp'; hitIdx = hc; }
          else {
            const hw = hitWire(downMil.x, downMil.y);
            if (hw >= 0) { hitType = 'wire'; hitIdx = hw; }
            else {
              const hv = hitVia(downMil.x, downMil.y);
              if (hv >= 0) { hitType = 'via'; hitIdx = hv; }
            }
          }

          if (hitType && hitIdx >= 0) {
            if (SHIFT) {
              // 追加/取消
              if (hitType === 'comp') {
                if (selectedIdx.has(hitIdx)) selectedIdx.delete(hitIdx); else selectedIdx.add(hitIdx);
              } else if (hitType === 'wire') {
                if (selectedWireIdx.has(hitIdx)) selectedWireIdx.delete(hitIdx); else selectedWireIdx.add(hitIdx);
              } else {
                if (selectedViaIdx.has(hitIdx)) selectedViaIdx.delete(hitIdx); else selectedViaIdx.add(hitIdx);
              }
            } else {
              selectedIdx.clear(); selectedWireIdx.clear(); selectedViaIdx.clear();
              if (hitType === 'comp') selectedIdx.add(hitIdx);
              else if (hitType === 'wire') selectedWireIdx.add(hitIdx);
              else selectedViaIdx.add(hitIdx);
            }
          } else {
            // 点空白 → 全清
            if (!SHIFT) { selectedIdx.clear(); selectedWireIdx.clear(); selectedViaIdx.clear(); }
          }
        }

        drawSelectionOutline();
        emitSelection();
      });

      canvas.addEventListener('pointercancel', () => {
        panning = false;
        if (selectBox) { selectBox.destroy(); selectBox = null; }
        isSelecting = false;
        canvas.style.cursor = 'crosshair';
      });
      canvas.addEventListener('mouseleave', () => {});

      app.ticker.add(() => {
        if (!viewport || !boardData || !statusAPI) return;
        if (domMouseX < 0 || panning || isSelecting) return;

        const wp = viewport.toWorld({ x: domMouseX, y: domMouseY });
        const milX = wp.x / boardData.unitScale;
        const milY = -wp.y / boardData.unitScale;
        const curScale = viewport.scale.x;

        if (milX !== lastMilX || milY !== lastMilY || curScale !== lastScale) {
          lastMilX = milX; lastMilY = milY; lastScale = curScale;
          statusAPI.update(curScale, milX, milY, boardData.dsnUnit);
        }

        // hover 高亮暂不启用（后续点击高亮 + net 高亮替代）
      });
    } catch (err) {
      console.error('[dsn-preview] render error', err);
      emptyHint = showEmptyHint(wrap, `渲染异常：${(err as Error).message || String(err)}`);
    }
  }

  initPixi();

  resizeObs = new ResizeObserver(() => {
    if (!app || !viewport) return;
    const w = wrap.clientWidth || 1;
    const h = wrap.clientHeight || 1;
    app.renderer.resize(w, h);
    viewport.resize(w, h);
    // 窗口变化时也重新 fit
    if (boardData && isFinite(boardData.boundary?.[0]?.x)) {
      let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
      for (const p of boardData.boundary) {
        const px = p.x * boardData.unitScale;
        const py = -p.y * boardData.unitScale;
        minX = Math.min(minX, px); maxX = Math.max(maxX, px);
        minY = Math.min(minY, py); maxY = Math.max(maxY, py);
      }
      if (isFinite(minX) && (maxX - minX) > 1 && (maxY - minY) > 1) {
        viewport.fit(true, maxX - minX, maxY - minY);
        viewport.moveCenter((minX + maxX) / 2, (minY + maxY) / 2);
      }
    }
  });
  resizeObs.observe(wrap);

  render();

  // 对外 API：供外部插件（如 dsh-tool-ecad-selection）调用
  (wrap as any).destroy = destroy;

  (wrap as any).getSelection = () => (wrap as any).__selection;

  (wrap as any).setSelection = (sel: { indices?: number[]; wireIndices?: number[]; viaIndices?: number[] }) => {
    if (!boardData) return;
    selectedIdx.clear();
    selectedWireIdx.clear();
    selectedViaIdx.clear();
    for (const i of sel.indices ?? []) selectedIdx.add(i);
    for (const i of sel.wireIndices ?? []) selectedWireIdx.add(i);
    for (const i of sel.viaIndices ?? []) selectedViaIdx.add(i);
    drawSelectionOutline();
    // 注意：setSelection 不触发 onSelectionChange，避免外部→自己→外部的回环
    const indices = [...selectedIdx];
    const refs = indices.map(i => boardData.components[i]?.refdes).filter(Boolean) as string[];
    const components = indices.map(i => boardData.components[i]).filter(Boolean);
    (wrap as any).__selection = { indices, refs, components, wireIndices: [...selectedWireIdx], viaIndices: [...selectedViaIdx] };
  };

  (wrap as any).clearSelection = () => (wrap as any).setSelection({});

  return wrap;
}

// ---- DSH 浏览器端插件入口 ----
// DSH 宿主通过 ctx 传入挂载点和上下文
export function apply(ctx: {
  container?: HTMLElement | string;
  dsnText?: string;
  onSelectionChange?: (sel: SelectionData) => void;
  // 预留：DSH 插件框架可能传入的其他字段
  [key: string]: any;
}) {
  const container = typeof ctx.container === 'string'
    ? document.querySelector(ctx.container) ?? document.getElementById(ctx.container)
    : ctx.container ?? document.getElementById('app');
  if (!container) {
    console.error('[dsn-preview] no container found');
    return null;
  }
  const wrap = DsnPreview({ dsnText: ctx.dsnText ?? '', onSelectionChange: ctx.onSelectionChange });
  container.appendChild(wrap);

  // 把实例 API 同时挂到 ctx 上，宿主可通过 ctx.getDsnSelection() / ctx.setDsnSelection() / ctx.destroyDsn() 使用
  // 全部带 Dsn 前缀，避免与其他 DSH 插件 ctx API 命名冲突
  (ctx as any).getDsnSelection = () => (wrap as any).getSelection();
  (ctx as any).setDsnSelection = (sel: any) => (wrap as any).setSelection(sel);
  (ctx as any).clearDsnSelection = () => (wrap as any).clearSelection();
  (ctx as any).destroyDsn = () => (wrap as any).destroy();

  return wrap;
}

// ---- Standalone 启动入口（供 host.js 独立预览页面使用）----
// 不挂 window，由 HTML 页面直接调用
export function mount(opts: { dsnText: string; container?: string | HTMLElement }) {
  return apply({ container: opts.container, dsnText: opts.dsnText });
}

// ---- DSH ModuleLoader 自动注册 ----
// 当运行在 DSH 宿主内时（有 window.__ModuleLoader__），自动把 apply/mount 注册进去
// 独立预览页面没有 ModuleLoader，跳过（靠 IIFE globalName DSN_PREVIEW.mount 启动）
try {
  if (typeof window !== 'undefined' && (window as any).__ModuleLoader__ && typeof (window as any).__ModuleLoader__.load === 'function') {
    (window as any).__ModuleLoader__.load({
      id: '@huaqiu/dsh-dsn-preview',
      factory: () => ({ apply, mount, default: DsnPreview }),
    });
  }
} catch { /* ModuleLoader 不存在，忽略 */ }

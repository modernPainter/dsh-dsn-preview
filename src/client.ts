import * as PIXI from 'pixi.js';
import { Viewport } from 'pixi-viewport';
import { parseSpectraDsn } from 'dsnts';

// ---- 极简 S-expr 兜底解析（dsnts 失败时使用）----
// 只提取我们关心的 unit / boundary path / place（component 位置）
function tokenizeSexpr(text: string): string[] {
  const tokens: string[] = [];
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (c === '(' || c === ')') { tokens.push(c); i++; continue; }
    if (c === '"') {
      let j = i + 1; let buf = '"';
      while (j < text.length && text[j] !== '"') { buf += text[j++]; }
      if (j < text.length) { buf += '"'; j++; }
      tokens.push(buf); i = j; continue;
    }
    if (c === ';' || c === '\n' || c === '\r') { i++; continue; }
    if (c === ' ' || c === '\t') { i++; continue; }
    let j = i; let buf = '';
    while (j < text.length && !'() \t\n\r'.includes(text[j])) { buf += text[j++]; }
    if (buf) tokens.push(buf);
    i = j;
  }
  return tokens;
}

function findChildrenByToken(tokens: string[], target: string, fromIdx = 0): number[][] {
  // 扫描所有 (target ...) 的起始位置，返回 [startIdx, endIdx] 对
  const results: number[][] = [];
  for (let i = fromIdx; i < tokens.length; i++) {
    if (tokens[i] === '(' && tokens[i + 1] === target) {
      // 匹配到对应的 ')'
      let depth = 1; let j = i + 2;
      while (j < tokens.length && depth > 0) {
        if (tokens[j] === '(') depth++;
        else if (tokens[j] === ')') depth--;
        if (depth > 0) j++;
      }
      results.push([i, j]);
    }
  }
  return results;
}

function extractWrappingToken(tokens: string[], name: string): string[] {
  const res = findChildrenByToken(tokens, name);
  if (res.length === 0) return [];
  const [s, e] = res[0];
  // 去掉首尾的 (name 和 )
  return tokens.slice(s + 2, e);
}

// ---- 类型 ----
interface FootprintShape {
  outlinePoints: { x: number; y: number }[][];
  pins: { x: number; y: number; padstackId?: string; pinId?: string }[];
}
interface ComponentInstance {
  refdes: string;
  x: number; y: number;
  side: 'front' | 'back';
  rotation: number;
  image: FootprintShape | null;
}
interface BoardData {
  boundary: { x: number; y: number }[];
  components: ComponentInstance[];
  wires: { x1: number; y1: number; x2: number; y2: number; layer?: string; width?: number }[];
  dsnUnit: string;
  unitScale: number;
  warnings: string[];
}

// ---- 单位换算 ----
const UNIT_TO_MIL: Record<string, number> = {
  mil: 1, mm: 1000 / 25.4, 'in': 1000, inch: 1000, cm: 1000 / 2.54, m: 1000000 / 25.4,
};
const RENDER_SCALE = 2;
function getUnitToPx(unit: string | undefined): number {
  const u = (unit || 'mil').toLowerCase().replace(/s$/, '');
  return (UNIT_TO_MIL[u] ?? UNIT_TO_MIL.mil) * RENDER_SCALE;
}
function parseNumber(v: unknown): number { const n = Number(v); return Number.isFinite(n) ? n : 0; }

// ---- 主解析 ----
async function parseBoard(dsnText: string): Promise<BoardData> {
  const warnings: string[] = [];

  // 1. 尝试 dsnts 结构化解析
  let root: any = null;
  let dsntsOk = false;
  try {
    root = parseSpectraDsn(dsnText);
    dsntsOk = true;
  } catch (e: any) {
    warnings.push(`dsnts 解析失败（${e.message}），使用文本兜底解析`);
  }

  // ---- 两种路径 ----
  const boundary: { x: number; y: number }[] = [];
  const components: ComponentInstance[] = [];
  const wires: BoardData['wires'] = [];
  let unit: string | undefined;

  if (dsntsOk && root) {
    // dsnts 路径
    unit = root.unit as string | undefined;
    const structure = root.structure;
    const placement = root.placement;
    const library = root.library;
    const wiring = root.wiring;

    if (!structure) warnings.push('缺少 structure section（板框/层定义）');
    if (!placement) warnings.push('缺少 placement section（器件贴装位置）');
    if (!library) warnings.push('缺少 library section（器件封装/焊盘）');
    if (!wiring) { /* wiring 本来就是可选的，不警告 */ }

    // boundary
    if (structure?.boundary) {
      const pts = extractBoundaryPointsFromDsnts(structure.boundary);
      if (pts.length >= 2) boundary.push(...pts);
    }

    // library image → 构建 imageId → FootprintShape 映射
    const imageMap = new Map<string, FootprintShape>();
    const images: any[] = library?.images ?? [];
    for (const img of images) {
      const id: string = img.imageId ?? '';
      if (!id) continue;
      const shape: FootprintShape = { outlinePoints: [], pins: [] };
      for (const p of (img.pins ?? [])) {
        shape.pins.push({ x: p.x ?? 0, y: p.y ?? 0, padstackId: p.padstackId, pinId: p.pinId });
      }
      for (const o of (img.outlines ?? [])) {
        const paths = extractPathsFromChildrenDsnts(o.otherChildren);
        for (const path of paths) shape.outlinePoints.push(path);
      }
      imageMap.set(id, shape);
    }

    // placement components
    const comps: any[] = placement?.components ?? [];
    for (const comp of comps) {
      const imageId: string = comp.imageId ?? '';
      const places: any[] = comp.places ?? [];
      for (const place of places) {
        const refdes: string = place.componentRef ?? imageId ?? '';
        if (!refdes) continue;
        components.push({
          refdes,
          x: place.x ?? 0,
          y: place.y ?? 0,
          side: (place.side as 'front' | 'back') ?? 'front',
          rotation: place.rotation ?? 0,
          image: imageMap.get(imageId) ?? null,
        });
      }
    }

    // wiring
    const ws: any[] = wiring?.wires ?? [];
    for (const w of ws) {
      const layer = w.layer as string | undefined;
      const width = w.width as number | undefined;
      const paths = w.paths;
      if (!Array.isArray(paths)) continue;
      for (const p of paths) {
        const coords: number[] = p.coordinates ?? [];
        for (let i = 0; i + 3 < coords.length; i += 2) {
          wires.push({
            x1: coords[i], y1: coords[i + 1],
            x2: coords[i + 2], y2: coords[i + 3],
            layer, width,
          });
        }
      }
    }
  } else {
    // 兜底：手写 S-expr tokenizer
    const tokens = tokenizeSexpr(dsnText);
    // unit
    const unitTokens = extractWrappingToken(tokens, 'unit');
    if (unitTokens.length > 0) unit = String(unitTokens[0]).replace(/"/g, '');

    // boundary path
    const bdRes = findChildrenByToken(tokens, 'boundary');
    if (bdRes.length > 0) {
      const [, bdEnd] = bdRes[0];
      const pathsInBoundary = findChildrenByToken(tokens, 'path', bdRes[0][0]);
      for (const [ps, pe] of pathsInBoundary) {
        const body = tokens.slice(ps + 2, pe);
        // 跳过 layer + width（前两个非坐标 token），再从第一个数字开始读偶数序列
        let startIdx = 0;
        // path 的格式：(path <layer> <width> <x1> <y1> ...)
        // layer 是非数字字符串，width 是数字
        if (body.length >= 2 && !Number.isNaN(parseNumber(body[1]))) {
          startIdx = 2; // 跳过 layer + width
        } else if (body.length >= 1 && body[0].startsWith('"')) {
          startIdx = 1;
        }
        const coords: { x: number; y: number }[] = [];
        for (let i = startIdx; i + 1 < body.length; i += 2) {
          const x = parseNumber(body[i]); const y = parseNumber(body[i + 1]);
          if (Number.isFinite(x) && Number.isFinite(y)) coords.push({ x, y });
          else break;
        }
        if (coords.length >= 2 && coords.length % 2 === 0 && boundary.length === 0) {
          boundary.push(...coords);
        }
        break; // 只用第一个 boundary path
      }
    }

    // placement → component → places
    const placeRes = findChildrenByToken(tokens, 'placement');
    if (placeRes.length > 0) {
      const [ps, pe] = placeRes[0];
      const compRes = findChildrenByToken(tokens, 'component', ps);
      for (const [cs, ce] of compRes) {
        // 只在这个 component 的范围内扫
        if (ce > pe) break;
        const compBody = tokens.slice(cs + 2, ce);
        if (compBody.length === 0) continue;
        const imageId = String(compBody[0]).replace(/"/g, '');
        // 找内部的 (place ...)
        const innerPlaces = findChildrenByToken(tokens, 'place', cs).filter(([s]) => s < ce);
        for (const [pls, ple] of innerPlaces) {
          const placeBody = tokens.slice(pls + 2, ple);
          // place 格式: (place <refdes> <x> <y> <side> <rotation>)
          // 也可能是 (place "U1" 200 300 front 0)
          if (placeBody.length < 3) continue;
          const refdes = String(placeBody[0]).replace(/"/g, '');
          const x = parseNumber(placeBody[1]);
          const y = parseNumber(placeBody[2]);
          const side: 'front' | 'back' = String(placeBody[3] ?? 'front').replace(/"/g, '') as any;
          const rotation = parseNumber(placeBody[4]);
          components.push({
            refdes: refdes || imageId,
            x, y, side, rotation, image: null,
          });
        }
      }
    }
  }

  const scale = getUnitToPx(unit);

  // 空状态检测
  if (components.length === 0 && boundary.length === 0 && wires.length === 0) {
    warnings.push('文件中未识别到任何有效图形数据');
  }

  return { boundary, components, wires, dsnUnit: unit ?? 'mil', unitScale: scale, warnings };
}

function extractBoundaryPointsFromDsnts(bd: any): { x: number; y: number }[] {
  // boundary.paths / boundary.rects / otherChildren
  const all: { x: number; y: number }[][] = [];
  for (const p of bd.paths ?? []) {
    if (Array.isArray(p.coordinates) && p.coordinates.length >= 4 && p.coordinates.length % 2 === 0) {
      const pts: { x: number; y: number }[] = [];
      for (let i = 0; i < p.coordinates.length; i += 2) {
        pts.push({ x: Number(p.coordinates[i]), y: Number(p.coordinates[i + 1]) });
      }
      all.push(pts);
    }
  }
  for (const r of bd.rects ?? []) {
    if (r.x1 !== undefined && r.y1 !== undefined && r.x2 !== undefined && r.y2 !== undefined) {
      all.push([
        { x: Number(r.x1), y: Number(r.y1) },
        { x: Number(r.x2), y: Number(r.y1) },
        { x: Number(r.x2), y: Number(r.y2) },
        { x: Number(r.x1), y: Number(r.y2) },
      ]);
    }
  }
  if (all.length === 0) {
    const others = extractPathsFromChildrenDsnts(bd.otherChildren);
    for (const o of others) all.push(o);
  }
  return all[0] ?? [];
}

function extractPathsFromChildrenDsnts(children: any): { x: number; y: number }[][] {
  const result: { x: number; y: number }[][] = [];
  if (!Array.isArray(children)) return result;
  for (const c of children) {
    if (!c || typeof c !== 'object') continue;
    // path
    if (Array.isArray(c.coordinates) && c.coordinates.length >= 4 && c.coordinates.length % 2 === 0) {
      const pts: { x: number; y: number }[] = [];
      for (let i = 0; i < c.coordinates.length; i += 2) {
        pts.push({ x: Number(c.coordinates[i]), y: Number(c.coordinates[i + 1]) });
      }
      if (pts.length >= 2) result.push(pts);
      continue;
    }
    // rect
    if (c.x1 !== undefined && c.x2 !== undefined) {
      result.push([
        { x: Number(c.x1), y: Number(c.y1) },
        { x: Number(c.x2), y: Number(c.y1) },
        { x: Number(c.x2), y: Number(c.y2) },
        { x: Number(c.x1), y: Number(c.y2) },
      ]);
      continue;
    }
    // 递归
    const inner = c.getChildren ? c.getChildren() : (c.children ?? null);
    if (Array.isArray(inner)) {
      for (const sub of extractPathsFromChildrenDsnts(inner)) result.push(sub);
    }
  }
  return result;
}

// ---- 渲染 ----
function toPx(x: number, y: number, scale: number): { x: number; y: number } {
  return { x: x * scale, y: -y * scale };
}

function drawBoard(g: PIXI.Graphics, data: BoardData): void {
  const s = data.unitScale;
  g.beginFill(0x1b2a3a, 1);
  if (data.boundary.length >= 2) {
    g.lineStyle(1.5, 0x42a5f5, 1);
    const first = toPx(data.boundary[0].x, data.boundary[0].y, s);
    g.moveTo(first.x, first.y);
    for (let i = 1; i < data.boundary.length; i++) {
      const p = toPx(data.boundary[i].x, data.boundary[i].y, s);
      g.lineTo(p.x, p.y);
    }
    g.closePath();
  } else {
    // 无板框 → 画一个占位背景（不 fill 整个世界，让 user 看到"缺失"）
    g.beginHole();
    g.moveTo(-5000, -5000);
    g.lineTo(5000, -5000);
    g.lineTo(5000, 5000);
    g.lineTo(-5000, 5000);
    g.closePath();
    g.endHole();
    return;
  }
  g.endFill();
}

function drawWires(g: PIXI.Graphics, wires: BoardData['wires'], scale: number): void {
  const layerColors: Record<string, number> = {
    'F.Cu': 0xff6b6b, 'B.Cu': 0xff6b6b,
    'In1.Cu': 0xffd93d, 'In2.Cu': 0xffd93d,
    'In3.Cu': 0xffd93d, 'In4.Cu': 0xffd93d,
    'F.Mask': 0x666666, 'B.Mask': 0x666666,
  };
  for (const w of wires) {
    const color = layerColors[w.layer ?? ''] ?? 0xaaaaaa;
    const wPx = Math.max(0.5, (w.width ?? 10) * scale);
    g.lineStyle(wPx, color, 0.8);
    const a = toPx(w.x1, w.y1, scale);
    const b = toPx(w.x2, w.y2, scale);
    g.moveTo(a.x, a.y);
    g.lineTo(b.x, b.y);
  }
}

function drawComponent(container: PIXI.Container, comp: ComponentInstance, scale: number): void {
  const cx = comp.x * scale;
  const cy = -comp.y * scale;
  const radians = (-comp.rotation * Math.PI) / 180;
  const isBack = comp.side === 'back';
  const bodyColor = isBack ? 0x5b9bd5 : 0x81c784;

  const node = new PIXI.Container();
  node.position.set(cx, cy);
  node.rotation = radians;

  const g = new PIXI.Graphics();
  const defaultBox = 40; // mil
  let halfW = defaultBox, halfH = defaultBox;

  if (comp.image) {
    // 有 image → 从 pins/outline 估算尺寸
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    const pts: { x: number; y: number }[] = [];
    for (const path of comp.image.outlinePoints) for (const p of path) pts.push(p);
    for (const p of comp.image.pins) pts.push(p);
    if (pts.length >= 2) {
      for (const p of pts) {
        minX = Math.min(minX, p.x); maxX = Math.max(maxX, p.x);
        minY = Math.min(minY, p.y); maxY = Math.max(maxY, p.y);
      }
      halfW = (maxX - minX) / 2; halfH = (maxY - minY) / 2;
    }
    halfW = Math.max(halfW, defaultBox / 2); halfH = Math.max(halfH, defaultBox / 2);
  }

  // body box
  const wPx = halfW * 2 * scale;
  const hPx = halfH * 2 * scale;
  g.beginFill(bodyColor, comp.image ? 0.6 : 0.35); // 没 image 的话透明度低一点表示占位
  g.lineStyle(comp.image ? 1 : 1.5, bodyColor, 1);
  g.drawRect(-halfW * scale, -halfH * scale, wPx, hPx);
  g.endFill();

  // 对齐标记（组件有 image 时的 pin 点）
  if (comp.image) {
    for (const pin of comp.image.pins) {
      const px = pin.x * scale;
      const py = -pin.y * scale;
      g.beginFill(0xffeb99, 1);
      g.drawCircle(px, py, 2);
      g.endFill();
    }
  } else {
    // 没 image → 画一个小点标记中心方向
    g.beginFill(0xffffff, 0.6);
    g.drawCircle(0, 0, 1.5);
    g.endFill();
  }

  node.addChild(g);

  // refdes 标签
  const text = new PIXI.Text(comp.refdes || '?', {
    fill: isBack ? 0xb3d4ff : 0xd6ffd6,
    fontSize: 10,
    fontFamily: 'monospace',
  });
  text.anchor.set(0.5);
  node.addChild(text);

  container.addChild(node);
}

// ---- 警告横幅 ----
function showWarnBanner(wrap: HTMLElement, warnings: string[]): HTMLDivElement {
  const banner = document.createElement('div');
  banner.style.cssText = `
    position:absolute;top:8px;left:50%;transform:translateX(-50%);
    max-width:90%;padding:6px 12px;border-radius:6px;
    background:rgba(255,180,60,0.15);border:1px solid rgba(255,180,60,0.5);
    color:#ffc87a;font-size:12px;font-family:monospace;line-height:1.5;
    z-index:20;pointer-events:auto;cursor:default;white-space:pre-wrap;
    backdrop-filter: blur(4px);
  `;
  banner.textContent = '⚠ ' + warnings.join('\n⚠ ');
  wrap.appendChild(banner);
  // 8 秒后自动消失
  setTimeout(() => { banner.remove(); }, 8000);
  return banner;
}

function showEmptyHint(wrap: HTMLElement, text: string): HTMLDivElement {
  const box = document.createElement('div');
  box.style.cssText = `
    position:absolute;inset:0;display:flex;align-items:center;justify-content:center;
    flex-direction:column;gap:8px;color:#888;font-family:monospace;font-size:14px;
    padding:32px;box-sizing:border-box;text-align:center;z-index:10;
  `;
  box.innerHTML = `
    <div style="font-size:40px;">📄</div>
    <div>${text}</div>
    <div style="font-size:12px;color:#555;">支持 .dsn 文件（Specctra DSN 格式）</div>
  `;
  wrap.appendChild(box);
  return box;
}

// ---- 组件入口 ----
export default function DsnPreview(props: { dsnText: string }) {
  const wrap = document.createElement('div');
  wrap.style.cssText = 'width:100%;height:100%;overflow:hidden;background:#1e1e1e;position:relative;';

  let app: PIXI.Application | null = null;
  let viewport: Viewport | null = null;
  let resizeObs: ResizeObserver | null = null;
  let warnBanner: HTMLDivElement | null = null;
  let emptyHint: HTMLDivElement | null = null;

  function clearOverlays() {
    warnBanner?.remove(); warnBanner = null;
    emptyHint?.remove(); emptyHint = null;
  }

  function destroy() {
    clearOverlays();
    if (resizeObs) { resizeObs.disconnect(); resizeObs = null; }
    if (app) { app.destroy(true); app = null; }
    viewport = null;
  }

  function initPixi() {
    if (app) return;
    const w = wrap.clientWidth || 800;
    const h = wrap.clientHeight || 600;

    app = new PIXI.Application({
      width: w, height: h,
      background: 0x1e1e1e,
      antialias: true,
      resolution: window.devicePixelRatio || 1,
      autoDensity: true,
    });
    app.view.style.width = '100%';
    app.view.style.height = '100%';
    wrap.appendChild(app.view as HTMLCanvasElement);

    viewport = new Viewport({
      screenWidth: w, screenHeight: h,
      worldWidth: null, worldHeight: null,
      events: app.renderer.events,
    });
    app.stage.addChild(viewport);

    viewport.drag({ mouseButtons: 'left' })
      .wheel({ percent: 0.1 })
      .decelerate()
      .pinch();
  }

  async function render() {
    if (!app || !viewport) return;
    viewport.removeChildren();
    clearOverlays();

    try {
      const data = await parseBoard(props.dsnText ?? '');

      if (data.warnings.length > 0) {
        warnBanner = showWarnBanner(wrap, data.warnings);
      }

      // 空状态
      if (data.boundary.length === 0 && data.components.length === 0 && data.wires.length === 0) {
        emptyHint = showEmptyHint(wrap, '未找到可渲染的图形数据');
        return;
      }

      const boardLayer = new PIXI.Container();
      const wiresLayer = new PIXI.Container();
      const compLayer = new PIXI.Container();

      const bg = new PIXI.Graphics();
      bg.beginFill(0x1e1e1e, 1);
      bg.drawRect(-50000, -50000, 100000, 100000);
      bg.endFill();
      boardLayer.addChild(bg);

      const bd = new PIXI.Graphics();
      drawBoard(bd, data);
      boardLayer.addChild(bd);

      if (data.wires.length > 0) {
        const wg = new PIXI.Graphics();
        drawWires(wg, data.wires, data.unitScale);
        wiresLayer.addChild(wg);
      }

      for (const comp of data.components) {
        drawComponent(compLayer, comp, data.unitScale);
      }

      viewport.addChild(boardLayer);
      viewport.addChild(wiresLayer);
      viewport.addChild(compLayer);

      // 自动 fit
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
      accumulate(data.components.map(c => ({ x: c.x, y: c.y })));

      if (isFinite(minX) && (maxX - minX) > 1 && (maxY - minY) > 1) {
        viewport.fit(true, maxX - minX, maxY - minY);
        viewport.moveCenter((minX + maxX) / 2, (minY + maxY) / 2);
      } else {
        viewport.fitWorld(true);
      }
    } catch (err) {
      console.error('[dsn-preview] render error', err);
      emptyHint = showEmptyHint(wrap, `渲染异常：${(err as Error).message || String(err)}`);
    }
  }

  initPixi();
  render();

  resizeObs = new ResizeObserver(() => {
    if (!app || !viewport) return;
    const w = wrap.clientWidth || 1;
    const h = wrap.clientHeight || 1;
    app.renderer.resize(w, h);
    viewport.resize(w, h);
  });
  resizeObs.observe(wrap);

  (wrap as any).__destroy = destroy;
  return wrap;
}

(window as any).__DSH_CLIENT_COMPONENTS__ = (window as any).__DSH_CLIENT_COMPONENTS__ || {};
(window as any).__DSH_CLIENT_COMPONENTS__['dsn-preview'] = DsnPreview;

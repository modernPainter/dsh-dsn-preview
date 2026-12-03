import * as PIXI from 'pixi.js';
import { layerColor, normalizeLayerName } from './constants.js';
import type { BoardData, WireSegment, ViaPoint, PolyfillRegion, ComponentInstance, PadstackDef } from './types.js';

export function toPx(x: number, y: number, scale: number): { x: number; y: number } {
  return { x: x * scale, y: -y * scale };
}

export function drawBoard(g: PIXI.Graphics, data: BoardData): void {
  const s = data.unitScale;
  g.beginFill(0x1e1e1e, 1);
  if (data.boundary.length >= 2) {
    g.lineStyle(3 * s, 0x42a5f5, 1);
    const first = toPx(data.boundary[0].x, data.boundary[0].y, s);
    g.moveTo(first.x, first.y);
    for (let i = 1; i < data.boundary.length; i++) {
      const p = toPx(data.boundary[i].x, data.boundary[i].y, s);
      g.lineTo(p.x, p.y);
    }
    g.closePath();
  } else {
    g.beginHole();
    g.moveTo(-50000, -50000);
    g.lineTo(50000, -50000);
    g.lineTo(50000, 50000);
    g.lineTo(-50000, 50000);
    g.closePath();
    g.endHole();
    return;
  }
  g.endFill();
}

export function drawWires(
  g: PIXI.Graphics,
  wires: WireSegment[],
  scale: number,
  enabledLayers: Set<string>,
  highlightIdx?: Set<number>,
): void {
  for (let i = 0; i < wires.length; i++) {
    const w = wires[i];
    const layerName = normalizeLayerName(w.layer);
    if (layerName && !enabledLayers.has(layerName)) continue;
    const isHighlight = highlightIdx?.has(i);
    let color: number, alpha: number;
    if (isHighlight) { color = 0xffcc33; alpha = 1; }  // 金色高亮
    else { ({ color, alpha } = layerColor(layerName)); }
    const wPx = Math.max(0.5, (w.width ?? 10) * scale);
    const finalWidth = isHighlight ? wPx * 2.5 : wPx;
    g.lineStyle(finalWidth, color, alpha);
    const a = toPx(w.x1, w.y1, scale);
    const b = toPx(w.x2, w.y2, scale);
    g.moveTo(a.x, a.y);
    g.lineTo(b.x, b.y);
    if (isHighlight) {
      g.lineStyle(finalWidth * 1.8, 0xffcc33, 0.25);
      g.moveTo(a.x, a.y);
      g.lineTo(b.x, b.y);
    }
  }
}

export function drawVias(
  g: PIXI.Graphics,
  vias: ViaPoint[],
  scale: number,
  enabledLayers: Set<string>,
  padstacks?: Record<string, PadstackDef>,
): void {
  let withHole = 0, shownPad = 0, viaWithLayers = 0;
  for (const v of vias) {
    // 从 padstack 取焊盘半径和钻孔直径
    let padR = 10, holeD = 0;
    if (v.padstack && padstacks?.[v.padstack]) {
      const ps = padstacks[v.padstack];
      const circle = ps.shapes.find(s => s.type === 'circle');
      if (circle?.radius) padR = circle.radius;
      if (ps.drill && ps.drill > 0) holeD = ps.drill;
    }
    const p = toPx(v.x, v.y, scale);
    const padRpx = Math.max(1.5, padR * scale);
    const holeRpx = holeD > 0 ? Math.max(0.5, (holeD / 2) * scale) : 0;

    // 层过滤：startLayer 或 endLayer 在 enabledLayers 中才画金属焊盘
    const sl = normalizeLayerName(v.startLayer);
    const el = normalizeLayerName(v.endLayer);
    if (sl && el) viaWithLayers++;
    const showPad = !sl || !el || enabledLayers.has(sl) || enabledLayers.has(el);

    if (showPad) {
      shownPad++;
      // 金属焊盘（蓝色实心）
      g.beginFill(0x66aaff, 0.85);
      g.drawCircle(p.x, p.y, padRpx);
      g.endFill();
      // 描边
      g.lineStyle(1, 0x66aaff, 0.9);
      g.drawCircle(p.x, p.y, padRpx);
      // 跨层标注（via 半径够大时才画文字）
      if (padRpx >= 5 && (v.startLayer || v.endLayer)) {
        const s = (v.startLayer ?? '?').slice(0, 5);
        const e = (v.endLayer ?? '?').slice(0, 5);
        const t = new PIXI.Text(`${s}↔${e}`, { fill: 0x99ccff, fontSize: Math.max(8, Math.round(padRpx * 0.9)), fontFamily: 'monospace' });
        t.anchor.set(0.5);
        t.position.set(p.x, p.y - padRpx - 6);
        g.addChild(t);
      }
    }

    // 钻孔（始终画！通孔是贯穿全板的物理孔）
    // 用亮色描边+深色填充，确保在深色/浅色背景都清晰可见
    if (holeRpx > 0) {
      withHole++;
      g.beginFill(0x3a4a5a, 1);
      g.drawCircle(p.x, p.y, holeRpx);
      g.endFill();
      g.lineStyle(1.5, 0xffc060, 1);  // 橙色描边，即使没焊盘围着也醒目
      g.drawCircle(p.x, p.y, holeRpx);
    }
  }
  console.log(`[dsn] drawVias: total=${vias.length}, withLayers=${viaWithLayers}, showPad=${shownPad}, withHole=${withHole}, scale=${scale}, enabled=[${[...enabledLayers].join(',')}]`);
}

export function drawPolyfills(
  g: PIXI.Graphics,
  polys: PolyfillRegion[],
  scale: number,
  enabledLayers: Set<string>,
): void {
  for (const poly of polys) {
    const polyLayer = normalizeLayerName(poly.layer);
    if (polyLayer && !enabledLayers.has(polyLayer)) continue;
    const { color, alpha } = layerColor(polyLayer, 'fill');
    g.beginFill(color, alpha);
    g.lineStyle(0.5, color, Math.min(0.5, alpha + 0.1));
    const first = toPx(poly.points[0].x, poly.points[0].y, scale);
    g.moveTo(first.x, first.y);
    for (let i = 1; i < poly.points.length; i++) {
      const pt = toPx(poly.points[i].x, poly.points[i].y, scale);
      g.lineTo(pt.x, pt.y);
    }
    g.closePath();
    g.endFill();
  }
}

export function drawComponent(
  container: PIXI.Container,
  comp: ComponentInstance,
  scale: number,
  padstacks: Record<string, PadstackDef>,
): void {
  const cx = comp.x * scale;
  const cy = -comp.y * scale;
  const radians = (-comp.rotation * Math.PI) / 180;
  const isBack = comp.side === 'back';
  // 深墨绿/深蓝灰做底，让 pad 亮白"浮"出来（参考 KiCad 风格）
  const bodyColor = isBack ? 0x2a3d55 : 0x2a3d2e;

  const node = new PIXI.Container();
  node.position.set(cx, cy);
  node.rotation = radians;

  const g = new PIXI.Graphics();
  const defaultBox = 40;
  let halfW = defaultBox, halfH = defaultBox;

  if (comp.image) {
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

  if (comp.image && comp.image.outlinePoints.length > 0) {
    // 深色底半透明填充（alpha 0.5），底下线路还能看到，pad 白色浮在上面
    g.beginFill(bodyColor, 0.5);
    g.lineStyle(0);
    for (const path of comp.image.outlinePoints) {
      const first = { x: path[0].x * scale, y: -path[0].y * scale };
      g.moveTo(first.x, first.y);
      for (let i = 1; i < path.length; i++) {
        const pt = { x: path[i].x * scale, y: -path[i].y * scale };
        g.lineTo(pt.x, pt.y);
      }
      g.closePath();
    }
    g.endFill();
  } else {
    // fallback：深色方块
    const wPx = halfW * 2 * scale;
    const hPx = halfH * 2 * scale;
    g.beginFill(bodyColor, comp.image ? 0.5 : 0.3);
    g.lineStyle(0);
    g.drawRect(-halfW * scale, -halfH * scale, wPx, hPx);
    g.endFill();
  }

  if (comp.image) {
    for (const pin of comp.image.pins) {
      const pid = pin.padstackId?.replace(/"/g, '');
      const ps = pid ? padstacks[pid] : null;
      const shapes = ps?.shapes ?? [];

      // 每个 pin 独立 Container，带 rotation（Y 翻转所以 rotation 取负）
      const pinNode = new PIXI.Container();
      pinNode.position.set(pin.x * scale, -pin.y * scale);
      if (pin.rotation) pinNode.rotation = (-pin.rotation * Math.PI) / 180;
      const pg = new PIXI.Graphics();

      // 焊盘金属（淡铜色）
      for (const shape of shapes) {
        pg.beginFill(0xbfa250, 1);
        if (shape.type === 'polygon' && shape.polygon) {
          // DSN Y-up → PIXI Y-down：y 取负
          const verts = shape.polygon.map(p => [p.x * scale, -p.y * scale]).flat();
          pg.drawPolygon(verts);
        } else if (shape.type === 'rect' && shape.w && shape.h) {
          const w = shape.w * scale, h = shape.h * scale;
          pg.drawRect(-w / 2, -h / 2, w, h);
        } else if (shape.type === 'octagon' && shape.radius) {
          const r = shape.radius * scale;
          const pts: { x: number; y: number }[] = [];
          for (let i = 0; i < 8; i++) {
            const a = (i / 8) * Math.PI * 2 - Math.PI / 8;
            pts.push({ x: r * Math.cos(a), y: -r * Math.sin(a) });
          }
          pg.drawPolygon(pts.flatMap(p => [p.x, p.y]));
        } else if (shape.radius) {
          pg.drawCircle(0, 0, shape.radius * scale);
        } else {
          pg.drawCircle(0, 0, 10 * scale);
        }
        pg.endFill();
      }
      // fallback
      if (shapes.length === 0) {
        pg.beginFill(0xbfa250, 1);
        pg.drawCircle(0, 0, 10 * scale);
        pg.endFill();
      }
      // 描边
      const strokeShape = shapes.find(s => s.type === 'polygon' && s.polygon)
        ?? shapes.find(s => s.type === 'rect' && s.w && s.h)
        ?? shapes.find(s => s.radius);
      pg.lineStyle(0.5, 0x3a3a3a, 0.7);
      if (strokeShape?.type === 'polygon' && strokeShape.polygon) {
        const verts = strokeShape.polygon.map(p => [p.x * scale, -p.y * scale]).flat();
        pg.drawPolygon(verts);
      } else if (strokeShape?.type === 'rect' && strokeShape.w && strokeShape.h) {
        const w = strokeShape.w * scale, h = strokeShape.h * scale;
        pg.drawRect(-w / 2, -h / 2, w, h);
      } else if (strokeShape?.radius) {
        pg.drawCircle(0, 0, strokeShape.radius * scale);
      }
      // 钻孔（橙色描边，和 drawComponentDrills 风格统一）
      const drillD = ps?.drill ?? 0;
      if (drillD > 0) {
        const drillRpx = Math.max(0.5, (drillD / 2) * scale);
        pg.beginFill(0x3a4a5a, 1);
        pg.drawCircle(0, 0, drillRpx);
        pg.endFill();
        pg.lineStyle(1.5, 0xffc060, 1);
        pg.drawCircle(0, 0, drillRpx);
      }
      pinNode.addChild(pg);
      node.addChild(pinNode);
    }
  } else {
    g.beginFill(0xffffff, 0.6);
    g.drawCircle(0, 0, 1.5);
    g.endFill();
  }

  node.addChild(g);

  // 丝印 refdes 文字：字号随 scale 自适应，最小 6px，最大 16px
  const refdesFontSize = Math.max(6, Math.min(16, Math.round(80 * scale)));
  const text = new PIXI.Text(comp.refdes || '?', {
    fill: isBack ? 0xb3d4ff : 0xd6ffd6,
    fontSize: refdesFontSize,
    fontFamily: 'monospace',
  });
  text.anchor.set(0.5);
  node.addChild(text);

  container.addChild(node);
}

// 只画 component 的 PTH pin 焊盘金属（有 drill 的 padstack），不带本体
// 用于被 side 过滤掉的 component 仍需显示全层 PTH pin
export function drawComponentPthPinsOnly(
  g: PIXI.Graphics,
  comp: ComponentInstance,
  scale: number,
  padstacks: Record<string, PadstackDef>,
): void {
  if (!comp.image) return;
  const cx = comp.x * scale;
  const cy = -comp.y * scale;
  const radians = (-comp.rotation * Math.PI) / 180;
  const isBack = comp.side === 'back';

  for (const pin of comp.image.pins) {
    const pid = pin.padstackId?.replace(/"/g, '');
    const ps = pid ? padstacks[pid] : null;
    if (!ps || !(ps.drill && ps.drill > 0)) continue;  // 只画 PTH pin（有 drill）

    const pinNode = new PIXI.Container();
    const localPinX = pin.x * scale;
    const localPinY = -pin.y * scale;
    const pRot = pin.rotation || 0;
    pinNode.rotation = (-pRot * Math.PI) / 180;
    // 先 pin rotation 再 comp rotation
    const pr = (-pRot * Math.PI) / 180;
    const cosP = Math.cos(pr), sinP = Math.sin(pr);
    const px1 = localPinX * cosP - localPinY * sinP;
    const py1 = localPinX * sinP + localPinY * cosP;
    const cosC = Math.cos(radians), sinC = Math.sin(radians);
    const wx = cx + px1 * cosC - py1 * sinC;
    const wy = cy + px1 * sinC + py1 * cosC;

    const shapes = ps.shapes;
    const pg = new PIXI.Graphics();
    pg.beginFill(isBack ? 0x8090b0 : 0xbfa250, 1);
    for (const shape of shapes) {
      if (shape.type === 'polygon' && shape.polygon) {
        const verts = shape.polygon.map(p => [p.x * scale, -p.y * scale]).flat();
        pg.drawPolygon(verts);
      } else if (shape.type === 'rect' && shape.w && shape.h) {
        pg.drawRect(-shape.w * scale / 2, -shape.h * scale / 2, shape.w * scale, shape.h * scale);
      } else if (shape.radius) {
        pg.drawCircle(0, 0, shape.radius * scale);
      }
    }
    pg.endFill();
    g.addChild(pg);
    pg.position.set(wx, wy);
  }
}

// 独立画所有 component pin 的钻孔（始终可见，不受层过滤）
export function drawComponentDrills(
  g: PIXI.Graphics,
  components: ComponentInstance[],
  scale: number,
  padstacks: Record<string, PadstackDef>,
): void {
  let totalPins = 0, withPadstack = 0, withDrill = 0;
  for (const comp of components) {
    if (!comp.image) continue;
    const cx = comp.x * scale;
    const cy = -comp.y * scale;
    const radians = (-comp.rotation * Math.PI) / 180;
    for (const pin of comp.image.pins) {
      totalPins++;
      const pid = pin.padstackId?.replace(/"/g, '');
      const ps = pid ? padstacks[pid] : null;
      if (ps) withPadstack++;
      const drillD = ps?.drill ?? 0;
      if (drillD > 0) withDrill++;
      if (drillD <= 0) continue;
      // pin 位置（带 component rotation 和 pin 自身 rotation）
      const localPinX = pin.x * scale;
      const localPinY = -pin.y * scale;
      // 先转 pin 自身 rotation
      const pRot = (pin.rotation || 0);
      const pr = (-pRot * Math.PI) / 180;
      const cosP = Math.cos(pr), sinP = Math.sin(pr);
      const px1 = localPinX * cosP - localPinY * sinP;
      const py1 = localPinX * sinP + localPinY * cosP;
      // 再转 component rotation
      const cosC = Math.cos(radians), sinC = Math.sin(radians);
      const px = cx + px1 * cosC - py1 * sinC;
      const py = cy + px1 * sinC + py1 * cosC;
      // 画钻孔（深色填充+橙色描边，始终可见）
      const drillRpx = Math.max(0.5, (drillD / 2) * scale);
      g.beginFill(0x3a4a5a, 1);
      g.drawCircle(px, py, drillRpx);
      g.endFill();
      g.lineStyle(1.5, 0xffc060, 1);
      g.drawCircle(px, py, drillRpx);
    }
  }
  console.log(`[dsn] drawComponentDrills: components=${components.filter(c=>c.image).length}, pins=${totalPins}, withPadstack=${withPadstack}, withDrill=${withDrill}`);
}

import * as PIXI from 'pixi.js';
import { Viewport } from 'pixi-viewport';
import { parseSpectraDsn } from 'dsnts';

// ---- 极简 S-expr 兜底解析（dsnts 失败时也用它拿 via 坐标）----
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

function findChildrenByToken(tokens: string[], target: string, fromIdx = 0, limitIdx = Infinity): number[][] {
  const results: number[][] = [];
  for (let i = fromIdx; i < tokens.length && i < limitIdx; i++) {
    if (tokens[i] === '(' && tokens[i + 1] === target) {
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
  return tokens.slice(s + 2, e);
}

// ---- 类型 ----
interface FootprintShape {
  outlinePoints: { x: number; y: number }[][];
  pins: { x: number; y: number; padstackId?: string; pinId?: string; rotation?: number }[];
}
interface ComponentInstance {
  refdes: string;
  x: number; y: number;
  side: 'front' | 'back';
  rotation: number;
  image: FootprintShape | null;
}
interface WireSegment { x1: number; y1: number; x2: number; y2: number; layer?: string; width?: number; netId?: string; }
interface ViaPoint { x: number; y: number; padstack?: string; startLayer?: string; endLayer?: string; }
interface PadstackDef { id: string; drill?: number; shapes: { type: string; radius?: number; w?: number; h?: number; polygon?: { x: number; y: number }[] }[]; }
interface PolyfillRegion { points: { x: number; y: number }[]; layer: string; }
interface BoardLayer { name: string; type: string; color: number; alpha: number; }
interface BoardData {
  boundary: { x: number; y: number }[];
  components: ComponentInstance[];
  // 预计算好的组件命中盒（DSN mil 坐标系）
  compBBoxes: { wx1: number; wx2: number; wy1: number; wy2: number }[];
  wires: WireSegment[];
  vias: ViaPoint[];
  polys: PolyfillRegion[];
  padstacks: Record<string, PadstackDef>;
  layers: BoardLayer[];
  dsnUnit: string;
  unitScale: number;
  warnings: string[];
}

// ---- 单位 / 配色 ----
const UNIT_TO_MIL: Record<string, number> = {
  mil: 1, um: 1 / 25.4, mm: 1000 / 25.4, 'in': 1000, inch: 1000, cm: 1000 / 2.54, m: 1000000 / 25.4,
};
const RENDER_SCALE = 2;
function getUnitToPx(unit: string | undefined): number {
  const u = (unit || 'mil').toLowerCase().replace(/s$/, '');
  return (UNIT_TO_MIL[u] ?? UNIT_TO_MIL.mil) * RENDER_SCALE;
}
function parseNumber(v: unknown): number { const n = Number(v); return Number.isFinite(n) ? n : NaN; }

// layer → {color, alpha} 映射（按名字前缀分类）
// layer → 配色：wireAlpha 给布线（鲜艳饱和），fillAlpha 给铜皮（透明不挡线）
const LAYER_COLOR_MAP: Array<{ match: RegExp; color: number; wireAlpha: number; fillAlpha: number }> = [
  { match: /^F\.Cu|TOP|top_copper/i,       color: 0xff4040, wireAlpha: 0.95, fillAlpha: 0.2 },
  { match: /^B\.Cu|BOTTOM|bottom_copper/i, color: 0x4080ff, wireAlpha: 0.95, fillAlpha: 0.2 },
  // 每个内层独立配色（最多支持 In1~In8）
  { match: /\bIn1\.Cu\b/i, color: 0x8040ff, wireAlpha: 0.92, fillAlpha: 0.18 },   // 紫
  { match: /\bIn2\.Cu\b/i, color: 0x00cccc, wireAlpha: 0.92, fillAlpha: 0.18 },   // 青
  { match: /\bIn3\.Cu\b/i, color: 0xffaa00, wireAlpha: 0.92, fillAlpha: 0.18 },   // 橙
  { match: /\bIn4\.Cu\b/i, color: 0xff66cc, wireAlpha: 0.92, fillAlpha: 0.18 },   // 品红
  { match: /\bIn5\.Cu\b/i, color: 0x40e0d0, wireAlpha: 0.92, fillAlpha: 0.18 },   // 绿松石
  { match: /\bIn6\.Cu\b/i, color: 0xdcc060, wireAlpha: 0.92, fillAlpha: 0.18 },   // 金
  { match: /\bIn7\.Cu\b/i, color: 0x708090, wireAlpha: 0.92, fillAlpha: 0.18 },   // 石板灰
  { match: /\bIn8\.Cu\b/i, color: 0x9370db, wireAlpha: 0.92, fillAlpha: 0.18 },   // 淡紫
  { match: /^In\d*\.Cu|INNER/i, color: 0xffcc00, wireAlpha: 0.9, fillAlpha: 0.18 }, // fallback 统一金黄
  { match: /SilkScreen|SILK|top_silkscreen|bottom_silkscreen/i,  color: 0xffffff, wireAlpha: 0.85, fillAlpha: 0.3 },
  { match: /SolderMask|MASK|top_mask|bottom_mask/i,  color: 0x4aaa4a, wireAlpha: 0.7, fillAlpha: 0.15 },
  { match: /Paste|PASTE/i,      color: 0xffaa44, wireAlpha: 0.8, fillAlpha: 0.25 },
  { match: /KeepOut|KEEP/i,     color: 0xff40ff, wireAlpha: 0.8, fillAlpha: 0.25 },
  { match: /Drill|DRD/i,        color: 0xaaaaaa, wireAlpha: 0.7, fillAlpha: 0.5 },
];
function layerColor(name: string, mode: 'wire' | 'fill' = 'wire'): { color: number; alpha: number } {
  for (const rule of LAYER_COLOR_MAP) if (rule.match.test(name)) {
    return { color: rule.color, alpha: mode === 'fill' ? rule.fillAlpha : rule.wireAlpha };
  }
  return { color: 0xbbbbbb, alpha: mode === 'fill' ? 0.2 : 0.85 };
}

function nearSegmentEndpoint(px: number, py: number, s: WireSegment, tol: number): boolean {
  const dx1 = Math.abs(s.x1 - px), dy1 = Math.abs(s.y1 - py);
  const dx2 = Math.abs(s.x2 - px), dy2 = Math.abs(s.y2 - py);
  return (dx1 < tol && dy1 < tol) || (dx2 < tol && dy2 < tol);
}

// ---- 辅助 ----
function coordPairs(coords: unknown, skipFirst = false): { x: number; y: number }[] {
  if (!Array.isArray(coords)) return [];
  let arr = coords as number[];
  if (skipFirst && arr.length > 1) arr = arr.slice(1);
  if (arr.length % 2 === 1 && arr.length > 2) arr = arr.slice(0, -1);
  const pts: { x: number; y: number }[] = [];
  for (let i = 0; i + 1 < arr.length; i += 2) pts.push({ x: Number(arr[i]), y: Number(arr[i + 1]) });
  return pts;
}
function parsePinString(s: string): { pinId?: string; padstackId?: string; x: number; y: number; rotation?: number } | null {
  // KiCad 格式 1: (pin padstackId pinId x y)
  // KiCad 格式 2: (pin padstackId (rotate N) pinId x y)
  const rotMatch = s.match(/\(rotate\s+([\-\d.]+)\)/);
  const rotation = rotMatch ? Number(rotMatch[1]) : 0;
  // 去掉 (rotate N) 再匹配主结构
  const cleaned = s.replace(/\(rotate\s+[\-\d.]+\)/, '').trim();
  const m = cleaned.match(/\(pin\s+(\S+)\s+(\S+)\s+([\-\d.e]+)\s+([\-\d.e]+)/);
  if (!m) return null;
  return { padstackId: m[1], pinId: m[2]?.replace(/^@/, ''), x: Number(m[3]), y: Number(m[4]), rotation };
}
function parseOutlineString(s: string): { x: number; y: number }[] {
  const nums = (s.match(/[\-\d.e]+/g) ?? []).map(Number);
  let arr = nums;
  if (arr.length > 2 && arr.length % 2 === 0) {
    const withoutFirst = arr.slice(1);
    if (withoutFirst.length % 2 === 1) arr = withoutFirst.slice(0, -1);
  } else if (arr.length % 2 === 1 && arr.length > 3) arr = arr.slice(1);
  if (arr.length % 2 === 1 && arr.length > 2) arr = arr.slice(0, -1);
  const pts: { x: number; y: number }[] = [];
  for (let i = 0; i + 1 < arr.length; i += 2) pts.push({ x: arr[i], y: arr[i + 1] });
  return pts;
}

// ---- Pin rotation 预提取（dsnts 吞掉 (rotate N) 子表达式，自己从原始文本拿）----
// 返回: Map<imageId, Map<pinId, rotation>>
function extractPinRotationsFromTokens(text: string): Map<string, Map<string, number>> {
  const result = new Map<string, Map<string, number>>();
  const tokens = tokenizeSexpr(text);

  // 先找 library section
  const libRes = findChildrenByToken(tokens, 'library');
  const fromIdx = libRes.length > 0 ? libRes[0][0] : 0;
  const toIdx = libRes.length > 0 ? libRes[0][1] : tokens.length;

  // 在 library 里找所有 image
  const imgRes = findChildrenByToken(tokens, 'image', fromIdx, toIdx);
  for (const [is, ie] of imgRes) {
    const imgBody = tokens.slice(is + 2, ie);
    let imageId = '';
    for (const t of imgBody) {
      if (t !== '(' && t !== ')') { imageId = t.replace(/"/g, ''); break; }
    }
    if (!imageId) continue;

    const pinRotMap = new Map<string, number>();
    const pinRes = findChildrenByToken(imgBody, 'pin');
    for (const [ps, pe] of pinRes) {
      const pinBody = imgBody.slice(ps + 2, pe);
      // pin 格式: (pin padstackId (rotate N) pinId x y)
      let pinId: string | undefined, rotation = 0;
      let expectPinId = false;
      for (let i = 0; i < pinBody.length; i++) {
        const t = pinBody[i];
        if (t === '(' && pinBody[i + 1] === 'rotate') {
          // (rotate N) 取数值
          const numIdx = pinBody.slice(i + 2, pinBody.length).findIndex(x => x !== '(' && x !== ')');
          if (numIdx >= 0) rotation = Number(pinBody[i + 2 + numIdx]) || 0;
          // 跳过到匹配 )
          let depth = 1, j = i + 2;
          while (j < pinBody.length && depth > 0) {
            if (pinBody[j] === '(') depth++;
            else if (pinBody[j] === ')') depth--;
            j++;
          }
          i = j - 1;
          continue;
        }
        if (t === '(') continue;
        if (t === ')') continue;
        if (!expectPinId) { expectPinId = true; continue; }
        pinId = t.replace(/^@/, '');
        break;
      }
      if (pinId && rotation !== 0) pinRotMap.set(pinId, rotation);
    }
    if (pinRotMap.size > 0) result.set(imageId, pinRotMap);
  }
  return result;
}

// ---- Padstack 长轴方向检测 ----
// KiCad 命名: _HxW_ → 第一个数是 Height(Y方向)，第二个是 Width(X方向)（和常规 W×H 相反！）
// 返回: 'y' | 'x' | null (长轴方向)
function detectPadstackLongAxis(padstackId: string): 'x' | 'y' | null {
  // RoundRect[T]Pad_1750x400_um → H=1750, W=400 → H>W → 长轴 Y
  const m = padstackId.match(/_([\d.]+)x([\d.]+)_/i);
  if (!m) return null;
  const h = parseFloat(m[1]), w = parseFloat(m[2]);
  if (!isFinite(h) || !isFinite(w)) return null;
  if (Math.abs(h - w) < 0.01) return null; // 正方形，无长轴
  return h > w ? 'y' : 'x';
}

// ---- Pin 方向推断（封装内 pin 相对中心的位置 → 需要怎么转 padstack）----
// 只处理 rotation 还没确定（rotation=0）的 pin
function inferPinRotations(imageId: string, pins: { x: number; y: number; pinId?: string; rotation?: number; padstackId?: string }[]): void {
  if (pins.length < 2) return;

  // 算封装中心（所有 pin 平均）
  let cx = 0, cy = 0;
  for (const p of pins) { cx += p.x; cy += p.y; }
  cx /= pins.length; cy /= pins.length;

  // 算 pin 分布的 x/y 标准差，判断是"四边分布(QFP)"还是"两端分布(Res/SOT)"
  let sx = 0, sy = 0;
  for (const p of pins) { sx += (p.x - cx) ** 2; sy += (p.y - cy) ** 2; }
  sx = Math.sqrt(sx / pins.length); sy = Math.sqrt(sy / pins.length);

  // 四边分布特征: sx 和 sy 都大（pin 在 X 和 Y 方向都分散）
  // 两端分布特征: sx 或 sy 其中一个远大于另一个
  const aspect = Math.max(sx, sy) / Math.min(sx, sy);
  const isSidesLayout = aspect < 2.5; // QFP/LQFP: 四边分布

  for (const p of pins) {
    if ((p.rotation ?? 0) !== 0) continue; // 已有 rotation 就跳过
    if (!p.padstackId) continue;
    const longAxis = detectPadstackLongAxis(p.padstackId);
    if (!longAxis) continue; // 正方形或圆形 padstack 不需要推断

    // pin 相对中心的方向向量
    const dx = p.x - cx, dy = p.y - cy;

    if (isSidesLayout) {
      // 四边分布（QFP）: 判断 pin 在哪个边
      // 左侧: dx < -dx阈值 && |dx| > |dy|
      // 右侧: dx > dx阈值 && |dx| > |dy|
      // 顶部: dy > dy阈值 && |dy| > |dx|
      // 底部: dy < -dy阈值 && |dy| > |dx|
      const horizEdge = Math.abs(dx) > Math.abs(dy);
      // 需要 padstack 长轴沿所在边的**法向**
      // 左侧/右侧: 法向是 X → padstack 应该长轴 X
      // 顶部/底部: 法向是 Y → padstack 应该长轴 Y
      const targetAxis = horizEdge ? 'x' : 'y';
      if (longAxis !== targetAxis) {
        // padstack 原生长轴跟目标不一样 → 转 90°
        // 左侧需要长轴 X（原长轴 Y）→ rotate 90° 或 -90° 都行
        // 实际方向: Y up 坐标系，rotate 90° 后 Y 变 -X，X 变 Y → 对长轴方向来说 90° 和 -90° 等效
        p.rotation = 90;
      }
    } else {
      // 两端分布（Res/SOT）
      const isHoriz = sx > sy; // 水平两端（Res 横着）
      // 两个 pin 在同一条线上，padstack 长轴应该**垂直**于 pin 的连线方向
      // 但 Res 的 pin 在同一边（都是上方或都是下方），需要看看...
      // 简单策略: 两端分布时跟四边分布逻辑一样，看 dx vs dy
      const horizEdge = Math.abs(dx) > Math.abs(dy) * 1.5;
      const targetAxis = horizEdge ? 'x' : 'y';
      if (longAxis !== targetAxis) {
        p.rotation = 90;
      }
    }
  }
}

// ---- Padstack 兜底：用 tokenizer 补 dsnts 没暴露的 shape 参数 ----
function extractPadstacksFromTokens(tokens: string[]): Record<string, PadstackDef> {
  const result: Record<string, PadstackDef> = {};
  const padRes = findChildrenByToken(tokens, 'padstack');
  for (const [ps, pe] of padRes) {
    const body = tokens.slice(ps + 2, pe);
    let id = '';
    for (const t of body) { if (t !== '(' && t !== ')') { id = t.replace(/"/g, ''); break; } }
    if (!id) continue;
    const shapes: PadstackDef['shapes'] = [];
    let drill: number | undefined;

    // 1) 先从名字解析 drill —— KiCad via padstack 命名: Via[0-3]_800:400_um
    const nameDrill = id.match(/_(\d+(?:\.\d+)?):(\d+(?:\.\d+)?)_/);
    if (nameDrill) {
      const padD = Number(nameDrill[1]);
      const holeD = Number(nameDrill[2]);
      if (holeD > 0) drill = holeD;
      // 同时如果 shapes 里没 radius，用名字里的 padD
      if (shapes.length === 0 && padD > 0) {
        shapes.push({ type: 'circle', radius: padD / 2 });
      }
    }

    // 2) 再从 S-expr (drill ...) 读
    const drillRes = findChildrenByToken(body, 'drill', 0, body.length);
    for (const [ds, de] of drillRes) {
      const db = body.slice(ds + 2, de);
      const clean = db.filter(t => t !== '(' && t !== ')');
      const diamIdx = clean.findIndex(t => String(t).toLowerCase() === 'diameter');
      const numTokens = diamIdx >= 0 ? clean.slice(diamIdx + 1) : clean;
      for (const t of numTokens) {
        const n = parseNumber(t);
        if (Number.isFinite(n) && String(t) !== String(n)) { drill = n; break; }
      }
      if (drill) break;
    }
    const shapeBlocks = findChildrenByToken(body, 'shape', 0, body.length);
    // 只取一个 shape 来渲染（同层的 shape 尺寸一样，画一次就够）
    // 优先选 top_copper 层，没有就用第一个
    let targetShape = shapeBlocks[0];
    for (const [ss, se] of shapeBlocks) {
      const sb = body.slice(ss + 2, se);
      const layerTok = sb.find((t, i) => i > 0 && !['(', ')'].includes(t) && t.toLowerCase() !== 'shape' && !['circle','rect','rectangle','octagon','polygon'].includes(String(t).toLowerCase()) && isNaN(parseFloat(t)));
      if (layerTok && /top[_-]?copper/i.test(layerTok)) { targetShape = [ss, se]; break; }
    }
    if (targetShape) {
      const [ss, se] = targetShape;
      const sb = body.slice(ss + 2, se);
      let type = 'circle', radius: number | undefined, w: number | undefined, h: number | undefined;
      // KiCad 格式：(shape (circle LAYER RADIUS)) → sb = ['(', 'circle', 'top_copper', '889', ')']
      // 标准格式：(shape circle RADIUS) → sb = ['circle', 'RADIUS']
      // 先去掉括号，再过滤 layer 名（非数字非 shape type 的 token）
      const clean = sb.filter(t => t !== '(' && t !== ')');
      let t0 = String(clean[0] ?? '').toLowerCase();
      const SHAPE_TYPES = ['circle', 'rect', 'rectangle', 'octagon', 'polygon'];
      if (!SHAPE_TYPES.includes(t0)) {
        for (const c of clean) {
          const cl = String(c).toLowerCase();
          if (SHAPE_TYPES.includes(cl)) { t0 = cl; break; }
        }
      }
      // 跳过 shape type 和 layer 名，找纯数字参数
      // DSN shape 有多种格式：
      //   circle/octagon:  nums[0] = 直径 → radius = 直径/2
      //   rect 角坐标(4):   nums = [x1 y1 x2 y2]  → w = x2-x1, h = y2-y1（中心已在原点）
      //   rect w/h(2):      nums = [w h]
      //   polygon:          nums 是交替的 x,y 坐标点数组
      const nums = clean.filter(t => Number.isFinite(parseNumber(t))).map(t => parseNumber(t));
      if (t0 === 'rect' || t0 === 'rectangle') {
        type = 'rect';
        if (nums.length >= 4) {
          // KiCad 格式：(rect LAYER x1 y1 x2 y2) 角坐标
          w = nums[2] - nums[0];
          h = nums[3] - nums[1];
        } else if (nums.length >= 2) {
          // Allegro 格式：(rect LAYER w h)
          w = nums[0];
          h = nums[1];
        }
      } else if (t0 === 'octagon' || t0 === 'circle') {
        type = t0;
        if (nums.length >= 1) radius = nums[0] / 2;  // 直径 → 半径
      } else if (t0 === 'polygon') {
        type = 'polygon';
        const poly: { x: number; y: number }[] = [];
        for (let i = 0; i + 1 < nums.length; i += 2) poly.push({ x: nums[i], y: nums[i + 1] });
        if (poly.length >= 3) shapes.push({ type, polygon: poly });
      }
      if (type !== 'polygon') shapes.push({ type, radius, w, h });
    }
    result[id] = { id, shapes, drill };
  }
  return result;
}

// ---- 从 S-expr tokenizer 拿 via 坐标（兜底 + 主用，dsnts 不暴露坐标）----
function extractViasFromTokens(tokens: string[]): ViaPoint[] {
  const vias: ViaPoint[] = [];
  const viaRes = findChildrenByToken(tokens, 'via');
  for (const [vs, ve] of viaRes) {
    const body = tokens.slice(vs + 2, ve);
    let padstack = '';
    // 跳过开头的 padstack 名字（第一个非括号 token）
    let startIdx = 0;
    for (let i = 0; i < body.length; i++) {
      const t = body[i];
      if (t !== '(' && t !== ')') { padstack = String(t).replace(/"/g, ''); startIdx = i + 1; break; }
    }
    // 1) KiCad 格式：坐标直接在 body 里（padstack 后两个数）
    if (startIdx < body.length - 1 && !Number.isNaN(parseNumber(body[startIdx])) && !Number.isNaN(parseNumber(body[startIdx + 1]))) {
      const x = parseNumber(body[startIdx]); const y = parseNumber(body[startIdx + 1]);
      if (Number.isFinite(x) && Number.isFinite(y)) vias.push({ x, y, padstack });
      continue;
    }
    // 2) 标准格式：在子括号里找 (point x y)
    const pointRes = findChildrenByToken(body, 'point', 0, body.length);
    for (const [ps, pe] of pointRes) {
      const pb = body.slice(ps + 2, pe);
      if (pb.length >= 2) {
        const x = parseNumber(pb[0]); const y = parseNumber(pb[1]);
        if (Number.isFinite(x) && Number.isFinite(y)) vias.push({ x, y, padstack });
      }
    }
  }
  return vias;
}

function extractWiringWiresFromTokens(tokens: string[]): WireSegment[] {
  const segs: WireSegment[] = [];
  const wireRes = findChildrenByToken(tokens, 'wire');
  for (const [ws, we] of wireRes) {
    const body = tokens.slice(ws + 2, we);
    let wireLayer = '';
    for (const t of body) { if (t !== '(' && t !== ')') { wireLayer = t.replace(/"/g, ''); break; } }
    const pathRes = findChildrenByToken(body, 'path', 0, body.length);
    for (const [ps, pe] of pathRes) {
      const pb = body.slice(ps + 2, pe);
      let pathLayer = wireLayer;
      let pathWidth: number | undefined;
      let startIdx = 0;
      if (pb.length >= 2 && !Number.isNaN(parseNumber(pb[1]))) {
        // (path F.Cu 10 x1 y1 x2 y2 ...)  layer 后跟 width 数字
        pathLayer = pb[0].replace(/"/g, '');
        pathWidth = parseNumber(pb[1]);
        startIdx = 2;
      } else if (pb.length >= 1 && pb[0].startsWith('"')) {
        pathLayer = pb[0].replace(/"/g, '');
        startIdx = 1;
      }
      const pts: { x: number; y: number }[] = [];
      for (let i = startIdx; i + 1 < pb.length; i += 2) {
        const x = parseNumber(pb[i]); const y = parseNumber(pb[i + 1]);
        if (Number.isFinite(x) && Number.isFinite(y)) pts.push({ x, y });
        else break;
      }
      if (pts.length >= 2) {
        for (let i = 0; i + 1 < pts.length; i++) {
          segs.push({ x1: pts[i].x, y1: pts[i].y, x2: pts[i + 1].x, y2: pts[i + 1].y, layer: pathLayer, width: pathWidth });
        }
      }
    }
  }
  return segs;
}

function extractPolysFromTokens(tokens: string[]): PolyfillRegion[] {
  const polys: PolyfillRegion[] = [];
  // 1) 标准 (poly (point ...)) 结构
  const polyRes = findChildrenByToken(tokens, 'poly');
  for (const [ps, pe] of polyRes) {
    const body = tokens.slice(ps + 2, pe);
    let layer = '';
    for (const t of body) { if (t !== '(' && t !== ')') { layer = t.replace(/"/g, ''); break; } }
    const pointRes = findChildrenByToken(body, 'point', 0, body.length);
    const pts: { x: number; y: number }[] = [];
    for (const [pts, pte] of pointRes) {
      const pb = body.slice(pts + 2, pte);
      if (pb.length >= 2) {
        const x = parseNumber(pb[0]); const y = parseNumber(pb[1]);
        if (Number.isFinite(x) && Number.isFinite(y)) pts.push({ x, y });
      }
    }
    if (pts.length >= 3) polys.push({ points: pts, layer });
  }

  // 2) KiCad (plane NAME (polygon LAYER 0 x1 y1 ...)) 结构
  const planeRes = findChildrenByToken(tokens, 'plane');
  for (const [ps, pe] of planeRes) {
    const body = tokens.slice(ps + 2, pe);
    const polyRes2 = findChildrenByToken(body, 'polygon', 0, body.length);
    for (const [ppS, ppE] of polyRes2) {
      const polyBody = body.slice(ppS + 2, ppE);
      // polygon body: LAYER 0 x1 y1 x2 y2 ...
      const layer = String(polyBody[0] ?? '').replace(/"/g, '');
      let startIdx = 1;
      // 可能有 clearance 数值 token（0），跳过
      if (polyBody.length > 1 && !Number.isNaN(parseNumber(polyBody[1]))) startIdx = 2;
      const pts: { x: number; y: number }[] = [];
      for (let i = startIdx; i + 1 < polyBody.length; i += 2) {
        const x = parseNumber(polyBody[i]); const y = parseNumber(polyBody[i + 1]);
        if (Number.isFinite(x) && Number.isFinite(y)) pts.push({ x, y }); else break;
      }
      if (pts.length >= 3) polys.push({ points: pts, layer });
    }
  }

  return polys;
}

function extractViaLayers(tokens: string[], vias: ViaPoint[]): void {
  const viaRes = findChildrenByToken(tokens, 'via');
  for (let i = 0; i < viaRes.length && i < vias.length; i++) {
    const [vs, ve] = viaRes[i];
    const body = tokens.slice(vs + 2, ve);
    const sl = findChildrenByToken(body, 'start_layer');
    const el = findChildrenByToken(body, 'end_layer');
    if (sl.length > 0) {
      const sb = body.slice(sl[0][0] + 2, sl[0][1]);
      if (sb.length > 0) vias[i].startLayer = String(sb[0]).replace(/"/g, '');
    }
    if (el.length > 0) {
      const eb = body.slice(el[0][0] + 2, el[0][1]);
      if (eb.length > 0) vias[i].endLayer = String(eb[0]).replace(/"/g, '');
    }
  }
}

// ---- 主解析 ----
async function parseBoard(dsnText: string): Promise<BoardData> {
  const warnings: string[] = [];
  let root: any = null;
  let dsntsOk = false;

  // 先跑 tokenizer 预提取所有 image 的 pin rotation（dsnts 会吞掉 (rotate N) 子表达式）
  const pinRotationByImage = extractPinRotationsFromTokens(dsnText);

  try {
    root = parseSpectraDsn(dsnText);
    dsntsOk = true;
  } catch (e: any) {
    warnings.push(`dsnts 解析失败（${e.message}），使用文本兜底解析`);
  }

  const boundary: { x: number; y: number }[] = [];
  const components: ComponentInstance[] = [];
  const wires: WireSegment[] = [];
  const vias: ViaPoint[] = [];
  const polys: PolyfillRegion[] = [];
  const padstacks: Record<string, PadstackDef> = {};
  const layerSet = new Set<string>();
  let unit: string | undefined;

  // tokenizer 兜底总是跑一遍——为了 via 坐标和可能遗漏的 wire
  const tokens = tokenizeSexpr(dsnText);
  const unitToks = extractWrappingToken(tokens, 'unit');
  if (unitToks.length > 0) unit = String(unitToks[0]).replace(/"/g, '');
  const tokenVias = extractViasFromTokens(tokens);
  for (const v of tokenVias) vias.push(v);
  extractViaLayers(tokens, vias);
  const tokenWires = extractWiringWiresFromTokens(tokens);
  const tokenPolys = extractPolysFromTokens(tokens);
  for (const p of tokenPolys) polys.push(p);
  // tokenizer padstack 兜底（dsnts 不暴露 shape 参数）
  const tokenPadstacks = extractPadstacksFromTokens(tokens);
  for (const [id, ps] of Object.entries(tokenPadstacks)) padstacks[id] = ps;

  if (dsntsOk && root) {
    unit = unit ?? root.unit ?? root._sxUnit;
    // dsnts 顶层用 _sx* 前缀
    const structure = root.structure ?? root._sxStructure ?? root._structure;
    const placement = root.placement ?? root._sxPlacement ?? root._placement;
    const library = root.library ?? root._sxLibrary ?? root._library;
    const wiring = root.wiring ?? root._sxWiring ?? root._wiring;

    if (!structure) warnings.push('缺少 structure section（板框/层定义）');
    if (!placement) warnings.push('缺少 placement section（器件贴装位置）');
    if (!library) warnings.push('缺少 library section（器件封装/焊盘）');

    // boundary（dsnts 用 _boundary，标准用 boundary）
    const boundaryObj = structure?.boundary ?? structure?._boundary;
    if (boundaryObj) {
      const pts = extractBoundaryPointsFromDsnts(boundaryObj);
      if (pts.length >= 2) boundary.push(...pts);
    }

    // layers（从 structure._layers 拿定义的层，从 wire 里引用的层补全）
    for (const l of (structure?._layers ?? [])) {
      const name = l._layerName ?? l.layerName ?? '';
      if (name) layerSet.add(name);
    }
    for (const w of tokenWires) if (w.layer) layerSet.add(w.layer);

    // padstacks — 跳过 dsnts 路径，tokenizer 已经能正确解析 shape 参数（radius/w/h）
    // dsnts 的 _padstacks 也有 37 个，但 shape 里不含 radius，会覆盖 tokenizer 结果
    // 所以直接用 tokenizer 的，只从 dsnts 补 drill

    // library images
    const imageMap = new Map<string, FootprintShape>();
    const images: any[] = library?.images ?? library?._images ?? [];
    for (const img of images) {
      const id: string = img.imageId ?? img._imageId ?? '';
      if (!id) continue;
      const shape: FootprintShape = { outlinePoints: [], pins: [] };
      for (const p of (img.pins ?? img._pins ?? [])) {
        let x: number | undefined, y: number | undefined, pinId: string | undefined, padstackId: string | undefined, rotation: number = 0;
        if (typeof p === 'string') {
          const parsed = parsePinString(p);
          if (parsed) { x = parsed.x; y = parsed.y; pinId = parsed.pinId; padstackId = parsed.padstackId; rotation = parsed.rotation ?? 0; }
        } else if (p && typeof p === 'object') {
          x = p.x ?? p._x; y = p.y ?? p._y; pinId = p.pinId ?? p._pinId; padstackId = p.padstackId ?? p._padstackId;
          // rotation 可能是顶层 _rotation（dsnts 没解析出来通常是 undefined），
          // 也可能在 _otherChildren 里包含 {token:'rotate', ...} 子对象
          if (p._rotation !== undefined && p._rotation !== null && !Number.isNaN(Number(p._rotation))) rotation = Number(p._rotation);
          if (rotation === 0 && p._otherChildren) {
            for (const child of (p._otherChildren ?? [])) {
              if (child && (child.token ?? child._token) === 'rotate') {
                const r = child._rotation ?? child.rotation ?? child._angle ?? child.angle;
                if (r !== undefined && r !== null) rotation = Number(r);
                const rVal = (child._children ?? child.children ?? []).map((c: any) => typeof c === 'number' ? c : Number(c)).find((v: number) => Number.isFinite(v));
                if (rotation === 0 && rVal !== undefined) rotation = rVal;
                break;
              }
            }
          }
          // dsnts 吞掉了 (rotate N) —— 从 tokenizer 预提取的表里补
          if (rotation === 0 && pinId) {
            const imgMap = pinRotationByImage.get(id);
            if (imgMap) {
              const r = imgMap.get(pinId);
              if (r !== undefined) rotation = r;
            }
          }
        }
        if (x !== undefined && y !== undefined) shape.pins.push({ x, y, pinId, padstackId, rotation });
      }
      // dsnts: outlines 在 _outlines 数组里（每个元素是 token='outline'，内部有 polygon/path）
      const outlines: any[] = img.outlines ?? img._outlines ?? [];
      for (const o of outlines) {
        if (typeof o === 'string') {
          const pts = parseOutlineString(o);
          if (pts.length >= 2) shape.outlinePoints.push(pts);
        } else {
          const children = o?.otherChildren ?? o?._otherChildren ?? [];
          const paths = extractPathsFromChildrenDsnts(children);
          for (const path of paths) if (path.length >= 2) shape.outlinePoints.push(path);
        }
      }
      // pin 方向推断（封装内位置 → padstack 应该朝哪伸）
      inferPinRotations(id, shape.pins);
      imageMap.set(id, shape);
    }

    // placement
    const comps: any[] = placement?.components ?? placement?._components ?? [];
    for (const comp of comps) {
      const imageId: string = comp.imageId ?? comp._imageId ?? '';
      const places: any[] = comp.places ?? comp._places ?? [];
      for (const place of places) {
        const refdes: string = place.componentRef ?? place._componentRef ?? imageId ?? '';
        if (!refdes) continue;
        const sideRaw = String(place.side ?? place._side ?? '').toLowerCase();
        const isBack = /\.(b|bottom|back)$/.test(sideRaw) || sideRaw === 'back' || sideRaw === 'bottom';
        components.push({
          refdes,
          x: place.x ?? place._x ?? 0,
          y: place.y ?? place._y ?? 0,
          side: isBack ? 'back' : 'front',
          rotation: place.rotation ?? place._rotation ?? 0,
          image: imageMap.get(imageId) ?? null,
        });
      }
    }

    // wiring wires（dsnts 把 path 扔 _otherChildren）
    const ws: any[] = wiring?.wires ?? wiring?._wires ?? [];
    for (const w of ws) {
      const wireLayer = w.layer ?? w._layer ?? '';
      const pathCandidates = [
        ...(w.paths ?? []),
        ...(w._paths ?? []),
        ...(w._otherChildren ?? w.otherChildren ?? []).filter((c: any) => c && c.token === 'path'),
      ];
      for (const p of pathCandidates) {
        const pathLayer = p.layer ?? p._layer ?? wireLayer;
        // silkscreen/mask/signal/image 是封装 outline 虚拟层，跳过（不走 copper 渲染）
        if (pathLayer && /^(silkscreen|silk|mask|signal|image)$/i.test(pathLayer)) continue;
        const coords: number[] = p.coordinates ?? p._coordinates ?? [];
        const pathWidth = p.width ?? p._width;
        // dsnts 已经把 width 和 coordinates 分离了，coordinates 里不含 width
        // 只有手动 text tokenizer 才需要 skipFirst（Allegro 风格 path width 嵌在坐标头）
        const pts = coordPairs(coords, false);
        if (pts.length >= 2) {
          if (pathLayer) layerSet.add(pathLayer);
          for (let i = 0; i + 1 < pts.length; i++) {
            wires.push({
              x1: pts[i].x, y1: pts[i].y,
              x2: pts[i + 1].x, y2: pts[i + 1].y,
              layer: pathLayer,
              width: pathWidth,
            });
          }
        }
      }
    }

    // 如果 dsnts 没吐 wire，用 tokenizer 的兜底
    if (wires.length === 0 && tokenWires.length > 0) {
      wires.push(...tokenWires);
      for (const w of tokenWires) if (w.layer) layerSet.add(w.layer);
    }

    // dsnts polyfill 兜底
    const polyCandidates = [
      ...((wiring as any)?._polys ?? []),
      ...((wiring as any)?.polys ?? []),
      ...((wiring as any)?._otherChildren ?? []).filter((c: any) => c && c.token === 'poly'),
    ];
    for (const pp of polyCandidates) {
      const layer = pp.layer ?? pp._layer ?? pp.netId ?? '';
      if (layer && /^(silkscreen|silk|mask|signal|image)$/i.test(layer)) continue;
      const points = extractPathsFromChildrenDsnts(
        typeof pp?.getChildren === 'function' ? pp.getChildren() : (pp?.otherChildren ?? pp?._otherChildren ?? [])
      );
      if (points.length > 0 && points[0].length >= 3) {
        polys.push({ points: points[0], layer });
        if (layer) layerSet.add(layer);
      }
    }
    // dsnts 没吐 poly，用 tokenizer 的（跳过虚拟层）
    if (polys.length === 0) {
      for (const p of tokenPolys) {
        if (p.layer && /^(silkscreen|silk|mask|signal|image)$/i.test(p.layer)) continue;
        polys.push(p); if (p.layer) layerSet.add(p.layer);
      }
    }
  } else {
    // 纯兜底
    const bdRes = findChildrenByToken(tokens, 'boundary');
    if (bdRes.length > 0) {
      const pathsInBoundary = findChildrenByToken(tokens, 'path', bdRes[0][0]);
      for (const [ps, pe] of pathsInBoundary) {
        const body = tokens.slice(ps + 2, pe);
        let startIdx = 0;
        if (body.length >= 2 && !Number.isNaN(parseNumber(body[1]))) startIdx = 2;
        else if (body.length >= 1 && body[0].startsWith('"')) startIdx = 1;
        const coords: { x: number; y: number }[] = [];
        for (let i = startIdx; i + 1 < body.length; i += 2) {
          const x = parseNumber(body[i]); const y = parseNumber(body[i + 1]);
          if (Number.isFinite(x) && Number.isFinite(y)) coords.push({ x, y }); else break;
        }
        if (coords.length >= 2 && boundary.length === 0) boundary.push(...coords);
        break;
      }
    }

    const placeRes = findChildrenByToken(tokens, 'placement');
    if (placeRes.length > 0) {
      const [ps, pe] = placeRes[0];
      const compRes = findChildrenByToken(tokens, 'component', ps);
      for (const [cs, ce] of compRes) {
        if (ce > pe) break;
        const compBody = tokens.slice(cs + 2, ce);
        if (compBody.length === 0) continue;
        const imageId = String(compBody[0]).replace(/"/g, '');
        const innerPlaces = findChildrenByToken(tokens, 'place', cs).filter(([s]) => s < ce);
        for (const [pls, ple] of innerPlaces) {
          const placeBody = tokens.slice(pls + 2, ple);
          if (placeBody.length < 3) continue;
          const refdes = String(placeBody[0]).replace(/"/g, '');
          const x = parseNumber(placeBody[1]); const y = parseNumber(placeBody[2]);
          components.push({ refdes: refdes || imageId, x, y, side: 'front', rotation: 0, image: null });
        }
      }
    }

    // 封装 outline 虚拟层（不走 copper 渲染，outline 会从 image 单独画）
    const isSkipLayerPath = (ln?: string) => {
      if (!ln) return false;
      return /^(silkscreen|silk|mask|signal|image)$/i.test(ln);
    };
    wires.push(...tokenWires.filter(w => !isSkipLayerPath(w.layer)));
    for (const w of tokenWires) if (w.layer && !isSkipLayerPath(w.layer)) layerSet.add(w.layer);
    for (const p of tokenPolys) {
      if (p.layer && isSkipLayerPath(p.layer)) continue;
      polys.push(p); if (p.layer) layerSet.add(p.layer);
    }
  }

  // 构建 layers 列表
  const layers: BoardLayer[] = [];
  for (const name of Array.from(layerSet)) {
    if (!name) continue;
    const { color, alpha } = layerColor(name);
    layers.push({ name, type: '', color, alpha });
  }

  const scale = getUnitToPx(unit);
  if (components.length === 0 && boundary.length === 0 && wires.length === 0 && vias.length === 0) {
    warnings.push('文件中未识别到任何有效图形数据');
  }

  // DEBUG: padstack final state
  const totalPads = Object.keys(padstacks).length;
  const withRadius = Object.values(padstacks).filter(p => p.shapes.some(s => s.radius || (s.w && s.h) || s.polygon)).length;
  console.log(`[dsn] PADSTACKS FINAL: total=${totalPads} withRadius=${withRadius}`);
  for (const [id, ps] of Object.entries(padstacks).slice(0, 2)) {
    console.log(' ', id, JSON.stringify(ps));
  }
  console.log('[dsn] PARSE STATS: boundary=', boundary.length, 'components=', components.length, 'wires=', wires.length, 'vias=', vias.length, 'polys=', polys.length, 'layers=', layers.length, 'unit=', unit, 'scale=', scale);
  const wlMap: Record<string, number> = {};
  for (const w of wires) { const ln = w.layer || '(empty)'; wlMap[ln] = (wlMap[ln] ?? 0) + 1; }
  console.log('[dsn] WIRES BY LAYER:', JSON.stringify(wlMap));
  const plMap: Record<string, number> = {};
  for (const p of polys) { const ln = p.layer || '(empty)'; plMap[ln] = (plMap[ln] ?? 0) + 1; }
  console.log('[dsn] POLYS BY LAYER:', JSON.stringify(plMap));
  // 新增：检查每个组件的 outline 路径数
  let totalOutlinePaths = 0, totalOutlinePoints = 0;
  for (const c of components) if (c.image?.outlinePoints) {
    totalOutlinePaths += c.image.outlinePoints.length;
    for (const op of c.image.outlinePoints) totalOutlinePoints += op.length;
  }
  console.log('[dsn] COMPONENTS: totalOutlinePaths=', totalOutlinePaths, 'totalOutlinePoints=', totalOutlinePoints);
  // 边界框路径数
  console.log('[dsn] BOUNDARY path count=', boundary.length);
  if (boundary.length >= 2) {
    let bx1=Infinity,by1=Infinity,bx2=-Infinity,by2=-Infinity;
    for(const p of boundary){if(p.x<bx1)bx1=p.x;if(p.y<by1)by1=p.y;if(p.x>bx2)bx2=p.x;if(p.y>by2)by2=p.y;}
    console.log('[dsn] boundary bbox:',bx1.toFixed(0),by1.toFixed(0),'->',bx2.toFixed(0),by2.toFixed(0),'size:',(bx2-bx1).toFixed(0),'x',(by2-by1).toFixed(0));
  }
  if (components.length > 0) {
    let cx1=Infinity,cy1=Infinity,cx2=-Infinity,cy2=-Infinity;
    for(const c of components){if(c.x<cx1)cx1=c.x;if(c.y<cy1)cy1=c.y;if(c.x>cx2)cx2=c.x;if(c.y>cy2)cy2=c.y;}
    console.log('[dsn] components bbox:',cx1.toFixed(0),cy1.toFixed(0),'->',cx2.toFixed(0),cy2.toFixed(0),'center:',((cx1+cx2)/2).toFixed(0),((cy1+cy2)/2).toFixed(0));
  }
  // 预计算组件命中盒（避免每帧 flatten outlinePoints+pins）
  const compBBoxes: { wx1: number; wx2: number; wy1: number; wy2: number }[] = [];
  for (const c of components) {
    let wx1 = c.x - 40, wx2 = c.x + 40, wy1 = c.y - 40, wy2 = c.y + 40;
    if (c.image && c.image.outlinePoints.length > 0) {
      let mnX = Infinity, mxX = -Infinity, mnY = Infinity, mxY = -Infinity;
      let hasPt = false;
      for (const path of c.image.outlinePoints) {
        for (const p of path) {
          const ax = c.x + p.x, ay = c.y + p.y;
          if (ax < mnX) mnX = ax; if (ax > mxX) mxX = ax;
          if (ay < mnY) mnY = ay; if (ay > mxY) mxY = ay;
          hasPt = true;
        }
      }
      for (const p of c.image.pins) {
        const ax = c.x + p.x, ay = c.y + p.y;
        if (ax < mnX) mnX = ax; if (ax > mxX) mxX = ax;
        if (ay < mnY) mnY = ay; if (ay > mxY) mxY = ay;
        hasPt = true;
      }
      if (hasPt) { wx1 = mnX - 10; wx2 = mxX + 10; wy1 = mnY - 10; wy2 = mxY + 10; }
    }
    compBBoxes.push({ wx1, wx2, wy1, wy2 });
  }
  return { boundary, components, compBBoxes, wires, vias, polys, padstacks, layers, dsnUnit: unit ?? 'mil', unitScale: scale, warnings };
}

function extractBoundaryPointsFromDsnts(bd: any): { x: number; y: number }[] {
  const all: { x: number; y: number }[][] = [];
  const paths = bd?.paths ?? bd?._paths ?? [];
  for (const p of paths) {
    const coords = p?.coordinates ?? p?._coordinates ?? [];
    const pts = coordPairs(coords, (p?.width ?? p?._width ?? 0) > 0);
    if (pts.length >= 2) all.push(pts);
  }
  const rects = bd?.rects ?? bd?._rects ?? [];
  for (const r of rects) {
    const x1 = r?.x1 ?? r?._x1, y1 = r?.y1 ?? r?._y1;
    const x2 = r?.x2 ?? r?._x2, y2 = r?.y2 ?? r?._y2;
    if (x1 !== undefined && y1 !== undefined && x2 !== undefined && y2 !== undefined) {
      all.push([
        { x: Number(x1), y: Number(y1) },
        { x: Number(x2), y: Number(y1) },
        { x: Number(x2), y: Number(y2) },
        { x: Number(x1), y: Number(y2) },
      ]);
    }
  }
  if (all.length === 0) {
    const others = extractPathsFromChildrenDsnts(
      typeof bd.getChildren === 'function' ? bd.getChildren() : (bd.otherChildren ?? bd._otherChildren ?? [])
    );
    for (const o of others) all.push(o);
  }
  return all[0] ?? [];
}
// 封装 outline 虚拟层（跳过不走丝印渲染的层）
const OUTLINE_SKIP_LAYER_RE = /^(silkscreen|silk|mask|signal|image)$/i;

function extractPathsFromChildrenDsnts(children: any, opts?: { skipVirtualLayer?: boolean }): { x: number; y: number }[][] {
  const result: { x: number; y: number }[][] = [];
  const skipVirtual = opts?.skipVirtualLayer ?? false;
  if (!Array.isArray(children)) return result;
  for (const c of children) {
    if (!c) continue;
    if (typeof c === 'string') {
      const pts = parseOutlineString(c);
      if (pts.length >= 2) result.push(pts);
      continue;
    }
    if (typeof c !== 'object') continue;
    if (skipVirtual) {
      const layer = c._layer ?? c.layer ?? '';
      if (layer && OUTLINE_SKIP_LAYER_RE.test(layer)) continue;
    }
    if (Array.isArray(c.coordinates) || Array.isArray(c._coordinates)) {
      const coords = c.coordinates ?? c._coordinates;
      const skipFirst = ((c.width ?? c._width ?? 0) as number) > 0;
      const pts = coordPairs(coords, skipFirst);
      if (pts.length >= 2) result.push(pts);
      continue;
    }
    if (c.x1 !== undefined && c.x2 !== undefined && c.y1 !== undefined && c.y2 !== undefined) {
      result.push([
        { x: Number(c.x1), y: Number(c.y1) }, { x: Number(c.x2), y: Number(c.y1) },
        { x: Number(c.x2), y: Number(c.y2) }, { x: Number(c.x1), y: Number(c.y2) },
      ]);
      continue;
    }
    const inner = typeof c.getChildren === 'function' ? c.getChildren() : (c.children ?? c.otherChildren ?? c._otherChildren ?? null);
    if (Array.isArray(inner)) for (const sub of extractPathsFromChildrenDsnts(inner)) result.push(sub);
  }
  return result;
}

// ---- 渲染 ----
function toPx(x: number, y: number, scale: number): { x: number; y: number } {
  return { x: x * scale, y: -y * scale };
}

function drawBoard(g: PIXI.Graphics, data: BoardData): void {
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

function drawWires(g: PIXI.Graphics, wires: WireSegment[], scale: number, enabledLayers: Set<string>, highlightIdx?: Set<number>): void {
  for (let i = 0; i < wires.length; i++) {
    const w = wires[i];
    const layerName = w.layer ?? '';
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

function drawVias(g: PIXI.Graphics, vias: ViaPoint[], scale: number, enabled: boolean, padstacks?: Record<string, PadstackDef>): void {
  if (!enabled) return;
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
    // 金属焊盘（蓝色实心）
    g.beginFill(0x66aaff, 0.85);
    g.drawCircle(p.x, p.y, padRpx);
    g.endFill();
    // 描边
    g.lineStyle(1, 0x66aaff, 0.9);
    g.drawCircle(p.x, p.y, padRpx);
    // 钻孔（深色实心，比金属焊盘深）
    if (holeRpx > 0) {
      g.beginFill(0x0a0a0a, 1);
      g.drawCircle(p.x, p.y, holeRpx);
      g.endFill();
    }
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
}

function drawPolyfills(g: PIXI.Graphics, polys: PolyfillRegion[], scale: number, enabledLayers: Set<string>): void {
  for (const poly of polys) {
    if (poly.layer && !enabledLayers.has(poly.layer)) continue;
    const { color, alpha } = layerColor(poly.layer, 'fill');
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

function drawComponent(container: PIXI.Container, comp: ComponentInstance, scale: number, padstacks: Record<string, PadstackDef>): void {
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
    let pinTotal = 0, pinHit = 0, pinNoShapes = 0, pinNoRadius = 0;
    for (const pin of comp.image.pins) {
      pinTotal++;
      const pid = pin.padstackId?.replace(/"/g, '');
      const ps = pid ? padstacks[pid] : null;
      if (ps) pinHit++;
      const shapes = ps?.shapes ?? [];
      if (shapes.length === 0) pinNoShapes++;
      if (shapes.length > 0 && !shapes.some(s => s.radius || (s.w && s.h) || s.polygon)) pinNoRadius++;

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
      // 钻孔
      const drillD = ps?.drill ?? 0;
      if (drillD > 0) {
        const drillRpx = Math.max(0.5, (drillD / 2) * scale);
        pg.beginFill(0x0a0a0a, 1);
        pg.drawCircle(0, 0, drillRpx);
        pg.endFill();
      }
      pinNode.addChild(pg);
      node.addChild(pinNode);
    }
    console.log(`[dsn] PIN RENDER: total=${pinTotal} hit=${pinHit} noShapes=${pinNoShapes} noRadius=${pinNoRadius}`);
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
  setTimeout(() => { banner.remove(); }, 8000);
  return banner;
}

// ---- Layer 切换 UI ----
function createLayerPanel(wrap: HTMLElement, layers: BoardLayer[], onChange: (enabled: Set<string>, viasOn: boolean) => void): HTMLDivElement {
  const panel = document.createElement('div');
  panel.style.cssText = `
    position:absolute;top:10px;right:10px;z-index:30;
    background:rgba(30,30,30,0.88);backdrop-filter:blur(6px);
    border:1px solid #444;border-radius:8px;padding:8px 12px;
    font-family:monospace;font-size:12px;color:#ccc;user-select:none;
    min-width:140px;max-height:80vh;overflow-y:auto;
    box-shadow:0 4px 12px rgba(0,0,0,0.5);
  `;
  panel.innerHTML = `<div style="font-weight:600;color:#eee;margin-bottom:6px;">📐 层可见性</div>`;

  const enabled = new Set<string>(layers.map(l => l.name));
  let viasOn = true;

  // Layer checkbox
  for (const layer of layers) {
    const row = document.createElement('label');
    row.style.cssText = 'display:flex;align-items:center;gap:6px;padding:3px 0;cursor:pointer;white-space:nowrap;';
    const cb = document.createElement('input');
    cb.type = 'checkbox'; cb.checked = true;
    cb.style.margin = '0';
    const swatch = document.createElement('span');
    swatch.style.cssText = `display:inline-block;width:12px;height:12px;border-radius:2px;background:#${layer.color.toString(16).padStart(6,'0')};border:1px solid #555;flex-shrink:0;`;
    const lbl = document.createElement('span'); lbl.textContent = layer.name;
    lbl.style.fontSize = '11px';
    row.appendChild(cb); row.appendChild(swatch); row.appendChild(lbl);
    row.addEventListener('change', () => {
      if (cb.checked) enabled.add(layer.name); else enabled.delete(layer.name);
      onChange(enabled, viasOn);
    });
    panel.appendChild(row);
  }

  // Via checkbox
  if (layers.length > 0 || true) {
    const sep = document.createElement('div');
    sep.style.cssText = 'height:1px;background:#333;margin:6px 0;';
    panel.appendChild(sep);
    const row = document.createElement('label');
    row.style.cssText = 'display:flex;align-items:center;gap:6px;padding:3px 0;cursor:pointer;';
    const cb = document.createElement('input'); cb.type = 'checkbox'; cb.checked = true; cb.style.margin = '0';
    const swatch = document.createElement('span');
    swatch.style.cssText = 'display:inline-block;width:12px;height:12px;border-radius:6px;background:#66aaff;border:1px solid #555;flex-shrink:0;';
    const lbl = document.createElement('span'); lbl.textContent = 'via 过孔'; lbl.style.fontSize = '11px';
    row.appendChild(cb); row.appendChild(swatch); row.appendChild(lbl);
    row.addEventListener('change', () => { viasOn = cb.checked; onChange(enabled, viasOn); });
    panel.appendChild(row);
  }

  // 全选/全不选
  const btnRow = document.createElement('div');
  btnRow.style.cssText = 'display:flex;gap:4px;margin-top:6px;';
  const mkBtn = (t: string, fn: () => void) => {
    const b = document.createElement('button');
    b.textContent = t;
    b.style.cssText = 'flex:1;padding:3px 6px;background:#333;border:1px solid #555;border-radius:4px;color:#ccc;cursor:pointer;font-size:11px;font-family:monospace;';
    b.addEventListener('click', fn);
    return b;
  };
  btnRow.appendChild(mkBtn('全选', () => { enabled.clear(); layers.forEach(l => enabled.add(l.name)); Array.from(panel.querySelectorAll('input[type=checkbox]')).forEach(cb => cb.checked = true); onChange(enabled, viasOn); }));
  btnRow.appendChild(mkBtn('全关', () => { enabled.clear(); Array.from(panel.querySelectorAll('input[type=checkbox]')).forEach(cb => cb.checked = ['via'].includes(cb.parentElement?.querySelector('span:last-child')?.textContent ?? '') || false); onChange(enabled, viasOn); }));
  panel.appendChild(btnRow);

  wrap.appendChild(panel);
  return panel;
}

function createExportPanel(wrap: HTMLElement, onPng: () => void, onSvg: () => void): void {
  const panel = document.createElement('div');
  panel.style.cssText = `
    position:absolute;top:12px;right:260px;z-index:50;
    display:flex;gap:6px;
    background:rgba(30,30,30,0.9);backdrop-filter:blur(8px);
    border:1px solid #444;border-radius:8px;padding:6px 8px;
    font-family:monospace;font-size:12px;color:#ccc;user-select:none;
  `;
  const makeBtn = (label: string, fn: () => void) => {
    const b = document.createElement('button');
    b.textContent = label;
    b.style.cssText = `
      background:#333;color:#ddd;border:1px solid #555;border-radius:5px;
      padding:4px 10px;cursor:pointer;font-family:inherit;font-size:inherit;
    `;
    b.addEventListener('mouseenter', () => { b.style.background = '#444'; });
    b.addEventListener('mouseleave', () => { b.style.background = '#333'; });
    b.addEventListener('click', fn);
    return b;
  };
  panel.appendChild(makeBtn('📥 PNG', onPng));
  panel.appendChild(makeBtn('📥 SVG', onSvg));
  wrap.appendChild(panel);
}

function buildSvgExport(data: BoardData, app: PIXI.Application, enabledLayers: Set<string>, viasOn: boolean): string {
  const b = data.boundary;
  const scale = data.unitScale * 2;
  const minX = b.points.length > 0 ? Math.min(...b.points.map(p => p.x)) : -50000;
  const maxX = b.points.length > 0 ? Math.max(...b.points.map(p => p.x)) : 50000;
  const minY = b.points.length > 0 ? Math.min(...b.points.map(p => p.y)) : -50000;
  const maxY = b.points.length > 0 ? Math.max(...b.points.map(p => p.y)) : 50000;
  const margin = 1000;
  const w = (maxX - minX + margin * 2) * scale;
  const h = (maxY - minY + margin * 2) * scale;
  const toSvgX = (x: number) => (x - minX + margin) * scale;
  const toSvgY = (y: number) => (maxY - y + margin) * scale;

  let svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">\n`;
  svg += `<rect width="100%" height="100%" fill="#1e1e1e"/>\n`;

  // boundary
  if (b.points.length > 2) {
    const pts = b.points.map(p => `${toSvgX(p.x)},${toSvgY(p.y)}`).join(' ');
    svg += `<polygon points="${pts}" fill="#2a2a2a" stroke="#888" stroke-width="1.5"/>\n`;
  }

  // wires by layer
  for (const layer of data.layers) {
    if (!enabledLayers.has(layer.name)) continue;
    const color = layerColor(layer.name);
    for (const w of layer.wires) {
      if (w.points.length < 2) continue;
      const pts = w.points.map(p => `${toSvgX(p.x)},${toSvgY(p.y)}`).join(' ');
      svg += `<polyline points="${pts}" fill="none" stroke="#${color.toString(16).padStart(6, '0')}" stroke-width="${Math.max(1, (w.width ?? 10) * scale * 0.8)}" stroke-linecap="round"/>\n`;
    }
  }

  // vias
  if (viasOn) {
    for (const v of data.vias) {
      svg += `<circle cx="${toSvgX(v.x)}" cy="${toSvgY(v.y)}" r="${Math.max(2, 8 * scale)}" fill="#66aaff" stroke="#66aaff" stroke-width="1"/>\n`;
      svg += `<circle cx="${toSvgX(v.x)}" cy="${toSvgY(v.y)}" r="${Math.max(1, 4 * scale)}" fill="#1e1e1e"/>\n`;
    }
  }

  // components
  for (const c of data.components) {
    const color = c.side === 'back' ? '#5b9bd5' : '#81c784';
    // bbox
    let minCx = c.x - 50, maxCx = c.x + 50, minCy = c.y - 50, maxCy = c.y + 50;
    if (c.image) {
      for (const p of c.image.pins) {
        minCx = Math.min(minCx, p.x); maxCx = Math.max(maxCx, p.x);
        minCy = Math.min(minCy, p.y); maxCy = Math.max(maxCy, p.y);
      }
      for (const path of c.image.outlinePoints) for (const p of path) {
        minCx = Math.min(minCx, p.x); maxCx = Math.max(maxCx, p.x);
        minCy = Math.min(minCy, p.y); maxCy = Math.max(maxCy, p.y);
      }
    }
    const cx = (minCx + maxCx) / 2, cy = (minCy + maxCy) / 2;
    const hw = (maxCx - minCx) / 2, hh = (maxCy - minCy) / 2;
    svg += `<rect x="${toSvgX(cx - hw)}" y="${toSvgY(cy + hh)}" width="${hw * 2 * scale}" height="${hh * 2 * scale}" fill="${color}" fill-opacity="0.5" stroke="${color}" stroke-width="1"/>\n`;
    // refdes
    const fontSize = Math.max(8, 12 * scale);
    svg += `<text x="${toSvgX(c.x)}" y="${toSvgY(c.y) + fontSize / 3}" fill="#d6ffd6" font-family="monospace" font-size="${fontSize}" text-anchor="middle">${c.refdes}</text>\n`;
    // pins
    if (c.image) {
      for (const p of c.image.pins) {
        svg += `<circle cx="${toSvgX(p.x)}" cy="${toSvgY(p.y)}" r="${Math.max(1.5, 5 * scale)}" fill="#ffeb99"/>\n`;
      }
    }
  }

  svg += `</svg>`;
  return svg;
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

function createStatusBar(wrap: HTMLElement): { el: HTMLDivElement; update: (zoom: number, wx: number, wy: number, unit: string) => void } {
  const el = document.createElement('div');
  el.style.cssText = `
    position:absolute;left:10px;bottom:10px;z-index:30;
    background:rgba(30,30,30,0.88);backdrop-filter:blur(6px);
    border:1px solid #444;border-radius:6px;padding:4px 10px;
    font-family:monospace;font-size:11px;color:#aaa;user-select:none;
    box-shadow:0 2px 8px rgba(0,0,0,0.5);
  `;
  el.textContent = '—';
  wrap.appendChild(el);
  const update = (zoom: number, wx: number, wy: number, unit: string) => {
    const u = unit.toLowerCase().replace(/s$/, '');
    let x = wx, y = wy;
    if (u === 'mil') { x = wx; y = wy; }
    else if (u === 'mm') { x = wx * 25.4 / 1000; y = wy * 25.4 / 1000; }
    else if (u === 'in') { x = wx / 1000; y = wy / 1000; }
    el.textContent = `缩放 ${zoom.toFixed(2)}×  |  X ${x.toFixed(2)} ${u}  |  Y ${y.toFixed(2)} ${u}`;
  };
  return { el, update };
}

function createHoverTooltip(wrap: HTMLElement): { el: HTMLDivElement; show: (x: number, y: number, html: string) => void; hide: () => void } {
  const el = document.createElement('div');
  el.style.cssText = `
    position:absolute;z-index:40;pointer-events:none;display:none;
    background:rgba(30,30,30,0.95);backdrop-filter:blur(6px);
    border:1px solid #555;border-radius:6px;padding:6px 10px;
    font-family:monospace;font-size:11px;color:#eee;line-height:1.6;
    box-shadow:0 4px 12px rgba(0,0,0,0.6);max-width:280px;white-space:pre-wrap;
  `;
  wrap.appendChild(el);
  const show = (x: number, y: number, html: string) => {
    el.innerHTML = html;
    el.style.display = 'block';
    const ew = el.offsetWidth, eh = el.offsetHeight;
    const vw = wrap.clientWidth, vh = wrap.clientHeight;
    let left = x + 12, top = y + 12;
    if (left + ew > vw - 4) left = x - ew - 8;
    if (top + eh > vh - 4) top = y - eh - 8;
    el.style.left = Math.max(4, left) + 'px';
    el.style.top = Math.max(4, top) + 'px';
  };
  const hide = () => { el.style.display = 'none'; };
  return { el, show, hide };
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
  let layerPanel: HTMLDivElement | null = null;
  let statusBar: HTMLDivElement | null = null;
  let tooltip: HTMLDivElement | null = null;
  let tooltipAPI: ReturnType<typeof createHoverTooltip> | null = null;
  let statusAPI: ReturnType<typeof createStatusBar> | null = null;
  let hoverHighlight: PIXI.Graphics | null = null;
  let hoverCompRef: string | null = null;
  let hoverHighlightWires: Set<number> = new Set();  // 高亮走线索引
  let hoverOutlineRef: PIXI.Graphics | null = null;

  // 渲染状态
  let boardData: BoardData | null = null;
  let enabledLayers = new Set<string>();
  let viasOn = true;

  function clearOverlays() {
    warnBanner?.remove(); warnBanner = null;
    emptyHint?.remove(); emptyHint = null;
    layerPanel?.remove(); layerPanel = null;
    tooltip?.remove(); tooltip = null; tooltipAPI = null;
    hoverHighlight = null; hoverCompRef = null;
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
  let lastHoverWiresRef = '';  // 上次高亮集合的序列化签名，变了才重建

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

    // 过孔
    const vg = new PIXI.Graphics();
    drawVias(vg, boardData.vias, boardData.unitScale, viasOn, boardData.padstacks);
    container.addChild(vg);

    // 布线（基础层，无 hover 高亮）
    const wg = new PIXI.Graphics();
    drawWires(wg, boardData.wires, boardData.unitScale, enabledLayers);
    container.addChild(wg);

    // 器件
    for (const comp of boardData.components) {
      const cnode = new PIXI.Container();
      drawComponent(cnode, comp, boardData.unitScale, boardData.padstacks);
      container.addChild(cnode);
    }
    return container;
  }

  function buildWireHighlight(): PIXI.Graphics {
    const g = new PIXI.Graphics();
    if (hoverHighlightWires.size === 0) return g;
    // 只画高亮的那些 segment（金色双层粗线）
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

    // 重建基础层（layer/vias toggle 时都走这里）
    if (cachedBaseLayer) { cachedBaseLayer.destroy({ children: true }); cachedBaseLayer = null; }
    cachedBaseLayer = buildBaseLayer();
    viewport.addChild(cachedBaseLayer);

    // 清空 hover 相关缓存
    if (cachedWireHighlight) { cachedWireHighlight.destroy(); cachedWireHighlight = null; }
    lastHoverWiresRef = '';
  }

  // hover overlay 只改这一层，不动 base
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
      enabledLayers = new Set(data.layers.map(l => l.name));
      viasOn = true;

      if (data.warnings.length > 0) {
        warnBanner = showWarnBanner(wrap, data.warnings);
      }

      if (data.boundary.length === 0 && data.components.length === 0 && data.wires.length === 0 && data.vias.length === 0 && data.polys.length === 0) {
        emptyHint = showEmptyHint(wrap, '未找到可渲染的图形数据');
        return;
      }

      // Layer 切换面板
      if (data.layers.length > 0 || data.vias.length > 0 || data.polys.length > 0) {
        layerPanel = createLayerPanel(wrap, data.layers, (set, v) => {
          enabledLayers = set; viasOn = v; rerenderLayers();
        });
      }

      // --- 键盘快捷键 ---
      if (!(window as any).__dsnKeyHandlerRegistered) {
        (window as any).__dsnKeyHandlerRegistered = true;
        const onKey = (ev: KeyboardEvent) => {
          if (!boardData || !layerPanel) return;
          const layers = boardData.layers;
          const key = ev.key.toLowerCase();
          // 不要拦截输入框
          const target = ev.target as HTMLElement;
          if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA')) return;

          if (/^[1-9]$/.test(key)) {
            const idx = parseInt(key, 10) - 1;
            if (idx < layers.length) {
              const name = layers[idx].name;
              if (enabledLayers.has(name)) enabledLayers.delete(name); else enabledLayers.add(name);
              syncLayerPanelCheckboxes();
              rerenderLayers();
            }
          } else if (key === '0') {
            enabledLayers.clear();
            viasOn = false;
            syncLayerPanelCheckboxes();
            rerenderLayers();
          } else if (key === 'a') {
            enabledLayers = new Set(layers.map(l => l.name));
            viasOn = true;
            syncLayerPanelCheckboxes();
            rerenderLayers();
          } else if (key === 'v') {
            viasOn = !viasOn;
            syncLayerPanelCheckboxes();
            rerenderLayers();
          } else if (key === 'f') {
            // 切换 fill：全开 ↔ 全关
            const hasAll = layers.every(l => enabledLayers.has(l.name));
            if (hasAll) enabledLayers.clear();
            else layers.forEach(l => enabledLayers.add(l.name));
            syncLayerPanelCheckboxes();
            rerenderLayers();
          } else if (key === 'e') {
            // 导出 PNG
            if (app) {
              const png = app.renderer.plugins.extract.image(app.stage, 'image/png', 1);
              const a = document.createElement('a');
              a.href = png.src; a.download = 'dsn-preview.png'; a.click();
            }
          } else if (key === 'escape') {
            // ESC 隐藏 tooltip
            if (tooltipAPI) tooltipAPI.hide();
          }
        };
        window.addEventListener('keydown', onKey);
      }

      function syncLayerPanelCheckboxes() {
        if (!layerPanel || !boardData) return;
        const cbs = layerPanel.querySelectorAll('label input[type=checkbox]');
        const layers = boardData.layers;
        for (let i = 0; i < layers.length && i < cbs.length; i++) {
          (cbs[i] as HTMLInputElement).checked = enabledLayers.has(layers[i].name);
        }
        if (cbs.length > layers.length) {
          // 最后一个 checkbox 是 via
          const viaCb = cbs[layers.length] as HTMLInputElement | undefined;
          if (viaCb) viaCb.checked = viasOn;
        }
      }

      // 导出按钮
      createExportPanel(wrap, () => {
        const png = app.renderer.plugins.extract.image(app.stage, 'image/png', 1);
        const a = document.createElement('a');
        a.href = png.src; a.download = 'dsn-preview.png'; a.click();
      }, () => {
        // SVG 导出：基于 boundary + components + wires 的简化矢量
        const svg = buildSvgExport(data, app, enabledLayers, viasOn);
        const blob = new Blob([svg], { type: 'image/svg+xml' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url; a.download = 'dsn-preview.svg'; a.click();
        URL.revokeObjectURL(url);
      });

      // 板框
      const boardLayer = new PIXI.Container();
      const bg = new PIXI.Graphics();
      bg.beginFill(0x1e1e1e, 1);
      bg.drawRect(-50000, -50000, 100000, 100000);
      bg.endFill();
      boardLayer.addChild(bg);
      const bd = new PIXI.Graphics();
      drawBoard(bd, data);
      boardLayer.addChild(bd);
      viewport.addChild(boardLayer);

      // 铜皮 polyfill
      if (data.polys.length > 0) {
        const polyContainer = new PIXI.Container();
        const pg = new PIXI.Graphics();
        drawPolyfills(pg, data.polys, data.unitScale, enabledLayers);
        polyContainer.addChild(pg);
        viewport.addChild(polyContainer);
      }

      // 过孔
      if (data.vias.length > 0) {
        const viaLayer = new PIXI.Container();
        const vg = new PIXI.Graphics();
        drawVias(vg, data.vias, data.unitScale, true, data.padstacks);
        viaLayer.addChild(vg);
        viewport.addChild(viaLayer);
      }

      // 布线
      if (data.wires.length > 0) {
        const wiresContainer = new PIXI.Container();
        const wg = new PIXI.Graphics();
        drawWires(wg, data.wires, data.unitScale, enabledLayers, hoverHighlightWires);
        wiresContainer.addChild(wg);
        viewport.addChild(wiresContainer);
      }

      // 器件
      const compLayer = new PIXI.Container();
      for (const comp of data.components) {
        drawComponent(compLayer, comp, data.unitScale, data.padstacks);
      }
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
      accumulate(data.wires.map(w => ({ x: w.x1, y: w.y1 })));
      accumulate(data.vias.map(v => ({ x: v.x, y: v.y })));
      for (const poly of data.polys) for (const p of poly.points) accumulate([p]);

      if (isFinite(minX) && (maxX - minX) > 1 && (maxY - minY) > 1) {
        console.log('[dsn] fit bbox px:', minX.toFixed(0), minY.toFixed(0), '->', maxX.toFixed(0), maxY.toFixed(0), 'size:', (maxX-minX).toFixed(0), 'x', (maxY-minY).toFixed(0));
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

      // 初始状态栏
      const initZoom = viewport.scale.x;
      statusAPI.update(initZoom, 0, 0, data.dsnUnit);

      // viewport 不传 events，zoomed/moved 事件不会派发
      // ticker 里每帧都在更新 status bar 坐标和 hover 检测，足够

      // 鼠标移动更新坐标 + hover 检测
      const canvas = app.view as HTMLCanvasElement;
      canvas.style.cursor = 'crosshair';

      // 清空 hover 状态 + 清除 overlay（不动 base layer）
      function clearHover() {
        let changed = false;
        if (hoverCompRef) { hoverCompRef = null; hoverHighlightWires.clear(); changed = true; }
        if (hoverViaIdx >= 0) { hoverViaIdx = -1; changed = true; }
        if (changed) ensureHoverOverlay();
        tooltipAPI?.hide();
        if (hoverOutlineRef && viewport) {
          viewport.removeChild(hoverOutlineRef);
          hoverOutlineRef.destroy();
          hoverOutlineRef = null;
        }
      }

      // 用 ticker 驱动 hover 检测：预计算 bbox + 鼠标静止跳过 + 拖拽时跳过
      let domMouseX = -1, domMouseY = -1;
      let dragging = false, dragStartX = 0, dragStartY = 0, vpStartX = 0, vpStartY = 0;
      let hoverViaIdx = -1;
      let lastMilX = NaN, lastMilY = NaN, lastScale = NaN;  // 避免 statusAPI 重复更新

      // 滚轮缩放：以鼠标位置为中心
      canvas.addEventListener('wheel', (e) => {
        e.preventDefault();
        if (!viewport) return;
        const rect = canvas.getBoundingClientRect();
        const mx = e.clientX - rect.left, my = e.clientY - rect.top;
        const prevScale = viewport.scale.x;
        const factor = e.deltaY > 0 ? 0.9 : 1.1;
        const newScale = Math.max(0.01, Math.min(20, prevScale * factor));
        // 把鼠标点从旧缩放映射到新缩放
        const wp = viewport.toWorld({ x: mx, y: my });
        viewport.scale.set(newScale);
        const wp2 = viewport.toWorld({ x: mx, y: my });
        viewport.position.x += (wp2.x - wp.x) * newScale;
        viewport.position.y += (wp2.y - wp.y) * newScale;
      }, { passive: false });

      // 左键拖拽平移
      canvas.addEventListener('pointerdown', (e) => {
        if (e.button !== 0) return;
        dragging = true;
        dragStartX = e.clientX; dragStartY = e.clientY;
        vpStartX = viewport.position.x; vpStartY = viewport.position.y;
        canvas.setPointerCapture(e.pointerId);
      });
      canvas.addEventListener('pointermove', (e) => {
        const rect = canvas.getBoundingClientRect();
        domMouseX = e.clientX - rect.left;
        domMouseY = e.clientY - rect.top;
        if (!dragging || !viewport) return;
        const dx = (e.clientX - dragStartX);
        const dy = (e.clientY - dragStartY);
        viewport.position.x = vpStartX + dx;
        viewport.position.y = vpStartY + dy;
      });
      canvas.addEventListener('pointerup', () => { dragging = false; });
      canvas.addEventListener('pointercancel', () => { dragging = false; });

      canvas.addEventListener('mouseleave', () => { clearHover(); });

      app.ticker.add(() => {
        if (!viewport || !boardData || !statusAPI) return;
        if (domMouseX < 0 || dragging) return;  // 鼠标未到位或正在拖拽 → 跳过

        const wp = viewport.toWorld({ x: domMouseX, y: domMouseY });
        const milX = wp.x / boardData.unitScale;
        const milY = -wp.y / boardData.unitScale;
        const curScale = viewport.scale.x;

        // status 只在值变了才更新（每帧调等于 60fps DOM 更新）
        if (milX !== lastMilX || milY !== lastMilY || curScale !== lastScale) {
          lastMilX = milX; lastMilY = milY; lastScale = curScale;
          statusAPI.update(curScale, milX, milY, boardData.dsnUnit);
        }

        // hover 器件检测：用预计算的 bbox（parse 时一次性算好）
        let hitIdx = -1;
        const bboxes = boardData.compBBoxes;
        for (let i = 0; i < bboxes.length; i++) {
          const b = bboxes[i];
          if (milX >= b.wx1 && milX <= b.wx2 && milY >= b.wy1 && milY <= b.wy2) { hitIdx = i; break; }
        }

        if (hitIdx >= 0) {
          const hit = boardData.components[hitIdx];
          if (hoverCompRef === hit.refdes) return;  // 目标没变就不动
          hoverCompRef = hit.refdes;

          // via 清空
          if (hoverViaIdx >= 0) { hoverViaIdx = -1; }

          const pinPts: { x: number; y: number }[] = [];
          if (hit.image) for (const p of hit.image.pins) pinPts.push({ x: hit.x + p.x, y: hit.y + p.y });

          const HIT_WIRE_TOL = 60;
          hoverHighlightWires.clear();
          for (let i = 0; i < boardData.wires.length; i++) {
            const w = boardData.wires[i];
            for (const pt of pinPts) {
              if (nearSegmentEndpoint(pt.x, pt.y, w, HIT_WIRE_TOL)) {
                hoverHighlightWires.add(i); break;
              }
            }
          }

          // 金色 outline 高亮
          if (hoverOutlineRef && viewport) { viewport.removeChild(hoverOutlineRef); hoverOutlineRef.destroy(); }
          const outline = new PIXI.Graphics();
          hoverOutlineRef = outline;
          if (hit.image?.outlinePoints?.length) {
            const s = boardData.unitScale;
            outline.lineStyle(2, 0xffcc33, 0.9);
            for (const path of hit.image.outlinePoints) {
              const first = { x: (hit.x + path[0].x) * s, y: -(hit.y + path[0].y) * s };
              outline.moveTo(first.x, first.y);
              for (let i = 1; i < path.length; i++) {
                const pt = { x: (hit.x + path[i].x) * s, y: -(hit.y + path[i].y) * s };
                outline.lineTo(pt.x, pt.y);
              }
              outline.closePath();
            }
            outline.lineStyle(5, 0xffcc33, 0.3);
            for (const path of hit.image.outlinePoints) {
              const first = { x: (hit.x + path[0].x) * s, y: -(hit.y + path[0].y) * s };
              outline.moveTo(first.x, first.y);
              for (let i = 1; i < path.length; i++) {
                const pt = { x: (hit.x + path[i].x) * s, y: -(hit.y + path[i].y) * s };
                outline.lineTo(pt.x, pt.y);
              }
              outline.closePath();
            }
          } else {
            const box = 50 * boardData.unitScale;
            outline.lineStyle(2, 0xffcc33, 0.9);
            outline.drawRect(hit.x * boardData.unitScale - box, -hit.y * boardData.unitScale - box, box * 2, box * 2);
            outline.lineStyle(5, 0xffcc33, 0.3);
            outline.drawRect(hit.x * boardData.unitScale - box, -hit.y * boardData.unitScale - box, box * 2, box * 2);
          }
          viewport.addChild(outline);

          ensureHoverOverlay();

          const hitBack = hit.side === 'back' ? '底层' : '顶层';
          const pinCount = hit.image?.pins.length ?? 0;
          const html = `<b style="color:#9ec">${hit.refdes}</b>  ·  ${hitBack}\n位置: ${hit.x.toFixed(2)}, ${hit.y.toFixed(2)} mil\n旋转: ${hit.rotation}°\n焊盘数: ${pinCount}`
            + (hit.image?.imageId ? `\n封装: ${hit.image.imageId}` : '')
            + (hoverHighlightWires.size > 0 ? `\n近邻走线: ${hoverHighlightWires.size} 段` : '');
          tooltipAPI?.show(domMouseX, domMouseY, html);
        } else {
          // 没命中组件 → 试试 via
          const VIA_TOL = 25;
          let viaHit = -1;
          for (let i = 0; i < boardData.vias.length; i++) {
            const v = boardData.vias[i];
            const dx = Math.abs(milX - v.x), dy = Math.abs(milY - v.y);
            if (dx < VIA_TOL && dy < VIA_TOL) { viaHit = i; break; }
          }

          if (viaHit >= 0) {
            if (hoverViaIdx === viaHit) return;  // 没变
            hoverViaIdx = viaHit;
            if (hoverCompRef) { hoverCompRef = null; hoverHighlightWires.clear(); ensureHoverOverlay(); }

            if (hoverOutlineRef && viewport) { viewport.removeChild(hoverOutlineRef); hoverOutlineRef.destroy(); }
            const v = boardData.vias[viaHit];
            const vg = new PIXI.Graphics();
            hoverOutlineRef = vg;
            const vpx = v.x * boardData.unitScale, vpy = -v.y * boardData.unitScale;
            const ringR = Math.max(10, v.padstack ? 18 : 12) * boardData.unitScale;
            vg.lineStyle(3, 0xffcc33, 1);
            vg.drawCircle(vpx, vpy, ringR);
            vg.lineStyle(6, 0xffcc33, 0.3);
            vg.drawCircle(vpx, vpy, ringR);
            viewport.addChild(vg);

            ensureHoverOverlay();

            const html = `<b style="color:#9ec">过孔 Via</b>\n位置: ${v.x.toFixed(2)}, ${v.y.toFixed(2)} mil`
              + (v.padstack ? `\n焊盘: ${v.padstack}` : '')
              + (v.startLayer || v.endLayer ? `\n层: ${v.startLayer ?? '?'} → ${v.endLayer ?? '?'}` : '');
            tooltipAPI?.show(domMouseX, domMouseY, html);
          } else {
            // 都没命中 → 清空 hover
            if (hoverCompRef || hoverViaIdx >= 0 || hoverHighlightWires.size > 0) clearHover();
          }
        }
      });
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

(window as any).DSH_DSN_PREVIEW = (opts: { dsnText: string; container?: string | HTMLElement }) => {
  const container = typeof opts.container === 'string'
    ? document.querySelector(opts.container) ?? document.getElementById('app')
    : opts.container ?? document.getElementById('app');
  if (!container) { console.error('[dsn-preview] no container found'); return null; }
  const wrap = DsnPreview({ dsnText: opts.dsnText });
  container.appendChild(wrap);
  return wrap;
};

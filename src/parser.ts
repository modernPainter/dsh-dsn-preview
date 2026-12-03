import { parseNumber, getUnitToPx, layerColor, normalizeLayerName } from './constants.js';
import type {
  FootprintShape, ComponentInstance, WireSegment, ViaPoint,
  PadstackDef, PolyfillRegion, BoardLayer, BoardData,
} from './types.js';
import { parseSpectraDsn } from 'dsnts';

// ---- 极简 S-expr 兜底解析 ----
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

// ---- 封装 outline 虚拟层过滤 ----
const OUTLINE_SKIP_LAYER_RE = /^(silkscreen|silk|mask|signal|image)$/i;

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
function inferPinRotations(
  imageId: string,
  pins: { x: number; y: number; pinId?: string; rotation?: number; padstackId?: string }[],
): void {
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
      const horizEdge = Math.abs(dx) > Math.abs(dy);
      // 需要 padstack 长轴沿所在边的**法向**
      // 左侧/右侧: 法向是 X → padstack 应该长轴 X
      // 顶部/底部: 法向是 Y → padstack 应该长轴 Y
      const targetAxis = horizEdge ? 'x' : 'y';
      if (longAxis !== targetAxis) {
        // padstack 原生长轴跟目标不一样 → 转 90°
        p.rotation = 90;
      }
    } else {
      // 两端分布（Res/SOT）
      const isHoriz = sx > sy; // 水平两端（Res 横着）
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

    // 2) 再从 S-expr (drill ...) 或 (hole ...) 读 — KiCad 用 (hole)，via 用 (drill)
    const drillKeywords = ['drill', 'hole'];
    for (const kw of drillKeywords) {
      const drillRes = findChildrenByToken(body, kw, 0, body.length);
      for (const [ds, de] of drillRes) {
        const db = body.slice(ds + 2, de);
        const clean = db.filter(t => t !== '(' && t !== ')');
        // (drill diameter 400) 或 (drill 400)
        const diamIdx = clean.findIndex(t => String(t).toLowerCase() === 'diameter');
        const numTokens = diamIdx >= 0 ? clean.slice(diamIdx + 1) : clean;
        for (const t of numTokens) {
          const n = parseNumber(t);
          if (Number.isFinite(n) && String(t) !== String(n)) { drill = n; break; }
        }
        if (drill) break;
      }
      if (drill) break;
    }

    // 3) KiCad padstack 名字规则（fallback）— 只对 [A] 全层 pad 生效
    //    [T]=top only, [B]=bottom only 都是 SMD，无孔！
    if (!drill) {
      // Round[A]Pad_1600_um → [A]=全层(PTH), diameter=1600, hole = 1600
      const roundMatch = id.match(/Round\[A\]Pad_(\d+(?:\.\d+)?)_/i);
      if (roundMatch) {
        const d = Number(roundMatch[1]);
        if (d > 0) drill = d;
      }
      // Rect[A]Pad_1016x600_um → [A]=全层(PTH), hole 取短边
      const rectMatch = id.match(/Rect\[A\]Pad_(\d+(?:\.\d+)?)x(\d+(?:\.\d+)?)_/i);
      if (rectMatch) {
        const a = Number(rectMatch[1]), b = Number(rectMatch[2]);
        drill = Math.min(a, b);
      }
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

// ---- 从 S-expr tokenizer 拿 via 坐标 ----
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
  if (viaRes.length > 0) {
    const sample = tokens.slice(viaRes[0][0], Math.min(viaRes[0][1] + 1, tokens.length));
    console.log('[dsn] first via raw tokens:', sample.slice(0, 40));
  }
  for (let i = 0; i < viaRes.length && i < vias.length; i++) {
    const [vs, ve] = viaRes[i];
    const body = tokens.slice(vs + 2, ve);
    const sl = findChildrenByToken(body, 'start_layer');
    const el = findChildrenByToken(body, 'end_layer');
    if (sl.length > 0) {
      const sb = body.slice(sl[0][0] + 2, sl[0][1]);
      if (sb.length > 0) vias[i].startLayer = normalizeLayerName(String(sb[0]).replace(/"/g, ''));
    }
    if (el.length > 0) {
      const eb = body.slice(el[0][0] + 2, el[0][1]);
      if (eb.length > 0) vias[i].endLayer = normalizeLayerName(String(eb[0]).replace(/"/g, ''));
    }
    // KiCad DSN: (layers F.Cu B.Cu) — 两层分别就是 start 和 end
    const lr = findChildrenByToken(body, 'layers');
    if (lr.length > 0 && !vias[i].startLayer && !vias[i].endLayer) {
      const lb = body.slice(lr[0][0] + 2, lr[0][1]);
      const names = lb.filter(t => t !== '(' && t !== ')').map(t => normalizeLayerName(String(t).replace(/"/g, '')));
      if (names.length >= 1) vias[i].startLayer = names[0];
      if (names.length >= 2) vias[i].endLayer = names[names.length - 1];
    }
    // KiCad DSN: (from F.Cu) (to B.Cu)
    if (!vias[i].startLayer) {
      const fr = findChildrenByToken(body, 'from');
      if (fr.length > 0) {
        const fb = body.slice(fr[0][0] + 2, fr[0][1]);
        if (fb.length > 0) vias[i].startLayer = normalizeLayerName(String(fb[0]).replace(/"/g, ''));
      }
    }
    if (!vias[i].endLayer) {
      const tr = findChildrenByToken(body, 'to');
      if (tr.length > 0) {
        const tb = body.slice(tr[0][0] + 2, tr[0][1]);
        if (tb.length > 0) vias[i].endLayer = normalizeLayerName(String(tb[0]).replace(/"/g, ''));
      }
    }
  }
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

// ---- 主解析 ----
export async function parseBoard(dsnText: string): Promise<BoardData> {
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
        if (pathLayer && OUTLINE_SKIP_LAYER_RE.test(pathLayer)) continue;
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
      if (layer && OUTLINE_SKIP_LAYER_RE.test(layer)) continue;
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
        if (p.layer && OUTLINE_SKIP_LAYER_RE.test(p.layer)) continue;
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

    wires.push(...tokenWires.filter(w => !OUTLINE_SKIP_LAYER_RE.test(w.layer)));
    for (const w of tokenWires) if (w.layer && !OUTLINE_SKIP_LAYER_RE.test(w.layer)) layerSet.add(w.layer);
    for (const p of tokenPolys) {
      if (p.layer && OUTLINE_SKIP_LAYER_RE.test(p.layer)) continue;
      polys.push(p); if (p.layer) layerSet.add(p.layer);
    }
  }

  // 构建 layers 列表（标准化层名）
  const layers: BoardLayer[] = [];
  const seen = new Set<string>();
  for (const raw of Array.from(layerSet)) {
    if (!raw) continue;
    const name = normalizeLayerName(raw);
    if (seen.has(name)) continue;
    seen.add(name);
    const { color, alpha } = layerColor(name);
    layers.push({ name, type: '', color, alpha });
  }

  const scale = getUnitToPx(unit);
  if (components.length === 0 && boundary.length === 0 && wires.length === 0 && vias.length === 0) {
    warnings.push('文件中未识别到任何有效图形数据');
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

  // wire bbox：线宽 + 2 mil 命中缓冲（仅用于单击命中）
  const wireBBoxes: { wx1: number; wx2: number; wy1: number; wy2: number }[] = [];
  for (const w of wires) {
    const tol = Math.max(2, (w.width ?? 10) / 2 + 2);
    const wx1 = Math.min(w.x1, w.x2) - tol;
    const wx2 = Math.max(w.x1, w.x2) + tol;
    const wy1 = Math.min(w.y1, w.y2) - tol;
    const wy2 = Math.max(w.y1, w.y2) + tol;
    wireBBoxes.push({ wx1, wx2, wy1, wy2 });
  }

  // via bbox：固定半径 25 mil
  const viaBBoxes: { wx1: number; wx2: number; wy1: number; wy2: number }[] = [];
  for (const v of vias) {
    const R = 25;
    viaBBoxes.push({ wx1: v.x - R, wx2: v.x + R, wy1: v.y - R, wy2: v.y + R });
  }

  // DEBUG
  console.log('[dsn] layers:', layers.map(l => l.name));
  console.log('[dsn] vias sample:', vias.slice(0, 5));
  const padWithDrill = Object.fromEntries(Object.entries(padstacks).filter(([k,ps]) => ps.drill && ps.drill > 0));
  console.log('[dsn] padstacks with drill:', padWithDrill);
  console.log('[dsn] vias with no start/end:', vias.filter(v => !v.startLayer && !v.endLayer).length, '/', vias.length);
  // component pin padstack 名字采样
  const compPadNames = new Set<string>();
  for (const c of components) if (c.image) for (const p of c.image.pins) if (p.padstackId) compPadNames.add(p.padstackId.replace(/"/g,''));
  const allPadNames = Object.keys(padstacks);
  console.log('[dsn] comp padstack sample:', [...compPadNames].slice(0, 10));
  console.log('[dsn] all padstacks:', allPadNames.length, 'total, all names:', allPadNames);
  console.log('[dsn] comp padstacks vs padstacks:', [...compPadNames].filter(n => !padstacks[n]).length, 'missing padstacks');
  // bottom_copper 层数据量
  const bottomWires = wires.filter(w => normalizeLayerName(w.layer) === 'bottom_copper');
  const bottomPolys = polys.filter(p => normalizeLayerName(p.layer) === 'bottom_copper');
  const backComps = components.filter(c => c.side === 'back');
  console.log('[dsn] bottom_copper data:', { wires: bottomWires.length, polys: bottomPolys.length, backComponents: backComps.length, backCompRefdes: backComps.slice(0, 5).map(c => c.refdes) });
  // 所有 back 组件的 x 范围
  if (backComps.length > 0) {
    let minX = Infinity, maxX = -Infinity;
    for (const c of backComps) { minX = Math.min(minX, c.x); maxX = Math.max(maxX, c.x); }
    console.log('[dsn] back comps x range:', minX, '->', maxX);
  }

  return { boundary, components, compBBoxes, wires, wireBBoxes, vias, viaBBoxes, polys, padstacks, layers, dsnUnit: unit ?? 'mil', unitScale: scale, warnings };
}

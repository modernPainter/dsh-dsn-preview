import type { WireSegment } from './types.js';

/** 原始 DSN 单位 → mil 换算 */
export const UNIT_TO_MIL: Record<string, number> = {
  mil: 1,
  um: 1 / 25.4,
  mm: 1000 / 25.4,
  'in': 1000,
  inch: 1000,
  cm: 1000 / 2.54,
  m: 1000000 / 25.4,
};

/** 渲染放大系数 */
export const RENDER_SCALE = 2;

export function getUnitToPx(unit: string | undefined): number {
  const u = (unit || 'mil').toLowerCase().replace(/s$/, '');
  return (UNIT_TO_MIL[u] ?? UNIT_TO_MIL.mil) * RENDER_SCALE;
}

export function parseNumber(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : NaN;
}

/**
 * layer → {color, alpha} 映射（按名字前缀分类）
 * wireAlpha 给布线（鲜艳饱和），fillAlpha 给铜皮（透明不挡线）
 */
const LAYER_COLOR_MAP: Array<{
  match: RegExp;
  color: number;
  wireAlpha: number;
  fillAlpha: number;
}> = [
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

export function layerColor(
  name: string,
  mode: 'wire' | 'fill' = 'wire',
): { color: number; alpha: number } {
  for (const rule of LAYER_COLOR_MAP) {
    if (rule.match.test(name)) {
      return { color: rule.color, alpha: mode === 'fill' ? rule.fillAlpha : rule.wireAlpha };
    }
  }
  return { color: 0xbbbbbb, alpha: mode === 'fill' ? 0.2 : 0.85 };
}

export function nearSegmentEndpoint(
  px: number, py: number,
  s: WireSegment, tol: number,
): boolean {
  const dx1 = Math.abs(s.x1 - px), dy1 = Math.abs(s.y1 - py);
  const dx2 = Math.abs(s.x2 - px), dy2 = Math.abs(s.y2 - py);
  return (dx1 < tol && dy1 < tol) || (dx2 < tol && dy2 < tol);
}

/**
 * 标准化层名：DSN/KiCad 多种写法 → 统一小写
 * F.Cu / top / top_copper / F.Cu → top_copper
 * B.Cu / bottom / bottom_copper / B.Cu → bottom_copper
 * In1.Cu / inner.1 / In1 → in1.cu
 */
export function normalizeLayerName(raw: string | undefined | null): string {
  if (!raw) return '';
  const n = raw.toLowerCase().trim();
  // KiCad F.Cu / B.Cu
  if (n === 'f.cu' || n === 'top' || n === 'top_copper') return 'top_copper';
  if (n === 'b.cu' || n === 'bottom' || n === 'bottom_copper' || n === 'back') return 'bottom_copper';
  // inner layer: In1.Cu / in1.cu / inner.1 / in1
  const m1 = n.match(/^(in|inner)[.\-_ ]?(\d+)/);
  if (m1) return `in${m1[2]}.cu`;
  const m2 = n.match(/^(\d+)[.\-_ ]?(cu|copper|inner)/);
  if (m2) return `in${m2[1]}.cu`;
  return n;
}

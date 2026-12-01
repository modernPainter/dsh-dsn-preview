import fs from 'fs';
import { parseSpectraDsn } from 'dsnts';

const dsn = fs.readFileSync('C:\\Users\\ws\\Desktop\\video.dsn', 'utf8');
const r = parseSpectraDsn(dsn);

const images = r.library?.images ?? [];

// 统计 signal outline 路径的形状特征
// 看它们是完整矩形（4+点，包围盒大）还是细碎短线（2点，包围盒小）
let totalPaths = 0, twoPointPaths = 0, fourPlusPaths = 0;
const bboxes = [];

for (const img of images) {
  const outs = img.outlines ?? [];
  for (const o of outs) {
    if (typeof o !== 'object') continue;
    const children = typeof o?.getChildren === 'function' ? o.getChildren() : (o?.otherChildren ?? o?._otherChildren ?? []);
    for (const c of children) {
      if (!c || typeof c !== 'object') continue;
      const layer = c._layer ?? c.layer ?? '';
      if (layer !== 'signal') continue;
      const coords = c.coordinates ?? c._coordinates ?? [];
      const skipFirst = (c.width !== undefined || c._width !== undefined);
      let arr = coords;
      if (skipFirst && arr.length > 1) arr = arr.slice(1);
      let pts = [];
      for (let i = 0; i + 1 < arr.length; i += 2) pts.push({ x: Number(arr[i]), y: Number(arr[i+1]) });
      if (pts.length < 2) continue;
      
      totalPaths++;
      if (pts.length === 2) twoPointPaths++;
      if (pts.length >= 4) fourPlusPaths++;
      
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      for (const p of pts) {
        minX = Math.min(minX, p.x); minY = Math.min(minY, p.y);
        maxX = Math.max(maxX, p.x); maxY = Math.max(maxY, p.y);
      }
      const w = maxX - minX, h = maxY - minY;
      bboxes.push({ img: img.imageId, w, h, pts: pts.length });
    }
  }
}

console.log('signal layer outline paths:');
console.log('  total:', totalPaths);
console.log('  2-point (line):', twoPointPaths);
console.log('  4+ point (rect/poly):', fourPlusPaths);

// 看最小的 10 个包围盒（最可能是细绿线）
bboxes.sort((a, b) => (a.w * a.h) - (b.w * b.h));
console.log('\nSmallest 10 bboxes (likely thin green lines):');
for (const b of bboxes.slice(0, 10)) {
  console.log(`  ${b.img}: ${b.pts}pts, bbox=${b.w.toFixed(0)}x${b.h.toFixed(0)}um = ${(b.w/25.4).toFixed(1)}x${(b.h/25.4).toFixed(1)}mm`);
}

console.log('\nLargest 10 bboxes (likely real package outline):');
for (const b of bboxes.slice(-10).reverse()) {
  console.log(`  ${b.img}: ${b.pts}pts, bbox=${b.w.toFixed(0)}x${b.h.toFixed(0)}um = ${(b.w/25.4).toFixed(1)}x${(b.h/25.4).toFixed(1)}mm`);
}

// 还有个关键：看 padstack pad 的形状是不是也用的绿色？
// 检查 drawComponent 里 pins 用的颜色
console.log('\n--- check pin rendering ---');
console.log('Pin pad fill: 0xffeb99 (yellow)');
console.log('Pin pad outline: 0xffeb99 (yellow, lineStyle)');

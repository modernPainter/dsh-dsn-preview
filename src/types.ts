export interface FootprintShape {
  outlinePoints: { x: number; y: number }[][];
  pins: { x: number; y: number; padstackId?: string; pinId?: string; rotation?: number }[];
}

export interface ComponentInstance {
  refdes: string;
  x: number; y: number;
  side: 'front' | 'back';
  rotation: number;
  image: FootprintShape | null;
}

export interface WireSegment {
  x1: number; y1: number;
  x2: number; y2: number;
  layer?: string;
  width?: number;
  netId?: string;
}

export interface ViaPoint {
  x: number; y: number;
  padstack?: string;
  startLayer?: string;
  endLayer?: string;
}

export interface PadstackDef {
  id: string;
  drill?: number;
  shapes: {
    type: string;
    radius?: number;
    w?: number;
    h?: number;
    polygon?: { x: number; y: number }[];
  }[];
}

export interface PolyfillRegion {
  points: { x: number; y: number }[];
  layer: string;
}

export interface BoardLayer {
  name: string;
  type: string;
  color: number;
  alpha: number;
}

export interface BoardData {
  boundary: { x: number; y: number }[];
  components: ComponentInstance[];
  /** 预计算好的组件命中盒（DSN mil 坐标系） */
  compBBoxes: { wx1: number; wx2: number; wy1: number; wy2: number }[];
  wires: WireSegment[];
  /** 预计算好的走线命中盒 */
  wireBBoxes: { wx1: number; wx2: number; wy1: number; wy2: number }[];
  vias: ViaPoint[];
  /** 预计算好的过孔命中盒（固定半径） */
  viaBBoxes: { wx1: number; wx2: number; wy1: number; wy2: number }[];
  polys: PolyfillRegion[];
  padstacks: Record<string, PadstackDef>;
  layers: BoardLayer[];
  dsnUnit: string;
  unitScale: number;
  warnings: string[];
}

/** 选中事件数据 */
export interface SelectionData {
  indices: number[];
  refs: string[];
  components: ComponentInstance[];
  wireIndices: number[];
  viaIndices: number[];
}

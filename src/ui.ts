import type { BoardData, BoardLayer } from './types.js';
import { layerColor } from './constants.js';

export function showWarnBanner(wrap: HTMLElement, warnings: string[]): HTMLDivElement {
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

export function createLayerPanel(
  wrap: HTMLElement,
  layers: BoardLayer[],
  onChange: (enabled: Set<string>) => void,
): HTMLDivElement {
  const panel = document.createElement('div');
  panel.style.cssText = `
    position:absolute;top:10px;right:10px;z-index:30;
    background:rgba(30,30,30,0.88);backdrop-filter:blur(6px);
    border:1px solid #444;border-radius:8px;padding:8px 12px;
    font-family:monospace;font-size:12px;color:#ccc;user-select:none;
    min-width:160px;
  `;

  const title = document.createElement('div');
  title.textContent = '层视图';
  title.style.cssText = 'font-size:11px;color:#888;margin-bottom:6px;border-bottom:1px solid #333;padding-bottom:4px;';
  panel.appendChild(title);

  const radios: HTMLInputElement[] = [];
  const ALL_VALUE = '__all__';

  // "全层" 选项
  const allLabel = document.createElement('label');
  allLabel.style.cssText = 'display:flex;align-items:center;gap:6px;padding:3px 0;cursor:pointer;';
  const allRadio = document.createElement('input');
  allRadio.type = 'radio'; allRadio.name = '__layer_radio'; allRadio.checked = true;
  allRadio.value = ALL_VALUE;
  allRadio.style.cssText = 'accent-color:#4a9eff;';
  allLabel.appendChild(allRadio);
  allLabel.appendChild(document.createTextNode('全部层'));
  panel.appendChild(allLabel);
  radios.push(allRadio);

  for (let i = 0; i < layers.length; i++) {
    const layer = layers[i];
    const label = document.createElement('label');
    label.style.cssText = 'display:flex;align-items:center;gap:6px;padding:3px 0;cursor:pointer;';
    const rb = document.createElement('input');
    rb.type = 'radio'; rb.name = '__layer_radio';
    rb.value = layer.name;
    rb.style.cssText = 'accent-color:#4a9eff;';
    const dot = document.createElement('span');
    dot.style.cssText = `display:inline-block;width:10px;height:10px;border-radius:2px;background:#${layer.color.toString(16).padStart(6,'0')};`;
    const name = document.createElement('span');
    name.textContent = `${i+1}. ${layer.name}`;
    label.appendChild(rb); label.appendChild(dot); label.appendChild(name);
    panel.appendChild(label);
    radios.push(rb);
  }

  const fire = () => {
    const checked = radios.find(r => r.checked);
    if (!checked) return;
    if (checked.value === ALL_VALUE) {
      // 全部层可见
      onChange(new Set(layers.map(l => l.name.toLowerCase())));
    } else {
      // 单选层：仅该层
      const name = checked.value.toLowerCase();
      onChange(new Set<string>([name]));
    }
  };
  for (const rb of radios) rb.addEventListener('change', fire);

  wrap.appendChild(panel);
  return panel;
}

export function createExportPanel(wrap: HTMLElement, onExport: (format: 'png' | 'svg') => void): HTMLDivElement {
  const panel = document.createElement('div');
  panel.style.cssText = `
    position:absolute;bottom:10px;right:10px;z-index:30;
    background:rgba(30,30,30,0.88);backdrop-filter:blur(6px);
    border:1px solid #444;border-radius:8px;padding:6px 8px;
    font-family:monospace;font-size:12px;color:#ccc;
    display:flex;gap:6px;
  `;
  const mkBtn = (txt: string, fmt: 'png' | 'svg') => {
    const b = document.createElement('button');
    b.textContent = txt;
    b.style.cssText = 'padding:4px 10px;border:1px solid #555;border-radius:4px;background:#333;color:#ccc;cursor:pointer;font-size:11px;';
    b.onclick = () => onExport(fmt);
    return b;
  };
  panel.appendChild(mkBtn('PNG', 'png'));
  panel.appendChild(mkBtn('SVG', 'svg'));
  wrap.appendChild(panel);
  return panel;
}

export function showEmptyHint(wrap: HTMLElement, msg: string): HTMLDivElement {
  const hint = document.createElement('div');
  hint.style.cssText = `
    position:absolute;top:50%;left:50%;transform:translate(-50%,-50%);
    padding:20px 40px;border-radius:8px;background:rgba(30,30,30,0.9);
    border:1px solid #444;color:#888;font-family:monospace;font-size:14px;
    z-index:20;pointer-events:none;text-align:center;
  `;
  hint.textContent = msg;
  wrap.appendChild(hint);
  return hint;
}

export function createStatusBar(wrap: HTMLElement): {
  el: HTMLDivElement;
  setText: (t: string) => void;
  update: (zoom: number, milX: number, milY: number, unit: string) => void;
} {
  const bar = document.createElement('div');
  bar.style.cssText = `
    position:absolute;bottom:0;left:0;right:0;z-index:25;
    background:rgba(20,20,20,0.85);border-top:1px solid #333;
    padding:4px 12px;font-family:monospace;font-size:11px;color:#888;
    display:flex;justify-content:space-between;pointer-events:none;
  `;
  const left = document.createElement('span');
  const right = document.createElement('span');
  right.style.color = '#666';
  bar.appendChild(left); bar.appendChild(right);
  wrap.appendChild(bar);
  return {
    el: bar,
    setText: (t: string) => { left.textContent = t; },
    update: (zoom, milX, milY, unit) => {
      const zPct = Math.round(zoom * 100);
      right.textContent = `zoom ${zPct}% | x:${milX.toFixed(1)} y:${milY.toFixed(1)} (${unit})`;
    },
  };
}

export function createHoverTooltip(): { el: HTMLDivElement; show: (html: string, x: number, y: number) => void; hide: () => void } {
  const tip = document.createElement('div');
  tip.style.cssText = `
    position:absolute;z-index:40;pointer-events:none;
    background:rgba(20,20,20,0.95);border:1px solid #555;border-radius:6px;
    padding:8px 12px;font-family:monospace;font-size:12px;color:#ddd;
    box-shadow:0 4px 12px rgba(0,0,0,0.5);max-width:300px;white-space:pre-wrap;
    display:none;
  `;
  document.body.appendChild(tip);
  return {
    el: tip,
    show: (html, x, y) => {
      tip.innerHTML = html;
      tip.style.display = 'block';
      const rect = tip.getBoundingClientRect();
      const tx = Math.min(x + 14, window.innerWidth - rect.width - 10);
      const ty = Math.min(y + 14, window.innerHeight - rect.height - 10);
      tip.style.left = tx + 'px';
      tip.style.top = ty + 'px';
    },
    hide: () => { tip.style.display = 'none'; },
  };
}

export function layerColor(name: string, type: 'line' | 'fill' = 'line'): { color: number; alpha: number } {
  const n = name.toLowerCase();
  const map: Record<string, { color: number; alpha: number }> = {
    'top_copper':   { color: 0xff4040, alpha: 1 },
    'bottom_copper': { color: 0x4080ff, alpha: 1 },
    'top.cu':       { color: 0xff4040, alpha: 1 },
    'bottom.cu':    { color: 0x4080ff, alpha: 1 },
    'in1.cu':       { color: 0xbf66ff, alpha: 1 },
    'in2.cu':       { color: 0x40e0d0, alpha: 1 },
    'in3.cu':       { color: 0xffa840, alpha: 1 },
    'in4.cu':       { color: 0x40ffa8, alpha: 1 },
    'in5.cu':       { color: 0xff66b2, alpha: 1 },
    'in6.cu':       { color: 0x80ff40, alpha: 1 },
    'in7.cu':       { color: 0xffe140, alpha: 1 },
    'in8.cu':       { color: 0x40c0ff, alpha: 1 },
  };
  if (map[n]) return map[n];
  const m = n.match(/in(\d+)/);
  if (m) {
    const idx = parseInt(m[1], 10);
    const palette = [0xbf66ff, 0x40e0d0, 0xffa840, 0x40ffa8, 0xff66b2, 0x80ff40, 0xffe140, 0x40c0ff];
    return { color: palette[(idx - 1) % palette.length], alpha: 1 };
  }
  return { color: type === 'fill' ? 0x555555 : 0x909090, alpha: type === 'fill' ? 0.25 : 1 };
}

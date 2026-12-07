import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Context } from '@deepseek-ai/cordis';
import { defineTool } from '@deepseek-ai/dsh-tools';

export const name = '@huaqiu/dsh-dsn-preview';
export const inject = ['tools', 'systemPrompt', 'webServer', 'sessions'] as const;

const GUIDANCE = `## dsn_preview 工具
- 当用户给出 .dsn 文件路径、或要求查看/预览/渲染 Specctra DSN PCB 文件时，调用 dsn_preview。
- path 支持绝对路径，或相对会话工作目录的路径。
- 调用成功后返回独立预览页 URL，用户可在浏览器中打开查看。`;

// key → absolute file path
const registry = new Map<string, string>();
const REGISTRY_CAP = 32;
function registrySet(key: string, file: string) {
  if (registry.size >= REGISTRY_CAP) {
    const oldest = registry.keys().next().value;
    if (oldest !== undefined) registry.delete(oldest);
  }
  registry.set(key, file);
}

interface ExecWithSession {
  sessionId?: string;
  session?: { id?: string };
  context?: { sessionId?: string };
}

function sessionCwdOf(ctx: Context, exec: unknown): string | null {
  const e = exec as ExecWithSession | undefined;
  const sid = e?.sessionId ?? e?.session?.id ?? e?.context?.sessionId;
  const sessions = ctx.sessions as unknown as { get?: (id: string) => { header?: { cwd?: unknown } } | undefined } | undefined;
  const cwd = sid ? sessions?.get?.(sid)?.header?.cwd : null;
  return typeof cwd === 'string' && cwd ? cwd : null;
}

function resolvePath(ctx: Context, exec: unknown, input: unknown): string {
  const p = String(input ?? '').trim();
  if (!p) throw Object.assign(new Error('path is required'), { status: 400 });
  if (path.isAbsolute(p)) return path.resolve(p);
  const cwd = sessionCwdOf(ctx, exec) ?? process.cwd();
  return path.resolve(cwd, p);
}

function sendJson(res: ServerResponse, status: number, body: unknown) {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(text) });
  res.end(text);
}

function isTrustedRequest(req: IncomingMessage): boolean {
  const host = String(req.headers.host ?? '');
  if (!/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(host)) return false;
  const origin = req.headers.origin;
  if (origin && !/^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(String(origin))) return false;
  return true;
}

export function apply(ctx: Context): () => void {
  // --- webServer 路由：/dsn-preview/view, /dsn-preview/client.js ---
  if (ctx.webServer && typeof ctx.webServer.register === 'function') {
    const clientBundlePath = path.join(path.dirname(fileURLToPath(import.meta.url)), 'client.js');

    ctx.effect(() => ctx.webServer.register({
      kind: 'prefix',
      path: '/dsn-preview',
      handler: (req: IncomingMessage, res: ServerResponse) => {
        if (!isTrustedRequest(req)) {
          sendJson(res, 403, { ok: false, error: 'forbidden' });
          return;
        }
        try {
          const url = new URL(req.url ?? '/', 'http://dsh.internal');
          const p = url.pathname;

          // 独立预览页
          if (p === '/dsn-preview/view') {
            const key = url.searchParams.get('key') ?? '';
            const filePath = registry.get(key) ?? url.searchParams.get('path') ?? '';
            const name = filePath ? path.basename(filePath) : 'preview.dsn';
            const html = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"/>
<meta name="viewport" content="width=device-width,initial-scale=1"/>
<title>DSN 预览 — ${name}</title>
<style>html,body{margin:0;height:100%;overflow:hidden;background:#1e1e1e}#app{position:fixed;inset:0}</style>
</head><body><div id="app"></div>
<script src="/dsn-preview/client.js?v=${Date.now()}"></script>
<script>
(async () => {
  const wrap = document.getElementById('app');
  const q = new URLSearchParams(location.search);
  let dsnText = '';
  const k = q.get('key');
  const filePath = q.get('path');
  if (k) {
    const r = await fetch('/dsn-preview/api/file?key=' + encodeURIComponent(k));
    dsnText = await r.text();
  } else if (filePath) {
    const r = await fetch('/dsn-preview/api/file?path=' + encodeURIComponent(filePath));
    dsnText = await r.text();
  }
  if (typeof DSN_PREVIEW !== 'undefined' && dsnText) {
    DSN_PREVIEW.mount({ dsnText, container: wrap });
  } else {
    wrap.innerHTML = '<div style="color:#888;font-family:monospace;padding:32px;text-align:center">'
      + (dsnText ? 'client.js 加载失败' : '未指定 key 或 path 参数')
      + '</div>';
  }
})();
</script>
</body></html>`;
            res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
            res.end(html);
            return;
          }

          // client.js bundle
          if (p === '/dsn-preview/client.js') {
            if (!fs.existsSync(clientBundlePath)) {
              res.writeHead(503, { 'content-type': 'text/plain; charset=utf-8' });
              res.end('client bundle missing — run: node build.mjs');
              return;
            }
            res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8', 'cache-control': 'no-store' });
            fs.createReadStream(clientBundlePath).pipe(res);
            return;
          }

          // 读文件：key 优先，path 其次
          if (p === '/dsn-preview/api/file') {
            const key = url.searchParams.get('key');
            const pathParam = url.searchParams.get('path');
            let absPath = '';
            if (key) absPath = registry.get(key) ?? '';
            if (!absPath && pathParam) {
              absPath = path.resolve(pathParam);
            }
            if (!absPath || !fs.existsSync(absPath)) {
              sendJson(res, 404, { ok: false, error: 'file not found' });
              return;
            }
            const stat = fs.statSync(absPath);
            if (stat.size > 30 * 1024 * 1024) {
              sendJson(res, 413, { ok: false, error: 'file too large (30MB max)' });
              return;
            }
            res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
            fs.createReadStream(absPath).pipe(res);
            return;
          }

          sendJson(res, 404, { ok: false, error: 'unknown route' });
        } catch (err) {
          sendJson(res, 500, { ok: false, error: err instanceof Error ? err.message : String(err) });
        }
      },
    }), '@huaqiu/dsh-dsn-preview: /dsn-preview routes');
  }

  // --- systemPrompt 引导 AI 调用 ---
  ctx.systemPrompt.section({ name: 'tool:dsn_preview', order: 108, text: GUIDANCE });

  // --- defineTool + 注册 ---
  const tool = defineTool({
    name: 'dsn_preview',
    description:
      '预览 Specctra DSN (.dsn) PCB 文件。当用户给出 .dsn 文件路径、或要求查看/预览/渲染 PCB 设计时调用。',
    parameters: {
      path: {
        type: 'string',
        required: true,
        description: '绝对路径，或相对会话工作目录的 .dsn 文件路径',
      },
    },
    output: {
      schema: { type: 'json' },
      render: (_args, value) => {
        const v = value as any;
        if (!v || !v.ok) return [{ type: 'text' as const, text: JSON.stringify(value, null, 2) }];
        return [
          { type: 'text' as const, text: `DSN 预览已打开：${v.name ?? v.path}。独立页：${v.viewUrl}` },
          { type: 'text' as const, text: JSON.stringify(v) },
        ];
      },
    },
    presentCall(args) {
      const p = typeof args?.path === 'string' ? args.path : '';
      return {
        card: 'generic' as const,
        title: p ? `DSN 预览：${path.basename(p)}` : 'DSN 预览',
        kind: 'read' as const,
        ...(p ? { locations: [{ path: p }] } : {}),
      };
    },
    presentResult(_args, result) {
      let v: any = null;
      for (const block of result?.content ?? []) {
        if (block?.type !== 'text') continue;
        try { const p = JSON.parse(block.text); if (p && p.ok) { v = p; break; } } catch { /* noop */ }
      }
      if (!v) return undefined;
      const stats = [
        `层 ${v.layerCount ?? '-'}`,
        `器件 ${v.componentCount ?? '-'}`,
        `网络 ${v.netCount ?? '-'}`,
        `布线 ${v.pathCount ?? '-'}`,
        `过孔 ${v.viaCount ?? '-'}`,
        `铜皮 ${v.polyCount ?? '-'}`,
      ].join(' · ');
      return {
        card: 'generic' as const,
        title: `✅ DSN 预览：${v.name ?? ''}`,
        content: [{
          type: 'text' as const,
          text: `${stats}  |  ${v.sizeKB ?? '-'}KB  |  独立页：${v.viewUrl}`,
        }],
      };
    },
    async execute(args, exec) {
      const input = (args && typeof args === 'object' ? args : {}) as { path?: unknown };
      let filePath: string;
      try {
        filePath = resolvePath(ctx, exec, input.path);
      } catch (e: any) {
        return { ok: false, error: e.message ?? String(e) };
      }
      if (!fs.existsSync(filePath)) {
        return { ok: false, error: `file not found: ${filePath}` };
      }
      const stat = fs.statSync(filePath);
      if (stat.size > 30 * 1024 * 1024) {
        return { ok: false, error: `file too large: ${(stat.size / 1024 / 1024).toFixed(1)}MB > 30MB` };
      }

      // 快速统计（纯正则，无 dsnts 依赖）
      const text = fs.readFileSync(filePath, 'utf8');
      const countByToken = (tok: string) => {
        const re = new RegExp('\\(' + tok + '\\s', 'g');
        return (text.match(re) ?? []).length;
      };
      const componentCount = countByToken('component');
      const netCount = countByToken('net') + countByToken('class');
      const wireCount = countByToken('wire');
      const pathCount = countByToken('path');
      const viaCount = countByToken('via');
      const polyCount = countByToken('polygon') + countByToken('plane');
      const padstackCount = countByToken('padstack');
      const layerMatches = new Set<string>();
      for (const m of text.matchAll(/\((?:path|polygon|shape)\s+(?:\w+\s+)?(\w[\w.]*)\s+/g)) {
        const ln = m[1];
        if (ln && !/^\d+$/.test(ln)) layerMatches.add(ln);
      }
      const layerCount = layerMatches.size;
      const hasBoundary = /\(boundary[\s\S]*?\(path\s+pcb/i.test(text)
                   || /\(boundary[\s\S]*?\(rect\s+pcb/i.test(text);

      const key = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
      registrySet(key, filePath);

      return {
        ok: true,
        name: path.basename(filePath),
        path: filePath,
        key,
        viewUrl: `/dsn-preview/view?key=${key}`,
        sizeKB: Math.round(stat.size / 1024),
        componentCount,
        netCount,
        wireCount,
        pathCount,
        viaCount,
        polyCount,
        padstackCount,
        layerCount,
        hasBoundary,
      };
    },
  });

  const unregister = ctx.tools.register(tool);

  return () => { if (typeof unregister === 'function') unregister(); };
}

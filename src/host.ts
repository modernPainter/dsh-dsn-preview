import type { Context } from '@deepseek-ai/dsh';

// host 端暂不需要注入任何服务
// 浏览器端渲染通过 dsh.bundle.client 自动加载 lib/client.js
// host.apply 可以留空——或者注册一个 tool 供 AI agent 调用 .dsn 预览

export const inject: string[] = [];

export function apply(ctx: Context) {
  // 预留：如果 DSH 有 file-preview 服务，可以在这里注册 .dsn 渲染器
  // const previewSvc = ctx.service('file-preview');
  // previewSvc.registerRenderer({...});
}

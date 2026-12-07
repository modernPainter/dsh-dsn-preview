import { build } from 'esbuild';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// host: ESM，Node 运行，DSH 运行时依赖 external
await build({
  entryPoints: [path.join(__dirname, 'src/host.ts')],
  bundle: true,
  outfile: path.join(__dirname, 'lib/host.js'),
  format: 'esm',
  platform: 'node',
  target: 'node18',
  external: [
    '@deepseek-ai/cordis',
    '@deepseek-ai/dsh-tools',
    '@deepseek-ai/dsh-host-webserver',
    '@deepseek-ai/dsh',
  ],
  logLevel: 'info',
});

// client: IIFE，浏览器运行，全部内联打包
// globalName: 给独立预览页面用（DSN_PREVIEW.mount / DSN_PREVIEW.apply）
await build({
  entryPoints: [path.join(__dirname, 'src/client.ts')],
  bundle: true,
  outfile: path.join(__dirname, 'lib/client.js'),
  format: 'iife',
  globalName: 'DSN_PREVIEW',
  platform: 'browser',
  target: 'es2020',
  logLevel: 'info',
  minify: false,
});

console.log('✓ build done');

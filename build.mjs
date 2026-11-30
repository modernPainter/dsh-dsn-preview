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
// 不设 globalName，避免覆盖我们手动挂在 window 上的入口
await build({
  entryPoints: [path.join(__dirname, 'src/client.ts')],
  bundle: true,
  outfile: path.join(__dirname, 'lib/client.js'),
  format: 'iife',
  platform: 'browser',
  target: 'es2020',
  logLevel: 'info',
  minify: false,
});

console.log('✓ build done');

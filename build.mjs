import { build } from 'esbuild';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// host: ESM，Node 运行，依赖 @deepseek-ai/dsh 不打包
await build({
  entryPoints: [path.join(__dirname, 'src/host.ts')],
  bundle: true,
  outfile: path.join(__dirname, 'lib/host.js'),
  format: 'esm',
  platform: 'node',
  target: 'node18',
  external: ['@deepseek-ai/dsh'],
  logLevel: 'info',
});

// client: IIFE，浏览器运行，全部内联打包
await build({
  entryPoints: [path.join(__dirname, 'src/client.ts')],
  bundle: true,
  outfile: path.join(__dirname, 'lib/client.js'),
  format: 'iife',
  platform: 'browser',
  target: 'es2020',
  globalName: 'DSH_DSN_PREVIEW',
  logLevel: 'info',
  minify: false,
});

console.log('✓ build done');

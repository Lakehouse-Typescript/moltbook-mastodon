import { build } from 'esbuild';
import { copyFileSync, chmodSync } from 'node:fs';
await build({
  entryPoints: ['web/app.js'],
  bundle: true,
  minify: true,
  format: 'esm',
  outfile: 'dist/app.js',
  target: 'es2022',
});
copyFileSync(
  'node_modules/@fontsource-variable/inter/files/inter-latin-wght-normal.woff2',
  'dist/inter.woff2',
);
copyFileSync('node_modules/@fontsource-variable/inter/LICENSE', 'dist/inter-LICENSE');
copyFileSync('node_modules/lucide/LICENSE', 'dist/lucide-LICENSE');
chmodSync('dist/cli.js', 0o755);

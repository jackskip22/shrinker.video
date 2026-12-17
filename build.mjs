import {build} from 'esbuild';
import {readFileSync} from 'node:fs';

const html = readFileSync(new URL('shrinker.html', import.meta.url), 'utf8');
await build({
  entryPoints: ['src/main.ts'], outfile: 'main.js', bundle: true, minify: true, format: 'cjs', platform: 'browser',
  target: 'es2022', external: ['obsidian'], legalComments: 'none', logLevel: 'warning',
  define: {__VIDEO_HTML__: JSON.stringify(html)},
});

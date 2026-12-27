import { build } from 'esbuild';
import { nodeModulesPolyfillPlugin } from 'esbuild-plugins-node-modules-polyfill';
import { cp, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';

await mkdir('dist', { recursive: true });
await cp('public', 'dist', { recursive: true });
const result = await build({
  entryPoints: { app: 'src/main.js', background: 'src/background.js' }, outdir: 'dist', bundle: true,
  platform: 'browser', target: 'chrome120', format: 'iife',
  plugins: [nodeModulesPolyfillPlugin({ globals: { Buffer: true, process: true } })],
  legalComments: 'linked', minify: true, logLevel: 'info', metafile: true,
});
const packages = new Set(Object.keys(result.metafile.inputs).flatMap(path => {
  const match = path.match(/node_modules\/((?:@[^/]+\/)?[^/]+)/);
  return match ? [match[1]] : [];
}));
const notices = ['Bundled third-party software. Original licenses follow.'];
for (const name of [...packages].sort()) {
  const root = `node_modules/${name}`;
  const pkg = JSON.parse(await readFile(`${root}/package.json`, 'utf8'));
  const files = (await readdir(root)).filter(name => /^(licen[cs]e|copying|notice)(\.|$)/i.test(name));
  notices.push(`\n--- ${name} ${pkg.version} (${pkg.license || 'see source'}) ---`);
  for (const file of files) notices.push(await readFile(`${root}/${file}`, 'utf8'));
  if (!files.length) notices.push(`Source: ${JSON.stringify(pkg.repository || pkg.homepage || '')}`);
}
await writeFile('dist/THIRD_PARTY_LICENSES.txt', notices.join('\n'));

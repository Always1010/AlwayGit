import { build, context } from 'esbuild';
import { generate } from './i18n.mjs';
import { mkdir, copyFile, chmod, readFile, writeFile } from 'node:fs/promises';
import { copyTerminalRuntime } from './platform-runtime.mjs';
await generate();
await mkdir('dist', { recursive: true });
await writeThirdPartyNotices();
await copyFile('src/extension/askpass.cjs', 'dist/askpass.cjs');
await copyFile('src/extension/askpass.sh', 'dist/askpass.sh');
await chmod('dist/askpass.sh', 0o755);
// Native PTY binaries must stay outside the JS bundle. Include the installed platform's runtime.
await copyTerminalRuntime('node_modules/node-pty', 'dist/terminal-runtime/node-pty');
const options = {
  entryPoints: ['src/extension/extension.ts'],
  outfile: 'dist/extension.cjs',
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node20',
  external: ['vscode'],
  sourcemap: true,
};
const terminalOptions = {
  ...options,
  entryPoints: ['src/extension/terminal-host.ts'],
  outfile: 'dist/terminal-host.cjs',
};
const launcherOptions = {
  entryPoints: ['webview/launcher.tsx'],
  outfile: 'dist/launcher/launcher.js',
  bundle: true,
  platform: 'browser',
  format: 'iife',
  target: 'chrome128',
  jsx: 'automatic',
  minify: true,
  define: { 'process.env.NODE_ENV': '"production"' },
};
if (process.argv.includes('--watch')) {
  const contexts = await Promise.all([
    context(options),
    context(terminalOptions),
    context(launcherOptions),
  ]);
  for (const ctx of contexts) await ctx.watch();
} else {
  await Promise.all([build(options), build(terminalOptions), build(launcherOptions)]);
}

// Bundling strips package directories. Keep the original license texts alongside the bundles.
async function writeThirdPartyNotices() {
  const { dependencies } = JSON.parse(await readFile('package.json', 'utf8'));
  const packages = new Set(Object.keys(dependencies));
  const notices = [];
  for (const name of packages) {
    const directory = `node_modules/${name}`;
    const manifest = JSON.parse(await readFile(`${directory}/package.json`, 'utf8'));
    for (const dependency of Object.keys(manifest.dependencies ?? {})) packages.add(dependency);
    const files = name === 'node-addon-api' ? ['LICENSE.md'] : ['LICENSE'];
    const lines = [`${name} ${manifest.version} (${manifest.license})`];
    if (name === '@vscode/codicons') {
      lines.push(
        'Codicons by Microsoft and contributors, https://github.com/microsoft/vscode-codicons',
      );
      files.push('LICENSE-CODE');
    }
    for (const file of files) lines.push(await readFile(`${directory}/${file}`, 'utf8'));
    notices.push(lines.join('\n'));
  }
  await writeFile('dist/THIRD_PARTY_NOTICES.txt', notices.join('\n\n'));
}

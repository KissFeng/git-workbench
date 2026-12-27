#!/usr/bin/env node
// Assemble the self-contained HTML panel for the Orca plugin from shared workbench sources.
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '..');
const coreDir = join(repoRoot, 'plugins', 'source-control-proof');
const orcaDir = join(repoRoot, 'plugins', 'orca-git-workbench');

const STYLE_FILES = [
  'panel.css',
  'panel-layout.css',
  'panel-history.css',
  'panel-overlays.css',
];

const SCRIPT_FILES = [
  'panel-locale.mjs',
  'panel-messages-shell.mjs',
  'panel-messages-actions.mjs',
  'panel-messages-history.mjs',
  'panel-messages-preview.mjs',
  'panel-model.mjs',
  'panel-motion.mjs',
  'panel-graph.mjs',
  'panel-overlays.js',
  'panel-actions.js',
  'panel-workspace.js',
  'panel-history.js',
  'panel-workbench.js',
  'panel.js',
];

export async function buildOrcaPanelHtml() {
  const readCore = file => readFile(join(coreDir, file), 'utf8');
  const [manifestRaw, html, styles, scripts, orcaThemeCss, orcaUiModelJs, orcaBridgeJs] = await Promise.all([
    readFile(join(repoRoot, 'orca-plugin.json'), 'utf8'),
    readCore('panel.html'),
    Promise.all(STYLE_FILES.map(readCore)),
    Promise.all(SCRIPT_FILES.map(readCore)),
    readFile(join(orcaDir, 'theme.css'), 'utf8'),
    readFile(join(orcaDir, 'ui-model.js'), 'utf8'),
    readFile(join(orcaDir, 'bridge.js'), 'utf8'),
  ]);
  const manifest = JSON.parse(manifestRaw);
  const version = manifest.version || '0.10.0';
  const safePreload = [orcaUiModelJs, orcaBridgeJs]
    .join('\n')
    .replace(/<\/script/gi, '<\\/script');
  return html
    .replace('<!-- HOST_PRELOAD -->', () => `<script>\n${safePreload}\n</script>`)
    .replace('/* PANEL_CSS */', () => [...styles, orcaThemeCss].join('\n'))
    .replace('/* PANEL_JS */', () => scripts.join('\n').replace('/* APP_VERSION */', version));
}

export async function writeOrcaPanelHtml(outputPath = join(orcaDir, 'panel.html')) {
  const html = await buildOrcaPanelHtml();
  await writeFile(outputPath, html, 'utf8');
  return outputPath;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const outputPath = await writeOrcaPanelHtml();
  console.log(`[orca-git-workbench] Built panel: ${outputPath}`);
}

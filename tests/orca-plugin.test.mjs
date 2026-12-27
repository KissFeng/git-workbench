import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import vm from 'node:vm';
import activate, { deactivate, handleOrcaToolCall, handleSshCandidates, sanitizeError } from '../plugins/orca-git-workbench/main.mjs';
import {
  clearRemoteDiscoveryCache,
  discoverRemoteHostsAndRepos,
  listOrcaProjects,
  PROJECTS_SNAPSHOT_KEY,
  RECENT_CHECKOUTS_KEY,
  scanNestedGitRepos,
} from '../plugins/orca-git-workbench/orca-projects.mjs';
import { createLastingCache } from '../plugins/orca-git-workbench/lasting-cache.mjs';
import {
  diagnoseSshError,
  encodeRemoteCheckout,
  extractEndpointHostnames,
  isValidSshAlias,
  parseRemoteCheckout,
  parseSshConfigAliases,
  parseSshConfigEntries,
  parseSshGOutput,
  parseSshHostMap,
  readSshConfigEntries,
  recommendSshCandidates,
  resolveAutoSshAlias,
  resolveSshAlias,
  shellQuote,
  SSH_HOST_MAP_OVERRIDES_KEY,
} from '../plugins/orca-git-workbench/remote-config.mjs';
import {
  buildSshBaseArgs,
  clearEnvironmentEndpointsCache,
  clearSshCircuitBreaker,
  handleRemoteToolCall,
  MAX_SSH_SESSIONS,
  parseRemotePathMarker,
  testAndSaveSsh,
} from '../plugins/orca-git-workbench/remote-git.mjs';
import { git } from '../plugins/source-control-proof/git-status.mjs';
import { buildOrcaPanelHtml } from '../scripts/build-orca-panel.mjs';

const repoRoot = resolve(process.cwd());

function initGitRepo(dir, branch = 'main') {
  execFileSync('git', ['-C', dir, 'init', '-b', branch]);
  execFileSync('git', ['-C', dir, 'config', 'user.name', 'Orca Test']);
  execFileSync('git', ['-C', dir, 'config', 'user.email', 'test@example.com']);
  execFileSync('git', ['-C', dir, 'config', 'commit.gpgsign', 'false']);
}

function createMockOrca({
  context = null,
  workspaces = [],
  projects = [],
  storage = {},
  settings = { remoteDiscovery: false, scanNestedRepos: true, sshHostMap: '' },
  supportedMethods = ['workspace.readContext', 'workspace.list', 'project.list'],
} = {}) {
  const store = new Map(Object.entries(storage));
  const settingsStore = { ...settings };
  const handlers = new Map();
  const eventListeners = new Map();
  const settingListeners = new Set();
  const posts = [];
  const disposed = [];
  const hostCalls = [];
  const supported = new Set(supportedMethods);

  const orca = {
    api: { major: 1, minor: 10 },
    grantedCapabilities: ['workspace:read', 'storage:own', 'settings:own'],
    host: {
      has(method) {
        return supported.has(method);
      },
      async call(method, params = {}) {
        hostCalls.push({ method, params });
        if (!supported.has(method)) {
          const error = new Error(`Unknown method: ${method}`);
          error.code = 'unknown_method';
          throw error;
        }
        if (method === 'workspace.readContext') return context;
        if (method === 'workspace.list') return { workspaces, truncated: false };
        if (method === 'project.list') return { projects, truncated: false };
        throw new Error(`Unexpected host call: ${method}`);
      },
    },
    panels: {
      handle(name, fn) {
        handlers.set(name, fn);
        return {
          dispose() {
            handlers.delete(name);
            disposed.push(`handle:${name}`);
          },
        };
      },
      post(event, payload, options) {
        posts.push({ event, payload, options });
      },
    },
    events: {
      on(event, fn) {
        if (!eventListeners.has(event)) eventListeners.set(event, new Set());
        eventListeners.get(event).add(fn);
        return {
          dispose() {
            eventListeners.get(event)?.delete(fn);
            disposed.push(`event:${event}`);
          },
        };
      },
    },
    storage: {
      async get(key) {
        return store.has(key) ? structuredClone(store.get(key)) : null;
      },
      async set(key, value) {
        store.set(key, structuredClone(value));
      },
      async delete(key) {
        store.delete(key);
      },
      async keys() {
        return [...store.keys()];
      },
    },
    settings: {
      async get(key) {
        if (key !== undefined) return settingsStore[key];
        return structuredClone(settingsStore);
      },
      async set(key, value) {
        settingsStore[key] = value;
        for (const fn of settingListeners) fn({ key });
      },
      onDidChange(fn) {
        settingListeners.add(fn);
        return {
          dispose() {
            settingListeners.delete(fn);
            disposed.push('settings:onDidChange');
          },
        };
      },
    },
    log() {},
  };

  return {
    orca,
    store,
    handlers,
    eventListeners,
    posts,
    disposed,
    hostCalls,
    async request(name, input) {
      const fn = handlers.get(name);
      assert.ok(fn, `Expected panel handler ${name}`);
      return fn(input, {
        panel: { id: 'panel-1', surface: 'panel', contributionId: 'workbench' },
        signal: new AbortController().signal,
      });
    },
    async emit(event, payload) {
      for (const listener of eventListeners.get(event) || []) {
        await listener(payload);
      }
    },
  };
}

test('orca-plugin.json declares a valid v2 trusted-worker manifest with minimal capabilities', async () => {
  const manifestPath = join(repoRoot, 'orca-plugin.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));

  assert.equal(manifest.manifestVersion, 2);
  assert.equal(manifest.execution, 'trusted-worker');
  assert.equal(Object.hasOwn(manifest, 'publisher'), false);
  assert.equal(manifest.id, 'git-workbench');
  assert.equal(manifest.id.startsWith('orca-'), false);
  assert.equal(manifest.name, 'Git Workbench');
  assert.equal(manifest.license, 'MIT');
  assert.equal(manifest.engines?.orca, '>=1.4.291');

  const capabilityKinds = (manifest.capabilities || []).map(item => item.kind).sort();
  assert.deepEqual(capabilityKinds, ['settings:own', 'storage:own', 'workspace:read']);

  const settingKeys = (manifest.contributes?.settings || []).map(item => item.key).sort();
  assert.deepEqual(settingKeys, ['remoteDiscovery', 'scanNestedRepos', 'sshHostMap']);
  assert.equal(manifest.contributes.settings.find(item => item.key === 'remoteDiscovery').type, 'boolean');
  assert.equal(manifest.contributes.settings.find(item => item.key === 'remoteDiscovery').default, true);
  assert.equal(manifest.contributes.settings.find(item => item.key === 'scanNestedRepos').type, 'boolean');
  assert.equal(manifest.contributes.settings.find(item => item.key === 'scanNestedRepos').default, true);
  assert.equal(manifest.contributes.settings.find(item => item.key === 'sshHostMap').type, 'string');
  assert.equal(manifest.contributes.settings.find(item => item.key === 'sshHostMap').default, '');

  assert.equal(manifest.main.includes('..'), false);
  assert.equal(existsSync(join(repoRoot, manifest.main)), true);

  assert.equal(manifest.contributes?.panels?.length, 1);
  const panel = manifest.contributes.panels[0];
  assert.equal(panel.ui, 'html');
  assert.equal(panel.icon, 'branch');
  assert.equal(panel.whenHidden, 'keep');
  assert.equal(panel.entry.includes('..'), false);
  assert.equal(existsSync(join(repoRoot, panel.entry)), true);

  assert.deepEqual(manifest.contributes?.events, [{ on: 'workspace.changed' }]);
});

test('assembled Orca panel HTML stays in sync, parses cleanly, and loads no external resources', async () => {
  const panelPath = join(repoRoot, 'plugins', 'orca-git-workbench', 'panel.html');
  const [committedHtml, generatedHtml] = await Promise.all([
    readFile(panelPath, 'utf8'),
    buildOrcaPanelHtml(),
  ]);
  assert.equal(committedHtml, generatedHtml, 'Run `npm run build:orca` to refresh plugins/orca-git-workbench/panel.html');

  // Verify Orca theme tokens are present
  assert.match(committedHtml, /--orca-background/);
  assert.match(committedHtml, /--orca-foreground/);
  assert.match(committedHtml, /--orca-border/);

  // Verify no external network resource references (only the clickable GitHub anchor href is allowed)
  assert.doesNotMatch(committedHtml, /<(?:script|img|iframe|audio|video|source|embed)\b[^>]*\bsrc\s*=\s*["']https?:\/\//i);
  assert.doesNotMatch(committedHtml, /<link\b[^>]*\bhref\s*=\s*["']https?:\/\//i);
  assert.doesNotMatch(committedHtml, /@import\s+(?:url\()?["']?https?:\/\//i);
  assert.doesNotMatch(committedHtml, /url\(\s*["']?https?:\/\//i);
  assert.doesNotMatch(committedHtml, /\bfetch\s*\(\s*["'`]https?:\/\//i);
  assert.doesNotMatch(committedHtml, /<(?:script|link)\b[^>]*(?:src|href)\s*=\s*["']\.\.\//i);

  // Extract and syntax-check preload bridge script and main ES module script
  const bridgeMatch = committedHtml.match(/<script>\n([\s\S]+?)\n<\/script>/);
  assert.ok(bridgeMatch, 'Expected inline Orca bridge script');
  const bridgeCheck = spawnSync(process.execPath, ['--check'], { input: bridgeMatch[1], encoding: 'utf8' });
  assert.equal(bridgeCheck.status, 0, bridgeCheck.stderr);

  const moduleMatch = committedHtml.match(/^([\s\S]+)<script type="module">([\s\S]+)<\/script>/);
  assert.ok(moduleMatch, 'Expected inline ES module script');
  const [, documentPart, moduleScript] = moduleMatch;
  const ids = new Set([...documentPart.matchAll(/\bid="([^"]+)"/g)].map(match => match[1]));
  for (const [, id] of moduleScript.matchAll(/\bel\('([a-z-]+)'\)/g)) {
    assert.ok(ids.has(id), `Missing DOM id: ${id}`);
  }
  const moduleCheck = spawnSync(process.execPath, ['--check', '--input-type=module'], {
    input: moduleScript,
    encoding: 'utf8',
  });
  assert.equal(moduleCheck.status, 0, moduleCheck.stderr);
});

test('worker activate registers handlers, reacts to workspace.changed, and cleans up on deactivate', async t => {
  const root = await mkdtemp(join(tmpdir(), 'orca-git-wb-events-'));
  t.after(async () => {
    deactivate();
    await rm(root, { recursive: true, force: true });
  });

  const repoA = join(root, 'repo-a');
  const repoB = join(root, 'repo-b');
  await Promise.all([mkdir(repoA), mkdir(repoB)]);
  initGitRepo(repoA, 'main');
  initGitRepo(repoB, 'feature-b');

  const mock = createMockOrca({
    context: { workspaceId: 'ws-a', branch: 'main', displayName: 'Repo A', terminals: [] },
    workspaces: [
      { id: 'ws-a', kind: 'worktree', name: 'Repo A', project: 'Proj A', projectId: 'proj-a', path: repoA, branch: 'main', hostId: 'local' },
      { id: 'ws-b', kind: 'worktree', name: 'Repo B', project: 'Proj B', projectId: 'proj-b', path: repoB, branch: 'feature-b', hostId: 'local' },
    ],
  });

  activate(mock.orca);
  assert.equal(mock.handlers.has('git-workbench.tool'), true);
  assert.equal(mock.handlers.has('git-workbench.context'), true);
  assert.equal(mock.eventListeners.get('workspace.changed')?.size, 1);

  const initialCtx = await mock.request('git-workbench.context', {});
  assert.equal(initialCtx.workspaceId, 'ws-a');
  assert.equal(initialCtx.path, repoA);

  await mock.emit('workspace.changed', {
    context: { workspaceId: 'ws-b', branch: 'feature-b', displayName: 'Repo B', terminals: [] },
  });
  assert.equal(mock.posts.length, 1);
  assert.equal(mock.posts[0].event, 'workspace.changed');
  assert.deepEqual(mock.posts[0].payload, {
    workspaceId: 'ws-b',
    projectId: 'proj-b',
    path: repoB,
    branch: 'feature-b',
    displayName: 'Repo B',
  });

  deactivate();
  assert.equal(mock.handlers.size, 0);
  assert.equal(mock.eventListeners.get('workspace.changed')?.size, 0);
  assert.deepEqual(mock.disposed.sort(), [
    'event:workspace.changed',
    'handle:git-workbench.context',
    'handle:git-workbench.settings',
    'handle:git-workbench.sshCandidates',
    'handle:git-workbench.testAndSaveSsh',
    'handle:git-workbench.tool',
    'settings:onDidChange',
  ]);
});

test('worker surfaces local Orca projects, worktrees, and non-local host entries without silently dropping them', async t => {
  const root = await mkdtemp(join(tmpdir(), 'orca-git-wb-discovery-'));
  t.after(async () => {
    deactivate();
    await rm(root, { recursive: true, force: true });
  });

  const repoA = join(root, 'repo-a');
  const worktreeA = join(root, 'repo-a-wt');
  const repoB = join(root, 'repo-b');
  const plainFolder = join(root, 'plain-folder');
  await Promise.all([mkdir(repoA), mkdir(repoB), mkdir(plainFolder)]);

  initGitRepo(repoA, 'main');
  await writeFile(join(repoA, 'README.md'), 'hello\n');
  execFileSync('git', ['-C', repoA, 'add', 'README.md']);
  execFileSync('git', ['-C', repoA, 'commit', '-q', '-m', 'Initial']);
  execFileSync('git', ['-C', repoA, 'worktree', 'add', '-q', '-b', 'wt-branch', worktreeA]);

  initGitRepo(repoB, 'develop');

  const mock = createMockOrca({
    context: { workspaceId: 'ws-wt', branch: 'wt-branch', displayName: 'Repo A WT', terminals: [] },
    workspaces: [
      { id: 'ws-wt', kind: 'worktree', name: 'Repo A WT', project: 'Alpha', projectId: 'proj-a', path: worktreeA, branch: 'wt-branch', hostId: 'local' },
      { id: 'ws-remote', kind: 'worktree', name: 'Remote Repo', project: 'Remote', projectId: 'proj-remote', path: repoB, branch: 'develop', hostId: 'ssh:devbox' },
      { id: 'ws-plain', kind: 'folder', name: 'Plain', project: 'Plain', projectId: 'proj-plain', path: plainFolder, branch: null, hostId: 'local' },
    ],
    projects: [
      { id: 'proj-a', name: 'Alpha', kind: 'git', hostId: 'local', path: repoA },
      { id: 'proj-b', name: 'Beta', kind: 'git', hostId: 'local', path: repoB },
      { id: 'proj-hidden', name: 'Hidden', kind: 'git', hostId: 'local', path: plainFolder, hidden: true },
    ],
  });

  activate(mock.orca);

  const launch = await mock.request('git-workbench.tool', { name: 'source_control_panel', arguments: {} });
  assert.equal(launch.structuredContent.branch, 'wt-branch');
  assert.equal(launch.structuredContent.contextSource, 'Orca workspace');
  assert.equal(launch.structuredContent.projectId, 'proj-a');

  const catalog = await mock.request('git-workbench.tool', { name: 'git_projects', arguments: {} });
  assert.equal(catalog.structuredContent.discovery.source, 'Orca workspaces');
  assert.equal(catalog.structuredContent.projects.length, 3);

  const alpha = catalog.structuredContent.projects.find(item => item.projectId === 'proj-a');
  assert.ok(alpha);
  assert.equal(alpha.label, 'Alpha');
  assert.equal(alpha.hostKind, 'local');
  assert.equal(alpha.remoteReady, true);
  assert.equal(alpha.checkouts.length, 2);
  assert.deepEqual(alpha.checkouts.map(item => item.branch).sort(), ['main', 'wt-branch']);

  const beta = catalog.structuredContent.projects.find(item => item.projectId === 'proj-b');
  assert.ok(beta);
  assert.equal(beta.label, 'Beta');

  const remote = catalog.structuredContent.projects.find(item => item.projectId === 'proj-remote');
  assert.ok(remote);
  assert.equal(remote.hostName, 'devbox');
  assert.equal(remote.hostKind, 'ssh');
  assert.equal(remote.path.startsWith('orca-remote://devbox'), true);

  // Non-Git focused workspace returns needsCheckout
  const plainMock = createMockOrca({
    context: { workspaceId: 'ws-plain', branch: '', displayName: 'Plain', terminals: [] },
    workspaces: [
      { id: 'ws-plain', kind: 'folder', name: 'Plain', project: 'Plain', projectId: 'proj-plain', path: plainFolder, branch: null, hostId: 'local' },
    ],
    supportedMethods: ['workspace.readContext', 'workspace.list'],
  });
  activate(plainMock.orca);
  const plainLaunch = await plainMock.request('git-workbench.tool', { name: 'source_control_panel', arguments: {} });
  assert.deepEqual(plainLaunch.structuredContent, { needsCheckout: true });
});

test('worker executes git_status, git_file, git_staging, workbench tools, and persists recent checkouts in orca.storage', async t => {
  const root = await mkdtemp(join(tmpdir(), 'orca-git-wb-ops-'));
  t.after(async () => {
    deactivate();
    await rm(root, { recursive: true, force: true });
  });

  const repo = join(root, 'repo');
  const secondRepo = join(root, 'second-repo');
  await Promise.all([mkdir(repo), mkdir(secondRepo)]);
  initGitRepo(repo, 'main');
  initGitRepo(secondRepo, 'main');
  await writeFile(join(repo, 'app.txt'), 'line 1\nline 2\n');

  const mock = createMockOrca();
  activate(mock.orca);

  const statusRes = await mock.request('git-workbench.tool', {
    name: 'git_status',
    arguments: { repoPath: repo },
  });
  assert.equal(statusRes.structuredContent.branch, 'main');
  assert.deepEqual(statusRes.structuredContent.untracked.map(item => item.path), ['app.txt']);

  const fileRes = await mock.request('git-workbench.tool', {
    name: 'git_file',
    arguments: { repoPath: repo, path: 'app.txt', group: 'untracked', mode: 'source' },
  });
  assert.match(fileRes.structuredContent.text, /line 1/);

  const stageRes = await mock.request('git-workbench.tool', {
    name: 'git_staging',
    arguments: { repoPath: repo, path: 'app.txt', group: 'untracked', action: 'stage' },
  });
  assert.deepEqual(stageRes.structuredContent.staged.map(item => item.path), ['app.txt']);

  const commitRes = await mock.request('git-workbench.tool', {
    name: 'git_commit',
    arguments: { repoPath: repo, action: 'commit', message: 'feat: add app.txt' },
  });
  assert.equal(commitRes.structuredContent.staged.length, 0);

  const historyRes = await mock.request('git-workbench.tool', {
    name: 'git_history',
    arguments: { repoPath: repo },
  });
  assert.equal(historyRes.structuredContent.commits[0].subject, 'feat: add app.txt');

  // Persist manually opened checkout via desktop_pick_checkout into orca.storage
  const pickRes = await mock.request('git-workbench.tool', {
    name: 'desktop_pick_checkout',
    arguments: { path: secondRepo },
  });
  const canonicalSecondRepo = await realpath(secondRepo);
  assert.equal(pickRes.structuredContent.checkout, canonicalSecondRepo);

  const storedRecent = await mock.orca.storage.get(RECENT_CHECKOUTS_KEY);
  assert.deepEqual(storedRecent, [canonicalSecondRepo]);

  // Persisted checkout shows up in git_projects even with no host workspaces
  const catalog = await mock.request('git-workbench.tool', { name: 'git_projects', arguments: {} });
  assert.equal(catalog.structuredContent.projects.length, 1);
  assert.equal(catalog.structuredContent.projects[0].path, canonicalSecondRepo);

  // Unknown tools and invalid arguments are rejected
  await assert.rejects(
    mock.request('git-workbench.tool', { name: 'not_a_real_tool', arguments: {} }),
    /Unknown tool/,
  );
  await assert.rejects(
    mock.request('git-workbench.tool', { name: 'git_status', arguments: { repoPath: 123 } }),
    /repoPath must be a string/,
  );
});

test('sanitizeError strips credentials from URLs and bounds error length', () => {
  const sanitized = sanitizeError({
    stderr: 'fatal: repository https://alice:secret-token@github.com/org/private.git/ not found\nhttp://bob:pass@example.com/repo',
  });
  assert.equal(
    sanitized,
    'fatal: repository https://github.com/org/private.git/ not found\nhttp://example.com/repo',
  );
  assert.equal(sanitized.includes('secret-token'), false);
  assert.equal(sanitized.includes('bob:pass'), false);

  const huge = sanitizeError(new Error('x'.repeat(5000)));
  assert.equal(huge.length, 4000);
});

test('Orca bridge maps locale, theme, external links, storage preferences, and worker requests', async () => {
  const bridgeSource = await readFile(join(repoRoot, 'plugins', 'orca-git-workbench', 'bridge.js'), 'utf8');
  const frameEvents = new Map();
  const pluginEvents = new Map();
  const storage = new Map();
  const openedUrls = [];
  const pluginRequests = [];
  const docListeners = [];

  const mockWindow = {
    matchMedia: () => ({ matches: false }),
    orca: {
      locale: 'en-US',
      host: {
        has: () => true,
        call: async () => ({ workspaceId: 'ws-fallback', branch: 'main', displayName: 'Fallback', terminals: [] }),
      },
      on(event, fn) {
        frameEvents.set(event, fn);
        return { dispose() {} };
      },
      plugin: {
        on(event, fn) {
          pluginEvents.set(event, fn);
          return { dispose() {} };
        },
        async request(name, input, options) {
          pluginRequests.push({ name, input, options });
          if (name === 'git-workbench.context') {
            return { workspaceId: 'ws-1', path: '/tmp/repo-1', branch: 'main', displayName: 'Repo 1' };
          }
          if (name === 'git-workbench.tool') {
            return { content: [], structuredContent: { ok: true, echoed: input.name } };
          }
          throw new Error(`Unexpected request: ${name}`);
        },
      },
      storage: {
        async get(key) { return storage.has(key) ? storage.get(key) : null; },
        async set(key, value) { storage.set(key, value); },
      },
      shell: {
        async openExternal(url) {
          openedUrls.push(url);
          return { opened: true };
        },
      },
    },
  };

  const mockDocument = {
    documentElement: {
      classList: { contains: name => name === 'dark' },
      style: { colorScheme: '' },
    },
    addEventListener(type, fn, capture) {
      docListeners.push({ type, fn, capture });
    },
  };

  const sandbox = { window: mockWindow, document: mockDocument, queueMicrotask };
  vm.runInNewContext(bridgeSource, sandbox);

  // 1. Locale hint and initial dark theme
  assert.equal(mockWindow.openai.widgetState.language, 'en');
  assert.equal(mockDocument.documentElement.style.colorScheme, 'dark');

  // 2. Theme event updates colorScheme
  frameEvents.get('theme')({ colorScheme: 'light' });
  assert.equal(mockDocument.documentElement.style.colorScheme, 'light');

  // 3. Preferences stored in orca.storage
  const saveRes = await mockWindow.sidecar.fetch('/api/preferences', {
    method: 'POST',
    body: JSON.stringify({ mode: 'split', language: 'en' }),
  });
  assert.equal(saveRes.ok, true);
  const loadRes = await mockWindow.sidecar.fetch('/api/preferences', { method: 'GET' });
  assert.deepEqual({ ...(await loadRes.json()) }, { mode: 'split', language: 'en' });

  // 4. Workspace context and workspace.changed forwarding
  const uris = await mockWindow.sidecar.getWorkspaceUris();
  assert.deepEqual([...uris], ['ws-1']);
  const receivedChanges = [];
  mockWindow.sidecar.onWorkspaceChange(next => receivedChanges.push([...next]));
  pluginEvents.get('workspace.changed')({ workspaceId: 'ws-2', path: '/tmp/repo-2', branch: 'feat', displayName: 'Repo 2' });
  assert.deepEqual(receivedChanges, [['ws-2']]);

  // 5. Tool call forwarded to worker with bounded timeoutMs <= 120000
  const toolRes = await mockWindow.sidecar.fetch('/api/tool', {
    method: 'POST',
    body: JSON.stringify({ name: 'git_operation', arguments: { action: 'fetch', repoPath: '/tmp/repo-2' } }),
  });
  assert.equal(toolRes.ok, true);
  assert.deepEqual(await toolRes.json(), { content: [], structuredContent: { ok: true, echoed: 'git_operation' } });
  const toolReq = pluginRequests.find(item => item.name === 'git-workbench.tool');
  assert.equal(toolReq.input.workspaceId, 'ws-2');
  assert.ok(toolReq.options.timeoutMs > 0 && toolReq.options.timeoutMs <= 120000);

  // 6. External link click opens via orca.shell.openExternal
  const clickListener = docListeners.find(item => item.type === 'click' && item.capture === true);
  assert.ok(clickListener);
  let prevented = false;
  let stopped = false;
  clickListener.fn({
    target: {
      closest: () => ({
        href: 'https://github.com/KissFeng/git-workbench',
        getAttribute: () => 'https://github.com/KissFeng/git-workbench',
      }),
    },
    preventDefault() { prevented = true; },
    stopImmediatePropagation() { stopped = true; },
  });
  assert.equal(prevented, true);
  assert.equal(stopped, true);
  assert.deepEqual(openedUrls, ['https://github.com/KissFeng/git-workbench']);
});

test('sshHostMap parsing, SSH config exact matching, and option-injection rejection', () => {
  const kv = parseSshHostMap('env-a=alias-a, env-b = alias-b;env-c=-oProxyCommand=id');
  assert.equal(kv.map.get('env-a'), 'alias-a');
  assert.equal(kv.map.get('env-b'), 'alias-b');
  assert.equal(kv.map.has('env-c'), false);
  assert.equal(kv.invalid.length, 1);

  const json = parseSshHostMap('{"env-x":"host-x","bad":"foo;rm -rf /"}');
  assert.equal(json.map.get('env-x'), 'host-x');
  assert.equal(json.map.has('bad'), false);
  assert.equal(json.invalid.length, 1);

  const malformed = parseSshHostMap('{not valid json');
  assert.equal(malformed.map.size, 0);
  assert.equal(malformed.invalid.length, 1);

  assert.equal(isValidSshAlias('valid-host_1.local'), true);
  assert.equal(isValidSshAlias('deploy@valid-host.local'), true);
  assert.equal(isValidSshAlias('-oStrictHostKeyChecking=no'), false);
  assert.equal(isValidSshAlias('user@-bad'), false);
  assert.equal(isValidSshAlias('a@b@c'), false);
  assert.equal(isValidSshAlias('host;id'), false);

  const sshConfig = `
    # comment
    Host *
      ServerAliveInterval 60
    Host exact-env alias-two
      HostName 203.0.113.10
    Host wild-*
      HostName 203.0.113.11
    Host !excluded
      HostName 203.0.113.12
  `;
  const aliases = parseSshConfigAliases(sshConfig);
  assert.deepEqual([...aliases].sort(), ['alias-two', 'exact-env']);
  assert.equal(resolveSshAlias('exact-env', new Map(), aliases), 'exact-env');
  assert.equal(resolveSshAlias('env-a', kv.map, aliases), 'alias-a');
  assert.equal(resolveSshAlias('unmapped-env', new Map(), aliases), null);

  assert.equal(shellQuote("/srv/it's a repo"), "'/srv/it'\\''s a repo'");
  assert.throws(() => shellQuote('bad\0arg'), /Null byte/);

  const uri = encodeRemoteCheckout('env-a', '/srv/my repo/');
  assert.equal(uri, 'orca-remote://env-a/srv/my repo');
  assert.deepEqual(parseRemoteCheckout(uri), {
    uri: 'orca-remote://env-a/srv/my repo',
    hostName: 'env-a',
    remotePath: '/srv/my repo',
  });
  assert.equal(parseRemoteCheckout('/local/path/repo'), null);
});

test('nested Git repository scanner handles .git directories, gitdir files, skip dirs, and maxDepth', async t => {
  const root = await mkdtemp(join(tmpdir(), 'orca-git-wb-nested-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const folder = join(root, 'workspace-root');
  const repoOne = join(folder, 'service-a');
  const repoTwo = join(folder, 'group', 'service-b');
  const tooDeep = join(folder, 'level1', 'level2', 'deep-repo');
  const skippedNodeModules = join(folder, 'node_modules', 'pkg-repo');
  const skippedDist = join(folder, 'dist', 'artifact-repo');
  const realGitDir = join(root, 'linked-gitdir');
  const repoWorktreeFile = join(folder, 'linked-wt');

  await Promise.all([repoOne, repoTwo, tooDeep, skippedNodeModules, skippedDist, realGitDir, repoWorktreeFile].map(
    dir => mkdir(dir, { recursive: true }),
  ));
  initGitRepo(repoOne, 'main');
  initGitRepo(repoTwo, 'develop');
  initGitRepo(tooDeep, 'main');
  initGitRepo(skippedNodeModules, 'main');
  initGitRepo(skippedDist, 'main');
  await writeFile(join(repoWorktreeFile, '.git'), `gitdir: ${realGitDir}\n`);

  const found = await scanNestedGitRepos(folder, { maxDepth: 2, maxRepos: 50 });
  const labels = found.map(item => item.label).sort();
  assert.deepEqual(labels, [
    'workspace-root/group/service-b',
    'workspace-root/linked-wt',
    'workspace-root/service-a',
  ]);
});

test('multi-host discovery aggregates local, paired environments, and isolates failing environments', async t => {
  const root = await mkdtemp(join(tmpdir(), 'orca-git-wb-multihost-'));
  t.after(() => {
    clearRemoteDiscoveryCache();
    return rm(root, { recursive: true, force: true });
  });

  const localRepo = join(root, 'local-app');
  const folderRoot = join(root, 'multi-folder');
  const nestedRepo = join(folderRoot, 'nested-app');
  const sshConfigPath = join(root, 'ssh_config');
  await Promise.all([localRepo, nestedRepo].map(dir => mkdir(dir, { recursive: true })));
  initGitRepo(localRepo, 'main');
  initGitRepo(nestedRepo, 'feature-nested');
  await writeFile(sshConfigPath, 'Host env-ready\n  HostName 203.0.113.5\n');

  const mock = createMockOrca({
    projects: [
      { id: 'p-local', name: 'local-app', kind: 'git', hostId: 'local', path: localRepo },
      { id: 'p-folder', name: 'multi-folder', kind: 'folder', hostId: 'local', path: folderRoot },
    ],
    settings: {
      remoteDiscovery: true,
      scanNestedRepos: true,
      sshHostMap: '',
    },
  });

  const runCli = async (_bin, args) => {
    const key = args.join(' ');
    if (key === 'host list --json') {
      return {
        stdout: JSON.stringify({
          ok: true,
          result: {
            hosts: [
              { kind: 'local', name: 'this machine', id: 'local' },
              { kind: 'environment', name: 'env-ready', id: 'env-1', platform: 'linux' },
              { kind: 'environment', name: 'env-unmapped', id: 'env-2', platform: 'darwin' },
              { kind: 'environment', name: 'env-offline', id: 'env-3', platform: 'linux' },
              { kind: 'ssh', name: 'alias-only', id: 'ssh-1', connected: false },
            ],
          },
        }),
      };
    }
    if (key === 'repo list --environment env-ready --json') {
      return {
        stdout: JSON.stringify({
          ok: true,
          result: {
            repos: [{ id: 'r1', path: '/srv/alpha', displayName: 'alpha', kind: 'git' }],
          },
        }),
      };
    }
    if (key === 'worktree ps --environment env-ready --json') {
      return {
        stdout: JSON.stringify({
          ok: true,
          result: {
            worktrees: [
              { workspaceKind: 'git', repo: 'alpha', repoId: 'r1', path: '/srv/alpha', branch: 'refs/heads/main', isArchived: false },
              { workspaceKind: 'git', repo: 'alpha', repoId: 'r1', path: '/srv/wt/alpha-feat', branch: 'refs/heads/feat', isArchived: false },
            ],
          },
        }),
      };
    }
    if (key === 'repo list --environment env-unmapped --json') {
      return {
        stdout: JSON.stringify({
          ok: true,
          result: {
            repos: [{ id: 'r2', path: '/opt/beta', displayName: 'beta', kind: 'git' }],
          },
        }),
      };
    }
    if (key === 'worktree ps --environment env-unmapped --json') {
      return { stdout: JSON.stringify({ ok: true, result: { worktrees: [] } }) };
    }
    if (key.includes('env-offline')) {
      throw new Error('timeout contacting offline host');
    }
    throw new Error(`Unexpected CLI args: ${key}`);
  };

  clearRemoteDiscoveryCache();
  const catalog = await listOrcaProjects(mock.orca, {
    git,
    runCli,
    sshConfigPath,
    forceRefresh: true,
  });

  const labels = catalog.projects.map(item => item.label);
  assert.ok(labels.includes('local-app'));
  assert.ok(labels.includes('multi-folder/nested-app'));
  assert.ok(labels.includes('[env-ready] alpha'));
  assert.ok(labels.includes('[env-unmapped] beta'));

  const alpha = catalog.projects.find(item => item.label === '[env-ready] alpha');
  assert.equal(alpha.hostName, 'env-ready');
  assert.equal(alpha.sshAlias, 'env-ready');
  assert.equal(alpha.remoteReady, true);
  assert.equal(alpha.checkouts.length, 2);
  assert.deepEqual(alpha.checkouts.map(item => item.branch).sort(), ['feat', 'main']);

  const beta = catalog.projects.find(item => item.label === '[env-unmapped] beta');
  assert.equal(beta.hostName, 'env-unmapped');
  assert.equal(beta.sshAlias, null);
  assert.equal(beta.remoteReady, false);
});

test('remote-git executes safe SSH git operations, escapes paths, and explains missing SSH aliases', async () => {
  const remote = parseRemoteCheckout("orca-remote://env-alpha/srv/it's repo");
  const recorded = [];

  const mockRunSsh = async (alias, command, options) => {
    recorded.push({ alias, command, input: options?.input });
    if (command.includes("'status'")) {
      return {
        stdout: [
          '# branch.oid 1111111111111111111111111111111111111111',
          '# branch.head main',
          '# branch.upstream origin/main',
          '# branch.ab +2 -1',
          '1 .M N... 100644 100644 100644 aaa bbb src/app.js',
          '1 M. N... 100644 100644 100644 aaa bbb README.md',
          '? notes.txt',
          '',
        ].join('\0'),
      };
    }
    if (command.includes("'rev-parse' '--absolute-git-dir'")) {
      return { stdout: '' };
    }
    if (command.includes("'remote'")) {
      return { stdout: 'origin\n' };
    }
    if (command.includes("'diff'")) {
      return { stdout: '@@ -1 +1 @@\n-old\n+new\n' };
    }
    if (command.includes("'add'") || command.includes("'restore'")) {
      return { stdout: '' };
    }
    if (command.includes("'commit'")) {
      return { stdout: '' };
    }
    if (command.includes("'show-ref'")) {
      return { stdout: '1111111111111111111111111111111111111111 refs/heads/main\n' };
    }
    if (command.includes("'log'")) {
      return { stdout: '1111111111111111111111111111111111111111\x00\x00Tester\x002026-12-27T00:00:00Z\x00Initial commit\x00' };
    }
    return { stdout: '' };
  };

  // 1. Missing SSH alias returns localized setup guidance
  await assert.rejects(
    handleRemoteToolCall({ name: 'git_status', args: { repoPath: remote.uri }, remote, sshAlias: null, locale: 'zh-CN' }),
    /env-alpha[\s\S]*Environment SSH aliases/,
  );
  await assert.rejects(
    handleRemoteToolCall({ name: 'git_status', args: { repoPath: remote.uri }, remote, sshAlias: null, locale: 'en' }),
    /no SSH alias configured[\s\S]*env-alpha=your-ssh-alias/,
  );

  // 2. Local-only actions return friendly remote-unsupported error
  await assert.rejects(
    handleRemoteToolCall({ name: 'desktop_pick_checkout', args: {}, remote, sshAlias: 'ssh-alpha', locale: 'en' }),
    /not yet supported for remote SSH checkouts/,
  );

  // 3. git_status parses remote porcelain v2 and single-quotes path with apostrophe
  const status = await handleRemoteToolCall({
    name: 'git_status',
    args: { repoPath: remote.uri },
    remote,
    sshAlias: 'ssh-alpha',
    runSsh: mockRunSsh,
  });
  assert.equal(status.checkout, remote.uri);
  assert.equal(status.branch, 'main');
  assert.equal(status.ahead, 2);
  assert.equal(status.behind, 1);
  assert.equal(status.staged.length, 1);
  assert.equal(status.unstaged.length, 1);
  assert.equal(status.untracked.length, 1);
  assert.equal(status.hasRemote, true);
  assert.ok(recorded.some(call => call.alias === 'ssh-alpha' && call.command.includes("'/srv/it'\\''s repo'")));

  // 4. git_file diff and path traversal rejection
  const diffView = await handleRemoteToolCall({
    name: 'git_file',
    args: { repoPath: remote.uri, path: 'src/app.js', group: 'unstaged', mode: 'diff' },
    remote,
    sshAlias: 'ssh-alpha',
    runSsh: mockRunSsh,
  });
  assert.match(diffView.text, /\+new/);
  await assert.rejects(
    handleRemoteToolCall({
      name: 'git_file',
      args: { repoPath: remote.uri, path: '../etc/passwd', group: 'unstaged', mode: 'source' },
      remote,
      sshAlias: 'ssh-alpha',
      runSsh: mockRunSsh,
    }),
    /escapes checkout/,
  );

  // 5. git_staging passes null-terminated pathspec via stdin
  await handleRemoteToolCall({
    name: 'git_staging',
    args: { repoPath: remote.uri, path: 'notes.txt', group: 'untracked', action: 'stage' },
    remote,
    sshAlias: 'ssh-alpha',
    runSsh: mockRunSsh,
  });
  const stageCall = recorded.find(call => call.command.includes("'add'") && call.command.includes('--pathspec-from-file=-'));
  assert.ok(stageCall);
  assert.equal(stageCall.input, 'notes.txt\0');

  // 6. git_history returns decorated commits
  const history = await handleRemoteToolCall({
    name: 'git_history',
    args: { repoPath: remote.uri },
    remote,
    sshAlias: 'ssh-alpha',
    runSsh: mockRunSsh,
  });
  assert.equal(history.commits[0].subject, 'Initial commit');
  assert.ok(history.commits[0].refs.some(ref => ref.kind === 'head'));

  // 7. handleOrcaToolCall routes remote URIs through sshHostMap setting
  const orcaWithMap = createMockOrca({
    settings: { remoteDiscovery: false, scanNestedRepos: false, sshHostMap: 'env-alpha=ssh-alpha' },
  });
  const routed = await handleOrcaToolCall(
    orcaWithMap.orca,
    { name: 'git_status', arguments: { repoPath: remote.uri } },
    { runSsh: mockRunSsh, sshConfigPath: '/nonexistent/ssh_config' },
  );
  assert.equal(routed.structuredContent.checkout, remote.uri);
  assert.equal(routed.structuredContent.sshAlias, 'ssh-alpha');
});

test('Orca UI model groups repos by host and nested folder, filters devices, and parses SSH setup notices', async () => {
  const uiModelSource = await readFile(join(repoRoot, 'plugins', 'orca-git-workbench', 'ui-model.js'), 'utf8');
  const sandbox = {};
  vm.runInNewContext(uiModelSource, sandbox);
  const model = sandbox.OrcaUiModel;
  assert.ok(model);

  // 1. Single local host hides filter bar
  const singleGroups = model.buildDeviceGroups({
    entries: [
      { checkoutPath: '/local/solo', label: 'solo', current: true, projectMeta: { hostName: 'local', hostKind: 'local', remoteReady: true, shortName: 'solo' } },
    ],
    locale: 'zh-CN',
  });
  assert.equal(singleGroups.length, 1);
  assert.equal(singleGroups[0].displayName, '本机');
  assert.equal(singleGroups[0].badge.tone, 'local');
  const singleVisible = model.resolveVisibleGroups({ groups: singleGroups, activeHostFilter: 'all', expandedDevices: ['local'] });
  assert.equal(singleVisible.showFilterBar, false);

  // 2. Multi-host with nested folder and same-name repos across hosts
  const multiEntries = [
    { checkoutPath: '/local/app', label: 'app', current: false, projectMeta: { hostName: 'local', hostKind: 'local', remoteReady: true, shortName: 'app' } },
    { checkoutPath: '/local/bundle/api', label: 'bundle/api', current: false, projectMeta: { hostName: 'local', hostKind: 'local', remoteReady: true, shortName: 'api', folderGroup: 'bundle' } },
    { checkoutPath: '/local/bundle/web', label: 'bundle/web', current: false, projectMeta: { hostName: 'local', hostKind: 'local', remoteReady: true, shortName: 'web', folderGroup: 'bundle' } },
    { checkoutPath: 'orca-remote://env-one/srv/app', label: '[env-one] app', current: false, projectMeta: { hostName: 'env-one', hostKind: 'environment', remoteReady: true, sshAlias: 'alias-one', shortName: 'app' } },
    { checkoutPath: 'orca-remote://env-two/opt/tool', label: '[env-two] tool', current: true, projectMeta: { hostName: 'env-two', hostKind: 'environment', remoteReady: false, sshAlias: null, shortName: 'tool' } },
  ];
  const groupsZh = model.buildDeviceGroups({ entries: multiEntries, locale: 'zh-CN' });
  assert.deepEqual([...groupsZh.map(g => g.hostName)], ['local', 'env-one', 'env-two']);
  assert.equal(groupsZh[0].folders.length, 1);
  assert.equal(groupsZh[0].folders[0].name, 'bundle');
  assert.equal(groupsZh[0].folders[0].count, 2);
  assert.equal(groupsZh[0].standalone[0].meta.shortName, 'app');
  assert.equal(groupsZh[1].badge.tone, 'ready');
  assert.equal(groupsZh[1].badge.text, 'SSH');
  assert.equal(groupsZh[1].standalone[0].meta.shortName, 'app');
  assert.equal(groupsZh[2].badge.tone, 'missing');
  assert.equal(groupsZh[2].badge.text, '未配 SSH');

  const groupsEn = model.buildDeviceGroups({ entries: multiEntries, locale: 'en' });
  assert.equal(groupsEn[0].displayName, 'Local');
  assert.equal(groupsEn[2].badge.text, 'No SSH');

  // 3. Default expansion: local + host with current checkout expand; others stay collapsed
  const resolvedDefault = model.resolveVisibleGroups({ groups: groupsZh, activeHostFilter: 'all', expandedDevices: ['local'], expandedFolders: [] });
  assert.equal(resolvedDefault.showFilterBar, true);
  assert.equal(resolvedDefault.groups[0].expanded, true);
  assert.equal(resolvedDefault.groups[0].folders[0].expanded, false);
  assert.equal(resolvedDefault.groups[1].expanded, false);
  assert.equal(resolvedDefault.groups[2].expanded, true);

  // 4. All collapsed except explicit filter auto-expands filtered host
  const filtered = model.resolveVisibleGroups({ groups: groupsZh, activeHostFilter: 'env-one', expandedDevices: [], expandedFolders: [] });
  assert.equal(filtered.effectiveFilter, 'env-one');
  assert.equal(filtered.groups.length, 1);
  assert.equal(filtered.groups[0].hostName, 'env-one');
  assert.equal(filtered.groups[0].expanded, true);

  // 5. Missing host filter safely falls back to all
  const staleFilter = model.resolveVisibleGroups({ groups: groupsZh, activeHostFilter: 'removed-env', expandedDevices: [] });
  assert.equal(staleFilter.effectiveFilter, 'all');

  // 6. SSH missing notice parsing in zh-CN and en
  const zhNotice = model.parseMissingSshNotice(
    '远程环境「env-two」未配置 SSH 别名，无法直接读取或操作 /opt/tool。请在 Orca 设置中添加映射。',
    'zh-CN',
  );
  assert.equal(zhNotice.envName, 'env-two');
  assert.equal(zhNotice.remotePath, '/opt/tool');
  assert.equal(zhNotice.example, 'env-two=your-ssh-alias');
  assert.match(zhNotice.title, /未配置 SSH 别名/);

  const enNotice = model.parseMissingSshNotice(
    'Remote environment "env-two" has no SSH alias configured for /opt/tool. Add a mapping.',
    'en',
  );
  assert.equal(enNotice.envName, 'env-two');
  assert.equal(enNotice.remotePath, '/opt/tool');
  assert.equal(enNotice.copyLabel, 'Copy example');

  assert.equal(model.parseMissingSshNotice('fatal: not a git repository', 'en'), null);
});

test('Orca projects include structured grouping fields and panel HTML keeps feedback out of overlay', async t => {
  const root = await mkdtemp(join(tmpdir(), 'orca-git-wb-structured-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const folder = join(root, 'projects-dir');
  const subRepo = join(folder, 'sub-service');
  await mkdir(subRepo, { recursive: true });
  initGitRepo(subRepo, 'main');

  const mock = createMockOrca({
    projects: [{ id: 'p-folder', name: 'projects-dir', kind: 'folder', hostId: 'local', path: folder }],
    settings: { remoteDiscovery: false, scanNestedRepos: true, sshHostMap: '' },
  });
  const catalog = await listOrcaProjects(mock.orca, { git });
  const nested = catalog.projects.find(item => item.shortName === 'sub-service');
  assert.ok(nested);
  assert.equal(nested.hostName, 'local');
  assert.equal(nested.hostKind, 'local');
  assert.equal(nested.folderGroup, 'projects-dir');
  assert.equal(nested.remoteReady, true);
  assert.equal(nested.sshReady, true);

  const html = await readFile(join(repoRoot, 'plugins', 'orca-git-workbench', 'panel.html'), 'utf8');
  assert.match(html, /\.sc-workspace-feedback\s*\{[^}]*position:\s*static\s*!important/);
  assert.match(html, /orca-ssh-notice/);
  assert.match(html, /orca-ssh-select/);
  assert.match(html, /orca-ssh-test-btn/);
  assert.match(html, /orca-ssh-reopen-bar/);
  assert.match(html, /orca-sync-status/);
  assert.match(html, /orca-host-filter/);
  assert.match(html, /orca-device-group/);
  assert.match(html, /orca-folder-group/);
  assert.match(html, /orca-loading-hint/);
  assert.doesNotMatch(html, /orca-folder-icon/);
});

test('parseSshConfigEntries extracts Host/HostName safely, classifies Git hosts, and skips sensitive directives', () => {
  const sample = `
    # Global wildcard should be ignored
    Host *
      ServerAliveInterval 60
      IdentityFile ~/.ssh/secret_key

    Host prod-box
      HostName 203.0.113.20
      User deploy
      IdentityFile ~/.ssh/prod_key

    Host github.com
      HostName ssh.github.com
      Port 443

    Host gitee-work
      HostName gitee.com

    Host bad-wild-*
      HostName 203.0.113.21

    Host -dangerous
      HostName 203.0.113.22
  `;
  const entries = parseSshConfigEntries(sample);
  assert.deepEqual(entries, [
    { alias: 'prod-box', hostName: '203.0.113.20', isGitHost: false },
    { alias: 'github.com', hostName: 'ssh.github.com', isGitHost: true },
    { alias: 'gitee-work', hostName: 'gitee.com', isGitHost: true },
  ]);
  const serialized = JSON.stringify(entries);
  assert.equal(serialized.includes('secret_key'), false);
  assert.equal(serialized.includes('prod_key'), false);
  assert.equal(serialized.includes('IdentityFile'), false);
});

test('recommendSshCandidates prioritizes exact alias and non-loopback endpoint matches', () => {
  const endpoints = extractEndpointHostnames({
    endpoints: [
      { kind: 'websocket', endpoint: 'ws://127.0.0.1:4999' },
      { kind: 'websocket', endpoint: 'ws://203.0.113.50:8443' },
      { kind: 'websocket', endpoint: 'ws://localhost:3000' },
    ],
  });
  assert.deepEqual(endpoints, ['203.0.113.50']);

  const entries = [
    { alias: 'github.com', hostName: 'github.com', isGitHost: true },
    { alias: 'other-vps', hostName: '203.0.113.99', isGitHost: false },
    { alias: 'matched-vps', hostName: '203.0.113.50', isGitHost: false },
    { alias: 'local-loop', hostName: '127.0.0.1', isGitHost: false },
  ];

  const byEndpoint = recommendSshCandidates({ envName: 'remote-env', entries, envEndpoints: ['203.0.113.50', '127.0.0.1'] });
  assert.equal(byEndpoint[0].alias, 'matched-vps');
  assert.equal(byEndpoint[0].recommended, true);
  assert.equal(byEndpoint[0].reason, 'endpoint-match');
  assert.equal(byEndpoint.find(item => item.alias === 'local-loop').recommended, false);
  assert.equal(byEndpoint.at(-1).alias, 'github.com');

  const byExact = recommendSshCandidates({ envName: 'other-vps', entries, envEndpoints: [] });
  assert.equal(byExact[0].alias, 'other-vps');
  assert.equal(byExact[0].recommended, true);
  assert.equal(byExact[0].reason, 'exact-alias');
});

test('diagnoseSshError produces clear zh-CN and en diagnostics across failure categories', () => {
  assert.equal(diagnoseSshError({ stderr: 'Permission denied (publickey).', alias: 'srv', locale: 'zh-CN' }).code, 'auth');
  assert.match(diagnoseSshError({ stderr: 'Permission denied (publickey).', alias: 'srv', locale: 'zh-CN' }).message, /免密认证失败/);
  assert.match(diagnoseSshError({ stderr: 'Permission denied (publickey).', alias: 'srv', locale: 'en' }).message, /authentication failed/i);

  assert.equal(diagnoseSshError({ stderr: 'ssh: connect to host x port 22: Operation timed out', alias: 'srv', locale: 'zh-CN' }).code, 'unreachable');
  assert.match(diagnoseSshError({ stderr: 'Connection refused', alias: 'srv', locale: 'en' }).message, /Unable to reach/i);

  assert.equal(diagnoseSshError({ stderr: 'Host key verification failed.', alias: 'srv', locale: 'zh-CN' }).code, 'hostkey');
  assert.match(diagnoseSshError({ stderr: 'Host key verification failed.', alias: 'srv', locale: 'zh-CN' }).message, /ssh srv/);

  assert.equal(diagnoseSshError({ stage: 'repo', remotePath: '/srv/missing', locale: 'zh-CN' }).code, 'repo-missing');
  assert.match(diagnoseSshError({ stage: 'repo', remotePath: '/srv/missing', locale: 'en' }).message, /\/srv\/missing/);
});

test('testAndSaveSsh validates aliases, checks repo path, writes settings, and falls back to storage', async () => {
  const savedSettings = new Map();
  const mock = createMockOrca({ settings: { remoteDiscovery: true, scanNestedRepos: true, sshHostMap: 'existing=alias-0' } });
  mock.orca.settings.set = async (key, value) => {
    savedSettings.set(key, value);
  };

  // 1. Option injection rejected without calling SSH
  let sshCalled = false;
  const badAlias = await testAndSaveSsh({
    orca: mock.orca,
    envName: 'env-a',
    alias: '-oProxyCommand=id',
    runSsh: async () => { sshCalled = true; return { stdout: '' }; },
  });
  assert.equal(badAlias.ok, false);
  assert.equal(badAlias.code, 'invalid-alias');
  assert.equal(sshCalled, false);

  // 2. Failing SSH test does NOT persist mapping
  const authFail = await testAndSaveSsh({
    orca: mock.orca,
    envName: 'env-a',
    alias: 'alias-a',
    locale: 'zh-CN',
    runSsh: async () => { throw Object.assign(new Error('failed'), { stderr: 'Permission denied (publickey).' }); },
  });
  assert.equal(authFail.ok, false);
  assert.equal(authFail.code, 'auth');
  assert.equal(savedSettings.size, 0);

  // 3. SSH connects but remote repo is missing -> does NOT persist
  const repoFail = await testAndSaveSsh({
    orca: mock.orca,
    envName: 'env-a',
    alias: 'alias-a',
    remotePath: '/srv/missing',
    locale: 'en',
    runSsh: async () => ({ stdout: '__ORCA_SSH_OK__\n__ORCA_REPO_MISSING__\n' }),
  });
  assert.equal(repoFail.ok, false);
  assert.equal(repoFail.code, 'repo-missing');
  assert.equal(savedSettings.size, 0);

  // 4. Success persists merged sshHostMap via settings.set
  let onSavedCount = 0;
  const okRes = await testAndSaveSsh({
    orca: mock.orca,
    envName: 'env-a',
    alias: 'alias-a',
    remotePath: '/srv/repo',
    runSsh: async () => ({ stdout: '__ORCA_SSH_OK__\n__ORCA_REPO_OK__\n' }),
    onSaved: () => { onSavedCount++; },
  });
  assert.deepEqual(okRes, { ok: true, envName: 'env-a', alias: 'alias-a', savedVia: 'settings' });
  assert.equal(savedSettings.get('sshHostMap'), 'existing=alias-0,env-a=alias-a');
  assert.equal(onSavedCount, 1);

  // 5. Fallback to orca.storage when settings.set rejects
  mock.orca.settings.set = async () => { throw new Error('settings read-only'); };
  const fallbackRes = await testAndSaveSsh({
    orca: mock.orca,
    envName: 'env-b',
    alias: 'alias-b',
    runSsh: async () => ({ stdout: '__ORCA_SSH_OK__\n' }),
  });
  assert.deepEqual(fallbackRes, { ok: true, envName: 'env-b', alias: 'alias-b', savedVia: 'storage' });
  const overrides = await mock.orca.storage.get(SSH_HOST_MAP_OVERRIDES_KEY);
  assert.deepEqual(overrides, { 'env-b': 'alias-b' });
});

test('listOrcaProjects supports stale-while-revalidate snapshot and cold-start progressive remote loading', async t => {
  const root = await mkdtemp(join(tmpdir(), 'orca-git-wb-swr-'));
  t.after(() => {
    clearRemoteDiscoveryCache();
    return rm(root, { recursive: true, force: true });
  });

  const localRepo = join(root, 'local-repo');
  await mkdir(localRepo, { recursive: true });
  initGitRepo(localRepo, 'main');

  const runCli = async (_bin, args) => {
    const key = args.join(' ');
    if (key === 'host list --json') {
      return {
        stdout: JSON.stringify({
          ok: true,
          result: { hosts: [{ kind: 'environment', name: 'env-fast', id: 'e1', platform: 'linux' }] },
        }),
      };
    }
    if (key === 'repo list --environment env-fast --json') {
      return {
        stdout: JSON.stringify({
          ok: true,
          result: { repos: [{ id: 'r1', path: '/srv/remote-app', displayName: 'remote-app', kind: 'git' }] },
        }),
      };
    }
    if (key === 'worktree ps --environment env-fast --json') {
      return { stdout: JSON.stringify({ ok: true, result: { worktrees: [] } }) };
    }
    throw new Error(`Unexpected CLI: ${key}`);
  };

  // 1. Cold start returns local immediately and pushes full list via onUpdate
  clearRemoteDiscoveryCache();
  const coldMock = createMockOrca({
    projects: [{ id: 'p-local', name: 'local-repo', kind: 'git', hostId: 'local', path: localRepo }],
    settings: { remoteDiscovery: true, scanNestedRepos: false, sshHostMap: '' },
  });
  const updates = [];
  const coldRes = await listOrcaProjects(coldMock.orca, {
    git,
    runCli,
    sshConfigPath: '/nonexistent/ssh_config',
    onUpdate: payload => updates.push(payload),
    waitForBackground: true,
  });
  assert.equal(coldRes.discoveringRemote, true);
  assert.equal(coldRes.projects.length, 1);
  assert.equal(coldRes.projects[0].hostName, 'local');
  assert.equal(updates.length, 1);
  assert.equal(updates[0].projects.length, 2);
  assert.ok(await coldMock.orca.storage.get(PROJECTS_SNAPSHOT_KEY));

  // 2. Stale snapshot returns immediately with stale: true and refreshes in background
  const staleSnapshot = {
    projects: [{ projectId: 'stale', projectName: 'stale-repo', label: 'stale-repo', path: localRepo, hostName: 'local', hostKind: 'local', remoteReady: true, checkouts: [] }],
    hosts: [{ id: 'local', name: 'local', kind: 'local', sshAlias: null, remoteReady: true }],
    homeDirectory: root,
    discovery: { source: 'Orca workspaces' },
    updatedAt: Date.now() - 120_000,
  };
  clearRemoteDiscoveryCache();
  const swrMock = createMockOrca({
    projects: [{ id: 'p-local', name: 'local-repo', kind: 'git', hostId: 'local', path: localRepo }],
    storage: { [PROJECTS_SNAPSHOT_KEY]: staleSnapshot },
    settings: { remoteDiscovery: true, scanNestedRepos: false, sshHostMap: '' },
  });
  const swrUpdates = [];
  const swrRes = await listOrcaProjects(swrMock.orca, {
    git,
    runCli,
    sshConfigPath: '/nonexistent/ssh_config',
    onUpdate: payload => swrUpdates.push(payload),
    waitForBackground: true,
  });
  assert.equal(swrRes.stale, true);
  assert.equal(swrRes.refreshing, true);
  assert.equal(swrRes.projects[0].label, 'stale-repo');
  assert.equal(swrUpdates.length, 1);
  assert.equal(swrUpdates[0].projects.length, 2);
});

test('handleSshCandidates combines ssh config entries and environment endpoints', async t => {
  const root = await mkdtemp(join(tmpdir(), 'orca-git-wb-candidates-'));
  t.after(() => {
    clearEnvironmentEndpointsCache();
    return rm(root, { recursive: true, force: true });
  });
  const sshConfig = join(root, 'config');
  await writeFile(sshConfig, 'Host my-box\n  HostName 203.0.113.88\nHost github.com\n  HostName github.com\n');

  const mock = createMockOrca({ settings: { remoteDiscovery: true, scanNestedRepos: true, sshHostMap: '' } });
  const result = await handleSshCandidates(mock.orca, { envName: 'env-prod' }, {
    sshConfigPath: sshConfig,
    runSshG: async alias => ({ stdout: `hostname ${alias === 'my-box' ? '203.0.113.88' : alias}\n` }),
    runCli: async () => ({
      stdout: JSON.stringify({
        ok: true,
        result: {
          environments: [{ name: 'env-prod', endpoints: [{ kind: 'websocket', endpoint: 'ws://203.0.113.88:9000' }] }],
        },
      }),
    }),
  });
  assert.equal(result.envName, 'env-prod');
  assert.equal(result.hasConfigFile, true);
  assert.equal(result.candidates[0].alias, 'my-box');
  assert.equal(result.candidates[0].recommended, true);
  assert.equal(result.candidates[1].alias, 'github.com');
  assert.equal(result.candidates[1].isGitHost, true);
});

test('buildSshBaseArgs enables ControlMaster only on non-Windows without noMux and never relaxes host keys', async t => {
  const root = await mkdtemp(join(tmpdir(), 'orca-git-wb-sshargs-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sshDir = join(root, '.ssh');

  const unixArgs = buildSshBaseArgs({ alias: 'my-host', connectTimeout: 4, platform: 'darwin', sshDir, noMux: false });
  assert.ok(unixArgs.includes('ControlMaster=auto'));
  assert.ok(unixArgs.some(arg => arg.startsWith('ControlPath=') && arg.endsWith('gw-%C')));
  assert.ok(unixArgs.includes('ControlPersist=300'));
  assert.ok(unixArgs.includes('BatchMode=yes'));
  assert.ok(unixArgs.includes('ConnectTimeout=4'));
  assert.equal(unixArgs.includes('--'), true);
  assert.equal(unixArgs.at(-1), 'my-host');
  assert.equal(unixArgs.some(arg => /StrictHostKeyChecking=no/i.test(arg)), false);

  const noMuxArgs = buildSshBaseArgs({ alias: 'my-host', platform: 'linux', sshDir, noMux: true });
  assert.equal(noMuxArgs.some(arg => arg.startsWith('ControlMaster=')), false);

  const winArgs = buildSshBaseArgs({ alias: 'my-host', platform: 'win32', sshDir, noMux: false });
  assert.equal(winArgs.some(arg => arg.startsWith('ControlMaster=')), false);
});

test('remote SSH limits per-host concurrency to 6 and trips 20s circuit breaker with manual bypass', async t => {
  clearSshCircuitBreaker();
  t.after(() => clearSshCircuitBreaker());

  const remote = parseRemoteCheckout('orca-remote://env-limit/srv/repo');
  let active = 0;
  let peak = 0;
  const mockRun = async (_alias, command) => {
    active++;
    peak = Math.max(peak, active);
    await new Promise(resolve => setTimeout(resolve, 25));
    active--;
    if (command.includes("'status'")) return { stdout: '# branch.head main\0' };
    return { stdout: '' };
  };

  await Promise.all(Array.from({ length: 10 }, () => handleRemoteToolCall({
    name: 'git_status',
    args: { repoPath: remote.uri },
    remote,
    sshAlias: 'limit-host',
    runSsh: mockRun,
  })));
  assert.ok(peak <= MAX_SSH_SESSIONS, `Expected peak <= ${MAX_SSH_SESSIONS}, got ${peak}`);
  assert.equal(active, 0);

  // Circuit breaker: fail once, next call fails fast without invoking SSH, bypass retries, success clears.
  let callCount = 0;
  const failingRun = async () => {
    callCount++;
    throw Object.assign(new Error('Connection refused'), { code: 255, stderr: 'Connection refused' });
  };
  await assert.rejects(
    handleRemoteToolCall({ name: 'git_status', args: { repoPath: remote.uri }, remote, sshAlias: 'flaky-host', runSsh: failingRun }),
    /Connection refused/,
  );
  const callsAfterFirstFailure = callCount;
  assert.ok(callsAfterFirstFailure >= 1);

  await assert.rejects(
    handleRemoteToolCall({ name: 'git_status', args: { repoPath: remote.uri }, remote, sshAlias: 'flaky-host', runSsh: failingRun }),
    err => err.circuitOpen === true,
  );
  assert.equal(callCount, callsAfterFirstFailure, 'Circuit breaker should short-circuit without spawning SSH');

  const okRun = async () => {
    callCount++;
    return { stdout: '__ORCA_SSH_OK__\n' };
  };
  const bypassed = await testAndSaveSsh({
    orca: createMockOrca().orca,
    envName: 'env-limit',
    alias: 'flaky-host',
    runSsh: okRun,
  });
  assert.equal(bypassed.ok, true);
  assert.equal(callCount, callsAfterFirstFailure + 1, 'Manual testAndSaveSsh must bypass circuit breaker');

  // Circuit breaker should now be cleared for flaky-host.
  await handleRemoteToolCall({
    name: 'git_status',
    args: { repoPath: remote.uri },
    remote,
    sshAlias: 'flaky-host',
    runSsh: async () => ({ stdout: '# branch.head main\0' }),
  });
});

test('readSshConfigEntries tracks Include files with wildcard and cycle protection', async t => {
  const root = await mkdtemp(join(tmpdir(), 'orca-git-wb-include-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const confD = join(root, 'conf.d');
  await mkdir(confD, { recursive: true });
  const mainConfig = join(root, 'config');
  const subA = join(confD, '01-servers.conf');
  const subB = join(confD, '02-loop.conf');

  await writeFile(mainConfig, `Include ${join(confD, '*.conf')}\nHost root-box\n  HostName 203.0.113.10\n`);
  await writeFile(subA, 'Host alpha-srv\n  HostName 203.0.113.11\n');
  await writeFile(subB, `Include ${mainConfig}\nHost beta-srv\n  HostName 203.0.113.12\n`);

  const { entries, hasConfigFile } = await readSshConfigEntries(mainConfig);
  assert.equal(hasConfigFile, true);
  assert.deepEqual(
    entries.map(item => item.alias).sort(),
    ['alpha-srv', 'beta-srv', 'root-box'],
  );
});

test('resolveAutoSshAlias uses ssh -G uniquely, ignores loopback and ambiguity, and honors explicit map', () => {
  const parsedG = parseSshGOutput('hostname 203.0.113.77\nport 2222\nuser deploy\n');
  assert.deepEqual(parsedG, { hostname: '203.0.113.77', port: 2222, user: 'deploy' });

  const entries = [
    { alias: 'box-unique', hostName: 'box.internal', isGitHost: false },
    { alias: 'dup-a', hostName: '203.0.113.99', isGitHost: false },
    { alias: 'dup-b', hostName: '203.0.113.99', isGitHost: false },
    { alias: 'local-alias', hostName: '127.0.0.1', isGitHost: false },
    { alias: 'exact-name', hostName: null, isGitHost: false },
  ];
  const sshGByAlias = new Map([
    ['box-unique', { hostname: '203.0.113.77', port: 22, user: 'ops' }],
    ['dup-a', { hostname: '203.0.113.99', port: 22, user: 'ops' }],
    ['dup-b', { hostname: '203.0.113.99', port: 22, user: 'ops' }],
    ['local-alias', { hostname: '127.0.0.1', port: 22, user: 'ops' }],
  ]);

  // 1. Unique non-loopback match via ssh -G
  assert.deepEqual(
    resolveAutoSshAlias({
      envName: 'prod-env',
      envInfo: { endpoints: [{ hostname: '203.0.113.77', port: 8443 }] },
      entries,
      sshGByAlias,
    }),
    { alias: 'box-unique', source: 'auto-config' },
  );

  // 2. Ambiguous match (dup-a and dup-b share IP) must NOT guess
  assert.deepEqual(
    resolveAutoSshAlias({
      envName: 'ambig-env',
      envInfo: { endpoints: [{ hostname: '203.0.113.99', port: 8443 }] },
      entries,
      sshGByAlias,
    }),
    { alias: null, source: null },
  );

  // 3. Loopback endpoint must NOT auto-match
  assert.deepEqual(
    resolveAutoSshAlias({
      envName: 'tunnel-env',
      envInfo: { endpoints: [{ hostname: '127.0.0.1', port: 8443 }] },
      entries,
      sshGByAlias,
    }),
    { alias: null, source: null },
  );

  // 4. Explicit sshHostMap overrides auto-matching
  assert.deepEqual(
    resolveAutoSshAlias({
      envName: 'prod-env',
      envInfo: { endpoints: [{ hostname: '203.0.113.77', port: 8443 }] },
      entries,
      sshGByAlias,
      explicitMap: new Map([['prod-env', 'manual-override']]),
    }),
    { alias: 'manual-override', source: 'setting' },
  );
});

test('createLastingCache serves stale value while refreshing in background and survives failures', async () => {
  let count = 0;
  let shouldFail = false;
  let nowOffset = 0;
  const originalNow = Date.now;
  Date.now = () => originalNow() + nowOffset;
  try {
    const cache = createLastingCache(1000, async () => {
      count++;
      if (shouldFail) throw new Error('boom');
      return `v${count}`;
    });

    assert.equal(await cache.get(), 'v1');
    assert.equal(count, 1);

    // Still fresh -> no refetch
    assert.equal(await cache.get(), 'v1');
    assert.equal(count, 1);

    // Expired -> returns stale immediately and refreshes in background
    nowOffset = 2000;
    assert.equal(await cache.get(), 'v1');
    await new Promise(resolve => setTimeout(resolve, 15));
    assert.equal(count, 2);
    assert.equal(await cache.get(), 'v2');

    // Failure keeps last good value
    shouldFail = true;
    nowOffset = 5000;
    assert.equal(await cache.get(), 'v2');
    await new Promise(resolve => setTimeout(resolve, 15));
    assert.equal(await cache.get(), 'v2');

    // Invalidate triggers next background refresh cleanly
    shouldFail = false;
    cache.invalidate();
    assert.equal(await cache.get(), 'v2');
    await new Promise(resolve => setTimeout(resolve, 15));
    assert.equal(await cache.get(), 'v4');
  } finally {
    Date.now = originalNow;
  }
});

test('parseRemotePathMarker extracts safe PATH ignoring shell startup noise', () => {
  assert.equal(
    parseRemotePathMarker('Welcome to host!\n<gw-path>/opt/homebrew/bin:/usr/bin:/bin</gw-path>\nbye'),
    '/opt/homebrew/bin:/usr/bin:/bin',
  );
  assert.equal(parseRemotePathMarker('no marker here'), null);
  assert.equal(parseRemotePathMarker('<gw-path>bad\npath</gw-path>'), null);
  assert.equal(parseRemotePathMarker('<gw-path>   </gw-path>'), null);
});

test('remote discovery excludes folder repos reported as git in worktree ps and scans nested repos over SSH', async () => {
  clearRemoteDiscoveryCache();
  const runCli = async (_bin, args) => {
    const key = args.join(' ');
    if (key === 'host list --json') {
      return {
        stdout: JSON.stringify({
          ok: true,
          result: { hosts: [{ kind: 'environment', name: 'remote-mac', id: 'env-mac', platform: 'darwin' }] },
        }),
      };
    }
    if (key === 'repo list --environment remote-mac --json') {
      return {
        stdout: JSON.stringify({
          ok: true,
          result: {
            repos: [
              { id: 'r-home', path: '/srv/home-folder', displayName: 'Home', kind: 'folder' },
              { id: 'r-bundle', path: '/srv/bundle', displayName: 'bundle-dir', kind: 'folder' },
              { id: 'r-app', path: '/srv/app-repo', displayName: 'app-repo', kind: 'git' },
            ],
          },
        }),
      };
    }
    if (key === 'worktree ps --environment remote-mac --json') {
      // Simulate Orca reporting workspaceKind: 'git' for folder repos.
      return {
        stdout: JSON.stringify({
          ok: true,
          result: {
            worktrees: [
              { workspaceKind: 'git', repo: 'Home', repoId: 'r-home', path: '/srv/home-folder', branch: '', isArchived: false },
              { workspaceKind: 'git', repo: 'bundle-dir', repoId: 'r-bundle', path: '/srv/bundle', branch: '', isArchived: false },
              { workspaceKind: 'git', repo: 'app-repo', repoId: 'r-app', path: '/srv/app-repo', branch: 'refs/heads/main', isArchived: false },
            ],
          },
        }),
      };
    }
    throw new Error(`Unexpected CLI: ${key}`);
  };

  const runSsh = async (_alias, cmd) => {
    if (cmd.includes('/srv/bundle')) {
      return { stdout: '/srv/bundle/svc-a\x00master\x00/srv/bundle/svc-b\x00main\x00' };
    }
    return { stdout: '' };
  };

  // 1. With SSH alias ready: folder repos are excluded as bare Git entries, nested repos are expanded with folderGroup.
  const ready = await discoverRemoteHostsAndRepos({
    runCli,
    runSsh,
    sshHostMap: new Map([['remote-mac', 'remote-mac-ssh']]),
    scanNestedRepos: true,
    forceRefresh: true,
  });
  const readyNames = ready.projects.map(item => item.shortName).sort();
  assert.deepEqual(readyNames, ['app-repo', 'svc-a', 'svc-b']);
  const svcA = ready.projects.find(item => item.shortName === 'svc-a');
  assert.equal(svcA.folderGroup, 'bundle-dir');
  assert.equal(svcA.checkouts[0].branch, 'master');

  // 2. Without SSH alias: folder repos are still excluded so clicking never fails with "not a git repository".
  clearRemoteDiscoveryCache();
  const unmapped = await discoverRemoteHostsAndRepos({
    runCli,
    sshHostMap: new Map(),
    scanNestedRepos: true,
    forceRefresh: true,
  });
  assert.deepEqual(unmapped.projects.map(item => item.shortName), ['app-repo']);

  // 3. UI model preserves folderGroup on remote hosts identically to local hosts.
  const uiModelSource = await readFile(join(repoRoot, 'plugins', 'orca-git-workbench', 'ui-model.js'), 'utf8');
  const sandbox = {};
  vm.runInNewContext(uiModelSource, sandbox);
  const groups = sandbox.OrcaUiModel.buildDeviceGroups({
    entries: ready.projects.map(p => ({ checkoutPath: p.path, label: p.label, current: false, projectMeta: p })),
    locale: 'zh-CN',
  });
  assert.equal(groups.length, 1);
  assert.equal(groups[0].hostName, 'remote-mac');
  assert.equal(groups[0].folders.length, 1);
  assert.equal(groups[0].folders[0].name, 'bundle-dir');
  assert.equal(groups[0].folders[0].count, 2);
  assert.equal(groups[0].standalone.length, 1);
  assert.equal(groups[0].standalone[0].meta.shortName, 'app-repo');
});

test('bridge host filter keeps filtered-out device groups mounted so the filter bar never disappears', async () => {
  const uiModelSource = await readFile(join(repoRoot, 'plugins', 'orca-git-workbench', 'ui-model.js'), 'utf8');
  const bridgeSource = await readFile(join(repoRoot, 'plugins', 'orca-git-workbench', 'bridge.js'), 'utf8');

  class MockClassList {
    constructor(el) { this.el = el; }
    get _set() { return new Set((this.el.className || '').split(/\s+/).filter(Boolean)); }
    _save(set) { this.el.className = [...set].join(' '); }
    add(...names) { const s = this._set; names.forEach(n => s.add(n)); this._save(s); }
    remove(...names) { const s = this._set; names.forEach(n => s.delete(n)); this._save(s); }
    contains(name) { return this._set.has(name); }
  }

  class MockEl {
    constructor(tag = 'div') {
      this.tagName = tag.toUpperCase();
      this.id = '';
      this.className = '';
      this.classList = new MockClassList(this);
      this.dataset = {};
      this.attrs = {};
      this.children = [];
      this.parentElement = null;
      this.hidden = false;
      this.textContent = '';
      this.title = '';
      this.scrollTop = 0;
      this.style = { colorScheme: '' };
      this.listeners = new Map();
    }
    get isConnected() {
      let cur = this;
      while (cur) {
        if (cur === doc.body || cur === doc.documentElement) return true;
        cur = cur.parentElement;
      }
      return false;
    }
    setAttribute(k, v) { this.attrs[k] = String(v); }
    getAttribute(k) { return this.attrs[k] ?? null; }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    }
    click() {
      for (const fn of this.listeners.get('click') || []) fn({ target: this, stopPropagation() {} });
    }
    appendChild(child) {
      if (child.tagName === '#FRAGMENT') {
        for (const grand of [...child.children]) this.appendChild(grand);
        child.children = [];
        return child;
      }
      if (child.parentElement) {
        const idx = child.parentElement.children.indexOf(child);
        if (idx >= 0) child.parentElement.children.splice(idx, 1);
      }
      child.parentElement = this;
      this.children.push(child);
      return child;
    }
    append(...nodes) { for (const n of nodes) this.appendChild(n); }
    insertBefore(node, ref) {
      if (!ref) return this.appendChild(node);
      if (node.parentElement) {
        const prev = node.parentElement.children.indexOf(node);
        if (prev >= 0) node.parentElement.children.splice(prev, 1);
      }
      const idx = this.children.indexOf(ref);
      node.parentElement = this;
      if (idx >= 0) this.children.splice(idx, 0, node);
      else this.children.push(node);
      return node;
    }
    remove() {
      if (!this.parentElement) return;
      const idx = this.parentElement.children.indexOf(this);
      if (idx >= 0) this.parentElement.children.splice(idx, 1);
      this.parentElement = null;
    }
    replaceChildren(...nodes) {
      for (const c of this.children) c.parentElement = null;
      this.children = [];
      this.append(...nodes);
    }
    _matches(sel) {
      if (sel.startsWith('.')) return this.classList.contains(sel.slice(1));
      if (sel.startsWith('#')) return this.id === sel.slice(1);
      return this.tagName === sel.toUpperCase();
    }
    querySelectorAll(sel) {
      const out = [];
      const walk = node => {
        for (const c of node.children) {
          if (c._matches(sel)) out.push(c);
          walk(c);
        }
      };
      walk(this);
      return out;
    }
    querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
  }

  const elementsById = new Map();
  const makeId = (tag, id, cls = '') => {
    const el = new MockEl(tag);
    el.id = id;
    el.className = cls;
    elementsById.set(id, el);
    return el;
  };

  const body = new MockEl('body');
  const html = new MockEl('html');
  html.appendChild(body);
  const section = makeId('section', 'repositories-section', 'sc-repositories');
  const regionBar = new MockEl('div');
  regionBar.className = 'sc-region-bar';
  const list = makeId('div', 'repository-list', 'sc-repo-list');
  section.append(regionBar, list);
  body.appendChild(section);

  const doc = {
    documentElement: html,
    body,
    readyState: 'complete',
    getElementById: id => elementsById.get(id) || null,
    createElement: tag => new MockEl(tag),
    createDocumentFragment: () => new MockEl('#FRAGMENT'),
    querySelector: sel => html.querySelector(sel),
    addEventListener() {},
  };

  const makeRepoRow = (path, label) => {
    const row = new MockEl('div');
    row.className = 'sc-repo-row';
    row.dataset.current = 'false';
    const btn = new MockEl('button');
    btn.className = 'sc-repo-select';
    btn.dataset.focusKey = `repo:${path}`;
    const name = new MockEl('span');
    name.className = 'sc-repo-name';
    name.textContent = label;
    btn.appendChild(name);
    row.appendChild(btn);
    return row;
  };

  list.append(
    makeRepoRow('/tmp/local-app', 'local-app'),
    makeRepoRow('orca-remote://env-a/srv/alpha', '[env-a] alpha'),
    makeRepoRow('orca-remote://env-b/srv/beta', '[env-b] beta'),
  );

  const storage = new Map([['repoUiState', { activeHostFilter: 'env-a', expandedDevices: ['local', 'env-a'], expandedFolders: [] }]]);
  const pluginEvents = new Map();
  const mockWindow = {
    orca: {
      locale: 'zh-CN',
      on() { return { dispose() {} }; },
      plugin: {
        on(event, fn) { pluginEvents.set(event, fn); return { dispose() {} }; },
        async request() { return { content: [], structuredContent: {} }; },
      },
      storage: {
        async get(key) { return storage.has(key) ? storage.get(key) : null; },
        async set(key, value) { storage.set(key, value); },
      },
    },
  };

  const observers = [];
  class MockObserver {
    constructor(cb) { this.cb = cb; observers.push(this); }
    observe() {}
    disconnect() {}
  }

  const sandbox = {
    window: mockWindow,
    document: doc,
    MutationObserver: MockObserver,
    queueMicrotask,
    setTimeout,
    clearTimeout,
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(uiModelSource, sandbox);
  vm.runInNewContext(bridgeSource, sandbox);

  // Flush microtasks for installDomEnhancers() and loadRepoUiState().
  await new Promise(resolve => setTimeout(resolve, 20));

  const filterBar = doc.querySelector('#orca-host-filter');
  assert.ok(filterBar, 'Filter bar should exist');
  assert.equal(filterBar.hidden, false, 'Filter bar must stay visible when saved activeHostFilter points to one host');
  const pillHosts = filterBar.querySelectorAll('.orca-host-pill').map(btn => btn.dataset.host);
  assert.deepEqual(pillHosts, ['all', 'local', 'env-a', 'env-b']);

  const groupsAfterLoad = list.querySelectorAll('.orca-device-group');
  assert.equal(groupsAfterLoad.length, 3, 'All 3 device groups must remain mounted');
  assert.equal(groupsAfterLoad.find(g => g.dataset.host === 'local').hidden, true);
  assert.equal(groupsAfterLoad.find(g => g.dataset.host === 'env-a').hidden, false);
  assert.equal(groupsAfterLoad.find(g => g.dataset.host === 'env-b').hidden, true);

  // Simulate another push/re-grouping pass while env-a is active.
  pluginEvents.get('projects.updated')?.({
    projects: [
      { path: '/tmp/local-app', label: 'local-app', hostName: 'local', hostKind: 'local', remoteReady: true, checkouts: [] },
      { path: 'orca-remote://env-a/srv/alpha', label: '[env-a] alpha', hostName: 'env-a', hostKind: 'environment', remoteReady: true, checkouts: [] },
      { path: 'orca-remote://env-b/srv/beta', label: '[env-b] beta', hostName: 'env-b', hostKind: 'environment', remoteReady: false, checkouts: [] },
    ],
    hosts: [
      { name: 'local', kind: 'local', remoteReady: true },
      { name: 'env-a', kind: 'environment', remoteReady: true },
      { name: 'env-b', kind: 'environment', remoteReady: false },
    ],
    refreshing: false,
    discoveringRemote: false,
  });
  await new Promise(resolve => setTimeout(resolve, 20));

  assert.equal(filterBar.hidden, false, 'Filter bar must remain visible after background sync');
  assert.deepEqual(
    filterBar.querySelectorAll('.orca-host-pill').map(btn => btn.dataset.host),
    ['all', 'local', 'env-a', 'env-b'],
  );

  // Click "all" pill and verify all 3 devices become visible again.
  filterBar.querySelectorAll('.orca-host-pill').find(btn => btn.dataset.host === 'all').click();
  const groupsAfterAll = list.querySelectorAll('.orca-device-group');
  assert.equal(groupsAfterAll.length, 3);
  assert.equal(groupsAfterAll.every(g => g.hidden === false), true);
  assert.equal(filterBar.hidden, false);
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import vm from 'node:vm';
import activate, { deactivate, handleOrcaToolCall, sanitizeError } from '../plugins/orca-git-workbench/main.mjs';
import {
  clearRemoteDiscoveryCache,
  listOrcaProjects,
  RECENT_CHECKOUTS_KEY,
  scanNestedGitRepos,
} from '../plugins/orca-git-workbench/orca-projects.mjs';
import {
  encodeRemoteCheckout,
  isValidSshAlias,
  parseRemoteCheckout,
  parseSshConfigAliases,
  parseSshHostMap,
  resolveSshAlias,
  shellQuote,
} from '../plugins/orca-git-workbench/remote-config.mjs';
import { handleRemoteToolCall } from '../plugins/orca-git-workbench/remote-git.mjs';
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
  assert.equal(isValidSshAlias('-oStrictHostKeyChecking=no'), false);
  assert.equal(isValidSshAlias('user@host'), false);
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
  assert.match(html, /orca-host-filter/);
  assert.match(html, /orca-device-group/);
  assert.match(html, /orca-folder-group/);
  assert.match(html, /orca-loading-hint/);
  assert.doesNotMatch(html, /orca-folder-icon/);
});

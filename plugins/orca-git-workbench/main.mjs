// Orca trusted-worker entry point for Git Workbench.
import { getStatus, git } from '../source-control-proof/git-status.mjs';
import { getFile } from '../source-control-proof/git-file.mjs';
import { updateStaging } from '../source-control-proof/git-staging.mjs';
import { workbenchTools, callWorkbenchTool } from '../source-control-proof/git-tools.mjs';
import {
  clearRemoteDiscoveryCache,
  listOrcaProjects,
  rememberCheckout,
  resolveActiveWorkspaceSummary,
} from './orca-projects.mjs';
import {
  parseRemoteCheckout,
  parseSshHostMap,
  readPluginSettings,
  readSshConfigEntries,
  recommendSshCandidates,
  resolveAutoSshAlias,
} from './remote-config.mjs';
import {
  clearEnvironmentEndpointsCache,
  clearSshCircuitBreaker,
  handleRemoteToolCall,
  listEnvironmentMatchInfos,
  resolveSshConfigDetails,
  testAndSaveSsh,
} from './remote-git.mjs';

const allowedTools = new Set([
  'source_control_panel',
  'git_status',
  'git_projects',
  'git_file',
  'git_staging',
  ...workbenchTools.map(tool => tool.name),
]);

const workbenchToolNames = new Set(workbenchTools.map(tool => tool.name));
const activeDisposables = [];

export function sanitizeError(error) {
  return String(error?.stderr?.trim() || error?.message || 'Request failed.')
    .replace(/(https?:\/\/)[^/\s@]+@/g, '$1')
    .slice(0, 4000);
}

async function resolveLaunchCheckout(orca, { workspaceId = '' } = {}) {
  const summary = await resolveActiveWorkspaceSummary(orca, { hintWorkspaceId: workspaceId });
  if (summary?.path && summary.isLocal !== false) {
    try {
      const status = await getStatus(summary.path);
      return {
        ...status,
        contextSource: 'Orca workspace',
        projectId: summary.projectId || null,
      };
    } catch (error) {
      if (!String(error?.message || '').startsWith('No Git checkout at ')) throw error;
    }
  }
  return { needsCheckout: true };
}

export async function handleSshCandidates(orca, input = {}, options = {}) {
  const envName = typeof input?.envName === 'string' ? input.envName.trim() : '';
  const [settings, { entries, hasConfigFile }, envMatchInfos] = await Promise.all([
    readPluginSettings(orca),
    readSshConfigEntries(options.sshConfigPath),
    listEnvironmentMatchInfos({
      orcaCli: options.orcaCli,
      runCli: options.runCli,
    }),
  ]);
  const serverAliases = entries.filter(entry => !entry.isGitHost).map(entry => entry.alias);
  const sshGByAlias = await resolveSshConfigDetails(serverAliases, {
    ...(options.runSshG ? { runSshG: options.runSshG } : {}),
  });
  const { map: sshHostMap } = parseSshHostMap(settings.sshHostMap);
  const currentAlias = sshHostMap.get(envName) || null;
  const envInfo = envMatchInfos.get(envName) || null;
  const envEndpoints = envInfo ? envInfo.endpoints.map(ep => ep.hostname) : [];
  const candidates = recommendSshCandidates({ envName, entries, envEndpoints, sshGByAlias });
  return {
    envName,
    currentAlias,
    hasConfigFile,
    candidates,
  };
}

export async function handleOrcaToolCall(orca, payload = {}, options = {}) {
  const {
    name,
    arguments: args = {},
    workspaceId = '',
    locale = 'zh-CN',
    forceRefresh = false,
  } = payload || {};

  if (!allowedTools.has(name)) throw new Error('Unknown tool');
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('Invalid arguments.');
  if (args.repoPath !== undefined && typeof args.repoPath !== 'string') throw new Error('repoPath must be a string');

  try {
    const remote = parseRemoteCheckout(args.repoPath);
    if (remote || (name === 'desktop_pick_checkout' && parseRemoteCheckout(args.path))) {
      const targetRemote = remote || parseRemoteCheckout(args.path);
      const [settings, { entries }, envMatchInfos] = await Promise.all([
        readPluginSettings(orca),
        readSshConfigEntries(options.sshConfigPath),
        listEnvironmentMatchInfos({ orcaCli: options.orcaCli, runCli: options.runCli }),
      ]);
      const { map: sshHostMap } = parseSshHostMap(settings.sshHostMap);
      let sshGByAlias = new Map();
      if (!sshHostMap.has(targetRemote.hostName)) {
        const serverAliases = entries.filter(entry => !entry.isGitHost).map(entry => entry.alias);
        sshGByAlias = await resolveSshConfigDetails(serverAliases, {
          ...(options.runSshG ? { runSshG: options.runSshG } : {}),
        });
      }
      const resolved = resolveAutoSshAlias({
        envName: targetRemote.hostName,
        envInfo: envMatchInfos.get(targetRemote.hostName) || null,
        entries,
        sshGByAlias,
        explicitMap: sshHostMap,
      });
      const structuredContent = await handleRemoteToolCall({
        name,
        args,
        remote: targetRemote,
        sshAlias: resolved.alias,
        locale: args.language || locale,
        runSsh: options.runSsh,
      });
      return { content: [], structuredContent };
    }

    if (workbenchToolNames.has(name)) {
      const structuredContent = await callWorkbenchTool(name, args);
      if (name === 'desktop_pick_checkout' && structuredContent?.checkout) {
        await rememberCheckout(orca?.storage, structuredContent.checkout);
      }
      if (name === 'git_operation' && structuredContent?.checkout && ['init', 'clone'].includes(args.action)) {
        await rememberCheckout(orca?.storage, structuredContent.checkout);
      }
      return { content: [], structuredContent };
    }

    if (name === 'git_projects') {
      const structuredContent = await listOrcaProjects(orca, {
        git,
        forceRefresh: Boolean(forceRefresh || args.forceRefresh),
        orcaCli: options.orcaCli,
        runCli: options.runCli,
        sshConfigPath: options.sshConfigPath,
        onUpdate: options.onUpdate,
      });
      return { content: [], structuredContent };
    }

    if (name === 'git_file') {
      return { content: [], structuredContent: await getFile(args) };
    }

    if (name === 'git_staging') {
      return { content: [], structuredContent: await updateStaging(args) };
    }

    if (!args.repoPath) {
      if (name !== 'source_control_panel') throw new Error('Choose a repository to refresh its Git status.');
      const structuredContent = await resolveLaunchCheckout(orca, { workspaceId });
      return { content: [], structuredContent };
    }

    const status = await getStatus(args.repoPath);
    return { content: [{ type: 'text', text: JSON.stringify(status) }], structuredContent: status };
  } catch (error) {
    throw new Error(sanitizeError(error));
  }
}

export default function activate(orca) {
  deactivate();

  activeDisposables.push(
    orca.panels.handle('git-workbench.tool', async input => handleOrcaToolCall(orca, input || {}, {
      onUpdate: payload => {
        try {
          orca.panels.post('projects.updated', payload);
        } catch {
          /* Ignore post errors if panel closed during background discovery. */
        }
      },
    })),
  );

  activeDisposables.push(
    orca.panels.handle('git-workbench.context', async () => resolveActiveWorkspaceSummary(orca)),
  );

  activeDisposables.push(
    orca.panels.handle('git-workbench.settings', async () => readPluginSettings(orca)),
  );

  activeDisposables.push(
    orca.panels.handle('git-workbench.sshCandidates', async input => handleSshCandidates(orca, input || {})),
  );

  activeDisposables.push(
    orca.panels.handle('git-workbench.testAndSaveSsh', async input => {
      const result = await testAndSaveSsh({
        orca,
        envName: input?.envName,
        alias: input?.alias,
        remotePath: input?.remotePath || '',
        locale: input?.locale || 'zh-CN',
        onSaved: () => {
          clearRemoteDiscoveryCache();
          clearEnvironmentEndpointsCache();
          void listOrcaProjects(orca, {
            git,
            forceRefresh: true,
          }).then(fresh => {
            try {
              orca.panels.post('projects.updated', fresh);
            } catch {
              /* Ignore post failures. */
            }
          }).catch(() => {});
        },
      });
      return result;
    }),
  );

  if (orca.settings?.onDidChange) {
    activeDisposables.push(
      orca.settings.onDidChange(() => {
        clearRemoteDiscoveryCache();
        clearEnvironmentEndpointsCache();
      }),
    );
  }

  if (orca.events?.on) {
    activeDisposables.push(
      orca.events.on('workspace.changed', async payload => {
        const context = payload?.context ?? null;
        const summary = await resolveActiveWorkspaceSummary(orca, { contextOverride: context });
        orca.panels.post('workspace.changed', {
          workspaceId: summary?.workspaceId ?? context?.workspaceId ?? null,
          projectId: summary?.projectId ?? null,
          path: summary?.path ?? null,
          branch: summary?.branch ?? context?.branch ?? null,
          displayName: summary?.displayName ?? context?.displayName ?? null,
        });
      }),
    );
  }
}

export function deactivate() {
  clearRemoteDiscoveryCache();
  clearEnvironmentEndpointsCache();
  clearSshCircuitBreaker();
  while (activeDisposables.length) {
    const disposable = activeDisposables.pop();
    try {
      disposable?.dispose?.();
    } catch {
      /* Ignore cleanup errors during shutdown. */
    }
  }
}

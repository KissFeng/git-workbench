(() => {
  const REMOTE_SCHEME = 'orca-remote://';

  function isZhLocale(locale) {
    return typeof locale === 'string' && /^zh\b/i.test(locale.trim());
  }

  function parseRemoteHostFromUri(value) {
    if (typeof value !== 'string' || !value.startsWith(REMOTE_SCHEME)) return null;
    const rest = value.slice(REMOTE_SCHEME.length);
    const slashIndex = rest.indexOf('/');
    if (slashIndex <= 0) return null;
    try {
      const hostName = decodeURIComponent(rest.slice(0, slashIndex));
      const remotePath = rest.slice(slashIndex);
      return hostName ? { hostName, remotePath } : null;
    } catch {
      return null;
    }
  }

  function parseMissingSshNotice(message, locale = 'zh-CN') {
    if (typeof message !== 'string' || !message.trim()) return null;
    const text = message.trim();
    const zh = isZhLocale(locale);

    const zhMatch = /远程环境「([^」]+)」未配置 SSH 别名.*?((?:\/[^\s，。]+))/.exec(text);
    const enMatch = /Remote environment "([^"]+)" has no SSH alias configured for ([^\s.]+)/i.exec(text);
    const match = zhMatch || enMatch;
    if (!match) return null;

    const envName = match[1].trim();
    const remotePath = match[2].trim();
    const example = `${envName}=your-ssh-alias`;

    if (zh) {
      return {
        envName,
        remotePath,
        example,
        title: `远程环境「${envName}」未配置 SSH 别名`,
        detail: `无法读取 ${remotePath}。请在 设置 → 插件 → Git Workbench → Environment SSH aliases 中添加映射：`,
        copyLabel: '复制示例',
        copiedLabel: '已复制',
        dismissLabel: '关闭提示',
      };
    }

    return {
      envName,
      remotePath,
      example,
      title: `No SSH alias for "${envName}"`,
      detail: `Cannot access ${remotePath}. Add a mapping in Settings → Plugins → Git Workbench → Environment SSH aliases:`,
      copyLabel: 'Copy example',
      copiedLabel: 'Copied',
      dismissLabel: 'Dismiss notice',
    };
  }

  function deriveRepoDisplayMeta(rawLabel, checkoutPath, projectMeta) {
    const label = typeof rawLabel === 'string' ? rawLabel.trim() : '';
    const remoteFromUri = parseRemoteHostFromUri(checkoutPath);

    const hostName = projectMeta?.hostName
      || remoteFromUri?.hostName
      || 'local';
    const hostKind = projectMeta?.hostKind
      || (hostName === 'local' ? 'local' : 'environment');
    const isLocal = hostName === 'local' || hostKind === 'local';
    const remoteReady = isLocal
      ? true
      : typeof projectMeta?.remoteReady === 'boolean'
        ? projectMeta.remoteReady
        : typeof projectMeta?.sshReady === 'boolean'
          ? projectMeta.sshReady
          : Boolean(projectMeta?.sshAlias);

    let shortName = projectMeta?.shortName || '';
    let folderGroup = isLocal ? (projectMeta?.folderGroup || null) : null;

    if (!shortName) {
      if (!isLocal) {
        const prefix = `[${hostName}] `;
        shortName = label.startsWith(prefix) ? label.slice(prefix.length) : label;
      } else if (label.includes('/')) {
        const slashIndex = label.indexOf('/');
        folderGroup = folderGroup || label.slice(0, slashIndex);
        shortName = label.slice(slashIndex + 1);
      } else {
        shortName = label;
      }
    }

    if (folderGroup && shortName.startsWith(folderGroup + '/')) {
      shortName = shortName.slice(folderGroup.length + 1);
    }

    return {
      hostName,
      hostKind,
      isLocal,
      remoteReady,
      sshReady: remoteReady,
      sshAlias: projectMeta?.sshAlias || null,
      shortName: shortName || label || checkoutPath || '',
      folderGroup: folderGroup || null,
      originalLabel: label || shortName || checkoutPath || '',
    };
  }

  function hostDisplayName(hostName, locale) {
    if (hostName === 'local') return isZhLocale(locale) ? '本机' : 'Local';
    return hostName;
  }

  function hostStatusBadge(group, locale) {
    const zh = isZhLocale(locale);
    if (group.hostKind === 'local' || group.hostName === 'local') {
      return { tone: 'local', text: '' };
    }
    if (group.remoteReady) {
      return { tone: 'ready', text: 'SSH' };
    }
    return { tone: 'missing', text: zh ? '未配 SSH' : 'No SSH' };
  }

  function buildDeviceGroups({ entries = [], hostsMeta = [], locale = 'zh-CN' } = {}) {
    const hostInfoByName = new Map();
    for (const host of Array.isArray(hostsMeta) ? hostsMeta : []) {
      if (host?.name) hostInfoByName.set(host.name, host);
    }

    const groupMap = new Map();
    for (const entry of Array.isArray(entries) ? entries : []) {
      const meta = entry.meta || deriveRepoDisplayMeta(entry.label, entry.checkoutPath, entry.projectMeta);
      const key = meta.hostName || 'local';
      let group = groupMap.get(key);
      if (!group) {
        const hostInfo = hostInfoByName.get(key);
        const hostKind = key === 'local' ? 'local' : (hostInfo?.kind || meta.hostKind || 'environment');
        const remoteReady = key === 'local'
          ? true
          : typeof hostInfo?.remoteReady === 'boolean'
            ? hostInfo.remoteReady
            : meta.remoteReady;
        group = {
          hostName: key,
          hostKind,
          displayName: hostDisplayName(key, locale),
          remoteReady,
          sshReady: remoteReady,
          sshAlias: hostInfo?.sshAlias ?? meta.sshAlias ?? null,
          count: 0,
          hasCurrent: false,
          standalone: [],
          folderMap: new Map(),
        };
        groupMap.set(key, group);
      }
      group.count++;
      if (entry.current) group.hasCurrent = true;
      if (meta.folderGroup) {
        let folder = group.folderMap.get(meta.folderGroup);
        if (!folder) {
          folder = {
            key: `${key}::${meta.folderGroup}`,
            name: meta.folderGroup,
            count: 0,
            hasCurrent: false,
            entries: [],
          };
          group.folderMap.set(meta.folderGroup, folder);
        }
        folder.count++;
        if (entry.current) folder.hasCurrent = true;
        folder.entries.push({ ...entry, meta });
      } else {
        group.standalone.push({ ...entry, meta });
      }
    }

    const sorted = [...groupMap.values()].sort((a, b) => {
      if (a.hostName === 'local' && b.hostName !== 'local') return -1;
      if (b.hostName === 'local' && a.hostName !== 'local') return 1;
      return a.hostName.localeCompare(b.hostName);
    });

    return sorted.map(group => {
      const folders = [...group.folderMap.values()].sort((a, b) => a.name.localeCompare(b.name));
      return {
        hostName: group.hostName,
        hostKind: group.hostKind,
        displayName: group.displayName,
        remoteReady: group.remoteReady,
        sshReady: group.sshReady,
        sshAlias: group.sshAlias,
        badge: hostStatusBadge(group, locale),
        count: group.count,
        hasCurrent: group.hasCurrent,
        standalone: group.standalone,
        folders,
      };
    });
  }

  function normalizeRepoUiState(raw) {
    const state = {
      activeHostFilter: 'all',
      expandedDevices: ['local'],
      expandedFolders: [],
      hasSavedDevices: false,
    };
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return state;
    if (typeof raw.activeHostFilter === 'string' && raw.activeHostFilter.trim()) {
      state.activeHostFilter = raw.activeHostFilter.trim();
    }
    if (Array.isArray(raw.expandedDevices)) {
      state.expandedDevices = [...new Set(raw.expandedDevices.filter(item => typeof item === 'string' && item))];
      state.hasSavedDevices = true;
    }
    if (Array.isArray(raw.expandedFolders)) {
      state.expandedFolders = [...new Set(raw.expandedFolders.filter(item => typeof item === 'string' && item))];
    }
    return state;
  }

  function resolveVisibleGroups({ groups = [], activeHostFilter = 'all', expandedDevices = ['local'], expandedFolders = [] } = {}) {
    const hostNames = new Set(groups.map(group => group.hostName));
    const effectiveFilter = activeHostFilter !== 'all' && hostNames.has(activeHostFilter)
      ? activeHostFilter
      : 'all';

    const expandedDeviceSet = new Set(expandedDevices);
    const expandedFolderSet = new Set(expandedFolders);

    const visible = groups
      .filter(group => effectiveFilter === 'all' || group.hostName === effectiveFilter)
      .map(group => {
        const expanded = effectiveFilter !== 'all' || expandedDeviceSet.has(group.hostName) || group.hasCurrent;
        const folders = group.folders.map(folder => ({
          ...folder,
          expanded: expandedFolderSet.has(folder.key) || folder.hasCurrent,
        }));
        return {
          ...group,
          expanded,
          folders,
        };
      });

    return {
      effectiveFilter,
      showFilterBar: groups.length >= 2,
      groups: visible,
    };
  }

  function toggleListKey(list, key) {
    const set = new Set(Array.isArray(list) ? list : []);
    if (set.has(key)) set.delete(key);
    else set.add(key);
    return [...set];
  }

  const api = {
    isZhLocale,
    parseRemoteHostFromUri,
    parseMissingSshNotice,
    deriveRepoDisplayMeta,
    hostDisplayName,
    hostStatusBadge,
    buildDeviceGroups,
    normalizeRepoUiState,
    resolveVisibleGroups,
    toggleListKey,
  };

  if (typeof globalThis !== 'undefined') {
    globalThis.OrcaUiModel = api;
  }
})();

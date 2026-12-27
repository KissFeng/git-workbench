(() => {
  const orca = window.orca;
  if (!orca) return;

  const PREFERENCES_KEY = 'preferences';
  const REPO_UI_STATE_KEY = 'repoUiState';
  const MANUAL_OPTION_VALUE = '__ORCA_MANUAL_ALIAS__';
  const SSH_CONFIG_TEMPLATE = [
    'Host my-server',
    '  HostName server.example.com',
    '  User your-user',
    '  Port 22',
  ].join('\n');

  const uiModel = globalThis.OrcaUiModel || null;
  const workspaceListeners = new Set();
  let currentWorkspaceKey = '';
  let pendingForceRefresh = false;

  // Cached catalog metadata returned by git_projects for grouping and SSH status badges.
  let catalogProjectsByPath = new Map();
  let catalogHosts = [];
  let latestPushedCatalog = null;
  let lastCatalogSignature = '';
  let suppressNextSourceControlSwitch = false;
  let syncPingCounter = 0;

  let repoUiState = uiModel
    ? uiModel.normalizeRepoUiState(null)
    : { activeHostFilter: 'all', expandedDevices: ['local'], expandedFolders: [], hasSavedDevices: false };
  let repoUiStateLoaded = false;
  let repoUiStateDirty = false;
  let enhancingRepos = false;
  let handlingFeedback = false;
  let formattingHeading = false;
  let lastErrorText = '';
  let activeSshNotice = null;
  let dismissedSshNotice = null;
  let sshNoticeNode = null;
  let sshReopenBarNode = null;
  let hostFilterBarNode = null;
  let syncStatusNode = null;
  let loadingHintNode = null;
  let hasLoadedCatalogOnce = false;
  let catalogLoading = false;
  let isBackgroundSyncing = false;
  let repoListObserver = null;
  let errorObserver = null;
  let headingObserver = null;

  function resolveInitialLocale(locale) {
    if (typeof locale !== 'string' || !locale.trim()) return 'zh-CN';
    return /^zh\b/i.test(locale.trim()) ? 'zh-CN' : 'en';
  }

  function currentLocale() {
    return document.documentElement?.lang || orca.locale || 'zh-CN';
  }

  function isZh() {
    return uiModel ? uiModel.isZhLocale(currentLocale()) : /^zh\b/i.test(currentLocale());
  }

  function applyThemeScheme(scheme) {
    if (scheme === 'light' || scheme === 'dark') {
      document.documentElement.style.colorScheme = scheme;
    }
  }

  function detectDocumentTheme() {
    const classes = document.documentElement.classList;
    if (classes.contains('dark')) return 'dark';
    if (classes.contains('light')) return 'light';
    return window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  }

  function workspaceKeyFrom(source) {
    if (!source || typeof source !== 'object') return '';
    if (typeof source.workspaceId === 'string' && source.workspaceId) return source.workspaceId;
    if (typeof source.displayName === 'string' && source.displayName) {
      return source.displayName + '::' + (typeof source.branch === 'string' ? source.branch : '');
    }
    if (typeof source.path === 'string' && source.path) return source.path;
    return '';
  }

  function emitWorkspaceChange(key, { suppressSwitch = false } = {}) {
    if (suppressSwitch) suppressNextSourceControlSwitch = true;
    currentWorkspaceKey = key;
    const uris = key ? [key] : [];
    for (const listener of workspaceListeners) {
      try {
        listener(uris);
      } catch {
        /* Keep other listeners isolated. */
      }
    }
  }

  function jsonResponse(status, data) {
    return {
      ok: status >= 200 && status < 300,
      status,
      async json() {
        return data;
      },
    };
  }

  function toolTimeoutMs(name, args) {
    if (name === 'desktop_pick_checkout' && !args?.path) return 60000;
    if (name === 'git_operation' || name === 'git_commit') return 120000;
    return 30000;
  }

  function saveRepoUiState() {
    repoUiStateDirty = true;
    if (!orca.storage?.set) return;
    const payload = {
      activeHostFilter: repoUiState.activeHostFilter,
      expandedDevices: [...repoUiState.expandedDevices],
      expandedFolders: [...repoUiState.expandedFolders],
    };
    orca.storage.set(REPO_UI_STATE_KEY, payload).catch(() => {});
  }

  async function loadRepoUiState() {
    if (repoUiStateLoaded || !orca.storage?.get) return;
    repoUiStateLoaded = true;
    try {
      const saved = await orca.storage.get(REPO_UI_STATE_KEY);
      if (saved && uiModel && !repoUiStateDirty) {
        repoUiState = uiModel.normalizeRepoUiState(saved);
        scheduleRepoGrouping();
      }
    } catch {
      /* Keep default UI state if storage read fails. */
    }
  }

  function updateLoadingHint() {
    if (typeof document.getElementById !== 'function') return;
    const section = document.getElementById('repositories-section');
    const list = document.getElementById('repository-list');
    if (!section || !list) return;
    const hasRows = Boolean(list.querySelector?.('.sc-repo-row'));
    const shouldShow = !hasLoadedCatalogOnce && !hasRows;
    if (!shouldShow) {
      if (loadingHintNode) {
        loadingHintNode.remove();
        loadingHintNode = null;
      }
      return;
    }
    if (!loadingHintNode || !loadingHintNode.isConnected) {
      const hint = document.createElement('div');
      hint.id = 'orca-loading-hint';
      hint.className = 'orca-loading-hint';
      hint.setAttribute('role', 'status');
      const dot = document.createElement('span');
      dot.className = 'orca-loading-dot';
      dot.setAttribute('aria-hidden', 'true');
      const label = document.createElement('span');
      label.className = 'orca-loading-text';
      label.textContent = isZh() ? '正在发现仓库…' : 'Discovering repositories…';
      hint.append(dot, label);
      section.insertBefore(hint, list);
      loadingHintNode = hint;
    } else {
      const label = loadingHintNode.querySelector?.('.orca-loading-text');
      if (label) {
        label.textContent = isZh() ? '正在发现仓库…' : 'Discovering repositories…';
      }
    }
  }

  function updateSyncIndicator() {
    if (typeof document.getElementById !== 'function') return;
    const bar = hostFilterBarNode && hostFilterBarNode.isConnected && !hostFilterBarNode.hidden
      ? hostFilterBarNode
      : document.getElementById('repositories-section')?.querySelector?.('.sc-region-bar');
    const shouldShow = isBackgroundSyncing && hasLoadedCatalogOnce;
    if (!shouldShow || !bar) {
      if (syncStatusNode) {
        syncStatusNode.remove();
        syncStatusNode = null;
      }
      return;
    }
    if (!syncStatusNode || syncStatusNode.parentElement !== bar) {
      if (syncStatusNode) syncStatusNode.remove();
      const indicator = document.createElement('span');
      indicator.id = 'orca-sync-status';
      indicator.className = 'orca-sync-status';
      const dot = document.createElement('span');
      dot.className = 'orca-sync-dot';
      dot.setAttribute('aria-hidden', 'true');
      const label = document.createElement('span');
      label.className = 'orca-sync-label';
      label.textContent = isZh() ? '同步中…' : 'Syncing…';
      indicator.append(dot, label);
      bar.appendChild(indicator);
      syncStatusNode = indicator;
    } else {
      const label = syncStatusNode.querySelector?.('.orca-sync-label');
      if (label) label.textContent = isZh() ? '同步中…' : 'Syncing…';
    }
  }

  function catalogSignatureOf(structuredContent) {
    const projects = Array.isArray(structuredContent?.projects) ? structuredContent.projects : [];
    return JSON.stringify(projects.map(p => [
      p.path,
      p.label,
      p.remoteReady,
      p.sshAlias,
      (p.checkouts || []).map(c => [c.path, c.branch]),
    ]));
  }

  function recordCatalogMetadata(structuredContent) {
    if (!structuredContent || typeof structuredContent !== 'object') return;
    hasLoadedCatalogOnce = true;
    catalogLoading = false;
    isBackgroundSyncing = Boolean(structuredContent.refreshing || structuredContent.discoveringRemote);

    const projects = Array.isArray(structuredContent.projects) ? structuredContent.projects : [];
    const nextMap = new Map();
    for (const project of projects) {
      if (!project) continue;
      if (project.path) nextMap.set(project.path, project);
      for (const checkout of Array.isArray(project.checkouts) ? project.checkouts : []) {
        if (checkout?.path && !nextMap.has(checkout.path)) {
          nextMap.set(checkout.path, { ...project, ...checkout, path: project.path });
        }
      }
    }
    catalogProjectsByPath = nextMap;
    catalogHosts = Array.isArray(structuredContent.hosts) ? structuredContent.hosts : [];
    lastCatalogSignature = catalogSignatureOf(structuredContent);
    updateLoadingHint();
    updateSyncIndicator();
  }

  function handleProjectsUpdatedPush(payload) {
    if (!payload || typeof payload !== 'object' || !Array.isArray(payload.projects)) return;
    const prevSig = lastCatalogSignature;
    const nextSig = catalogSignatureOf(payload);
    recordCatalogMetadata(payload);
    latestPushedCatalog = { content: [], structuredContent: payload };
    scheduleRepoGrouping();

    if (prevSig !== nextSig) {
      // Silently trigger panel.js refreshProjects() without changing active checkout or scrolling.
      emitWorkspaceChange(`${currentWorkspaceKey || 'local'}::sync::${++syncPingCounter}`, { suppressSwitch: true });
    }
  }

  function formatCurrentProjectHeading() {
    if (formattingHeading || typeof document.getElementById !== 'function') return;
    const heading = document.getElementById('current-project');
    if (!heading) return;
    const text = (heading.textContent || '').trim();
    const match = /^\[([^\]]+)\]\s+(.+)$/.exec(text);
    if (!match) return;
    formattingHeading = true;
    if (headingObserver) headingObserver.disconnect();
    try {
      const formatted = `${match[1]} · ${match[2]}`;
      heading.textContent = formatted;
      heading.title = formatted;
    } finally {
      if (headingObserver) {
        headingObserver.observe(heading, { childList: true, characterData: true, subtree: true });
      }
      formattingHeading = false;
    }
  }

  function copyTextQuietly(text, button, copiedLabel, idleLabel) {
    const done = () => {
      button.textContent = copiedLabel;
      setTimeout(() => {
        if (button.isConnected) button.textContent = idleLabel;
      }, 1800);
    };
    if (navigator?.clipboard?.writeText) {
      navigator.clipboard.writeText(text).then(done).catch(() => fallbackCopy(text, done));
    } else {
      fallbackCopy(text, done);
    }
  }

  function fallbackCopy(text, onDone) {
    try {
      const area = document.createElement('textarea');
      area.value = text;
      area.setAttribute('readonly', '');
      area.style.cssText = 'position:fixed;opacity:0;pointer-events:none';
      document.body.appendChild(area);
      area.select();
      document.execCommand?.('copy');
      area.remove();
      onDone();
    } catch {
      /* Ignore copy failures inside restricted frames. */
    }
  }

  function ensureChangesFeedbackPlacement() {
    const changesSection = document.getElementById('changes-section');
    const changesBody = document.getElementById('changes-body');
    const feedback = document.querySelector?.('.sc-workspace-feedback');
    if (changesSection && changesBody && feedback && feedback.parentElement !== changesSection) {
      changesSection.insertBefore(feedback, changesBody);
    }
    return { changesSection, changesBody, feedback };
  }

  function ensureErrorDismissButton(errorEl) {
    if (!errorEl || errorEl.hidden) return;
    if (errorEl.querySelector?.('.orca-error-close')) return;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'orca-error-close';
    btn.setAttribute('aria-label', isZh() ? '关闭错误' : 'Dismiss error');
    btn.textContent = '×';
    btn.addEventListener('click', event => {
      event.stopPropagation();
      errorEl.hidden = true;
      errorEl.textContent = '';
    });
    errorEl.appendChild(btn);
  }

  function removeReopenBar() {
    if (sshReopenBarNode) {
      sshReopenBarNode.remove();
      sshReopenBarNode = null;
    }
  }

  function showReopenBar(notice) {
    const { changesSection, changesBody } = ensureChangesFeedbackPlacement();
    if (!changesSection || !changesBody) return;
    removeReopenBar();

    const bar = document.createElement('div');
    bar.id = 'orca-ssh-reopen-bar';
    bar.className = 'orca-ssh-reopen-bar';
    const text = document.createElement('span');
    text.textContent = isZh() ? `未配置 SSH · ${notice.envName}` : `No SSH · ${notice.envName}`;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'orca-ssh-reopen-btn';
    btn.textContent = isZh() ? '配置 SSH' : 'Configure SSH';
    btn.addEventListener('click', () => {
      dismissedSshNotice = null;
      removeReopenBar();
      showSshSetupCard(notice);
    });
    bar.append(text, btn);
    changesSection.insertBefore(bar, changesBody);
    sshReopenBarNode = bar;
  }

  function hideSshNotice({ clearActive = false } = {}) {
    if (sshNoticeNode) {
      sshNoticeNode.remove();
      sshNoticeNode = null;
    }
    removeReopenBar();
    if (clearActive) {
      activeSshNotice = null;
      dismissedSshNotice = null;
    }
  }

  function buildSelectOption(value, label) {
    const opt = document.createElement('option');
    opt.value = value;
    opt.textContent = label;
    return opt;
  }

  function showSshSetupCard(notice) {
    const { changesSection, changesBody } = ensureChangesFeedbackPlacement();
    if (!changesSection || !changesBody) return;
    activeSshNotice = notice;
    if (sshNoticeNode) {
      sshNoticeNode.remove();
      sshNoticeNode = null;
    }
    removeReopenBar();

    const zh = isZh();
    const card = document.createElement('div');
    card.id = 'orca-ssh-notice';
    card.className = 'orca-ssh-notice';
    card.setAttribute('role', 'status');

    const header = document.createElement('div');
    header.className = 'orca-ssh-notice-header';
    const title = document.createElement('span');
    title.className = 'orca-ssh-notice-title';
    title.textContent = zh ? `连接「${notice.envName}」的 SSH 主机` : `Connect SSH host for "${notice.envName}"`;
    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'orca-ssh-notice-close';
    closeBtn.setAttribute('aria-label', zh ? '关闭提示' : 'Dismiss');
    closeBtn.textContent = '×';
    closeBtn.addEventListener('click', () => {
      dismissedSshNotice = notice;
      if (sshNoticeNode) {
        sshNoticeNode.remove();
        sshNoticeNode = null;
      }
      showReopenBar(notice);
    });
    header.append(title, closeBtn);

    const detail = document.createElement('p');
    detail.className = 'orca-ssh-notice-detail';
    detail.textContent = zh
      ? `选择本机 ~/.ssh/config 中的别名以读取 ${notice.remotePath}`
      : `Select an alias from ~/.ssh/config to access ${notice.remotePath}`;

    const controls = document.createElement('div');
    controls.className = 'orca-ssh-controls';

    const select = document.createElement('select');
    select.className = 'orca-ssh-select';
    select.setAttribute('aria-label', zh ? '选择 SSH 别名' : 'Select SSH alias');
    select.appendChild(buildSelectOption('', zh ? '正在读取 SSH 配置…' : 'Loading SSH aliases…'));
    select.disabled = true;

    const testBtn = document.createElement('button');
    testBtn.type = 'button';
    testBtn.className = 'orca-ssh-test-btn';
    testBtn.textContent = zh ? '测试并保存' : 'Test & Save';
    testBtn.disabled = true;

    const manualInput = document.createElement('input');
    manualInput.type = 'text';
    manualInput.className = 'orca-ssh-manual-input';
    manualInput.placeholder = zh ? '输入 ~/.ssh/config 别名或 user@host' : 'Enter SSH alias or user@host';
    manualInput.hidden = true;

    const statusLine = document.createElement('p');
    statusLine.className = 'orca-ssh-status';
    statusLine.dataset.tone = 'muted';
    statusLine.hidden = true;

    const setStatus = (text, tone = 'muted') => {
      statusLine.textContent = text;
      statusLine.dataset.tone = tone;
      statusLine.hidden = !text;
    };

    const selectedAlias = () => (select.value === MANUAL_OPTION_VALUE ? manualInput.value.trim() : select.value.trim());
    const syncBtnState = () => {
      testBtn.disabled = !selectedAlias();
    };

    select.addEventListener('change', () => {
      manualInput.hidden = select.value !== MANUAL_OPTION_VALUE;
      if (!manualInput.hidden) manualInput.focus();
      setStatus('');
      syncBtnState();
    });
    manualInput.addEventListener('input', syncBtnState);

    testBtn.addEventListener('click', async () => {
      const alias = selectedAlias();
      if (!alias) return;
      testBtn.disabled = true;
      select.disabled = true;
      manualInput.disabled = true;
      testBtn.textContent = zh ? '测试中…' : 'Testing…';
      setStatus(zh ? `正在验证 ${alias}…` : `Testing ${alias}…`, 'muted');
      try {
        const res = await orca.plugin.request('git-workbench.testAndSaveSsh', {
          envName: notice.envName,
          alias,
          remotePath: notice.remotePath,
          locale: currentLocale(),
        });
        if (!card.isConnected) return;
        if (res?.ok) {
          card.dataset.state = 'ok';
          const savedNote = res.savedVia === 'storage'
            ? (zh ? '（已保存到插件存储）' : ' (saved to plugin storage)')
            : '';
          setStatus((zh ? `已连接并保存：${notice.envName} → ${alias}` : `Connected & saved: ${notice.envName} → ${alias}`) + savedNote, 'ok');
          // Trigger retry refresh on the active remote repository.
          setTimeout(() => {
            if (card.isConnected) {
              hideSshNotice({ clearActive: true });
              document.getElementById('refresh')?.click?.();
            }
          }, 600);
          return;
        }
        setStatus(String(res?.message || (zh ? 'SSH 测试失败。' : 'SSH test failed.')), 'error');
      } catch (error) {
        if (!card.isConnected) return;
        setStatus(String(error?.message || (zh ? 'SSH 测试失败。' : 'SSH test failed.')), 'error');
      } finally {
        if (card.isConnected && card.dataset.state !== 'ok') {
          testBtn.textContent = zh ? '测试并保存' : 'Test & Save';
          select.disabled = false;
          manualInput.disabled = false;
          syncBtnState();
        }
      }
    });

    controls.append(select, testBtn);

    // Collapsible generic ~/.ssh/config template help.
    const help = document.createElement('div');
    help.className = 'orca-ssh-help';
    const helpToggle = document.createElement('button');
    helpToggle.type = 'button';
    helpToggle.className = 'orca-ssh-help-toggle';
    helpToggle.setAttribute('aria-expanded', 'false');
    helpToggle.textContent = zh ? '▸ 没有看到目标主机？查看配置示例' : '▸ Host missing? View config template';

    const helpBody = document.createElement('div');
    helpBody.className = 'orca-ssh-help-body';
    helpBody.hidden = true;
    const pre = document.createElement('pre');
    pre.className = 'orca-ssh-template';
    pre.textContent = SSH_CONFIG_TEMPLATE;
    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'orca-ssh-copy-btn';
    const copyLabel = zh ? '复制模板' : 'Copy template';
    const copiedLabel = zh ? '已复制' : 'Copied';
    copyBtn.textContent = copyLabel;
    copyBtn.addEventListener('click', () => copyTextQuietly(SSH_CONFIG_TEMPLATE, copyBtn, copiedLabel, copyLabel));
    helpBody.append(pre, copyBtn);

    helpToggle.addEventListener('click', () => {
      const open = helpBody.hidden;
      helpBody.hidden = !open;
      helpToggle.setAttribute('aria-expanded', String(open));
      helpToggle.textContent = zh
        ? `${open ? '▾' : '▸'} 没有看到目标主机？查看配置示例`
        : `${open ? '▾' : '▸'} Host missing? View config template`;
    });
    help.append(helpToggle, helpBody);

    card.append(header, detail, controls, manualInput, statusLine, help);
    changesSection.insertBefore(card, changesBody);
    sshNoticeNode = card;

    // Fetch SSH candidates asynchronously from the worker (local metadata only, zero SSH traffic).
    orca.plugin?.request?.('git-workbench.sshCandidates', { envName: notice.envName })
      .then(data => {
        if (!card.isConnected) return;
        const candidates = Array.isArray(data?.candidates) ? data.candidates : [];
        const servers = candidates.filter(item => !item.isGitHost);
        const gitHosts = candidates.filter(item => item.isGitHost);
        select.replaceChildren();

        const formatOptLabel = item => {
          const hostSuffix = item.hostName && item.hostName !== item.alias ? ` (${item.hostName})` : '';
          const recSuffix = item.recommended ? (zh ? ' · 推荐' : ' · Recommended') : '';
          return `${item.alias}${hostSuffix}${recSuffix}`;
        };

        for (const item of servers) {
          select.appendChild(buildSelectOption(item.alias, formatOptLabel(item)));
        }
        if (gitHosts.length) {
          const group = document.createElement('optgroup');
          group.label = zh ? '代码托管 / 其他' : 'Git hosts / Other';
          for (const item of gitHosts) {
            group.appendChild(buildSelectOption(item.alias, formatOptLabel(item)));
          }
          select.appendChild(group);
        }
        select.appendChild(buildSelectOption(MANUAL_OPTION_VALUE, zh ? '手动输入其他别名…' : 'Enter alias manually…'));

        if (servers.length) {
          select.value = servers[0].alias;
          manualInput.hidden = true;
        } else {
          select.value = MANUAL_OPTION_VALUE;
          manualInput.hidden = false;
        }
        select.disabled = false;
        syncBtnState();
      })
      .catch(() => {
        if (!card.isConnected) return;
        select.replaceChildren(buildSelectOption(MANUAL_OPTION_VALUE, zh ? '手动输入其他别名…' : 'Enter alias manually…'));
        select.value = MANUAL_OPTION_VALUE;
        manualInput.hidden = false;
        select.disabled = false;
        syncBtnState();
      });
  }

  function handleErrorElementUpdate() {
    if (handlingFeedback) return;
    const errorEl = document.getElementById('error');
    if (!errorEl) return;
    handlingFeedback = true;
    if (errorObserver) errorObserver.disconnect();
    try {
      ensureChangesFeedbackPlacement();
      if (errorEl.hidden) {
        lastErrorText = '';
        return;
      }
      const rawText = (errorEl.textContent || '').replace(/×$/, '').trim();
      if (!rawText) {
        errorEl.hidden = true;
        return;
      }
      lastErrorText = rawText;
      const notice = uiModel?.parseMissingSshNotice(rawText, currentLocale());
      if (notice) {
        errorEl.hidden = true;
        if (dismissedSshNotice && dismissedSshNotice.envName === notice.envName && dismissedSshNotice.remotePath === notice.remotePath) {
          showReopenBar(notice);
        } else {
          showSshSetupCard(notice);
        }
      } else {
        hideSshNotice({ clearActive: true });
        ensureErrorDismissButton(errorEl);
      }
    } finally {
      if (errorObserver) {
        errorObserver.observe(errorEl, { attributes: true, attributeFilter: ['hidden'], childList: true, characterData: true, subtree: true });
      }
      handlingFeedback = false;
    }
  }

  function ensureHostFilterBar() {
    const section = document.getElementById('repositories-section');
    const list = document.getElementById('repository-list');
    if (!section || !list) return null;
    if (!hostFilterBarNode || !hostFilterBarNode.isConnected) {
      const existing = document.getElementById('orca-host-filter');
      if (existing) {
        hostFilterBarNode = existing;
      } else {
        const bar = document.createElement('div');
        bar.id = 'orca-host-filter';
        bar.className = 'orca-host-filter';
        bar.setAttribute('role', 'toolbar');
        bar.setAttribute('aria-label', isZh() ? '按设备筛选' : 'Filter by host');
        bar.hidden = true;
        section.insertBefore(bar, list);
        hostFilterBarNode = bar;
      }
    }
    return hostFilterBarNode;
  }

  function renderHostFilterBar(groups, effectiveFilter) {
    const bar = ensureHostFilterBar();
    if (!bar) return;
    if (groups.length < 2) {
      bar.hidden = true;
      bar.replaceChildren?.();
      updateSyncIndicator();
      return;
    }
    const zh = isZh();
    const totalCount = groups.reduce((sum, group) => sum + group.count, 0);
    const pills = [
      { key: 'all', label: zh ? '全部' : 'All', count: totalCount },
      ...groups.map(group => ({ key: group.hostName, label: group.displayName, count: group.count })),
    ];

    bar.hidden = false;
    bar.replaceChildren?.();
    for (const pill of pills) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'orca-host-pill';
      btn.setAttribute('aria-pressed', String(effectiveFilter === pill.key));
      btn.dataset.host = pill.key;

      const labelSpan = document.createElement('span');
      labelSpan.textContent = pill.label;
      const countSpan = document.createElement('span');
      countSpan.className = 'orca-host-pill-count';
      countSpan.textContent = String(pill.count);
      btn.append(labelSpan, countSpan);

      btn.addEventListener('click', () => {
        repoUiState.activeHostFilter = pill.key;
        if (pill.key !== 'all' && !repoUiState.expandedDevices.includes(pill.key)) {
          repoUiState.expandedDevices = [...repoUiState.expandedDevices, pill.key];
        }
        saveRepoUiState();
        applyRepositoryGrouping();
      });
      bar.appendChild(btn);
    }
    updateSyncIndicator();
  }

  function collectRepoUnits(list) {
    const units = [];
    let currentUnit = null;
    for (const child of Array.from(list.children || [])) {
      if (!child.classList?.contains('sc-repo-row')) continue;
      if (child.classList.contains('sc-repo-linked') && currentUnit) {
        currentUnit.children.push(child);
        if (child.dataset?.current === 'true') currentUnit.current = true;
      } else {
        const selectBtn = child.querySelector?.('.sc-repo-select');
        const focusKey = selectBtn?.dataset?.focusKey || '';
        const checkoutPath = focusKey.startsWith('repo:') ? focusKey.slice(5) : '';
        const nameEl = child.querySelector?.('.sc-repo-name');
        const originalLabel = nameEl?.dataset?.orcaOriginalLabel || nameEl?.textContent || '';
        if (nameEl && !nameEl.dataset?.orcaOriginalLabel) {
          nameEl.dataset.orcaOriginalLabel = originalLabel;
        }
        const projectMeta = catalogProjectsByPath.get(checkoutPath) || null;
        currentUnit = {
          row: child,
          children: [],
          checkoutPath,
          label: originalLabel,
          current: child.dataset?.current === 'true',
          projectMeta,
          nameEl,
        };
        units.push(currentUnit);
      }
    }
    return units;
  }

  function extractExistingUnits(list) {
    const flatRows = list.querySelectorAll?.('.sc-repo-row');
    if (!flatRows || !flatRows.length) return [];
    const units = [];
    let currentUnit = null;
    for (const row of Array.from(flatRows)) {
      if (row.classList.contains('sc-repo-linked') && currentUnit) {
        currentUnit.children.push(row);
        if (row.dataset?.current === 'true') currentUnit.current = true;
      } else {
        const selectBtn = row.querySelector?.('.sc-repo-select');
        const focusKey = selectBtn?.dataset?.focusKey || '';
        const checkoutPath = focusKey.startsWith('repo:') ? focusKey.slice(5) : '';
        const nameEl = row.querySelector?.('.sc-repo-name');
        const originalLabel = nameEl?.dataset?.orcaOriginalLabel || nameEl?.textContent || '';
        if (nameEl && !nameEl.dataset?.orcaOriginalLabel) {
          nameEl.dataset.orcaOriginalLabel = originalLabel;
        }
        const projectMeta = catalogProjectsByPath.get(checkoutPath) || null;
        currentUnit = {
          row,
          children: [],
          checkoutPath,
          label: originalLabel,
          current: row.dataset?.current === 'true',
          projectMeta,
          nameEl,
        };
        units.push(currentUnit);
      }
    }
    return units;
  }

  function mountUnit(container, entry) {
    const { row, children, nameEl, meta } = entry;
    if (nameEl) {
      nameEl.textContent = meta.shortName;
      nameEl.title = meta.originalLabel;
    }
    if (!meta.isLocal && !meta.remoteReady) {
      row.dataset.orcaUnconfigured = 'true';
    } else {
      delete row.dataset.orcaUnconfigured;
    }
    container.appendChild(row);
    for (const linkedRow of children) {
      container.appendChild(linkedRow);
    }
  }

  function applyRepositoryGrouping() {
    if (enhancingRepos || !uiModel) return;
    const list = document.getElementById('repository-list');
    if (!list) return;

    const alreadyGrouped = Boolean(list.querySelector?.('.orca-device-group'));
    const units = alreadyGrouped ? extractExistingUnits(list) : collectRepoUnits(list);
    if (!units.length) {
      renderHostFilterBar([], 'all');
      updateLoadingHint();
      return;
    }
    updateLoadingHint();

    enhancingRepos = true;
    const prevScrollTop = list.scrollTop || 0;
    if (repoListObserver) repoListObserver.disconnect();
    try {
      const groups = uiModel.buildDeviceGroups({
        entries: units,
        hostsMeta: catalogHosts,
        locale: currentLocale(),
      });

      const resolved = uiModel.resolveVisibleGroups({
        groups,
        activeHostFilter: repoUiState.activeHostFilter,
        expandedDevices: repoUiState.expandedDevices,
        expandedFolders: repoUiState.expandedFolders,
      });

      if (!isBackgroundSyncing && repoUiState.activeHostFilter !== resolved.effectiveFilter) {
        repoUiState.activeHostFilter = resolved.effectiveFilter;
      }

      renderHostFilterBar(groups, resolved.effectiveFilter);

      const singleLocalOnly = groups.length === 1 && groups[0].hostName === 'local' && groups[0].folders.length === 0;
      const fragment = document.createDocumentFragment();

      if (singleLocalOnly) {
        for (const entry of resolved.groups[0].standalone) {
          mountUnit(fragment, entry);
        }
        list.replaceChildren(fragment);
        list.scrollTop = prevScrollTop;
        return;
      }

      // Keep every device group mounted in DOM and toggle `hidden` so subsequent
      // re-grouping passes (or filter switches) never drop filtered-out hosts.
      const allGroups = uiModel.resolveVisibleGroups({
        groups,
        activeHostFilter: 'all',
        expandedDevices: repoUiState.expandedDevices,
        expandedFolders: repoUiState.expandedFolders,
      }).groups;

      for (const group of allGroups) {
        const matchesFilter = resolved.effectiveFilter === 'all' || group.hostName === resolved.effectiveFilter;
        const isExpanded = resolved.effectiveFilter !== 'all' ? matchesFilter : group.expanded;

        const wrapper = document.createElement('div');
        wrapper.className = 'orca-device-group';
        wrapper.dataset.host = group.hostName;
        wrapper.hidden = !matchesFilter;

        const header = document.createElement('button');
        header.type = 'button';
        header.className = 'orca-device-header';
        header.setAttribute('aria-expanded', String(isExpanded));

        const arrow = document.createElement('span');
        arrow.className = 'orca-disclosure-arrow';
        arrow.setAttribute('aria-hidden', 'true');
        arrow.textContent = '▾';

        const name = document.createElement('span');
        name.className = 'orca-device-name';
        name.textContent = group.displayName;
        name.title = group.displayName;

        const metaBox = document.createElement('span');
        metaBox.className = 'orca-device-meta';
        const dot = document.createElement('span');
        dot.className = 'orca-status-dot';
        dot.dataset.tone = group.badge.tone;
        metaBox.appendChild(dot);

        if (group.badge.text) {
          const badge = document.createElement('span');
          badge.className = 'orca-status-badge';
          badge.dataset.tone = group.badge.tone;
          badge.textContent = group.badge.text;
          metaBox.appendChild(badge);
        }

        const count = document.createElement('span');
        count.className = 'orca-group-count';
        count.textContent = String(group.count);
        metaBox.appendChild(count);

        header.append(arrow, name, metaBox);

        const body = document.createElement('div');
        body.className = 'orca-device-body';
        body.hidden = !isExpanded;

        header.addEventListener('click', () => {
          const nextExpanded = body.hidden;
          body.hidden = !nextExpanded;
          header.setAttribute('aria-expanded', String(nextExpanded));
          const currentSet = new Set(repoUiState.expandedDevices);
          if (nextExpanded) currentSet.add(group.hostName);
          else currentSet.delete(group.hostName);
          repoUiState.expandedDevices = [...currentSet];
          saveRepoUiState();
        });

        for (const folder of group.folders) {
          const folderWrap = document.createElement('div');
          folderWrap.className = 'orca-folder-group';
          folderWrap.dataset.folder = folder.key;

          const folderHeader = document.createElement('button');
          folderHeader.type = 'button';
          folderHeader.className = 'orca-folder-header';
          folderHeader.setAttribute('aria-expanded', String(folder.expanded));

          const folderArrow = document.createElement('span');
          folderArrow.className = 'orca-disclosure-arrow';
          folderArrow.setAttribute('aria-hidden', 'true');
          folderArrow.textContent = '▾';

          const folderName = document.createElement('span');
          folderName.className = 'orca-folder-name';
          folderName.textContent = folder.name;
          folderName.title = folder.name;

          const folderCount = document.createElement('span');
          folderCount.className = 'orca-group-count';
          folderCount.textContent = String(folder.count);

          folderHeader.append(folderArrow, folderName, folderCount);

          const folderBody = document.createElement('div');
          folderBody.className = 'orca-folder-body';
          folderBody.hidden = !folder.expanded;

          folderHeader.addEventListener('click', () => {
            const nextExpanded = folderBody.hidden;
            folderBody.hidden = !nextExpanded;
            folderHeader.setAttribute('aria-expanded', String(nextExpanded));
            const currentSet = new Set(repoUiState.expandedFolders);
            if (nextExpanded) currentSet.add(folder.key);
            else currentSet.delete(folder.key);
            repoUiState.expandedFolders = [...currentSet];
            saveRepoUiState();
          });

          for (const entry of folder.entries) {
            mountUnit(folderBody, entry);
          }
          folderWrap.append(folderHeader, folderBody);
          body.appendChild(folderWrap);
        }

        for (const entry of group.standalone) {
          mountUnit(body, entry);
        }

        wrapper.append(header, body);
        fragment.appendChild(wrapper);
      }

      list.replaceChildren(fragment);
      list.scrollTop = prevScrollTop;
    } finally {
      if (repoListObserver) {
        repoListObserver.observe(list, { childList: true });
      }
      enhancingRepos = false;
    }
  }

  let groupingScheduled = false;
  function scheduleRepoGrouping() {
    if (groupingScheduled) return;
    groupingScheduled = true;
    queueMicrotask(() => {
      groupingScheduled = false;
      applyRepositoryGrouping();
    });
  }

  function installDomEnhancers() {
    if (typeof MutationObserver !== 'function') return;
    ensureChangesFeedbackPlacement();

    const list = document.getElementById('repository-list');
    if (list && !repoListObserver) {
      repoListObserver = new MutationObserver(() => {
        if (!enhancingRepos) applyRepositoryGrouping();
      });
      repoListObserver.observe(list, { childList: true });
      applyRepositoryGrouping();
    }

    const errorEl = document.getElementById('error');
    if (errorEl && !errorObserver) {
      errorObserver = new MutationObserver(() => {
        handleErrorElementUpdate();
      });
      errorObserver.observe(errorEl, { attributes: true, attributeFilter: ['hidden'], childList: true, characterData: true, subtree: true });
      handleErrorElementUpdate();
    }

    const heading = document.getElementById('current-project');
    if (heading && !headingObserver) {
      headingObserver = new MutationObserver(() => {
        formatCurrentProjectHeading();
      });
      headingObserver.observe(heading, { childList: true, characterData: true, subtree: true });
      formatCurrentProjectHeading();
    }

    const langObserver = new MutationObserver(() => {
      if (activeSshNotice && sshNoticeNode) {
        showSshSetupCard(activeSshNotice);
      } else if (dismissedSshNotice && sshReopenBarNode) {
        showReopenBar(dismissedSshNotice);
      } else if (lastErrorText) {
        const notice = uiModel?.parseMissingSshNotice(lastErrorText, currentLocale());
        if (notice) showSshSetupCard(notice);
      }
      if (hostFilterBarNode) {
        hostFilterBarNode.setAttribute('aria-label', isZh() ? '按设备筛选' : 'Filter by host');
      }
      updateLoadingHint();
      updateSyncIndicator();
      scheduleRepoGrouping();
    });
    if (document.documentElement) {
      langObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['lang'] });
    }
  }

  // Provide Orca's UI locale as the default language hint before panel-locale.mjs initializes.
  if (!window.openai) {
    window.openai = {
      widgetState: {
        language: resolveInitialLocale(orca.locale),
      },
    };
  }

  applyThemeScheme(detectDocumentTheme());
  orca.on?.('theme', payload => {
    applyThemeScheme(payload?.colorScheme || detectDocumentTheme());
  });

  // Open external links through Orca's user-gesture shell API, and mark manual refresh clicks.
  document.addEventListener('click', event => {
    if (event.target?.closest?.('#refresh')) {
      pendingForceRefresh = true;
    }
    const link = event.target?.closest?.('a[href]');
    if (!link) return;
    const href = link.getAttribute('href') || '';
    if (!/^(https?:|mailto:)/i.test(href)) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    orca.shell?.openExternal?.(link.href)?.catch?.(() => {});
  }, true);

  orca.plugin?.on?.('workspace.changed', payload => {
    emitWorkspaceChange(workspaceKeyFrom(payload));
  });

  orca.on?.('workspace.changed', payload => {
    emitWorkspaceChange(workspaceKeyFrom(payload?.context));
  });

  orca.plugin?.on?.('projects.updated', payload => {
    handleProjectsUpdatedPush(payload);
  });

  orca.on?.('projects.updated', payload => {
    handleProjectsUpdatedPush(payload);
  });

  if (typeof document.addEventListener === 'function') {
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', () => {
        installDomEnhancers();
        void loadRepoUiState();
      }, { once: true });
    } else {
      queueMicrotask(() => {
        installDomEnhancers();
        void loadRepoUiState();
      });
    }
  }

  window.sidecar = {
    conversationId: '',
    async getWorkspaceUris() {
      try {
        const context = await orca.plugin.request('git-workbench.context', {});
        const key = workspaceKeyFrom(context);
        currentWorkspaceKey = key;
        return key ? [key] : [];
      } catch {
        try {
          if (orca.host?.has?.('workspace.readContext')) {
            const context = await orca.host.call('workspace.readContext', {});
            const key = workspaceKeyFrom(context);
            currentWorkspaceKey = key;
            return key ? [key] : [];
          }
        } catch {
          /* Ignore fallback context read failures. */
        }
        return [];
      }
    },
    onWorkspaceChange(listener) {
      if (typeof listener !== 'function') return () => {};
      workspaceListeners.add(listener);
      return () => workspaceListeners.delete(listener);
    },
    async fetch(url, options = {}) {
      const method = String(options.method || 'GET').toUpperCase();
      if (url === '/api/preferences') {
        if (method === 'GET') {
          try {
            const prefs = await orca.storage.get(PREFERENCES_KEY);
            const data = prefs && typeof prefs === 'object' && !Array.isArray(prefs) ? prefs : {};
            return jsonResponse(200, data);
          } catch {
            return jsonResponse(200, {});
          }
        }
        if (method === 'POST') {
          try {
            const parsed = typeof options.body === 'string' ? JSON.parse(options.body) : options.body;
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
              await orca.storage.set(PREFERENCES_KEY, parsed);
            }
            return jsonResponse(200, { ok: true });
          } catch (error) {
            return jsonResponse(500, { error: String(error?.message || 'Failed to save preferences.') });
          }
        }
      }

      if (url === '/api/tool' && method === 'POST') {
        const parsed = typeof options.body === 'string' ? JSON.parse(options.body) : (options.body || {});
        const toolName = parsed.name;
        const toolArgs = parsed.arguments || {};

        if (toolName === 'source_control_panel' && suppressNextSourceControlSwitch) {
          suppressNextSourceControlSwitch = false;
          return jsonResponse(200, { content: [], structuredContent: {} });
        }

        if (toolName === 'git_projects' && latestPushedCatalog && !pendingForceRefresh) {
          const pushed = latestPushedCatalog;
          latestPushedCatalog = null;
          return jsonResponse(200, pushed);
        }

        const forceRefresh = toolName === 'git_projects' && pendingForceRefresh;
        if (forceRefresh) pendingForceRefresh = false;
        if (toolName === 'git_projects') {
          if (!hasLoadedCatalogOnce) {
            catalogLoading = true;
            updateLoadingHint();
          } else {
            isBackgroundSyncing = true;
            updateSyncIndicator();
          }
        }
        const timeoutMs = toolTimeoutMs(toolName, toolArgs);
        try {
          const result = await orca.plugin.request(
            'git-workbench.tool',
            {
              name: toolName,
              arguments: toolArgs,
              workspaceId: currentWorkspaceKey || undefined,
              locale: currentLocale(),
              ...(forceRefresh ? { forceRefresh: true } : {}),
            },
            { signal: options.signal, timeoutMs },
          );
          if (toolName === 'git_projects' && result?.structuredContent) {
            recordCatalogMetadata(result.structuredContent);
            scheduleRepoGrouping();
          } else if (['source_control_panel', 'git_status'].includes(toolName) && result?.structuredContent?.checkout) {
            hideSshNotice({ clearActive: true });
          }
          return jsonResponse(200, result);
        } catch (error) {
          if (toolName === 'git_projects') {
            hasLoadedCatalogOnce = true;
            catalogLoading = false;
            isBackgroundSyncing = false;
            updateLoadingHint();
            updateSyncIndicator();
          }
          if (error?.name === 'AbortError' || error?.code === 'cancelled') {
            const abortError = new Error('Aborted');
            abortError.name = 'AbortError';
            throw abortError;
          }
          if (error?.code === 'timeout') {
            return jsonResponse(504, { error: 'Git request timed out. Refresh to verify the result.' });
          }
          return jsonResponse(500, { error: String(error?.message || 'Request failed.') });
        }
      }

      return jsonResponse(404, { error: 'Not found.' });
    },
  };
})();

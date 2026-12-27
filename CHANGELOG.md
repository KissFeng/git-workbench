# Changelog

## 0.11.2

- Keep all device group nodes mounted in the Orca repository list and toggle `hidden` when filtering by host, preventing subsequent re-grouping passes (UI state load, `projects.updated`, language switch, or filter pill clicks) from dropping other hosts and hiding the device filter bar.
- Preserve the active host filter in memory during background sync and guard late `repoUiState` storage reads against overwriting a newer user click.
- Hide redundant top border on the first visible device group when leading groups are filtered out.

## 0.11.1

- Fix remote discovery parity between local and paired Orca environments: exclude `kind: "folder"` workspaces even when `worktree ps` reports `workspaceKind: "git"`, preventing non-Git folders from failing with `not a git repository`.
- Scan nested Git repositories (up to 2 levels deep, cached for 60s) inside remote folder workspaces over SSH when an alias is configured, and preserve `folderGroup` for remote hosts so folder groups render identically across machines.

## 0.11.0

- Add stale-while-revalidate repository snapshot persistence (`projectsSnapshot` in `orca.storage`, 45s snapshot TTL) plus independent `lasting(60s)` caches for `host list`, `environment list`, and per-environment repo/worktree queries, with progressive cold-start loading via `projects.updated`.
- Add SSH `ControlMaster` connection multiplexing (`ControlPath=~/.ssh/gw-%C`, `ControlPersist=300`, non-Windows only), per-host concurrency limiting (`MAX_SSH_SESSIONS=6`), 20s failure circuit breaker (bypassed by manual test), and lazy remote login shell `PATH` caching (30m success / 5m failure fallback).
- Upgrade `~/.ssh/config` parsing with recursive `Include` support (loop-guarded, max 32 files) and unique non-loopback endpoint auto-matching via `ssh -G` (5m cache, concurrency 4).
- Replace the static missing-SSH notice with an interactive SSH setup card that lists `~/.ssh/config` aliases (smartly recommending exact alias or endpoint hostname matches while grouping Git hosting aliases separately), tests connectivity and remote Git repository access on click, saves verified mappings to `sshHostMap` (with `orca.storage` fallback), shows localized diagnostics on failure, and offers a collapsible `~/.ssh/config` template.
- Format the active remote repository heading cleanly as `host · repo` without duplicate brackets.

## 0.10.0

- Add native Orca right-sidebar plugin support (`orca-plugin.json` manifest format 2, `trusted-worker`, and a self-contained HTML panel built with `scripts/build-orca-panel.mjs`).
- Discover repositories across local Orca projects, nested Git checkouts inside local folder workspaces (up to 2 levels deep), and paired remote Orca environments via `orca host list` / `repo list` / `worktree ps` (with 10s caching and manual refresh bypass).
- Add safe SSH-backed remote Git execution (`remote-git.mjs`) using `BatchMode=yes`, `ConnectTimeout=5`, strict alias validation, and POSIX single-quote escaping, with `settings:own` controls (`remoteDiscovery`, `scanNestedRepos`, `sshHostMap`) and clear guidance when an environment has no SSH alias configured.
- Follow active workspace switches via `workspace.changed`, adapt Orca theme tokens (`--orca-*`) and initial UI locale (`window.orca.locale`), open external links through `window.orca.shell.openExternal`, and persist recent checkouts and panel preferences in `orca.storage`.

## 0.9.0

- Add native Antigravity 2.0 UI plugin support (Sidecar + right auxiliary pane) with automatic workspace tracking, host theme isolation, and local preference persistence.
- Add cross-platform auto-detecting installers (`install.sh`, `install.ps1`, and `scripts/install.mjs`) that detect local Codex and Antigravity environments and install the matching plugin(s).

## 0.8.2

- Choose a checkout with the native folder picker on macOS and Windows, and open a working file or its containing folder from the file menu.
- Select the checkout associated with the active Codex chat and collapse the repository list after selection.
- Resize panel sections independently and include symbolic remote refs in the commit graph filter.
- Show the repository row’s sync button when the branch has incoming or outgoing commits.

## 0.8.1

- Show the commit body and line counts in a selectable hover card with a copy action for the full hash.
- Toggle changed files from the entire commit row and update only the affected graph entry.
- Add short transitions for view changes, overlays and expandable sections, with reduced-motion support.

## 0.8.0

- Add a persistent Simplified Chinese and English language selector for the Source Control panel.
- Translate workbench controls, history, previews and Git dialogs while preserving original Git content.

## 0.7.0

- Show Repositories, Changes and Graph together, with a resizable divider and independent scroll areas.
- Add checkout, file and commit row actions, hover details, searchable branches and context menus that work from the keyboard.
- Show the appropriate commit, sync, publish or conflict action. Return from narrow previews to the originating row.
- Add all-reference history, grouped reference filters, incoming and outgoing comparisons, and inline commit file lists.

## 0.6.0

- Add Git sign-off trailers, all-file amend and restoring the configured commit template.
- Add explicit rebase sync and pushing reachable annotated tags with a branch.

## 0.6.0-preview.1

- Add the Git Workbench panel with repository and worktree selection, compact file and tree views, split Diff, commit controls and an interactive commit graph.
- Support staged-only, all-file, amended and empty commits plus undo, and stage or revert exact text selections.
- Add branch, remote, stash, worktree and conflict workflows with temporary-repository and MCP tests.

## 0.5.1 beta — 2026-10-13

- Show one clickable repository picker before selection; branch details appear after a repository loads.
- Add a real Codex screenshot to the README.

## 0.5.0 beta — 2026-10-13

Initial public beta for Codex desktop.

- Live discovery of Codex projects, including every root of multi-repository projects.
- Current checkout branch, searchable repositories, and expandable Git worktrees.
- Staged, unstaged, untracked, and conflicted file lists.
- Source and unified diff views, with staged and working snapshots kept distinct.
- Image previews with dimensions, byte size, and before/after snapshots.
- Per-file staging and unstaging that preserves working-copy contents.
- Relative plugin launch paths and temporary Git fixture tests.

Project discovery reads Codex's internal local catalog; future storage changes may require an adapter update. An explicit checkout path remains available.

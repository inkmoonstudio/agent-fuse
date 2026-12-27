# Changelog

## 0.1.2 — 2026-12-27

- **Security:** taking a snapshot no longer runs programs that a repository's own settings name
  (`core.fsmonitor`, hooks, hooks defined in the config, content filters, a lazy fetch). Before,
  a folder that arrived with a prepared `.git` inside, or an agent that changed `.git/config`,
  could have a command run by the daemon when a rule tripped. A plain `git clone` does not bring
  such settings along. Filters from your own `~/.gitconfig`, such as Git LFS, keep working.
  Update with `npm install -g @inkmoonstudio/agent-fuse@latest`, then `agent-fuse restart`.

## 0.1.1 — 2026-12-26

- **New name:** the package is now `@inkmoonstudio/agent-fuse` and the repository is
  `inkmoonstudio/agent-fuse`. The command is still `agent-fuse`, and nothing else changed.
  To switch: `npm uninstall -g @inkmoonlab/agent-fuse`, then
  `npm install -g @inkmoonstudio/agent-fuse` and `agent-fuse install`.
- In a GitHub workflow, write `uses: inkmoonstudio/agent-fuse@v0`.

## 0.1.0 — 2026-12-06

First public release. macOS; Claude Code and Codex hooks; any command with `agent-fuse run`.

- **Rules:** window floods and slow window pile-ups, process explosions, spawn storms, disk
  below a floor or draining fast, mass deletes, writes to protected folders outside the
  project, sustained CPU. Each rule is a YAML file with test cases.
- **Pause, not kill:** stops the processes an agent started and blocks its next tool call;
  `agent-fuse resume` continues exactly where it stopped. Paused processes are recorded first,
  so a crash never leaves anything frozen (`agent-fuse doctor`).
- **On a trip:** the likely cause (the tool call that most likely did it), a git snapshot of the
  project under `refs/agent-fuse/snapshots/`, and `agent-fuse report`, a Markdown incident
  report.
- **Tamper protection:** the hook refuses tool calls that would uninstall agent-fuse, resume
  itself, kill the daemon or delete its state.
- **`agent-fuse top`** (live view of how close each rule is to tripping) and
  **`agent-fuse drill`** (proves on your machine that the fuse trips, pauses and blocks).
- **GitHub Action** and `agent-fuse run --github` for agents in CI.
- **Library:** `import { guard } from '@inkmoonlab/agent-fuse'`.
- The macOS helper (`fuse-probe`, a small Swift program) ships in the package as a universal
  binary; it counts windows per app without Screen Recording permission.

// Running git in a folder nobody has vouched for.
//
// A repository's own settings (.git/config, a worktree's config, files they include) can name
// programs, and git runs them for as little as `git status`: core.fsmonitor, hooks, hooks
// defined in the config (hook.<name>.command), content filters, a lazy fetch of missing
// objects. A snapshot is taken by the daemon, outside the agent's sandbox and while the agent
// is paused, so a folder that arrived with a .git inside, or an agent that wrote to it, must
// not get its commands run that way.
//
// So the settings are read first (reading them runs nothing) and every program that comes from
// the repository itself is switched off for our own git calls, through GIT_CONFIG_* variables,
// which win over any file. Programs from the user's own ~/.gitconfig stay, above all Git LFS.
// Nothing is written to the repository.

import { execFile } from 'node:child_process';

/** Always off, whoever set it: a snapshot needs neither hooks nor a file watcher nor the network. */
const OFF: [string, string][] = [
  ['core.fsmonitor', 'false'],
  ['core.hooksPath', '/dev/null'],
  ['diff.ignoreSubmodules', 'dirty'], // never runs git inside a submodule, which has settings of its own
  ['log.showSignature', 'false'],
  ['protocol.ext.allow', 'never'],
  ['gc.auto', '0'],
  ['maintenance.auto', 'false'],
];

/** Git LFS as `git lfs install --local` writes it: the only filters a repository may bring. */
const LFS: Record<string, string> = {
  clean: 'git-lfs clean -- %f',
  smudge: 'git-lfs smudge -- %f',
  process: 'git-lfs filter-process',
};
const MAX_PROGRAMS = 200;

/** Settings that switch off what the repository brought, from `git config --null --show-scope --list`. */
export function neutralise(listing: string): [string, string][] {
  const fields = listing.split('\0');
  const filters = new Set<string>();
  const hooks = new Set<string>();
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const scope = fields[i]!;
    if (scope === 'system' || scope === 'global') continue; // the user's own
    const entry = fields[i + 1]!;
    // Key and value are separated by the first newline after the key's last part, which itself
    // never holds one; the middle part (a filter's name) can hold anything, a newline too.
    const m = /^(filter|hook)\.([\s\S]*?)\.(clean|smudge|process|required|command|event|enabled)(?:\n([\s\S]*))?$/i.exec(entry);
    if (!m) continue;
    const [, section, name, key, value] = m;
    if (section!.toLowerCase() === 'hook') hooks.add(name!);
    else if (key!.toLowerCase() !== 'required' && LFS[key!.toLowerCase()] !== value) filters.add(name!);
  }
  if (filters.size + hooks.size > MAX_PROGRAMS) throw new Error('the repository defines too many programs');
  const out: [string, string][] = [];
  for (const f of filters) out.push([`filter.${f}.clean`, ''], [`filter.${f}.smudge`, ''], [`filter.${f}.process`, ''], [`filter.${f}.required`, 'false']);
  for (const h of hooks) out.push([`hook.${h}.enabled`, 'false'], [`hook.${h}.command`, '']);
  return out;
}

function environment(settings: [string, string][]): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_OPTIONAL_LOCKS: '0',
    GIT_TERMINAL_PROMPT: '0',
    GIT_NO_LAZY_FETCH: '1',
    LC_ALL: 'C',
    GIT_CONFIG_COUNT: String(settings.length),
  };
  settings.forEach(([k, v], i) => {
    env[`GIT_CONFIG_KEY_${i}`] = k;
    env[`GIT_CONFIG_VALUE_${i}`] = v;
  });
  return env;
}

export interface GitCall {
  cwd: string;
  env?: NodeJS.ProcessEnv;
  input?: string;
}

function run(args: string[], call: GitCall, settings: [string, string][]): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      'git',
      args,
      { cwd: call.cwd, env: { ...environment(settings), ...call.env }, timeout: 60_000, maxBuffer: 64 * 1024 * 1024, encoding: 'utf8' },
      (err, stdout) => (err ? reject(err) : resolve(stdout)),
    );
    if (call.input !== undefined) child.stdin?.end(call.input);
  });
}

/** A git that runs no program the repository at `dir` brought with it. Rejects when its settings cannot be read. */
export async function safeGit(dir: string): Promise<(args: string[], call: GitCall) => Promise<string>> {
  const settings = [...OFF, ...neutralise(await run(['config', '--null', '--show-scope', '--list'], { cwd: dir }, OFF))];
  return (args, call) => run(args, call, settings);
}

/**
 * `kraki agents --json` — which coding agents on this machine can actually run
 * a Kraki session: installed, signed in, and able to list models.
 *
 * Used by Kraki for Mac's first-run setup ("Set up this Mac") before any
 * sign-in. Each agent is checked with the same adapter the daemon uses: start
 * it, ask for its models, stop it. Nothing is configured or written; Kraki only
 * relays, so an agent that is not ready is reported with a hint for the user to
 * fix it in that agent, never "fixed" by Kraki.
 *
 * NDJSON on stdout, one line per event, agents checked in parallel:
 *   {"event":"checking","id":"codex","name":"Codex"}
 *   {"event":"agent","id":"codex","name":"Codex","status":"ready","version":"0.157.1","models":7,"sampleModels":["gpt-6-luna",…]}
 *   {"event":"done","ready":["codex"]}
 *
 * status: ready | needs_login | not_installed | error
 */

import type { AgentId } from '@kraki/protocol';
import { SETUP_AGENTS, checkAgentCli, isOlderVersion } from './checks.js';
import { piHasShellOnWindows, GIT_FOR_WINDOWS_URL } from './windows-shell.js';
import type { AgentAdapter } from './adapters/base.js';
import { killProcessTree } from './process-tree.js';
import { findDesktopApp } from './agent-paths.js';

export type AgentCheckStatus = 'ready' | 'needs_login' | 'not_installed' | 'error';

export interface AgentCheckResult {
  id: AgentId;
  name: string;
  status: AgentCheckStatus;
  version?: string;
  models: number;
  sampleModels: string[];
  /** What the user can do about a non-ready agent (plain text). */
  hint?: string;
  installUrl: string;
  /** Underlying error, for logs/diagnostics. */
  detail?: string;
  /** Set when the installed version is older than Kraki has been tested with.
   *  Informational only: the agent still runs. */
  minVersion?: string;
  /** not_installed, but the agent's desktop app is (Claude.app without
   *  Claude Code set up in it yet): `hint` says what to do. */
  desktopApp?: string;
}

export type AgentsCheckEvent =
  | { event: 'checking'; id: AgentId; name: string }
  | ({ event: 'agent' } & AgentCheckResult)
  | { event: 'done'; ready: AgentId[] };

/** How to sign in to each agent (in that agent, not in Kraki). */
export const LOGIN_HINTS: Record<string, string> = {
  claude: 'Run `claude` in Terminal and sign in.',
  codex: 'Run `codex login` in Terminal.',
  copilot: 'Run `copilot` in Terminal and use /login.',
  pi: 'Run `pi` in Terminal and use /login, or add an API key.',
};

const LOGIN_ERROR = /log(ged)? ?in|login|auth|credential|api key|unauthori[sz]ed|401|403/i;

/** The Copilot SDK refusing the CLI at the handshake: "SDK protocol version
 *  mismatch: SDK supports versions 4-4, but server reports version 5. …", or
 *  "… but server does not report a protocol version. …" from a CLI too old to say. */
const PROTOCOL_MISMATCH = /protocol version mismatch: SDK supports versions (\d+)-(\d+), but server (?:reports version (\d+)|does not report)/i;

/** Which side is out of date when an agent speaks a protocol Kraki doesn't. */
export type AgentVersionMismatch = 'agent_too_new' | 'agent_too_old';

export function agentVersionMismatch(message: string | undefined): AgentVersionMismatch | undefined {
  const m = message?.match(PROTOCOL_MISMATCH);
  if (!m) return undefined;
  return m[3] !== undefined && Number(m[3]) > Number(m[2]) ? 'agent_too_new' : 'agent_too_old';
}

/** How to update each agent (in that agent, not in Kraki). */
const UPDATE_HINTS: Record<string, string> = {
  copilot: 'Run `copilot update` in Terminal',
};

export interface AgentsCheckDeps {
  checkCli: (bin: string) => { found: boolean; version?: string; error?: string };
  /** The agent's desktop app when its CLI isn't usable (agent-paths.ts). */
  findDesktopApp?: (bin: string) => string | undefined;
  createAdapter: (id: AgentId) => Promise<AgentAdapter | null>;
  timeoutMs: number;
  platform?: NodeJS.Platform;
  piHasShell?: () => boolean;
}

/** Stopping an agent is local cleanup; it should not take as long as a start. */
const STOP_TIMEOUT_MS = 5_000;

function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${what} timed out`)), ms);
    promise.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (err) => { clearTimeout(timer); reject(err); },
    );
  });
}

export async function checkAgent(
  agent: (typeof SETUP_AGENTS)[number],
  deps: AgentsCheckDeps,
): Promise<AgentCheckResult> {
  const base = { id: agent.id as AgentId, name: agent.name, installUrl: agent.installUrl, models: 0, sampleModels: [] as string[] };
  const cli = deps.checkCli(agent.bin);
  if (!cli.found) {
    const app = deps.findDesktopApp?.(agent.bin);
    if (app && agent.id === 'claude') {
      return {
        ...base, status: 'not_installed', desktopApp: 'Claude',
        hint: 'The Claude app is installed, but Claude Code isn\'t set up in it yet. Open Claude, sign in, and open Claude Code (the Code tab) once, or install Claude Code for Terminal, then check again.',
      };
    }
    return { ...base, status: 'not_installed', hint: `Install ${agent.name}, then check again.` };
  }
  if (cli.error) {
    return {
      ...base, status: 'error', detail: cli.error,
      hint: `${agent.name} is installed but \`${agent.bin} --version\` fails. Run it in a terminal to see why, or reinstall it.`,
    };
  }
  const version = cli.version;
  // Installed results only: a not_installed result never carries it.
  const old = isOlderVersion(version, agent.minVersion) ? { minVersion: agent.minVersion } : {};
  if (agent.id === 'pi' && (deps.platform ?? process.platform) === 'win32' && !(deps.piHasShell ?? piHasShellOnWindows)()) {
    return {
      ...base, version, status: 'error', detail: 'no_bash',
      hint: `Pi needs Git for Windows to run commands. Install it (${GIT_FOR_WINDOWS_URL}), then check again.`,
    };
  }
  let adapter: AgentAdapter | null = null;
  try {
    adapter = await deps.createAdapter(agent.id as AgentId);
    if (!adapter) return { ...base, version, status: 'not_installed', hint: `Install ${agent.name}, then check again.` };
    await withTimeout(adapter.start(), deps.timeoutMs, `${agent.name} start`);
    const models = await withTimeout(adapter.listModelDetails(), deps.timeoutMs, `${agent.name} model list`);
    const ids = models.map((m) => m.id);
    if (ids.length === 0) {
      const failure = adapter.modelListError?.();
      if (failure && !LOGIN_ERROR.test(failure)) throw new Error(failure);
      // Installed and running, but no model it can use: almost always a
      // missing sign-in or API key in that agent.
      return { ...base, ...old, version, status: 'needs_login', hint: LOGIN_HINTS[agent.id] };
    }
    return { ...base, ...old, version, status: 'ready', models: ids.length, sampleModels: ids.slice(0, 3) };
  } catch (err) {
    const message = (err as Error).message ?? String(err);
    const mismatch = agentVersionMismatch(message);
    if (mismatch) {
      const named = `${agent.name}${version ? ` ${version}` : ''}`;
      const hint = mismatch === 'agent_too_new'
        ? `${named} is newer than this version of Kraki supports. Update Kraki, then check again.`
        : `${named} is older than this version of Kraki supports. ${UPDATE_HINTS[agent.id] ?? 'Update it'}, then check again.`;
      return { ...base, ...old, version, status: 'error', hint, detail: message };
    }
    if (LOGIN_ERROR.test(message)) {
      return { ...base, ...old, version, status: 'needs_login', hint: LOGIN_HINTS[agent.id], detail: message };
    }
    return { ...base, ...old, version, status: 'error', hint: `${agent.name} didn't start. Run it once in a terminal to check it works.`, detail: message };
  } finally {
    // A stop that never returns would keep `kraki agents --json` (and Kraki
    // for Mac's setup waiting on it) from ever finishing (K-346).
    try { if (adapter) await withTimeout(adapter.stop(), Math.min(deps.timeoutMs, STOP_TIMEOUT_MS), `${agent.name} stop`); } catch { /* best effort */ }
  }
}

export async function runAgentsCheckWith(
  emit: (event: AgentsCheckEvent) => void,
  deps: AgentsCheckDeps,
  only?: string[],
): Promise<AgentCheckResult[]> {
  const agents = only?.length ? SETUP_AGENTS.filter((a) => only.includes(a.id)) : SETUP_AGENTS;
  for (const agent of agents) emit({ event: 'checking', id: agent.id as AgentId, name: agent.name });
  const results = await Promise.all(agents.map(async (agent) => {
    const result = await checkAgent(agent, deps);
    emit({ event: 'agent', ...result });
    return result;
  }));
  emit({ event: 'done', ready: results.filter((r) => r.status === 'ready').map((r) => r.id) });
  return results;
}

export async function runAgentsCheckJson(args: string[] = []): Promise<number> {
  // Spawned by the Mac app with LaunchServices' minimal environment: resolve
  // agents (nvm, homebrew, …) with the user's login-shell PATH, like the daemon.
  const { hydrateLoginShellEnv } = await import('./shell-env.js');
  hydrateLoginShellEnv();
  // Agents inherit our working directory and some scan it on start. Run from
  // an empty scratch folder so the check never touches the user's folders
  // (which would raise macOS Desktop/Documents/Downloads prompts before Full
  // Disk Access is granted).
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const scratch = mkdtempSync(join(tmpdir(), 'kraki-agents-'));
  process.chdir(scratch);
  try {
    const { createAgentAdapter } = await import('./adapters/multi.js');
    await runAgentsCheckWith(
      (event) => process.stdout.write(JSON.stringify(event) + '\n'),
      { checkCli: checkAgentCli, findDesktopApp: (bin) => findDesktopApp(bin), createAdapter: (id) => createAgentAdapter(id), timeoutMs: 45_000 },
      // `--only codex,pi`: check a subset (diagnostics).
      args.includes('--only') ? (args[args.indexOf('--only') + 1] ?? '').split(',') : undefined,
    );
  } finally {
    // Every check (each setup, each Kraki for Mac refresh) left one behind (K-275).
    process.chdir(tmpdir());
    try { rmSync(scratch, { recursive: true, force: true }); } catch { /* an agent still holds it (Windows) */ }
  }
  return 0;
}

/**
 * Run `kraki agents --json` as a child of this binary and collect the results.
 * Interactive setup uses this rather than starting adapters in its own
 * process: the check runs from a scratch folder (no cwd scanning of the
 * user's folders) and leaves no adapter handles behind in the setup process.
 */
export async function runAgentsCheckChild(
  onEvent: (event: AgentsCheckEvent) => void = () => {},
  timeoutMs = 90_000,
  options: {
    /** After the timeout's SIGTERM, how long before SIGKILL and giving up. */
    killGraceMs?: number;
    /** For tests: run this instead of `kraki agents --json`. */
    command?: { file: string; args: string[] };
  } = {},
): Promise<AgentCheckResult[]> {
  const { spawn } = await import('node:child_process');
  const { isSea } = await import('node:sea');
  const command = options.command ?? {
    file: process.execPath,
    args: isSea() ? ['agents', '--json'] : [process.argv[1], 'agents', '--json'],
  };
  return new Promise((resolve) => {
    const results: AgentCheckResult[] = [];
    // POSIX: its own process group, so the SIGKILL below also ends the agent
    // CLIs it started (Windows: taskkill /T ends the tree).
    const posix = process.platform !== 'win32';
    const child = spawn(command.file, command.args, { stdio: ['ignore', 'pipe', 'ignore'], env: process.env, windowsHide: true, detached: posix });
    const killGroup = () => {
      try {
        if (!child.pid) return;
        if (posix) process.kill(-child.pid, 'SIGKILL');
        else killProcessTree(child.pid, 'SIGKILL');
      } catch { /* gone */ }
    };
    // Detached, the group no longer gets the terminal's Ctrl+C: end it if setup exits first.
    const onParentExit = () => { if (child.exitCode === null && child.signalCode === null) killGroup(); };
    process.once('exit', onParentExit);
    // A child that ignores SIGTERM, or a grandchild (an agent CLI it started)
    // still holding the stdout pipe, never lets 'close' fire: setup hung
    // forever (K-346). SIGTERM, then SIGKILL the group, then stop waiting regardless.
    let killTimer: NodeJS.Timeout | undefined;
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* gone */ }
      killTimer = setTimeout(() => {
        killGroup();
        child.stdout.destroy();
        finish();
      }, options.killGraceMs ?? 5_000);
    }, timeoutMs);
    let buf = '';
    child.stdout.on('data', (chunk: Buffer) => {
      buf += chunk.toString();
      let nl: number;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        try {
          const event = JSON.parse(line) as AgentsCheckEvent;
          if (event.event === 'agent') {
            const { event: _e, ...result } = event;
            results.push(result);
          }
          onEvent(event);
        } catch { /* not an event line */ }
      }
    });
    // Agents the child never reported (timeout, crash) must not silently
    // vanish from the list or read as "not installed".
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      process.removeListener('exit', onParentExit);
      for (const agent of SETUP_AGENTS) {
        if (results.some((r) => r.id === agent.id)) continue;
        results.push({
          id: agent.id as AgentId, name: agent.name, installUrl: agent.installUrl, models: 0, sampleModels: [],
          status: 'error', hint: `Checking ${agent.name} took too long. Run \`kraki agents\` to try again.`,
        });
      }
      resolve(results);
    };
    child.on('close', finish);
    child.on('error', finish);
  });
}

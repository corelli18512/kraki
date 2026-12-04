import { describe, it, expect, vi } from 'vitest';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PiAdapter } from '../adapters/pi.js';
import type { AgentId } from '@kraki/protocol';
import { runAgentsCheckWith, type AgentsCheckEvent, type AgentsCheckDeps } from '../agents-check.js';
import type { AgentAdapter } from '../adapters/base.js';

function fakeAdapter(opts: { start?: () => Promise<void>; models?: string[]; listError?: string }): AgentAdapter & { stopped: boolean } {
  const a = {
    stopped: false,
    modelListError: () => opts.listError,
    start: opts.start ?? (async () => {}),
    listModelDetails: async () => (opts.models ?? []).map((id) => ({ id, name: id })),
    stop: async () => { a.stopped = true; },
  };
  return a as unknown as AgentAdapter & { stopped: boolean };
}

async function run(installed: string[], adapters: Partial<Record<AgentId, ReturnType<typeof fakeAdapter>>>, timeoutMs = 1000) {
  const events: AgentsCheckEvent[] = [];
  const deps: AgentsCheckDeps = {
    checkCli: (bin) => installed.includes(bin) ? { found: true, version: '1.2.3' } : { found: false },
    createAdapter: vi.fn(async (id: AgentId) => adapters[id] ?? null),
    timeoutMs,
  };
  const results = await runAgentsCheckWith((e) => events.push(e), deps);
  return { events, results, deps };
}

describe('Claude desktop app without Claude Code set up (QA p7 F4)', () => {
  it('says the app is there and what to do, instead of only "install"', async () => {
    const deps: AgentsCheckDeps = {
      checkCli: () => ({ found: false }),
      findDesktopApp: (bin) => (bin === 'claude' ? '/Applications/Claude.app' : undefined),
      createAdapter: vi.fn(async () => null),
      timeoutMs: 1000,
    };
    const results = await runAgentsCheckWith(() => {}, deps);
    const claude = results.find((r) => r.id === 'claude')!;
    expect(claude).toMatchObject({ status: 'not_installed', desktopApp: 'Claude' });
    expect(claude.hint).toMatch(/Claude app is installed.*open Claude Code \(the Code tab\) once/);
    expect(results.find((r) => r.id === 'codex')).toMatchObject({ status: 'not_installed', hint: 'Install Codex, then check again.' });
    expect(results.find((r) => r.id === 'codex')?.desktopApp).toBeUndefined();
  });

  it('install guides lead to the beginner pages', async () => {
    const { results } = await run([], {});
    const url = Object.fromEntries(results.map((r) => [r.id, r.installUrl]));
    expect(url.claude).toBe('https://code.claude.com/docs/en/quickstart');
    expect(url.copilot).toBe('https://docs.github.com/en/copilot/how-tos/copilot-cli/set-up-copilot-cli/install-copilot-cli');
    expect(url.codex).toBe('https://github.com/openai/codex#readme');
  });
});

describe('kraki agents --json', () => {
  it('reports each of the four agents: ready, needs sign-in, not installed', async () => {
    const codex = fakeAdapter({ models: ['gpt-6-luna', 'gpt-6-sol', 'gpt-6-astra', 'gpt-5.5'] });
    const claude = fakeAdapter({ start: async () => { throw new Error('Claude Code is not logged in. Run `claude`…'); } });
    const pi = fakeAdapter({ models: [] });
    const { events, results } = await run(['codex', 'claude', 'pi'], { codex, claude, pi });

    const byId = Object.fromEntries(results.map((r) => [r.id, r]));
    expect(byId.codex).toMatchObject({ status: 'ready', models: 4, sampleModels: ['gpt-6-luna', 'gpt-6-sol', 'gpt-6-astra'], version: '1.2.3' });
    expect(byId.claude).toMatchObject({ status: 'needs_login', hint: expect.stringContaining('claude') });
    expect(byId.pi).toMatchObject({ status: 'needs_login', hint: expect.stringContaining('/login') });
    expect(byId.copilot).toMatchObject({ status: 'not_installed', installUrl: expect.stringContaining('github.com') });

    expect(events.filter((e) => e.event === 'checking')).toHaveLength(4);
    expect(events.at(-1)).toEqual({ event: 'done', ready: ['codex'] });
    // Every started adapter is stopped again: the check leaves nothing running.
    expect(codex.stopped && claude.stopped && pi.stopped).toBe(true);
  });

  it('never creates an adapter for an agent that is not installed', async () => {
    const { deps } = await run([], {});
    expect(deps.createAdapter).not.toHaveBeenCalled();
  });

  it('reports a hung agent as an error instead of blocking setup', async () => {
    const stuck = fakeAdapter({ start: () => new Promise<void>(() => {}) });
    const { results } = await run(['copilot'], { copilot: stuck }, 20);
    expect(results.find((r) => r.id === 'copilot')).toMatchObject({ status: 'error', detail: expect.stringContaining('timed out') });
    expect(stuck.stopped).toBe(true);
  });

  it('K-346: an agent whose stop never returns still lets `kraki agents --json` finish', async () => {
    const stuck = fakeAdapter({ start: () => new Promise<void>(() => {}) });
    (stuck as unknown as { stop: () => Promise<void> }).stop = () => new Promise<void>(() => {});
    const { results, events } = await run(['copilot'], { copilot: stuck }, 20);
    expect(results.find((r) => r.id === 'copilot')).toMatchObject({ status: 'error' });
    expect(events.at(-1)).toMatchObject({ event: 'done' });
  });

  it('reports an agent that cannot even be launched as an error, not as signed out', async () => {
    const pi = fakeAdapter({ models: [], listError: 'spawn EINVAL' });
    const { results } = await run(['pi'], { pi });
    expect(results.find((r) => r.id === 'pi')).toMatchObject({ status: 'error', detail: 'spawn EINVAL' });
  });

  it('K-132: a signed-out Pi (empty model list, retried in the background) still reads as needs_login, not "didn\'t start"', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kraki-agents-check-pi-'));
    vi.stubEnv('PI_CODING_AGENT_DIR', dir);
    const cli = join(dir, 'pi');
    writeFileSync(cli, `#!/usr/bin/env node
      if (process.argv.includes('--list-models')) console.log('No models available. Use /login or set an API key environment variable.');
    `, 'utf8');
    chmodSync(cli, 0o755);
    try {
      const pi = new PiAdapter({ cliPath: cli, modelListRetryDelaysMs: [60_000] });
      const { results } = await run(['pi'], { pi: pi as unknown as ReturnType<typeof fakeAdapter> }, 10_000);
      expect(results.find((r) => r.id === 'pi')).toMatchObject({ status: 'needs_login', hint: expect.stringContaining('/login') });
    } finally {
      vi.unstubAllEnvs();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

import { piHasShellOnWindows } from '../windows-shell.js';

describe('Pi on Windows needs a bash', () => {
  const deps = (o: Partial<Parameters<typeof piHasShellOnWindows>[0]>) => ({
    env: { ProgramFiles: 'C:\\Program Files' }, exists: () => false, piSettings: () => undefined, whereBash: () => [], ...o,
  });
  it('finds Git Bash, a configured shellPath, or bash on PATH', () => {
    expect(piHasShellOnWindows(deps({}))).toBe(false);
    expect(piHasShellOnWindows(deps({ exists: (p) => p === 'C:\\Program Files\\Git\\bin\\bash.exe' }))).toBe(true);
    expect(piHasShellOnWindows(deps({ piSettings: () => '{"shellPath":"D:/msys/bash.exe"}', exists: (p) => p === 'D:/msys/bash.exe' }))).toBe(true);
    expect(piHasShellOnWindows(deps({ whereBash: () => ['C:\\cygwin\\bin\\bash.exe'], exists: (p) => p.startsWith('C:\\cygwin') }))).toBe(true);
  });
});

import { checkAgent } from '../agents-check.js';
import { SETUP_AGENTS } from '../checks.js';

describe('kraki agents on Windows without bash', () => {
  it('reports Pi as needing Git for Windows instead of ready', async () => {
    const pi = SETUP_AGENTS.find((a) => a.id === 'pi')!;
    const createAdapter = vi.fn();
    const r = await checkAgent(pi, {
      checkCli: () => ({ found: true, version: '1.5.2' }), createAdapter, timeoutMs: 1000,
      platform: 'win32', piHasShell: () => false,
    });
    expect(r).toMatchObject({ status: 'error', detail: 'no_bash', hint: expect.stringContaining('Git for Windows') });
    expect(createAdapter).not.toHaveBeenCalled();
  });
});

import { checkAgentCli, resolveOnPath } from '../checks.js';

describe('a broken agent install (K-128)', () => {
  it('checkAgentCli tells "installed but --version fails" apart from "not installed"', async () => {
    if (process.platform === 'win32') return;
    const { mkdtempSync, writeFileSync, chmodSync } = await import('node:fs');
    const { join } = await import('node:path');
    const { tmpdir } = await import('node:os');
    const bin = mkdtempSync(join(tmpdir(), 'kraki-broken-agent-'));
    const script = join(bin, 'kraki-broken-agent');
    writeFileSync(script, '#!/bin/sh\necho "Error: Cannot find module \'/usr/lib/node_modules/agent/cli.js\'" >&2\nexit 1\n');
    chmodSync(script, 0o755);
    const path = process.env.PATH;
    process.env.PATH = `${bin}:${path}`;
    try {
      const broken = checkAgentCli('kraki-broken-agent');
      expect(broken).toMatchObject({ found: true, error: expect.stringContaining('Cannot find module') });
      expect(checkAgentCli('kraki-no-such-agent-k128')).toEqual({ found: false });
    } finally {
      process.env.PATH = path;
    }
  });

  it('an agent on PATH whose interpreter is missing (exit 127, e.g. no node for #!/usr/bin/env node) is broken, not missing', async () => {
    if (process.platform === 'win32') return;
    const { mkdtempSync, writeFileSync, chmodSync } = await import('node:fs');
    const { join } = await import('node:path');
    const { tmpdir } = await import('node:os');
    const bin = mkdtempSync(join(tmpdir(), 'kraki-no-interp-agent-'));
    const script = join(bin, 'kraki-no-interp-agent');
    writeFileSync(script, '#!/nonexistent/interp\n');
    chmodSync(script, 0o755);
    const path = process.env.PATH;
    process.env.PATH = `${bin}:${path}`;
    try {
      expect(resolveOnPath('kraki-no-interp-agent')).toBe(script);
      expect(checkAgentCli('kraki-no-interp-agent')).toMatchObject({ found: true, error: expect.any(String) });
    } finally {
      process.env.PATH = path;
    }
  });

  it('a missing agent on non-English Windows (status 1, translated cmd.exe text) is "not installed"', () => {
    const notFound = Object.assign(new Error('Command failed: claude --version'), {
      status: 1, stderr: "'claude' 不是内部或外部命令，也不是可运行的程序\r\n或批处理文件。\r\n",
    });
    const deps = {
      runVersion: () => { throw notFound; },
      resolveOnPath: () => null,
      findBundled: () => undefined,
    };
    expect(checkAgentCli('claude', deps)).toEqual({ found: false });
    // The same failure for a CLI that is on PATH is a broken install.
    expect(checkAgentCli('claude', { ...deps, resolveOnPath: () => 'C:\\npm\\claude.cmd' }))
      .toMatchObject({ found: true, error: expect.stringContaining('claude') });
  });

  it('resolveOnPath finds Windows shims through PATHEXT and ignores files without one', async () => {
    const { mkdtempSync, writeFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    const { tmpdir } = await import('node:os');
    const dir = mkdtempSync(join(tmpdir(), 'kraki-pathext-'));
    writeFileSync(join(dir, 'codex.CMD'), '@echo off\r\n');
    writeFileSync(join(dir, 'pi'), '');
    const env = { Path: `C:\\nowhere;${dir}`, PATHEXT: '.COM;.EXE;.BAT;.CMD' };
    expect(resolveOnPath('codex', env, 'win32')).toBe(join(dir, 'codex.CMD'));
    expect(resolveOnPath('pi', env, 'win32')).toBeNull();
    expect(resolveOnPath('claude', env, 'win32')).toBeNull();
  });

  it('reports an installed agent whose CLI does not run as an error, not as "not installed"', async () => {
    const claude = SETUP_AGENTS.find((a) => a.id === 'claude')!;
    const createAdapter = vi.fn();
    const r = await checkAgent(claude, {
      checkCli: () => ({ found: true, error: "Error: Cannot find module 'cli.js'" }), createAdapter, timeoutMs: 1000,
    });
    expect(r).toMatchObject({ status: 'error', detail: expect.stringContaining('Cannot find module'), hint: expect.stringContaining('installed but') });
    expect(r.status).not.toBe('not_installed');
    expect(createAdapter).not.toHaveBeenCalled();
  });
});

import { runAgentsCheckChild } from '../agents-check.js';

describe('the agents check child times out for real (K-346)', () => {
  it('finishes when the child ignores SIGTERM and a grandchild keeps its stdout open', async () => {
    if (process.platform === 'win32') return;
    // The child ignores SIGTERM and leaves a grandchild holding the stdout
    // pipe: 'close' never fires on its own.
    const { mkdtempSync, readFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    const { tmpdir } = await import('node:os');
    const pidFile = join(mkdtempSync(join(tmpdir(), 'kraki-k346-')), 'grandchild.pid');
    const script = [
      "process.on('SIGTERM', () => {});",
      "const g = require('node:child_process').spawn('sleep', ['30'], { stdio: ['ignore', 'inherit', 'ignore'] }); g.unref();",
      `require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(g.pid));`,
      'setInterval(() => {}, 1000);',
    ].join(' ');
    const started = Date.now();
    const results = await runAgentsCheckChild(() => {}, 300, {
      killGraceMs: 200,
      command: { file: process.execPath, args: ['-e', script] },
    });
    // Generous on a loaded CI runner: without the fix this hangs for good.
    expect(Date.now() - started).toBeLessThan(8_000);
    expect(results).toHaveLength(SETUP_AGENTS.length);
    expect(results.every((r) => r.status === 'error')).toBe(true);
    // The agent CLI the child started is killed with it, not left running.
    // Process-group kills are asynchronous: give a busy runner up to 5 s.
    const grandchild = Number(readFileSync(pidFile, 'utf8'));
    const alive = () => { try { process.kill(grandchild, 0); return true; } catch { return false; } };
    for (let i = 0; i < 100 && alive(); i++) await new Promise((r) => setTimeout(r, 50));
    const leftRunning = alive();
    if (leftRunning) process.kill(grandchild, 'SIGKILL');
    expect(leftRunning).toBe(false);
  }, 20_000);
});

import { isOlderVersion } from '../checks.js';

describe('tested minimum agent versions', () => {
  it('compares semver and never warns on unparseable versions', () => {
    expect(isOlderVersion('0.84.1', '0.86.0')).toBe(true);
    expect(isOlderVersion('0.86.0', '0.86.0')).toBe(false);
    expect(isOlderVersion('1.5.2', '0.86.0')).toBe(false);
    expect(isOlderVersion('2.0.13', '2.1.44')).toBe(true);
    expect(isOlderVersion(undefined, '2.1.44')).toBe(false);
    expect(isOlderVersion('dev-build', '2.1.44')).toBe(false);
    expect(isOlderVersion('1.0.0', undefined)).toBe(false);
  });

  it('reports minVersion for an old but working agent and still marks it ready', async () => {
    const pi = SETUP_AGENTS.find((a) => a.id === 'pi')!;
    const adapter = { start: vi.fn().mockResolvedValue(undefined), stop: vi.fn().mockResolvedValue(undefined), listModelDetails: vi.fn().mockResolvedValue([{ id: 'm' }]) };
    const r = await checkAgent(pi, { checkCli: () => ({ found: true, version: '0.84.1' }), createAdapter: async () => adapter as never, timeoutMs: 1000, platform: 'darwin' });
    expect(r).toMatchObject({ status: 'ready', version: '0.84.1', minVersion: '0.86.0' });
  });

  it('omits minVersion for a tested version', async () => {
    const pi = SETUP_AGENTS.find((a) => a.id === 'pi')!;
    const adapter = { start: vi.fn().mockResolvedValue(undefined), stop: vi.fn().mockResolvedValue(undefined), listModelDetails: vi.fn().mockResolvedValue([{ id: 'm' }]) };
    const r = await checkAgent(pi, { checkCli: () => ({ found: true, version: '1.5.2' }), createAdapter: async () => adapter as never, timeoutMs: 1000, platform: 'darwin' });
    expect(r.minVersion).toBeUndefined();
  });
});

describe('minVersion on not_installed', () => {
  it('is never set when the adapter cannot be created', async () => {
    const pi = SETUP_AGENTS.find((a) => a.id === 'pi')!;
    const r = await checkAgent(pi, { checkCli: () => ({ found: true, version: '0.80.0' }), createAdapter: async () => null, timeoutMs: 1000, platform: 'darwin' });
    expect(r.status).toBe('not_installed');
    expect(r.minVersion).toBeUndefined();
  });
});

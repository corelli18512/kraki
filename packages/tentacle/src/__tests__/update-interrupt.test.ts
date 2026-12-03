/**
 * QA f3 #5 review: spinners exit 130 on Ctrl-C, and `kraki update` shows one
 * while it stops the daemon and installs. Ctrl-C there ended the CLI with the
 * daemon stopped: the computer stayed offline. Inside that step Ctrl-C is
 * held; the update finishes (or fails and starts the old daemon again), then
 * the CLI exits 130.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const h = vi.hoisted(() => ({
  running: true,
  order: [] as string[],
  execSync: vi.fn(),
  onStop: () => {},
}));

vi.mock('node:https', async () => {
  const actual = await vi.importActual<typeof import('node:https')>('node:https');
  const { PassThrough } = await vi.importActual<typeof import('node:stream')>('node:stream');
  return {
    ...actual,
    // Every GitHub request: the latest formal CLI release is 9.9.9.
    request: (_url: URL, _options: unknown, callback: (res: unknown) => void) => {
      const req = {
        on: () => req, setTimeout: () => req, destroy: () => {},
        end: () => {
          const res = Object.assign(new PassThrough(), { statusCode: 200, headers: {} });
          callback(res);
          res.end(JSON.stringify({ tag_name: 'v9.9.9', assets: [{ name: 'kraki-cli-linux-x64', browser_download_url: 'https://example.com/x' }] }));
        },
      };
      return req;
    },
  };
});
vi.mock('node:child_process', async () => ({
  ...(await vi.importActual<typeof import('node:child_process')>('node:child_process')),
  execSync: h.execSync,
}));
vi.mock('../checks.js', async () => ({
  ...(await vi.importActual<typeof import('../checks.js')>('../checks.js')),
  probeFda: async () => 'granted',
}));
vi.mock('../daemon.js', () => ({
  isDaemonRunning: () => h.running,
  stopDaemon: () => { h.order.push('stop'); h.onStop(); h.running = false; return true; },
  startDaemon: async () => { h.order.push('start'); h.running = true; return 4242; },
}));
vi.mock('../config.js', async () => ({
  ...(await vi.importActual<typeof import('../config.js')>('../config.js')),
  loadConfig: () => ({ relay: 'wss://relay.example', device: { name: 'test', id: 'dev' } }),
}));

import { performUpdate } from '../update.js';

describe('kraki update: Ctrl-C while the daemon is stopped (QA f3 #5 review)', () => {
  let home: string, argv1: string | undefined;
  let exit: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'kraki-update-int-'));
    vi.stubEnv('KRAKI_HOME', home);
    for (const key of ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy']) vi.stubEnv(key, undefined);
    argv1 = process.argv[1];
    process.argv[1] = join(home, 'lib/node_modules/@kraki/tentacle/dist/cli.js'); // an npm install
    h.running = true; h.order = []; h.onStop = () => {};
    h.execSync.mockReset().mockImplementation(() => { h.order.push('npm install'); return ''; });
    exit = vi.spyOn(process, 'exit').mockImplementation(((code: number) => { h.order.push(`exit ${code}`); }) as never);
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });
  afterEach(() => {
    process.argv[1] = argv1!;
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });

  it('Ctrl-C while stopping the daemon: the update finishes and the daemon runs again before the CLI exits 130', async () => {
    const sigintBefore = process.listenerCount('SIGINT');
    h.onStop = () => { process.emit('SIGINT'); };
    await performUpdate('1.0.0');
    expect(h.order).toEqual(['stop', 'npm install', 'start', 'exit 130']);
    expect(h.running).toBe(true);
    expect(process.listenerCount('SIGINT')).toBe(sigintBefore);
  });

  it('Ctrl-C kills npm install: the old daemon is started again before the CLI exits 130', async () => {
    h.execSync.mockImplementation(() => {
      h.order.push('npm install');
      // The terminal sends SIGINT to npm too: it dies, and so does the install.
      process.emit('SIGINT');
      throw Object.assign(new Error('npm killed'), { stderr: 'npm error signal SIGINT' });
    });
    await expect(performUpdate('1.0.0')).rejects.toThrow();
    expect(h.order).toEqual(['stop', 'npm install', 'start', 'exit 130']);
    expect(h.running).toBe(true);
  });

  it('without Ctrl-C nothing exits', async () => {
    await performUpdate('1.0.0');
    expect(h.order).toEqual(['stop', 'npm install', 'start']);
    expect(exit).not.toHaveBeenCalled();
  });
});

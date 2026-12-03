import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { queryPiCatalog, PiAdapter, runPiListModels, type PiListModelsError } from '../adapters/pi.js';
import { getDefaultModel, ensureRawModelsSync } from '../adapters/pi-models.js';

const tempDirs: string[] = [];
let agentDir: string;
beforeEach(() => {
  agentDir = mkdtempSync(join(tmpdir(), 'kraki-pi-settings-'));
  tempDirs.push(agentDir);
  vi.stubEnv('PI_CODING_AGENT_DIR', agentDir);
});

function fakePi(source: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'kraki-pi-catalog-'));
  tempDirs.push(dir);
  const path = join(dir, 'pi');
  writeFileSync(path, `#!/usr/bin/env node\n${source}\n`, 'utf8');
  chmodSync(path, 0o755);
  return path;
}

afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('queryPiCatalog — throwaway RPC lifecycle', () => {
  it('sends get_available_models and returns the catalog', async () => {
    const cli = fakePi(`
      process.stdin.once('data', chunk => {
        const command = JSON.parse(String(chunk));
        if (command.type !== 'get_available_models') process.exit(2);
        console.log(JSON.stringify({
          id: command.id,
          type: 'response',
          command: 'get_available_models',
          success: true,
          data: { models: [{ id: 'opus', provider: 'anthropic', reasoning: true, thinkingLevelMap: { max: 'max' } }] },
        }));
      });
    `);

    await expect(queryPiCatalog(cli, 2000)).resolves.toEqual([
      { id: 'opus', provider: 'anthropic', reasoning: true, thinkingLevelMap: { max: 'max' } },
    ]);
  });

  it('preserves Unicode separators inside a valid catalog JSON record', async () => {
    const model = { id: 'model', provider: 'test', name: 'line\u2028paragraph\u2029end' };
    const cli = fakePi(`
      process.stdin.once('data', chunk => {
        const command = JSON.parse(String(chunk));
        console.log(JSON.stringify({ id: command.id, type: 'response', command: 'get_available_models', success: true, data: { models: [${JSON.stringify(model)}] } }));
      });
    `);
    await expect(queryPiCatalog(cli, 2000)).resolves.toEqual([model]);
  });

  it('rejects an explicit RPC error instead of treating it as an empty catalog', async () => {
    const cli = fakePi(`
      process.stdin.once('data', chunk => {
        const command = JSON.parse(String(chunk));
        console.log(JSON.stringify({ id: command.id, type: 'response', command: 'get_available_models', success: false, error: 'catalog unavailable' }));
      });
    `);

    await expect(queryPiCatalog(cli, 2000)).rejects.toThrow('catalog unavailable');
  });

  it('rejects when pi exits before answering and includes stderr', async () => {
    const cli = fakePi(`
      console.error('provider init failed');
      process.exit(7);
    `);

    await expect(queryPiCatalog(cli, 2000)).rejects.toThrow(/pi exited before answering: provider init failed/);
  });

  it('retries after a transient catalog failure instead of caching fallback forever', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'kraki-pi-catalog-retry-'));
    tempDirs.push(dir);
    const marker = join(dir, 'attempted');
    const cli = join(dir, 'pi');
    writeFileSync(cli, `#!/usr/bin/env node
      const fs = require('node:fs');
      const marker = ${JSON.stringify(marker)};
      if (process.argv.includes('--list-models')) {
        console.log('provider   model   context   max-out   thinking   images');
        console.log('anthropic  opus    200K      32K       yes        no');
      } else {
        process.stdin.once('data', chunk => {
          const command = JSON.parse(String(chunk));
          if (!fs.existsSync(marker)) {
            fs.writeFileSync(marker, '1');
            console.log(JSON.stringify({ id: command.id, type: 'response', command: 'get_available_models', success: false, error: 'temporary failure' }));
          } else {
            console.log(JSON.stringify({ id: command.id, type: 'response', command: 'get_available_models', success: true, data: { models: [{ id: 'opus', provider: 'anthropic', reasoning: true, thinkingLevelMap: { xhigh: 'xhigh', max: 'max' } }] } }));
          }
        });
      }
    `, 'utf8');
    chmodSync(cli, 0o755);
    const adapter = new PiAdapter({ cliPath: cli });

    const first = await adapter.listModelDetails();
    expect(first[0]?.supportedReasoningEfforts).toEqual(['high', 'xhigh']);

    const second = await adapter.listModelDetails();
    expect(second[0]?.supportedReasoningEfforts).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
  });

  it('scopes both capability lists, rereads settings over a cached catalog, and chooses a scoped default', async () => {
    const catalog = [
      { provider: 'proxy', id: 'gpt-6-sol' },
      { provider: 'openai-codex', id: 'gpt-6-astra' },
      { provider: 'openai-codex', id: 'gpt-6-sol' },
      { provider: 'deepseek', id: 'deepseek-flash' },
      { provider: 'deepseek', id: 'deepseek-v4-pro' },
    ];
    const cli = fakePi(`
      const models = ${JSON.stringify(catalog)};
      if (process.argv.includes('--list-models')) {
        const row = cols => cols.map(c => c.padEnd(24)).join('');
        console.log(row(['provider', 'model', 'context', 'max-out', 'thinking', 'images']));
        for (const m of models) console.log(row([m.provider, m.id, '200K', '32K', 'yes', 'no']));
      } else {
        process.stdin.once('data', chunk => {
          const c = JSON.parse(String(chunk));
          console.log(JSON.stringify({ id: c.id, type: 'response', command: c.type, success: true, data: { models } }));
        });
      }
    `);
    const settings = join(agentDir, 'settings.json');
    const scope = ['openai-codex/gpt-6-astra', 'openai-codex/gpt-6-sol', 'deepseek/deepseek-flash'];
    writeFileSync(settings, JSON.stringify({ enabledModels: scope }));
    const adapter = new PiAdapter({ cliPath: cli });
    const defaultModel = () => getDefaultModel(adapter);
    expect(await adapter.listModels()).toEqual(scope);
    expect((await adapter.listModelDetails()).map(m => m.id)).toEqual(scope);
    expect(defaultModel()).toBe(scope[0]);

    writeFileSync(settings, JSON.stringify({ enabledModels: [scope[2]] }));
    expect(await adapter.listModels()).toEqual([scope[2]]);
    expect((await adapter.listModelDetails()).map(m => m.id)).toEqual([scope[2]]);
    expect(defaultModel()).toBe(scope[2]);
    writeFileSync(settings, '{');
    expect(await adapter.listModels()).toEqual([scope[2]]); // retain last valid preference

    writeFileSync(settings, JSON.stringify({ enabledModels: ['missing/*'] }));
    expect(await adapter.listModels()).toEqual([]);
    expect(defaultModel).toThrow('No Pi models match');
    writeFileSync(settings, '{}');
    expect(await adapter.listModels()).toHaveLength(5);
    expect(defaultModel()).toBe('deepseek/deepseek-v4-pro'); // legacy unscoped default
    writeFileSync(settings, '{');
    expect(await new PiAdapter({ cliPath: cli }).listModels()).toEqual([]);
  });

  it('times out and terminates a non-responsive child', async () => {
    const cli = fakePi(`
      process.stdin.resume();
      setInterval(() => {}, 1000);
    `);
    const started = Date.now();

    await expect(queryPiCatalog(cli, 80)).rejects.toThrow('pi catalog query timed out');
    expect(Date.now() - started).toBeLessThan(1500);
  });
});

describe('pi --list-models recovery', () => {
  const header = "console.log('provider   model   context   max-out   thinking   images');";
  const row = "console.log('anthropic  opus    200K      32K       yes        no');";
  // RPC catalog answers so listModelDetails does not wait on it.
  const rpc = `process.stdin.once('data', c => { const m = JSON.parse(String(c)); console.log(JSON.stringify({ id: m.id, type: 'response', command: m.type, success: true, data: { models: [] } })); });`;

  function countingPi(listModels: string): { cli: string; count: () => number } {
    const dir = mkdtempSync(join(tmpdir(), 'kraki-pi-list-'));
    tempDirs.push(dir);
    const log = join(dir, 'calls');
    const cli = join(dir, 'pi');
    writeFileSync(cli, `#!/usr/bin/env node
      const fs = require('node:fs');
      const log = ${JSON.stringify(log)};
      if (process.argv.includes('--list-models')) {
        fs.appendFileSync(log, 'x');
        const call = fs.readFileSync(log, 'utf8').length;
        ${listModels}
      } else { ${rpc} }
    `, 'utf8');
    chmodSync(cli, 0o755);
    return { cli, count: () => { try { return readFileSync(log, 'utf8').length; } catch { return 0; } } };
  }
  const until = async (pred: () => boolean, ms = 5000) => {
    const end = Date.now() + ms;
    while (!pred()) {
      if (Date.now() > end) throw new Error('condition not reached');
      await new Promise(r => setTimeout(r, 20));
    }
  };

  it('does not cache a timed-out list; retries in the background and announces recovery', async () => {
    const { cli, count } = countingPi(`
      if (call === 1) { console.error('loading providers…'); setTimeout(() => {}, 60_000); }
      else { ${header} ${row} }
    `);
    const adapter = new PiAdapter({ cliPath: cli, modelListTimeoutMs: 300, modelListRetryDelaysMs: [50] });
    let changed = 0;
    adapter.onCapabilitiesChanged = () => { changed++; };

    expect(await adapter.listModels()).toEqual([]);
    await until(() => changed === 1);
    expect(count()).toBe(2);
    expect(await adapter.listModels()).toEqual(['anthropic/opus']);
    expect((await adapter.listModelDetails()).map(m => m.id)).toEqual(['anthropic/opus']);
    expect(count()).toBe(2); // success is cached
    await adapter.stop();
  });

  it('K-132: an empty list (Pi signed out) is not cached; models appear after sign-in without a restart', async () => {
    const { cli, count } = countingPi(`
      if (call === 1) console.log('No models available. Use /login or set an API key environment variable.');
      else { ${header} ${row} }
    `);
    const adapter = new PiAdapter({ cliPath: cli, modelListRetryDelaysMs: [50] });
    let changed = 0;
    adapter.onCapabilitiesChanged = () => { changed++; };

    expect(await adapter.listModels()).toEqual([]);
    // Retried, but not reported as a start failure (kraki agents: needs_login).
    expect(adapter.modelListError()).toBeUndefined();
    await until(() => changed === 1);
    expect(count()).toBe(2);
    expect(await adapter.listModels()).toEqual(['anthropic/opus']);
    await adapter.stop();
  });

  it('fetches the model list and the thinking-level catalog concurrently (log audit: slow startup)', async () => {
    // --list-models only answers once the catalog query process is running:
    // fetched one after the other, the list would time out.
    const dir = mkdtempSync(join(tmpdir(), 'kraki-pi-parallel-'));
    tempDirs.push(dir);
    const marker = join(dir, 'rpc-started');
    const cli = join(dir, 'pi');
    writeFileSync(cli, `#!/usr/bin/env node
      const fs = require('node:fs');
      const marker = ${JSON.stringify(marker)};
      if (process.argv.includes('--list-models')) {
        const poll = setInterval(() => {
          if (!fs.existsSync(marker)) return;
          clearInterval(poll);
          ${header} ${row}
        }, 10);
      } else { fs.writeFileSync(marker, '1'); ${rpc} }
    `, 'utf8');
    chmodSync(cli, 0o755);
    const adapter = new PiAdapter({ cliPath: cli, modelListTimeoutMs: 3000, modelListRetryDelaysMs: [60_000] });
    expect((await adapter.listModelDetails()).map(m => m.id)).toEqual(['anthropic/opus']);
    await adapter.stop();
  });

  it('shares one pi process between concurrent capability requests', async () => {
    const { cli, count } = countingPi(`setTimeout(() => { ${header} ${row} }, 150);`);
    const adapter = new PiAdapter({ cliPath: cli });
    const [a, b, c] = await Promise.all([adapter.listModels(), adapter.listModels(), adapter.listModelDetails()]);
    expect(a).toEqual(['anthropic/opus']);
    expect(b).toEqual(a);
    expect(c.map(m => m.id)).toEqual(a);
    expect(count()).toBe(1);
    await adapter.stop();
  });

  it('keeps retrying with backoff while pi keeps failing, and stops retrying on stop()', async () => {
    const { cli, count } = countingPi(`console.error('no auth'); process.exit(3);`);
    const adapter = new PiAdapter({ cliPath: cli, modelListRetryDelaysMs: [30, 30] });
    let changed = 0;
    adapter.onCapabilitiesChanged = () => { changed++; };
    expect(await adapter.listModels()).toEqual([]);
    await until(() => count() >= 3);
    await adapter.stop();
    await new Promise(r => setTimeout(r, 200));
    const after = count();
    await new Promise(r => setTimeout(r, 200));
    expect(count()).toBe(after);
    expect(changed).toBe(0);
  });
});

// QA p4 F5: Pi from the old `@mariozechner/pi-coding-agent` package (0.73)
// prints `--list-models` to stderr; Kraki read stdout only and called a
// working Pi "not signed in".
describe('Pi that lists its models on stderr', () => {
  const oldPi = () => fakePi(`
    if (process.argv.includes('--list-models')) {
      console.error('Warning: this package is deprecated');
      console.error('provider  model        context  max-out  thinking  images');
      console.error('ollama    gpt-oss:20b  128K     16.4K    yes       no    ');
    } else {
      process.stdin.once('data', chunk => {
        const c = JSON.parse(String(chunk));
        console.log(JSON.stringify({ id: c.id, type: 'response', command: c.type, success: true, data: { models: [{ id: 'gpt-oss:20b', provider: 'ollama', reasoning: true }] } }));
      });
    }
  `);

  it('lists them', async () => {
    const adapter = new PiAdapter({ cliPath: oldPi() });
    expect(await adapter.listModels()).toEqual(['ollama/gpt-oss:20b']);
    expect(adapter.modelListError()).toBeUndefined();
  });

  it('lists them on the blocking session-spawn path too', () => {
    const adapter = new PiAdapter({ cliPath: oldPi() });
    ensureRawModelsSync(adapter);
    expect(adapter.cachedModels).toEqual([{ provider: 'ollama', model: 'gpt-oss:20b', contextWindow: 128_000, reasoning: true }]);
  });
});

describe('runPiListModels diagnostics', () => {
  it('reports a timeout with the output pi produced before it was killed', async () => {
    const cli = fakePi(`console.log('partial'); console.error('waiting for auth.json lock'); setTimeout(() => {}, 60_000);`);
    const started = Date.now();
    const err = await runPiListModels(cli, 1500).catch(e => e as PiListModelsError);
    expect(err).toBeInstanceOf(Error);
    expect(err.timedOut).toBe(true);
    expect(err.stdoutTail).toBe('partial');
    expect(err.stderrTail).toBe('waiting for auth.json lock');
    expect(Date.now() - started).toBeLessThan(4000);
  });

  it('reports a non-zero exit with stderr', async () => {
    const cli = fakePi(`console.error('models.json invalid'); process.exit(4);`);
    const err = await runPiListModels(cli, 2000).catch(e => e as PiListModelsError);
    expect(err.exitCode).toBe(4);
    expect(err.timedOut).toBeUndefined();
    expect(err.stderrTail).toBe('models.json invalid');
  });
});

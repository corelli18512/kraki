/**
 * p5p8 F1: a Copilot CLI that speaks a protocol the Copilot SDK in Kraki does
 * not ("SDK protocol version mismatch: …") was reported as "didn't start. Run
 * it once in a terminal", although it ran fine in a terminal. The check must
 * say which side is out of date and what to update.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { checkAgent } from '../agents-check.js';
import { SETUP_AGENTS } from '../checks.js';
import { printAgentsCheck, setupDeps } from '../setup.js';

const copilot = SETUP_AGENTS.find((a) => a.id === 'copilot')!;

// The SDK's own wording (@microsoft/copilot-sdk client.js verifyProtocolVersion).
const TOO_NEW = 'SDK protocol version mismatch: SDK supports versions 4-4, but server reports version 5. Please update your SDK or server to ensure compatibility.';
const TOO_OLD = 'SDK protocol version mismatch: SDK supports versions 4-4, but server reports version 3. Please update your SDK or server to ensure compatibility.';
const SILENT = 'SDK protocol version mismatch: SDK supports versions 4-4, but server does not report a protocol version. Please update your server to ensure compatibility.';

function check(startError: string, version = '1.0.130') {
  const adapter = { start: vi.fn().mockRejectedValue(new Error(startError)), stop: vi.fn().mockResolvedValue(undefined), listModelDetails: vi.fn() };
  return checkAgent(copilot, { checkCli: () => ({ found: true, version }), createAdapter: async () => adapter as never, timeoutMs: 1000 });
}

describe('kraki agents: Copilot CLI on another protocol than Kraki', () => {
  it('a newer Copilot CLI asks to update Kraki, not to run Copilot in a terminal', async () => {
    const r = await check(TOO_NEW);
    expect(r).toMatchObject({ status: 'error', version: '1.0.130', detail: TOO_NEW });
    expect(r.hint).toBe('GitHub Copilot CLI 1.0.130 is newer than this version of Kraki supports. Update Kraki, then check again.');
  });

  it('an older Copilot CLI asks to update Copilot', async () => {
    const r = await check(TOO_OLD, '1.0.112');
    expect(r).toMatchObject({ status: 'error', version: '1.0.112', detail: TOO_OLD });
    expect(r.hint).toBe('GitHub Copilot CLI 1.0.112 is older than this version of Kraki supports. Run `copilot update` in Terminal, then check again.');
  });

  it('a Copilot CLI too old to report a protocol version is older', async () => {
    const r = await check(SILENT, '0.0.400');
    expect(r.hint).toContain('is older than this version of Kraki supports');
  });

  it('other start failures keep the generic hint', async () => {
    const r = await check('spawn EACCES');
    expect(r.hint).toBe("GitHub Copilot CLI didn't start. Run it once in a terminal to check it works.");
  });
});

describe('kraki agents (CLI output)', () => {
  const original = { ...setupDeps };
  afterEach(() => { Object.assign(setupDeps, original); vi.restoreAllMocks(); });

  it('labels a protocol mismatch instead of "didn\'t start"', async () => {
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => { lines.push(args.join(' ')); });
    setupDeps.githubLoginOnlyFromEnv = () => false;
    setupDeps.checkAgents = async () => [
      { id: 'copilot', name: copilot.name, installUrl: copilot.installUrl, models: 0, sampleModels: [], version: '1.0.130', status: 'error', detail: TOO_NEW, hint: 'GitHub Copilot CLI 1.0.130 is newer than this version of Kraki supports. Update Kraki, then check again.' },
    ];
    await printAgentsCheck();
    const row = lines.map((l) => l.replace(/\u001b\[[0-9;]*m/g, '')).find((l) => l.includes('GitHub Copilot CLI'));
    expect(row).toContain('needs a newer Kraki');
    expect(row).toContain('Update Kraki');
    expect(row).not.toContain("didn't start");
  });
});

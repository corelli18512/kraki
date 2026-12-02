/**
 * QA f1 #1: Claude Code pointed at a company endpoint (settings.json env
 * ANTHROPIC_BASE_URL + ANTHROPIC_MODEL=gpt-oss:20b) works in the terminal, but
 * Kraki's preselected "Default (recommended)" ran claude-opus-5-5: Kraki sent
 * the `default` alias, which Claude Code reads as "the account's recommended
 * model" and which drops the user's ANTHROPIC_MODEL. Kraki must relay the
 * user's own configuration: the default choice passes no model at all.
 * The SDK is a mock; settings files are fixtures in a temp HOME.
 */
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ClaudeAdapter } from '../adapters/claude.js';

const sdk = vi.hoisted(() => ({ query: vi.fn() }));
vi.mock('@anthropic-ai/claude-agent-sdk', () => ({ query: sdk.query }));

/** What Claude Code 2.1.334 reports from supportedModels() (QA f1). */
const CLAUDE_CATALOG = [
  { value: 'default', displayName: 'Default (recommended)', description: '', supportsEffort: true, supportedEffortLevels: ['low', 'medium', 'high'] },
  { value: 'opus', displayName: 'Opus', description: '' },
  { value: 'fable', displayName: 'Fable', description: '' },
  { value: 'sonnet', displayName: 'Sonnet', description: '' },
  { value: 'haiku', displayName: 'Haiku', description: '' },
];

let root: string, saved: Record<string, string | undefined>, claude: ClaudeAdapter;
let setModel: ReturnType<typeof vi.fn>;

function userSettings(settings: Record<string, unknown>): void {
  mkdirSync(join(root, '.claude'), { recursive: true });
  writeFileSync(join(root, '.claude/settings.json'), JSON.stringify(settings));
}
function lastOptions(): Record<string, unknown> {
  return sdk.query.mock.calls.at(-1)![0].options;
}
async function startSession(model: string, cwd = root): Promise<void> {
  await claude.createSession({ sessionId: 's', cwd, model });
  await claude.sendMessage('s', 'hello');
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'kraki-claude-model-')); saved = {};
  for (const key of Object.keys(process.env)) {
    if (/^(ANTHROPIC_|CLAUDE_)/.test(key)) { saved[key] = process.env[key]; delete process.env[key]; }
  }
  for (const [key, value] of Object.entries({ HOME: root, KRAKI_HOME: join(root, 'kraki') })) {
    saved[key] = process.env[key]; process.env[key] = value; mkdirSync(value, { recursive: true });
  }
  claude = new ClaudeAdapter();
  setModel = vi.fn(async () => {});
  sdk.query.mockReset().mockImplementation(() => ({
    supportedModels: async () => CLAUDE_CATALOG,
    setModel,
    [Symbol.asyncIterator]: async function* () { await new Promise(() => {}); },
  }));
});

afterEach(async () => {
  await claude.stop();
  for (const key of Object.keys(process.env)) if (/^(ANTHROPIC_|CLAUDE_)/.test(key)) delete process.env[key];
  for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  rmSync(root, { recursive: true, force: true });
});

describe('Claude model choice relays the user\'s own Claude Code configuration (QA f1 #1)', () => {
  it('company endpoint: the preselected default shows ANTHROPIC_MODEL and starts Claude Code with no model', async () => {
    userSettings({ env: { ANTHROPIC_BASE_URL: 'https://llm.corp.example', ANTHROPIC_AUTH_TOKEN: 'fixture-token', ANTHROPIC_MODEL: 'gpt-oss:20b' } });
    await claude.start();
    const details = await claude.listModelDetails();
    // First = what the apps preselect.
    expect(details[0]).toMatchObject({ id: 'gpt-oss:20b', name: 'Default (gpt-oss:20b)', supportsReasoningEffort: true });
    expect(details.map((d) => d.id)).toEqual(['gpt-oss:20b', 'opus', 'fable', 'sonnet', 'haiku']);

    await startSession(details[0].id);
    expect(lastOptions()).not.toHaveProperty('model');
    expect((lastOptions().env as Record<string, string>).ANTHROPIC_MODEL).toBe('gpt-oss:20b');
  });

  it('an explicit pick still goes to Claude Code as its alias, resolved the way Claude Code resolves it', async () => {
    userSettings({ env: { ANTHROPIC_MODEL: 'gpt-oss:20b', ANTHROPIC_DEFAULT_SONNET_MODEL: 'corp-sonnet' } });
    await claude.start();
    expect(await claude.listModels()).toContain('corp-sonnet');
    await startSession('corp-sonnet');
    expect(lastOptions().model).toBe('sonnet');
  });

  it('process ANTHROPIC_MODEL wins over the settings file, like in the terminal', async () => {
    process.env.ANTHROPIC_MODEL = 'shell-model';
    userSettings({ model: 'settings-model', env: { ANTHROPIC_MODEL: 'settings-env-model' } });
    await claude.start();
    expect((await claude.listModels())[0]).toBe('shell-model');
  });

  it('user settings `model` (an alias) is shown resolved through ANTHROPIC_DEFAULT_*_MODEL, and still passes no model', async () => {
    userSettings({ model: 'opus', env: { ANTHROPIC_DEFAULT_OPUS_MODEL: 'corp-opus' } });
    await claude.start();
    const details = await claude.listModelDetails();
    expect(details[0]).toMatchObject({ id: 'corp-opus', name: 'Default (corp-opus)' });
    // The opus alias resolves to the same model: one entry, not two.
    expect(details.filter((d) => d.id === 'corp-opus')).toHaveLength(1);
    await startSession('corp-opus');
    expect(lastOptions()).not.toHaveProperty('model');
  });

  it('project settings `model` is left to Claude Code: the default choice passes no model in that folder', async () => {
    const project = join(root, 'work/app');
    mkdirSync(join(project, '.claude'), { recursive: true });
    writeFileSync(join(project, '.claude/settings.json'), JSON.stringify({ model: 'project-model' }));
    await claude.start();
    const first = (await claude.listModels())[0];
    expect(first).toBe('default');
    await startSession(first, project);
    expect(lastOptions()).toMatchObject({ cwd: project });
    expect(lastOptions()).not.toHaveProperty('model');
  });

  it('a configured model is offered first even when Claude Code lists no `default` entry', async () => {
    userSettings({ env: { ANTHROPIC_MODEL: 'gpt-oss:20b' } });
    sdk.query.mockImplementation(() => ({ supportedModels: async () => CLAUDE_CATALOG.slice(1), setModel, [Symbol.asyncIterator]: async function* () { await new Promise(() => {}); } }));
    await claude.start();
    expect((await claude.listModels())[0]).toBe('gpt-oss:20b');
    await startSession('gpt-oss:20b');
    expect(lastOptions()).not.toHaveProperty('model');
  });

  it('switching back to the default mid-session clears Kraki\'s model instead of selecting `default`', async () => {
    userSettings({ env: { ANTHROPIC_MODEL: 'gpt-oss:20b' } });
    await claude.start();
    await startSession('sonnet');
    expect(lastOptions().model).toBe('sonnet');
    await claude.setSessionModel('s', 'gpt-oss:20b');
    expect(setModel).toHaveBeenLastCalledWith(undefined);
  });

  it('a session resumed on the default entry also starts with no model', async () => {
    userSettings({ env: { ANTHROPIC_MODEL: 'gpt-oss:20b' } });
    await claude.start();
    await claude.createSession({ sessionId: 's', cwd: root, model: 'gpt-oss:20b' });
    const resumed = new ClaudeAdapter();
    await resumed.start();
    await resumed.resumeSession('s');
    await resumed.setSessionModel('s', 'gpt-oss:20b');
    await resumed.sendMessage('s', 'after restart');
    expect(lastOptions()).not.toHaveProperty('model');
    await resumed.stop();
  });

  it('the title side-call (no settings sources) names the user\'s configured model for the default entry', async () => {
    userSettings({ model: 'gpt-oss:20b' });
    sdk.query.mockImplementation(({ options }: { options: Record<string, unknown> }) => ({
      supportedModels: async () => CLAUDE_CATALOG.filter((m) => m.value !== 'haiku'),
      [Symbol.asyncIterator]: async function* () {
        if (options.maxTurns === 1) yield { type: 'result', result: 'A title' };
        else await new Promise(() => {});
      },
    }));
    await claude.start();
    const first = (await claude.listModels())[0];
    await claude.generateTitle('s', { model: first, firstUserMessage: 'hi' });
    expect(lastOptions()).toMatchObject({ settingSources: [], model: 'gpt-oss:20b' });
  });
});

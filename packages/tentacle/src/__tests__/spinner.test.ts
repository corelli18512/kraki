/** K-315 (AGT-116): `kraki agents`/setup spinners redrew forever on a pty
 *  that reports zero columns (ora computes Infinity lines to clear). */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Writable } from 'node:stream';
import { holdInterrupts, ora } from '../spinner.js';

function tty(columns: number): NodeJS.WriteStream & { output: () => string } {
  let out = '';
  const s = new Writable({ write(chunk, _enc, cb) { out += String(chunk); cb(); } }) as unknown as NodeJS.WriteStream & { output: () => string };
  Object.assign(s, {
    isTTY: true, columns, rows: 0,
    cursorTo: () => true, moveCursor: () => true, clearLine: () => true,
    output: () => out,
  });
  return s;
}

describe('ora (zero-width safe)', () => {
  // ora also turns itself off when CI is set or TERM=dumb (is-interactive);
  // these tests are about the wrapper, so they must not depend on the runner.
  beforeEach(() => {
    vi.stubEnv('CI', undefined);
    vi.stubEnv('TERM', 'xterm-256color');
  });
  afterEach(() => { vi.unstubAllEnvs(); });

  it('is disabled on a zero-column terminal and prints its lines once', () => {
    const stream = tty(0);
    const s = ora({ text: 'Checking the coding agents…', stream });
    // Never start an enabled spinner here: on a zero-width stream ora would
    // loop forever inside this test process.
    expect(s.isEnabled).toBe(false);
    s.start();
    s.succeed('done');
    expect(stream.output()).toContain('done');
    expect(stream.output().length).toBeLessThan(500);
  });

  it('stays enabled on a normal terminal', () => {
    const s = ora({ text: 'x', stream: tty(80) });
    expect(s.isEnabled).toBe(true);
  });

  describe('Ctrl-C while waiting (QA f3 #5)', () => {
    const stdin = process.stdin as NodeJS.ReadStream & { setRawMode?: (raw: boolean) => unknown };
    const saved = { isTTY: stdin.isTTY, setRawMode: stdin.setRawMode };
    let exit: ReturnType<typeof vi.spyOn>;
    beforeEach(() => {
      exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
      Object.assign(stdin, { isTTY: true, setRawMode: vi.fn(() => stdin) });
    });
    afterEach(() => {
      exit.mockRestore();
      Object.assign(stdin, saved);
    });

    it('keeps the terminal out of raw mode, so Ctrl-C stays a signal and a kill cannot leave echo off', () => {
      const s = ora({ text: 'Waiting for you to approve Kraki on GitHub…', stream: tty(80) }).start();
      s.stop();
      expect(stdin.setRawMode).not.toHaveBeenCalled();
    });

    it('Ctrl-C cancels: the spinner says so and the CLI exits 130', () => {
      const stream = tty(80);
      const before = process.listenerCount('SIGINT');
      ora({ text: 'Waiting for you to approve Kraki on GitHub…', stream }).start();
      expect(process.listenerCount('SIGINT')).toBe(before + 1);
      process.emit('SIGINT');
      expect(exit).toHaveBeenCalledWith(130);
      expect(stream.output()).toContain('Cancelled.');
      expect(process.listenerCount('SIGINT')).toBe(before);
    });

    it('SIGTERM stops the spinner and exits 143; a finished spinner leaves no handler behind', () => {
      const before = process.listenerCount('SIGTERM');
      const done = ora({ text: 'x', stream: tty(80) }).start();
      done.succeed('ok');
      expect(process.listenerCount('SIGTERM')).toBe(before);
      ora({ text: 'y', stream: tty(80) }).start();
      process.emit('SIGTERM');
      expect(exit).toHaveBeenCalledWith(143);
      expect(process.listenerCount('SIGTERM')).toBe(before);
    });

    it('inside holdInterrupts a spinner\'s Ctrl-C waits: one notice, and the CLI exits 130 at release', () => {
      const before = process.listenerCount('SIGINT');
      const notice = vi.fn();
      const release = holdInterrupts(notice);
      const s = ora({ text: 'Stopping daemon before update…', stream: tty(80) }).start();
      process.emit('SIGINT');
      process.emit('SIGINT');
      expect(exit).not.toHaveBeenCalled();
      expect(notice).toHaveBeenCalledTimes(1);
      s.succeed('Updated');
      release();
      expect(exit).toHaveBeenCalledWith(130);
      expect(process.listenerCount('SIGINT')).toBe(before);
    });
  });
});

/** CLI spinners (ora) that cannot hang on a zero-width terminal and that Ctrl-C ends (except inside holdInterrupts). */

import createOra, { type Options, type Ora } from 'ora';

/** An ora spinner, disabled on a terminal that reports zero columns (some
 *  ptys without a size do): ora divides by the width, gets Infinity lines to
 *  clear and loops forever writing escape codes (100% CPU, hundreds of MB of
 *  output). Disabled, ora prints each status line once instead.
 *
 *  The terminal stays in normal mode (no `discardStdin`): ora's discarder put
 *  it into raw mode but never started reading stdin, so Ctrl-C was neither a
 *  signal nor a key anyone read, and a `kill` left the shell without echo
 *  (QA f3 #5). While spinning, Ctrl-C / SIGTERM end the CLI here instead of
 *  relying on signal-exit's self-kill, which can be lost. */
export function ora(options: Options): Ora {
  const stream = (options.stream ?? process.stderr) as NodeJS.WriteStream;
  const zeroWidth = stream.isTTY === true && stream.columns === 0;
  return exitOnInterrupt(createOra({ ...options, discardStdin: false, ...(zeroWidth && { isEnabled: false }) }));
}

/** Exit codes for a CLI ended by a signal (128 + signal number). */
const SIGNAL_EXIT_CODE = { SIGINT: 130, SIGTERM: 143 } as const;

type ExitSignal = keyof typeof SIGNAL_EXIT_CODE;

/** Set while holdInterrupts holds Ctrl-C / SIGTERM: spinners leave them to it. */
let held: { signal: ExitSignal | null } | null = null;

/**
 * A step that must not stop half-way (`kraki update` from stopping the daemon
 * until it runs again): until the returned release is called, Ctrl-C and
 * SIGTERM do not end the CLI, spinners included. `onInterrupt` tells the user
 * once. Release exits with the signal's code (130 / 143) if one came.
 */
export function holdInterrupts(onInterrupt: () => void): () => void {
  const state: { signal: ExitSignal | null } = { signal: null };
  held = state;
  const handlers = Object.fromEntries((Object.keys(SIGNAL_EXIT_CODE) as ExitSignal[]).map((signal) => [signal, () => {
    if (state.signal === null) onInterrupt();
    state.signal ??= signal;
  }])) as Record<ExitSignal, () => void>;
  for (const [signal, handler] of Object.entries(handlers)) process.on(signal, handler);
  return () => {
    for (const [signal, handler] of Object.entries(handlers)) process.removeListener(signal, handler);
    if (held === state) held = null;
    if (state.signal) process.exit(SIGNAL_EXIT_CODE[state.signal]);
  };
}

function exitOnInterrupt(spinner: Ora): Ora {
  const handlers = {
    SIGINT: () => { if (held) return; spinner.fail('Cancelled.'); process.exit(SIGNAL_EXIT_CODE.SIGINT); },
    SIGTERM: () => { if (held) return; spinner.stop(); process.exit(SIGNAL_EXIT_CODE.SIGTERM); },
  };
  const listen = (on: boolean) => {
    for (const [signal, handler] of Object.entries(handlers)) {
      process.removeListener(signal, handler);
      if (on) process.on(signal, handler);
    }
  };
  const start = spinner.start.bind(spinner);
  const stop = spinner.stop.bind(spinner);
  // succeed/fail/warn/stopAndPersist all end in this.stop().
  spinner.start = (text?: string) => { listen(true); return start(text); };
  spinner.stop = () => { listen(false); return stop(); };
  return spinner;
}

/** CLI spinners (ora) that cannot hang on a zero-width terminal and that Ctrl-C always ends. */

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

function exitOnInterrupt(spinner: Ora): Ora {
  const handlers = {
    SIGINT: () => { spinner.fail('Cancelled.'); process.exit(SIGNAL_EXIT_CODE.SIGINT); },
    SIGTERM: () => { spinner.stop(); process.exit(SIGNAL_EXIT_CODE.SIGTERM); },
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

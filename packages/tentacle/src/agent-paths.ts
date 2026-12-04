/**
 * Where to find an agent's CLI when it is not on PATH.
 *
 * Desktop apps ship the same CLI Kraki drives, so a user who only installed
 * the app (never the command-line tool) still has a working agent:
 *
 *   - Codex app (bundle com.openai.codex, currently "ChatGPT.app", previously
 *     "Codex.app") bundles the codex CLI and shares ~/.codex (login). Two
 *     layouts are searched: Contents/Resources/codex-cli/bin/codex and
 *     Contents/Resources/codex (a file; a directory of that name is skipped).
 *   - Claude desktop app downloads Claude Code at runtime into
 *     ~/Library/Application Support/Claude/claude-code/<version>/claude.app/Contents/MacOS/claude.
 *
 * PATH always wins; these are fallbacks. macOS only.
 */

import { accessSync, constants, readdirSync, statSync } from 'node:fs';
import { homedir, platform } from 'node:os';
import { join } from 'node:path';

/** An executable regular file. X_OK alone also passes for directories, and
 *  Contents/Resources/codex may be one. */
export function isExecutableFile(path: string): boolean {
  try { accessSync(path, constants.X_OK); return statSync(path).isFile(); } catch { return false; }
}

/** Compare dotted versions numerically ("2.1.10" > "2.1.9"); non-numeric parts last. */
function compareVersions(a: string, b: string): number {
  const pa = a.split(/[.-]/);
  const pb = b.split(/[.-]/);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = Number.parseInt(pa[i] ?? '0', 10);
    const y = Number.parseInt(pb[i] ?? '0', 10);
    if (Number.isNaN(x) || Number.isNaN(y)) return (pa[i] ?? '').localeCompare(pb[i] ?? '');
    if (x !== y) return x - y;
  }
  return 0;
}

export interface AppCliDeps {
  os: string;
  home: string;
  isExecutable: (path: string) => boolean;
  listDir: (path: string) => string[];
}

const defaultDeps = (): AppCliDeps => ({
  os: platform(),
  home: homedir(),
  isExecutable: isExecutableFile,
  listDir: (path) => { try { return readdirSync(path); } catch { return []; } },
});

/** Candidate CLI paths inside desktop apps, most preferred first. */
export function appBundledCliCandidates(name: string, deps: AppCliDeps = defaultDeps()): string[] {
  if (deps.os !== 'darwin') return [];
  const appDirs = ['/Applications', join(deps.home, 'Applications')];
  if (name === 'codex') {
    // Two bundle layouts are in use (codex-cli/bin/codex, and codex directly
    // in Resources); detection and the usage check share this one list.
    return appDirs.flatMap((dir) => ['ChatGPT.app', 'Codex.app'].flatMap((app) => [
      join(dir, app, 'Contents', 'Resources', 'codex-cli', 'bin', 'codex'),
      join(dir, app, 'Contents', 'Resources', 'codex'),
    ]));
  }
  if (name === 'claude') {
    const root = join(deps.home, 'Library', 'Application Support', 'Claude', 'claude-code');
    return deps.listDir(root)
      .filter((v) => /^\d/.test(v))
      .sort(compareVersions)
      .reverse()
      .map((v) => join(root, v, 'claude.app', 'Contents', 'MacOS', 'claude'));
  }
  return [];
}

/**
 * The agent's desktop app, when it is installed but its CLI isn't usable yet
 * (macOS). The Claude app downloads Claude Code only once someone signs in
 * and opens Claude Code in it; until then Kraki finds nothing to run, and
 * people who took the "no terminal" route Claude offers were told "not
 * installed" (pre-launch QA 2026-12-03, p7 F4).
 */
export function findDesktopApp(name: string, deps: Pick<AppCliDeps, 'os' | 'home'> & { exists?: (path: string) => boolean } = defaultDeps()): string | undefined {
  if (deps.os !== 'darwin' || name !== 'claude') return undefined;
  const exists = deps.exists ?? ((path: string) => { try { return statSync(path).isDirectory(); } catch { return false; } });
  return ['/Applications', join(deps.home, 'Applications')].map((dir) => join(dir, 'Claude.app')).find(exists);
}

/** The first executable CLI shipped inside a desktop app, if any. */
export function findAppBundledCli(name: string, deps: AppCliDeps = defaultDeps()): string | undefined {
  return appBundledCliCandidates(name, deps).find((p) => deps.isExecutable(p));
}

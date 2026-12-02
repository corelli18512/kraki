/**
 * The npm `kraki` command (src/kraki.cjs → dist/kraki.cjs): on a Node older
 * than Kraki needs it says so instead of crashing on modern syntax (QA p4 F1:
 * Ubuntu's Node 18 died with "SyntaxError: Unexpected token 'with'").
 */
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { transformSync } from 'esbuild';
import { afterEach, describe, expect, it } from 'vitest';

const packageRoot = resolve(import.meta.dirname, '../..');
const launcherPath = join(packageRoot, 'src', 'kraki.cjs');
const pkg = JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8')) as {
  bin: Record<string, string>; engines?: { node?: string };
};
const launcher = createRequire(import.meta.url)(launcherPath) as {
  SUPPORTED_NODE: string;
  supportedNode: (version: string) => boolean;
};

let dir: string | undefined;
afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); dir = undefined; });

/** A copy of the launcher next to a stand-in cli.js that reports it ran. */
function launcherWithStandInCli(): { bin: string; cli: string } {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'kraki-bin-')));
  const bin = join(dir, 'kraki.cjs');
  copyFileSync(launcherPath, bin);
  writeFileSync(join(dir, 'package.json'), '{"type":"module"}');
  writeFileSync(join(dir, 'cli.js'), 'console.log(JSON.stringify({ ran: true, argv1: process.argv[1], args: process.argv.slice(2) }));\n');
  return { bin, cli: join(dir, 'cli.js') };
}

/** Run the launcher as a Node reporting `version` would. */
function runAs(version: string, bin: string, args: string[] = []) {
  const fake = join(dir!, 'fake-version.cjs');
  writeFileSync(fake, `Object.defineProperty(process, 'versions', { value: Object.assign({}, process.versions, { node: ${JSON.stringify(version)} }) });\n`);
  return spawnSync(process.execPath, ['--require', fake, bin, ...args], { encoding: 'utf8' });
}

describe('kraki npm bin', () => {
  it('is the Node-version launcher, with engines naming the same range', () => {
    expect(pkg.bin.kraki).toBe('dist/kraki.cjs');
    expect(readFileSync(join(packageRoot, 'scripts', 'build.mjs'), 'utf8')).toContain("'kraki.cjs'");
    expect(pkg.engines?.node).toBe(launcher.SUPPORTED_NODE);
  });

  it('accepts exactly the supported Node versions', () => {
    for (const v of ['20.19.0', '20.20.1', '22.13.0', '22.20.0', '23.0.0', '24.11.1', '26.14.0']) {
      expect(launcher.supportedNode(v), v).toBe(true);
    }
    for (const v of ['10.19.0', '12.22.9', '18.19.1', '18.20.8', '20.18.3', '21.7.3', '22.12.0']) {
      expect(launcher.supportedNode(v), v).toBe(false);
    }
  });

  it('uses only ES5 syntax, so an old Node can parse it', () => {
    const source = readFileSync(launcherPath, 'utf8');
    // Lowering to ES5 changes nothing (and throws for what it cannot lower).
    const es5 = transformSync(source, { loader: 'js', target: 'es5' }).code;
    const asWritten = transformSync(source, { loader: 'js', target: 'esnext', supported: { 'object-extensions': false } }).code;
    expect(es5).toBe(asWritten);
  });

  it('on Node 18 says which Node Kraki needs and never loads the CLI', () => {
    const { bin } = launcherWithStandInCli();
    const result = runAs('18.19.1', bin, ['start']);
    expect(result.status).toBe(1);
    expect(result.stdout).not.toContain('"ran":true');
    expect(result.stderr).toContain('Kraki needs Node.js 22.13 or newer (or 20.19+). This is Node.js 18.19.1');
    expect(result.stderr).toContain('npm install -g @kraki/tentacle');
  });

  it('on a supported Node runs the CLI with its arguments, as cli.js', () => {
    const { bin, cli } = launcherWithStandInCli();
    const result = runAs('22.13.0', bin, ['start', '--help']);
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ ran: true, argv1: cli, args: ['start', '--help'] });
  });
});

#!/usr/bin/env bun
/**
 * `make sync-code-server-src`: align the `_refs/code-server` reference checkout
 * with the code-server version the compose `code-server` service builds from.
 *
 * The version comes from the effective compose config (`BASE_IMAGE` on the
 * `code-server` build), e.g. `codercom/code-server:4.139.1` -> git tag
 * `v4.139.1`. The checkout is moved to that tag in detached-HEAD state, and its
 * `lib/vscode` submodule is updated to the commit the tag records, so source
 * reading and debugging see the same code as the running harness.
 *
 * Local changes are not ours to discard: a dirty checkout aborts the sync.
 * `--force` (or `FORCE=1`) discards tracked changes, including inside
 * submodules. Untracked files are left alone.
 *
 * Usage:
 *   make sync-code-server-src
 *   make sync-code-server-src ARGS=--force
 */

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { bold, dim, green, label, red, yellow } from './style';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const CHECKOUT = join(ROOT, '_refs/code-server');
const COMPOSE_FILE = join(ROOT, 'docker-compose.yml');
const SERVICE = 'code-server';
const FORCE = process.argv.includes('--force') || process.env.FORCE === '1';

interface RunResult {
  ok: boolean;
  out: string;
  err: string;
}

/** Run a command, inheriting stdio unless `capture` asks for the output. */
function run(
  command: string[],
  { capture = false, cwd = ROOT }: { capture?: boolean; cwd?: string } = {},
): RunResult {
  const [program, ...args] = command;
  if (program === undefined) throw new Error('empty command');
  const result = spawnSync(program, args, {
    cwd,
    encoding: 'utf8',
    stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit',
  });
  if (result.error) {
    return { ok: false, out: '', err: String(result.error.message ?? result.error) };
  }
  return {
    ok: result.status === 0,
    out: (result.stdout ?? '').trim(),
    err: (result.stderr ?? '').trim(),
  };
}

function fail(message: string): never {
  console.error(`${red('error')} ${message}`);
  process.exit(1);
}

function firstLine(text: string): string {
  return text.split('\n').find((line) => line.trim() !== '')?.trim() ?? '';
}

function git(args: string[], capture = true): RunResult {
  return run(['git', '-C', CHECKOUT, ...args], { capture });
}

function okGit(args: string[], capture = true): RunResult {
  const result = git(args, capture);
  if (!result.ok) {
    fail(`git ${args.join(' ')} failed${result.err ? `:\n${result.err}` : ''}`);
  }
  return result;
}

interface ComposeService {
  image?: string;
  build?: { args?: unknown };
}

interface ComposeConfig {
  services?: Record<string, ComposeService>;
}

/** Read the resolved config through the compose CLI (honours env overrides). */
function composeFromCli(): ComposeConfig | undefined {
  const result = run(['docker', 'compose', 'config', '--format', 'json'], { capture: true });
  if (!result.ok) return undefined;
  try {
    return JSON.parse(result.out) as ComposeConfig;
  } catch {
    return undefined;
  }
}

/** Fallback when the Docker CLI is unavailable: read the one pin from YAML. */
function composeFromFile(): ComposeConfig {
  const text = readFileSync(COMPOSE_FILE, 'utf8');
  const match = /^\s*BASE_IMAGE:\s*["']?([^"'\s#]+)["']?/m.exec(text);
  if (match?.[1] === undefined) {
    fail(`could not find BASE_IMAGE in ${COMPOSE_FILE}`);
  }
  return { services: { [SERVICE]: { build: { args: { BASE_IMAGE: match[1] } } } } };
}

/** `BASE_IMAGE` is a map in this compose file, but accept the list form too. */
function buildArg(args: unknown, name: string): string | undefined {
  if (Array.isArray(args)) {
    const prefix = `${name}=`;
    const entry = args.find((item) => typeof item === 'string' && item.startsWith(prefix));
    return typeof entry === 'string' ? entry.slice(prefix.length) : undefined;
  }
  if (args !== null && typeof args === 'object') {
    const value = (args as Record<string, unknown>)[name];
    return typeof value === 'string' ? value : undefined;
  }
  return undefined;
}

/** `codercom/code-server:4.139.1` -> `4.139.1`; digests and `latest` have no tag. */
function imageVersion(image: string | undefined): string | undefined {
  if (image === undefined || image.includes('@')) return undefined;
  const name = image.slice(image.lastIndexOf('/') + 1);
  const colon = name.lastIndexOf(':');
  if (colon === -1) return undefined;
  const version = name.slice(colon + 1);
  return version === '' || version === 'latest' ? undefined : version;
}

/** Tracked changes in the superproject, plus dirty tracked files in submodules. */
function localChanges(): string[] {
  const superproject = okGit([
    'status',
    '--porcelain=v1',
    '--untracked-files=no',
    '--ignore-submodules=all',
  ]);
  const entries = superproject.out === '' ? [] : superproject.out.split('\n');

  const submodules = okGit([
    'submodule',
    'foreach',
    '--quiet',
    '--recursive',
    'git status --porcelain=v1 --untracked-files=no',
  ]);
  for (const line of submodules.out.split('\n')) {
    if (line.trim() !== '') entries.push(`submodule: ${line}`);
  }
  return entries;
}

/** Every submodule is initialized and sits at the commit the superproject records. */
function submodulesMatch(): boolean {
  const status = git(['submodule', 'status', '--recursive']);
  if (!status.ok) return false;
  return status.out
    .split('\n')
    .filter((line) => line.trim() !== '')
    .every((line) => !/^[+\-U]/.test(line));
}

const compose = composeFromCli() ?? composeFromFile();
const service = compose.services?.[SERVICE];
if (service === undefined) fail(`compose has no \`${SERVICE}\` service`);

const baseImage = buildArg(service.build?.args, 'BASE_IMAGE');
const version = imageVersion(baseImage);
if (baseImage === undefined || version === undefined) {
  fail(
    `cannot derive a code-server version from BASE_IMAGE=${baseImage ?? '(missing)'}; ` +
      'pin a version tag such as codercom/code-server:4.139.1',
  );
}
const tag = version.startsWith('v') ? version : `v${version}`;

const imageTag = imageVersion(service.image);
if (imageTag !== undefined && imageTag !== version) {
  console.warn(
    `${yellow('warning')} compose image tag ${bold(imageTag)} does not match ` +
      `build BASE_IMAGE ${bold(version)}; syncing to ${bold(version)}`,
  );
}

if (!existsSync(CHECKOUT)) {
  fail(`${CHECKOUT} does not exist; clone coder/code-server there first`);
}
const checkoutPath = realpathSync(CHECKOUT);
const toplevel = git(['rev-parse', '--show-toplevel']);
if (!toplevel.ok) fail(`${checkoutPath} is not a git checkout`);
if (realpathSync(toplevel.out) !== checkoutPath) {
  fail(`${checkoutPath} is not its own repository root (it is inside ${toplevel.out})`);
}
if (!git(['remote', 'get-url', 'origin']).ok) {
  fail(`${checkoutPath} has no \`origin\` remote`);
}

const changes = localChanges();
if (changes.length > 0) {
  if (!FORCE) {
    fail(
      `${checkoutPath} has local changes; commit/stash them, or rerun with ` +
        `--force to discard them:\n  ${changes.join('\n  ')}`,
    );
  }
  console.warn(`${yellow('warning')} local changes in ${checkoutPath} will be discarded`);
}

const currentTag = git(['describe', '--tags', '--exact-match', 'HEAD']);
if (changes.length === 0 && currentTag.ok && currentTag.out === tag && submodulesMatch()) {
  console.log(`${green('✓')} ${checkoutPath} is already at ${bold(tag)}`);
  process.exit(0);
}

console.log(`${label('version')} ${bold(version)} ${dim(`(${baseImage})`)}`);
console.log(`${label('checkout')} ${checkoutPath}`);

const fetched = git(['fetch', '--force', 'origin', `refs/tags/${tag}:refs/tags/${tag}`]);
if (!fetched.ok) {
  const existing = git(['rev-parse', '--verify', '--quiet', `refs/tags/${tag}`]);
  if (!existing.ok) {
    fail(`could not fetch ${tag} from origin${fetched.err ? `:\n${fetched.err}` : ''}`);
  }
  console.warn(
    `${yellow('warning')} could not fetch ${tag} ` +
      `(${firstLine(fetched.err) || 'offline'}); using the local tag`,
  );
}

const commit = okGit(['rev-parse', '--verify', `${tag}^{commit}`]);
okGit(['checkout', '--detach', ...(FORCE ? ['--force'] : []), tag], false);
okGit(['submodule', 'update', '--init', '--recursive', ...(FORCE ? ['--force'] : [])], false);

const head = okGit(['describe', '--tags', '--exact-match', 'HEAD']);
if (head.out !== tag) {
  fail(`checkout ended at ${bold(head.out || 'an unknown commit')}, expected ${bold(tag)}`);
}
if (!submodulesMatch()) {
  fail(`submodules did not sync to ${tag}; run \`git -C ${checkoutPath} submodule status\``);
}

const submodule = git(['submodule', 'status', '--recursive']);
const vscodeLine = submodule.out.split('\n').find((line) => line.includes('lib/vscode'));
const vscode =
  vscodeLine === undefined
    ? null
    : /([0-9a-f]{7,40})\s+lib\/vscode(?:\s+\((.*)\))?/.exec(vscodeLine);

console.log(`${label('head')} ${tag} ${dim(commit.out.slice(0, 8))}`);
if (vscode !== null) {
  const description = vscode[2] === undefined ? '' : ` ${dim(`(${vscode[2]})`)}`;
  console.log(`${label('lib/vscode')} ${vscode[1]}${description}`);
}
console.log(`${green('✓')} ${checkoutPath} now matches the compose ${SERVICE} build`);

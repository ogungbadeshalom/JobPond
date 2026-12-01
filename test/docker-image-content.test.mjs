// Regression test for issue #22: the docker image shipped no node_modules, so
// `import 'sqlite-vec'` in src/search.mjs died with ERR_MODULE_NOT_FOUND
// before any route (including /healthz) started.
//
// Docker is not available on every dev machine, so this simulates the image:
//   1. asserts the Dockerfile installs deps (npm ci) and a .dockerignore
//      excludes node_modules (fails on the old `COPY . .`-only Dockerfile);
//   2. stages a clean build exactly as the image does: tracked files only
//      (COPY . . with .dockerignore applied) + `npm ci --omit=dev`, then
//      starts the daemon and requires /healthz to answer 200.
//
//   node test/repro_22_docker_image_contents.mjs
import { rmSync, mkdirSync, cpSync, readFileSync, existsSync, mkdtempSync } from 'node:fs';
import { execFileSync, spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getFreePort } from './helpers/free-port.mjs';

const root = dirname(fileURLToPath(import.meta.url)) + '/..';
const fail = (m) => { console.error('FAIL: ' + m); process.exit(1); };

// --- 1. Dockerfile / .dockerignore static checks -------------------------
const dockerfile = readFileSync(join(root, 'Dockerfile'), 'utf8');
if (!/RUN\s+npm\s+ci\s+--omit=dev/.test(dockerfile)) {
  fail('Dockerfile has no `RUN npm ci --omit=dev` install step (issue #22 root cause)');
}
const ignores = existsSync(join(root, '.dockerignore'))
  ? readFileSync(join(root, '.dockerignore'), 'utf8') : '';
if (!/^node_modules$/m.test(ignores)) {
  fail('.dockerignore does not exclude node_modules — host state can leak into or break the build');
}

// --- 2. simulate the image: tracked files + npm ci, daemon must start ----
// Per-run staging dir in the OS temp folder: a fixed path inside the repo
// collides when two `node --test` runs execute concurrently (issue #37).
const staged = mkdtempSync(join(tmpdir(), 'jobpond-repro-image-'));
// `COPY . .` with .dockerignore applied: everything except ignored paths.
const tracked = execFileSync('git', ['ls-files'], { cwd: root }).toString().trim().split(/\r?\n/);
for (const f of tracked) {
  if (f === 'Dockerfile' || f === '.dockerignore') continue; // not runtime content
  const dest = join(staged, f);
  mkdirSync(dirname(dest), { recursive: true });
  cpSync(join(root, f), dest);
}
console.log(`staged ${tracked.length} tracked files into ${staged} (no node_modules)`);

console.log('RUN npm ci --omit=dev (as the image now does)...');
// Windows: resolve npm.cmd next to this node binary and run it via the shell
// (the .cmd needs a shell, and its path may contain spaces, so it stays quoted).
// POSIX: spawn npm directly — without `shell: true`, quoting would make
// execFileSync look for a literal '"npm"' binary (ENOENT, seen in CI test 22).
const isWin = process.platform === 'win32';
const npmCmd = isWin
  ? `"${join(dirname(process.execPath), 'npm.cmd')}"`
  : 'npm';
execFileSync(npmCmd, ['ci', '--omit=dev'], { cwd: staged, stdio: 'inherit', shell: isWin });

// Start the daemon exactly as the image CMD does (runtime-discovered port in
// place of the container's published :3000 — issue #37: fixed ports collide
// with parallel runs); /healthz must answer 200.
const port = await getFreePort();
const proc = spawn(process.execPath, ['src/daemon.mjs'], {
  cwd: staged,
  env: { ...process.env, PORT: String(port), POOL_PORT: String(port), JOB_POOL_DB: join(staged, 'data', 'pool.db') },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let out = '';
proc.stdout.on('data', (d) => (out += d));
proc.stderr.on('data', (d) => (out += d));

const healthz = async () => {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/healthz`);
    return r.status;
  } catch { return 0; }
};
let status = 0;
const deadline = Date.now() + 30000;
while (Date.now() < deadline) {
  if (proc.exitCode !== null) break;
  status = await healthz();
  if (status === 200) break;
  await new Promise((r) => setTimeout(r, 500));
}
proc.kill();
await new Promise((r) => {
  if (proc.exitCode !== null) return r();
  proc.on('exit', () => r());
  setTimeout(r, 3000);
});

rmSync(staged, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });

if (proc.exitCode !== null && proc.exitCode !== 0 && /ERR_MODULE_NOT_FOUND/.test(out)) {
  console.error('--- daemon output ---\n' + out.slice(0, 2000));
  fail('daemon died with ERR_MODULE_NOT_FOUND — image ships no sqlite-vec');
}
if (status !== 200) {
  console.error('--- daemon output ---\n' + out.slice(0, 2000));
  fail('daemon never served /healthz 200 within 30s');
}
console.log('daemon served /healthz 200 from a clean `COPY . .` + `npm ci --omit=dev` layout — issue #22 fixed');

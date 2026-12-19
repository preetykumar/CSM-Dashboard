// RED check adapter for agent-terminal loops (loop-capabilities.yaml `red_check_command`,
// software-factory spec §28.5.2). Adapted from software-factory's scripts/red-check.mjs for this
// two-package repo.
//
// Usage: node scripts/red-check.mjs [test files...]
//   frontend/src/**/*.test.{ts,tsx}  → Vitest in frontend/ (jsdom config)
//   backend/src/**/*.test.ts         → Vitest in backend/ (node config)
//   frontend/e2e/**/*.spec.ts[:line] → Playwright in frontend/, narrowed to the tests changed vs HEAD
//   no arguments                     → every Vitest test in both packages
//
// Prints one report to stdout: { "version": 1, "tests": [{ file, name, outcome, failures }] }, file paths
// repo-relative. Test-runner output goes to stderr. A file the check cannot run never appears in the report.

import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const require = createRequire(import.meta.url);
const vitestBin = path.join(path.dirname(require.resolve('vitest/package.json')), 'vitest.mjs');

const VITEST_PACKAGES = ['frontend', 'backend'];
const SPEC_ARG = /^(frontend\/e2e\/.*\.spec\.ts)((?::\d+)+)?$/;
const TEST_DECLARATION = /(?:^|\)|=>)\s*test(?:\.(?:only|fail|fixme|skip|slow))?\s*\(/;

const args = process.argv.slice(2).map(repoRelative);
const specArgs = args.filter((a) => SPEC_ARG.test(a));
const byPackage = new Map(VITEST_PACKAGES.map((p) => [p, []]));
for (const a of args) {
  if (SPEC_ARG.test(a)) continue;
  const pkg = VITEST_PACKAGES.find((p) => a.startsWith(`${p}/`));
  if (pkg) byPackage.get(pkg).push(a);
  else process.stderr.write(`red-check: ${a} is not in a package with tests; it is not checked\n`);
}

const tests = [];
for (const pkg of VITEST_PACKAGES) {
  const files = byPackage.get(pkg);
  if (args.length === 0 || files.length > 0) tests.push(...runVitest(pkg, files));
}
if (specArgs.length > 0) tests.push(...runPlaywright(specArgs));
process.stdout.write(`${JSON.stringify({ version: 1, tests }, null, 2)}\n`);

function rel(abs) {
  return path.relative(root, abs).split(path.sep).join('/');
}

function repoRelative(arg) {
  const m = /^(.*?)((?::\d+)+)?$/.exec(arg);
  const abs = path.resolve(m[1]);
  return `${rel(existsSync(abs) ? realpathSync(abs) : abs)}${m[2] ?? ''}`;
}

function controlFree(s) {
  return s.replace(/[\u0000-\u001f\u007f]/g, ' ');
}

/** Run Vitest in one package; `files` are repo-relative (empty = the whole package). */
function runVitest(pkg, files) {
  const cwd = path.join(root, pkg);
  const dir = mkdtempSync(path.join(tmpdir(), 'red-check-'));
  const out = path.join(dir, 'vitest.json');
  try {
    const filters = files.map((f) => path.relative(cwd, path.join(root, f)));
    spawnSync(process.execPath, [vitestBin, 'run', `--reporter=${path.join(here, 'red-check-reporter.mjs')}`, ...filters], {
      cwd,
      stdio: ['ignore', 2, 'inherit'],
      env: { ...process.env, RED_CHECK_VITEST_OUTPUT: out, RED_CHECK_ROOT: root },
    });
    let run;
    try {
      run = JSON.parse(readFileSync(out, 'utf8'));
    } catch {
      process.stderr.write(`red-check: vitest in ${pkg} produced no report\n`);
      return files.map((file) => ({ file, name: 'vitest produced no report', outcome: 'errored', failures: [] }));
    }
    // A requested file Vitest never collected (wrong config include, syntax error before collection) is an error,
    // not a silent omission.
    const seen = new Set(run.tests.map((t) => t.file));
    for (const file of files) {
      if (!seen.has(file)) run.tests.push({ file, name: 'vitest collected no tests from this file', outcome: 'errored', failures: [] });
    }
    return run.tests;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function git(...gitArgs) {
  return spawnSync('git', gitArgs, { cwd: root, encoding: 'utf8' });
}

/** Playwright selectors for the tests added or changed in `file` (repo-relative): each changed line's enclosing
 *  test declaration, the whole file when git does not track it or cannot diff it, nothing when it is unchanged. */
function changedTestSelectors(file) {
  if (git('ls-files', '--error-unmatch', '--', file).status !== 0) return [file];
  const diffed = git('diff', '--unified=0', 'HEAD', '--', file);
  if (diffed.status !== 0) return [file];
  const changed = [];
  for (const m of diffed.stdout.matchAll(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/gm)) {
    const start = Number(m[1]);
    const count = m[2] === undefined ? 1 : Number(m[2]);
    if (count === 0) changed.push(Math.max(start, 1));
    for (let i = 0; i < count; i++) changed.push(start + i);
  }
  if (changed.length === 0) return [];
  const source = readFileSync(path.join(root, file), 'utf8').split('\n');
  const declarations = source.flatMap((text, i) => (TEST_DECLARATION.test(text) ? [i + 1] : []));
  const enclosing = new Set();
  for (const line of changed) {
    if ((source[line - 1] ?? '').trim() === '') continue;
    const decl = declarations.filter((d) => d <= line).at(-1);
    if (decl !== undefined) enclosing.add(decl);
  }
  return [...enclosing].sort((a, b) => a - b).map((d) => `${file}:${d}`);
}

function runPlaywright(specArgs) {
  const selectors = specArgs.flatMap((a) => (SPEC_ARG.exec(a)[2] === undefined ? changedTestSelectors(a) : [a]));
  if (selectors.length === 0) return [];
  const files = [...new Set(selectors.map((s) => SPEC_ARG.exec(s)[1]))];
  const cwd = path.join(root, 'frontend');
  const dir = mkdtempSync(path.join(tmpdir(), 'red-check-'));
  const out = path.join(dir, 'playwright.json');
  try {
    const playwrightCli = path.join(path.dirname(require.resolve('@playwright/test/package.json', { paths: [cwd] })), 'cli.js');
    const targets = selectors.map((s) => path.relative(cwd, path.join(root, s)));
    spawnSync(process.execPath, [playwrightCli, 'test', '--reporter=json', ...targets], {
      cwd,
      stdio: ['ignore', 2, 'inherit'],
      env: { ...process.env, PLAYWRIGHT_JSON_OUTPUT_FILE: out, PLAYWRIGHT_JSON_OUTPUT_NAME: out },
    });
    let run;
    try {
      run = JSON.parse(readFileSync(out, 'utf8'));
    } catch {
      process.stderr.write('red-check: the e2e run produced no Playwright JSON report\n');
      return files.map((file) => ({ file, name: 'the e2e run produced no report', outcome: 'errored', failures: [] }));
    }
    return playwrightReport(run, files);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function playwrightReport(run, files) {
  const rootDir = run.config?.rootDir ?? '';
  const toFile = (abs) => files.find((f) => abs === f || abs.endsWith(`/${f}`)) ?? null;
  const plain = (s) => s.replace(/\u001b\[[0-9;]*m/g, '');
  const tests = [];
  const visit = (suite, titles) => {
    const file = toFile(path.posix.join(rootDir, suite.file ?? ''));
    for (const spec of suite.specs ?? []) {
      if (file === null) continue;
      const name = controlFree([...titles, spec.title].join(' > '));
      for (const t of spec.tests ?? []) {
        const result = (t.results ?? []).at(-1);
        if (result === undefined || result.status === 'skipped') {
          tests.push({ file, name, outcome: 'skipped', failures: [] });
          continue;
        }
        if (result.status === 'passed') {
          tests.push({ file, name, outcome: 'passed', failures: [] });
          continue;
        }
        const errors = (result.errors ?? []).length > 0 ? result.errors : result.error ? [result.error] : [];
        const failures = errors.map((e) => ({
          line: e.location && toFile(e.location.file) === file ? e.location.line : null,
          message: plain(e.message ?? '').split('\n')[0],
        }));
        const assertion = failures.every((f) => f.line !== null && f.message.startsWith('Error: expect('));
        const outcome = result.status === 'failed' && failures.length > 0 && assertion ? 'failed-assertion' : 'errored';
        tests.push({ file, name, outcome, failures: failures.filter((f) => f.line !== null) });
      }
    }
    for (const child of suite.suites ?? []) visit({ ...child, file: child.file ?? suite.file }, [...titles, child.title]);
  };
  for (const suite of run.suites ?? []) visit(suite, []);
  const missing = (run.errors ?? []).length > 0 ? 'the spec failed to load' : 'the e2e run reported no result for the selection';
  for (const file of files) {
    if (!tests.some((t) => t.file === file)) tests.push({ file, name: missing, outcome: 'errored', failures: [] });
  }
  return tests;
}

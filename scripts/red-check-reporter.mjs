// Vitest reporter for scripts/red-check.mjs (agent-terminal loop RED check, software-factory spec §28.5.2).
// Writes { tests: [...] } to $RED_CHECK_VITEST_OUTPUT, with every file path relative to $RED_CHECK_ROOT
// (the repo root), so frontend and backend results share one path form.

import { writeFileSync } from 'node:fs';
import path from 'node:path';

const plain = (s) => s.replace(/\u001b\[[0-9;]*m/g, '');

export default class RedCheckReporter {
  onTestRunEnd(modules, unhandledErrors) {
    const root = process.env.RED_CHECK_ROOT ?? process.cwd();
    const tests = [];
    for (const module of modules) {
      const file = path.relative(root, module.moduleId).split(path.sep).join('/');
      if (module.errors().length || unhandledErrors.length) {
        tests.push({ file, name: '', outcome: 'errored', failures: [] });
      }
      for (const test of module.children.allTests()) {
        const result = test.result();
        const name = test.fullName.replace(/[\u0000-\u001f\u007f]/g, ' ');
        if (result.state !== 'failed') {
          tests.push({ file, name, outcome: result.state === 'passed' ? 'passed' : 'skipped', failures: [] });
          continue;
        }
        const failures = (result.errors ?? []).map((error) => {
          const frame = error.stacks?.find((f) => f.file === module.moduleId);
          const message = plain(error.message ?? '');
          return {
            line: frame?.line ?? null,
            message: `${error.name}: ${message}`.split('\n')[0],
            // Chai matchers throw AssertionError; jest-dom matchers (toHaveFocus, toHaveTextContent, ...) throw a
            // plain Error whose message starts with the `expect(...)` call. Both are failures at the test's check.
            assertion: error.name === 'AssertionError' || message.startsWith('expect('),
          };
        });
        const assertion = failures.length > 0 && failures.every((f) => f.assertion && Number.isInteger(f.line) && f.line > 0);
        tests.push({
          file,
          name,
          outcome: assertion ? 'failed-assertion' : 'errored',
          failures: failures.filter((f) => f.line !== null).map(({ line, message }) => ({ line, message })),
        });
      }
    }
    writeFileSync(process.env.RED_CHECK_VITEST_OUTPUT, `${JSON.stringify({ tests })}\n`);
  }
}

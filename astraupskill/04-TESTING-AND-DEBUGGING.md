# Exercise real actions against a disposable SQLite database

The npm test command invokes scripts/test-workflows.mjs. It creates an owned temporary directory and empty SQLite file, supplies an explicit DATABASE_URL, applies the schema only there and runs all Node test files with tsx. The finally block verifies the resolved cleanup path belongs to that exact temporary directory before removing it. The original development database is never the test target.

server-workflows.test.ts mocks only Next's cookie and cache helpers through the module loader. It invokes the actual exported actions, Prisma repositories, permission helpers and transaction code against SQLite. A seeded teacher, advisor, viewer, student roster and assignment set establish concrete scope cases. Every reset belongs to the disposable database established by the runner.

SQL triggers abort selected audit inserts after domain writes have occurred. Tests then reread enrollment, submission, assignment, attendance, audit and job tables to prove rollback. This is persistence evidence, not merely a mocked promise rejection. The last-seat case invokes two enrollment actions concurrently and asserts the final enrolled count cannot exceed capacity.

Agent tests deny foreign targets before a Pending row exists, force optional logger failures without changing Succeeded, and abort the success audit to verify output and success state roll back together. The original pure-rule suites remain in the same full run. Their fast mathematical checks complement the action-level persistence cases rather than substituting for them.

## Source excerpt

From [scripts/test-workflows.mjs](../scripts/test-workflows.mjs).

```mjs
import { mkdtempSync, rmSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, join, basename, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';
const tempRoot = resolve(tmpdir());
const directory = mkdtempSync(join(tempRoot, 'astra-school-tests-'));
const env = { ...process.env, DATABASE_URL: `file:${join(directory, 'verification.db').replaceAll('\\', '/')}`, ASTRA_SCHOOL_TEST_DB: directory, EDU_DEMO_MODE: 'true', NODE_ENV: 'test' };
writeFileSync(join(directory, 'verification.db'), '');
let code = 1;
try {
  const setup = spawnSync(process.execPath, ['node_modules/prisma/build/index.js', 'db', 'push', '--skip-generate', '--schema', 'prisma/schema.prisma'], { env, stdio: 'inherit', timeout: 240000 });
  if (setup.status !== 0) throw new Error(`Disposable SQLite setup failed: status=${setup.status}, signal=${setup.signal}, error=${setup.error?.message ?? 'none'}`);
  const files = readdirSync('tests').filter(name => name.endsWith('.test.ts')).map(name => join('tests', name));
  const result = spawnSync(process.execPath, ['--import', 'tsx', '--test', '--test-concurrency=1', ...files], { env, stdio: 'inherit', timeout: 600000 });
  code = result.status ?? 1;
} finally {
  // Delete only the exact temporary directory created by this invocation.
  if (dirname(resolve(directory)) !== tempRoot || !basename(directory).startsWith('astra-school-tests-')) throw new Error('Unsafe temporary cleanup path.');
  rmSync(directory, { recursive: true, force: true });
}
process.exitCode = code;
```

## Course navigation

[README](README.md) / [01-CODEBASE-MAP](01-CODEBASE-MAP.md) / [02-CONCEPTS](02-CONCEPTS.md) / [03-WORKED-CHANGE](03-WORKED-CHANGE.md) / [04-TESTING-AND-DEBUGGING](04-TESTING-AND-DEBUGGING.md) / [05-PRACTICE](05-PRACTICE.md) / [06-SOLUTIONS-AND-REVIEW](06-SOLUTIONS-AND-REVIEW.md) / [07-TRACE-LAB](07-TRACE-LAB.md) / [VERIFICATION](VERIFICATION.md)

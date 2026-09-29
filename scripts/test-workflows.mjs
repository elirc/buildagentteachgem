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

#!/usr/bin/env node
// Production deploy command (used as the Cloudflare Workers Builds "Deploy command").
//
// 1. Re-runs the configuration checks in production mode.
// 2. Lists D1 migrations not yet applied to the remote database.
// 3. Refuses to continue if any pending migration is destructive.
// 4. Applies the pending (additive) migrations, then deploys the Worker and
//    static assets together with `wrangler deploy`.
//
// Database first, code second: new code may rely on new columns, while additive
// migrations never break the code that is currently live.

import { spawnSync } from 'node:child_process';
import { destructiveOps, migrationFiles, ROOT } from './lib.mjs';

const isWin = process.platform === 'win32';

function run(args, { capture = false } = {}) {
  console.log(`\n$ wrangler ${args.join(' ')}`);
  const res = spawnSync(isWin ? 'npx.cmd' : 'npx', ['wrangler', ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit',
    shell: isWin,
    env: { ...process.env, CI: process.env.CI || 'true' },
  });
  if (capture) {
    process.stdout.write(res.stdout || '');
    process.stderr.write(res.stderr || '');
  }
  if (res.status !== 0) {
    console.error(`\nDeploy stopped: "wrangler ${args.join(' ')}" failed with exit code ${res.status}.`);
    process.exit(res.status || 1);
  }
  return res.stdout || '';
}

// 1. production configuration checks
const check = spawnSync(process.execPath, ['scripts/check-config.mjs', '--production'], { cwd: ROOT, stdio: 'inherit' });
if (check.status !== 0) {
  console.error('\nDeploy stopped: production configuration checks failed.');
  process.exit(1);
}

// 2. pending migrations
const listing = run(['d1', 'migrations', 'list', 'DB', '--remote'], { capture: true });
const known = new Map(migrationFiles().map((m) => [m.name, m.sql]));
const pending = /No migrations to apply/i.test(listing)
  ? []
  : [...new Set(listing.match(/\d{4}_[\w.-]+\.sql/g) || [])].filter((n) => known.has(n));

// 3. destructive guard
const dangerous = pending.map((n) => [n, destructiveOps(known.get(n))]).filter(([, ops]) => ops.length);
if (dangerous.length) {
  for (const [n, ops] of dangerous) console.error(`Pending migration ${n} is destructive: ${ops.join(', ')}`);
  console.error('\nDeploy stopped. Destructive migrations are never applied automatically — see README → Database migrations.');
  process.exit(1);
}

// 4. apply additive migrations, then deploy
if (pending.length) {
  console.log(`\nApplying ${pending.length} additive migration(s): ${pending.join(', ')}`);
  run(['d1', 'migrations', 'apply', 'DB', '--remote']);
} else {
  console.log('\nRemote database is up to date.');
}

run(['deploy']);
console.log('\nDeployed. Verify with: curl -s https://<your-worker-url>/api/health');

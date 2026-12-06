#!/usr/bin/env node
// Configuration and safety checks. Runs in the Cloudflare Workers Builds build
// step before tests; any failure stops the build so nothing is deployed.
//
//   node scripts/check-config.mjs               # development / CI checks
//   node scripts/check-config.mjs --production  # also require real resource IDs

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { destructiveOps, migrationFiles, PLACEHOLDER_DB_ID, readWranglerConfig, ROOT } from './lib.mjs';

const production = process.argv.includes('--production');
const failures = [];
const warnings = [];
const fail = (m) => failures.push(m);
const warn = (m) => warnings.push(m);

// ---------------------------------------------------------------- wrangler.jsonc
let cfg;
try {
  cfg = readWranglerConfig();
} catch (e) {
  fail(`wrangler.jsonc could not be parsed: ${e.message}`);
}

if (cfg) {
  if (cfg.name !== 'mhs-cards') fail(`Worker name must be "mhs-cards" (found "${cfg.name}").`);
  if (cfg.main !== 'src/index.js') fail('main must be src/index.js.');
  if (!cfg.compatibility_date) fail('compatibility_date is required.');

  if (cfg.assets?.directory !== './public' || cfg.assets?.binding !== 'ASSETS') fail('assets must serve ./public with binding ASSETS.');
  const rwf = cfg.assets?.run_worker_first || [];
  for (const p of ['/api/*', '/admin', '/admin/*']) {
    if (!rwf.includes(p)) fail(`assets.run_worker_first must include "${p}" so admin routes are always authenticated by the Worker.`);
  }

  const d1 = (cfg.d1_databases || []).find((d) => d.binding === 'DB');
  if (!d1) fail('D1 binding "DB" is missing.');
  else {
    if (d1.database_name !== 'mhs-cards-db') fail(`D1 database_name must be "mhs-cards-db" (found "${d1.database_name}").`);
    if (d1.migrations_dir !== 'migrations') fail('D1 migrations_dir must be "migrations".');
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(d1.database_id || '')) fail('D1 database_id is not a valid UUID.');
    if (d1.database_id === PLACEHOLDER_DB_ID) {
      (production ? fail : warn)('D1 database_id is still the placeholder. Create the database and paste its ID into wrangler.jsonc (README → Cloudflare setup).');
    }
  }

  if ((cfg.r2_buckets || []).length) fail('R2 is not used (design files are stored in ImageKit); remove r2_buckets so no paid product is required.');

  // Never point this project at unrelated resources.
  const raw = readFileSync(join(ROOT, 'wrangler.jsonc'), 'utf8');
  for (const forbidden of ['ikki-site', 'ikka-db']) {
    if (raw.includes(forbidden)) fail(`wrangler.jsonc references the unrelated resource "${forbidden}".`);
  }
  if (cfg.env) fail('Wrangler environments are not used; production is the top-level configuration.');

  const vars = cfg.vars || {};
  if (vars.ENVIRONMENT !== 'production') fail('vars.ENVIRONMENT must be "production" (local overrides belong in .dev.vars).');
  if (vars.OWNER_WHATSAPP !== '923149945969') fail('vars.OWNER_WHATSAPP must be 923149945969.');
  if (!/^https:\/\/ik\.imagekit\.io\/[A-Za-z0-9_-]+$/.test(vars.IMAGEKIT_URL_ENDPOINT || '')) fail('vars.IMAGEKIT_URL_ENDPOINT must be your https://ik.imagekit.io/<id> endpoint.');
  for (const name of ['DEV_ADMIN_EMAIL', 'ACCESS_AUD', 'ACCESS_TEAM_DOMAIN', 'ADMIN_EMAILS', 'ADMIN_PASSWORD_HASH', 'SESSION_SECRET', 'IMAGEKIT_PRIVATE_KEY']) {
    if (name in vars) fail(`vars.${name} must not be in wrangler.jsonc: ${name === 'DEV_ADMIN_EMAIL' ? 'it is local-only' : 'set it with `wrangler secret put`'}.`);
  }
  if (cfg.workers_dev !== true) warn('workers_dev is disabled; make sure a custom domain route is configured.');
}

// ---------------------------------------------------------------- migrations
const migrations = migrationFiles();
if (migrations.length === 0) fail('No D1 migrations found.');
migrations.forEach((m, i) => {
  const expected = String(i + 1).padStart(4, '0');
  if (!m.name.startsWith(`${expected}_`)) fail(`Migration ${m.name} is out of sequence (expected prefix ${expected}_).`);
  const ops = destructiveOps(m.sql);
  if (ops.length) {
    fail(
      `Migration ${m.name} contains destructive SQL (${ops.join(', ')}). Production migrations must be additive. ` +
        'Destructive changes must be planned and applied manually after a backup (README → Database migrations).',
    );
  }
});

// ---------------------------------------------------------------- pricing consistency
const { PACKS, CUSTOM_UNIT_PRICE } = await import('../src/lib/pricing.js');
const html = readFileSync(join(ROOT, 'public/index.html'), 'utf8');
const siteJs = readFileSync(join(ROOT, 'public/assets/site.js'), 'utf8');
for (const [qty, pack] of Object.entries(PACKS)) {
  const shown = html.match(new RegExp(`data-price="${qty}">([\\d,]+)<`));
  const shownValue = shown ? Number(shown[1].replace(/,/g, '')) : NaN;
  if (shownValue !== pack.total) fail(`index.html shows ${shown?.[1] ?? 'nothing'} for ${pack.label}; server price is ${pack.total}.`);
  if (!new RegExp(`\\b${qty}:\\s*\\{\\s*label:\\s*'${pack.label}',\\s*price:\\s*${pack.total}\\s*\\}`).test(siteJs)) {
    fail(`site.js estimate for ${pack.label} does not match the server price ${pack.total}.`);
  }
}
if (!new RegExp(`CUSTOM_UNIT_PRICE = ${CUSTOM_UNIT_PRICE};`).test(siteJs)) fail('site.js custom unit price does not match the server.');

// ---------------------------------------------------------------- secrets hygiene
const gitignore = existsSync(join(ROOT, '.gitignore')) ? readFileSync(join(ROOT, '.gitignore'), 'utf8') : '';
const ignored = gitignore.split(/\r?\n/).map((l) => l.trim().replace(/^\//, '').replace(/[/*]+$/, ''));
for (const entry of ['.dev.vars', '.env', 'node_modules', '.wrangler']) {
  if (!ignored.includes(entry)) {
    fail(`.gitignore must exclude ${entry}.`);
  }
}

let tracked = [];
try {
  tracked = execFileSync('git', ['ls-files', '-z'], { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
    .split('\0')
    .filter(Boolean);
} catch {
  warn('Not a git checkout; skipped the tracked-file secret scan.');
}
const SECRET_PATTERNS = [
  [/ghp_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,}/, 'GitHub token'],
  [/-----BEGIN (RSA |EC |OPENSSH )?PRIVATE KEY-----/, 'private key'],
  [/CLOUDFLARE_API_TOKEN\s*[=:]\s*["']?[A-Za-z0-9_-]{30,}/, 'Cloudflare API token'],
  [/AKIA[0-9A-Z]{16}/, 'AWS access key'],
  [/private_[A-Za-z0-9+/]{20,}={0,2}/, 'ImageKit private key'],
];
for (const file of tracked) {
  if (/^\.dev\.vars|(^|\/)\.env(\.|$)/.test(file) && !file.endsWith('.example')) fail(`${file} is tracked by git; it may contain secrets.`);
  if (file.startsWith('node_modules/') || /\.(png|jpe?g|pdf|ico|woff2?)$/i.test(file)) continue;
  let text;
  try {
    text = readFileSync(join(ROOT, file), 'utf8');
  } catch {
    continue;
  }
  for (const [re, label] of SECRET_PATTERNS) if (re.test(text)) fail(`${file} appears to contain a ${label}.`);
}

// ---------------------------------------------------------------- report
for (const w of warnings) console.warn(`warn  ${w}`);
if (failures.length) {
  for (const f of failures) console.error(`FAIL  ${f}`);
  console.error(`\n${failures.length} configuration check(s) failed — build stopped, nothing will be deployed.`);
  process.exit(1);
}
console.log(`Configuration checks passed${production ? ' (production)' : ''}: ${migrations.length} migration(s), pricing consistent, no secrets tracked.`);

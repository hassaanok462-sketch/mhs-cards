// Shared helpers for the project scripts (Node.js, no dependencies).
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = fileURLToPath(new URL('..', import.meta.url));
export const PLACEHOLDER_DB_ID = '00000000-0000-0000-0000-000000000000';

/** Parse JSONC (comments + trailing commas) without a dependency. */
export function parseJsonc(text) {
  let out = '';
  let inStr = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    const n = text[i + 1];
    if (inStr) {
      out += c;
      if (c === '\\') { out += n; i++; } else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') { inStr = true; out += c; continue; }
    if (c === '/' && n === '/') { while (i < text.length && text[i] !== '\n') i++; out += '\n'; continue; }
    if (c === '/' && n === '*') { i += 2; while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i++; i++; continue; }
    out += c;
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, '$1'));
}

export function readWranglerConfig() {
  return parseJsonc(readFileSync(join(ROOT, 'wrangler.jsonc'), 'utf8'));
}

export function migrationFiles() {
  const dir = join(ROOT, 'migrations');
  return readdirSync(dir)
    .filter((f) => f.endsWith('.sql'))
    .sort()
    .map((name) => ({ name, sql: readFileSync(join(dir, name), 'utf8') }));
}

/** Strip SQL comments and string literals so keyword checks only see statements. */
function sqlStatementsOnly(sql) {
  return sql
    .replace(/--[^\n]*/g, ' ')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/'(?:[^']|'')*'/g, "''");
}

const DESTRUCTIVE_PATTERNS = [
  [/\bDROP\s+(TABLE|INDEX|VIEW|TRIGGER)\b/i, 'DROP'],
  [/\bALTER\s+TABLE\s+\S+\s+DROP\b/i, 'ALTER TABLE … DROP COLUMN'],
  [/\bALTER\s+TABLE\s+\S+\s+RENAME\b/i, 'ALTER TABLE … RENAME'],
  [/\bDELETE\s+FROM\b/i, 'DELETE'],
  [/\bTRUNCATE\b/i, 'TRUNCATE'],
  [/\bUPDATE\s+\S+\s+SET\b/i, 'UPDATE (rewrites existing rows)'],
  [/\bREPLACE\s+INTO\b|\bINSERT\s+OR\s+REPLACE\b/i, 'REPLACE (overwrites rows)'],
];

/** @returns {string[]} the destructive operations found in a migration */
export function destructiveOps(sql) {
  const body = sqlStatementsOnly(sql);
  return DESTRUCTIVE_PATTERNS.filter(([re]) => re.test(body)).map(([, label]) => label);
}

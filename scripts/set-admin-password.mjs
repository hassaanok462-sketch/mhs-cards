#!/usr/bin/env node
// Change the admin password (and optionally the admin email) on the live Worker.
//
//   npm run admin:password
//
// The password is typed at a hidden prompt, hashed locally (PBKDF2-SHA256,
// 20,000 iterations by default, random salt) and only the hash is uploaded as the Worker
// secret ADMIN_PASSWORD_HASH. Changing it signs out every existing session.

import { spawnSync } from 'node:child_process';
import { stdin, stdout } from 'node:process';
import { hashPassword } from '../src/lib/session.js';

function prompt(question, { hidden = false } = {}) {
  return new Promise((resolve) => {
    stdout.write(question);
    let value = '';
    const wasRaw = stdin.isRaw;
    if (hidden && stdin.isTTY) stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    const onData = (ch) => {
      for (const c of ch) {
        if (c === '\r' || c === '\n') {
          stdin.off('data', onData);
          if (hidden && stdin.isTTY) stdin.setRawMode(wasRaw);
          stdin.pause();
          stdout.write('\n');
          return resolve(value);
        }
        if (c === '\u0003') process.exit(130);
        if (c === '\u007f' || c === '\b') value = value.slice(0, -1);
        else value += c;
      }
    };
    stdin.on('data', onData);
  });
}

function putSecret(name, value) {
  const isWin = process.platform === 'win32';
  const res = spawnSync(isWin ? 'npx.cmd' : 'npx', ['wrangler', 'secret', 'put', name], { input: value, stdio: ['pipe', 'inherit', 'inherit'], shell: isWin });
  if (res.status !== 0) {
    console.error(`Failed to set ${name}.`);
    process.exit(res.status || 1);
  }
}

const password = await prompt('New admin password (min 10 characters): ', { hidden: true });
if (password.length < 10) {
  console.error('Password must be at least 10 characters.');
  process.exit(1);
}
const confirm = await prompt('Repeat password: ', { hidden: true });
if (confirm !== password) {
  console.error('Passwords do not match.');
  process.exit(1);
}
putSecret('ADMIN_PASSWORD_HASH', await hashPassword(password));
console.log('Admin password updated. All existing admin sessions are now signed out.');

import { cloudflareTest, readD1Migrations } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';
import { pbkdf2Sync, randomBytes } from 'node:crypto';

// Test-only admin password, hashed in the same format the Worker expects.
export const TEST_ADMIN_PASSWORD = 'Test-Only-Password-123';
const salt = randomBytes(16);
const b64url = (b) => b.toString('base64url');
const TEST_PASSWORD_HASH = `pbkdf2$20000$${b64url(salt)}$${b64url(pbkdf2Sync(TEST_ADMIN_PASSWORD, salt, 20000, 32, 'sha256'))}`;

// Tests run inside the real Workers runtime (workerd) with local D1 and a fake ImageKit,
// using the bindings from wrangler.jsonc. Each test file gets isolated storage.
export default defineConfig(async () => {
  const migrations = await readD1Migrations('./migrations');
  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: './wrangler.jsonc' },
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: migrations,
            // Test-only Access configuration; real values are Worker secrets.
            ACCESS_TEAM_DOMAIN: 'mhs-test.cloudflareaccess.com',
            ACCESS_AUD: 'test-aud-tag',
            ADMIN_EMAILS: 'owner@mhscards.test, second@mhscards.test',
            ADMIN_PASSWORD_HASH: TEST_PASSWORD_HASH,
            SESSION_SECRET: 'test-session-secret-0123456789abcdef0123456789',
            TEST_ADMIN_PASSWORD,
            // Test-only ImageKit key; outbound ImageKit calls are faked in test/setup.js.
            IMAGEKIT_PRIVATE_KEY: 'private_test-only-imagekit-key',
          },
        },
      }),
    ],
    test: {
      include: ['test/**/*.test.js'],
      setupFiles: ['./test/setup.js'],
    },
  };
});

import { cloudflareTest, readD1Migrations } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';

// Tests run inside the real Workers runtime (workerd) with local D1 and R2,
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

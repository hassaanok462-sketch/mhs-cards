import { applyD1Migrations } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { handleImageKit } from './fake-imagekit.js';

// Apply the real migrations to the isolated test database before each test file.
await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);

// Route ImageKit traffic to the in-memory fake. This replaces fetch directly
// (not with vi.spyOn), so vi.restoreAllMocks() in a test never removes it.
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => (await handleImageKit(input, init, env.IMAGEKIT_PRIVATE_KEY)) ?? realFetch(input, init);

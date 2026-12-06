# MHS Cards

Website, order system and admin dashboard for **MHS Cards**: premium matte PVC NFC business cards, delivered across Pakistan. Payment is **Cash on Delivery**.

Owner WhatsApp: **+92 314 9945969** ([wa.me/923149945969](https://wa.me/923149945969))
Live: https://mhs-cards.hassaanok462.workers.dev

---

## Architecture

```
            ┌──────────────── Cloudflare (one Worker: "mhs-cards") ────────────────┐
 Browser ──▶│  Static assets (./public) ── served directly from the edge             │
            │  /api/*  and  /admin*  ──▶  Worker (src/index.js)                     │
            │        ├─ D1  "mhs-cards-db"      orders, files, notes, audit, limits │
            │        └─ ImageKit (private files)  design uploads, signed access only │
            └────────────────────────────────────────────────────────────────────────┘
 /admin and /api/admin require the admin email + password login (signed session cookie).
```

**Why this design.** It's the simplest setup that does everything needed:

- **One Worker with Static Assets.** The website, API and admin deploy together, under one URL, in one deploy. Static files never touch the Worker, which keeps them fast and free.
- **No frameworks or runtime dependencies.** The site and admin are plain HTML/CSS/JS, and the Worker is plain ES-module JavaScript. The only dev dependencies are `wrangler`, `vitest` and `@cloudflare/vitest-plugin`, which is Cloudflare's supported Workers test integration.
- **D1 (SQLite)** fits relational order data and gives atomic batches for "order + file + audit event". Rate-limit counters live there too, so no extra paid product is needed.
- **ImageKit** stores uploads as **private files** (free plan, no card needed). ImageKit refuses unsigned requests; only the Worker can sign a short-lived URL, and files reach admins only through the authenticated admin API. R2 isn't used, so the whole stack runs on free plans.
- **Admin login** is email + password, checked by the Worker itself. Only a salted PBKDF2 hash of the password is stored, as a Worker secret. Sessions are signed HttpOnly cookies. Cloudflare Access can optionally be layered on top; the Worker verifies Access JWTs too.
- **Workers Builds** (Cloudflare's native Git integration) deploys on every push to `main`. No GitHub Actions are involved.

## Business rules (server-enforced)

| Package | Price |
|---|---|
| 1 card | Rs. 300 |
| Pack of 5 | Rs. 1,500 |
| Pack of 10 | Rs. 2,500 |
| Pack of 20 | Rs. 5,500 |
| Pack of 50 | Rs. 14,000 |
| Custom quantity | Rs. 300 per card |

- Prices live in `src/lib/pricing.js`, the single source of truth. **The browser's total is never trusted.** The server recalculates it from the quantity.
- A quantity equal to a pack size gets that pack's price, exactly as the order form shows. A package/quantity mismatch is rejected as tampering.
- Web orders are capped at 1,000 cards for abuse protection. Larger orders go through WhatsApp.
- `npm run check` fails the build if the website's displayed prices ever differ from the server's.

## Project layout

```
public/                  static site (served from the edge)
  index.html, 404.html, _headers, robots.txt, favicon.svg
  assets/site.{css,js}   website styles + form logic
  assets/admin.{css,js}  admin dashboard UI (no secrets; data comes from the protected API)
  admin/index.html       admin dashboard (Worker-gated)
src/
  index.js               router, admin page guard, cron handler
  routes/public.js       /api/health, /api/pricing, POST /api/orders
  routes/admin.js        /api/admin/* (stats, list/search, detail, update, notes, files)
  lib/                   pricing, validation, files (magic-byte sniffing), storage (ImageKit),
                         orders (D1), session/access (login), ratelimit, http helpers
migrations/              D1 schema migrations (additive only)
scripts/check-config.mjs config, pricing, migration-safety and secret checks
scripts/deploy.mjs       production deploy: safe migrations → wrangler deploy
test/                    102 tests run inside workerd with local D1 + a fake ImageKit
```

## API

| Method & path | Auth | Purpose |
|---|---|---|
| `GET /api/health` | – | Liveness + DB check + deployed version ID |
| `GET /api/pricing` | – | Price table |
| `POST /api/orders` | – | Create order (multipart form, `Idempotency-Key` header) |
| `POST /api/admin/login` | – | `{email, password}`, sets the session cookie (rate-limited) |
| `POST /api/admin/logout` | – | Clears the session cookie |
| `GET /api/admin/me` | Admin | Signed-in admin |
| `GET /api/admin/stats` | Admin | Totals, statuses, COD pending/collected |
| `GET /api/admin/orders?q=&status=&payment=&from=&to=&page=` | Admin | Search & filter |
| `GET /api/admin/orders/:orderNumber` | Admin | Detail + files + notes + history |
| `PATCH /api/admin/orders/:orderNumber` | Admin | `{status, paymentStatus, codAmountCollected}` |
| `DELETE /api/admin/orders/:orderNumber` | Admin | `{confirm: orderNumber}`: permanently deletes the order, its notes, history and ImageKit design files |
| `POST /api/admin/orders/:orderNumber/notes` | Admin | `{body}` internal note |
| `GET /api/admin/orders/:orderNumber/files/:id` | Admin | Stream private design file |

Order statuses: `new → confirmed → in_production → shipped → delivered` (or `cancelled`).
COD payment: `pending`, `collected` (with amount and time), or `refused`.

## Security

- **Validation:** all input is validated and normalised on the server: lengths, email, Pakistani and international WhatsApp numbers, integer quantities, and control characters stripped.
- **Duplicates:** the browser sends a UUID `Idempotency-Key`. A replay or a concurrent double-click returns the same order, backed by a unique constraint. An identical submission with a new key within 10 minutes is also treated as a duplicate.
- **Uploads:** max 8 MB. Only **PNG, JPEG, WebP and PDF** are accepted, decided by **magic bytes**, never by file name or MIME type. **SVG is rejected** (it can carry scripts). Files get random names in ImageKit, so customer file names never leave the database. They're served only to admins, with `nosniff`, a `sandbox` CSP and `no-store`; only PNG/JPEG/WebP preview inline, everything else downloads.
  - If the upload to ImageKit fails, no order is saved and the customer is told to retry or send the design on WhatsApp.
- **Admin auth:** login with email + password. The password is stored only as a PBKDF2-SHA256 hash (20,000 iterations by default, random salt; sized for the Workers Free 10 ms CPU limit, with login rate limits capping guessing) in the `ADMIN_PASSWORD_HASH` secret, and checked in constant time. Wrong email and wrong password give the same error. Logins are limited to 10 attempts per 15 minutes per IP, and 30 per email.
  - Sessions are HMAC-signed, 12-hour, `HttpOnly; Secure; SameSite=Strict` cookies. Changing the password signs out every session.
  - The dashboard HTML itself is gated (unauthenticated → `/admin/login`).
  - Missing configuration fails closed with a 503.
  - Optional Cloudflare Access JWTs are verified: RS256 signature, audience, issuer and expiry.
  - Either way, the email must be in `ADMIN_EMAILS`.
- **CSRF:** admin writes require same-origin `Origin` and `application/json`.
- **Rate limiting:** 5 orders per 10 minutes per IP, and 600 admin requests a minute. IPs are stored only as SHA-256 hashes.
- **Headers:** strict CSP (no inline scripts), HSTS, `X-Frame-Options: DENY`, `nosniff`, Referrer-Policy and Permissions-Policy.
- **No data leaks:** customer data is rendered with `textContent` only. Errors return generic messages plus a request ID; details go to Worker logs.
- **Secrets:** `ADMIN_EMAILS`, `ADMIN_PASSWORD_HASH`, `SESSION_SECRET` and `IMAGEKIT_PRIVATE_KEY` are Worker **secrets**. Nothing secret is in the repo, and `npm run check` scans tracked files for tokens and keys.

## Local development

```bash
npm ci
cp .dev.vars.example .dev.vars        # local-only settings (gitignored)
npm run db:migrate:local              # create local D1 tables
npm run dev                           # http://localhost:8787  (admin: http://localhost:8787/admin/)
```

`.dev.vars` sets `ENVIRONMENT=development` and `DEV_ADMIN_EMAIL`, which lets you use the admin dashboard on **localhost only**. The bypass needs all three of: development mode, the dev email, and a localhost host. Production config always says `production`, and a test proves the bypass can't work there.

## Testing

```bash
npm test          # 102 tests inside the Workers runtime (local D1, fake ImageKit, real migrations)
npm run check     # config, pricing consistency, migration safety, secret scan
npm run build     # bundles the Worker exactly as deploy would (dry run)
npm run verify    # all three — this is the Workers Builds build command
```

The tests cover pricing, validation, file sniffing, order creation, duplicate and concurrency protection, uploads, rate limits, the honeypot, password login (hashing, generic errors, rate limiting, cookie flags, tampered/expired/forged sessions, password-change logout), Access JWT verification (expired, wrong audience/issuer, forged signature, `alg=none`), the admin allow-list, CSRF, search/filter, status and COD updates, notes, private file access (signed ImageKit URLs, unsigned/tampered URLs refused), upload failure handling, SVG rejection, and cron cleanup.

## Cloudflare setup (one-time)

Account: the new MHS Cards Cloudflare account. Already created: Worker `mhs-cards` and D1 `mhs-cards-db` (ID in `wrangler.jsonc`).

1. **ImageKit** (free plan): the URL endpoint is in `wrangler.jsonc` (`IMAGEKIT_URL_ENDPOINT`). The private API key is the Worker secret `IMAGEKIT_PRIVATE_KEY` (already set). After regenerating the key in ImageKit → Developer options, update it with `npx wrangler secret put IMAGEKIT_PRIVATE_KEY`.
2. **Admin login secrets** (never committed; already set for production):
   - `ADMIN_EMAILS`: the admin login email(s), comma-separated
   - `SESSION_SECRET`: 32+ random characters used to sign session cookies
   - `ADMIN_PASSWORD_HASH`: the PBKDF2 hash of the admin password
3. **Change the admin password** at any time. You'll need to sign in with `npx wrangler login` first:
   ```bash
   npm run admin:password      # hidden prompt; uploads only the hash; signs out all sessions
   ```
   To change the admin email: `npx wrangler secret put ADMIN_EMAILS`.
4. **Workers Builds** (Dashboard → Workers & Pages → mhs-cards → Settings → Build):
   - Git repository: `hassaanok462-sketch/mhs-cards`, production branch: `main`
   - Build command: `npm run verify`
   - Deploy command: `npm run deploy`

## Deployment

The normal flow is **push to `main` → Workers Builds runs `npm run verify` → if it passes, `npm run deploy`**. If any check or test fails, the build stops and nothing is deployed. The failed build and its log appear under Workers & Pages → mhs-cards → Deployments/Builds.

`npm run deploy` (`scripts/deploy.mjs`) does four things:
1. Re-runs the config checks in production mode. A placeholder database ID fails the deploy.
2. Lists D1 migrations not yet applied to the remote database.
3. **Refuses to deploy** if any pending migration is destructive (`DROP`, `DELETE`, `UPDATE`, `ALTER … DROP/RENAME`, `TRUNCATE`, `REPLACE`).
4. Applies the pending additive migrations, then runs `wrangler deploy` for the Worker and site together.

Verify a deploy: `curl https://mhs-cards.hassaanok462.workers.dev/api/health` should return `"ok":true` with the new `version` ID.

### Database migrations

- Add a new numbered file (`migrations/0002_….sql`). Never edit an applied migration.
- Keep migrations **additive**: `CREATE TABLE/INDEX IF NOT EXISTS`, `ALTER TABLE … ADD COLUMN`. Test them with `npm run db:migrate:local` and `npm test`.
- A destructive change has to be done by hand. Back up first (`npx wrangler d1 export mhs-cards-db --remote --output backup.sql`, and keep that file out of git), apply it manually, and review it with the owner. D1 Time Travel can restore the database to any point in the last 7 days on the Free plan (30 on Paid).

## Free plan

Everything runs on free tiers: Workers Free (100,000 requests/day, 10 ms CPU per request; static pages don't count), D1 Free (5 GB), and ImageKit Free. If a free limit is reached, Cloudflare returns errors until the daily reset; nothing is billed and no card is on file. The deploy check fails if an R2 binding is ever added back.

## Remaining limitations

- No automatic email or WhatsApp notification to the owner when an order arrives. The owner checks the dashboard; the customer is prompted to message on WhatsApp. Adding Cloudflare Email Routing or a WhatsApp Business API would need an account and setup.
- No order export (CSV) yet.
- Rate limiting is per IP in D1, which is fine at this scale. For heavy abuse, add Cloudflare Turnstile to the form.
- Google Fonts are loaded from Google's CDN. Self-host them to remove the third-party request.

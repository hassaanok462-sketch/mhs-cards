# MHS Cards

Website for **MHS Cards**: premium matte PVC NFC business cards, delivered across Pakistan. Payment is Cash on Delivery.

Owner WhatsApp: **+92 314 9945969** ([wa.me/923149945969](https://wa.me/923149945969))

## Current phase: static website

This branch has the public website only. It's plain HTML, CSS and JavaScript, with no framework and no build step:

```
public/
  index.html        # the website
  404.html          # not-found page
  assets/site.css   # styles (black & gold identity)
  assets/site.js    # pricing ↔ form sync, validation, mobile menu
  _headers          # security headers (CSP, HSTS, nosniff…)
  favicon.svg, robots.txt
wrangler.jsonc      # Cloudflare Workers static-assets config
```

Until the order API is live, a submitted order opens WhatsApp with the order details already filled in. Nothing is lost, and the owner confirms every order personally.

**Phase 2 (coming next)** adds the order API (Cloudflare Workers), the D1 order database, private R2 design uploads, and an admin dashboard protected by Cloudflare Access. It deploys from the same repository to the same Worker.

## Pricing (confirmed)

| Package | Price |
|---|---|
| 1 card | Rs. 300 |
| Pack of 5 | Rs. 1,500 |
| Pack of 10 | Rs. 2,500 |
| Pack of 20 | Rs. 5,500 |
| Pack of 50 | Rs. 14,000 |
| Custom quantity | Rs. 300 per card |

## Run locally

```bash
npx wrangler dev        # http://localhost:8787
```

Or just open `public/index.html` in a browser.

## Deploy (Cloudflare Workers Builds — automatic on push)

One-time setup in the Cloudflare dashboard:

1. **Workers & Pages → Create → Import a repository**, then authorise the Cloudflare GitHub app for `hassaanok462-sketch/mhs-cards`.
2. Project name: `mhs-cards` (it must match `name` in `wrangler.jsonc`).
3. Production branch: `main`.
4. Build command: *(leave empty)*.
5. Deploy command: `npx wrangler deploy`.
6. Save and deploy.

After that, every push to `main` deploys automatically. Pushes to other branches create preview builds only if you turn that on.

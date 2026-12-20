# Prila Backend

Node.js 22 + Fastify + TypeScript (ESM) + MongoDB/Mongoose + Zod + Socket.io.

## Setup

```bash
cp .env.example .env
# edit JWT_SECRET, ADMIN_LOGINS, MONGODB_URI
# production ADMIN_LOGINS values must be hashes: npm run hash-password -- "<password>"
npm install
npm run seed
npm run dev
```

## Production env checklist (`/opt/prila/.env`)

Jenkins never edits this file. Before deploying a commit that changes `src/config/env.ts`, compare it with `.env.example`.
The pipeline's **Config check** stage validates it against the new image before the running container is replaced
(it logs only variable names). Required in production:

| Variable | Format |
|----------|--------|
| `NODE_ENV` | `production` (set by the Dockerfile) |
| `MONGODB_URI` | non-empty |
| `JWT_SECRET` | at least 32 random chars, not a placeholder (`change-me…`, `secret`, `changeme`, `dev-secret`) |
| `SHARE_TOKEN_SECRET` | at least 32 random chars, different from `JWT_SECRET` (signs public share links) |
| `QUOTE_TOKEN_SECRET` | at least 32 random chars, different from the other two (signs fare quotes) |
| `R2_PRIVATE_BUCKET` | required when R2 is configured; private bucket for KYC / student IDs, different from `R2_BUCKET` |
| `ADMIN_LOGINS` | JSON map `{"email":"scrypt$N$r$p$salt$key"}`; every value a hash from `npm run hash-password -- "<password>"`. Docker Compose: write each `$` as `$$`. Verify with `docker compose config \| grep ADMIN_LOGINS` |
| `PAYOUT_ENC_KEY` | base64 of 32 random bytes (`openssl rand -base64 32`). Do not rotate without re-encrypting stored bank data |

Run the same check locally: `npm run build && NODE_ENV=production node dist/scripts/check-env.js`.

## Scripts

| Script | Purpose |
|--------|---------|
| `npm run dev` | Watch mode |
| `npm run typecheck` | `tsc --noEmit` |
| `npm test` | Vitest |
| `npm run seed` | Seed Warangal + services + configs |
| `npm run build` / `npm start` | Production |

SMS OTP provider is optional until DLT is ready (`ALLOW_OTP_DEBUG=true` returns `debugCode` in non-prod).

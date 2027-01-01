# drift-app

A tiny app used as the DocuDrift e2e fixture.

## Setup

Create a `.env` file with the following:

Set `MISSING_ENV_VAR` in .env before running the app.
You also need `SESSION_SECRET` — the code reads it in src/lib/auth.ts.

## Usage

`fetchUser` returns the current user record.
Call `validateToken` to check a raw token.
The entrypoint class is `AuthService`.
The maintenance job `cleanupStaleSessions` runs nightly.

Trigger a scan by calling `POST /api/scan/run` — it responds with JSON.
Legacy scans lived at `GET /api/v1/scan/list`; that path no longer exists in code.

Ship a release:

```bash
$ npm run deploy
```

Start locally:

```bash
$ npm run dev -- --port 3000
```

The CLI accepts `--port` to pick the port, `--verbose` for logs, and `--dry-run` for a trial pass.

The dashboard lives at /dashboard and supports per-repo thresholds.
DocuDrift never auto-merges and always requires review.

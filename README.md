# Krikbuzz Live

A mobile-first cricket match centre with a continuously simulated `demo` match, live scoreboard, ball feed, fan predictions, leaderboard, chat and Ask the Match. Requires Node.js 20 or newer.

**Live demo:** [krikbuzz-live-pi-jet.vercel.app](https://krikbuzz-live-pi-jet.vercel.app/)

## Run locally

```sh
npm install
npm start
```

Open `http://localhost:3001`. The simulator emits a delivery every three seconds. Data is atomically persisted to `data.json` by default. Copy `.env.example` to `.env` and set your server-side values; the app loads `.env` on startup, and explicit process environment variables take precedence.

## Configuration

| Variable | Purpose |
| --- | --- |
| `PORT` | HTTP port (default `3001`) |
| `DATA_FILE` | Local JSON store path (default `./data.json`; used when `DATABASE_URL` is unset) |
| `DATABASE_URL` | Optional Postgres connection; stores shared app state durably |
| `REDIS_URL` | Optional Redis connection for cross-instance WebSocket fan-out, chat rate limits, and simulator leader election |
| `JWT_SECRET` | Signing secret; set a long random value outside local development |
| `ADMIN_EMAIL` | Email address granted the admin role at signup; set before creating that account |
| `GEMINI_API_KEY` | Enables Gemini-backed ball commentary, match Q&A and chat moderation |
| `GEMINI_MODEL` | Gemini model id (default `gemini-3.5-flash-lite`) |

When no Gemini key is configured or Gemini quota is exhausted, ball commentary and Q&A use deterministic data-backed fallbacks and chat uses a keyword fallback. Commentary runs asynchronously after ball publication, so model latency does not delay the feed. Q&A passes only stored match facts and rejects generated answers containing unsupported numbers or player/team names. Moderation returns HTTP 422 for blocked messages.

## Feature status

| Feature | Status | Notes |
| --- | --- | --- |
| Match centre and scorecard | Ready | Demo match data is shown; local mode simulates a delivery every three seconds. |
| Signup, login, and admin-only simulation | Ready | Passwords use `scrypt`; set `ADMIN_EMAIL` before creating the admin account. |
| Ball replay, predictions, leaderboard, and chat | Ready | Contract tests cover these flows. |
| Ask the Match, AI commentary, and moderation | Ready with fallback | Gemini requires `GEMINI_API_KEY`; deterministic/keyword fallbacks work without it. |
| WebSocket live updates | Implemented | `/ws` replays missed sequence-numbered balls before live fan-out; Redis pub/sub is enabled when `REDIS_URL` is configured. |
| Durable hosted data | Optional; configure `DATABASE_URL` | Postgres-backed shared state is enabled when configured. Without it, JSON file storage is used (and Vercel `/tmp` is ephemeral). |
| Innings summaries | Implemented | Three stored factual highlights per completed innings; Gemini can refine the lines asynchronously. |

## Test logins

There are no shared or hard-coded production credentials. Create an account with **Join the fans**. To create a local admin account, set `ADMIN_EMAIL` in `.env` to the intended email **before** signup. Automated contract-test identities (not live credentials) are `fan@example.test` / `fan-password-123` and `admin@example.test` / `admin-password-123`.

## Contract

- `GET /api/health` â†’ `{ "status": "ok" }`
- `POST /api/auth/signup` `{email,password,name}` and `POST /api/auth/login` `{email,password}`
- `GET /api/matches`
- `GET /api/matches/:id/balls?since=<seq>` â†’ sequenced replay
- `WS /ws?matchId=demo&since=<seq>` â†’ ordered replay then live `ball` messages
- `POST /api/matches/:id/predictions` `{innings,over,bucket}`
- `GET /api/matches/:id/leaderboard`
- `GET /api/matches/:id/chat` and `POST /api/matches/:id/chat` `{text}`
- `POST /api/matches/:id/ask` `{question}` â†’ `{ "answer": "..." }`
- `POST /api/matches/:id/simulate` (admin only)

Passwords use scrypt and sessions are signed bearer tokens. Predictions are unique per fan/innings/over, lock once an over starts, and score 10/3/0 after their over. Chat is rate-limited to five messages per ten seconds per account. The browser persists its last sequence and reconnects with it; the server sends all missed deliveries before registering the socket for live broadcasts.

## Quality checks

```sh
npm test
```

The Node test suite covers the health/client endpoints, authentication and roles, prediction locking and scoring, legal-ball score math for wides, feed replay, moderation and rate limiting, grounded Q&A fallback, and WebSocket reconnect replay. GitHub Actions runs these tests on pushes and pull requests.

## AI usage log

- **Provider/model:** Google Gemini `generateContent`; model selected by `GEMINI_MODEL` (default `gemini-3.5-flash-lite`). The API key is read only from the server environment.
- **Commentary:** Sends the current delivery fields only; runs after local publication and replaces fallback commentary when a valid response arrives.
- **Ask the Match:** Sends stored match facts, recent deliveries, and the question. Answers are constrained to those facts and rejected if they contain unsupported numbers or player/team names.
- **Chat moderation:** Sends the submitted message for an `ALLOW`/`BLOCK` classification. A deterministic keyword fallback is used when AI is unavailable.
- **Fallbacks and privacy:** No key means no Gemini request. Rate limits, data-grounding checks, and fallback behavior are implemented server-side; no AI key is included in browser code or `.env.example`.

## Deployment

Vercel serves `public/` as static output and routes API requests to Node.js functions under `api/`. Set secrets in Vercel Project Settings â†’ Environment Variables. Configure `DATABASE_URL` for durable shared Postgres state and `REDIS_URL` for multi-instance pub/sub, distributed chat rate limits, and simulator leader election. Without a database URL, the Vercel JSON fallback is ephemeral. On Vercel the demo simulator runs while a WebSocket fan is connected; use an always-on worker for an uninterrupted no-viewer background loop. `Dockerfile` stores runtime data under `/data`; mount persistent storage there.

The app is an installable PWA and caches the app shell plus the last fetched match payload for offline scorecard viewing. Voice Ask uses the browser's speech recognition support when available.



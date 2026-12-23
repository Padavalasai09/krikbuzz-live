# Krikbuzz Live

A mobile-first cricket match centre with a continuously simulated `demo` match, live scoreboard, ball feed, fan predictions, leaderboard, chat and Ask the Match. Requires Node.js 20 or newer.

## Run locally

```sh
npm install
npm start
```

Open `http://localhost:3000`. The simulator emits a delivery every three seconds. Data is atomically persisted to `data.json` by default. Copy `.env.example` to `.env` and set your server-side values; the app loads `.env` on startup, and explicit process environment variables take precedence.

## Configuration

| Variable | Purpose |
| --- | --- |
| `PORT` | HTTP port (default `3000`) |
| `DATA_FILE` | Persistent JSON store path (default `./data.json`) |
| `JWT_SECRET` | Signing secret; set a long random value outside local development |
| `ADMIN_EMAIL` | Email address granted the admin role at signup; set before creating that account |
| `GEMINI_API_KEY` | Enables Gemini-backed ball commentary, match Q&A and chat moderation |
| `GEMINI_MODEL` | Gemini model id (default `gemini-3.5-flash-lite`) |

When no Gemini key is configured or Gemini quota is exhausted, ball commentary and Q&A use deterministic data-backed fallbacks and chat uses a keyword fallback. For the AI requirements in the brief, configure a key with available quota. Commentary runs asynchronously after ball publication, so model latency does not delay the feed. Q&A passes only stored match facts and rejects generated answers containing unsupported numbers or player/team names. Moderation returns HTTP 422 for blocked messages.

## Contract

- `GET /api/health` → `{ "status": "ok" }`
- `POST /api/auth/signup` `{email,password,name}` and `POST /api/auth/login` `{email,password}`
- `GET /api/matches`
- `GET /api/matches/:id/balls?since=<seq>` → sequenced replay
- `WS /ws?matchId=demo&since=<seq>` → ordered replay then live `ball` messages
- `POST /api/matches/:id/predictions` `{innings,over,bucket}`
- `GET /api/matches/:id/leaderboard`
- `GET /api/matches/:id/chat` and `POST /api/matches/:id/chat` `{text}`
- `POST /api/matches/:id/ask` `{question}` → `{ "answer": "..." }`
- `POST /api/matches/:id/simulate` (admin only)

Passwords use scrypt and sessions are signed bearer tokens. Predictions are unique per fan/innings/over, lock once an over starts, and score 10/3/0 after their over. Chat is rate-limited to five messages per ten seconds per account. The browser persists its last sequence and reconnects with it; the server sends all missed deliveries before registering the socket for live broadcasts.

## Quality checks

```sh
npm test
```

The Node test suite covers the health/client endpoints, authentication and roles, prediction locking and scoring, legal-ball score math for wides, feed replay, moderation and rate limiting, grounded Q&A fallback, and WebSocket reconnect replay. GitHub Actions runs these tests on pushes and pull requests.

## Deployment

Use a single application instance with a persistent mounted data directory for the built-in JSON store. `Dockerfile` stores runtime data under `/data`; mount persistent storage there. For multi-instance/high-volume deployments, replace the JSON store with a shared database, move rate limiting to Redis, use Redis pub/sub for socket fan-out, and elect one simulator leader. The demo server is not designed for 100,000 concurrent clients or multi-process file writes.

The app is an installable PWA and caches the app shell plus the last fetched match payload for offline scorecard viewing. Voice Ask uses the browser's speech recognition support when available.

# Architecture

## Runtime overview

```mermaid
flowchart LR
  Browser[Mobile-first PWA] -->|HTTP /api/*| API[Vercel function adapters]
  Browser <-->|WebSocket /ws; since sequence| WS[WebSocket hub]
  API --> Core[server.js domain/API]
  WS --> Core
  Core -->|DATABASE_URL| PG[(Postgres shared state)]
  Core -->|REDIS_URL pub/sub + leader lock| Redis[(Redis)]
  Core -->|optional generateContent| Gemini[Google Gemini]
  Core -->|local fallback| JSON[(Atomic JSON file)]
  Worker[Always-on local/worker simulator] --> Core
```

The browser is served from `public/`. Local `server.js` owns HTTP, WebSocket, and a three-second simulator. On Vercel, files under `api/` are thin adapters to the same HTTP handler; `/ws` rewrites to `api/ws.js`. The hosted demo timer is started while a WebSocket fan is connected. A continuously running background simulator with no viewers needs an always-on worker because request-driven functions can be suspended.

## Data model

The app persists one state document. Local mode writes it atomically as JSON. With `DATABASE_URL`, Postgres stores it in `krikbuzz_app_state` and uses a row lock to merge writes from instances. The document contains:

| Field | Contents | Important relationships |
| --- | --- | --- |
| `users` | ID, name, email, role, scrypt salt/hash, creation time | Roles are `fan` or `admin`; signup assigns admin only to configured `ADMIN_EMAIL`. |
| `balls` | Global sequence, innings/over/ball, batter/bowler, runs/extras, wicket, commentary | Increasing sequence supports ordered replay after client `since`. Legal-ball count excludes wides/no-balls. |
| `predictions` | User ID/name, innings, over, bucket, points | Unique per user/innings/over; locked after an over starts; scores 10/3/0. |
| `chat` | Match ID, user ID/name, text, creation time | Five messages per ten seconds; Redis-backed when configured. |
| `inningsSummaries` | Innings and three highlights | Factual fallback is immediate; Gemini refinement is asynchronous. |
| `match` | Teams, venue, format, innings, batting/bowling, target | Scoreboard derives from stored balls. |
| `nextSeq` | Next global delivery sequence | Increased per delivery. |

## Realtime and simulator

A reconnecting WebSocket receives every stored delivery with `seq > since` in ascending sequence order before it is added to that instance's live-client set. Live balls are published locally and, when `REDIS_URL` is configured, through the `krikbuzz:events` Redis channel to other instances. Redis also carries chat/prediction events. A Redis key with a short lease elects one connected instance to emit demo balls. Without Redis, one process is supported. The browser persists its last processed sequence and reconnects from there.

## Trade-offs

- The single JSONB state document keeps this demo small and permits straightforward persistence, but it is not a normalized high-write production schema. For high-volume production, split users, balls, predictions, and chat into indexed relational tables.
- Postgres and Redis are optional and must be supplied via environment variables; the Vercel `/tmp` JSON fallback is not durable or shared.
- Gemini is server-side and optional. Ball commentary and summaries never block ball publication; deterministic data-backed output remains available if model calls fail. Q&A only answers from stored facts, validates generated names/numbers, and otherwise returns a data-limit response.
- Passwords use scrypt and bearer tokens are HMAC signed. Set a strong `JWT_SECRET` in hosted environments.

## API surface

The exact route names and payloads are documented in [README.md](./README.md#contract). Vercel's `api/` files are adapters; domain rules remain in `server.js` so local and hosted HTTP behavior share one implementation.

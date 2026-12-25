# Architecture

## Runtime overview

```mermaid
flowchart LR
  Browser[Browser: static PWA] -->|HTTP /api/*| Router[Vercel API function routes]
  Browser <-->|WebSocket /ws| WS[Vercel WebSocket function route]
  Router --> Core[server.js: API and domain logic]
  WS --> Core
  Core --> Store[(JSON store)]
  Core -->|Optional generateContent| Gemini[Google Gemini API]
  Local[Local Node HTTP server] --> Core
  Local -->|WebSocket upgrade| WSCore[ws package]
  WSCore --> Core
```

The browser is served from `public/`. In local mode, `server.js` owns the HTTP listener, WebSocket upgrade, and optional three-second demo simulator. On Vercel, files under `api/` export function handlers and delegate HTTP handling to the same server request listener. The `/ws` rewrite targets `api/ws.js`.

## Data model

The demo store is one JSON document with these top-level collections/values:

| Field | Contents | Important relationships |
| --- | --- | --- |
| `users` | ID, display name, email, role, scrypt salt/hash, creation time | Email is checked for uniqueness at signup. Roles are `fan` or `admin`. |
| `balls` | Sequenced delivery, innings/over/ball, batter/bowler, runs/extras, wicket, commentary, timestamp | `seq` is monotonic; feeds replay deliveries after a client-provided sequence. |
| `predictions` | User ID/name, innings, over, bucket, points, creation time | One prediction per user/innings/over; scoring is 10/3/0 after an over completes. |
| `chat` | Match ID, user ID/name, text, creation time | Read feed is limited to the most recent 100 messages. |
| `match` | Match ID, status, teams, venue, format, innings, batting/bowling, target | Current scoreboard is derived from the `balls` collection. |
| `nextSeq` | Next ball sequence number | Advanced when a delivery is emitted. |

The persisted file is written through a serialized promise queue and a temporary-file rename. This protects local single-process writes from partial-file updates; it is not a multi-process transaction system.

## Trade-offs and limits

- **Small demo footprint:** built-in Node HTTP server, `ws`, and a JSON file keep local setup simple. A relational/shared database is the next step for durable hosted data.
- **Vercel serverless:** functions may scale across instances and `/tmp` does not provide durable shared state. The current JSON store must not be treated as production persistence. The local timer simulator does not run continuously in request-driven functions.
- **Live transport:** local WebSocket support is implemented using `ws`. Hosted WebSocket upgrade behavior depends on the Vercel runtime and plan; use a managed realtime service or polling if the deployment does not retain upgrades.
- **AI:** Gemini is optional and server-side. Deterministic answers/commentary and keyword moderation keep core demo flows available without a key or when the model request fails.
- **Security:** passwords are scrypt-hashed and JWT-like bearer sessions are HMAC-signed. The built-in file store, in-memory rate limiting, and single-process assumptions are intentionally demo-scale.
- **Scale:** use a shared database, distributed rate limit storage, shared pub/sub for fan-out, and a single simulator leader before running multiple application instances.

## API surface

The public route names and request contracts are documented in [README.md](./README.md#contract). Vercel's files under `api/` are thin adapters; domain rules remain in `server.js` so local and hosted HTTP behavior share one implementation.

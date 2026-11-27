# LingoLine (repo `caller`) — Live Phone Translator SaaS

LingoLine (lingoline.net, formerly branded "Caller") is a B2C SaaS: an AI interpreter
that joins phone calls and translates both sides live. Deployed as a Docker Compose
stack on a Mac mini (`ssh macmini`), fronted by Cloudflare Tunnel. The repo, DB, and
container names still use the historical `caller` identifiers — only the user-facing
brand is LingoLine.

## Project Structure

```
packages/
  backend/                Fastify API + Twilio + Grok + workers
    src/
      config/             env, db, redis, pricing, languages
      db/schema.ts        Drizzle schema (single source of truth)
      lib/                crypto, phone, errors, error-tracker
      middleware/         JWT auth (user + API-key), Twilio signature
      models/types.ts     shared TS types
      realtime/           Socket.IO server + io accessor + call event bus
      routes/             Fastify route plugins (one dir per resource)
      services/           business logic (36 modules)
      workers/            BullMQ background workers
      server.ts           bootstrap
  frontend/               Next.js 15 dashboard + public pages
    src/app/              App Router — landing, dashboard, admin, translate
  mcp-server/             stdio MCP server for external agents (@modelcontextprotocol/sdk)
supabase/migrations/      raw SQL migrations (00001 → 00027)
nginx/                    nginx reverse-proxy config used in docker-compose
docs/                     PRDs (RU + EN)
docker-compose.yml        postgres + redis + minio + backend + frontend + nginx
```

## Tech Stack (verified against package.json — Apr 2026)

**Backend** — Node 20+, TypeScript 5.7
- `fastify@5.2` + `@fastify/websocket` + `@fastify/cors` + `@fastify/helmet` + `@fastify/rate-limit` + `@fastify/multipart`
- `pg@8.20` (raw connection) + `drizzle-orm@0.45` (queries — never use raw `pool.query()`)
- `ioredis@5.6` + `bullmq@5.40` (background jobs)
- `socket.io@4.8` (real-time push to dashboard / live translate page)
- `minio@8.0` (call recording storage)
- `twilio@5.5` (telephony)
- `@anthropic-ai/sdk@0.39`, `openai@4.85` (Anthropic + OpenAI; xAI Grok via the OpenAI-compatible endpoint, now sandbox-trainer only)
- `tinyld@1.3` (language detection — used by the translator for direction)
- `onnxruntime-web@1.30` (Silero VAD for the consecutive translator, WASM — works on alpine)
- `zod@3.24` (input validation on every route)
- `jose@6.2` (JWT)

**Frontend** — Node 20+, Next.js 15.2, React 19
- Tailwind CSS 4 (PostCSS-based, no shadcn/ui despite older docs)
- `@twilio/voice-sdk` (browser softphone for the dialer)
- `socket.io-client@4.8`

**MCP server** — `@modelcontextprotocol/sdk@1.7`, stdio transport.

## Three Call Modes (key mental model)

The codebase has three independent call paths. They share Twilio + recording + post-call
analytics, but the live audio handling is completely different in each. Knowing which path
a piece of code lives in saves hours.

### 1. AI Agent calls (most of the platform)
Inbound or outbound business calls handled by an AI agent.
- **Pipeline:** Deepgram STT → Claude/GPT LLM → xAI Grok / OpenAI TTS, orchestrated turn-by-turn
- **Entry:** `routes/webhooks/twilio.ts` (inbound) / `services/mission.service.ts` (outbound)
- **Core:** `services/call-orchestrator.ts` (turn loop, barge-in, filler handling)
- **Audio:** `routes/webhooks/media-stream.ts` (Twilio Media Stream WebSocket)

### 2. Translator (Live Translator product)
Real-time phone interpretation. **Single-leg speakerphone model — see section below.**
- **Pipeline:** consecutive interpreter — see "Translator Architecture"
- **Entry:** `routes/webhooks/twilio.ts` inbound handler when caller's number matches a
  workspace's translator phone
- **Core:** `services/consecutive/translator.ts` (`ConsecutiveTranslator` class)

### 3. Dialer voice-translate / copilot
Operator at the dashboard dials out to a callee; live captions + suggestions in the UI.
- **Pipeline:** Deepgram STT per leg, OpenAI/Claude for translation/suggestions
- **Entry:** dashboard dialer triggers an outbound call; second leg dialed via Twilio
- **Core:** `services/live-translate.service.ts`
- **Audio:** has TWO real Twilio legs (`operatorSocket` / `calleeSocket` in
  `routes/webhooks/media-stream.ts`) — actual per-leg streams, unlike the Translator product

Don't conflate Translator (#2) and Dialer voice-translate (#3) — same Russian word
"переводчик", completely different code paths.

## Backend Layout

**Services (`src/services/`)** — most logic lives here.

| Group | Modules |
|---|---|
| Calls | `call.service`, `call-orchestrator`, `session-finalizer.service` |
| Translator | `consecutive/*`, `stealth-translator`, `live-translate.service` |
| Voice providers | `stt.service` (Deepgram, Whisper), `tts.service` (xAI Grok, OpenAI, Twilio), `llm.service` (Anthropic, OpenAI, xAI) |
| Telephony | `telephony.service` (Twilio client, outbound dial, AMD), `prompt-builder.service` |
| Missions | `mission.service`, `mission-failure.service` |
| Memory + KB | `memory.service`, `knowledge.service` (RAG) |
| Workspace | `workspace.service`, `agent.service`, `api-key.service`, `provider.service`, `credential-resolver.service` |
| Billing | `billing.service`, `stripe.service`, `stripe-connect.service` |
| Integrations | `telegram.service`, `telegram-commands.service`, `sms.service`, `email.service`, `webhook.service`, `connector.service`, `external-handoff.service` |
| Admin / ops | `audit.service`, `recording-storage.service` (MinIO), `upload.service`, `resource-limits.service`, `active-sessions.service` |

**Routes (`src/routes/`)** — Fastify plugins, mounted under `/api/<resource>`.
14 groups: `admin`, `audit`, `auth`, `billing`, `calls`, `contact`, `memory`, `oauth`,
`support`, `telephony`, `translator`, `webhook-endpoints`, `webhooks`, `workspaces`.
(The agent-platform groups — `agents`, `connectors`, `knowledge`, `missions`,
`prompt-packs`, `skill-packs` — were removed in the translator-only split.)

The `/webhooks/*` group is special: receives Twilio + Telegram callbacks, no
auth middleware (signed by source).

**Workers (`src/workers/`)** — BullMQ jobs on Redis.
- `post-call.worker.ts` — runs after each call: summary, action items, sentiment, QA
  scoring, mission-status update, Telegram report
- `mission-scheduled.worker.ts` — fires postponed mission calls at their scheduled time
  (replaced an in-memory `setTimeout` map that lost jobs on restart)

**Realtime (`src/realtime/`)** — Socket.IO server.
- `socket-server.ts` — auth (JWT or share token), room joins (workspace, call, translate)
- `io.ts` — global accessor (`getIo()`), used across services to push events
- `call-events.ts` — internal EventEmitter for transcript / call-ended events

**Important:** Socket.IO transport is **forced to long-polling only** because Cloudflare
Tunnel breaks WebSocket frames. Avoid `.volatile.emit()` for any user-visible event —
volatile messages are silently dropped between polls. Volatile is fine for raw audio
buffers and rapidly-updated stats.

## Frontend Layout

Next.js 15 App Router. Public pages: `_landing`, `pricing`, `docs`, `blog`, `terms`,
`privacy`, `acceptable-use`, `login`, `oauth`, `onboarding`. Authenticated:
`dashboard/*`, `admin/*`. Special: `translate/[token]/page.tsx` (public live-translate
viewer accessed via share token, no JWT).

Dashboard has 14 pages: agents, audit, billing, calls, connectors, dialer, help,
knowledge, missions, prompts, settings, skills, translator. Plus per-call live
(`calls/[id]/live`) and translate (`calls/[id]/translate`) views.

Tailwind 4 with custom CSS variables (`--th-*`) for theming.

## Database

PostgreSQL 16 with `pgvector` (image: `pgvector/pgvector:pg16`).

- **Schema:** `packages/backend/src/db/schema.ts` — single source of truth, Drizzle
  table definitions. Migrations in `supabase/migrations/*.sql` are raw SQL applied at
  deploy time via `node dist/migrate.js`. JSONB column changes (e.g. extending
  `mission.outcome`) don't need a migration — extend by convention with TypeScript types.
- **Migration runner:** `dist/migrate.js` is a built step from `src/migrate.ts`. Run
  inside the backend container: `docker compose exec -T backend node dist/migrate.js`.
- **Connection:** `config/db.ts` exports `db` (Drizzle instance) and `pool` (raw pg pool
  for migrations / transactional needs).

## Key Conventions

- **All DB access goes through Drizzle** (`db` from `config/db.ts`). Never use raw
  `pool.query()` in business code.
- **Workspace isolation:** every query must be scoped to `workspace_id`. The
  `authenticateAny` / `authenticateUser` middleware sets `request.auth.workspaceId` —
  always include it in `where(eq(table.workspace_id, request.auth.workspaceId))`.
- **API keys** are SHA-256-hashed; lookups use a `mcp_xxxxxxxx...` prefix index.
- **Provider credentials** are AES-256-GCM encrypted at rest (`lib/crypto.ts`).
- **Input validation:** every route body/params/query goes through Zod.
- **No raw secrets in code.** Twilio / xAI / OpenAI / Anthropic / Telegram credentials
  live in `provider_credentials` (encrypted).
- **Provider management is centralized under one platform admin** (`users.is_admin`):
  - The admin is the single account that manages all infrastructure providers via the
    `/admin/providers` panel. Distinct from workspace `role='owner'` (every signup owns
    their own workspace). `requireAdmin` middleware gates `/api/admin/*`.
  - All infra-provider creds (twilio, xai, openai, anthropic, deepgram, elevenlabs) live
    in the admin's workspace and are resolved via `credential-resolver.service.ts` →
    `getAdminWorkspaceId()`. Consumers keep a `workspaceId` arg but it's ignored.
  - **Telegram is the carve-out** — per-workspace (its cred carries a per-user `chat_id`),
    fetched via direct queries, never the resolver. Stripe is platform-level via
    `platform_settings.platform_stripe_workspace_id`.
  - There is no per-workspace BYOK or `platform|own` mode anymore; billing always charges
    (admin's own usage exempt). The `provider_config` column is retained but unused.

## Translator Architecture (important — easy to get wrong)

The Translator product is a **single-leg speakerphone**
model, not a 3-way conference bridge:

- Translator user dials their workspace's Twilio number → `<Connect><Stream/>` ships
  their mic to the backend WS. There is **no** outbound `client.calls.create` to a
  second party in this flow.
- Both speakers must be physically near the same phone (speakerphone). Both voices
  arrive mixed on a single audio stream.
- Direction (who said what) is detected from the transcript, not from per-leg streams:
  by the alphabet in the consecutive engine (below), via `tinyld` with family-aware
  mapping (ru↔uk, es↔gl/ca…) in the Deepgram cascade.

Voice modes run the **consecutive interpreter** ported from aidispatch
(`services/consecutive/`, reference `~/aidispatch` @ 9e4b1eb, release 2.29.0):

- Silero VAD (onnxruntime-web) → `gpt-live-transcribe` (both languages, delay=low) → turn-taking
  core `floor.ts` → text translation GPT-6 Luna, streamed sentence by sentence while the person
  still talks → speech `gpt-realtime-2.1-mini` (`consecutive/speech.ts`: one Realtime socket per voice per
  call, every phrase an out-of-band response under a read-only rule) → playback one utterance at a time →
  Twilio (400 ms lead, `clear`).
- A translation plays when the thought is finished: pause ≥ 700 ms and the judge (GPT-6 Luna, reasoning off)
  says "complete"; a short phrase by its final punctuation; otherwise the 2.2 s hard limit.
  Thresholds: admin → Settings → Translator (`platform_settings.translator_consecutive`).
- Who spoke is decided by the alphabet of the transcribed text, so the engine needs a cross-script
  pair (ru↔en, en↔zh, ru↔ar…). Same-script pairs (en↔es, ru↔uk, zh↔ja) and stealth run on the
  Deepgram cascade (`stealth-translator.ts`), which is also the rollback:
  `VOICE_ENGINE=pipeline` (env) or `translator_defaults.voice_engine='pipeline'` (workspace).
- "uh-huh" over a translation does not stop it; "stop / wait" does at once; ≥ 5 words → intent
  judge. The same speaker going on is merged into the same reply (restart within 3 s of playback,
  else pause and resume from the phrase start).
- Echo: `echo.ts` measures whether the line repeats our voice (envelope correlation ≥ 0.7); only
  then the text echo filter runs.
- Per-call metrics: `translator_sessions.metrics` (admin → Sessions) — latency p50/p90, release
  reasons, interruptions, echo, cost by part, event timeline.
- Smoke scene without a call (own one-off container — not `exec` into the live backend, which
  shares its memory/CPU limit with calls in progress; the report is printed, the WAV/JSON stay in
  the container for `docker cp`):
  `docker compose run --no-deps -T --name lingo-smoke backend node dist/scripts/consecutive-smoke.js --out /tmp/smoke [--echo-db -30] [--format pcmu]`,
  then `docker cp lingo-smoke:/tmp/smoke ./smoke && docker rm lingo-smoke`.

The Grok Voice Agent remains only in the sandbox trainer (`sandbox-session.service.ts`). Known
upstream issue there (May 2026): xAI's Grok Voice Agent realtime endpoint may return
`response.done` with `status_details: "unimplemented"` and zero output tokens — `*.done` events
without preceding `*.delta` events are the symptom; check the xAI console (billing / Voice Agent
activation) before debugging code.

## Operations

**Deploy:** `git push` → `ssh macmini` → `cd ~/caller && git pull && docker compose build <service> && docker compose up -d`. 
New migrations: run them from the freshly built image BEFORE `up -d` (new code may already
write the new columns): `docker compose run --rm --no-deps -T backend node dist/migrate.js`.

**Gotcha:** the server may be checked out on a feature branch. Verify
`git rev-parse HEAD` on the server matches `origin/main` before assuming a deploy is
current. If wrong: `git checkout main && git pull` first.

**Translator debug — common SQL:**
```bash
# Latest 5 sessions
ssh macmini 'cd ~/caller && docker compose exec -T postgres psql -U caller -d caller -c "
  SELECT id, call_id, created_at, duration_seconds, status, jsonb_array_length(transcript) AS turns
  FROM translator_sessions ORDER BY created_at DESC LIMIT 5;"'

# Untranslated turns (silent-drop tracking)
ssh macmini 'cd ~/caller && docker compose exec -T postgres psql -U caller -d caller -c "
  SELECT s.id, s.call_id, s.created_at, turn->>'\''text'\'' AS untranslated_text
  FROM translator_sessions s, jsonb_array_elements(s.transcript) turn
  WHERE (turn->>'\''untranslated'\'')::boolean = true
    AND s.created_at > NOW() - INTERVAL '\''1 day'\'';"'
```

**Translator debug — useful log markers:**
- `consecutive_turn` — one per reply: speaker, language, release reason, latency
  end-of-speech → first sound, interrupted
- `consecutive_settled` — per call: utterances, latency p50/p90, counts, echo, cost
- `Consecutive translator did not start — falling back to the cascade` — detector or
  transcription session failed at call start
- `Consecutive: voice detector stopped` — Silero failed mid-call; the line goes to the
  transcriber directly
- `transcribe leg …` — transcription socket drops, reconnects, gives up

**Infra layout (Mac mini, `ssh macmini`):**
- Containers (Colima): `postgres` (pgvector), `redis`, `minio`, `backend`, `frontend`, `nginx`
- Cloudflare Tunnel `fixarcrm-macmini` routes `lingoline.net` (+ `www`) → `localhost:8880` → nginx → backend/frontend
- The tunnel and Homebrew nginx (:8080) are SHARED with FixarCRM (skorx.space) —
  edit `~/.cloudflared/config.yml` carefully; restarting cloudflared blips both products.
- Port 8080 belongs to FixarCRM's Homebrew nginx — LingoLine's containerized nginx binds 8880.
- Old host (UGREEN NAS, `ssh ugreen`, caller.n8nskorx.top) is warm-standby after the
  2026-06-11 migration; volumes kept ~2 weeks for rollback.

## Commands

- `npm run dev:backend` — start backend dev server (`tsx watch`)
- `npm run dev:frontend` — start Next.js dev server
- `npm run dev:mcp` — start MCP server in stdio mode
- `npm run build` — build all three packages
- `npm run lint` — lint backend + frontend
- `npm test -w @caller/backend` — backend unit tests (node:test via tsx)

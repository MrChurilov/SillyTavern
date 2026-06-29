# Headless API - TODO

## Local testing

- [x] Local server helper: `scripts/start-headless-local.ps1` (sets `HEADLESS_PROVIDER_*`, runs `start:no-csrf`)
- Smoke test: `scripts/headless-smoke-test.ps1` (`-SkipLlm` for quick checks without generation) - see [LOCAL_TESTS.md](./LOCAL_TESTS.md).
- [x] Console demo client: `scripts/headless-demo-chat.mjs` - see [DEMO_CLIENT.md](./DEMO_CLIENT.md). Characters, chats, streaming and non-streaming generation, /reload /chats /chars commands.
- Local docs index: [README.md](./README.md)

## Security / CSRF / Auth

- Current write endpoints require CSRF or `npm run start:no-csrf` for curl testing.
- Before exposing headless API, add `HEADLESS_API_KEY`.
- Require `Authorization: Bearer <HEADLESS_API_KEY>` for `/api/headless/*` if env var is set.
- Consider exempting `/api/headless/*` from CSRF only when the API key is valid.
- Do not disable CSRF globally in production.
- Document local-dev mode vs production mode.

## Phase 2 generation pipeline

- [x] append user message
- [x] debug prompt
- [x] dry-run generation
- [x] persistent assistant reply
- [x] streaming (`POST /chats/:chatId/generate-stream`; SSE; saves assistant on complete)
- Add transaction/rollback or explicit failed-generation marker if provider fails after user message append
- Cancellation/abort endpoint for in-flight generate-stream
- Optional partial assistant save on interrupted stream
- External/distributed lock for multi-process deployments
- Add token usage logging later

### Provider / generation (later)

- [x] Env-based default provider (`HEADLESS_PROVIDER_*`) for local development
- Support saved provider profiles (still TODO)
- Reuse existing SillyTavern API connection settings where safe (without exposing keys in responses)
- Add OpenRouter-specific optional headers later if needed
- Add LM Studio local testing notes to HEADLESS.md as needed
- Replace `simple-headless-v1` prompt with full PromptManager-compatible prompt builder later

### PromptManager parity (later)

- Port or reimplement full SillyTavern PromptManager parity:
  - world info
  - author note
  - jailbreak/post-history instructions
  - examples/depth rules
  - macros
  - token budgeting/middle-out

## Headless provider config

- Implemented: `HEADLESS_PROVIDER_*` env vars for `generate` / `generate-dry-run` / `generate-stream` when `body.provider` is omitted.
- Implemented: `GET /api/headless/provider/status` (env status only; no LLM/network health check).
- Later: saved provider profiles / reuse SillyTavern configured API connections without exposing keys.
- Later: optional provider health check (e.g. `/models` ping) without exposing keys.

## Known limitations

- Character card active `chat` field is not updated on headless chat creation
- `first_mes` regex/macros are not applied
- World info is not applied
- Memory/vectors are not applied
- No group chats yet
- [x] Per-chat write lock (in-memory; single Node process)

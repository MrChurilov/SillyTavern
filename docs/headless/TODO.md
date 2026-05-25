# Headless API — TODO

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
- dry-run generation
- persistent assistant reply
- streaming

### PromptManager parity (later)

- Port or reimplement full SillyTavern PromptManager parity:
  - world info
  - author note
  - jailbreak/post-history instructions
  - examples/depth rules
  - macros
  - token budgeting/middle-out

## Known limitations

- Character card active `chat` field is not updated on headless chat creation
- `first_mes` regex/macros are not applied
- World info is not applied
- Memory/vectors are not applied
- No group chats yet
- Add per-chat write lock before write endpoints are used concurrently.

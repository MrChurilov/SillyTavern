# Headless docs

This folder collects local documentation for the SillyTavern headless API, local tests, demo client, and security/TODO work.

## API reference

- [HEADLESS.md](../../HEADLESS.md)

## Local testing

- [LOCAL_TESTS.md](./LOCAL_TESTS.md)
- `npm run start:no-csrf` is local-only and must not be used for exposed or production deployments.

## Console demo

- [DEMO_CLIENT.md](./DEMO_CLIENT.md)

## TODO / security

- [TODO.md](./TODO.md)
- `HEADLESS_API_KEY` and CSRF-safe auth work are still required before exposing the headless API outside local development.

## Future prompt builder work

- [PROMPT_BUILDER_V2.md](./PROMPT_BUILDER_V2.md) if it exists.
- Otherwise, this remains planned future work.

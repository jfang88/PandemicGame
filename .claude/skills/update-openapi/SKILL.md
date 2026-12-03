---
name: update-openapi
description: Keep PandemicGame's API contract in sync. Use whenever a change touches an /api route or method, a request or response field, an error code or HTTP status, a size or rate limit, a command or event type, a phase, lifecycle or outcome, or the room snapshot or WebSocket frame shape. Updates docs/openapi.yaml and docs/PROTOCOL.md together and runs the OpenAPI drift test.
---

# Update the API contract

The API is described in three places that must agree:

- `docs/PROTOCOL.md`: the authoritative prose contract.
- `docs/openapi.yaml`: the OpenAPI 3.1 form.
- `packages/protocol/src/` and `apps/worker/src/router.ts`: what the Worker enforces.

`tests/integration/openapi.test.ts` runs in `npm run test:integration`. It compares the spec with the code and with live
responses from a full game. `npm run typecheck` fails when a new union member is missing from that test's inventories.

## Steps

1. Make the code change. Then update `docs/PROTOCOL.md` for the behavior change.
2. Update `docs/openapi.yaml` to match the code exactly:
   - every path, method, parameter, request body and response status an operation can return;
   - schemas under `components/schemas`, keeping `additionalProperties: false` on objects;
   - `x-error-statuses` and the `ErrorCode` enum when the error table changes;
   - `info.x-protocol-version` and `info.x-max-json-body-bytes` when those limits change.
3. Use only the schema keywords that `tests/integration/fixtures/openapi-validator.ts` supports. It throws on any
   other keyword. Extend the validator first if you need a new one.
4. If a route literal or regex in `apps/worker/src/router.ts` changed, update `ROUTER_PATTERNS` in the test.
5. If a TypeScript union gained a member, add it to the matching inventory in the test: `COMMAND_PAYLOADS`,
   `EVENT_EXAMPLES`, `PHASES`, `LIFECYCLES` or `LOSS_REASONS`.
6. Run `npm run typecheck` and `npm run test:integration`. When they fail, fix the spec, not the test, unless the
   test itself is wrong. Never loosen a schema or remove a check to make it pass.
7. In the PR, say which API surface changed and that both documents were updated.

The same steps, as a copyable prompt for other agents, are in `prompts/UPDATE_OPENAPI.md`.

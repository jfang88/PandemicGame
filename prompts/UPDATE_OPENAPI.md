# API contract update prompt

Use this whenever a change touches the HTTP or WebSocket API: a route or method, a request or response field, an error
code or its HTTP status, a size or rate limit, a command type, an event type, a phase, lifecycle or outcome, or the
snapshot or socket frame shape. The contract lives in three places that must change together:

| File | Role |
| --- | --- |
| [docs/PROTOCOL.md](../docs/PROTOCOL.md) | Authoritative prose contract |
| [docs/openapi.yaml](../docs/openapi.yaml) | Machine-readable OpenAPI 3.1 form |
| `packages/protocol/src/` and `apps/worker/src/router.ts` | What the Worker actually enforces |

`tests/integration/openapi.test.ts` fails when the spec and the code disagree, and `npm run typecheck` fails when a new
command, event, phase, lifecycle, loss reason or error code is missing from the test's inventories.

```text
This change touches the PandemicGame API. Before opening the PR:
1. Update docs/PROTOCOL.md for the behavior change.
2. Update docs/openapi.yaml to match the code exactly:
   - paths, methods, parameters, request bodies and every response status an operation can return;
   - components/schemas, keeping `additionalProperties: false` on objects;
   - `x-error-statuses` and the `ErrorCode` enum for error-table changes;
   - `info.x-protocol-version` and `info.x-max-json-body-bytes` for protocol or body-limit changes.
   Use only the schema keywords tests/integration/fixtures/openapi-validator.ts supports; extend the
   validator first if a new keyword is needed.
3. If apps/worker/src/router.ts route literals or regexes changed, update ROUTER_PATTERNS in
   tests/integration/openapi.test.ts to map each pattern to its documented paths.
4. If a TypeScript union gained a member, add it to the matching inventory in
   tests/integration/openapi.test.ts (COMMAND_PAYLOADS, EVENT_EXAMPLES, PHASES, LIFECYCLES, LOSS_REASONS).
5. Run `npm run typecheck` and `npm run test:integration`. Fix docs/openapi.yaml, not the test, unless
   the test is wrong. Never loosen a schema or delete a check to make it pass.
6. Say in the PR which API surface changed and that docs/openapi.yaml and docs/PROTOCOL.md were updated.
```

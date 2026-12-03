# HTTP and realtime contract v1

[openapi.yaml](openapi.yaml) is the machine-readable OpenAPI 3.1 form of this contract. Change both together; `tests/integration/openapi.test.ts` fails when the spec drifts from the code. See [the update prompt](../prompts/UPDATE_OPENAPI.md).

All non-health API endpoints require `Authorization: Bearer <Firebase ID token>`, except the socket upgrade which requires a single-use room ticket. Enforce JSON Content-Type for JSON mutations and 16 KiB request-body limit. UTC timestamps are ISO strings; room/user/command IDs are opaque strings validated at the boundary. Reject unknown properties and unsupported enum values. No client-supplied userId is accepted as the acting identity.

## Routes

| Method / path | Request | Result / authority |
| --- | --- | --- |
| GET /api/health | None | `{ok:true,buildSha,protocolVersion}`, public build metadata and the foundation connectivity flag |
| POST /api/rooms | `{roomId}` UUID generated once per create attempt | Idempotently creates owned lobby, returns roomId/version; same owner retries succeed, different owner conflicts |
| POST /api/rooms/:id/invite | `{commandId,expectedVersion}` | Owner-only LOBBY mutation; returns `{protocolVersion,commandId,acceptedVersion,duplicate,inviteSecret}` |
| POST /api/rooms/:id/join | `{commandId,inviteSecret}` | Authenticated lobby admission with the standard acceptance envelope; max four, stable seats and idempotent membership |
| GET /api/rooms/:id | None | Membership-only current public snapshot |
| POST /api/rooms/:id/commands | Command envelope | Accepted receipt/current snapshot or structured error |
| POST /api/rooms/:id/ws-ticket | None | Membership-only `{ticket,expiresAt}`; no-store; 60-second one-use ticket |
| GET /api/rooms/:id/ws?ticket=... | WebSocket upgrade | Origin-bound consume, current snapshot, then pushes |
| GET /api/rooms/:id/events?afterRevision=N&afterIndex=M | Cursor: both parameters or neither; no others | Membership-only public events after the cursor, oldest first, max 100: `{protocolVersion,roomId,revision,events,next}`. Without a cursor it starts at the first event. `next` is the cursor for the following page, or null at the end. Events use the snapshot projection. |

Invite URLs use `/join/:roomId#invite=<secret>`, keeping invite secrets out of request paths/server access logs. Client reads fragment, posts join after login, and clears the fragment after use; preserve it temporarily in sessionStorage while the Firebase popup completes or login is retried, then clear it. Do not put invite secrets into provider OAuth URLs. Room members cannot retrieve the current invite; owner rotates to obtain a new one. Duplicate rotate command must return the same invite via its private receipt, stored server-side as sensitive data and excluded from all public exports/logs. This is an explicit exception to receipts being public-result-only; protect it like a credential and erase it at expiry.

## Commands

Envelope: `{protocolVersion:1, commandId:<UUID>, expectedVersion:<integer>, type:<enum>, payload:<object>}`.

| Type | Payload |
| --- | --- |
| SELECT_ROLE | `{role: medic|scientist|builder|courier}` |
| SET_READY | `{ready:boolean}` |
| LEAVE_LOBBY | `{}` |
| START_GAME | `{}` owner only |
| MOVE, DIRECT_FLIGHT, CHARTER_FLIGHT, SHUTTLE | `{destination:locationId}` |
| TREAT | `{color}` |
| BUILD_CENTER, PASS | `{}` |
| GIVE_CARD | `{recipientUserId,cardId}` |
| DISCOVER_CURE | `{color,cardIds:string[]}` |
| DISCARD | `{cardIds:string[]}` |

Changing role clears the actor's ready flag. Joining or leaving clears all remaining ready flags. Rotating invites preserves readiness. Ready=true requires a selected unique role. Start requires 2–4 ready members with unique roles. The roster freezes and engine setup runs atomically. A new member takes the lowest vacant seat and existing members retain their seats. If the owner leaves the lobby, the lowest occupied seat becomes owner. An exact leave retry can recover only its own receipt after departure.

Accepted HTTP 200: `{protocolVersion:1, commandId, acceptedVersion, duplicate:boolean, snapshot}`. Snapshot is the current public state, possibly newer than acceptedVersion for a retry. A successful `LEAVE_LOBBY` or its exact retry returns the same envelope with the snapshot omitted. Rejected: `{error:{code,message,retryable}, currentVersion?}`; include a snapshot only when caller is an authorized member. Invalid commands do not increment version. Authentication and rate failures are not stored as accepted-command receipts.

| HTTP | Codes |
| --- | --- |
| 400 | BAD_REQUEST, PROTOCOL_UNSUPPORTED |
| 401 | UNAUTHENTICATED, TOKEN_EXPIRED, INVALID_TICKET |
| 403 | NOT_MEMBER, NOT_OWNER, INVALID_INVITE |
| 404 / 410 | ROOM_NOT_FOUND / ROOM_EXPIRED |
| 409 | STALE_VERSION, COMMAND_ID_REUSED, ROOM_FULL, ROOM_STARTED, ROLE_TAKEN, NOT_READY, ROOM_CONFLICT |
| 422 | ILLEGAL_ACTION, WRONG_TURN, WRONG_PHASE, GAME_FINISHED |
| 429 | RATE_LIMITED (Retry-After) |
| 500 / 503 | INTERNAL_ERROR, TEMPORARILY_UNAVAILABLE, ROOM_INCOMPATIBLE; no internal details |

Creation/join are exceptions to expectedVersion: check relevant uniqueness/capacity/idempotency atomically against current state. All other state mutations require a version. Auth failure reveals no room details. Nonmembers receive generic admission/access errors with no member names.

## Retry and consistency

Generate commandId once per user intent. On timeout or 5xx retry the identical envelope/ID with bounded exponential backoff. Never automatically rebuild an action against a new version: on STALE_VERSION, refresh and ask the player to choose again. If player explicitly reselects, use a new ID. Server deduplication compares canonical JSON including type/payload/protocol/expectedVersion, so whitespace/key order differences do not matter. Reused ID with altered content is rejected.

## Socket frames

Server frame `{type:'snapshot',protocolVersion:1,revision,state}` or `{type:'session_expired'}`. Presence may be `{type:'presence',userIds:[...]}` and does not change game revision or ready status. Treat it as advisory. Client sends no gameplay frames; reject oversized or unsupported frames. Client reconnects with jittered 0.5–30 second backoff, refreshes auth if necessary, obtains a new ticket, and receives snapshot. Disable command UI while offline; do not queue a sequence of stale moves. Handle multiple tabs and missing broadcasts through snapshot/version checks.

Set `APP_ORIGINS` to a comma-separated list of exact browser origins. The ticket request and upgrade require a matching `Origin` header, and the ticket is bound to that origin. A ticket expires at the earlier of 60 seconds or the trusted authentication expiry. The loopback test Worker supplies a test expiry. Firebase verification in T11 supplies the verified token expiry in milliseconds.

The browser transport is exported from `@pandemic/protocol/room-transport`. It allows one outstanding command intent and up to three attempts with the original envelope. A stale response refreshes the snapshot and returns control to the player. An older acknowledgment or socket frame cannot replace a newer revision.

## Firebase authentication details

Bearer credentials are Firebase ID tokens obtained from the Web SDK, not Firebase custom tokens, Google access tokens or Microsoft access tokens. The server pins Firebase project ID/issuer/audience per environment and uses verified `sub` as an opaque UID (1–128 characters; do not apply a UUID validator). `recipientUserId` uses that same UID format. SDK token refresh may precede an exact same-ID retry; it must not change command identity or expectedVersion. The WebSocket ticket authExpiresAt is the verified ID-token expiry. See AUTH.md for the full claim contract.

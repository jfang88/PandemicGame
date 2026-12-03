// Keeps docs/openapi.yaml in step with the Worker. When this fails, update docs/openapi.yaml (and docs/PROTOCOL.md),
// not the test, unless the test itself is wrong. See prompts/UPDATE_OPENAPI.md.
import { runInDurableObject } from 'cloudflare:test';
import { env, exports } from 'cloudflare:workers';
import { BOARD_VERSION, COLORS, createGame, ROLES, RULES_VERSION, type Outcome, type Phase } from '@pandemic/engine';
import { ERROR_STATUS, EVENT_PAGE_SIZE, MAX_JSON_BYTES, parseCommandEnvelope, projectEventPage, projectRoom,
  PROTOCOL_VERSION, type CommandEnvelope, type PublicRoomSnapshot, type RoomEvent, type RoomEventData } from '@pandemic/protocol';
import { parse } from 'yaml';
import { beforeEach, expect, it } from 'vitest';
import specText from '../../docs/openapi.yaml?raw';
import routerSource from '../../apps/worker/src/router.ts?raw';
import board from '../../spec/board.v1.json';
import { sha256 } from '../../apps/worker/src/command-hash';
import type { Env } from '../../apps/worker/src/index';
import { createValidator, isObject, type Json } from './fixtures/openapi-validator';

const spec = parse(specText) as Json;
const validator = createValidator(spec);
const bindings = env as Env;
const worker = (exports as unknown as { default: Fetcher }).default;
const host = 'http://127.0.0.1:8787';
const owner = 'firebase:openapi-owner';
const guest = 'firebase:openapi-guest';
const outsider = 'firebase:openapi-outsider';
const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const;

// Compile-time inventories. Adding a member to any of these unions fails `npm run typecheck` here, which is the
// cue to document it in docs/openapi.yaml as well as in this list.
const COMMAND_PAYLOADS: Record<CommandEnvelope['type'], Record<string, unknown>> = {
  SELECT_ROLE: { role: 'medic' }, SET_READY: { ready: true }, LEAVE_LOBBY: {}, START_GAME: {},
  MOVE: { destination: 'A02' }, DIRECT_FLIGHT: { destination: 'B03' }, CHARTER_FLIGHT: { destination: 'C04' },
  SHUTTLE: { destination: 'D05' }, TREAT: { color: 'blue' }, BUILD_CENTER: {}, PASS: {},
  GIVE_CARD: { recipientUserId: guest, cardId: 'p:A01' }, DISCOVER_CURE: { color: 'red', cardIds: ['p:C01', 'p:C02'] },
  DISCARD: { cardIds: ['p:F08'] },
};
const EVENT_EXAMPLES: Record<RoomEventData['type'], RoomEventData> = {
  MEMBER_JOINED: { type: 'MEMBER_JOINED', userId: guest }, MEMBER_LEFT: { type: 'MEMBER_LEFT', userId: guest },
  GAME_STARTED: { type: 'GAME_STARTED', userId: owner }, INVITE_ROTATED: { type: 'INVITE_ROTATED', userId: owner },
  ROLE_SELECTED: { type: 'ROLE_SELECTED', userId: owner, role: 'medic' },
  READY_CHANGED: { type: 'READY_CHANGED', userId: owner, ready: true },
  ACTION_PASSED: { type: 'ACTION_PASSED', userId: owner },
  ACTION_SPENT: { type: 'ACTION_SPENT', userId: owner, actionsRemaining: 3 },
  CARD_DISCARDED: { type: 'CARD_DISCARDED', userId: owner, cardId: 'p:A01' },
  PLAYER_CARD_DRAWN: { type: 'PLAYER_CARD_DRAWN', userId: owner, cardId: 'p:B02' },
  CARD_GIVEN: { type: 'CARD_GIVEN', userId: owner, recipientUserId: guest, cardId: 'p:A01' },
  CURE_DISCOVERED: { type: 'CURE_DISCOVERED', userId: owner, color: 'yellow' },
  PLAYER_MOVED: { type: 'PLAYER_MOVED', userId: owner, from: 'A01', to: 'A02', method: 'MOVE' },
  CUBES_TREATED: { type: 'CUBES_TREATED', userId: owner, locationId: 'A01', color: 'blue', count: 1 },
  CENTER_BUILT: { type: 'CENTER_BUILT', userId: owner, locationId: 'B04' },
  EPIDEMIC_DRAWN: { type: 'EPIDEMIC_DRAWN', cardId: 'e:2', rateIndex: 1 },
  CUBE_ADDED: { type: 'CUBE_ADDED', locationId: 'E05', color: 'black' },
  OUTBREAK: { type: 'OUTBREAK', locationId: 'E05', color: 'black' },
  TURN_STARTED: { type: 'TURN_STARTED', userId: guest, seat: 1 },
  PHASE_CHANGED: { type: 'PHASE_CHANGED', phase: 'DRAW' },
};
const PHASES: Record<Phase, true> = { ACTIONS: true, DRAW: true, DISCARD_REQUIRED: true, INFECTION: true, WON: true, LOST: true };
const LIFECYCLES: Record<PublicRoomSnapshot['lifecycle'], true> = { LOBBY: true, RUNNING: true, WON: true, LOST: true, EXPIRED: true };
const LOSS_REASONS: Record<Extract<Outcome, { kind: 'lost' }>['reason'], true> = {
  PLAYER_DECK_EMPTY: true, OUTBREAK_LIMIT: true, CUBE_SUPPLY_EXHAUSTED: true,
};

// Every path literal and regex in apps/worker/src/router.ts, mapped to the documented paths it serves. A change to
// the router's patterns fails the tripwire below until docs/openapi.yaml and this table are updated together.
const ROUTER_PATTERNS: Record<string, string[]> = {
  "'/api/health'": ['/api/health'],
  "'/api'": [],
  "'/api/'": [],
  "'/api/rooms'": ['/api/rooms'],
  '/^\\/api\\/rooms\\/[^/]+(?:\\/events)?$/': ['/api/rooms/{roomId}', '/api/rooms/{roomId}/events'],
  '/^\\/api\\/rooms\\/[^/]+\\/(?:join|ws-ticket)$/': ['/api/rooms/{roomId}/join', '/api/rooms/{roomId}/ws-ticket'],
  '/^\\/api\\/rooms\\/([^/]+)(\\/events)?$/': ['/api/rooms/{roomId}', '/api/rooms/{roomId}/events'],
  '/^\\/api\\/rooms\\/([^/]+)\\/(commands|invite|join|ws-ticket)$/': ['/api/rooms/{roomId}/commands',
    '/api/rooms/{roomId}/invite', '/api/rooms/{roomId}/join', '/api/rooms/{roomId}/ws-ticket'],
  '/^\\/api\\/rooms\\/([^/]+)\\/ws$/': ['/api/rooms/{roomId}/ws'],
};

function node(value: Json | undefined, ...keys: string[]): Json | undefined {
  let current = value;
  for (const key of keys) current = isObject(current) ? current[key] : undefined;
  return current;
}

function deref(value: Json | undefined): Json | undefined {
  return isObject(value) && typeof value.$ref === 'string' ? validator.resolve(value.$ref) : value;
}

function schema(name: string): Json {
  const found = node(spec, 'components', 'schemas', name);
  if (found === undefined) throw new Error(`docs/openapi.yaml has no schema ${name}`);
  return found;
}

function documentedPaths(): string[] {
  const paths = node(spec, 'paths');
  return isObject(paths) ? Object.keys(paths) : [];
}

function operation(path: string, method: string): Json | undefined {
  return node(spec, 'paths', path, method.toLowerCase());
}

/** Every string a schema allows through `const` or `enum`, including inside `oneOf` options. */
function allowedValues(value: Json | undefined, property?: string): string[] {
  const target = deref(value);
  if (!isObject(target)) return [];
  if (Array.isArray(target.oneOf)) return target.oneOf.flatMap(option => allowedValues(option, property));
  const field = property ? deref(node(target, 'properties', property)) : target;
  if (!isObject(field)) return [];
  if (typeof field.const === 'string') return [field.const];
  return Array.isArray(field.enum) ? field.enum.filter((entry): entry is string => typeof entry === 'string') : [];
}

function sorted(values: Iterable<string>): string[] {
  return [...values].sort();
}

function expectValid(schemaValue: Json, value: unknown, label: string) {
  expect(validator.validate(schemaValue, value, label), `${label} does not match docs/openapi.yaml`).toEqual([]);
}

/** Checks a live response against the operation's documented status, schema and headers. */
async function conforms(path: string, method: string, response: Response): Promise<Json> {
  const documented = deref(node(operation(path, method), 'responses', String(response.status)));
  expect(documented, `${method} ${path} returned ${response.status}, which docs/openapi.yaml does not document`).toBeDefined();
  if (response.status === 101) return null;
  if (response.status === 429) expect(Number(response.headers.get('retry-after'))).toBeGreaterThan(0);
  const body = await response.clone().json() as Json;
  expectValid(node(documented, 'content', 'application/json', 'schema')!, body, `${method} ${path} ${response.status}`);
  return body;
}

function call(path: string,
  options: { method?: string; uid?: string | null; body?: unknown; origin?: string; upgrade?: boolean } = {}) {
  const headers = new Headers();
  if (options.uid !== null) headers.set('x-pandemic-test-uid', options.uid ?? owner);
  if (options.origin) headers.set('origin', options.origin);
  if (options.upgrade) headers.set('upgrade', 'websocket');
  if (options.body !== undefined) headers.set('content-type', 'application/json');
  return worker.fetch(host + path, { method: options.method ?? 'GET', headers,
    body: options.body === undefined ? null : JSON.stringify(options.body) });
}

beforeEach(async () => {
  for (const uid of [owner, guest]) {
    const stub = bindings.CREATE_BUDGETS!.getByName(await sha256(uid));
    await runInDurableObject(stub, (_instance, ctx) => ctx.storage.sql.exec('DELETE FROM budget'));
  }
});

it('describes OpenAPI 3.1 with the protocol version, body limit and error table from the code', () => {
  expect(node(spec, 'openapi')).toMatch(/^3\.1\./);
  expect(node(spec, 'info', 'x-protocol-version')).toBe(PROTOCOL_VERSION);
  expect(node(spec, 'info', 'x-max-json-body-bytes')).toBe(MAX_JSON_BYTES);
  expect(node(spec, 'x-error-statuses')).toEqual(ERROR_STATUS);
  expect(sorted(allowedValues(schema('ErrorCode')))).toEqual(sorted(Object.keys(ERROR_STATUS)));
  const operationIds = documentedPaths().flatMap(path => METHODS.map(method => node(operation(path, method), 'operationId')))
    .filter(id => id !== undefined);
  expect(new Set(operationIds).size).toBe(operationIds.length);
});

it('lists exactly the command types, payloads and enums the protocol accepts', () => {
  expect(sorted(allowedValues(schema('CommandEnvelope'), 'type'))).toEqual(sorted(Object.keys(COMMAND_PAYLOADS)));
  for (const [type, payload] of Object.entries(COMMAND_PAYLOADS)) {
    const envelope = { protocolVersion: PROTOCOL_VERSION, commandId: crypto.randomUUID(), expectedVersion: 3, type, payload };
    expect(parseCommandEnvelope(envelope).ok, `${type} example must parse`).toBe(true);
    expectValid(schema('CommandEnvelope'), envelope, `CommandEnvelope ${type}`);
    const extra = { ...envelope, payload: { ...payload, unexpected: 1 } };
    expect(parseCommandEnvelope(extra).ok).toBe(false);
    expect(validator.validate(schema('CommandEnvelope'), extra), `${type} with an extra field must be rejected`).not.toEqual([]);
  }
  expect(sorted(allowedValues(schema('Color')))).toEqual(sorted(COLORS));
  expect(sorted(allowedValues(schema('Role')))).toEqual(sorted(ROLES));
  expect(sorted(allowedValues(schema('Phase')))).toEqual(sorted(Object.keys(PHASES)));
  expect(sorted(allowedValues(schema('Lifecycle')))).toEqual(sorted(Object.keys(LIFECYCLES)));
  expect(sorted(new Set(allowedValues(schema('Outcome'), 'reason')))).toEqual(sorted(Object.keys(LOSS_REASONS)));
  expect(allowedValues(schema('RoomSnapshot'), 'rulesVersion')).toEqual([RULES_VERSION]);
  expect(allowedValues(schema('RoomSnapshot'), 'boardVersion')).toEqual([BOARD_VERSION]);
  for (const location of board.locations) expectValid(schema('LocationId'), location.id, `board location ${location.id}`);
});

it('documents every public event field the projection keeps, and the page and history limits', () => {
  expect(sorted(allowedValues(schema('RoomEventData'), 'type'))).toEqual(sorted(Object.keys(EVENT_EXAMPLES)));
  const stored = (event: RoomEventData, revision: number): RoomEvent => ({ revision, eventIndex: 0, timestamp: '2026-01-01T00:00:00.000Z', event });
  const examples = Object.values(EVENT_EXAMPLES);
  const page = projectEventPage(crypto.randomUUID(), examples.length, examples.map((event, index) => stored(event, index + 1)));
  expect(page.events.map(({ event }) => event)).toEqual(examples);
  expectValid(schema('EventPage'), page, 'projected EventPage');
  expect(node(schema('EventPage'), 'properties', 'events', 'maxItems')).toBe(EVENT_PAGE_SIZE);

  const game = createGame({ players: [{ userId: owner, seat: 0, role: 'medic' }, { userId: guest, seat: 1, role: 'courier' }] }, 7);
  const snapshot = projectRoom({ roomId: crypto.randomUUID(), schemaVersion: 1, rulesVersion: RULES_VERSION,
    boardVersion: BOARD_VERSION, revision: 40, lifecycle: 'RUNNING', ownerUserId: owner, game,
    members: [{ userId: owner, seat: 0, displayName: 'Owner', role: 'medic', ready: true },
      { userId: guest, seat: 1, displayName: 'Guest', role: 'courier', ready: true }],
    recentEvents: Array.from({ length: 40 }, (_, index) => stored(EVENT_EXAMPLES.ACTION_PASSED, index + 1)) });
  expectValid(schema('RoomSnapshot'), snapshot, 'projected RoomSnapshot');
  expect(node(schema('RoomSnapshot'), 'properties', 'recentEvents', 'maxItems')).toBe(snapshot.recentEvents.length);
});

it('maps every router path pattern to documented paths', () => {
  const found = new Set([
    ...routerSource.match(/'\/api[^']*'/g) ?? [],
    ...routerSource.match(/\/\^\\\/api[^\n]*?\$\//g) ?? [],
  ]);
  expect(sorted(found), 'apps/worker/src/router.ts route patterns changed. Update docs/openapi.yaml and docs/PROTOCOL.md, '
    + 'then ROUTER_PATTERNS in this test.').toEqual(sorted(Object.keys(ROUTER_PATTERNS)));
  expect(sorted(new Set(Object.values(ROUTER_PATTERNS).flat()))).toEqual(sorted(documentedPaths()));
});

it('routes every documented operation and nothing else on those paths', async () => {
  const roomId = crypto.randomUUID();
  for (const path of documentedPaths()) {
    for (const method of METHODS) {
      const concrete = path.replace('{roomId}', roomId);
      const response = await call(concrete, { method, origin: host,
        body: method === 'GET' || path.endsWith('/ws-ticket') ? undefined : {} });
      const body = response.status === 101 ? null : await response.clone().json() as Json;
      const routeMissing = response.status === 404 && node(body ?? null, 'error', 'message') === 'Route not found.';
      if (operation(path, method)) {
        expect(routeMissing, `${method} ${path} is documented but the Worker has no route for it`).toBe(false);
        await conforms(path, method, response);
      } else {
        expect(routeMissing, `${method} ${path} is routed but not documented in docs/openapi.yaml`).toBe(true);
      }
    }
  }
});

it('matches live responses across a whole game, its history, errors and the socket stream', async () => {
  const roomId = crypto.randomUUID();
  const base = `/api/rooms/${roomId}`;
  const stub = bindings.GAME_ROOMS.getByName(roomId);
  const exercised = new Set<string>();
  const send = async (path: string, method: string, options: Parameters<typeof call>[1] = {}) => {
    const response = await call(path.replace('{roomId}', roomId), { ...options, method });
    exercised.add(`${method} ${path} ${response.status}`);
    return conforms(path, method, response);
  };
  const command = async (uid: string, expectedVersion: number, type: string, payload: object = {}) => {
    await runInDurableObject(stub, (_instance, ctx) => ctx.storage.sql.exec('DELETE FROM room_limits'));
    return send('/api/rooms/{roomId}/commands', 'POST', { uid,
      body: { protocolVersion: 1, commandId: crypto.randomUUID(), expectedVersion, type, payload } });
  };

  await send('/api/health', 'GET', { uid: null });
  await send('/api/rooms', 'POST', { body: { roomId } });
  const invite = await send('/api/rooms/{roomId}/invite', 'POST', { body: { commandId: crypto.randomUUID(), expectedVersion: 0 } });
  await send('/api/rooms/{roomId}/join', 'POST', { uid: guest,
    body: { commandId: crypto.randomUUID(), inviteSecret: node(invite, 'inviteSecret') } });
  let revision = 2;
  for (const [uid, type, payload] of [[owner, 'SELECT_ROLE', { role: 'medic' }], [guest, 'SELECT_ROLE', { role: 'scientist' }],
    [owner, 'SET_READY', { ready: true }], [guest, 'SET_READY', { ready: true }], [owner, 'START_GAME', {}]] as const) {
    revision = node(await command(uid, revision, type, payload), 'acceptedVersion') as number;
  }

  const seen = new Set<string>();
  let snapshot = node(await send('/api/rooms/{roomId}', 'GET'), 'game');
  for (let step = 0; step < 200 && node(snapshot, 'outcome') === null; step++) {
    const players = node(snapshot, 'players') as Json[];
    const pending = node(snapshot, 'pendingDiscardUserId');
    const actor = pending ? players.find(player => node(player, 'userId') === pending)
      : players.find(player => node(player, 'seat') === node(snapshot, 'activeSeat'));
    const move: [string, object] = pending ? ['DISCARD', { cardIds: (node(actor, 'hand') as string[]).slice(7) }] : ['PASS', {}];
    const accepted = await command(node(actor, 'userId') as string, revision, ...move);
    revision = node(accepted, 'acceptedVersion') as number;
    snapshot = node(accepted, 'snapshot', 'game');
    for (const entry of node(accepted, 'snapshot', 'recentEvents') as Json[]) seen.add(node(entry, 'event', 'type') as string);
  }
  expect(node(snapshot, 'outcome'), 'the scripted game should reach a terminal outcome').not.toBeNull();
  expect(seen.size).toBeGreaterThan(5);

  let cursor = '';
  for (let pages = 0; pages < 20; pages++) {
    const response = await call(`${base}/events${cursor}`);
    exercised.add(`GET /api/rooms/{roomId}/events ${response.status}`);
    const next = node(await conforms('/api/rooms/{roomId}/events', 'GET', response), 'next');
    if (!isObject(next)) break;
    cursor = `?afterRevision=${String(next.afterRevision)}&afterIndex=${String(next.afterIndex)}`;
  }
  await send('/api/rooms/{roomId}/events', 'GET', { uid: outsider });
  expect(node(await conforms('/api/rooms/{roomId}/events', 'GET', await call(`${base}/events?afterRevision=1`)), 'error', 'code')).toBe('BAD_REQUEST');
  expect(node(await command(owner, revision, 'PASS'), 'error', 'code')).toBe('GAME_FINISHED');
  expect(node(await command(owner, revision - 1, 'PASS'), 'currentVersion')).toBe(revision);
  await send('/api/rooms/{roomId}', 'GET', { uid: null });

  const ticket = await send('/api/rooms/{roomId}/ws-ticket', 'POST', { origin: host });
  const upgrade = await call(`${base}/ws?ticket=${node(ticket, 'ticket') as string}`, { uid: null, origin: host, upgrade: true });
  expect(upgrade.status).toBe(101);
  expect(deref(node(operation('/api/rooms/{roomId}/ws', 'GET'), 'responses', '101'))).toBeDefined();
  const socket = upgrade.webSocket!;
  const frame = new Promise<unknown>(resolve => socket.addEventListener('message', event => resolve(JSON.parse(event.data as string)), { once: true }));
  socket.accept();
  expectValid(schema('SocketFrame'), await frame, 'first socket frame');
  socket.close();

  // A lobby leave returns a receipt without a snapshot; repeated stale attempts exhaust the command bucket.
  const lobby = crypto.randomUUID();
  const lobbyPath = `/api/rooms/${lobby}`;
  await conforms('/api/rooms', 'POST', await call('/api/rooms', { method: 'POST', body: { roomId: lobby } }));
  const lobbyInvite = await conforms('/api/rooms/{roomId}/invite', 'POST', await call(`${lobbyPath}/invite`, { method: 'POST',
    body: { commandId: crypto.randomUUID(), expectedVersion: 0 } }));
  await conforms('/api/rooms/{roomId}/join', 'POST', await call(`${lobbyPath}/join`, { method: 'POST', uid: guest,
    body: { commandId: crypto.randomUUID(), inviteSecret: node(lobbyInvite, 'inviteSecret') } }));
  const leave = await conforms('/api/rooms/{roomId}/commands', 'POST', await call(`${lobbyPath}/commands`, { method: 'POST', uid: guest,
    body: { protocolVersion: 1, commandId: crypto.randomUUID(), expectedVersion: 2, type: 'LEAVE_LOBBY', payload: {} } }));
  expect(leave).not.toHaveProperty('snapshot');
  let limited: Response | undefined;
  for (let attempt = 0; attempt < 15 && !limited; attempt++) {
    const response = await call(`${lobbyPath}/commands`, { method: 'POST',
      body: { protocolVersion: 1, commandId: crypto.randomUUID(), expectedVersion: 0, type: 'PASS', payload: {} } });
    if (response.status === 429) limited = response;
    else await conforms('/api/rooms/{roomId}/commands', 'POST', response);
  }
  expect(limited, 'stale attempts should reach the command rate limit').toBeDefined();
  await conforms('/api/rooms/{roomId}/commands', 'POST', limited!);

  for (const required of ['GET /api/health 200', 'POST /api/rooms 200', 'POST /api/rooms/{roomId}/invite 200',
    'POST /api/rooms/{roomId}/join 200', 'POST /api/rooms/{roomId}/commands 200', 'GET /api/rooms/{roomId} 200',
    'GET /api/rooms/{roomId}/events 200', 'POST /api/rooms/{roomId}/ws-ticket 200']) expect(exercised).toContain(required);
});

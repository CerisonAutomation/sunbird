# Sunbird Rust backend

Authoritative multiplayer service for Sunbird: protocol validation, seat
tokens, room registry, and a WebSocket transport for live rooms.

## Layout

| crate | what it is |
| --- | --- |
| `crates/sunbird-protocol` | Wire protocol v1 — closed message enums, size/length limits, parse helpers. |
| `crates/sunbird-server` | Axum service — health/readiness/metrics, seat-token issuer (`auth.rs`), authoritative room registry (`rooms.rs`), WebSocket transport (`ws.rs`), server-authoritative movement envelope (`validate.rs`), and the legacy simple-protocol room service (`legacy.rs`) the shipped browser client speaks today. |

## Protocol source of truth

**`protocol/contract.json`** — not either implementation. Both sides are
asserted against it:

- Rust — `crates/sunbird-protocol/tests/contract.rs`
- TypeScript — `src/game/__tests__/protocol-contract.test.ts`

This file exists because "Rust is the source of truth, `src/game/protocol/v1.ts`
mirrors it" used to be a comment rather than a check, and the two had drifted:
`ServerMessage::Snapshot` existed in Rust with no TypeScript counterpart, so the
browser would have thrown `unknown server message type snapshot` on the first
authoritative snapshot frame. Add a variant to one side and the other's suite
fails. The contract also pins the movement envelope in `movement`, derived from
client physics constants — see `movement.derivation` for the arithmetic.

## Movement authority

`validate.rs` decides whether a client's `state` frame is physically possible
before it is stored or rebroadcast. The envelope is derived from the client's
own ceiling (`MAX_SPEED_FEVER` 128 × wingboost 1.5 + `BOOST_EXTRA_SPEED` 42 =
234 u/s), the speed check is time-aware so a frame-dropping connection is not
false-rejected, and a rejected frame is **dropped and counted, never fatal to
the seat**. Counted as `sunbird_legacy_state_rejected_total{reason=…}` with
reasons `nonFinite`, `outOfBounds`, `distanceRegression`, `speedCap`.

The local 40-pilot bot harness supports `--require-anticheat`; hosted CI is
not configured in this checkout. Movement plausibility is not independently
verified race scoring: legacy finish time/distance remain client reports.

## Endpoints

| route | purpose |
| --- | --- |
| `GET /health`, `/ready` | liveness / readiness (also `/healthz`, `/readyz`) |
| `GET /metrics` | Prometheus text metrics |
| `GET /v1/hello` | protocol hello + limits |
| `POST /v1/reconnect-token` | HMAC seat-token refresh; valid current token required |
| `GET /v1/degrade` | capability gate for the browser |
| `GET /v1/rooms` | ops snapshot: rooms/seats/started counts |
| `GET /v1/ws` | WebSocket — protocol v1 join/leave/ready/heartbeat/reconnect |
| `GET /ws` | WebSocket — legacy simple protocol (`state`/`emote`/`ready`/`finish`), the self-hostable room server the browser ships with |

## Room semantics

- Room codes are 5 chars from an unambiguous alphabet (matches the client).
- Empty room code = matchmaking: join the fullest open room on the same seed.
- Capacity 2..=40, host is the first pilot; a departing host hands the room
  to the longest-seated pilot; empty rooms are torn down.
- All pilots ready (≥2 seated) → `started` broadcast with a start timestamp.
- Heartbeat timeout 45 s; a sweeper reaps silent seats every 15 s.
- Join returns a signed token. Refresh accepts the grant's `playerId`, `roomId`,
  `seatId`, `generation` and `reconnectToken` JSON fields; the token must be
  unexpired and match the current signed identity, or the request returns 401.
  Public roster IDs alone cannot obtain a token. Refresh before configured
  token expiry, and protect the bearer token like a session credential.
- Reconnect atomically consumes the signed generation and issues a new one;
  older sockets cannot mutate, remove or mark the replacement disconnected.
  An unexpected disconnect preserves the seat until heartbeat expiry, while
  explicit Leave frees it. Reconnect requires both a valid token and a live seat.

### Legacy transport (`/ws`)

- Same room codes / matchmaking / 40-pilot capacity as the client expects.
- A single 15 Hz packed `state` broadcast per room; server-assigned `finish`
  places by message arrival; finish timing and distance remain untrusted
  client reports, not a proof of fair play. Negative/out-of-envelope finish
  claims and repeated finishing identities are rejected; finish frames cannot
  advance movement-validated distance.
- `start` is broadcast once at least two pilots are seated and every pilot has
  pressed ready (6 s countdown).
- Duplicate public device IDs cannot replace an active pilot in a room;
  each connection has a server-issued internal lease. Legacy transport is
  not authenticated account identity.
- Stale seats are reaped after 60 s of silence; empty rooms are torn down
  after a 60 s TTL.

Concurrency rule: **no lock crosses an await**. `RoomManager` is fully
synchronous behind `parking_lot::RwLock`; each socket has a writer task and
a broadcast-forwarder task connected by a bounded mpsc queue.

## Build & run

```sh
cd rust
cargo test --workspace --locked
cargo run --locked -p sunbird-server
# env: SUNBIRD_ENV, SUNBIRD_BIND_ADDR, SUNBIRD_PUBLIC_ORIGINS,
#      SUNBIRD_RECONNECT_HMAC_SECRET (32+ bytes),
#      SUNBIRD_RECONNECT_GRACE_SECONDS, SUNBIRD_SHUTDOWN_GRACE_SECONDS,
#      SUNBIRD_METRICS_BIND_ADDR (optional)
```

The locked dependency graph requires at least Rust 1.88, and the workspace
packages declare that floor. The exact locked workspace completed all 56
Rust tests on both 1.88.0 and 1.101.0 in the local review environment; the
container image still requires independent verification. Run fmt, clippy and the locked tests/build locally before
release; hosted workflows are not currently present in this checkout.

### Local multiplayer gate

From the repository root, install the pinned JavaScript dependencies with
`pnpm install --frozen-lockfile`, then run:

```sh
node scripts/rust-local-gate.mjs
```

The gate builds and tests the locked Rust workspace, starts only its own
fresh loopback server on an OS-assigned ephemeral port, and generates a new
synthetic reconnect secret. It does not accept a deployment URL or inherit
Sunbird deployment settings. It runs real HTTP and WebSocket session tests,
including simultaneous replay of the same generation, stale-socket
mutation denial, disconnect/resume, and legacy duplicate identity denial.
It then runs the existing 40-pilot legacy bot harness for a bounded seeded
race, requiring every client to receive state, all four planned drops to
resume in the same room, observed unique finish places, no protocol errors,
and zero harness-detected impossible movement. Failure or timeout exits
nonzero and tears down the local processes.

Review status: the locked Rust 1.88.0 test suite passed and the new gate
passed Node syntax validation. The new end-to-end/40-client gate has **not
yet been executed**: the subsequent standard binary build was stopped
after dependency-cache invalidation restarted a cold rebuild. Run this
gate on a complete local toolchain before claiming a load result.

Passing this is evidence for the tested loopback workload, not production
capacity, authenticated account identity, independent fair scoring,
arbitrary anti-cheat coverage, or hosted deployment verification.

#!/usr/bin/env node
/**
 * Local-only Rust multiplayer release gate.
 * Requires the pinned pnpm dependencies and the declared Rust toolchain.
 * Starts a fresh ephemeral loopback server and never accepts an external URL.
 */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocket } from "ws";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const cwd = join(root, "rust");
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const cargo = process.platform === "win32" ? "cargo.exe" : "cargo";
const clients = new Set();

function runCargo(args, options = {}) {
  return execFileSync(cargo, args, {
    cwd, stdio: "inherit", timeout: 15 * 60_000, ...options,
  });
}

async function startServer(binary) {
  // Avoid inheriting any deployment endpoint, secrets, or metrics listener.
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !name.startsWith("SUNBIRD_")),
  );
  Object.assign(env, {
    SUNBIRD_ENV: "development",
    SUNBIRD_BIND_ADDR: "127.0.0.1:0",
    SUNBIRD_PUBLIC_ORIGINS: "*",
    SUNBIRD_RECONNECT_HMAC_SECRET: randomBytes(32).toString("hex"),
    SUNBIRD_RECONNECT_GRACE_SECONDS: "120",
    RUST_LOG: "sunbird_server=info",
  });
  const server = spawn(binary, [], { cwd, env, stdio: ["ignore", "pipe", "inherit"] });
  try {
    let lineBuffer = "";
    let endpoint;
    server.stdout.setEncoding("utf8");
    server.stdout.on("data", (chunk) => {
      lineBuffer += chunk;
      for (;;) {
        const nl = lineBuffer.indexOf("\n");
        if (nl < 0) break;
        const line = lineBuffer.slice(0, nl);
        lineBuffer = lineBuffer.slice(nl + 1);
        try {
          const event = JSON.parse(line);
          if (event.fields?.message === "sunbird service started") {
            const bound = String(event.fields.bound ?? "");
            if (/^127\.0\.0\.1:[1-9]\d{0,4}$/.test(bound)) endpoint = bound;
          }
        } catch { /* diagnostic log line, not readiness evidence */ }
      }
      if (lineBuffer.length > 65536) lineBuffer = "";
    });
    let launchError;
    server.on("error", (error) => { launchError = error; });
    const deadline = Date.now() + 10_000;
    while (!endpoint && Date.now() < deadline) {
      if (launchError) throw launchError;
      if (server.exitCode !== null) throw new Error("local Rust server exited before readiness");
      await delay(25);
    }
    assert.ok(endpoint, "Rust server did not announce its loopback endpoint");
    const http = "http://" + endpoint;
    const health = await fetch(http + "/health", { signal: AbortSignal.timeout(3000) });
    assert.equal(health.status, 200);
    return { server, http, ws: "ws://" + endpoint };
  } catch (error) {
    server.kill();
    throw error;
  }
}

async function connect(url) {
  const socket = new WebSocket(url);
  clients.add(socket);
  const inbox = [];
  let failure;
  socket.on("message", (raw) => {
    try {
      if (inbox.length >= 256) throw new Error("synthetic inbox overflow");
      inbox.push(JSON.parse(raw.toString()));
    } catch (error) { failure = error; }
  });
  socket.on("error", (error) => { failure = error; });
  await once(socket, "open", { signal: AbortSignal.timeout(5000) });
  return {
    send: (frame) => socket.send(JSON.stringify(frame)),
    async receive(types, predicate = () => true) {
      const expected = new Set(types);
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        if (failure) throw failure;
        while (inbox.length > 0) {
          const frame = inbox.shift();
          if (expected.has(frame.type) && predicate(frame)) return frame;
        }
        if (socket.readyState === WebSocket.CLOSED) break;
        await delay(10);
      }
      throw new Error("missing expected frame: " + types.join("/"));
    },
    async close() {
      if (socket.readyState !== WebSocket.CLOSED) {
        const closed = once(socket, "close", { signal: AbortSignal.timeout(5000) });
        socket.close();
        await closed;
      }
      clients.delete(socket);
    },
  };
}

async function refresh(http, grant) {
  return fetch(http + "/v1/reconnect-token", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(grant),
    signal: AbortSignal.timeout(3000),
  });
}

const resumeFrame = (grant) => ({
  type: "reconnect", version: 1, roomId: grant.roomId, seatId: grant.seatId,
  reconnectToken: grant.reconnectToken,
});

async function sessionChecks({ http, ws }) {
  const original = await connect(ws + "/v1/ws");
  original.send({
    type: "join", version: 1, intentId: randomUUID(), roomCode: "LOCAL",
    seed: "synthetic-gate", name: "Original", skin: "sunbird",
  });
  const first = (await original.receive(["welcome"])).grant;
  const { reconnectToken: _token, ...publicGrant } = first;
  assert.equal((await refresh(http, publicGrant)).status, 401, "public seat IDs cannot obtain a token");
  assert.equal((await refresh(http, { ...first, reconnectToken: "invalid" })).status, 401);
  assert.equal((await refresh(http, first)).status, 200);

  const contenders = await Promise.all([connect(ws + "/v1/ws"), connect(ws + "/v1/ws")]);
  contenders.forEach((client) => client.send(resumeFrame(first)));
  const results = await Promise.all(contenders.map((client) => client.receive(["welcome", "error"])));
  const wins = results.flatMap((result, index) => result.type === "welcome" ? [index] : []);
  assert.equal(wins.length, 1, "one generation can only be consumed once");
  const winner = contenders[wins[0]];
  const second = results[wins[0]].grant;
  assert.equal(second.generation, first.generation + 1);
  assert.equal((await refresh(http, first)).status, 401);
  assert.equal((await refresh(http, second)).status, 200);
  original.send({ type: "leave", version: 1, roomId: first.roomId, seatId: first.seatId });
  await original.receive(["error"]);
  assert.equal((await refresh(http, second)).status, 200, "displaced socket cannot remove successor");

  const replay = await connect(ws + "/v1/ws");
  replay.send(resumeFrame(first));
  await replay.receive(["error"]);
  await winner.close();

  const resumed = await connect(ws + "/v1/ws");
  resumed.send(resumeFrame(second));
  const third = (await resumed.receive(["welcome"])).grant;
  assert.equal(third.generation, second.generation + 1);
  resumed.send({ type: "leave", version: 1, roomId: third.roomId, seatId: third.seatId });
  const deadline = Date.now() + 3000;
  let left = false;
  while (Date.now() < deadline) {
    if ((await refresh(http, third)).status === 401) { left = true; break; }
    await delay(25);
  }
  assert.ok(left, "explicit leave must revoke the current token");
  await resumed.close();
  await contenders[1 - wins[0]].close();
  await original.close();
  await replay.close();

  const legacyQuery = new URLSearchParams({ device: "gate-device", room: "LEGAC", seed: "local", name: "Pilot" });
  const firstLegacy = await connect(ws + "/ws?" + legacyQuery);
  await firstLegacy.receive(["welcome"]);
  await firstLegacy.receive(["peers"]);
  const duplicate = await connect(ws + "/ws?" + legacyQuery);
  await duplicate.receive(["error"]);
  firstLegacy.send({ type: "ready", ready: true });
  await firstLegacy.receive(["peers"], (frame) => frame.peers?.some((pilot) => pilot.id === "gate-device" && pilot.ready));
  await duplicate.close();
  await firstLegacy.close();
  console.log("Local v1 signed refresh, concurrent replay, stale leave, disconnect resume and legacy identity checks: PASS");
}

async function runBotsim(ws) {
  const temp = mkdtempSync(join(tmpdir(), "sunbird-gate-"));
  const reportPath = join(temp, "botsim.json");
  const bot = spawn(process.execPath, [
    join(root, "scripts", "botsim.mjs"), "--url", ws + "/ws",
    "--players", "40", "--seconds", "20", "--seed", "20261225",
    "--cheaters", "2", "--resumers", "4", "--require-anticheat", "--json", reportPath,
  ], { cwd: root, stdio: "inherit" });
  try {
    const [code] = await once(bot, "exit", { signal: AbortSignal.timeout(60_000) });
    assert.equal(code, 0, "40-client bot gate failed");
    // Make the release gate fail if existing aggregate checks pass vacuously
    // (e.g. no drops or finishes), or if a few clients never receive state.
    const { report } = JSON.parse(readFileSync(reportPath, "utf8"));
    assert.equal(report.connected, 40);
    assert.equal(report.welcomed, 40);
    assert.equal(report.rosterMax, 40);
    assert.ok(report.stateFrames.min >= 20, "every client must receive racing state");
    assert.equal(report.resume.dropped, 4, "every planned resumer must actually drop");
    assert.equal(report.resume.resumed, 4);
    assert.equal(report.resume.sameRoom, 4);
    assert.ok(report.finish.count > 0, "the race must deliver at least one finish");
    assert.equal(report.finish.unique, report.finish.count);
    assert.equal(report.cheatContainment.leaks, 0);
    assert.deepEqual(report.errors, []);
    console.log("Strict 40-client coverage, 4 actual resumes, observed unique finish and zero harness-detected impossible movement: PASS");
  } finally {
    if (bot.exitCode === null) bot.kill();
    rmSync(temp, { recursive: true, force: true });
  }
}

async function main() {
  runCargo(["test", "--workspace", "--locked"]);
  runCargo(["build", "--workspace", "--locked"]);
  const metadata = JSON.parse(runCargo(["metadata", "--locked", "--no-deps", "--format-version", "1"], {
    stdio: ["ignore", "pipe", "inherit"], encoding: "utf8",
  }));
  const binary = join(metadata.target_directory, "debug", process.platform === "win32" ? "sunbird-server.exe" : "sunbird-server");
  const local = await startServer(binary);
  try {
    await sessionChecks(local);
    await runBotsim(local.ws);
  } finally {
    for (const socket of clients) socket.terminate();
    clients.clear();
    const exited = once(local.server, "exit", { signal: AbortSignal.timeout(3000) });
    local.server.kill();
    try { await exited; } catch { local.server.kill("SIGKILL"); }
  }
}

main().catch((error) => { console.error("Rust local gate failed:", error); process.exitCode = 1; });

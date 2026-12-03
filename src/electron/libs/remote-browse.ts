import { LettaAgentClient, type ComputerSelector } from "@letta-ai/letta-agent-sdk";
import { getConnectionConfig, load } from "./settings.js";

/**
 * Sanitized folder-chain diagnostics behind LETTASPHERE_DEBUG_BROWSE=1.
 * Logs STAGE + timing + error class + reply FIELD NAMES (allowlisted) —
 * never values, paths, credentials, or identifiers. Correlation IDs are
 * anonymous per-attempt counters. Opt-in env var: disabled = the gate
 * is checked once at module scope; no logging code runs when off.
 */
const DEBUG_BROWSE = process.env.LETTASPHERE_DEBUG_BROWSE === "1";
let debugSeq = 0;
function dbg(stage: string, detail: Record<string, string | number | boolean>): void {
  if (!DEBUG_BROWSE) return;
  const id = ++debugSeq;
  const parts = Object.entries(detail).map(([k, v]) => `${k}=${String(v).slice(0, 60)}`);
  console.log(`[browse#${id}] ${stage} ${parts.join(" ")}`);
}

/**
 * Remote/sandbox directory browsing for the folder picker.
 *
 * COMPUTERS: speaks the remote-environment listener protocol directly —
 * `list_in_directory` over the environment's status websocket (the same
 * command chat.letta.com and the Letta desktop app use). Instant, and it
 * creates NOTHING: no conversations, no agent turns.
 *
 * SANDBOX: managed sandboxes have no listener socket; listings run as one
 * transport directly (same protocol as computers) — zero conversations,
 * zero turns.
 */

let cloudClient: LettaAgentClient | null = null;

function config() {
  return getConnectionConfig();
}

function client(): LettaAgentClient {
  cloudClient ??= new LettaAgentClient({
    backend: "cloud",
    ...(config().apiKey ? { apiKey: config().apiKey } : {}),
    ...(config().apiBaseUrl ? { apiBaseUrl: config().apiBaseUrl } : {}),
  });
  return cloudClient;
}

const cache = new Map<string, string[]>();

// --- Computers: environment listener protocol -------------------------------

const envClients = new Map<string, unknown>();

async function envListClient(connectionId: string): Promise<{
  requestRaw: (message: unknown, options: unknown) => Promise<unknown>;
  close: () => Promise<void>;
}> {
  const hit = envClients.get(connectionId);
  dbg("env-socket-lookup", { cached: hit !== undefined });
  if (hit) {
    // cache-buster: a cached socket can be dead (server rotated the lease,
    // network blip) — requestRaw on it hangs until the caller's timeout.
    // Verify liveness with a cheap 3s ping; dead sockets get replaced.
    try {
      const pingId = `ping-${Date.now()}`;
      await Promise.race([
        (hit as { requestRaw: (m: unknown, o: unknown) => Promise<unknown> }).requestRaw(
          { type: "get_cwd_map", request_id: pingId },
          { predicate: (m: { type?: string; request_id?: string }) => m?.request_id === pingId, timeoutMs: 3_000 } as never,
        ),
        new Promise((_, reject) => setTimeout(() => reject(new Error("ping-timeout")), 3_000)),
      ]);
      return hit as never;
    } catch {
      dbg("env-socket-ping-dead", {});
      await (hit as { close: () => Promise<void> }).close().catch(() => undefined);
      envClients.delete(connectionId);
    }
  }
  const { createAppServerClient } = await import("@letta-ai/letta-code/app-server-client");
  const url = `wss://api.letta.com/v1/environments/${encodeURIComponent(
    connectionId,
  )}/status/ws?conversationId=default&channel=stream`;
  const apiKey = config().apiKey;
  const opened = await createAppServerClient({
    url: apiKey ? `${url}&token=${apiKey}` : url,
  } as never).connect();
  const wrapped = opened as never;
  envClients.set(connectionId, wrapped);
  envClientsStamped.set(connectionId, Date.now());
  // Close-event eviction: a clean server-side close evicts immediately
  // instead of waiting for the next browse's failed ping.
  (wrapped as { onClose?: (cb: () => void) => void }).onClose?.(() => evictEnvClient(connectionId));
  return wrapped;
}

const ENV_SOCKET_TTL_MS = 10 * 60 * 1000; // lease rotations make old sockets suspect
const envClientsStamped = new Map<string, number>();

/** Evict a cached env socket (called on close events + TTL checks). */
function evictEnvClient(connectionId: string): void {
  const hit = envClients.get(connectionId);
  envClients.delete(connectionId);
  envClientsStamped.delete(connectionId);
  if (hit) void (hit as { close: () => Promise<void> }).close().catch(() => undefined);
}

async function listOnComputer(selector: ComputerSelector, path: string): Promise<string[]> {
  dbg("list-on-computer-entry", {});
  // resolve() can hang (API stall) — cap it; a hung resolve previously hung
  // the whole browse chain despite transport-level guards.
  const resolved = await Promise.race([
    client().computers.resolve(selector),
    new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error("Computer lookup timed out.")), 10_000),
    ),
  ]);
  if (!resolved.connectionId) throw new Error("That computer is offline.");
  // TTL: sockets older than the lease-rotation window get evicted proactively
  // (not on the failed-ping path — every browse was paying a 3s dead-ping tax).
  const stamped = envClientsStamped.get(resolved.connectionId) ?? 0;
  if (Date.now() - stamped > ENV_SOCKET_TTL_MS) {
    evictEnvClient(resolved.connectionId);
  }
  const env = await envListClient(resolved.connectionId);
  const requestId = `browse-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  dbg("list-in-directory-request", {});
  const reply = (await env.requestRaw(
    { type: "list_in_directory", path, request_id: requestId, include_files: false },
    {
      predicate: (message: { type?: string; request_id?: string }) =>
        message?.type === "list_in_directory_response" && message?.request_id === requestId,
    } as never,
  )) as { success?: boolean; folders?: string[]; error?: string };
  if (!reply.success) throw new Error(reply.error ?? "The listing failed.");
  return reply.folders ?? [];
}




// --- Sandbox: the session transport speaks list_in_directory directly -------

/**
 * A persistent sandbox session used ONLY as a listing transport: the session
 * attaches the agent's managed sandbox, and its app-server connection answers
 * the `list_in_directory` protocol command directly — instant, zero turns,
 * zero conversations (verified against live sandboxes). Kept alive for the
 * app's lifetime; recreated lazily if it drops.
 */
let sandboxSession: unknown | null = null;

type RawClient = {
  requestRaw: (
    message: unknown,
    options: { predicate: (message: { type?: string; request_id?: string }) => boolean },
  ) => Promise<{ success?: boolean; folders?: string[]; error?: string }>;
};

// SANDBOX BOOT INVARIANTS (Uncia #37 R1 — untracked until now; the PR #29
// flight-leak class): (1) sandboxBoot is ASSIGNED only when null (the guard
// returns on non-null) — two boots never overlap; (2) the finally belongs to
// the CALLER whose await settled — the slot clears only after THAT boot
// settled, and a shared caller awaiting the same promise settles with it;
// (3) failure paths clear sandboxSession (the session), never sandboxBoot
// (the slot) — the slot's finally is the only slot-null. One refactor away
// from breaking silently if any of these moves.
//
// Single-flight + fail-fast cache for sandbox boot (Harry's Dec 2 bug report:
// the SDK's session-orphan bug — each initialize() failure leaves a permanent
// empty conversation server-side, and the caller's retry loop multiplied them
// ~6x per launch. 578 fleet-wide). The app cannot fix the SDK's rollback gap,
// but it CAN stop amplifying it:
let sandboxBoot: Promise<RawClient> | null = null;
let sandboxFailure: { message: string; at: number } | null = null;
const SANDBOX_FAILURE_BACKOFF_MS = 60_000;

async function sandboxTransport(): Promise<RawClient> {
  // 1. A working cached session wins.
  if (sandboxSession) {
    const existing = (
      (sandboxSession as { controller?: { client?: RawClient } }).controller ?? {}
    ).client;
    if (existing) return existing;
  }
  // 2. FAIL-FAST: a recent boot failure short-circuits WITHOUT createSession —
  //    the retry loop's every attempt otherwise mints another orphan
  //    conversation server-side. Backoff window: 60s, then one real retry.
  if (sandboxFailure && Date.now() - sandboxFailure.at < SANDBOX_FAILURE_BACKOFF_MS) {
    throw new Error(sandboxFailure.message);
  }
  // 3. SINGLE-FLIGHT: concurrent callers share the in-flight boot instead of
  //    stacking N createSession calls (N orphan conversations on failure).
  if (sandboxBoot) return sandboxBoot;
  sandboxBoot = (async () => {
    const stored = load();
    // The user-side sandbox gate (Harry, Dec 2): disallow = fail fast
    // client-side, BEFORE createSession — the SDK orphan-bug amplifier
    // never fires. The org-level block (CLOUD_SANDBOX_DISABLED) remains
    // the server's authority; this is the personal preference layer.
    if (stored.allowCloudSandbox === false) {
      throw new Error(
        "Cloud sandbox is turned off in Settings — pick a machine target for folder browsing.",
      );
    }
    const agentId = stored.agentIds?.cloud ?? stored.agentIds?.local ?? "";
    if (!agentId) throw new Error("Select an agent before browsing folders.");
    const session = client().createSession(agentId, {
      permissionMode: "unrestricted",
    });
    try {
      await (session as unknown as { initialize?: () => Promise<void> }).initialize?.();
    } catch (error) {
      // The real cause (e.g. 403 CLOUD_SANDBOX_DISABLED, cloud-credits-exhausted)
      // must reach the chip — the generic "did not come up" hid an actionable
      // message for days. ALSO: never cache a failed session (the Phase-2
      // review's cache-poisoning bug) and record the failure for fail-fast.
      const message = error instanceof Error ? error.message : String(error);
      const symptom = message.includes("credits")
        ? "Cloud sandbox needs credits (chat.letta.com/preferences/usage) — pick a machine target or add credits."
        : message.includes("CLOUD_SANDBOX_DISABLED") || message.includes("sandbox")
          ? "Cloud sandboxes are disabled for this org — pick a machine target for folder browsing."
          : `Sandbox session failed: ${message}`;
      sandboxFailure = { message: symptom, at: Date.now() };
      sandboxSession = null;
      throw new Error(symptom, { cause: error });
    }
    sandboxSession = session;
    const transport = ((session as { controller?: { client?: RawClient } }).controller ?? {})
      .client;
    if (!transport) {
      // Transport-missing after successful initialize: the SDK holds an
      // initialized-but-untransported session whose server-side conversation
      // is an orphan of the same species this PR fights — best-effort close
      // (the same optional surface PR #29's finishTurn already assumes).
      void (session as unknown as { close?: () => Promise<void> }).close?.().catch(() => {});
      sandboxFailure = { message: "The sandbox transport did not come up.", at: Date.now() };
      sandboxSession = null;
      throw new Error("The sandbox transport did not come up.");
    }
    sandboxFailure = null;
    return transport;
  })();
  try {
    return await sandboxBoot;
  } finally {
    sandboxBoot = null;
  }
}

async function listInSandbox(path: string): Promise<string[]> {
  const transport = await sandboxTransport();
  const requestId = `sbx-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const reply = await transport.requestRaw(
    { type: "list_in_directory", path, request_id: requestId, include_files: false },
    {
      predicate: (message) =>
        message?.type === "list_in_directory_response" && message?.request_id === requestId,
    },
  );
  if (!reply.success) throw new Error(reply.error ?? "The listing failed.");
  return reply.folders ?? [];
}

// --- Public -------------------------------------------------------------------

export async function listRemoteDirectory(
  selector: ComputerSelector | null,
  path: string,
): Promise<string[]> {
  const key = `${JSON.stringify(selector ?? "sandbox")}|${path}`;
  const hit = cache.get(key);
  if (hit) return hit;
  const dirs = selector ? await listOnComputer(selector, path) : await listInSandbox(path);
  cache.set(key, dirs);
  return dirs;
}

/** Invalidate on demand (fresh listing after remote changes). */
export function clearBrowseCache(): void {
  cache.clear();
}

/** The target's default working directory (boot_working_directory). */
export async function getDefaultDirectory(
  selector: ComputerSelector | string | null,
): Promise<string> {
  dbg("default-directory-entry", {
    selectorKind: selector === "remote-default" ? "remote-default" : selector === null ? "null" : typeof selector === "object" && "deviceId" in selector ? "deviceId" : typeof selector,
  });
  // "remote-default": the app's remote-env mode target — this machine's own
  // registration (the spawn the runtime owns). Resolves via its connection.
  let effectiveSelector: ComputerSelector | null;
  if (selector === "remote-default") {
    // This machine's LIVE registration: the adopted external one when the
    // app is adopting (remoteEnvState is the OWNED spawn — null while
    // riding an external registration), else the owned spawn's own id.
    const { remoteEnvState, remoteAdoptionState } = await import("./remote-env.js");
    const adoption = remoteAdoptionState();
    if (adoption.kind === "adopted" && adoption.connectionId) {
      effectiveSelector = { connectionId: adoption.connectionId };
    } else {
      const state = remoteEnvState();
      if (state.connectionId) effectiveSelector = { connectionId: state.connectionId };
      else throw new Error("This machine's remote registration is not up yet.");
    }
  } else {
    effectiveSelector = (selector ?? null) as ComputerSelector | null;
  }
  dbg("transport-branch", { path: effectiveSelector ? "env" : "sandbox" });
  const transport: RawClient = effectiveSelector
    ? await envListClientFor(effectiveSelector)
    : await sandboxTransport();
  const requestId = `dflt-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const t1 = Date.now();
  const reply = (await transport.requestRaw(
    { type: "get_cwd_map", request_id: requestId },
    {
      predicate: (message: { type?: string; request_id?: string }) =>
        message?.type === "get_cwd_map_response" && message?.request_id === requestId,
    },
  )) as { success?: boolean; boot_working_directory?: string; error?: string };
  dbg("get-cwd-map-reply", {
    ms: Date.now() - t1,
    success: reply.success ?? "absent",
    // FIELD NAMES only (allowlisted), never values: the reply-shape probe.
    hasBootDir: reply.boot_working_directory !== undefined,
    errorPresent: reply.error !== undefined,
  });
  if (!reply.success) throw new Error(reply.error ?? "Could not read the default folder.");
  return reply.boot_working_directory ?? "/";
}

async function envListClientFor(selector: ComputerSelector): Promise<RawClient> {
  const t0 = Date.now();
  const resolved = await client().computers.resolve(selector);
  dbg("computers-resolve", { ms: Date.now() - t0, online: Boolean(resolved.connectionId) });
  if (!resolved.connectionId) throw new Error("That computer is offline.");
  const env = await envListClient(resolved.connectionId);
  return env as unknown as RawClient;
}

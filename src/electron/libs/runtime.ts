import { randomUUID } from "node:crypto";
import {
  LettaAgentClient,
  createTranscriptAccumulator,
  type CanUseToolResponse,
  type LettaAgent,
  type LettaCodeSession,
  type LettaConversation,
  type TranscriptAccumulator,
  type TranscriptRow,
} from "@letta-ai/letta-agent-sdk";
import type {
  AgentDetails,
  AgentSummary,
  AgentUpdate,
  AppEvent,
  ApprovalDecision,
  ApprovalRequest,
  ChatRow,
  ConnectionState,
  ConversationSummary,
  HistoryResult,
  SendMessageInput,
} from "../types.js";
import { startAppServer, type AppServerHandle } from "./app-server.js";
import { adoptOrSpawn } from "./remote-env.js";
import { serverBackend, setControlTarget } from "./control.js";
import {
  type ConnectionConfig,
  forgetConversation,
  getConnectionConfig,
  getConversationCwd,
  getPermissionMode,
  load,
  getSettings,
  rememberCwd,
  setAgentId,
} from "./settings.js";
import { describeError, mergeHistory, projectHistory, toChatRow } from "./transcript.js";
import { wireContent, type AttachmentView } from "./attachments.js";

/**
 * Everything that talks to Letta: the SDK client, agent and conversation
 * management, and the turns currently streaming.
 */

type PendingApproval = {
  request: ApprovalRequest;
  resolve: (response: CanUseToolResponse) => void;
};

type Turn = {
  conversationId: string;
  /** Owning agent — approval/turn events carry it so cross-agent signal
   *  resolution never depends on the renderer's index freshness. */
  agentId: string;
  session: LettaCodeSession;
  accumulator: TranscriptAccumulator;
  /** Last version of each row sent to the renderer, for identity diffing. */
  sent: Map<string, TranscriptRow>;
  approvals: Map<string, PendingApproval>;
  activity: string | null;
  flushTimer: NodeJS.Timeout | null;
  stopped: boolean;
  finished: boolean;
  /** Wall-clock of the last stream event — the zombie-watchdog's input.
   *  A turn producing NOTHING for STALL_MS is a wedged stream, not work. */
  lastEventAt: number;
};

const ROW_FLUSH_MS = 40;
const STOP_GRACE_MS = 5_000;
/**
 * Zombie-turn watchdog: a turn with NO stream event for this long is a wedged
 * stream (silent socket death, keepalive holding the for-await open, server
 * never sending result). Without the sweep such a turn leaks forever in the
 * `turns` map — loadHistory re-reports running=true on every open, the rail
 * pulses "Working" from the stale turn.started, and the ONLY cure was the
 * stop button on a conversation the user isn't looking at.
 *
 * 5 minutes: tool calls legitimately take minutes (gradle, CI, long agents);
 * 5min of ZERO stream events (not even loop_status/heartbeat rows) is not
 * work-in-progress, it's death. Uncia-adversarial reviewed Nov 27.
 */
const TURN_STALL_MS = 5 * 60_000;
/** Watchdog interval — sweeps the turns map for stalled entries. */
const TURN_STALL_SWEEP_MS = 60_000;
const TITLE_MAX_CHARS = 60;

const ACTIVITY: Record<string, string | null> = {
  SENDING_API_REQUEST: "Thinking",
  WAITING_FOR_API_RESPONSE: "Thinking",
  PROCESSING_API_RESPONSE: "Responding",
  RETRYING_API_REQUEST: "Retrying",
  WAITING_ON_APPROVAL: "Waiting for approval",
  EXECUTING_CLIENT_SIDE_TOOL: "Running tool",
  EXECUTING_COMMAND: "Running command",
  WAITING_ON_INPUT: null,
};

let emit: (event: AppEvent) => void = () => {};
let client: LettaAgentClient | null = null;
let server: AppServerHandle | null = null;
let connecting: Promise<LettaAgentClient> | null = null;
let connection: ConnectionState = { status: "connecting", backend: "local" };

const turns = new Map<string, Turn>();
const conversations = new Map<string, ConversationSummary>();

export function initRuntime(emitter: (event: AppEvent) => void): void {
  emit = emitter;
  connection = { status: "connecting", backend: getConnectionConfig().backend };
  void ensureClient().catch(() => {
    // The failure is already reflected in the connection state.
  });
}

// --- Connection -------------------------------------------------------------

function setConnection(state: ConnectionState): void {
  connection = state;
  emit({ type: "connection", state });
}

export function getConnection(): ConnectionState {
  return connection;
}

/** Connection failures the user can fix get a message that says how. */
function describeConnectionError(error: unknown, config: ConnectionConfig): string {
  const detail = describeError(error);
  if (config.backend === "remote" && /WebSocket|ECONNREFUSED|ENOTFOUND/i.test(detail)) {
    return `Could not reach the Letta server at ${config.serverUrl}. Check that it is running and that the URL is correct.`;
  }
  if (config.backend === "cloud" && /LETTA_API_KEY/.test(detail)) {
    return "Add your Letta API key in Settings to use Letta Cloud.";
  }
  return detail;
}

function cloudClientForAdoption(): LettaAgentClient {
  const config = getConnectionConfig();
  return new LettaAgentClient({
    backend: "cloud",
    ...(config.apiKey ? { apiKey: config.apiKey } : {}),
    ...(config.apiBaseUrl ? { apiBaseUrl: config.apiBaseUrl } : {}),
  });
}

async function connect(): Promise<LettaAgentClient> {
  const config = getConnectionConfig();
  setConnection({ status: "connecting", backend: config.backend });

  let next: LettaAgentClient | null = null;
  let owned: AppServerHandle | null = null;
  const mode = load().executionMode ?? "local";
  try {
    // Assigned by whichever branch builds the client; the initializer only
    // satisfies flow analysis for the mutually-exclusive shape above.
    let detail = "Letta Cloud";
    // Execution mode 3 — cloud-only: direct cloud client. Sessions run in
    // the SDK-managed sandbox or on a registered computer (per-conversation
    // pick); no local process, no local file access.
    if (mode === "cloud-only") {
      next = new LettaAgentClient({
        backend: "cloud",
        ...(config.apiKey ? { apiKey: config.apiKey } : {}),
        ...(config.apiBaseUrl ? { apiBaseUrl: config.apiBaseUrl } : {}),
      });
      detail = "Letta Cloud (cloud-only)";
    }
    // Execution mode 2 — remote-env: register this machine as a remote
    // environment (letta server, remote mode), then connect as a cloud
    // client; execution lands on this box's own registration.
    if (!next && mode === "remote-env") {
      // Adopt an existing online registration on this machine when present
      // (never kills it); otherwise spawn ours. Watch/replace runs inside.
      void adoptOrSpawn(cloudClientForAdoption(), {
        ...(config.apiKey ? { LETTA_API_KEY: config.apiKey } : {}),
        ...(config.apiBaseUrl ? { LETTA_BASE_URL: config.apiBaseUrl } : {}),
      });
      next = new LettaAgentClient({
        backend: "cloud",
        ...(config.apiKey ? { apiKey: config.apiKey } : {}),
        ...(config.apiBaseUrl ? { apiBaseUrl: config.apiBaseUrl } : {}),
      });
      detail = "Letta Cloud (via this machine's remote registration)";
    }
    // Execution routing is MUTUALLY EXCLUSIVE (audit D01): the private-server
    // branch used to be a plain `else`, so cloud-only and remote-env — which
    // had already built a cloud client — fell into it, spawned a local app
    // server and REPLACED the cloud client. The UI then reported "cloud"
    // while every session ran locally and the per-conversation computer pick
    // was dropped at resumeSession. The private server belongs to local
    // execution only.
    if (config.backend === "remote" && !next) {
      if (!config.serverUrl) throw new Error("Add your Letta server URL in Settings.");
      next = new LettaAgentClient({
        backend: "remote",
        url: config.serverUrl,
        ...(config.serverToken ? { authToken: config.serverToken } : {}),
      });
      detail = config.serverUrl;
    } else if (!next) {
      const cloud = config.backend === "cloud";
      owned = await startAppServer({
        harnessBackend: cloud ? "api" : "local",
        env: cloud
          ? {
              ...(config.apiKey ? { LETTA_API_KEY: config.apiKey } : {}),
              ...(config.apiBaseUrl ? { LETTA_BASE_URL: config.apiBaseUrl } : {}),
            }
          : {},
      });
      next = new LettaAgentClient({
        backend: "local",
        appServer: { url: owned.url, harnessBackend: cloud ? "api" : "local" },
      });
      detail = cloud ? "Letta Cloud" : "This computer";
    }

    // A cheap request that proves the server is reachable and authenticated.
    await next.agents.list({ limit: 1 });

    // The control endpoint is the app-server this build actually owns or the
    // configured remote — never an empty URL. Cloud-only/remote-env with no
    // server URL have no app-server control surface; consumers degrade to
    // "unavailable" (serverBackend → null) instead of hanging on "".
    setControlTarget(
      owned
        ? { url: owned.url }
        : config.serverUrl
          ? {
              url: config.serverUrl,
              ...(config.serverToken ? { authToken: config.serverToken } : {}),
            }
          : null,
    );
    const providers = (await serverBackend()) === "local";

    owned?.onExit((reason) => {
      if (server !== owned) return;
      void disconnect().then(() => {
        setConnection({ status: "error", backend: config.backend, error: describeError(reason) });
      });
    });
    client = next;
    server = owned;
    setConnection({ status: "ready", backend: config.backend, detail, providers });
    return next;
  } catch (error) {
    setControlTarget(null);
    await next?.close().catch(() => undefined);
    owned?.close();
    setConnection({
      status: "error",
      backend: config.backend,
      error: describeConnectionError(error, config),
    });
    throw error;
  }
}

/**
 * Cached-client liveness probe. The env sockets got ping-guard + TTL +
 * close-eviction (Nov); the MAIN client had NOTHING: its websocket can die
 * silently mid-session (NAT idle-kill, network blip — keepalive holds the
 * socket object, no close event), `client` stays cached, and every
 * computers.resolve() hangs forever. First symptom: the folder chip stops
 * resolving "after a few conversation switches" (never on launch — launch
 * builds a fresh client). Discovery retries 5× against the same dead client.
 *
 * Probe: agents.list(limit 1) — the same cheap request connect() uses to
 * prove reachability. 5s cap. Dead → close + null + reconnect (with the
 * existing retry/backoff). Concurrent callers share one probe flight.
 */
let probing: Promise<LettaAgentClient> | null = null;

function probeClient(c: LettaAgentClient): Promise<boolean> {
  return Promise.race([
    c.agents.list({ limit: 1 }).then(() => true, () => false),
    new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 5_000)),
  ]);
}

async function ensureClientLive(): Promise<LettaAgentClient> {
  const cached = client;
  if (!cached) return connectWithRetry();
  if (await probeClient(cached)) return cached;
  // Dead: evict and rebuild. close() on an already-dead socket is caught.
  console.warn("[client] main client failed liveness probe — reconnecting");
  await cached.close().catch(() => undefined);
  if (client === cached) client = null;
  return connectWithRetry();
}

function ensureClient(): Promise<LettaAgentClient> {
  if (client && !probing) {
    probing = ensureClientLive().finally(() => {
      probing = null;
    });
    return probing;
  }
  if (probing) return probing;
  connecting ??= connectWithRetry().finally(() => {
    connecting = null;
  });
  return connecting;
}

/** connect() with a hard timeout and bounded retry — a wedged handshake
 *  (adoption stall, silent spawn death) previously left the app on the
 *  init spinner FOREVER with no retry and no error. Now: 45s cap per
 *  attempt, 3 attempts with backoff, then a surfaced error state. */
async function connectWithRetry(): Promise<LettaAgentClient> {
  const TIMEOUT_MS = 45_000;
  const MAX_ATTEMPTS = 3;
  let lastError: unknown = null;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    try {
      const result = await Promise.race([
        connect(),
        new Promise<never>((_, reject) =>
          setTimeout(
            () => reject(new Error(`Connection attempt ${attempt} timed out after ${TIMEOUT_MS / 1000}s`)),
            TIMEOUT_MS,
          ),
        ),
      ]);
      return result;
    } catch (error) {
      lastError = error;
      console.warn(`[connect] attempt ${attempt}/${MAX_ATTEMPTS} failed:`, String(error).slice(0, 200));
      if (attempt < MAX_ATTEMPTS) {
        await new Promise((resolve) => setTimeout(resolve, 2000 * attempt));
      }
    }
  }
  // All attempts exhausted: surface an error state (never spin forever).
  setConnection({ status: "error", backend: getConnectionConfig().backend, error: String(lastError).slice(0, 300) });
  throw lastError;
}

export async function disconnect(): Promise<void> {
  await connecting?.catch(() => undefined);
  for (const turn of [...turns.values()]) {
    turn.stopped = true;
    finishTurn(turn);
  }
  conversations.clear();
  setControlTarget(null);
  const previousClient = client;
  const previousServer = server;
  client = null;
  server = null;
  await previousClient?.close().catch(() => undefined);
  previousServer?.close();
}

export async function reconnect(): Promise<ConnectionState> {
  await disconnect();
  await ensureClient().catch(() => undefined);
  return connection;
}

// --- Agents and models ------------------------------------------------------

function toAgentSummary(agent: LettaAgent): AgentSummary {
  return {
    id: agent.id,
    name: agent.name || "Untitled agent",
    description: agent.description ?? null,
    model: agent.model ?? agent.llm_config?.handle ?? null,
  };
}

export async function listAgents(): Promise<AgentSummary[]> {
  const sdk = await ensureClient();
  const agents = await sdk.agents.list({ limit: 100 });
  return agents.map(toAgentSummary);
}

export async function createAgent(input: { name: string; model?: string }): Promise<AgentSummary> {
  const sdk = await ensureClient();
  const agentId = await sdk.createAgent({
    name: input.name.trim() || "My agent",
    ...(input.model ? { model: input.model } : {}),
  });
  setAgentId(agentId);
  return toAgentSummary(await sdk.agents.retrieve(agentId));
}

export async function getAgent(agentId: string): Promise<AgentDetails> {
  const sdk = await ensureClient();
  const agent = await sdk.agents.retrieve(agentId);
  return { ...toAgentSummary(agent), system: agent.system ?? "" };
}

export async function updateAgent(agentId: string, update: AgentUpdate): Promise<AgentSummary> {
  const sdk = await ensureClient();
  const name = update.name?.trim();
  return toAgentSummary(
    await sdk.agents.update(agentId, {
      ...(name ? { name } : {}),
      ...(update.description !== undefined ? { description: update.description.trim() } : {}),
      ...(update.model ? { model: update.model } : {}),
      ...(update.system !== undefined ? { system: update.system } : {}),
    }),
  );
}

/** Permanently delete an agent, with its memory and conversations. */
export async function deleteAgent(agentId: string): Promise<void> {
  const sdk = await ensureClient();
  for (const conversation of [...conversations.values()]) {
    if (conversation.agentId !== agentId) continue;
    await stopTurn(conversation.id);
    conversations.delete(conversation.id);
    forgetConversation(conversation.id);
  }
  await sdk.agents.delete(agentId);
  if (getSettings().agentId === agentId) setAgentId(null);
}

// --- Conversations ----------------------------------------------------------

function timestamp(value: unknown): number {
  const parsed = typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isNaN(parsed) ? 0 : parsed;
}

function toConversationSummary(conversation: LettaConversation): ConversationSummary {
  const summary: ConversationSummary = {
    id: conversation.id,
    agentId: conversation.agent_id,
    title: conversation.summary?.trim() ?? "",
    updatedAt:
      timestamp(conversation.last_message_at) ||
      timestamp(conversation.updated_at) ||
      timestamp(conversation.created_at),
    model: conversation.model ?? null,
    cwd: getConversationCwd(conversation.id),
    // Empty-sink signal (Harry, Dec 2: "chat.letta.com takes conversations
    // with no messages and sends them to the bottom"). Sorting only.
    hasMessages: conversation.last_message_at != null,
  };
  conversations.set(summary.id, summary);
  return summary;
}

function titleFrom(text: string): string {
  const line = text.trim().split("\n")[0]?.trim() ?? "";
  return line.length > TITLE_MAX_CHARS ? `${line.slice(0, TITLE_MAX_CHARS - 1).trimEnd()}...` : line;
}

/** In-process memo: display fields recovered via retrieve for rows whose list
 * projection nulled summary+last_message_at (id -> fields). Populated by
 * verification passes; READ by the instant list (fills gaps, never blocks
 * and never overrides — Uncia N1, PR #15). */
const enrichedFields = new Map<string, { summary: string | null; last_message_at: string | null }>();

/**
 * IMMEDIATE paint: titled rows from one API page, ZERO probing — the
 * fast-paint path (Harry: "page a few conversations at a time to give
 * the UI much faster seeming response time"). The titled filter is a
 * heuristic: it catches most husks (cron shells lack titles) but NOT
 * all — a titled-but-empty row paints and stays (the retain-by-default
 * contract: zero-probe rows are marked, never removed).
 */
export async function listConversationsImmediate(
  agentId: string,
  pageSize = 25,
): Promise<ConversationSummary[]> {
  const sdk = await ensureClient();
  const page = await sdk.conversations.list({ agentId, limit: 100 });
  return page
    .filter(
      (conversation) =>
        !conversation.archived &&
        Boolean(
          conversation.summary ||
            conversation.last_message_at ||
            (conversation as { name?: string | null }).name,
        ),
    )
    .slice(0, pageSize)
    .map(toConversationSummary)
    .sort((a, b) => (a.hasMessages !== b.hasMessages ? (a.hasMessages ? -1 : 1) : b.updatedAt - a.updatedAt));
}

export async function listConversationsFirstPage(
  agentId: string,
  pageSize = 25,
): Promise<ConversationSummary[]> {
  // First page: titled rows, NO PROBING (the PR #34 ruling extended —
  // Harry's Nov 30 report: "list still slow" even after the instant list;
  // the remaining wall was THIS path's 50-candidate probe sweep, the same
  // 10s class). The probe gate is gone from EVERY display path; husks
  // render per the retain-by-default ruling.
  const sdk = await ensureClient();
  const page = await sdk.conversations.list({ agentId, limit: 100 });
  return page
    .filter(
      (conversation) =>
        !conversation.archived &&
        Boolean(
          conversation.summary ||
            conversation.last_message_at ||
            (conversation as { name?: string | null }).name,
        ),
    )
    .slice(0, pageSize)
    .map(toConversationSummary)
    .sort((a, b) => (a.hasMessages !== b.hasMessages ? (a.hasMessages ? -1 : 1) : b.updatedAt - a.updatedAt));
}

export async function listConversationsPaged(
  agentId: string,
  onPartial: (page: ConversationSummary[]) => void,
): Promise<ConversationSummary[]> {
  return listConversations(agentId, onPartial);
}

export async function listConversations(
  agentId: string,
  onPartial?: (page: ConversationSummary[]) => void,
): Promise<ConversationSummary[]> {
  const sdk = await ensureClient();
  // Fetch ALL pages: the agent's conversation count can far exceed one page
  // (443 here, ~400 cron husks), and real conversations sit beyond page 1.
  // Each page is emitted via onPartial AS IT ARRIVES (Harry Nov 30: "loads a
  // few conversations up front, then takes a while to load the rest" — the
  // sequential page fetches were the remaining wall; progressive page commits
  // render each 100-row batch the moment its round-trip completes).
  const list = [];
  let after: string | undefined;
  let capped = false;
  for (let page = 0; page < 10; page++) {
    const batch = await sdk.conversations.list({
      agentId,
      limit: 100,
      ...(after ? { after } : {}),
    });
    list.push(...batch);
    if (onPartial) {
      onPartial(
        batch
          .filter((conversation) => !conversation.archived)
          .map((conversation) => {
            const extra = enrichedFields.get(conversation.id);
            const merged = extra
              ? {
                  ...conversation,
                  summary: conversation.summary ?? extra.summary,
                  last_message_at: conversation.last_message_at ?? extra.last_message_at,
                }
              : conversation;
            return toConversationSummary(merged);
          })
          .sort((a, b) => (a.hasMessages !== b.hasMessages ? (a.hasMessages ? -1 : 1) : b.updatedAt - a.updatedAt)),
      );
    }
    if (batch.length < 100) break;
    // A full 10th page means the loop exits with conversations still unfetched
    // — silent truncation is the bug class that hides them, so say so loudly.
    if (page === 9) capped = true;
    after = batch[batch.length - 1]?.id;
  }
  if (capped) {
    console.log("[convlist] pagination cap reached — conversations beyond page 10 are NOT shown");
  }
  // INSTANT LIST (Harry, Nov 30: "10 seconds later, it loads the rest" —
  // the probe sweep WAS the 10s): return the raw paged list immediately.
  // NO husk probing, NO enrichment blocking display. Husks (zero-message
  // shells) render as "New chat"-style rows — the retain-by-default trade
  // Harry accepted ("go with optimal"). The hasMessages/enrich machinery
  // stays for callers that need verification (getAgentLayout-adjacent
  // future work); the DISPLAY path never waits on it again.
  return list
    .filter((conversation) => !conversation.archived)
    .map((conversation) => {
      const extra = enrichedFields.get(conversation.id);
      // Memo fills gaps, never overrides (Uncia N1, PR #15) — enrichment
      // accumulated by EARLIER sweeps still helps, it just never blocks.
      const merged = extra
        ? {
            ...conversation,
            summary: conversation.summary ?? extra.summary,
            last_message_at: conversation.last_message_at ?? extra.last_message_at,
          }
        : conversation;
      return toConversationSummary(merged);
    })
    .sort((a, b) => (a.hasMessages !== b.hasMessages ? (a.hasMessages ? -1 : 1) : b.updatedAt - a.updatedAt));
}

export async function renameConversation(
  conversationId: string,
  title: string,
): Promise<ConversationSummary> {
  const sdk = await ensureClient();
  return toConversationSummary(
    await sdk.conversations.update(conversationId, { summary: title.trim() }),
  );
}

export async function deleteConversation(conversationId: string): Promise<void> {
  await stopTurn(conversationId);
  // The SDK's ConversationsClient (management transport) exposes no delete
  // (verified: createConversationsClient's returned surface). The REST route
  // EXISTS on the server (404-not-405 on a nonexistent id, verified live).
  // Raw fetch against the API base URL — the same credentials/connection
  // the SDK itself uses (getConnectionConfig: apiBaseUrl + apiKey).
  const config = getConnectionConfig();
  const base = (config.apiBaseUrl ?? "https://api.letta.com").replace(/\/$/, "");
  const response = await fetch(`${base}/v1/conversations/${conversationId}`, {
    method: "DELETE",
    headers: {
      ...(config.apiKey ? { Authorization: `Bearer ${config.apiKey}` } : {}),
      ...(config.serverToken ? { "X-App-Server-Token": config.serverToken } : {}),
    },
  });
  if (!response.ok) {
    throw new Error(`Delete failed: ${response.status} ${response.statusText}`);
  }
  conversations.delete(conversationId);
  forgetConversation(conversationId);
}

export async function archiveConversation(conversationId: string): Promise<void> {
  const sdk = await ensureClient();
  await stopTurn(conversationId);
  await sdk.conversations.update(conversationId, { archived: true });
  conversations.delete(conversationId);
  forgetConversation(conversationId);
}

const DEBUG_HISTORY = process.env.LETTASPHERE_DEBUG_HISTORY === "1";
let histSeq = 0;

export async function loadHistory(conversationId: string, limit: number): Promise<HistoryResult> {
  const sdk = await ensureClient();
  const t0 = Date.now();
  const page = await sdk.conversations.listMessages(conversationId, { limit, order: "desc" });
  if (DEBUG_HISTORY) {
    // Sanitized: counts and timing only — no content, no identifiers.
    console.log(`[history#${++histSeq}] listMessages ms=${Date.now() - t0} requested=${limit} returned=${page.messages?.length ?? 0} hasMore=${page.hasMore ?? "absent"}`);
  }
  const history = projectHistory(page.messages);
  const turn = turns.get(conversationId);
  return {
    rows: turn ? mergeHistory(history, turn.accumulator.rows().map(toChatRow)) : history,
    hasMore: page.hasMore ?? page.messages.length >= limit,
    running: Boolean(turn),
    activity: turn?.activity ?? null,
    approvals: turn ? [...turn.approvals.values()].map((pending) => pending.request) : [],
  };
}

// --- Turns ------------------------------------------------------------------

/**
 * True when the turn's own transcript already holds the tool call an approval
 * is for. The SDK's approval callback carries no conversation id, so ownership
 * is decided by the tool call id this turn has streamed.
 */
function issuedByTurn(turn: Turn, toolCallId: string): boolean {
  return turn.accumulator.rows().some(
    (row) => row.kind === "tool_call" && row.toolCallId === toolCallId,
  );
}

/**
 * A pending approval replayed by recoverPendingApprovals at turn start carries
 * a tool call from the interrupted turn, which only history holds. Bounded on
 * purpose: only the last 20 messages are read, so a tool call older than that
 * abstains (stays unanswered; the server re-emits the request on the next
 * recovery) rather than paging unbounded history here. Port of Agents Chat
 * desktop's fix (coda/agents-chat cf10dfe).
 */
async function issuedInHistory(turn: Turn, toolCallId: string): Promise<boolean> {
  try {
    const sdk = await ensureClient();
    const page = await sdk.conversations.listMessages(turn.conversationId, {
      limit: 20,
      order: "desc",
    });
    return projectHistory(page.messages).some(
      (row) => row.kind === "tool_call" && row.toolCallId === toolCallId,
    );
  } catch {
    return false;
  }
}

function flushRows(turn: Turn): void {
  if (turn.flushTimer) {
    clearTimeout(turn.flushTimer);
    turn.flushTimer = null;
  }
  // Rows keep their object identity when nothing changed, so an identity
  // comparison against the last sent version is an exact diff.
  const changed: ChatRow[] = [];
  for (const row of turn.accumulator.rows()) {
    if (turn.sent.get(row.key) === row) continue;
    turn.sent.set(row.key, row);
    changed.push(toChatRow(row));
  }
  if (changed.length > 0) {
    emit({ type: "turn.rows", conversationId: turn.conversationId, rows: changed });
  }
}

function scheduleFlush(turn: Turn): void {
  turn.flushTimer ??= setTimeout(() => flushRows(turn), ROW_FLUSH_MS);
}

function setActivity(turn: Turn, activity: string | null): void {
  if (turn.activity === activity) return;
  turn.activity = activity;
  emit({ type: "turn.activity", conversationId: turn.conversationId, activity });
}

function settleApprovals(turn: Turn, message: string): void {
  for (const [requestId, pending] of turn.approvals) {
    pending.resolve({ behavior: "deny", message, interrupt: true });
    emit({ type: "approval.resolved", conversationId: turn.conversationId, requestId });
  }
  turn.approvals.clear();
}

function finishTurn(turn: Turn, error?: string): void {
  if (turn.finished) return;
  turn.finished = true;
  flushRows(turn);
  settleApprovals(turn, "The turn ended.");
  // Sessions hold a live connection to the runtime; the conversation itself is
  // durable, so the session is closed as soon as the turn is over.
  try {
    turn.session.close();
  } catch {
    // Already closed.
  }
  if (turns.get(turn.conversationId) === turn) turns.delete(turn.conversationId);
  emit({
    type: "turn.finished",
    conversationId: turn.conversationId,
    ...(error && !turn.stopped ? { error } : {}),
  });

  const conversation = conversations.get(turn.conversationId);
  if (conversation) {
    const updated = { ...conversation, updatedAt: Date.now() };
    conversations.set(updated.id, updated);
    emit({ type: "conversation.updated", conversation: updated });
  }
}

async function runTurn(
  turn: Turn,
  text: string,
  otid: string,
  attachments: AttachmentView[] = [],
): Promise<void> {
  let failure: string | undefined;
  try {
    // A conversation left waiting on an approval (for example, the app quit
    // mid-turn) stays wedged until the runtime re-drives it through canUseTool.
    await turn.session.recoverPendingApprovals({ timeoutMs: 5_000 }).catch(() => undefined);
    await turn.session.send(wireContent(text, attachments), { otid });

    for await (const message of turn.session.stream()) {
      if (turn.finished) return;
      turn.lastEventAt = Date.now();
      switch (message.type) {
        case "error":
          failure = describeError(message.errorDetail ?? message.message);
          break;
        case "result":
          failure = message.success
            ? undefined
            : (failure ??
              describeError(message.errorDetail ?? message.error ?? "The turn failed."));
          break;
        case "retry": {
          // A retried turn re-streams from the top, so the rows written by the
          // abandoned attempt are dropped rather than accumulated onto.
          failure = undefined;
          const keys = [...turn.sent.keys()];
          turn.accumulator.reset();
          turn.sent.clear();
          if (keys.length > 0) {
            emit({ type: "turn.rows.removed", conversationId: turn.conversationId, keys });
          }
          setActivity(turn, `Retrying (${message.attempt}/${message.maxAttempts})`);
          break;
        }
        case "loop_status":
          if (message.status in ACTIVITY) setActivity(turn, ACTIVITY[message.status]);
          break;
        default:
          turn.accumulator.apply(message);
          scheduleFlush(turn);
      }
    }
  } catch (error) {
    failure = describeError(error);
  } finally {
    finishTurn(turn, failure);
  }
}

export async function sendMessage(input: SendMessageInput): Promise<ConversationSummary> {
  const sdk = await ensureClient();
  const text = input.text.trim();
  if (!text) throw new Error("Message is empty.");
  // Mid-run sends on the ACTIVE session queue server-side (the session
  // multiplexes); only a DIFFERENT stuck turn blocks. Matches the runtime
  // change the Angus client shipped (queue-while-running).
  const active = input.conversationId ? turns.get(input.conversationId) : undefined;
  if (active && active.finished) {
    throw new Error("This chat is finishing up. Try again in a moment.");
  }
  if (active && !active.finished) {
    await active.session.send(wireContent(text, input.attachments ?? []), { otid: input.otid });
    const known = conversations.get(input.conversationId!);
    if (!known) throw new Error("Conversation is not loaded.");
    return known;
  }

  let conversation: ConversationSummary;
  if (input.conversationId) {
    conversation =
      conversations.get(input.conversationId) ??
      toConversationSummary(await sdk.conversations.retrieve(input.conversationId));
    if (!conversation.title) {
      conversation = toConversationSummary(
        await sdk.conversations.update(conversation.id, { summary: titleFrom(text) }),
      );
    }
  } else {
    conversation = toConversationSummary(
      await sdk.conversations.create({ agentId: input.agentId, summary: titleFrom(text) }),
    );
  }

  rememberCwd(conversation.id, input.cwd);
  setAgentId(conversation.agentId);
  conversation = {
    ...conversation,
    cwd: input.cwd,
    updatedAt: Date.now(),
    // The session applies this as the conversation's model override.
    ...(input.model ? { model: input.model } : {}),
  };
  conversations.set(conversation.id, conversation);

  const turn: Turn = {
    conversationId: conversation.id,
    agentId: conversation.agentId,
    accumulator: createTranscriptAccumulator(),
    sent: new Map(),
    approvals: new Map(),
    activity: "Starting",
    flushTimer: null,
    stopped: false,
    finished: false,
    lastEventAt: Date.now(),
    session: sdk.resumeSession(conversation.id, {
      cwd: input.cwd,
      permissionMode: getPermissionMode(),
      ...(input.model ? { model: input.model } : {}),
      // computer overrides are only valid on cloud sessions (the SDK rejects
      // them on local/remote clients). In private/local mode execution is
      // this machine's app server by construction — the override is void.
      ...((sdk as { backend?: string }).backend === "cloud" && input.computer
        ? { computer: input.computer }
        : {}),
      // Wire accepts "max" (CLI catalog) though the SDK type omits it.
      ...(input.reasoningEffort ? { reasoningEffort: input.reasoningEffort as import("@letta-ai/letta-agent-sdk").ReasoningEffort } : {}),
      canUseTool: (toolName, toolInput, context) =>
        new Promise<CanUseToolResponse>((resolve) => {
          const ask = (): void => {
            const request: ApprovalRequest = {
              requestId: context?.requestId ?? randomUUID(),
              toolCallId,
              toolName,
              input: toolInput,
              suggestions: context?.permissionSuggestions ?? [],
            };
            turn.approvals.set(request.requestId, { request, resolve });
            // Make sure the tool call is on screen before asking about it.
            flushRows(turn);
            emit({
              type: "approval.requested",
              conversationId: turn.conversationId,
              agentId: turn.agentId,
              request,
            });
          };
          // The cloud app-server delivers every tool-approval request to EACH
          // connection of the agent, so this hook is also invoked for other
          // conversations' tool calls (22 Dec finding). A request for a tool
          // call this turn never issued is not ours: leave it unanswered so the
          // owning turn's hook answers it. Never deny it here — a denial from
          // the wrong session would veto the owning conversation's command.
          const toolCallId = context?.toolCallId ?? null;
          if (!toolCallId) {
            // Older server shape: cannot attribute, so treat as ours. Observed,
            // not assumed, so a real approval class without the id is noticed.
            console.warn(`[runtime] approval without toolCallId; treating as this turn's (${toolName})`);
          } else if (!issuedByTurn(turn, toolCallId)) {
            // Not in this turn's live stream. It may still be this
            // conversation's own: a pending approval replayed by
            // recoverPendingApprovals at turn start carries a tool call from
            // the interrupted turn, which only history holds (the restart
            // wedge: without this the replay was abstained, the server stayed
            // blocked on pending approvals, and every later send queued behind
            // it). Check history, then re-check once after a macrotask (the
            // stream order can land the row a tick late; both hooks abstaining
            // would hang the approval). Foreign requests stay unanswered —
            // never denied here.
            void issuedInHistory(turn, toolCallId).then((inHistory) => {
              // The history lookup outlives the turn when the turn finishes
              // while listMessages is in flight; asking then would put a card
              // on a turn that no longer exists.
              if (turn.finished) return;
              if (inHistory) {
                ask();
                return;
              }
              setTimeout(() => {
                if (turn.finished) return;
                if (issuedByTurn(turn, toolCallId)) ask();
              }, 0);
            });
            return;
          }
          ask();
        }),
    }),
  };
  turns.set(conversation.id, turn);
  emit({ type: "turn.started", conversationId: conversation.id, agentId: turn.agentId });
  void runTurn(turn, text, input.otid, input.attachments ?? []);

  return conversation;
}

/**
 * Zombie-turn watchdog: sweep the turns map, finish any turn with NO stream
 * event for TURN_STALL_MS. finishTurn's guards (finished/stopped) make the
 * sweep idempotent; a turn already finished legitimately is invisible to it.
 * Started once at module scope (the runtime's lifetime); .unref() so it never
 * holds the process open.
 */
setInterval(() => {
  const now = Date.now();
  for (const turn of turns.values()) {
    if (turn.finished || turn.stopped) continue;
    if (now - turn.lastEventAt < TURN_STALL_MS) continue;
    finishTurn(turn, "Stream stalled — no events for 5 minutes (auto-recovered).");
  }
}, TURN_STALL_SWEEP_MS).unref();

export async function stopTurn(conversationId: string): Promise<void> {
  const turn = turns.get(conversationId);
  if (!turn || turn.stopped) return;
  turn.stopped = true;
  settleApprovals(turn, "Stopped by the user.");
  setActivity(turn, "Stopping");
  // If the runtime does not wind the turn down promptly, end it locally.
  setTimeout(() => finishTurn(turn), STOP_GRACE_MS).unref();
  await turn.session.abort().catch(() => undefined);
}

export function respondApproval(
  conversationId: string,
  requestId: string,
  decision: ApprovalDecision,
): void {
  const turn = turns.get(conversationId);
  const pending = turn?.approvals.get(requestId);
  if (!turn || !pending) return;
  turn.approvals.delete(requestId);
  pending.resolve(
    decision.behavior === "allow"
      ? {
          behavior: "allow",
          ...(decision.updatedInput ? { updatedInput: decision.updatedInput } : {}),
          ...(decision.suggestionIds ? { updatedPermissions: decision.suggestionIds } : {}),
        }
      : { behavior: "deny", message: decision.message || "Denied by the user." },
  );
  emit({ type: "approval.resolved", conversationId, requestId });
}

/** Apply a permission mode change to turns that are already running. */
/**
 * Apply a permission change to ONE conversation's running turn.
 *
 * The saved setting (updateSettings) stays the default for FUTURE runs. This
 * live update touches only the originating chat's session (audit D02: the old
 * broadcast widened every running turn from any chat's shield, and swallowed
 * failures). No conversation id — the Settings dialog — means future default
 * only: no live session is touched. A rejected update is thrown so the
 * renderer can show it instead of displaying a mode the session never took.
 */
export async function applyPermissionMode(conversationId?: string): Promise<void> {
  if (!conversationId) return;
  const turn = turns.get(conversationId);
  if (!turn || turn.stopped) return;
  const permissionMode = getPermissionMode();
  try {
    await turn.session.changeDeviceState({ permissionMode });
  } catch (error) {
    throw new Error(`Couldn't apply permission mode to this chat: ${describeError(error)}`, { cause: error });
  }
}

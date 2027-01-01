// Routing (D01) and permission scope (D02) — audit of 21 Dec 2026.
// Main-process runtime against fake SDK/server/control: asserts what the
// app REQUESTS at the SDK boundary, not what any server executes.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  stored: {} as Record<string, unknown>,
  config: {} as Record<string, string>,
  permission: "standard",
  starts: 0,
  control: [] as unknown[],
  clients: [] as { backend: string }[],
  sessions: [] as {
    backend: string;
    computer: string | null;
    changes: string[];
    reject: boolean;
    /** How many messages were dispatched — a rejected mode push must prevent the first one. */
    sent: number;
    canUseTool: (toolName: string, toolInput: Record<string, unknown>, context?: Record<string, unknown>) => Promise<unknown>;
  }[],
  rows: [] as unknown[],
}));

vi.mock("@letta-ai/letta-agent-sdk", () => ({
  LettaAgentClient: class {
    backend: string;
    constructor(opts: { backend: string }) {
      this.backend = opts.backend;
      state.clients.push(this);
    }
    agents = { list: async () => [] };
    close = async () => {};
    conversations = {
      create: async ({ agentId }: { agentId: string }) => ({
        id: `conv-${agentId}`,
        agent_id: agentId,
        summary: "fixture",
      }),
    };
    resumeSession(
      _id: string,
      opts: { computer?: { deviceId: string }; canUseTool: never },
    ) {
      const record = {
        backend: this.backend,
        computer: opts.computer?.deviceId ?? null,
        changes: [] as string[],
        reject: false,
        sent: 0,
        canUseTool: opts.canUseTool,
      };
      state.sessions.push(record);
      return {
        recoverPendingApprovals: async () => {},
        send: async () => {
          record.sent += 1;
        },
        // Never yields: the turn stays active so permission updates have a target.
        stream: () => ({ [Symbol.asyncIterator]: () => ({ next: () => new Promise(() => {}) }) }),
        abort: async () => {},
        changeDeviceState: async ({ permissionMode }: { permissionMode: string }) => {
          record.changes.push(permissionMode);
          if (record.reject) throw new Error("fixture rejected");
        },
      };
    }
  },
  // One accumulator object per turn; all serve the test's rows.
  createTranscriptAccumulator: () => ({ rows: () => state.rows, apply() {}, reset() {} }),
}));

vi.mock("../../src/electron/libs/app-server", () => ({
  startAppServer: async () => {
    state.starts += 1;
    return { url: "ws://owned.invalid", onExit() {}, close() {} };
  },
}));
vi.mock("../../src/electron/libs/remote-env", () => ({ adoptOrSpawn: () => {} }));
vi.mock("../../src/electron/libs/control", () => ({
  setControlTarget: (target: unknown) => { state.control.push(target); },
  serverBackend: async () => null,
}));
vi.mock("../../src/electron/libs/settings", () => ({
  load: () => state.stored,
  getConnectionConfig: () => state.config,
  getPermissionMode: () => state.permission,
  setAgentId: () => {},
  rememberCwd: () => {},
  forgetConversation: () => {},
  getConversationCwd: () => null,
  getSettings: () => ({}),
}));
vi.mock("../../src/electron/libs/transcript", () => ({
  describeError: (error: unknown) => String(error),
  mergeHistory: () => [],
  projectHistory: () => [],
  toChatRow: () => ({}),
}));
vi.mock("../../src/electron/libs/attachments", () => ({ wireContent: (text: string) => text }));

const runtime = await import("../../src/electron/libs/runtime");

function configure(executionMode: string, backend: string, serverUrl = ""): void {
  state.stored = { executionMode, allowCloudSandbox: true };
  state.config = { backend, serverUrl, apiKey: "fixture", apiBaseUrl: "", serverToken: "" };
}

// initRuntime eagerly connects with the config present at call time. Give it
// a harmless cloud-only config, then every test settles that eager connect
// and measures its OWN connect as a delta.
beforeEach(() => {
  Object.assign(state, { starts: 0, control: [], clients: [], sessions: [], permission: "standard", rows: [] });
  configure("cloud-only", "cloud");
  runtime.initRuntime(() => {});
});
afterEach(async () => {
  await runtime.disconnect();
});

async function connectWith(executionMode: string, backend: string, serverUrl = "") {
  await runtime.disconnect();
  const base = { clients: state.clients.length, starts: state.starts, control: state.control.length };
  configure(executionMode, backend, serverUrl);
  const connection = await runtime.reconnect();
  return {
    connection,
    clients: state.clients.slice(base.clients).map((c) => c.backend),
    starts: state.starts - base.starts,
    control: state.control.slice(base.control),
  };
}

describe("execution routing (D01)", () => {
  it.each(["cloud-only", "remote-env"])("%s never spawns a private server and keeps the chosen computer", async (mode) => {
    const own = await connectWith(mode, "cloud");
    expect(own.connection.status).toBe("ready");
    expect(own.starts).toBe(0);
    // remote-env also builds an adoption client for the registration; what
    // matters is that NO local SDK client is ever constructed.
    expect(own.clients).not.toContain("local");
    expect(own.clients.at(-1)).toBe("cloud");
    // No owned server and no server URL: no control surface, not an empty URL.
    expect(own.control.at(-1)).toBeNull();
    await runtime.sendMessage({ agentId: "a", conversationId: null, text: "fixture", otid: "o", cwd: "/f", computer: { deviceId: "chosen" } });
    expect(state.sessions.at(-1)).toMatchObject({ backend: "cloud", computer: "chosen" });
  });

  it("remote backend keeps its server and control endpoint", async () => {
    const own = await connectWith("local", "remote", "ws://remote.invalid");
    expect(own.starts).toBe(0);
    expect(own.clients).toEqual(["remote"]);
    expect(own.control.at(-1)).toMatchObject({ url: "ws://remote.invalid" });
  });

  it("local execution with cloud or local storage still owns its server", async () => {
    for (const backend of ["cloud", "local"]) {
      const own = await connectWith("local", backend);
      expect(own.starts).toBe(1);
      expect(own.clients).toEqual(["local"]);
      expect(own.control.at(-1)).toMatchObject({ url: "ws://owned.invalid" });
    }
  });
});

describe("permission scope (D02)", () => {
  async function twoRunningChats(): Promise<void> {
    const own = await connectWith("local", "local");
    expect(own.connection.status).toBe("ready");
    for (const agentId of ["a", "b"]) {
      await runtime.sendMessage({ agentId, conversationId: null, text: "fixture", otid: agentId, cwd: "/f" });
    }
    state.permission = "unrestricted";
  }

  it("a change from one chat never reaches another running session", async () => {
    await twoRunningChats();
    await runtime.applyPermissionMode("conv-a");
    // Each turn pushed the mode at its own start ("standard"); only chat A's
    // session then received the explicit change.
    expect(state.sessions[0]?.changes).toEqual(["standard", "unrestricted"]);
    expect(state.sessions[1]?.changes).toEqual(["standard"]);
  });

  it("without a chat it is a future default only", async () => {
    await twoRunningChats();
    await runtime.applyPermissionMode();
    // Only the turn-start pushes; the mode-less change reached neither session.
    expect(state.sessions.flatMap((s) => s.changes)).toEqual(["standard", "standard"]);
  });

  it("a rejected update is reported, not swallowed", async () => {
    await twoRunningChats();
    state.sessions[0]!.reject = true;
    await expect(runtime.applyPermissionMode("conv-a")).rejects.toThrow(/Couldn't apply permission mode/);
    expect(state.sessions[1]?.changes).toEqual(["standard"]);
  });
});

describe("permission mode at turn start (31 Dec)", () => {
  // The turn runs under the conversation's stored permission state (per
  // conversation), which any client can write; a session created with a mode
  // does not itself change it. The chip must be applied to the turn's own
  // session before the first message.
  async function twoRunningChats(): Promise<void> {
    await connectWith("local", "local");
    for (const agentId of ["a", "b"]) {
      await runtime.sendMessage({ agentId, conversationId: null, text: "fixture", otid: agentId, cwd: "/f" });
    }
  }

  it("a new turn pushes the conversation's permission mode to its own session before dispatching", async () => {
    state.permission = "standard";
    await twoRunningChats();
    // runTurn is fire-and-forget; let each turn reach its dispatch.
    await new Promise((r) => setTimeout(r, 30));
    expect(state.sessions.map((s) => s.changes)).toEqual([["standard"], ["standard"]]);
    expect(state.sessions.map((s) => s.sent)).toEqual([1, 1]);
  });

  it("a rejected push fails the turn and the message is never dispatched", async () => {
    state.permission = "standard";
    await connectWith("local", "local");
    state.sessions.length = 0;
    // Make the NEXT created session reject its first changeDeviceState.
    const orig = state.clients[state.clients.length - 1] as unknown as { resumeSession: (id: string, opts: unknown) => { changeDeviceState: (u: { permissionMode: string }) => Promise<void> } };
    const inner = orig.resumeSession.bind(orig);
    orig.resumeSession = (id: string, opts: unknown) => {
      const session = inner(id, opts);
      session.changeDeviceState = async () => {
        throw new Error("fixture rejected");
      };
      return session;
    };
    const events: Array<{ type: string; error?: string }> = [];
    runtime.initRuntime((event) => events.push(event));
    await runtime.sendMessage({ agentId: "a", conversationId: null, text: "fixture", otid: "a", cwd: "/f" });
    await new Promise((r) => setTimeout(r, 30));
    expect(state.sessions[state.sessions.length - 1]?.sent).toBe(0);
    expect(events.some((e) => e.type === "turn.finished" && /fixture rejected/.test(e.error ?? ""))).toBe(true);
  });
});

describe("approval ownership (D03)", () => {
  // The cloud app-server delivers every approval request to EACH connection of
  // the agent, so a session's hook also sees other conversations' tool calls.
  // A turn answers only requests for tool calls it has itself streamed.
  const events: Array<{ type: string; conversationId?: string; request?: { requestId?: string } }> = [];

  async function twoRunningChats(): Promise<void> {
    events.length = 0;
    runtime.initRuntime((event) => events.push(event));
    await connectWith("local", "local");
    for (const agentId of ["a", "b"]) {
      await runtime.sendMessage({ agentId, conversationId: null, text: "fixture", otid: agentId, cwd: "/f" });
    }
  }

  function settles(promise: Promise<unknown>): Promise<unknown> {
    return Promise.race([promise, new Promise((r) => setTimeout(() => r("pending"), 60))]);
  }

  it("a request for a tool call this turn issued is shown and answerable", async () => {
    await twoRunningChats();
    state.rows = [{ kind: "tool_call", toolCallId: "call-a" }];
    const pending = state.sessions[0]!.canUseTool("Bash", { command: "uptime" }, { requestId: "perm-a", toolCallId: "call-a" });
    const shown = events.filter((e) => e.type === "approval.requested");
    expect(shown).toEqual([
      { type: "approval.requested", conversationId: "conv-a", agentId: "a", request: expect.objectContaining({ requestId: "perm-a", toolCallId: "call-a" }) },
    ]);
    runtime.respondApproval("conv-a", "perm-a", { behavior: "allow" });
    expect(await settles(pending)).toEqual({ behavior: "allow" });
  });

  it("a request for another conversation's tool call is neither shown nor answerable here", async () => {
    await twoRunningChats();
    state.rows = [];
    // Chat B's hook receives chat A's tool call (tool call B never streamed).
    const foreign = state.sessions[1]!.canUseTool("Bash", { command: "rm -rf /tmp/x" }, { requestId: "perm-a", toolCallId: "call-a" });
    expect(events.filter((e) => e.type === "approval.requested")).toEqual([]);
    runtime.respondApproval("conv-b", "perm-a", { behavior: "allow" });
    runtime.respondApproval("conv-b", "perm-a", { behavior: "deny", message: "no" });
    // Left unanswered, never denied: the owning turn's hook answers it.
    expect(await settles(foreign)).toBe("pending");
  });

  it("a request without a tool call id is treated as this turn's (older server shape)", async () => {
    await twoRunningChats();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const pending = state.sessions[0]!.canUseTool("Bash", { command: "uptime" }, { requestId: "perm-legacy" });
    expect(events.filter((e) => e.type === "approval.requested").map((e) => e.conversationId)).toEqual(["conv-a"]);
    // The fallback class is observed, not assumed.
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/without toolCallId.*Bash/));
    warn.mockRestore();
    runtime.respondApproval("conv-a", "perm-legacy", { behavior: "allow" });
    expect(await settles(pending)).toEqual({ behavior: "allow" });
  });

  it("an own request whose tool-call row lands a tick late is still shown (no deadlock)", async () => {
    await twoRunningChats();
    state.rows = [];
    // The hook runs before the row is applied; transport order normally prevents this.
    const pending = state.sessions[0]!.canUseTool("Bash", { command: "uptime" }, { requestId: "perm-late", toolCallId: "call-late" });
    expect(events.filter((e) => e.type === "approval.requested")).toEqual([]);
    state.rows = [{ kind: "tool_call", toolCallId: "call-late" }];
    await new Promise((r) => setTimeout(r, 20));
    expect(events.filter((e) => e.type === "approval.requested").map((e) => e.request?.requestId)).toEqual(["perm-late"]);
    runtime.respondApproval("conv-a", "perm-late", { behavior: "allow" });
    expect(await settles(pending)).toEqual({ behavior: "allow" });
  });
});

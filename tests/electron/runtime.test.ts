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
  sessions: [] as { backend: string; computer: string | null; changes: string[]; reject: boolean }[],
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
    resumeSession(_id: string, opts: { computer?: { deviceId: string } }) {
      const record = {
        backend: this.backend,
        computer: opts.computer?.deviceId ?? null,
        changes: [] as string[],
        reject: false,
      };
      state.sessions.push(record);
      return {
        recoverPendingApprovals: async () => {},
        send: async () => {},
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
  createTranscriptAccumulator: () => new Proxy({}, { get: () => () => [] }),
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
  Object.assign(state, { starts: 0, control: [], clients: [], sessions: [], permission: "standard" });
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
    expect(state.sessions[0]?.changes).toEqual(["unrestricted"]);
    expect(state.sessions[1]?.changes).toEqual([]);
  });

  it("without a chat it is a future default only", async () => {
    await twoRunningChats();
    await runtime.applyPermissionMode();
    expect(state.sessions.flatMap((s) => s.changes)).toEqual([]);
  });

  it("a rejected update is reported, not swallowed", async () => {
    await twoRunningChats();
    state.sessions[0]!.reject = true;
    await expect(runtime.applyPermissionMode("conv-a")).rejects.toThrow(/Couldn't apply permission mode/);
    expect(state.sessions[1]?.changes).toEqual([]);
  });
});

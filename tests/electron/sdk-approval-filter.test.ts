// Tripwire for the D03 SDK patch (patches/@letta-ai%2Fletta-agent-sdk@0.8.32.patch).
// UN-MOCKED: this runs the real SDK against a fake socket, because the rest of
// the suite mocks the SDK module and so can never see the patch become a no-op.
// If an SDK change renames request.runtime or restructures the parse, the filter
// would fail OPEN silently — the original defect back with a green build. This
// test is what turns that into a red build.
//
// Mechanism under test: registerAppServerControlRequestHandler answers a
// can_use_tool control request with THIS session's canUseTool unless the
// request's runtime.conversation_id names another conversation (the patch).
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { LettaAgentClient } from "@letta-ai/letta-agent-sdk";

const OWN = "conv-own";
const OTHER = "conv-other";

type Frame = Record<string, unknown> & { type?: string; request_id?: string };

/** Stands in for the app-server: opens immediately, answers runtime_start, and
 * records everything the SDK sends so a test can assert what was answered. */
class FakeSocket {
  static latest: FakeSocket | null = null;
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  readonly sent: Frame[] = [];
  private listeners = new Map<string, Array<(event: unknown) => void>>();
  started: Promise<void>;
  private markStarted: () => void = () => {};

  constructor(public url: string) {
    FakeSocket.latest = this;
    this.started = new Promise((resolve) => {
      this.markStarted = resolve;
    });
    queueMicrotask(() => {
      this.readyState = 1;
      this.onopen?.();
      this.emit("open", {});
    });
  }
  addEventListener(type: string, fn: (event: unknown) => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
  }
  removeEventListener(type: string, fn: (event: unknown) => void): void {
    this.listeners.set(type, (this.listeners.get(type) ?? []).filter((f) => f !== fn));
  }
  private emit(type: string, event: unknown): void {
    for (const fn of this.listeners.get(type) ?? []) fn(event);
  }
  /** The server side of the wire: deliver a frame to the SDK. */
  receive(frame: Frame): void {
    const event = { data: JSON.stringify(frame) };
    this.onmessage?.(event);
    this.emit("message", event);
  }
  send(data: string): void {
    const frame = JSON.parse(data) as Frame;
    this.sent.push(frame);
    if (typeof frame.request_id !== "string") return;
    // The server side of the session's setup: every request gets its response.
    const reply: Frame = { type: `${frame.type}_response`, request_id: frame.request_id, success: true };
    if (frame.type === "conversation_retrieve") {
      Object.assign(reply, { conversation: { id: OWN, agent_id: "agent-1" }, id: OWN, agent_id: "agent-1" });
    }
    if (frame.type === "runtime_start") {
      Object.assign(reply, { runtime: { agent_id: "agent-1", conversation_id: OWN } });
      this.markStarted();
    }
    this.receive(reply);
  }
  close(): void {
    this.readyState = 3;
  }
}

function controlRequest(requestId: string, conversationId: string): Frame {
  return {
    type: "control_request",
    request_id: requestId,
    runtime: { agent_id: "agent-1", conversation_id: conversationId },
    agent_id: "agent-1",
    conversation_id: conversationId,
    request: {
      subtype: "can_use_tool",
      tool_name: "Bash",
      tool_call_id: `call-${requestId}`,
      input: { command: "uptime" },
    },
  };
}

const tick = (ms = 40): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

describe("SDK patch: a session answers only its own conversations' approval requests (D03)", () => {
  // One real session for all three cases: the SDK's Linux sandbox probe blocks
  // initialization synchronously for ~5 s, and the control handler is stateless
  // per request, so sharing costs nothing and keeps the suite fast.
  let client: LettaAgentClient;
  let socket: FakeSocket;
  const asked: string[] = [];
  let realPath: string | undefined;

  beforeAll(async () => {
    // The SDK probes for bubblewrap at init with spawnSync; inside this test
    // worker that probe blocks indefinitely. It resolves bwrap from PATH, so
    // take it off PATH for the session's lifetime. Nothing else here spawns.
    realPath = process.env.PATH;
    process.env.PATH = "/nonexistent";
    client = new LettaAgentClient({
      backend: "remote",
      url: "ws://tripwire.invalid/app",
      WebSocket: FakeSocket as never,
    } as never);
    const session = client.resumeSession(OWN, {
      canUseTool: (
        _toolName: string,
        _toolInput: Record<string, unknown>,
        context?: { requestId?: string; toolCallId?: string },
      ) => {
        asked.push(String(context?.requestId));
        return Promise.resolve({ behavior: "allow", updatedInput: null, updatedPermissions: [] });
      },
    } as never);
    // Initialization is lazy in the SDK; every operation (LD's recoverPendingApprovals,
    // send) awaits it. Drive the SDK's own initialize(): the socket opens, the
    // conversation_retrieve / runtime_start / app_server_info round-trips run against
    // the fake, and this.runtime — the value the patched handler reads — is set.
    await (session as unknown as { initialize(): Promise<void> }).initialize();
    socket = FakeSocket.latest!;
    await socket.started;
  }, 20000);

  afterAll(async () => {
    if (realPath !== undefined) process.env.PATH = realPath;
    await client?.close();
    FakeSocket.latest = null;
  });

  // The SDK answers with client.input({ runtime, payload: { kind: "approval_response", request_id, decision } }):
  // the original id rides inside the payload, not at the top of the frame.
  function responsesFor(requestId: string): Frame[] {
    return socket.sent.filter((f) => {
      const payload = f.payload as { kind?: string; request_id?: string } | undefined;
      return payload?.kind === "approval_response" && payload.request_id === requestId;
    });
  }

  it("a request scoped to ANOTHER conversation is ignored — no callback, no response sent", async () => {
    asked.length = 0;
    socket.receive(controlRequest("perm-foreign", OTHER));
    await tick();
    expect(asked).toEqual([]);
    expect(responsesFor("perm-foreign")).toEqual([]);
  });

  it("a request scoped to THIS conversation is answered — callback, then a response on the wire", async () => {
    asked.length = 0;
    socket.receive(controlRequest("perm-own", OWN));
    await tick();
    expect(asked).toEqual(["perm-own"]);
    const sent = responsesFor("perm-own");
    expect(sent).toHaveLength(1);
    expect((sent[0]?.payload as { decision?: { behavior?: string } }).decision?.behavior).toBe("allow");
    expect(sent[0]?.runtime).toEqual({ agent_id: "agent-1", conversation_id: OWN });
  });

  it("the two together: a foreign request leaves the own one untouched", async () => {
    asked.length = 0;
    socket.receive(controlRequest("perm-foreign-2", OTHER));
    await tick();
    socket.receive(controlRequest("perm-own-2", OWN));
    await tick();
    expect(asked).toEqual(["perm-own-2"]);
    expect(responsesFor("perm-foreign-2")).toEqual([]);
  });
});

// Tripwire for the D03 SDK patch (patches/@letta-ai%2Fletta-agent-sdk@0.8.32.patch):
// session-scoped approval ownership — a request is answered only by a session that has a
// turn in flight (the 31 Dec device case: a same-conversation bystander on the phone answered
// a desktop turn's Ask-first prompt inside the SDK, before any app hook ran), plus the
// conversation filter and the pre-init guard (Uncia 18058).
// UN-MOCKED: this runs the real SDK against a fake socket, because the rest of the suite
// mocks the SDK module and so can never see the patch become a no-op.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { LettaAgentClient } from "@letta-ai/letta-agent-sdk";

type Frame = Record<string, unknown> & { type?: string; request_id?: string };

/** Stands in for the app-server: opens immediately, answers setup requests, records
 * everything the SDK sends, and can hold the runtime_start answer to keep the pre-init
 * window open. */
class FakeSocket {
  static latest: FakeSocket | null = null;
  static holdRuntimeStart = false;
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  readonly sent: Frame[] = [];
  /** The SDK session this socket belongs to (set by the test once created). */
  session: unknown = null;
  started: Promise<void>;
  heldStart: Frame | null = null;
  private listeners = new Map<string, Array<(event: unknown) => void>>();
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
    const reply: Frame = { type: `${frame.type}_response`, request_id: frame.request_id, success: true };
    if (frame.type === "conversation_retrieve") {
      Object.assign(reply, { conversation: { id: OWN, agent_id: "agent-1" }, id: OWN, agent_id: "agent-1" });
    }
    if (frame.type === "runtime_start") {
      Object.assign(reply, { runtime: { agent_id: "agent-1", conversation_id: OWN } });
      if (FakeSocket.holdRuntimeStart) {
        this.heldStart = reply;
        return;
      }
      this.markStarted();
    }
    this.receive(reply);
  }
  /** Let a held runtime_start through — the pre-init window closes. */
  releaseRuntimeStart(): void {
    if (!this.heldStart) return;
    this.receive(this.heldStart);
    this.heldStart = null;
    this.markStarted();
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
      input: { command: "echo probe > /tmp/x" },
    },
  };
}

const tick = (ms = 40): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const OWN = "conv-own";
const OTHER = "conv-other";

// The SDK's Linux bubblewrap probe (spawnSync at init) blocks indefinitely inside a test
// worker; it resolves bwrap from PATH. Take it off PATH for the session's lifetime.
let realPath: string | undefined;

describe("SDK patch: a session answers only approval requests for its own turn", () => {
  let client: import("@letta-ai/letta-agent-sdk").LettaAgentClient;

  beforeAll(async () => {
    // Install integrity: a stale or partially patched SDK must fail loudly here, not
    // silently in the cases below (bun's patch cache once served a copy missing the guard).
    const resolvedDir = import.meta.resolve("@letta-ai/letta-agent-sdk").replace(/^file:\/\//, "").replace(/index\.js$/, "");
    for (const file of ["index.js", "client-entry.js"]) {
      const src = readFileSync(`${resolvedDir}${file}`, "utf8");
      expect(src, `${file} must carry the session-scoped guard`).toMatch(/config\.hasInFlightTurn && !config\.hasInFlightTurn\(\)/);
      expect(src, `${file} must carry the conversation filter`).toMatch(/request\.runtime\.conversation_id !== own\.conversation_id/);
      // The predicate must reach BOTH registration sites (remote and cloud session) from the
      // core constructor — the first wiring only reached the remote one, and the phone app
      // (cloud backend) kept answering.
      expect(src.match(/hasInFlightTurn: this\.__hasInFlightTurn/g) ?? [], `${file}: both registrations wired`).toHaveLength(2);
      expect(src, `${file}: core wiring`).toMatch(/this\.__hasInFlightTurn = \(\) => this\.turns\.hasInFlightTurn\(\) \|\| this\.__recoveryInFlight/);
      expect(src, `${file}: recovery window`).toMatch(/this\.__recoveryInFlight = true/);
      // The window must close the moment the recovery resolves — a timer tail left an
      // idle session answering foreign requests (Uncia on #122/#34).
      expect(src, `${file}: no grace tail`).toMatch(/finally \{\n\s*this\.__recoveryInFlight = false;\n\s*\}/);
    }
    realPath = process.env.PATH;
    process.env.PATH = "/nonexistent";
  }, 20000);

  afterAll(async () => {
    FakeSocket.holdRuntimeStart = false;
    if (realPath !== undefined) process.env.PATH = realPath;
    await client?.close();
    FakeSocket.latest = null;
  });

  // The SDK answers with client.input({ runtime, payload: { kind: "approval_response", request_id, decision } }):
  // the original id rides inside the payload, not at the top of the frame.
  function responsesFor(requestId: string): Frame[] {
    return (FakeSocket.latest!.sent as Array<{ payload?: { kind?: string; request_id?: string } }>).filter((f) => {
      const payload = f.payload;
      return payload?.kind === "approval_response" && payload.request_id === requestId;
    });
  }

  async function sessionWithSpy(opts: { hold?: boolean } = {}): Promise<{ asked: string[]; socket: FakeSocket; session: { send(text: string, o?: { otid: string }): Promise<void> } }> {
    const asked: string[] = [];
    FakeSocket.holdRuntimeStart = Boolean(opts.hold);
    client = new LettaAgentClient({
      backend: "remote",
      url: "ws://tripwire.invalid/app",
      WebSocket: FakeSocket as never,
    } as never);
    const session = client.resumeSession(OWN, {
      canUseTool: (_toolName: string, _input: Record<string, unknown>, context?: { requestId?: string; toolCallId?: string }) => {
        asked.push(String(context?.requestId));
        return Promise.resolve({ behavior: "allow", updatedInput: null, updatedPermissions: [] });
      },
    } as never) as unknown as { send(text: string, o?: { otid: string }): Promise<void> };
    // Initialization is lazy in the SDK. Drive its own initialize() so the socket opens and
    // the runtime_start round-trip sets this.runtime — the value the patched handler reads.
    // With hold, initialize() is left pending inside the pre-init window (handler registered,
    // runtime not yet set) so a request can be injected there.
    const init = (session as unknown as { initialize(): Promise<void> }).initialize();
    if (!opts.hold) await init;
    const socket = FakeSocket.latest;
    if (!socket) throw new Error("SDK did not open a socket");
    socket.session = session;
    if (!opts.hold) await socket.started;
    await tick();
    return { asked, socket, session };
  }

  it("a request for THIS conversation is answered when this session has a turn in flight — callback, then a response on the wire", async () => {
    const { asked, socket, session } = await sessionWithSpy();
    await session.send("a turn, please", { otid: "otid-own" });
    socket.receive(controlRequest("perm-own", OWN));
    await tick();
    expect(asked).toEqual(["perm-own"]);
    const sent = responsesFor("perm-own");
    expect(sent).toHaveLength(1);
    expect((sent[0]?.payload as { decision?: { behavior?: string } }).decision?.behavior).toBe("allow");
    expect(sent[0]?.runtime).toEqual({ agent_id: "agent-1", conversation_id: OWN });
  });

  it("the 31 Dec device case: a request for THIS conversation while this session has NO turn in flight is ignored — the same-conversation bystander", async () => {
    const { asked, socket } = await sessionWithSpy();
    socket.receive(controlRequest("perm-bystander", OWN));
    await tick();
    expect(asked).toEqual([]);
    expect(responsesFor("perm-bystander")).toEqual([]);
  });

  it("a request scoped to ANOTHER conversation is ignored — no callback, no response sent, even with a turn in flight", async () => {
    const { asked, socket, session } = await sessionWithSpy();
    await session.send("a turn, please", { otid: "otid-f" });
    socket.receive(controlRequest("perm-foreign", OTHER));
    await tick();
    expect(asked).toEqual([]);
    expect(responsesFor("perm-foreign")).toEqual([]);
  });

  it("pre-init: a request with a concrete foreign scope arriving before this.runtime is set is ignored (Uncia 18058)", async () => {
    const { asked, socket } = await sessionWithSpy({ hold: true });
    socket.receive(controlRequest("perm-preinit", OTHER));
    await tick();
    expect(asked).toEqual([]);
    expect(responsesFor("perm-preinit")).toEqual([]);
    socket.releaseRuntimeStart();
    await socket.started;
  });

  it("a recovered approval — replayed to a session with NO turn in flight while recoverPendingApprovals runs — is answered (Uncia on #43: the owner's own pending approval must not be dropped)", async () => {
    const { asked, socket, session } = await sessionWithSpy();
    const recovering = (session as unknown as { recoverPendingApprovals(): Promise<unknown> }).recoverPendingApprovals();
    // The replay arrives during the recovery, before it resolves.
    socket.receive(controlRequest("perm-recovered", OWN));
    await recovering;
    await tick();
    expect(asked).toEqual(["perm-recovered"]);
    expect(responsesFor("perm-recovered")).toHaveLength(1);
  });

  it("no grace tail: once the recovery has resolved, an idle session ignores a request again (Uncia on #122/#34)", async () => {
    const { asked, socket, session } = await sessionWithSpy();
    await (session as unknown as { recoverPendingApprovals(): Promise<unknown> }).recoverPendingApprovals();
    socket.receive(controlRequest("perm-after-recovery", OWN));
    await tick();
    expect(asked).toEqual([]);
    expect(responsesFor("perm-after-recovery")).toEqual([]);
  });

  it("the two together: a foreign request leaves the own one untouched", async () => {
    const { asked, socket, session } = await sessionWithSpy();
    await session.send("a turn, please", { otid: "otid-own2" });
    socket.receive(controlRequest("perm-foreign-2", OTHER));
    await tick();
    socket.receive(controlRequest("perm-own-2", OWN));
    await tick();
    expect(asked).toEqual(["perm-own-2"]);
    expect(responsesFor("perm-foreign-2")).toEqual([]);
  });
});

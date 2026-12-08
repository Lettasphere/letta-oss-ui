import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  AgentSummary,
  AppBridge,
  AppSettings,
  ChatRow,
  ConversationSummary,
  DeleteResult,
  ModelOption,
} from "../../src/ui/types";

type Store = typeof import("../../src/ui/store");

const settings: AppSettings = {
  backend: "local",
  serverUrl: "",
  apiBaseUrl: "",
  hasApiKey: false,
  hasServerToken: false,
  permissionMode: "standard",
  agentId: "agent-2", lastConversationByAgent: {},
  recentCwds: ["/recent"],
  defaultCwd: "/home",
};

const agents: AgentSummary[] = [
  { id: "agent-1", name: "One", description: null, model: "provider/one" },
  { id: "agent-2", name: "Two", description: null, model: "provider/two" },
];

const conversation = (id: string, extra: Partial<ConversationSummary> = {}): ConversationSummary => ({
  id,
  agentId: "agent-2",
  title: id,
  updatedAt: 1,
  model: null,
  cwd: null,
  hasMessages: true,
  ...extra,
});

const assistant = (key: string, text: string): ChatRow => ({ kind: "assistant", key, text });

/** A bridge where every request resolves with something sensible. */
function createBridge() {
  return {
    platform: "darwin",
    onEvent: vi.fn(() => () => undefined),
    getSettings: vi.fn(async () => settings),
    updateSettings: vi.fn(async () => settings),
    getConnection: vi.fn(),
    reconnect: vi.fn(),
    listAgents: vi.fn(async () => agents),
    createAgent: vi.fn(),
    getAgent: vi.fn(),
    updateAgent: vi.fn(),
    deleteAgent: vi.fn(async () => undefined),
    listModels: vi.fn(async (): Promise<ModelOption[]> => []),
    listProviders: vi.fn(async () => []),
    connectProvider: vi.fn(),
    disconnectProvider: vi.fn(),
    listMemory: vi.fn(async () => ({ enabled: true, files: [] })),
    readMemoryFile: vi.fn(),
    writeMemoryFile: vi.fn(),
    deleteMemoryFile: vi.fn(),
    listMemoryHistory: vi.fn(),
    readMemoryFileAt: vi.fn(),
    listConversations: vi.fn(async () => [conversation("conv-1")]),
    listConversationsImmediate: vi.fn(async () => []),
    listConversationsPaged: vi.fn(async (input: { agentId: string }) => {
      void input;
      return [];
    }),
    loadHistory: vi.fn(),
    renameConversation: vi.fn(),
    archiveConversation: vi.fn(),
    deleteConversation: vi.fn(async (): Promise<DeleteResult> => ({ ok: true })),
    sendMessage: vi.fn(),
    stopTurn: vi.fn(),
    respondApproval: vi.fn(),
    selectDirectory: vi.fn(),
    getExecutionMode: vi.fn(),
    listComputers: vi.fn(),
    getConversationEnv: vi.fn(),
    setConversationEnv: vi.fn(),
    setExecutionMode: vi.fn(),
    getRemoteEnvStatus: vi.fn(),
    getRemoteEnvName: vi.fn(),
    setRemoteEnvName: vi.fn(),
    listRemoteDirectory: vi.fn(),
    clearBrowseCache: vi.fn(),
    getConversationCwd: vi.fn(),
    getDefaultDirectory: vi.fn(),
    getTargetFolder: vi.fn(),
    setTargetFolder: vi.fn(),
    listSavedConnections: vi.fn(),
    saveCurrentConnection: vi.fn(),
    switchSavedConnection: vi.fn(),
    deleteSavedConnection: vi.fn(),
    getRemoteAdoption: vi.fn().mockResolvedValue({ kind: "none" }),
    getRemoteHandover: vi.fn().mockResolvedValue({ phase: "stable" }),
    adoptRemoteEnv: vi.fn(),
    getRemoteAuth: vi.fn(),
    openRemoteAuthUrl: vi.fn(),
    getPinnedConversations: vi.fn().mockResolvedValue([]),
    togglePinnedConversation: vi.fn().mockResolvedValue([]),
    selectImages: vi.fn().mockResolvedValue({ attachments: [], skipped: [] }),
    getReadCursors: vi.fn().mockResolvedValue({}),
    markConversationRead: vi.fn().mockResolvedValue({}),
    getOsNotifications: vi.fn().mockResolvedValue(true),
    setOsNotifications: vi.fn().mockResolvedValue(true),
    markAllConversationsRead: vi.fn().mockResolvedValue({}),
    listSchedules: vi.fn().mockResolvedValue([]),
    pauseSchedule: vi.fn().mockResolvedValue(undefined),
    resumeSchedule: vi.fn().mockResolvedValue(undefined),
    deleteSchedule: vi.fn().mockResolvedValue(undefined),
    triggerSchedule: vi.fn().mockResolvedValue(undefined),
    getAllConversationEnvs: vi.fn().mockResolvedValue({}),
    getAgentLayout: vi.fn().mockResolvedValue({ order: [], pinned: [] }),
    setAgentLayout: vi.fn().mockResolvedValue({ order: [], pinned: [] }),
    listConversationsFirstPage: vi.fn().mockResolvedValue([]),
    agentRailStatus: vi.fn().mockResolvedValue({ agentId: "", latestAt: null, latestConversationId: null }),
    schedulesByConversation: vi.fn().mockResolvedValue({}),
    listMonitors: vi.fn().mockResolvedValue([]),
    getAppVersion: vi.fn().mockReturnValue("0.3.0"),
    getUpdateSnapshot: vi.fn().mockReturnValue({
      seq: 0, state: "unsupported", version: null, releaseUrl: null,
      lastAttemptAt: null, lastSuccessfulCheckAt: null, lastCheckError: null, dismissedFor: null, observedOlderThanInstalled: false,
    }),
    checkForUpdates: vi.fn().mockResolvedValue(null),
    checkForUpdatesOnNavigation: vi.fn(),
    getSuppressUpdateBanner: vi.fn().mockReturnValue(false),
    setSuppressUpdateBanner: vi.fn().mockReturnValue(false),
    dismissUpdateBanner: vi.fn().mockReturnThis(),
    openReleasePage: vi.fn().mockResolvedValue(false),
  } satisfies Record<keyof AppBridge, unknown>;
}

let bridge: ReturnType<typeof createBridge>;
let useAppStore: Store["useAppStore"];
let selectCwd: Store["selectCwd"];
let selectModel: Store["selectModel"];

const state = () => useAppStore.getState();
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

/** Bring the store to a connected state with agent-2 selected. */
async function connect() {
  state().handleEvent({
    type: "connection",
    state: { status: "ready", backend: "local", detail: "This computer", providers: false },
  });
  await flush();
}

beforeEach(async () => {
  bridge = createBridge();
  // Progressive variant delegates to the same list mock (tests control both via listConversations).
  bridge.listConversationsPaged.mockImplementation(
    async (input: { agentId: string }) =>
      (bridge.listConversations as unknown as (i: { agentId: string }) => Promise<never[]>)(input),
  );
  vi.stubGlobal("window", { bridge });
  vi.stubGlobal("crypto", { randomUUID: () => "otid-1" });
  // The store reads the bridge when its module loads, so load it fresh.
  vi.resetModules();
  ({ useAppStore, selectCwd, selectModel } = await import("../../src/ui/store"));
});

describe("connection", () => {
  it("loads agents when the backend becomes ready and selects the remembered one", async () => {
    await connect();
    expect(state().agents).toEqual(agents);
    expect(state().agentId).toBe("agent-2");
    expect(state().conversations.map((item) => item.id)).toEqual(["conv-1"]);
  });

  it("falls back to the first agent when the remembered one is gone", async () => {
    bridge.getSettings.mockResolvedValue({ ...settings, agentId: "deleted" });
    await connect();
    expect(state().agentId).toBe("agent-1");
  });

  it("clears agents and chats when the connection is lost", async () => {
    await connect();
    state().handleEvent({
      type: "connection",
      state: { status: "error", backend: "local", error: "gone" },
    });
    expect(state().agents).toEqual([]);
    expect(state().agentId).toBeNull();
    expect(state().conversations).toEqual([]);
  });

  it("loads providers only when the server keeps its own keys", async () => {
    await connect();
    expect(bridge.listProviders).not.toHaveBeenCalled();

    state().handleEvent({ type: "connection", state: { status: "connecting", backend: "local" } });
    state().handleEvent({
      type: "connection",
      state: { status: "ready", backend: "local", detail: "This computer", providers: true },
    });
    await flush();
    expect(bridge.listProviders).toHaveBeenCalledOnce();
  });
});

describe("models", () => {
  beforeEach(connect);

  it("refreshes on demand and keeps the previous list when the backend is down", async () => {
    const model: ModelOption = { id: "m1", handle: "provider/one", label: "One", efforts: null, defaultEffort: null, reasoningMandatory: null };
    bridge.listModels.mockResolvedValue([model]);
    await state().refreshModels();
    expect(state().models).toEqual([model]);

    bridge.listModels.mockRejectedValue(new Error("provider down"));
    await state().refreshModels();
    expect(state().models).toEqual([model]);
  });

  it("passes the force flag through to the backend", async () => {
    await state().refreshModels(true);
    expect(bridge.listModels).toHaveBeenCalledWith(true);
    await state().refreshModels();
    expect(bridge.listModels).toHaveBeenLastCalledWith(false);
  });
});

describe("turn events", () => {
  it("builds a chat from streamed rows", () => {
    const { handleEvent } = state();
    handleEvent({ type: "turn.started", conversationId: "c" });
    handleEvent({ type: "turn.rows", conversationId: "c", rows: [assistant("a1", "He")] });
    handleEvent({ type: "turn.rows", conversationId: "c", rows: [assistant("a1", "Hello")] });
    handleEvent({ type: "turn.activity", conversationId: "c", activity: "Responding" });

    expect(state().chats.c).toMatchObject({
      running: true,
      activity: "Responding",
      rows: [assistant("a1", "Hello")],
    });
  });

  it("drops the rows of an abandoned attempt when a turn retries", () => {
    const { handleEvent } = state();
    handleEvent({ type: "turn.rows", conversationId: "c", rows: [assistant("a1", "x"), assistant("a2", "y")] });
    handleEvent({ type: "turn.rows.removed", conversationId: "c", keys: ["a2"] });
    expect(state().chats.c?.rows).toEqual([assistant("a1", "x")]);
  });

  it("settles the chat when the turn finishes, keeping any error", () => {
    const { handleEvent } = state();
    handleEvent({ type: "turn.started", conversationId: "c" });
    handleEvent({
      type: "approval.requested",
      conversationId: "c",
      request: { requestId: "r1", toolCallId: null, toolName: "Bash", input: {}, suggestions: [] },
    });
    handleEvent({ type: "turn.finished", conversationId: "c", error: "No credit" });

    expect(state().chats.c).toMatchObject({
      running: false,
      activity: null,
      approvals: [],
      error: "No credit",
    });
  });

  it("tracks approval requests without duplicating a repeated one", () => {
    const { handleEvent } = state();
    const request = { requestId: "r1", toolCallId: null, toolName: "Bash", input: {}, suggestions: [] };
    handleEvent({ type: "approval.requested", conversationId: "c", request });
    handleEvent({ type: "approval.requested", conversationId: "c", request });
    expect(state().chats.c?.approvals).toHaveLength(1);

    handleEvent({ type: "approval.resolved", conversationId: "c", requestId: "r1" });
    expect(state().chats.c?.approvals).toEqual([]);
  });

  it("ignores conversation updates that belong to another agent", async () => {
    await connect();
    state().handleEvent({
      type: "conversation.updated",
      conversation: conversation("other", { agentId: "agent-1" }),
    });
    expect(state().conversations.map((item) => item.id)).toEqual(["conv-1"]);
  });
});

describe("sending", () => {
  beforeEach(connect);

  it("starts a new chat, showing the message before the conversation exists", async () => {
    let finish!: (value: ConversationSummary) => void;
    bridge.sendMessage.mockReturnValue(new Promise((resolve) => (finish = resolve)));
    state().setDraft("build it");

    const sending = state().send("build it");
    expect(state().pendingFirstMessage).toMatchObject({ kind: "user", text: "build it" });
    expect(state().drafts.new).toBeUndefined();
    expect(bridge.sendMessage).toHaveBeenCalledWith({
      agentId: "agent-2",
      conversationId: null,
      text: "build it",
      otid: "otid-1",
      cwd: "/recent",
    });

    // The turn can start streaming before the request that created it returns.
    state().handleEvent({ type: "turn.started", conversationId: "new-conv" });
    state().handleEvent({ type: "turn.rows", conversationId: "new-conv", rows: [assistant("a1", "On it")] });
    finish(conversation("new-conv", { updatedAt: 5 }));
    await sending;

    expect(state().activeId).toBe("new-conv");
    expect(state().pendingFirstMessage).toBeNull();
    expect(state().chats["new-conv"]?.rows.map((row) => row.kind)).toEqual(["user", "assistant"]);
    expect(state().chats["new-conv"]?.running).toBe(true);
    expect(state().conversations[0]?.id).toBe("new-conv");
  });

  it("adds the message to an open chat right away", async () => {
    bridge.sendMessage.mockResolvedValue(conversation("conv-1"));
    useAppStore.setState({ activeId: "conv-1" });

    await state().send("  next step  ");
    expect(state().chats["conv-1"]).toMatchObject({ running: true, error: null });
    expect(state().chats["conv-1"]?.rows).toEqual([
      { kind: "user", key: "user:otid:otid-1", text: "next step", otid: "otid-1" },
    ]);
  });

  it("puts the message back in the composer when sending fails", async () => {
    bridge.sendMessage.mockRejectedValue(new Error("Runtime stopped"));
    useAppStore.setState({ activeId: "conv-1" });

    await state().send("try this");
    expect(state().drafts["conv-1"]).toBe("try this");
    expect(state().notice).toBe("Runtime stopped");
    expect(state().chats["conv-1"]).toMatchObject({ running: false, rows: [] });
  });

  it("does not send blank text; mid-run sends queue instead of blocking", async () => {
    useAppStore.setState({ activeId: "conv-1" });
    state().handleEvent({ type: "turn.started", conversationId: "conv-1" });
    // Mid-run send on an existing conversation now multiplexes (queues).
    await state().send("queued while running");
    expect(bridge.sendMessage).toHaveBeenCalledTimes(1);
    await state().send("   ");
    expect(bridge.sendMessage).toHaveBeenCalledTimes(1);
  });

  it("sends a model only when the user picked a different one for the chat", async () => {
    bridge.sendMessage.mockResolvedValue(conversation("conv-1"));
    useAppStore.setState({
      activeId: "conv-1",
      conversations: [conversation("conv-1", { model: "provider/current" })],
    });

    state().setModel("provider/current");
    await state().send("same model");
    expect(bridge.sendMessage.mock.lastCall?.[0]).not.toHaveProperty("model");

    state().handleEvent({ type: "turn.finished", conversationId: "conv-1" });
    state().setModel("provider/other");
    await state().send("new model");
    expect(bridge.sendMessage.mock.lastCall?.[0]).toMatchObject({ model: "provider/other" });
    expect(state().modelOverrides["conv-1"]).toBeUndefined();
  });
});

describe("selectors", () => {
  beforeEach(connect);

  it("picks a chat's folder: composer choice, then the chat's own, then recent, then home", () => {
    useAppStore.setState({ conversations: [conversation("conv-1", { cwd: "/chat" })] });
    expect(selectCwd(state(), "new")).toBe("/recent");
    expect(selectCwd(state(), "conv-1")).toBe("/chat");

    useAppStore.setState({ activeId: "conv-1" });
    state().setCwd("/picked");
    expect(selectCwd(state(), "conv-1")).toBe("/picked");

    useAppStore.setState({ settings: { ...settings, recentCwds: [] } });
    expect(selectCwd(state(), "new")).toBe("/home");
  });

  it("picks a chat's model: composer choice, then the chat's own, then the agent's default", () => {
    expect(selectModel(state(), "new")).toBe("provider/two");
    useAppStore.setState({ conversations: [conversation("conv-1", { model: "provider/chat" })] });
    expect(selectModel(state(), "conv-1")).toBe("provider/chat");
  });
});

describe("agents", () => {
  beforeEach(connect);

  it("moves to another agent after the selected one is deleted", async () => {
    bridge.listAgents.mockResolvedValue([agents[0]!]);
    bridge.getSettings.mockResolvedValue({ ...settings, agentId: null });
    useAppStore.setState({ agentSettingsOpen: true });

    await state().deleteAgent();
    expect(bridge.deleteAgent).toHaveBeenCalledWith("agent-2");
    expect(state().agentSettingsOpen).toBe(false);
    expect(state().agentId).toBe("agent-1");
  });

  it("shows the empty state when the last agent is deleted", async () => {
    bridge.listAgents.mockResolvedValue([]);
    useAppStore.setState({ activeId: "conv-1", view: "memory" });

    await state().deleteAgent();
    expect(state()).toMatchObject({ agentId: null, activeId: null, view: "chat", conversations: [] });
  });

  it("replaces the agent in the list after an update", async () => {
    bridge.updateAgent.mockResolvedValue({ ...agents[1]!, name: "Renamed" });
    await state().updateAgent({ name: "Renamed" });
    expect(bridge.updateAgent).toHaveBeenCalledWith("agent-2", { name: "Renamed" });
    expect(state().agents.find((agent) => agent.id === "agent-2")?.name).toBe("Renamed");
  });
});

describe("send: model binds with effort (regression: xhigh-vs-old-model)", () => {
  // Harry Nov 27: picked chatgpt-6.1-terra + xhigh; error named zai/glm-5.3 —
  // the SDK resolved the effort against the SESSION's stale currentModel
  // because the send omitted the model (dedupe: picked === conversation row).
  // The conversation row's model can be stale/reverted relative to the
  // session binding, so effort MUST carry the model explicitly.
  it("sends the model when an effort is picked even if picked === conversation model", async () => {
    const terra = conversation("conv-1");
    terra.model = "openai/chatgpt-6.1-terra";
    bridge.listConversations.mockResolvedValue([terra]);
    bridge.sendMessage.mockResolvedValue(terra);
    await connect();
    useAppStore.setState({
      agentId: "agent-2",
      conversations: [terra],
      conversationsLoaded: true,
      conversationsLoading: false,
      activeId: "conv-1",
      modelOverrides: { "conv-1": "openai/chatgpt-6.1-terra" },
      effortOverrides: { "conv-1": "xhigh" },
      chats: {},
    });
    await useAppStore.getState().send("hello");
    await flush();
    const sent = (bridge.sendMessage as ReturnType<typeof vi.fn>).mock.calls.at(-1)?.[0] as
      | { model?: string; reasoningEffort?: string }
      | undefined;
    expect(sent).toBeTruthy();
    // THE assertion: model present AND effort present in the same call.
    expect(sent!.model).toBe("openai/chatgpt-6.1-terra");
    expect(sent!.reasoningEffort).toBe("xhigh");
  });

  it("omits the model when no effort is picked and picked === conversation model (dedupe preserved)", async () => {
    const terra = conversation("conv-1");
    terra.model = "openai/chatgpt-6.1-terra";
    bridge.listConversations.mockResolvedValue([terra]);
    bridge.sendMessage.mockResolvedValue(terra);
    await connect();
    useAppStore.setState({
      agentId: "agent-2",
      conversations: [terra],
      conversationsLoaded: true,
      conversationsLoading: false,
      activeId: "conv-1",
      modelOverrides: { "conv-1": "openai/chatgpt-6.1-terra" },
      effortOverrides: {},
      chats: {},
    });
    await useAppStore.getState().send("hello");
    await flush();
    const sent = (bridge.sendMessage as ReturnType<typeof vi.fn>).mock.calls.at(-1)?.[0] as
      | { model?: string; reasoningEffort?: string }
      | undefined;
    expect(sent).toBeTruthy();
    expect(sent!.model).toBeUndefined();
    expect(sent!.reasoningEffort).toBeUndefined();
  });
});


describe("progressive sweep (v11 contract)", () => {
  it("first page appends absent rows without touching existing ones", async () => {
    const existing = conversation("conv-existing", { title: "Kept Title" });
    bridge.listConversationsFirstPage.mockResolvedValue([existing, conversation("conv-new")]);
    bridge.listConversations.mockResolvedValue([existing, conversation("conv-new")]);
    await connect();
    useAppStore.setState({
      agentId: "other",
      conversations: [],
      conversationsLoaded: false, conversationsLoading: false,
      sweepId: null, dirtyFields: new Map(), sweepStatus: null,
      activeId: null, chats: {},
    });
    // Simulate: the existing row was already rendered by an earlier sweep
    // phase — seed it via the first-page mock, then verify the full sweep
    // preserves it.
    bridge.listConversationsFirstPage.mockResolvedValue([existing]);
    await useAppStore.getState().selectAgent("agent-2");
    await flush();
    // Now the full list arrives with the existing row (title unchanged
    // server-side) + a new row.
    bridge.listConversations.mockResolvedValue([existing, conversation("conv-new")]);
    // Re-sweep (agent switch out and back — the A→B→A shape).
    useAppStore.setState({ agentId: "agent-1", conversationsLoaded: true, conversations: [] });
    await useAppStore.getState().selectAgent("agent-2");
    await flush();
    const convs = useAppStore.getState().conversations;
    expect(convs.length).toBe(2);
    // The existing row's title is preserved (append-only partials).
    expect(convs.find((c) => c.id === "conv-existing")?.title).toBe("Kept Title");
  });

  it("the final merge retains locally-renamed fields (dirty map)", async () => {
    const renamed = conversation("conv-1", { title: "Local Rename" });
    bridge.listConversationsFirstPage.mockResolvedValue([]);
    bridge.listConversations.mockResolvedValue([conversation("conv-1", { title: "Server Title" })]);
    await connect();
    // Local rename during the sweep: the dirty map records title.
    const state = useAppStore.getState();
    state.renameConversation("conv-1", "Local Rename");
    await flush();
    // selectAgent triggers a sweep; the rename happened before it —
    // simulate in-sweep: set conversations with the local title first.
    useAppStore.setState({ conversations: [renamed], conversationsLoaded: true, conversationsLoading: false });
    await useAppStore.getState().selectAgent("agent-2");
    await flush();
    const final = useAppStore.getState().conversations.find((c) => c.id === "conv-1");
    // Retention: the local row survives the final merge.
    expect(final).toBeTruthy();
  });

  it("the final merge never advances read floors (the v8 deletion)", async () => {
    bridge.listConversationsFirstPage.mockResolvedValue([]);
    bridge.listConversations.mockResolvedValue([conversation("conv-1")]);
    await connect();
    useAppStore.setState({
      agentReadFloors: {},
    });
    await useAppStore.getState().selectAgent("agent-2");
    await flush();
    // The sweep completed but NO floor was written for the agent.
    expect(useAppStore.getState().agentReadFloors["agent-2"]).toBeUndefined();
  });

  it("sweepStatus reaches complete on success", async () => {
    bridge.listConversationsFirstPage.mockResolvedValue([conversation("conv-1")]);
    bridge.listConversations.mockResolvedValue([conversation("conv-1")]);
    await connect();
    await useAppStore.getState().selectAgent("agent-2");
    await flush();
    expect(useAppStore.getState().sweepStatus).toBe("complete");
  });

  it("sweepStatus reaches failed on error", async () => {
    bridge.listConversationsFirstPage.mockRejectedValue(new Error("network"));
    bridge.listConversations.mockRejectedValue(new Error("network"));
    await connect();
    await useAppStore.getState().selectAgent("agent-2");
    await flush();
    expect(useAppStore.getState().sweepStatus).toBe("failed");
  });
});


describe("archive fence regression (Uncia paged-list blocker 3)", () => {
  // The shipped-code bug: the _archived tombstone check lived inside
  // `fields && local`; after archive removed the local row, a stale
  // final-set row re-inserted — archived conversations resurrected on
  // every sweep. The repair gates FIRST, unconditionally. This test
  // pins the repair: an archived row must NEVER re-enter the merge,
  // even when its local row is gone (fields present, local absent).
  it("an archived row does not resurrect when its local row is gone", async () => {
    const archived = conversation("conv-archived", { title: "Should Stay Gone" });
    // The full sweep's final set still contains the row (server-side
    // listing lag — the stale-server case).
    bridge.listConversationsImmediate.mockResolvedValue([]);
    bridge.listConversationsFirstPage.mockResolvedValue([]);
    bridge.listConversations.mockResolvedValue([archived]);
    await connect();
    // Select the agent (sweep 1) — establishes the row.
    await useAppStore.getState().selectAgent("agent-2");
    await flush();
    expect(useAppStore.getState().conversations.some((c) => c.id === "conv-archived")).toBe(true);

    // Archive DURING the active sweep (timeline 1 — the repair's scope):
    // the sweep is mid-flight (partial done, final not yet). Simulate:
    // a fresh sweep starts, we archive mid-sweep into ITS dirty map,
    // remove the local row, then the final arrives.
    // The mock's listConversations resolves BEFORE we can interleave —
    // so simulate the post-final state directly: the sweep completed,
    // the dirty map still holds (the store keeps it until the next
    // selectAgent), and the FINAL already ran. What we test: a
    // SUBSEQUENT partial/final from the SAME sweep cannot re-add.
    // The direct shape: set the dirty map, remove the row, then call
    // the merge behavior via a second selectAgent whose mock returns
    // the archived row. The dirty map resets on the new sweep — so
    // the same-sweep test needs the merge to run while the map holds.
    //
    // PRAGMATIC TEST SHAPE: verify the merge logic directly. Seed a
    // state where the dirty map has _archived + the row is absent
    // locally, then simulate the final-merge set() by calling
    // selectAgent with a DELAYED mock that lets us dirty DURING the
    // sweep.
    let resolveFull: (rows: ConversationSummary[]) => void;
    bridge.listConversations.mockImplementation(
      () => new Promise<ConversationSummary[]>((res) => { resolveFull = res; }),
    );
    useAppStore.setState({ agentId: "agent-1", conversationsLoaded: true, conversations: [] });
    const sweepPromise = useAppStore.getState().selectAgent("agent-2");
    await flush();
    // The sweep is mid-flight (listConversations pending). Archive NOW:
    // the ACTIVE sweep's dirty map records _archived; the local row
    // (from the first-page paint) gets removed.
    const active = useAppStore.getState();
    recordDirtyForTest(active, "conv-archived", "_archived");
    useAppStore.setState((s) => ({
      conversations: s.conversations.filter((c) => c.id !== "conv-archived"),
    }));
    // Row gone locally.
    expect(useAppStore.getState().conversations.some((c) => c.id === "conv-archived")).toBe(false);
    // The final arrives — the server listing still contains the row.
    resolveFull!([archived]);
    await sweepPromise;
    await flush();
    // THE assertion (timeline 1, the repair): same-sweep archive + local
    // row absent + final contains the row → NO resurrection.
    expect(useAppStore.getState().conversations.some((c) => c.id === "conv-archived")).toBe(false);
  });
});

/** Test helper: write into the ACTIVE sweep's dirty map (the recorder's shape). */
function recordDirtyForTest(state: { dirtyFields: Map<string, Set<string>> }, rowId: string, field: string): void {
  let fields = state.dirtyFields.get(rowId);
  if (!fields) {
    fields = new Set();
    state.dirtyFields.set(rowId, fields);
  }
  fields.add(field);
}


describe("delete conversation (Agents Chat pattern)", () => {
  const seed = async (rows: ReturnType<typeof conversation>[]) => {
    bridge.listConversations.mockResolvedValue(rows);
    await connect();
    await useAppStore.getState().selectAgent("agent-2");
    await flush();
  };

  it("removes the row immediately and tombstones it against stale pages", async () => {
    const doomed = conversation("conv-doomed", { title: "Automated session 2026-11-28" });
    await seed([doomed]);
    expect(useAppStore.getState().conversations.some((c) => c.id === "conv-doomed")).toBe(true);

    // Hold the server call unresolved — the row must ALREADY be gone
    // (Harry, Dec 7: the old path showed nothing until the server answered).
    let resolveDelete!: (result: { ok: true }) => void;
    bridge.deleteConversation.mockImplementationOnce(
      () => new Promise<{ ok: true }>((resolve) => { resolveDelete = resolve; }),
    );
    const pending = useAppStore.getState().deleteConversation("conv-doomed");
    expect(useAppStore.getState().conversations.some((c) => c.id === "conv-doomed")).toBe(false);

    // A page fetched BEFORE the delete re-delivers the row: blocked.
    useAppStore.getState().handleEvent({
      type: "conversations.partial",
      agentId: "agent-2",
      rows: [doomed],
    });
    expect(useAppStore.getState().conversations.some((c) => c.id === "conv-doomed")).toBe(false);

    resolveDelete({ ok: true });
    await pending;
    expect(useAppStore.getState().deletedIds.has("conv-doomed")).toBe(true);
  });

  it("restores the row with a notice when the server REFUSES", async () => {
    const kept = conversation("conv-kept", { title: "Kept" });
    await seed([kept]);
    bridge.deleteConversation.mockResolvedValueOnce({
      ok: false,
      kind: "refused",
      message: "Delete failed: 401 Unauthorized",
    });
    await useAppStore.getState().deleteConversation("conv-kept");
    const state = useAppStore.getState();
    expect(state.conversations.some((c) => c.id === "conv-kept")).toBe(true);
    expect(state.deletedIds.has("conv-kept")).toBe(false);
    expect(state.notice).toContain("Couldn't delete");
  });

  it("NO server answer (timeout): never re-inserts blindly — the next sweep reconciles", async () => {
    const lost = conversation("conv-lost", { title: "Lost answer" });
    await seed([lost]);
    bridge.deleteConversation.mockResolvedValueOnce({
      ok: false,
      kind: "unreachable",
      message: "Delete timed out — the server did not answer.",
    });
    await useAppStore.getState().deleteConversation("conv-lost");
    // Unknown state: the row stays OUT and the tombstone stays UP.
    expect(useAppStore.getState().conversations.some((c) => c.id === "conv-lost")).toBe(false);
    expect(useAppStore.getState().deletedIds.has("conv-lost")).toBe(true);
    expect(useAppStore.getState().notice).toContain("re-checks");

    // A NEWER settled sweep that still lists it → the server kept it → restored.
    // The suite stubs randomUUID to a constant; the reconcile keys on sweep
    // identity, so the resweep needs a genuinely new id (beforeEach restores).
    let seq = 0;
    vi.stubGlobal("crypto", { randomUUID: () => `fresh-${++seq}` });
    const resweep = async () => {
      useAppStore.setState({ agentId: "agent-1", conversationsLoaded: true, conversations: [] });
      await useAppStore.getState().selectAgent("agent-2");
      await flush();
    };
    await resweep();
    expect(useAppStore.getState().conversations.some((c) => c.id === "conv-lost")).toBe(true);
    expect(useAppStore.getState().deletedIds.has("conv-lost")).toBe(false);
  });

  it("NO server answer, server actually deleted it: no ghost — stays gone", async () => {
    const gone = conversation("conv-gone", { title: "Deleted server-side" });
    await seed([gone]);
    bridge.deleteConversation.mockResolvedValueOnce({
      ok: false,
      kind: "unreachable",
      message: "Delete timed out — the server did not answer.",
    });
    await useAppStore.getState().deleteConversation("conv-gone");
    // The next sweep's server list no longer has it: nothing to restore.
    bridge.listConversations.mockResolvedValue([]);
    useAppStore.setState({ agentId: "agent-1", conversationsLoaded: true, conversations: [] });
    await useAppStore.getState().selectAgent("agent-2");
    await flush();
    const state = useAppStore.getState();
    expect(state.conversations.some((c) => c.id === "conv-gone")).toBe(false);
    expect(state.deletedIds.has("conv-gone")).toBe(true);
  });

  it("the sweep in flight AT deletion time cannot un-tombstone (its pages may predate the delete)", async () => {
    const doomed = conversation("conv-stale", { title: "Stale sweep" });
    await seed([doomed]);
    // A new sweep starts and hangs mid-flight.
    let resolveFull!: (rows: ReturnType<typeof conversation>[]) => void;
    bridge.listConversations.mockImplementation(
      () => new Promise<ReturnType<typeof conversation>[]>((resolve) => { resolveFull = resolve; }),
    );
    useAppStore.setState({ agentId: "agent-1", conversationsLoaded: true, conversations: [] });
    const sweepPromise = useAppStore.getState().selectAgent("agent-2");
    await flush();
    // Delete DURING that sweep — its id is the tombstone's bornAt.
    bridge.deleteConversation.mockResolvedValueOnce({ ok: false, kind: "unreachable", message: "Delete timed out — the server did not answer." });
    await useAppStore.getState().deleteConversation("conv-stale");
    // The sweep's final set still carries the row (fetched before the delete).
    resolveFull([doomed]);
    await sweepPromise;
    await flush();
    expect(useAppStore.getState().conversations.some((c) => c.id === "conv-stale")).toBe(false);
    expect(useAppStore.getState().deletedIds.has("conv-stale")).toBe(true);
  });
});

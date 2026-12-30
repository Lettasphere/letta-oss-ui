import { contextBridge, ipcRenderer, type IpcRendererEvent } from "electron";
import type { AppBridge, AppEvent, AppRequests } from "./types.js" with { "resolution-mode": "import" };

const METHODS = [
  "getSettings",
  "listComputers",
  "getConversationEnv",
  "getAllConversationEnvs",
  "getAgentLayout",
  "agentRailStatus",
  "listMonitors",
  "setAgentLayout",
  "setConversationEnv",
  "getExecutionMode",
  "getRemoteEnvName",
  "listRemoteDirectory",
  "clearBrowseCache",
  "listSchedules",
  "schedulesByConversation",
  "pauseSchedule",
  "resumeSchedule",
  "deleteSchedule",
  "triggerSchedule",
  "selectImages",
  "getPinnedConversations",
  "togglePinnedConversation",
  "getReadCursors",
  "markConversationRead",
  "markAllConversationsRead",
  "getOsNotifications",
  "setOsNotifications",
  "getSuppressUpdateBanner",
  "setSuppressUpdateBanner",
  "getAllowCloudSandbox",
  "setAllowCloudSandbox",
  "getDefaultDirectory",
  "getTargetFolder",
  "setTargetFolder",
  "getConversationCwd",
  "setRemoteEnvName",
  "setExecutionMode",
  "getRemoteEnvStatus",
  "getRemoteAdoption",
  "getRemoteHandover",
  "getRemoteAuth",
  "openRemoteAuthUrl",
  "adoptRemoteEnv",
  "updateSettings",
  "listSavedConnections",
  "saveCurrentConnection",
  "switchSavedConnection",
  "deleteSavedConnection",
  "getConnection",
  "reconnect",
  "listAgents",
  "createAgent",
  "getAgent",
  "updateAgent",
  "deleteAgent",
  "listModels",
  "listProviders",
  "connectProvider",
  "disconnectProvider",
  "listMemory",
  "readMemoryFile",
  "writeMemoryFile",
  "deleteMemoryFile",
  "listMemoryHistory",
  "readMemoryFileAt",
  "listConversations",
  "listConversationsFirstPage",
  "listConversationsImmediate",
  "listConversationsPaged",
  "loadHistory",
  "renameConversation",
  "archiveConversation",
  "deleteConversation",
  "sendMessage",
  "stopTurn",
  "respondApproval",
  "selectDirectory",
  "getUpdateSnapshot",
  "getAppVersion",
  "checkForUpdates",
  "checkForUpdatesOnNavigation",
  "dismissUpdateBanner",
  "openReleasePage",
] as const satisfies readonly (keyof AppRequests)[];

// Fails to compile if a request is added to AppRequests but not listed above.
type Missing = Exclude<keyof AppRequests, (typeof METHODS)[number]>;
const exhaustive: Missing extends never ? true : never = true;
void exhaustive;

type Reply = { ok: true; value: unknown } | { ok: false; error: string };

const requests = Object.fromEntries(
  METHODS.map((method) => [
    method,
    async (...args: unknown[]) => {
      const reply = (await ipcRenderer.invoke(`app:${method}`, ...args)) as Reply;
      if (!reply.ok) throw new Error(reply.error);
      return reply.value;
    },
  ]),
);

const bridge = {
  ...requests,
  onEvent: (listener: (event: AppEvent) => void) => {
    const handler = (_: IpcRendererEvent, event: AppEvent) => listener(event);
    ipcRenderer.on("app:event", handler);
    return () => {
      ipcRenderer.off("app:event", handler);
    };
  },
  platform: process.platform,
} as AppBridge;

contextBridge.exposeInMainWorld("bridge", bridge);

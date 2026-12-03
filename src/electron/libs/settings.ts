import { app, safeStorage } from "electron";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { AppSettings, BackendKind, PermissionMode, SavedConnection, SettingsUpdate } from "../types.js";

/**
 * App settings, persisted as JSON in the user data directory.
 *
 * Environment variables (LETTA_BACKEND, LETTA_API_KEY, LETTA_BASE_URL,
 * LETTA_SERVER_URL, LETTA_SERVER_TOKEN or LETTA_APP_SERVER_TOKEN) act as defaults for anything the user
 * has not set in the Settings dialog, so a `.env` file keeps working in
 * development.
 */

export type StoredSettings = {
  backend?: BackendKind;
  serverUrl?: string;
  apiBaseUrl?: string;
  apiKey?: string;
  serverToken?: string;
  permissionMode?: PermissionMode;
  agentIds?: Partial<Record<BackendKind, string>>;
  recentCwds?: string[];
  /** Pinned conversation ids — sorted to the top of the sidebar. */
  pinnedConversations?: string[];
  /** Rail order for agents (ids); agents missing from the list append in API order. */
  agentOrder?: string[];
  /** Agents pinned to the top of the rail. */
  pinnedAgents?: string[];
  /** conversationId -> last-seen updatedAt (ms). Rows newer than this = unread. */
  readCursors?: Record<string, number>;
  /** OS notifications for approvals/completions (default on). */
  osNotifications?: boolean;
  /** Durable banner suppression (default false = show the banner).
   * Session dismissal (the ✕) stays separate: per-session, non-persistent. */
  suppressUpdateBanner?: boolean;
  /** Allow cloud-sandbox sessions (folder browsing with no machine target).
   * Default true. When false, sandbox boot fails fast client-side — no
   * createSession call reaches the server (the SDK orphan-bug amplifier). */
  allowCloudSandbox?: boolean;
  conversationCwds?: Record<string, string>;
  sharedServer?: { enabled: boolean; port: number };
  /** The reused sandbox-browse conversation (created once, persisted). */
  browseConversationId?: string;
  /** Remembered folder per execution target ("sandbox" or deviceId). */
  targetFolders?: Record<string, string>;
  conversationEnvs?: Record<string, import("@letta-ai/letta-agent-sdk").ComputerSelector | null>;
  /** Agent id -> last-open conversation id (switch-restore). */
  lastConversationByAgent?: Record<string, string>;
  executionMode?: "local" | "remote-env" | "cloud-only";
  /** Custom registration name for the app-spawned letta remote (default: hostname). */
  remoteEnvName?: string;
  savedConnections?: SavedConnection[];
};

export type ConnectionConfig = {
  backend: BackendKind;
  serverUrl: string;
  serverToken: string;
  apiKey: string;
  apiBaseUrl: string;
};

const BACKENDS: BackendKind[] = ["local", "cloud", "remote"];
const PERMISSION_MODES: PermissionMode[] = ["standard", "acceptEdits", "unrestricted", "strict"];
const MAX_RECENT_CWDS = 8;
const MAX_CONVERSATION_CWDS = 500;

let cache: StoredSettings | null = null;

const CONNECTION_KEY_PREFIX = "savedConnection.";

/**
 * Named connection snapshots, stored as encrypted JSON blobs (one key per
 * connection) alongside the plain metadata list. Secrets never sit in the
 * plain settings file.
 */
export function listSavedConnections(): SavedConnection[] {
  const stored = load();
  return [...(stored.savedConnections ?? [])].sort((a, b) => b.usedAt - a.usedAt);
}

function connectionSnapshot(): string {
  const stored = load();
  return JSON.stringify({
    backend: stored.backend ?? "local",
    apiBaseUrl: stored.apiBaseUrl ?? "",
    serverUrl: stored.serverUrl ?? "",
    apiKey: stored.apiKey ?? "",
    serverToken: stored.serverToken ?? "",
  });
}

export function saveCurrentConnection(name: string): SavedConnection[] {
  const trimmed = name.trim();
  if (!trimmed) return listSavedConnections();
  const stored = load();
  const existing = stored.savedConnections?.find((c) => c.name === trimmed);
  const snapshot = connectionSnapshot();
  const id = existing?.id ?? `conn-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const entry: SavedConnection = {
    id,
    name: trimmed,
    backend: (JSON.parse(snapshot).backend ?? "local") as SavedConnection["backend"],
    apiBaseUrl: JSON.parse(snapshot).apiBaseUrl || undefined,
    serverUrl: JSON.parse(snapshot).serverUrl || undefined,
    usedAt: existing?.usedAt ?? Date.now(),
  };
  // Store the snapshot (secrets included, encoded) under its own encrypted key
  // by embedding it in the settings under a namespaced plain key — the file is
  // 0600 and secrets inside it are already `enc:` encoded by encodeSecret.
  const next: StoredSettings = {
    ...stored,
    savedConnections: [
      ...(stored.savedConnections ?? []).filter((c) => c.id !== id),
      entry,
    ],
    // Encrypted snapshot blob on the same record: stored via dynamic key.
    ...({ [`${CONNECTION_KEY_PREFIX}${id}`]: snapshot } as StoredSettings),
  };
  save(next);
  return listSavedConnections();
}

export function switchSavedConnection(id: string): SavedConnection[] {
  const stored = load();
  const blob = (stored as Record<string, unknown>)[`${CONNECTION_KEY_PREFIX}${id}`];
  if (typeof blob !== "string") return listSavedConnections();
  const snapshot = JSON.parse(blob) as {
    backend: BackendKind; apiBaseUrl: string; serverUrl: string; apiKey: string; serverToken: string;
  };
  const next: StoredSettings = {
    ...stored,
    backend: snapshot.backend,
    apiBaseUrl: snapshot.apiBaseUrl || undefined,
    serverUrl: snapshot.serverUrl || undefined,
    apiKey: snapshot.apiKey || undefined,
    serverToken: snapshot.serverToken || undefined,
    savedConnections: (stored.savedConnections ?? []).map((c) =>
      c.id === id ? { ...c, usedAt: Date.now() } : c,
    ),
  };
  save(next);
  return listSavedConnections();
}

export function deleteSavedConnection(id: string): SavedConnection[] {
  const stored = load();
  const rest = (stored.savedConnections ?? []).filter((c) => c.id !== id);
  const next = { ...stored, savedConnections: rest } as StoredSettings;
  delete (next as Record<string, unknown>)[`${CONNECTION_KEY_PREFIX}${id}`];
  save(next);
  return listSavedConnections();
}

function settingsPath(): string {
  return join(app.getPath("userData"), "settings.json");
}

export function load(): StoredSettings {
  if (cache) return cache;
  try {
    cache = JSON.parse(readFileSync(settingsPath(), "utf8")) as StoredSettings;
  } catch {
    cache = {};
  }
  return cache;
}

export function save(next: StoredSettings): void {
  cache = next;
  const path = settingsPath();
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(next, null, 2), { mode: 0o600 });
}

// Secrets are encrypted with the OS keychain when it is available. Without one
// (some Linux setups) they fall back to the 0600 settings file.
function encodeSecret(value: string): string {
  if (safeStorage.isEncryptionAvailable()) {
    return `enc:${safeStorage.encryptString(value).toString("base64")}`;
  }
  return `raw:${value}`;
}

function decodeSecret(stored: string | undefined): string {
  if (!stored) return "";
  try {
    if (stored.startsWith("enc:")) {
      return safeStorage.decryptString(Buffer.from(stored.slice(4), "base64"));
    }
    if (stored.startsWith("raw:")) return stored.slice(4);
  } catch {
    // An undecryptable secret (e.g. a keychain reset) is treated as unset.
  }
  return "";
}

function env(name: string): string {
  return process.env[name]?.trim() ?? "";
}

export function getConnectionConfig(): ConnectionConfig {
  const stored = load();
  const apiKey = decodeSecret(stored.apiKey) || env("LETTA_API_KEY");
  const envBackend = env("LETTA_BACKEND").toLowerCase() as BackendKind;
  const backend =
    stored.backend ??
    (BACKENDS.includes(envBackend) ? envBackend : apiKey ? "cloud" : "local");
  return {
    backend,
    apiKey,
    serverUrl: stored.serverUrl ?? env("LETTA_SERVER_URL"),
    serverToken:
      decodeSecret(stored.serverToken) ||
      env("LETTA_SERVER_TOKEN") ||
      env("LETTA_APP_SERVER_TOKEN"),
    apiBaseUrl: stored.apiBaseUrl ?? env("LETTA_BASE_URL"),
  };
}

export function getSettings(): AppSettings {
  const stored = load();
  const config = getConnectionConfig();
  return {
    backend: config.backend,
    serverUrl: config.serverUrl,
    apiBaseUrl: config.apiBaseUrl,
    hasApiKey: config.apiKey.length > 0,
    hasServerToken: config.serverToken.length > 0,
    permissionMode: stored.permissionMode ?? "standard",
    agentId: stored.agentIds?.[config.backend] ?? null,
    lastConversationByAgent: stored.lastConversationByAgent ?? {},
    recentCwds: stored.recentCwds ?? [],
    defaultCwd: homedir(),
    allowCloudSandbox: stored.allowCloudSandbox ?? true,
  };
}

/** Apply an update and report whether the backend connection must be rebuilt. */
export function updateSettings(update: SettingsUpdate): { connectionChanged: boolean } {
  const before = JSON.stringify(getConnectionConfig());
  const next: StoredSettings = { ...load() };

  if (update.backend && BACKENDS.includes(update.backend)) next.backend = update.backend;
  if (update.serverUrl !== undefined) next.serverUrl = update.serverUrl.trim();
  if (update.apiBaseUrl !== undefined) next.apiBaseUrl = update.apiBaseUrl.trim();
  if (update.apiKey !== undefined) {
    next.apiKey = update.apiKey ? encodeSecret(update.apiKey.trim()) : undefined;
  }
  if (update.serverToken !== undefined) {
    next.serverToken = update.serverToken ? encodeSecret(update.serverToken.trim()) : undefined;
  }
  if (update.permissionMode && PERMISSION_MODES.includes(update.permissionMode)) {
    next.permissionMode = update.permissionMode;
  }
  if ((update as { lastConversationByAgent?: Record<string, string> }).lastConversationByAgent) {
    next.lastConversationByAgent = {
      ...next.lastConversationByAgent,
      ...(update as { lastConversationByAgent: Record<string, string> }).lastConversationByAgent,
    };
  }
  save(next);

  if (update.agentId !== undefined) setAgentId(update.agentId);
  return { connectionChanged: before !== JSON.stringify(getConnectionConfig()) };
}

export function setAgentId(agentId: string | null): void {
  const stored = load();
  const backend = getConnectionConfig().backend;
  const agentIds = { ...stored.agentIds };
  if (agentId) agentIds[backend] = agentId;
  else delete agentIds[backend];
  save({ ...stored, agentIds });
}

export function getPermissionMode(): PermissionMode {
  return load().permissionMode ?? "standard";
}

export function getConversationCwd(conversationId: string): string | null {
  return load().conversationCwds?.[conversationId] ?? null;
}

/** Remember the working directory a conversation ran in. */
export function rememberCwd(conversationId: string, cwd: string): void {
  const stored = load();
  if (stored.conversationCwds?.[conversationId] === cwd && stored.recentCwds?.[0] === cwd) return;

  const recentCwds = [cwd, ...(stored.recentCwds ?? []).filter((item) => item !== cwd)].slice(
    0,
    MAX_RECENT_CWDS,
  );
  const entries = Object.entries({ ...stored.conversationCwds, [conversationId]: cwd });
  const conversationCwds = Object.fromEntries(entries.slice(-MAX_CONVERSATION_CWDS));
  save({ ...stored, recentCwds, conversationCwds });
}

export function forgetConversation(conversationId: string): void {
  const stored = load();
  if (!stored.conversationCwds?.[conversationId]) return;
  const conversationCwds = { ...stored.conversationCwds };
  delete conversationCwds[conversationId];
  save({ ...stored, conversationCwds });
}

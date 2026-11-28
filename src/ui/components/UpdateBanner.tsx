/**
 * Update banner (Phase 1, manual browser flow — v2r4 contract).
 *
 * Renders at the top of the chat view when a NEWER release is observed
 * (state === "available") and the user hasn't dismissed the banner this
 * process. The single action opens the canonical release page in the
 * browser — the URL is main-process constructed from the observed tag;
 * this component can't select a URL. Dismissal is process-lifetime
 * (Harry's requirement: re-show on launch); the newer-version re-arm
 * extension is OFF per the v2r4 note.
 */
import { useEffect, useState } from "react";

import { CloseIcon } from "./icons.js";

import { useAppStore } from "../store";

export function UpdateBanner() {
  const update = useAppStore((state) => state.update);
  // Durable suppression (the checkbox) — re-read on every update-state
  // mutation (seq-keyed): a mid-session Settings toggle lands on the next
  // event, not on remount. (Uncia #31 rider 3.)
  const [suppressed, setSuppressed] = useState(false);
  useEffect(() => {
    void window.bridge.getSuppressUpdateBanner().then(setSuppressed).catch(() => undefined);
  }, [update.seq]);
  // Available → the update banner. Up-to-date with an observed version →
  // the advisory line (matched/older install — Harry: it belongs on the
  // main screen, not just Settings). Both dismissable per-version.
  const isUpdate = update.state === "available" && update.version !== null;
  // The advisory gates on observedOlderThanInstalled (Uncia #30 rider):
  // strictly-older-observed only — the anomalous misordered-publish case.
  // The equal case (healthy current install) is normal, never banners.
  const isAdvisory = update.state === "up-to-date" && update.observedOlderThanInstalled;
  // Session dismissal is PROCESS-LIFETIME (v2r4 contract): dismissed stays
  // dismissed until app restart, even for a newer version. The shipped
  // per-version re-arm was drift; reverted per the accepted gate.
  const sessionDismissed = update.dismissedFor !== null;
  const show = (isUpdate || isAdvisory) && !sessionDismissed && !suppressed;
  if (!show) return null;

  if (isAdvisory) {
    return (
      <div
        role="status"
        className="mx-3 mt-2 flex items-center gap-2 rounded-lg border border-border bg-surface-tertiary px-3 py-2 text-xs text-muted"
      >
        <span>
          {`Running ${update.version?.replace(/^v/, "")} — GitHub's latest matches or is older. No newer release found.`}
        </span>
        <button
          type="button"
          aria-label="Dismiss advisory"
          className="ml-auto rounded-md p-1 hover:bg-surface"
          onClick={() => {
            void window.bridge.dismissUpdateBanner();
          }}
        >
          <CloseIcon className="h-3.5 w-3.5" />
        </button>
      </div>
    );
  }

  return (
    <div
      role="alert"
      className="mx-3 mt-2 flex items-center gap-2 rounded-lg border border-border bg-surface-tertiary px-3 py-2 text-xs text-muted"
    >
      <span className="font-medium text-ink-800">
        ⬆ Lettasphere Desktop {update.version?.replace(/^v/, "")} is available.
      </span>
      <button
        type="button"
        className="rounded-md bg-accent px-2 py-1 font-medium text-white hover:opacity-90"
        onClick={() => {
          void window.bridge.openReleasePage();
        }}
      >
        Get the update
      </button>
      <button
        type="button"
        aria-label="Dismiss update banner"
        className="ml-auto rounded-md p-1 hover:bg-surface"
        onClick={() => {
          void window.bridge.dismissUpdateBanner();
        }}
      >
        <CloseIcon className="h-3.5 w-3.5" />
      </button>
    </div>
  );
}

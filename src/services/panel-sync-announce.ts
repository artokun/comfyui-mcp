// Which panel-sync outcomes are worth saying in the chat, and how often.
//
// The orchestrator runs a panel sync on EVERY panel hello, and a hello is not a
// rare event: the panel re-hellos on each workflow switch, first save, rename and
// reconnect. Pushing the outcome each time put the same paragraph in the chat a
// dozen times a session — for a dev checkout, whose verdict ("update it through
// its own git checkout") never changes, that was the whole transcript.
//
// A sync outcome is news once. It is news again when it CHANGES: a different
// decision, or the same decision with a different message (another version,
// another directory). So the key is the pair, and it is kept for the process —
// the same shape, and the same reasoning, as the vocabulary-skew report.
import type { PanelSyncDecision } from "./panel-sync.js";

/** Outcomes that need no chat line at all: nothing is wrong and nothing changed. */
const SILENT: ReadonlySet<PanelSyncDecision> = new Set(["meets-floor", "not-applicable"]);

export interface PanelSyncAnnouncer {
  /** True the first time this outcome is seen; false for a silent or repeated one. */
  shouldAnnounce(outcome: { decision: PanelSyncDecision; message: string }): boolean;
}

export function createPanelSyncAnnouncer(maxRemembered = 32): PanelSyncAnnouncer {
  const announced = new Set<string>();
  return {
    shouldAnnounce({ decision, message }) {
      if (SILENT.has(decision)) return false;
      const key = `${decision}\u0000${message}`;
      if (announced.has(key)) return false;
      // Insertion-ordered: evict the oldest BEFORE adding so the cap is a real bound.
      while (announced.size >= maxRemembered) {
        const oldest = announced.values().next().value;
        if (oldest === undefined) break;
        announced.delete(oldest);
      }
      announced.add(key);
      return true;
    },
  };
}

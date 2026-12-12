// #2946 — a completion RECOVERED FROM HISTORY names one execution by
// (prompt id, the history record's finishedAt). Replays of it must not become a
// second agent turn, even after the run's ticket has been evicted.
import { describe, expect, it } from "vitest";
import {
  RunCompletionJournalImpl,
  type CompletionPayload,
} from "../../orchestrator/run-completion-journal.js";

const TAB = "wf:workflows/a.json";
const CONV = "orchestrator::claude";

function recovered(promptId: string, finishedAt: string | null = "2026-12-01T10:00:00.000Z"): CompletionPayload {
  return {
    kind: "executed",
    prompt_id: promptId,
    images: [{ filename: "ComfyUI_00001_.png", type: "output" }],
    note: "⏳ RECOVERED FROM HISTORY — this run did NOT just finish.",
    reconciled: true,
    finishedAt,
  };
}

function deliverAndAck(journal: RunCompletionJournalImpl, token: string) {
  journal.noteAttempt(token, true);
  journal.ack(token);
}

describe("recovered completion dedupe by execution identity (#2946)", () => {
  it("collapses two recovered frames for one execution that are both still pending", () => {
    const journal = new RunCompletionJournalImpl();
    const a = journal.record(TAB, recovered("p1"), { conversation: CONV });
    const b = journal.record(TAB, recovered("p1"), { conversation: CONV });
    expect(b.token).toBe(a.token);
    expect(journal.pending(TAB)).toHaveLength(1);
  });

  it("flags a replay of a recovered frame already carried by a turn", () => {
    const journal = new RunCompletionJournalImpl();
    const a = journal.record(TAB, recovered("p1"), { conversation: CONV });
    journal.noteAttempt(a.token, true);
    const b = journal.record(TAB, recovered("p1"), { conversation: CONV });
    expect(b.token).not.toBe(a.token);
    expect(b.alreadyDelivered).toBe(true);
    expect(journal.suppressAlreadyDelivered(b.token)).toBe(true);
    expect(journal.pending(TAB)).toHaveLength(0);
  });

  it("suppresses a replay after its ticket was evicted (no provable generation)", () => {
    const journal = new RunCompletionJournalImpl();
    journal.openRun("p1", { tabId: TAB, conversation: CONV });
    // 64 later runs evict p1's ticket.
    for (let i = 0; i < 65; i++) journal.openRun(`later-${i}`, { tabId: TAB, conversation: CONV });
    expect(journal.hasTicket("p1")).toBe(false);
    const first = journal.record(TAB, recovered("p1"), { conversation: CONV });
    expect(first.alreadyDelivered).toBeFalsy();
    deliverAndAck(journal, first.token);

    const replay = journal.record(TAB, recovered("p1"), { conversation: CONV });
    expect(replay.alreadyDelivered).toBe(true);
  });

  it("still survives a tab-id change for the same conversation", () => {
    const journal = new RunCompletionJournalImpl();
    const first = journal.record(TAB, recovered("p1"), { conversation: CONV });
    deliverAndAck(journal, first.token);
    const replay = journal.record("tmp:new-tab", recovered("p1"), { conversation: CONV });
    expect(replay.alreadyDelivered).toBe(true);
  });

  it("does not suppress a different execution that reuses the prompt id", () => {
    const journal = new RunCompletionJournalImpl();
    const first = journal.record(TAB, recovered("p1"), { conversation: CONV });
    deliverAndAck(journal, first.token);
    const other = journal.record(TAB, recovered("p1", "2026-12-02T08:00:00.000Z"), { conversation: CONV });
    expect(other.alreadyDelivered).toBeFalsy();
  });

  it("keeps duplicate-over-loss when the recovered frame has no finish time", () => {
    const journal = new RunCompletionJournalImpl();
    const first = journal.record(TAB, recovered("p1", null), { conversation: CONV });
    deliverAndAck(journal, first.token);
    const replay = journal.record(TAB, recovered("p1", null), { conversation: CONV });
    expect(replay.alreadyDelivered).toBeFalsy();
  });
});

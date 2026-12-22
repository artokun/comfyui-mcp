// Panel #2272. History can be hours old. Only explicit machine metadata can
// classify it. A note, filename or a retry of a live event is never sufficient.
export interface RecoveryFrame {
  kind?: string;
  prompt_id?: string;
  reconciled?: unknown;
  recoveredAgeMs?: unknown;
  recoveryOutcome?: unknown;
  run_correlation?: unknown;
  possible_repeat?: unknown;
  dropped_completions?: unknown;
}

export interface RecoveredRun {
  id?: string;
  outcome: "success" | "error" | "interrupted";
  matched: boolean;
  possibleRepeat: boolean;
  dropped: number;
}

export function recoveredRun(frame: RecoveryFrame): RecoveredRun | undefined {
  if (frame.kind !== "executed" || frame.reconciled !== true) return;
  const outcome = frame.recoveryOutcome;
  if (outcome !== "success" && outcome !== "error" && outcome !== "interrupted") {
    // Earlier panels only marked successful recoveries and included age.
    // Preserve a recent or undated single completion's original media and note.
    const age = frame.recoveredAgeMs;
    if (outcome !== undefined || typeof age !== "number" || !Number.isFinite(age) || age < 60_000) return;
  }
  const id = frame.prompt_id;
  const lost = frame.dropped_completions;
  return {
    id: typeof id === "string" && /^[A-Za-z0-9_:-][A-Za-z0-9_.:-]{0,63}$/.test(id) ? id : undefined,
    outcome: outcome ?? "success",
    matched: frame.run_correlation === "matched",
    possibleRepeat: frame.possible_repeat === true,
    dropped: typeof lost === "number" && Number.isSafeInteger(lost) && lost > 0 ? lost : 0,
  };
}

// The journal can revoke, release or re-correlate each token up to the point
// where the channel drains. Summarize ONLY the surviving rows, once.
export function recoverySummary(runs: RecoveredRun[]): string {
  const counts = { success: 0, error: 0, interrupted: 0 };
  const ids: string[] = [];
  let dropped = 0;
  let repeats = 0;
  let matched = 0;
  // Prefer the last arrivals. Receipt order need not match render order.
  for (let i = runs.length - 1; i >= 0; i--) {
    const run = runs[i];
    counts[run.outcome]++;
    dropped += run.dropped;
    if (run.possibleRepeat) repeats++;
    if (run.matched) matched++;
    if (run.id && ids.length < 12) {
      const state = run.outcome === "success" ? "ok" : run.outcome === "error" ? "failed" : "cancelled";
      ids.push(`${run.id} (${state}${run.matched ? ", matched" : ""})`);
    }
  }
  return [
    "[panel event] RECOVERED FROM HISTORY after reconnect. These events may be old.",
    `${counts.success} succeeded, ${counts.error} failed, ${counts.interrupted} cancelled.`,
    `${matched} matched runs queued by this conversation. Treat the others as unattributed.`,
    repeats ? `${repeats} possible repeat(s).` : "",
    dropped ? `${dropped} earlier completion(s) could not be delivered. Their outcomes are unknown.` : "",
    ids.length ? `Prompt IDs include ${ids.join(", ")}.` : "",
    runs.length > ids.length ? `${runs.length - ids.length} additional IDs omitted. Use get_history with action "list" and ids_only true to page through the connected server's history.` : "",
    "Inspect ComfyUI history or use get_history with action \"list\" and a prompt_id for details.",
    "If you were waiting for a matched prompt, check its history before continuing. Otherwise keep working on the current task. Do not automatically requeue.",
  ].filter(Boolean).join(" ");
}

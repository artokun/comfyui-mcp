import { QueueMonitor } from "../services/queue-monitor.js";
import { downloadsIdleForRestart } from "./download-done-loop.js";
import type { PanelAgentManager } from "./panel-agent.js";
import { AskAnswers } from "./ask-answer-journal.js";
import { RunCompletions } from "./run-completion-journal.js";

export interface WorkSources {
  manager: Pick<PanelAgentManager, "hasHeldMail" | "allIdle">;
  /** Messages kept back while a render uses the GPU, per tab. */
  heldDuringGen: ReadonlyMap<string, readonly unknown[]>;
  activeDownloads: () => number;
  /** Finished downloads whose agents have not been told yet. */
  unreportedDownloads: () => number;
}

/**
 * The work that ending this process would lose or interrupt, or undefined.
 *
 * Stop and self-restart must both protect the same in-memory work. A
 * failed-start mailbox (#256), undelivered run (#468) or validated answer
 * (#486) would disappear even if every provider process looked idle.
 */
export function workBlocker(work: WorkSources): string | undefined {
  if (work.manager.hasHeldMail()) return "held_messages";
  if (!work.manager.allIdle()) return "agent_busy";
  if ([...work.heldDuringGen.values()].some((msgs) => msgs.length)) return "messages_held_for_generation";
  if (RunCompletions.hasOutstanding()) return "undelivered_run";
  if (AskAnswers.hasOutstanding()) return "undelivered_answer";
  if (QueueMonitor.hasQueuedWork()) return "generation_active";
  if (!downloadsIdleForRestart(work.activeDownloads(), work.unreportedDownloads())) return "downloads_pending";
  return undefined;
}

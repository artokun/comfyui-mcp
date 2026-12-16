// Durable conversation history for the backends whose "session" is an in-memory
// array this process resends on every request (ChatGPT OAuth, xAI API, Ollama /
// OpenAI-compatible).
//
// WHY THIS EXISTS. Claude, Codex and the ACP agents keep their own transcripts:
// a `resume` hands them an id and they reload the conversation themselves. The
// in-process backends have no such store. Their session id was persisted
// (SessionStore) and faithfully resumed, but the history behind it lived only in
// the backend instance — so anything that replaced the instance resumed an EMPTY
// conversation under the old id: an orchestrator restart or crash, the
// self-update restart that follows every release, a Blind-mode toggle, a tool
// surface respawn. The panel then told the model "the session resumed with full
// context", and the agent asked the user what they had been working on.
//
// WHAT IS STORED. One JSON file per session id, holding the messages as the
// backend keeps them, minus inline media: base64 images and audio are dropped
// and the message is annotated, so a transcript stays small and never becomes a
// second copy of the user's pictures. Each write is atomic (temp file + rename),
// so a kill mid-write leaves the previous transcript intact.
//
// WHEN IT IS WRITTEN. By the backend, only at points where the history is
// well-formed for the provider: after the user's message is added, after every
// tool round whose results are all in, and after the final answer. A process
// killed mid-round therefore loses that round, never the conversation, and what
// is on disk never holds a tool call without its result.

import { mkdirSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { logger } from "../utils/logger.js";
import { runningUnderTestRunner } from "../services/panel-secrets.js";

/** `<backend>-<uuid>` — the only shape these backends mint. A resume id arrives
 *  from the panel, so it is matched whole before it is ever joined to a path. */
const SESSION_ID_RE = /^[a-z][a-z0-9]{1,23}-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Same horizon as SessionStore's id GC: a transcript nobody can resume is dead weight. */
const TRANSCRIPT_TTL_MS = 21 * 24 * 60 * 60 * 1000;

/** Appended to a restored message whose inline media was not kept. */
export const MEDIA_NOT_KEPT_NOTE =
  "\n[note: media attached to this message was not kept across the restart of the agent process. " +
  "You no longer have it; ask for it again or fetch it again if it matters.]";

/** Prepended to the first user message of a session whose resume found nothing to restore. */
export function unrestoredResumeNote(sessionId: string): string {
  return (
    `[note from the agent runtime: this session was asked to resume conversation ${sessionId}, but its ` +
    `history could not be restored — the agent process was replaced and no saved transcript was found. ` +
    `You have NO memory of the earlier conversation, whatever any other message claims. Say so plainly ` +
    `to the user before doing anything else, and read the live canvas instead of assuming earlier work.]\n\n`
  );
}

interface TranscriptFileV1<M, X> {
  v: 1;
  sessionId: string;
  savedAt: number;
  messages: M[];
  extra?: X;
}

type WithInlineMedia = {
  content: string;
  images?: unknown;
  imageMimes?: unknown;
  audios?: unknown;
  audioMimes?: unknown;
  audioFormats?: unknown;
};

/** A copy of `message` without inline media, annotated when something was dropped. */
function withoutInlineMedia<M extends WithInlineMedia>(message: M): M {
  const hasImages = Array.isArray(message.images) && message.images.length > 0;
  const hasAudio = Array.isArray(message.audios) && message.audios.length > 0;
  if (!hasImages && !hasAudio) return message;
  const copy = { ...message };
  delete copy.images;
  delete copy.imageMimes;
  delete copy.audios;
  delete copy.audioMimes;
  delete copy.audioFormats;
  if (!copy.content.includes(MEDIA_NOT_KEPT_NOTE)) copy.content += MEDIA_NOT_KEPT_NOTE;
  return copy;
}

/**
 * `messages` up to, but not including, a final tool round that is missing a
 * result. An interrupt can leave the live history ending in an assistant message
 * whose tool calls were never all answered; replayed to a provider after a
 * restart, that is a rejected request on every turn until the session is thrown
 * away. Earlier rounds are complete by construction — a round only starts once
 * the previous one's results are all in.
 */
function withoutDanglingToolRound<M>(messages: readonly M[]): readonly M[] {
  type Shape = { role?: string; tool_calls?: unknown };
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i] as Shape;
    if (m.role === "tool") continue;
    if (m.role !== "assistant" || !Array.isArray(m.tool_calls) || m.tool_calls.length === 0) return messages;
    const answered = messages.length - 1 - i;
    return answered >= m.tool_calls.length ? messages : messages.slice(0, i);
  }
  return messages;
}

const sweptDirs = new Set<string>();

export class TurnHistoryStore {
  private constructor(private readonly dir: string) {}

  /**
   * Open the transcript folder. Returns null — persistence off — when the folder
   * cannot be created, and under a test runner that did not pass `dir`: backends
   * are constructed by hundreds of tests, and none of them may write into the
   * real ~/.comfyui-mcp (#866 — guard at the write).
   */
  static open(opts: { dir?: string } = {}): TurnHistoryStore | null {
    if (!opts.dir && runningUnderTestRunner()) return null;
    const dir = opts.dir ?? join(homedir(), ".comfyui-mcp", "sessions", "transcripts");
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
    } catch (err) {
      logger.warn(`[turn-history] could not create ${dir}; conversations will not survive a restart: ${String(err)}`);
      return null;
    }
    const store = new TurnHistoryStore(dir);
    if (!sweptDirs.has(dir)) {
      sweptDirs.add(dir);
      store.sweepExpired();
    }
    return store;
  }

  private pathFor(sessionId: string): string | null {
    return SESSION_ID_RE.test(sessionId) ? join(this.dir, `${sessionId}.json`) : null;
  }

  /** The saved conversation for `sessionId`, or null when there is none to restore. */
  load<M, X = undefined>(sessionId: string): { messages: M[]; extra?: X } | null {
    const path = this.pathFor(sessionId);
    if (!path) return null;
    let raw: string;
    try {
      raw = readFileSync(path, "utf8");
    } catch {
      return null; // no transcript — the ordinary case for a first run
    }
    try {
      const parsed = JSON.parse(raw) as Partial<TranscriptFileV1<M, X>>;
      if (parsed.v !== 1 || parsed.sessionId !== sessionId || !Array.isArray(parsed.messages)) {
        logger.warn(`[turn-history] ${path} is not a transcript for ${sessionId}; ignoring it`);
        return null;
      }
      return { messages: parsed.messages, ...(parsed.extra !== undefined ? { extra: parsed.extra } : {}) };
    } catch (err) {
      logger.warn(`[turn-history] ${path} is unreadable (${String(err)}); the conversation cannot be restored`);
      return null;
    }
  }

  /** Replace the saved conversation. Never throws: a failed save costs durability, not the turn. */
  save<M extends WithInlineMedia, X = undefined>(sessionId: string, messages: readonly M[], extra?: X): boolean {
    const path = this.pathFor(sessionId);
    if (!path) return false;
    const file: TranscriptFileV1<M, X> = {
      v: 1,
      sessionId,
      savedAt: Date.now(),
      messages: withoutDanglingToolRound(messages).map(withoutInlineMedia),
      ...(extra !== undefined ? { extra } : {}),
    };
    const tmp = `${path}.${process.pid}.tmp`;
    try {
      writeFileSync(tmp, JSON.stringify(file), { mode: 0o600 });
      renameSync(tmp, path);
      return true;
    } catch (err) {
      logger.warn(`[turn-history] could not save ${path}: ${String(err)}`);
      try {
        unlinkSync(tmp);
      } catch {
        /* nothing was written */
      }
      return false;
    }
  }

  /** Drop transcripts older than the resume horizon. Best-effort, once per folder per process. */
  private sweepExpired(): void {
    const cutoff = Date.now() - TRANSCRIPT_TTL_MS;
    let names: string[];
    try {
      names = readdirSync(this.dir);
    } catch {
      return;
    }
    for (const name of names) {
      if (!name.endsWith(".json") || !SESSION_ID_RE.test(name.slice(0, -5))) continue;
      const path = join(this.dir, name);
      try {
        if (statSync(path).mtimeMs < cutoff) unlinkSync(path);
      } catch {
        /* raced with another process, or already gone */
      }
    }
  }
}

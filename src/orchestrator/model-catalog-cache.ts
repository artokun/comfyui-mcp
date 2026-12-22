// Claude and both ChatGPT routes can gain models during a long-running session.
// Refresh only while selected. Other providers keep their existing explicit
// invalidation paths (settings changes, key rotation, etc.).
export const MODEL_REFRESH_MS = 5 * 60_000;

export function isChatGptBackend(backend: string): boolean {
  return backend === "codex" || backend === "chatgpt";
}

type Entry<T> = { result: Promise<T[]>; timer?: NodeJS.Timeout };

export class ModelCatalogCache<T> {
  private entries = new Map<string, Entry<T>>();

  constructor(
    private readonly probe: (backend: string, refreshing: boolean) => Promise<T[]>,
    private readonly connected: (backend: string) => string[],
    private readonly push: (tabId: string) => void,
  ) {}

  get(backend: string): Promise<T[]> {
    return this.entries.get(backend)?.result ?? this.load(backend);
  }

  // An authoritative live DSH update supersedes even a pending initial probe.
  replace(backend: string, rows: T[]): void {
    this.delete(backend);
    this.entries.set(backend, { result: Promise.resolve(rows) });
  }

  delete(backend: string): void {
    clearTimeout(this.entries.get(backend)?.timer);
    this.entries.delete(backend);
  }

  clear(): void {
    for (const backend of this.entries.keys()) this.delete(backend);
  }

  private load(backend: string, previous?: T[]): Promise<T[]> {
    const entry: Entry<T> = {
      result: this.probe(backend, !!previous).catch(() => previous).then((models) => {
        // A sign-in or settings change can invalidate an in-flight probe.
        const current = this.entries.get(backend);
        if (current !== entry) return current?.result ?? [];
        const rows = models?.length ? models : previous ?? [];
        if (!rows.length) this.delete(backend);
        else if (backend === "claude" || isChatGptBackend(backend)) {
          entry.timer = setTimeout(() => {
            if (!this.connected(backend).length) this.delete(backend);
            else void this.load(backend, rows);
          }, MODEL_REFRESH_MS);
          entry.timer.unref();
          // An unchanged frame would cause the panel to resend saved options.
          if (previous && JSON.stringify(previous) !== JSON.stringify(rows)) {
            for (const tab of this.connected(backend)) this.push(tab);
          }
        }
        return rows;
      }),
    };
    this.entries.set(backend, entry);
    return entry.result;
  }
}

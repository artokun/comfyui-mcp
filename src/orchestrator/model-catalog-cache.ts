// Claude and both ChatGPT routes can gain models during a long-running session.
// Refresh only while selected. Other providers keep their existing explicit
// invalidation paths (settings changes, key rotation, etc.).
export const MODEL_REFRESH_MS = 5 * 60_000;
/** A refresh that takes longer than this counts as failed. */
export const MODEL_REFRESH_TIMEOUT_MS = 60_000;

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

  private load(backend: string): Promise<T[]> {
    const entry: Entry<T> = {
      result: this.probe(backend, false).catch((): T[] => []).then((rows) => {
        // A sign-in or settings change can invalidate an in-flight probe.
        const current = this.entries.get(backend);
        if (current !== entry) return current?.result ?? [];
        if (rows.length) this.scheduleRefresh(backend, entry, rows);
        else this.delete(backend);
        return rows;
      }),
    };
    this.entries.set(backend, entry);
    return entry.result;
  }

  private scheduleRefresh(backend: string, entry: Entry<T>, rows: T[]): void {
    if (backend !== "claude" && !isChatGptBackend(backend)) return;
    entry.timer = setTimeout(() => {
      if (this.connected(backend).length) void this.refresh(backend, entry, rows);
      else this.delete(backend);
    }, MODEL_REFRESH_MS);
    entry.timer.unref();
  }

  // `entry.result` keeps the last good list until the probe answers, so a slow
  // refresh never delays a reconnect or a model switch.
  private async refresh(backend: string, entry: Entry<T>, previous: T[]): Promise<void> {
    const found = await this.probe(backend, true).catch((): T[] => []);
    if (this.entries.get(backend) !== entry) return;
    const rows = found.length ? found : previous;
    entry.result = Promise.resolve(rows);
    this.scheduleRefresh(backend, entry, rows);
    // An unchanged frame would cause the panel to resend saved options.
    if (JSON.stringify(previous) === JSON.stringify(rows)) return;
    for (const tab of this.connected(backend)) this.push(tab);
  }
}

// #3026. The downloader owns this store. No panel secrets, tool arguments or
// workflow directories participate. SQLite compare-and-swap is cross-process:
// two stdio clients must never both submit a single-use refresh token.
import Database from "better-sqlite3";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, lstatSync, mkdirSync, openSync } from "node:fs";
import { join } from "node:path";

export interface Grant {
  access: string;
  refresh?: string;
  expires: number;
}

export interface Snapshot {
  revision: number;
  pendingUntil: number;
  grant?: Grant;
}

function privatePath(path: string, type: "parent" | "directory" | "file"): void {
  const st = lstatSync(path);
  if (type === "file" ? !st.isFile() || st.nlink !== 1 : !st.isDirectory()) {
    throw new Error("Unsafe credential storage path.");
  }
  if (process.platform !== "win32" &&
      (st.uid !== process.getuid!() || (st.mode & (type === "parent" ? 0o022 : 0o077)))) {
    throw new Error("Unsafe credential storage permissions.");
  }
}

// Windows mode bits do not set ACLs. Use DPAPI CurrentUser, with the payload
// on stdin only. No fallback to clear text if the OS service is unavailable.
function dpapi(method: "Protect" | "Unprotect", bytes: Buffer): Promise<Buffer> {
  const script = [
    "$ErrorActionPreference='Stop'",
    "Add-Type -AssemblyName System.Security",
    "$data=[Convert]::FromBase64String([Console]::In.ReadToEnd())",
    "$bytes=[Security.Cryptography.ProtectedData]::" + method + "($data,$null,'CurrentUser')",
    "[Console]::Write([Convert]::ToBase64String($bytes))",
  ].join(";");
  const ps = join(process.env.SystemRoot!, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  return new Promise((resolve, reject) => {
    const fail = () => reject(new Error("Windows credential protection is unavailable."));
    const child = execFile(ps, ["-NoProfile", "-NonInteractive", "-Command", script],
      { windowsHide: true, timeout: 10_000, maxBuffer: 128 * 1024 },
      (err, out) => {
        if (err || !out.trim()) return fail();
        resolve(Buffer.from(out.trim(), "base64"));
      });
    child.stdin!.on("error", fail);
    child.stdin!.end(bytes.toString("base64"));
  });
}

export class DownloadGrantStore {
  private db: Database.Database;

  constructor(home: string, client: string, instance: string) {
    const parent = join(home, ".comfyui-mcp");
    const dir = join(parent, "civitai-downloader");
    mkdirSync(parent, { recursive: true, mode: 0o700 });
    privatePath(parent, "parent");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    privatePath(dir, "directory");
    const key = createHash("sha256").update(JSON.stringify([client, instance])).digest("hex");
    const file = join(dir, key + ".db");
    try {
      closeSync(openSync(file, "wx", 0o600));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
    privatePath(file, "file");
    this.db = new Database(file, { fileMustExist: true });
    try {
      this.db.pragma("secure_delete = ON");
      this.db.exec(`CREATE TABLE IF NOT EXISTS session (
        id INTEGER PRIMARY KEY CHECK (id = 1), revision INTEGER, pendingUntil INTEGER, payload BLOB
      );
      INSERT OR IGNORE INTO session VALUES (1, 0, 0, NULL)`);
    } catch (err) {
      this.close();
      throw err;
    }
  }

  async read(): Promise<Snapshot> {
    const { revision, pendingUntil, payload } = this.db.prepare("SELECT * FROM session WHERE id=1").get() as {
      revision: number; pendingUntil: number; payload: Buffer | null;
    };
    if (!payload) return { revision, pendingUntil };
    const plain = process.platform === "win32" ? await dpapi("Unprotect", payload) : payload;
    return { revision, pendingUntil, grant: JSON.parse(plain.toString("utf8")) };
  }

  // One committed update, no transaction held while waiting for the browser
  // or network. A late response cannot overwrite a newer login or logout.
  async replace(revision: number, grant?: Grant, pendingUntil = 0): Promise<boolean> {
    let payload: Buffer | null = null;
    if (grant) {
      const bytes = Buffer.from(JSON.stringify(grant));
      payload = process.platform === "win32" ? await dpapi("Protect", bytes) : bytes;
    }
    const result = this.db.prepare(
      "UPDATE session SET revision=revision+1, pendingUntil=?, payload=? WHERE id=1 AND revision=?",
    ).run(pendingUntil, payload, revision);
    return result.changes === 1;
  }

  close(): void {
    this.db.close();
  }
}

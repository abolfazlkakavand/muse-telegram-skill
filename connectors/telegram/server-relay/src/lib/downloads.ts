// Browser download registry: GUID-named files, caps, TTL prune.
// Pure logic (fs injected by caller for tests); server.js owns CDP wiring.
import fs from "node:fs";
import path from "node:path";

export type DownloadState = "inProgress" | "completed" | "canceled";

export interface DownloadRecord {
  guid: string;
  name: string;
  state: DownloadState;
  received: number;
  total: number;
  startedAt: number;
  updatedAt: number;
  filePath: string | null;
  completedAt?: number;
}

export type DownloadListItem = Omit<DownloadRecord, "filePath">;

export interface DownloadsOptions {
  dir?: string;
  maxBytes?: number;
  maxTotal?: number;
  ttlMs?: number;
}

export interface Downloads {
  dir: string | undefined;
  maxBytes: number;
  willBegin(guid: string, suggestedFilename: unknown,
            now?: number): DownloadRecord;
  progress(guid: string, received: number, total: number, state: string,
           filePath?: string | null, now?: number): DownloadRecord;
  overCap(guid: string): boolean;
  list(): DownloadListItem[];
  get(guid: string): DownloadRecord | null;
  remove(guid: string): boolean;
  prune(now?: number): number;
}

export function sanitizeName(name: unknown): string {
  const base = (String(name || "file").split(/[\\/]/).pop() ?? "")
    .replace(/[\x00-\x1f\x7f"]/g, "").trim();
  return (base || "file").slice(0, 120);
}

export function createDownloads(opts: DownloadsOptions = {}): Downloads {
  const dir = opts.dir;
  const maxBytes = opts.maxBytes ?? 2000 * 1000 * 1000;
  const maxTotal = opts.maxTotal ?? 4 * 1000 * 1000 * 1000;
  const ttlMs = opts.ttlMs ?? 24 * 3600 * 1000;
  const items = new Map<string, DownloadRecord>(); // guid -> record

  function contained(p: string | null | undefined): boolean {
    if (!dir || !p) return false;
    const real = path.resolve(p);
    return real.startsWith(path.resolve(dir) + path.sep);
  }
  return {
    dir, maxBytes,
    willBegin(guid: string, suggestedFilename: unknown,
              now: number = Date.now()): DownloadRecord {
      const record: DownloadRecord = {
        guid, name: sanitizeName(suggestedFilename),
        state: "inProgress", received: 0, total: 0,
        startedAt: now, updatedAt: now, filePath: null };
      items.set(guid, record);
      return record;
    },
    progress(guid: string, received: number, total: number, state: string,
             filePath?: string | null,
             now: number = Date.now()): DownloadRecord {
      const it = items.get(guid) || this.willBegin(guid, "file", now);
      it.received = received; it.total = total; it.updatedAt = now;
      if (filePath && contained(filePath)) it.filePath = path.resolve(filePath);
      if (state === "completed") { it.state = "completed"; it.completedAt = now; }
      if (state === "canceled") { it.state = "canceled"; this.remove(guid); }
      return it;
    },
    overCap(guid: string): boolean {
      const it = items.get(guid);
      if (!it) return false;
      const total = [...items.values()].reduce((a, i) => a + (i.received || 0), 0);
      return it.received > maxBytes || total > maxTotal;
    },
    list(): DownloadListItem[] {
      return [...items.values()].map(({ filePath, ...rest }) => rest);
    },
    get(guid: string): DownloadRecord | null {
      return items.get(guid) || null;
    },
    remove(guid: string): boolean {
      const it = items.get(guid);
      if (it?.filePath && contained(it.filePath)) {
        try { fs.unlinkSync(it.filePath); } catch {}
      }
      items.delete(guid);
      return !!it;
    },
    prune(now: number = Date.now()): number {
      let removed = 0;
      for (const it of [...items.values()]) {
        if (it.state !== "inProgress" && now - it.updatedAt > ttlMs) {
          this.remove(it.guid); removed++;
        }
      }
      // Orphan files in the spool dir older than TTL.
      if (dir && fs.existsSync(dir)) {
        for (const name of fs.readdirSync(dir)) {
          const p = path.join(dir, name);
          try {
            const st = fs.statSync(p);
            if (st.isFile() && now - st.mtimeMs > ttlMs &&
                ![...items.values()].some((i) => i.filePath === p)) {
              fs.unlinkSync(p); removed++;
            }
          } catch {}
        }
      }
      return removed;
    },
  };
}

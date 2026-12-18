// GENERATED from TypeScript source in src/ by scripts/build-ts.mjs — do not edit.
// Browser download registry: GUID-named files, caps, TTL prune.
// Pure logic (fs injected by caller for tests); server.js owns CDP wiring.
import fs from "node:fs";
import path from "node:path";
export function sanitizeName(name) {
    const base = (String(name || "file").split(/[\\/]/).pop() ?? "")
        .replace(/[\x00-\x1f\x7f"]/g, "").trim();
    return (base || "file").slice(0, 120);
}
export function createDownloads(opts = {}) {
    const dir = opts.dir;
    const maxBytes = opts.maxBytes ?? 2000 * 1000 * 1000;
    const maxTotal = opts.maxTotal ?? 4 * 1000 * 1000 * 1000;
    const ttlMs = opts.ttlMs ?? 24 * 3600 * 1000;
    const items = new Map(); // guid -> record
    function contained(p) {
        if (!dir || !p)
            return false;
        const real = path.resolve(p);
        return real.startsWith(path.resolve(dir) + path.sep);
    }
    return {
        dir, maxBytes,
        willBegin(guid, suggestedFilename, now = Date.now()) {
            const record = {
                guid, name: sanitizeName(suggestedFilename),
                state: "inProgress", received: 0, total: 0,
                startedAt: now, updatedAt: now, filePath: null
            };
            items.set(guid, record);
            return record;
        },
        progress(guid, received, total, state, filePath, now = Date.now()) {
            const it = items.get(guid) || this.willBegin(guid, "file", now);
            it.received = received;
            it.total = total;
            it.updatedAt = now;
            if (filePath && contained(filePath))
                it.filePath = path.resolve(filePath);
            if (state === "completed") {
                it.state = "completed";
                it.completedAt = now;
            }
            if (state === "canceled") {
                it.state = "canceled";
                this.remove(guid);
            }
            return it;
        },
        overCap(guid) {
            const it = items.get(guid);
            if (!it)
                return false;
            const total = [...items.values()].reduce((a, i) => a + (i.received || 0), 0);
            return it.received > maxBytes || total > maxTotal;
        },
        list() {
            return [...items.values()].map(({ filePath, ...rest }) => rest);
        },
        get(guid) {
            return items.get(guid) || null;
        },
        remove(guid) {
            const it = items.get(guid);
            if (it?.filePath && contained(it.filePath)) {
                try {
                    fs.unlinkSync(it.filePath);
                }
                catch { }
            }
            items.delete(guid);
            return !!it;
        },
        prune(now = Date.now()) {
            let removed = 0;
            for (const it of [...items.values()]) {
                if (it.state !== "inProgress" && now - it.updatedAt > ttlMs) {
                    this.remove(it.guid);
                    removed++;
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
                            fs.unlinkSync(p);
                            removed++;
                        }
                    }
                    catch { }
                }
            }
            return removed;
        },
    };
}

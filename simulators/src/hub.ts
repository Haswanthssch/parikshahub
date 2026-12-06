import { createHash } from "node:crypto";
import { encodeSheet, express, signSession } from "@ph/shared";

// The hub is a machine client: it holds a service credential (here a hub session signed with the shared secret).
const hubAuth = () => ({ authorization: `Bearer ${signSession({ sub: "hub-sim", role: "hub" })}` });
import { z } from "zod";

/**
 * Scanning hub simulator: generates answer sheets from a seed and uploads them to the scan
 * service like a district hub on a poor network. Switches: breakAfter (connection drops after N
 * sheets), force (re-send every sheet = the same batch uploaded twice), unreadableEvery (a smudged
 * mark a machine cannot read), corruptEvery (a damaged image file).
 */
export const QUESTIONS = 150;

export function rng(seed: string) {
  let h = createHash("sha256").update(seed).digest().readUInt32LE(0) || 1;
  return () => { h ^= h << 13; h >>>= 0; h ^= h >>> 17; h ^= h << 5; h >>>= 0; return h / 2 ** 32; };
}

export function generateSheets(o: { hubId: string; batchId: string; shift: number; sheets: number; seed: number;
  candidateIds?: string[]; unreadableEvery?: number; corruptEvery?: number }) {
  const r = rng(`${o.seed}|${o.hubId}|${o.batchId}`);
  return Array.from({ length: o.sheets }, (_, i) => {
    const sheetId = `${o.hubId}.${o.batchId}.${String(i).padStart(5, "0")}`;
    const candidateId = o.candidateIds?.[i] ?? createHash("sha256").update(`cand|${sheetId}`).digest("hex").replace(/^(.{8})(.{4}).(.{3}).(.{3})(.{12}).*$/, "$1-$2-4$3-8$4-$5");
    const marks = Array.from({ length: QUESTIONS }, () => {
      const x = r();
      return x < 0.1 ? "" : x < 0.13 ? "AB" : "ABCD"[Math.floor(r() * 4)]!;
    });
    if (o.unreadableEvery && i % o.unreadableEvery === 0) marks[Math.floor(r() * QUESTIONS)] = "?";
    let bytes = encodeSheet({ sheetId, candidateId, shift: o.shift, marks });
    if (o.corruptEvery && i % o.corruptEvery === 0) { bytes = Buffer.from(bytes); const m = bytes.length >> 1; bytes[m] = bytes[m]! ^ 0xff; }
    return { sheetId, bytes, sha256: createHash("sha256").update(bytes).digest("hex") };
  });
}

const Upload = z.object({
  exam: z.string().optional(), hubId: z.string().min(1), batchId: z.string().min(1), shift: z.number().int().min(1).max(3),
  sheets: z.number().int().min(1).max(5_000), seed: z.number().int(),
  candidateIds: z.array(z.uuid()).optional(), breakAfter: z.number().int().min(0).optional(), force: z.boolean().optional(),
  unreadableEvery: z.number().int().min(1).optional(), corruptEvery: z.number().int().min(1).optional(),
});

export function createHubSim(o: { scanUrl: string }) {
  const app = express();
  app.use(express.json({ limit: "5mb" }));
  app.get("/health", (_req, res) => void res.json({ ok: true }));
  app.post("/hub/upload", async (req, res) => {
    const p = Upload.parse(req.body);
    const list = generateSheets(p);
    const base = `${o.scanUrl}/hub/batches/${encodeURIComponent(p.batchId)}`;
    const decl = await fetch(base, { method: "PUT", headers: { "content-type": "application/json", ...hubAuth() },
      body: JSON.stringify({ exam: p.exam, hubId: p.hubId, shift: p.shift, sheets: list.map(({ sheetId, sha256 }) => ({ sheetId, sha256 })) }) });
    if (!decl.ok) return void res.status(502).json({ error: `declare failed: ${decl.status} ${await decl.text()}` });
    const missing = new Set(((await decl.json()) as { missing: string[] }).missing);
    const todo = p.force ? list : list.filter((s) => missing.has(s.sheetId));
    const limit = p.breakAfter ?? Infinity;
    let uploaded = 0, duplicates = 0, started = 0;
    const errors: string[] = [];
    const worker = async () => {
      for (;;) {
        if (started >= Math.min(limit, todo.length)) return;
        const s = todo[started++]!;
        const r = await fetch(`${base}/sheets/${encodeURIComponent(s.sheetId)}`, {
          method: "PUT", headers: { "content-type": "image/png", "x-content-sha256": s.sha256, ...hubAuth() }, body: new Uint8Array(s.bytes) })
          .catch((err: unknown) => ({ status: 0, err }));
        if (r.status === 201) uploaded++;
        else if (r.status === 200) duplicates++;
        else errors.push(`${s.sheetId}: ${r.status}`);
      }
    };
    await Promise.all(Array.from({ length: 8 }, worker));
    res.json({ declared: list.length, uploaded, duplicates, errors, stoppedEarly: limit < todo.length });
  });
  return app;
}

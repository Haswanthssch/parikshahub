/**
 * Deterministic demo data: 450 centres in 30 districts and N applicants, generated from a seed and
 * loaded through the admin API (so fee settlement runs through the real event pipeline).
 *   node --import tsx tools/seed.ts --applicants 200000 --seed 1 [--registration http://localhost:4001]
 */
import { parseArgs } from "node:util";

const { values } = parseArgs({
  options: {
    applicants: { type: "string", default: "10000" },
    centres: { type: "string", default: "450" },
    seed: { type: "string", default: "1" },
    registration: { type: "string", default: process.env.REGISTRATION_URL ?? "http://localhost:4001" },
    "waiver-rate": { type: "string", default: "1" },
  },
});
const N = Number(values.applicants);
const REG = values.registration!;
let state = Number(values.seed) >>> 0 || 1;
const rnd = () => ((state = (Math.imul(state, 1103515245) + 12345) >>> 0) / 2 ** 32);
// Deterministic UUID-shaped ids from the seed, so a re-seed is idempotent.
const uuid = () => {
  const h = Array.from({ length: 32 }, () => Math.floor(rnd() * 16).toString(16)).join("");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
};

// Staff routes need a session (A1): log in once as the demo admin.
const login = await fetch(`${REG}/auth/staff`, { method: "POST", headers: { "content-type": "application/json" },
  body: JSON.stringify({ username: "admin", password: process.env.STAFF_PASSWORD ?? "demo-pass" }) });
if (!login.ok) throw new Error(`admin login → ${login.status}`);
const cookie = login.headers.get("set-cookie")!.split(";")[0]!;

async function call(method: string, path: string, body: unknown) {
  const r = await fetch(REG + path, { method, headers: { "content-type": "application/json", cookie }, body: JSON.stringify(body) });
  if (!r.ok) throw new Error(`${method} ${path} → ${r.status} ${await r.text()}`);
  return r.json();
}

const centres = Array.from({ length: Number(values.centres) }, (_, i) => {
  const seats = 200 + Math.floor(rnd() * 1001);
  return { code: `C${String(i + 1).padStart(3, "0")}`, district: (i % 30) + 1, seatsPerShift: seats, groundSeatsPerShift: Math.floor(seats * 0.2), scribeSlotsPerShift: 5 };
});
await call("PUT", "/admin/centres", { centres });
const before = (await (await fetch(`${REG}/admin/stats`, { headers: { cookie } })).json()) as { settled: number };
let expectSettled = 0;

const t0 = Date.now();
const BATCH = 2000;
for (let i = 0; i < N; i += BATCH) {
  const applicants = Array.from({ length: Math.min(BATCH, N - i) }, (_, j) => {
    const d1 = 1 + Math.floor(rnd() * 30);
    let d2 = 1 + Math.floor(rnd() * 30); if (d2 === d1) d2 = (d1 % 30) + 1;
    let d3 = 1 + Math.floor(rnd() * 30); while (d3 === d1 || d3 === d2) d3 = (d3 % 30) + 1;
    return {
      // Unique per (seed, index): candidates are unique by mobile.
      id: uuid(), fullName: `Candidate ${i + j + 1}`, mobile: `${6 + (Number(values.seed) % 4)}${String(i + j).padStart(9, "0")}`, dob: `${1985 + Math.floor(rnd() * 20)}-${String(1 + Math.floor(rnd() * 12)).padStart(2, "0")}-${String(1 + Math.floor(rnd() * 28)).padStart(2, "0")}`,
      appliedAt: new Date(Date.UTC(2026, 8, 1) + (i + j) * 2000).toISOString(),
      districtPrefs: [d1, d2, d3], needsGroundFloor: rnd() < 0.01, needsScribe: rnd() < 0.002,
      feeWaiver: rnd() < Number(values["waiver-rate"]),
    };
  });
  const r = (await call("POST", "/admin/applications/bulk", { applicants })) as { inserted: number };
  // Only newly inserted, waived applicants settle without a payment.
  if (r.inserted === applicants.length) expectSettled += applicants.filter((a) => a.feeWaiver).length;
  if ((i / BATCH) % 25 === 0) console.log(`seeded ${i + applicants.length}/${N} (${Math.round((i + applicants.length) / ((Date.now() - t0) / 1000))}/s)`);
}
console.log(`seeded ${N} applicants in ${((Date.now() - t0) / 1000).toFixed(1)} s; waiting for fee settlement...`);
for (;;) {
  const s = (await (await fetch(`${REG}/admin/stats`, { headers: { cookie } })).json()) as { applications: number; settled: number };
  const done = s.settled - before.settled;
  console.log(`settled ${done}/${expectSettled} new waived applicants`);
  if (done >= expectSettled) break;
  await new Promise((r) => setTimeout(r, 5000));
}
console.log(`all settled after ${((Date.now() - t0) / 1000).toFixed(1)} s`);

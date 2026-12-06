// Result lookups under rising load (L1). Each step is a fixed arrival rate for 20 s; the summary shows
// p95 and the failure rate per step, so the step where it starts to struggle is visible.
//   docker compose --profile tools run --rm k6   (EXAM=<exam> REV=<revision> to pick the data)
import http from "k6/http";
import { check } from "k6";

const RESULTS = __ENV.RESULTS_URL || "http://results-api:4006";
const REG = __ENV.REGISTRATION_URL || "http://registration-api:4001";
const EXAM = __ENV.EXAM || "s12-seed21-run1", REV = __ENV.REV || "1";
const STEPS = (__ENV.STEPS || "250,500,1000,2000,4000").split(",").map(Number);
const STEP_S = 20;

export const options = {
  scenarios: Object.fromEntries(STEPS.map((rate, i) => [`r${rate}`, {
    executor: "constant-arrival-rate", rate, timeUnit: "1s", duration: `${STEP_S}s`, startTime: `${i * STEP_S}s`,
    preAllocatedVUs: Math.min(rate, 500), maxVUs: 1000,
  }])),
  thresholds: Object.fromEntries(STEPS.flatMap((rate) => [
    [`http_req_duration{scenario:r${rate}}`, ["p(95)<500"]],
    [`http_req_failed{scenario:r${rate}}`, ["rate<0.01"]],
  ])),
  summaryTrendStats: ["p(50)", "p(95)", "p(99)", "max"],
};

export function setup() {
  // Staff session (admin may read any candidate) so one login drives every lookup; candidates would each hold their own.
  const login = http.post(`${REG}/auth/staff`, JSON.stringify({ username: "admin", password: __ENV.STAFF_PASSWORD || "demo-pass" }),
    { headers: { "content-type": "application/json" } });
  const cookie = `ph_session=${login.cookies.ph_session[0].value}`;
  const ids = http.get(`${RESULTS}/internal/results/${EXAM}/revisions/${REV}/candidates?limit=10000`).json("candidateIds");
  if (!ids || !ids.length) throw new Error(`no candidates for ${EXAM} r${REV}`);
  return { cookie, ids };
}

export default function (d) {
  const id = d.ids[Math.floor(Math.random() * d.ids.length)];
  const r = http.get(`${RESULTS}/results/${EXAM}/candidates/${id}`, { headers: { cookie: d.cookie }, tags: { name: "lookup" } });
  check(r, { "published result": (x) => x.status === 200 });
}

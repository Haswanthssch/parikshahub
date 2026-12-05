import { bootPayment } from "./deps.js";
import { reconcileOnce, sweepRefunds } from "./payments.js";

/**
 * Reconciler worker: asks the gateway about attempts that have been "initiated" for too long
 * (callback lost, delayed, or the gateway timed out on create). Safe to run several copies:
 * every result goes through applySignal, which locks and is idempotent.
 */
const { svc, deps } = await bootPayment("payment-reconciler", 4012);
const intervalMs = Number(process.env.RECONCILE_INTERVAL_MS ?? 2000);
const staleAfterMs = Number(process.env.STALE_AFTER_MS ?? 30_000);
const refundResendAfterMs = Number(process.env.REFUND_RESEND_AFTER_MS ?? 600_000);
let stopping = false;

async function tick() {
  if (stopping) return;
  try {
    const n = await reconcileOnce(deps, staleAfterMs);
    if (n) svc.log.info({ checked: n }, "reconcile tick");
    await sweepRefunds(deps, refundResendAfterMs);
  } catch (err) {
    svc.log.error({ err }, "reconcile tick failed");
  }
  setTimeout(tick, intervalMs);
}
process.once("SIGTERM", () => { stopping = true; });
svc.listen();
void tick();

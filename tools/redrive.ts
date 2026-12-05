/**
 * Move dead-lettered messages back to their queue once the cause is fixed.
 *   node --import tsx tools/redrive.ts payment.application-submitted [more queues...]
 */
import { redriveDlq } from "@ph/shared";

const url = process.env.AMQP_URL ?? "amqp://ph:ph@localhost:5672";
const queues = process.argv.slice(2);
if (!queues.length) { console.error("usage: redrive.ts <queue> [queue...]"); process.exit(2); }
for (const q of queues) console.log(`${q}: redrove ${await redriveDlq(url, q)} message(s)`);

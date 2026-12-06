import { HttpError } from "@ph/shared";
import { z } from "zod";
import { bootNotification } from "./deps.js";
import { applyReceipt, campaignStats, CHANNELS, createCampaign } from "./notify.js";

/** Notification API: start a campaign (staff), vendor delivery receipts, campaign progress. */
const { svc, deps } = await bootNotification("notification", Number(process.env.PORT ?? 4007));
const Key = z.string().regex(/^[\w.:-]{1,80}$/);

// Staff only (admin, via the auth gate). Results starts campaigns through `result.published`; this is the manual path.
svc.app.post("/admin/notifications/campaigns", async (req, res) => {
  const b = z.object({
    key: Key, exam: z.string().regex(/^[\w.-]{1,40}$/), revision: z.number().int().min(1),
    candidateIds: z.array(z.string().min(1).max(64)).min(1).max(100_000).optional(),
    publishAt: z.iso.datetime({ offset: true }).optional(),
  }).parse(req.body);
  const created = await svc.db.transaction((tx) => createCampaign(tx, deps, {
    ...b, publishAt: b.publishAt ? new Date(b.publishAt) : svc.clock.now(),
  }));
  res.status(created ? 201 : 200).json(await campaignStats(svc.db, b.key));
});

svc.app.get("/admin/notifications/campaigns/:key", async (req, res) => {
  const s = await campaignStats(svc.db, Key.parse(req.params.key));
  if (!s) throw new HttpError(404, "no such campaign");
  res.json(s);
});

// Vendors call this; a real deployment would verify the vendor's signature here.
svc.app.post("/vendor/receipts/:channel", async (req, res) => {
  const channel = z.enum(CHANNELS).parse(req.params.channel);
  const b = z.object({ id: z.uuid(), status: z.literal("delivered") }).parse(req.body);
  res.json({ applied: await applyReceipt(deps, channel, b.id) });
});

svc.listen();

import { fileURLToPath } from "node:url";
import { bootService } from "@ph/shared";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { startConsumers } from "./consumers.js";
import { feeAccounts } from "./schema.js";

const svc = await bootService({
  name: "payment",
  database: "payment",
  migrationsFolder: fileURLToPath(new URL("../drizzle", import.meta.url)),
  port: Number(process.env.PORT ?? 4002),
});
const { app, db, broker } = svc;

await startConsumers(broker, db);

app.get("/fees/:applicantId", async (req, res) => {
  const id = z.uuid().safeParse(req.params.applicantId);
  if (!id.success) return void res.status(400).json({ error: "invalid applicant id" });
  const [row] = await db.select().from(feeAccounts).where(eq(feeAccounts.applicantId, id.data));
  if (!row) return void res.status(404).json({ error: "not found" });
  res.json(row);
});

svc.listen();

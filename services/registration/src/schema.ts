import { boolean, date, pgTable, smallint, text, timestamp, uuid } from "drizzle-orm/pg-core";

export { inbox, outbox } from "@ph/shared/tables";

export const applications = pgTable("applications", {
  id: uuid("id").primaryKey().defaultRandom(),
  idempotencyKey: text("idempotency_key").notNull().unique(),
  fullName: text("full_name").notNull(),
  dob: date("dob").notNull(),
  appliedAt: timestamp("applied_at", { withTimezone: true }).notNull(),
  districtPrefs: smallint("district_prefs").array().notNull(),
  needsGroundFloor: boolean("needs_ground_floor").notNull(),
  needsScribe: boolean("needs_scribe").notNull(),
  feeWaiver: boolean("fee_waiver").notNull(),
});

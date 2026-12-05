import { sql } from "drizzle-orm";
import { bigint, boolean, check, date, index, integer, pgSequence, pgTable, primaryKey, smallint, text, timestamp, uuid } from "drizzle-orm/pg-core";

export { inbox, outbox } from "@ph/shared/tables";

export const applications = pgTable("applications", {
  id: uuid("id").primaryKey().defaultRandom(),
  idempotencyKey: text("idempotency_key").notNull().unique(),
  fullName: text("full_name").notNull(),
  /** Identifies the candidate: one application per mobile number (unique index). */
  mobile: text("mobile").notNull().unique(),
  /** 0 = no photo yet. Each upload is a new object photos/<id>/v<n>; the version travels in events. */
  photoVersion: integer("photo_version").notNull().default(0),
  photoKey: text("photo_key"),
  dob: date("dob").notNull(),
  appliedAt: timestamp("applied_at", { withTimezone: true }).notNull(),
  districtPrefs: smallint("district_prefs").array().notNull(),
  needsGroundFloor: boolean("needs_ground_floor").notNull(),
  needsScribe: boolean("needs_scribe").notNull(),
  feeWaiver: boolean("fee_waiver").notNull(),
  /** Set when payment announces fee.settled (paid or waived). Only settled applicants get a seat. */
  feeSettled: boolean("fee_settled").notNull().default(false),
  /** Order of settlement (fee_settled_seq): lets an auditor tell who was settled before a run was requested. */
  feeSettledSeq: bigint("fee_settled_seq", { mode: "number" }),
}, (t) => [index("applications_settled").on(t.feeSettled)]);

export const centres = pgTable(
  "centres",
  {
    code: text("code").primaryKey(),
    district: smallint("district").notNull(),
    seatsPerShift: integer("seats_per_shift").notNull(),
    groundSeatsPerShift: integer("ground_seats_per_shift").notNull(),
    scribeSlotsPerShift: integer("scribe_slots_per_shift").notNull(),
    status: text("status").notNull().default("active"),
  },
  (t) => [
    check("centre_status_valid", sql`${t.status} in ('active', 'cancelled')`),
    check("centre_ground_within_seats", sql`${t.groundSeatsPerShift} between 0 and ${t.seatsPerShift}`),
    check("centre_scribe_non_negative", sql`${t.scribeSlotsPerShift} >= 0`),
  ],
);

/** Completion order of runs. Independent of the (settable) clock, so "latest run" can never go backwards. */
export const allocationCompletionSeq = pgSequence("allocation_completion_seq");
export const feeSettledSeq = pgSequence("fee_settled_seq");

/** One allocation computation. Rows are immutable once completed; the latest completed run is current. */
export const allocationRuns = pgTable(
  "allocation_runs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    status: text("status").notNull(),
    inputHash: text("input_hash"),
    outputHash: text("output_hash"),
    allocated: integer("allocated"),
    unallocated: integer("unallocated"),
    outsidePreference: integer("outside_preference"),
    requestedAt: timestamp("requested_at", { withTimezone: true }).notNull(),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    error: text("error"),
    /** Deliveries started. Counted before any work, so crash loops (e.g. OOM) also end. */
    attempts: integer("attempts").notNull().default(0),
    completionSeq: bigint("completion_seq", { mode: "number" }),
    /** fee_settled_seq when the run was requested: everyone settled up to here must be in its input. */
    settledSeqAtRequest: bigint("settled_seq_at_request", { mode: "number" }),
  },
  (t) => [check("run_status_valid", sql`${t.status} in ('requested', 'completed', 'failed')`)],
);

/** Exactly one seat per applicant per run (primary key). */
/** Applicants a run could not seat anywhere: flagged for manual action, never silently dropped. */
export const unallocated = pgTable("unallocated", {
  runId: uuid("run_id").notNull(),
  applicantId: uuid("applicant_id").notNull(),
  reason: text("reason").notNull(),
}, (t) => [primaryKey({ columns: [t.runId, t.applicantId] })]);

export const allocations = pgTable(
  "allocations",
  {
    runId: uuid("run_id").notNull(),
    applicantId: uuid("applicant_id").notNull(),
    centreCode: text("centre_code").notNull(),
    shift: smallint("shift").notNull(),
    seatType: text("seat_type").notNull(),
    outsidePreference: boolean("outside_preference").notNull(),
  },
  (t) => [primaryKey({ columns: [t.runId, t.applicantId] }), index("allocations_by_centre").on(t.runId, t.centreCode, t.shift)],
);

/** Per (run, centre, shift) usage. The CHECKs make an overfilled seat plan impossible to commit (invariant 2). */
export const seatUsage = pgTable(
  "seat_usage",
  {
    runId: uuid("run_id").notNull(),
    centreCode: text("centre_code").notNull(),
    shift: smallint("shift").notNull(),
    used: integer("used").notNull(),
    capacity: integer("capacity").notNull(),
    groundUsed: integer("ground_used").notNull(),
    groundCapacity: integer("ground_capacity").notNull(),
    scribeUsed: integer("scribe_used").notNull(),
    scribeCapacity: integer("scribe_capacity").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.runId, t.centreCode, t.shift] }),
    check("seat_usage_within_capacity", sql`${t.used} <= ${t.capacity}`),
    check("seat_usage_ground_within_capacity", sql`${t.groundUsed} <= ${t.groundCapacity}`),
    check("seat_usage_scribe_within_capacity", sql`${t.scribeUsed} <= ${t.scribeCapacity}`),
  ],
);

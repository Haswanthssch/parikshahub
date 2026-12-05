CREATE TABLE "allocation_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"status" text NOT NULL,
	"input_hash" text,
	"output_hash" text,
	"allocated" integer,
	"unallocated" integer,
	"outside_preference" integer,
	"requested_at" timestamp with time zone NOT NULL,
	"completed_at" timestamp with time zone,
	"error" text,
	CONSTRAINT "run_status_valid" CHECK ("allocation_runs"."status" in ('requested', 'completed', 'failed'))
);
--> statement-breakpoint
CREATE TABLE "allocations" (
	"run_id" uuid NOT NULL,
	"applicant_id" uuid NOT NULL,
	"centre_code" text NOT NULL,
	"shift" smallint NOT NULL,
	"seat_type" text NOT NULL,
	"outside_preference" boolean NOT NULL,
	CONSTRAINT "allocations_run_id_applicant_id_pk" PRIMARY KEY("run_id","applicant_id")
);
--> statement-breakpoint
CREATE TABLE "centres" (
	"code" text PRIMARY KEY NOT NULL,
	"district" smallint NOT NULL,
	"seats_per_shift" integer NOT NULL,
	"ground_seats_per_shift" integer NOT NULL,
	"scribe_slots_per_shift" integer NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	CONSTRAINT "centre_status_valid" CHECK ("centres"."status" in ('active', 'cancelled')),
	CONSTRAINT "centre_ground_within_seats" CHECK ("centres"."ground_seats_per_shift" between 0 and "centres"."seats_per_shift"),
	CONSTRAINT "centre_scribe_non_negative" CHECK ("centres"."scribe_slots_per_shift" >= 0)
);
--> statement-breakpoint
CREATE TABLE "seat_usage" (
	"run_id" uuid NOT NULL,
	"centre_code" text NOT NULL,
	"shift" smallint NOT NULL,
	"used" integer NOT NULL,
	"capacity" integer NOT NULL,
	"ground_used" integer NOT NULL,
	"ground_capacity" integer NOT NULL,
	"scribe_used" integer NOT NULL,
	"scribe_capacity" integer NOT NULL,
	CONSTRAINT "seat_usage_run_id_centre_code_shift_pk" PRIMARY KEY("run_id","centre_code","shift"),
	CONSTRAINT "seat_usage_within_capacity" CHECK ("seat_usage"."used" <= "seat_usage"."capacity"),
	CONSTRAINT "seat_usage_ground_within_capacity" CHECK ("seat_usage"."ground_used" <= "seat_usage"."ground_capacity"),
	CONSTRAINT "seat_usage_scribe_within_capacity" CHECK ("seat_usage"."scribe_used" <= "seat_usage"."scribe_capacity")
);
--> statement-breakpoint
CREATE INDEX "allocations_by_centre" ON "allocations" USING btree ("run_id","centre_code","shift");--> statement-breakpoint
CREATE INDEX "applications_settled" ON "applications" USING btree ("fee_settled");
CREATE TABLE "payment_attempts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"applicant_id" uuid NOT NULL,
	"purpose" text NOT NULL,
	"amount_paise" integer NOT NULL,
	"status" text NOT NULL,
	"gateway_txn_id" text,
	"created_at" timestamp with time zone NOT NULL,
	"updated_at" timestamp with time zone NOT NULL,
	CONSTRAINT "attempt_status_valid" CHECK ("payment_attempts"."status" in ('initiated', 'succeeded', 'failed', 'duplicate_refunding'))
);
--> statement-breakpoint
CREATE TABLE "refunds" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"attempt_id" uuid NOT NULL,
	"amount_paise" integer NOT NULL,
	"status" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"completed_at" timestamp with time zone,
	CONSTRAINT "refunds_attempt_id_unique" UNIQUE("attempt_id"),
	CONSTRAINT "refund_status_valid" CHECK ("refunds"."status" in ('requested', 'refunded'))
);
--> statement-breakpoint
ALTER TABLE "fee_accounts" DROP CONSTRAINT "fee_status_valid";--> statement-breakpoint
CREATE UNIQUE INDEX "one_open_attempt" ON "payment_attempts" USING btree ("applicant_id","purpose") WHERE status = 'initiated';--> statement-breakpoint
CREATE UNIQUE INDEX "one_successful_attempt" ON "payment_attempts" USING btree ("applicant_id","purpose") WHERE status = 'succeeded';--> statement-breakpoint
CREATE INDEX "attempts_initiated_by_age" ON "payment_attempts" USING btree ("updated_at") WHERE status = 'initiated';--> statement-breakpoint
ALTER TABLE "fee_accounts" ADD CONSTRAINT "fee_status_valid" CHECK ("fee_accounts"."status" in ('awaiting_payment', 'waived', 'paid'));
CREATE SEQUENCE "public"."fee_settled_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1;--> statement-breakpoint
ALTER TABLE "allocation_runs" ADD COLUMN "settled_seq_at_request" bigint;--> statement-breakpoint
ALTER TABLE "applications" ADD COLUMN "fee_settled_seq" bigint;
ALTER TABLE "fee_accounts" ADD COLUMN "purpose" text DEFAULT 'exam_fee' NOT NULL;--> statement-breakpoint
ALTER TABLE "refunds" ADD COLUMN "reason" text DEFAULT 'duplicate_charge' NOT NULL;
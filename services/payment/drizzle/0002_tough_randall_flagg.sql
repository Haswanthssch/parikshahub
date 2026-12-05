ALTER TABLE "payment_attempts" ADD COLUMN "gateway_closed" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "refunds" ADD COLUMN "last_published_at" timestamp with time zone;
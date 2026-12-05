ALTER TABLE "applications" ADD COLUMN "mobile" text NOT NULL;--> statement-breakpoint
ALTER TABLE "applications" ADD CONSTRAINT "applications_mobile_unique" UNIQUE("mobile");
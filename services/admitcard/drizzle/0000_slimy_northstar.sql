CREATE TABLE "admit_cards" (
	"id" uuid PRIMARY KEY NOT NULL,
	"applicant_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"run_id" uuid NOT NULL,
	"centre_code" text NOT NULL,
	"shift" integer NOT NULL,
	"seat_type" text NOT NULL,
	"photo_version" integer NOT NULL,
	"object_key" text NOT NULL,
	"status" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"replaced_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "card_requests" (
	"release_id" uuid NOT NULL,
	"applicant_id" uuid NOT NULL,
	"seq" integer NOT NULL,
	"status" text NOT NULL,
	CONSTRAINT "card_requests_release_id_applicant_id_pk" PRIMARY KEY("release_id","applicant_id")
);
--> statement-breakpoint
CREATE TABLE "inbox" (
	"consumer" text NOT NULL,
	"event_id" uuid NOT NULL,
	"processed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "inbox_consumer_event_id_pk" PRIMARY KEY("consumer","event_id")
);
--> statement-breakpoint
CREATE TABLE "outbox" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"event_id" uuid NOT NULL,
	"routing_key" text NOT NULL,
	"envelope" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"published_at" timestamp with time zone,
	CONSTRAINT "outbox_event_id_unique" UNIQUE("event_id")
);
--> statement-breakpoint
CREATE TABLE "releases" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"run_id" uuid NOT NULL,
	"status" text NOT NULL,
	"cursor" uuid,
	"total" integer DEFAULT 0 NOT NULL,
	"generated" integer DEFAULT 0 NOT NULL,
	"requested_at" timestamp with time zone NOT NULL,
	"enqueued_at" timestamp with time zone,
	CONSTRAINT "releases_run_id_unique" UNIQUE("run_id")
);
--> statement-breakpoint
CREATE UNIQUE INDEX "admit_cards_version" ON "admit_cards" USING btree ("applicant_id","version");--> statement-breakpoint
CREATE UNIQUE INDEX "one_valid_card" ON "admit_cards" USING btree ("applicant_id") WHERE status = 'valid';--> statement-breakpoint
CREATE INDEX "card_requests_applicant" ON "card_requests" USING btree ("applicant_id");--> statement-breakpoint
CREATE INDEX "outbox_unpublished_idx" ON "outbox" USING btree ("id") WHERE published_at is null;
CREATE TABLE "campaigns" (
	"key" text PRIMARY KEY NOT NULL,
	"exam" text NOT NULL,
	"revision" integer NOT NULL,
	"publish_at" timestamp with time zone NOT NULL,
	"status" text NOT NULL,
	"cursor" text,
	"created_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "inbox" (
	"consumer" text NOT NULL,
	"event_id" uuid NOT NULL,
	"processed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "inbox_consumer_event_id_pk" PRIMARY KEY("consumer","event_id")
);
--> statement-breakpoint
CREATE TABLE "messages" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"candidate_id" text NOT NULL,
	"campaign_key" text NOT NULL,
	"channel" text NOT NULL,
	"status" text NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"status_at" timestamp with time zone NOT NULL,
	CONSTRAINT "messages_once_per_channel" UNIQUE("candidate_id","campaign_key","channel")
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
CREATE TABLE "recipients" (
	"campaign_key" text NOT NULL,
	"candidate_id" text NOT NULL,
	CONSTRAINT "recipients_campaign_key_candidate_id_pk" PRIMARY KEY("campaign_key","candidate_id")
);
--> statement-breakpoint
CREATE INDEX "messages_campaign" ON "messages" USING btree ("campaign_key","candidate_id");--> statement-breakpoint
CREATE INDEX "outbox_unpublished_idx" ON "outbox" USING btree ("id") WHERE published_at is null;
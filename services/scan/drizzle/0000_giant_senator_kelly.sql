CREATE TABLE "batch_sheets" (
	"batch_id" text NOT NULL,
	"sheet_id" text NOT NULL,
	"sha256" text NOT NULL,
	CONSTRAINT "batch_sheets_batch_id_sheet_id_pk" PRIMARY KEY("batch_id","sheet_id")
);
--> statement-breakpoint
CREATE TABLE "batches" (
	"id" text PRIMARY KEY NOT NULL,
	"hub_id" text NOT NULL,
	"shift" integer NOT NULL,
	"manifest_sha" text NOT NULL,
	"declared" integer NOT NULL,
	"declared_at" timestamp with time zone NOT NULL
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
CREATE TABLE "sheets" (
	"sheet_id" text PRIMARY KEY NOT NULL,
	"batch_id" text NOT NULL,
	"hub_id" text NOT NULL,
	"shift" integer NOT NULL,
	"sha256" text NOT NULL,
	"object_key" text NOT NULL,
	"received_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE INDEX "outbox_unpublished_idx" ON "outbox" USING btree ("id") WHERE published_at is null;--> statement-breakpoint
CREATE INDEX "sheets_batch" ON "sheets" USING btree ("batch_id");
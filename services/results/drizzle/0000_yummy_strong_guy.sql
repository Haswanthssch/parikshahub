CREATE TABLE "entries" (
	"exam" text NOT NULL,
	"revision" integer NOT NULL,
	"candidate_id" text NOT NULL,
	"sheet_id" text NOT NULL,
	"shift" integer NOT NULL,
	"raw" double precision NOT NULL,
	"wrong" integer NOT NULL,
	"normalised" double precision NOT NULL,
	"dob" date,
	"rank" integer NOT NULL,
	CONSTRAINT "entries_exam_revision_candidate_id_pk" PRIMARY KEY("exam","revision","candidate_id")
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
CREATE TABLE "revisions" (
	"exam" text NOT NULL,
	"revision" integer NOT NULL,
	"normalisation_version" integer NOT NULL,
	"publish_at" timestamp with time zone NOT NULL,
	"reason" text NOT NULL,
	"status" text NOT NULL,
	"candidates" integer,
	"merit_hash" text,
	"requested_at" timestamp with time zone NOT NULL,
	"ready_at" timestamp with time zone,
	"rebuilt_at" timestamp with time zone,
	"rebuilt_hash" text,
	CONSTRAINT "revisions_exam_revision_pk" PRIMARY KEY("exam","revision")
);
--> statement-breakpoint
CREATE INDEX "entries_by_rank" ON "entries" USING btree ("exam","revision","rank");--> statement-breakpoint
CREATE INDEX "outbox_unpublished_idx" ON "outbox" USING btree ("id") WHERE published_at is null;
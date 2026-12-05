CREATE TABLE "alerts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"exam" text NOT NULL,
	"sheet_id" text NOT NULL,
	"sheet_version" integer NOT NULL,
	"kind" text NOT NULL,
	"detail" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "answer_keys" (
	"exam" text NOT NULL,
	"shift" integer NOT NULL,
	"version" integer NOT NULL,
	"answers" jsonb NOT NULL,
	"reason" text NOT NULL,
	"published_at" timestamp with time zone NOT NULL,
	CONSTRAINT "answer_keys_exam_shift_version_pk" PRIMARY KEY("exam","shift","version")
);
--> statement-breakpoint
CREATE TABLE "inbox" (
	"consumer" text NOT NULL,
	"event_id" uuid NOT NULL,
	"processed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "inbox_consumer_event_id_pk" PRIMARY KEY("consumer","event_id")
);
--> statement-breakpoint
CREATE TABLE "normalisations" (
	"exam" text NOT NULL,
	"version" integer NOT NULL,
	"key_versions" jsonb NOT NULL,
	"stats" jsonb NOT NULL,
	"excluded" jsonb NOT NULL,
	"inputs_hash" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "normalisations_exam_version_pk" PRIMARY KEY("exam","version")
);
--> statement-breakpoint
CREATE TABLE "normalised_marks" (
	"exam" text NOT NULL,
	"version" integer NOT NULL,
	"candidate_id" text NOT NULL,
	"sheet_id" text NOT NULL,
	"sheet_version" integer NOT NULL,
	"shift" integer NOT NULL,
	"key_version" integer NOT NULL,
	"raw" double precision NOT NULL,
	"wrong" integer NOT NULL,
	"normalised" double precision NOT NULL,
	CONSTRAINT "normalised_marks_exam_version_candidate_id_pk" PRIMARY KEY("exam","version","candidate_id")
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
CREATE TABLE "rescores" (
	"seq" integer GENERATED ALWAYS AS IDENTITY (sequence name "rescores_seq_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 2147483647 START WITH 1 CACHE 1),
	"exam" text NOT NULL,
	"shift" integer NOT NULL,
	"key_version" integer NOT NULL,
	"total" integer NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	CONSTRAINT "rescores_exam_shift_key_version_pk" PRIMARY KEY("exam","shift","key_version")
);
--> statement-breakpoint
CREATE TABLE "scores" (
	"sheet_id" text NOT NULL,
	"sheet_version" integer NOT NULL,
	"key_version" integer NOT NULL,
	"exam" text NOT NULL,
	"shift" integer NOT NULL,
	"raw" double precision NOT NULL,
	"correct" integer NOT NULL,
	"wrong" integer NOT NULL,
	"blank" integer NOT NULL,
	"scored_at" timestamp with time zone NOT NULL,
	CONSTRAINT "scores_sheet_id_sheet_version_key_version_pk" PRIMARY KEY("sheet_id","sheet_version","key_version")
);
--> statement-breakpoint
CREATE TABLE "sheets" (
	"sheet_id" text PRIMARY KEY NOT NULL,
	"sheet_version" integer NOT NULL,
	"exam" text NOT NULL,
	"shift" integer NOT NULL,
	"candidate_id" text,
	"object_key" text NOT NULL,
	"status" text NOT NULL,
	"machine_marks" jsonb,
	"marks" jsonb,
	"reviewer" text,
	"updated_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE INDEX "alerts_exam" ON "alerts" USING btree ("exam");--> statement-breakpoint
CREATE UNIQUE INDEX "alerts_once" ON "alerts" USING btree ("sheet_id","sheet_version","kind");--> statement-breakpoint
CREATE INDEX "normalised_candidate" ON "normalised_marks" USING btree ("candidate_id");--> statement-breakpoint
CREATE INDEX "outbox_unpublished_idx" ON "outbox" USING btree ("id") WHERE published_at is null;--> statement-breakpoint
CREATE INDEX "scores_exam_shift_key" ON "scores" USING btree ("exam","shift","key_version");--> statement-breakpoint
CREATE INDEX "sheets_exam_shift_status" ON "sheets" USING btree ("exam","shift","status");--> statement-breakpoint
CREATE INDEX "sheets_candidate" ON "sheets" USING btree ("candidate_id");
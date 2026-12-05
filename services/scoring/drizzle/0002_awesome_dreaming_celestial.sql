CREATE TABLE "objection_decisions" (
	"exam" text NOT NULL,
	"shift" integer NOT NULL,
	"question" integer NOT NULL,
	"outcome" text NOT NULL,
	"reason" text NOT NULL,
	"decided_at" timestamp with time zone NOT NULL,
	CONSTRAINT "objection_decisions_exam_shift_question_pk" PRIMARY KEY("exam","shift","question")
);
--> statement-breakpoint
CREATE TABLE "objections" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"candidate_id" text NOT NULL,
	"exam" text NOT NULL,
	"shift" integer NOT NULL,
	"question" integer NOT NULL,
	"key_version" integer NOT NULL,
	"claim" text NOT NULL,
	"status" text NOT NULL,
	"attempt_id" uuid,
	"created_at" timestamp with time zone NOT NULL,
	"decided_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "answer_keys" ADD COLUMN "finalised_at" timestamp with time zone;--> statement-breakpoint
CREATE UNIQUE INDEX "objection_once" ON "objections" USING btree ("candidate_id","exam","shift","question");--> statement-breakpoint
CREATE INDEX "objections_question" ON "objections" USING btree ("exam","shift","question","status");
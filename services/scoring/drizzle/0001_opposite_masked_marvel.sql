CREATE TABLE "rescore_chunks" (
	"exam" text NOT NULL,
	"shift" integer NOT NULL,
	"key_version" integer NOT NULL,
	"chunk" integer NOT NULL,
	CONSTRAINT "rescore_chunks_exam_shift_key_version_chunk_pk" PRIMARY KEY("exam","shift","key_version","chunk")
);
--> statement-breakpoint
ALTER TABLE "rescores" ADD COLUMN "chunks" integer DEFAULT 0 NOT NULL;
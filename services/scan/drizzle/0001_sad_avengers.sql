CREATE TABLE "sheet_replacements" (
	"sheet_id" text NOT NULL,
	"version" integer NOT NULL,
	"previous_sha256" text NOT NULL,
	"sha256" text NOT NULL,
	"reason" text NOT NULL,
	"replaced_at" timestamp with time zone NOT NULL,
	CONSTRAINT "sheet_replacements_sheet_id_version_pk" PRIMARY KEY("sheet_id","version")
);
--> statement-breakpoint
ALTER TABLE "sheets" ADD COLUMN "version" integer DEFAULT 1 NOT NULL;
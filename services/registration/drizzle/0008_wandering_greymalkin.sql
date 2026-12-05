CREATE TABLE "unallocated" (
	"run_id" uuid NOT NULL,
	"applicant_id" uuid NOT NULL,
	"reason" text NOT NULL,
	CONSTRAINT "unallocated_run_id_applicant_id_pk" PRIMARY KEY("run_id","applicant_id")
);

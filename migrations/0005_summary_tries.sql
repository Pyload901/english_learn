ALTER TABLE "conversations" ADD COLUMN "summary_tries" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE INDEX "conversations_updated" ON "conversations" USING btree ("updated_at");
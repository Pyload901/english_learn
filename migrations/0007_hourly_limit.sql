ALTER TABLE "usage" ADD COLUMN "hour" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "usage" ADD COLUMN "hour_tokens" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "hourly_limit" integer;--> statement-breakpoint
-- Limits set for one person until now were per day; they carry over as that person's hourly limit.
UPDATE "users" SET "hourly_limit" = "daily_limit" WHERE "daily_limit" IS NOT NULL;

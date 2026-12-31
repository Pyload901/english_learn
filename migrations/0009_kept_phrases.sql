CREATE TABLE "phrase_practice" (
	"phrase_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"conversation_id" uuid NOT NULL,
	"result" text NOT NULL,
	"at" bigint NOT NULL,
	CONSTRAINT "phrase_practice_phrase_id_conversation_id_pk" PRIMARY KEY("phrase_id","conversation_id")
);
--> statement-breakpoint
CREATE TABLE "phrases" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"key" text NOT NULL,
	"say" text NOT NULL,
	"meaning" text,
	"said" text,
	"conversation_id" uuid NOT NULL,
	"created_at" bigint NOT NULL
);
--> statement-breakpoint
ALTER TABLE "phrase_practice" ADD CONSTRAINT "phrase_practice_phrase_id_phrases_id_fk" FOREIGN KEY ("phrase_id") REFERENCES "public"."phrases"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "phrase_practice" ADD CONSTRAINT "phrase_practice_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "phrases" ADD CONSTRAINT "phrases_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "phrase_practice_session" ON "phrase_practice" USING btree ("user_id","conversation_id");--> statement-breakpoint
CREATE UNIQUE INDEX "phrases_once" ON "phrases" USING btree ("user_id","key");--> statement-breakpoint
CREATE INDEX "phrases_session" ON "phrases" USING btree ("user_id","conversation_id");
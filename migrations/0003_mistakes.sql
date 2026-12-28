CREATE TABLE "mistakes" (
	"user_id" uuid NOT NULL,
	"id" uuid NOT NULL,
	"conversation_id" uuid NOT NULL,
	"result" text NOT NULL,
	"said" text,
	"better" text,
	"why" text,
	"at" bigint NOT NULL,
	CONSTRAINT "mistakes_user_id_id_conversation_id_pk" PRIMARY KEY("user_id","id","conversation_id")
);
--> statement-breakpoint
ALTER TABLE "mistakes" ADD CONSTRAINT "mistakes_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "mistakes_session" ON "mistakes" USING btree ("user_id","conversation_id");
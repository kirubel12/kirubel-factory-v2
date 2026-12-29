CREATE TABLE "gitlab_connection" (
	"singleton" boolean PRIMARY KEY DEFAULT true NOT NULL,
	"token" text NOT NULL,
	"username" text NOT NULL,
	"user_id" integer NOT NULL,
	"token_name" text NOT NULL,
	"expires_on" date,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "gitlab_connection_one_row" CHECK ("gitlab_connection"."singleton")
);
--> statement-breakpoint
ALTER TABLE "repos" ADD CONSTRAINT "repos_gitlab_autonomy" CHECK ("repos"."full_name" not like 'gitlab:%' or "repos"."autonomy" = 'off');
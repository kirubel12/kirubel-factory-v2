ALTER TABLE "connections" DROP CONSTRAINT "connections_provider";--> statement-breakpoint
ALTER TABLE "repos" DROP CONSTRAINT "repos_default_harness";--> statement-breakpoint
ALTER TABLE "settings" DROP CONSTRAINT "settings_default_harness";--> statement-breakpoint
ALTER TABLE "connection_logins" ADD COLUMN "pasted_code" text;--> statement-breakpoint
ALTER TABLE "connections" ADD CONSTRAINT "connections_provider" CHECK ("connections"."provider" in ('claude', 'codex', 'cursor', 'grok', 'antigravity'));--> statement-breakpoint
ALTER TABLE "repos" ADD CONSTRAINT "repos_default_harness" CHECK ("repos"."default_harness" in ('claude', 'codex', 'cursor', 'grok', 'antigravity'));--> statement-breakpoint
ALTER TABLE "settings" ADD CONSTRAINT "settings_default_harness" CHECK ("settings"."default_harness" in ('claude', 'codex', 'cursor', 'grok', 'antigravity'));
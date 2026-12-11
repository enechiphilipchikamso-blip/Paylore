CREATE TABLE "gas_tank_archive_budget_entries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"budget_id" uuid NOT NULL,
	"workspace_id" uuid NOT NULL,
	"idempotency_key" text NOT NULL,
	"operation_type" text NOT NULL,
	"status" text DEFAULT 'reserved' NOT NULL,
	"reserved_lamports" text NOT NULL,
	"settled_lamports" text,
	"recent_blockhash" text,
	"transaction_signature" text,
	"release_reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"resolved_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "gas_tank_archive_budgets" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"paid_through_boundary" timestamp with time zone NOT NULL,
	"archive_sponsor_budget_cap_lamports" text NOT NULL,
	"snapshot" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"frozen_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "gas_tank_archive_budgets_cap_digits" CHECK ("gas_tank_archive_budgets"."archive_sponsor_budget_cap_lamports" ~ '^[0-9]+$')
);
--> statement-breakpoint
ALTER TABLE "workspace_notifications" ADD COLUMN "audience" text DEFAULT 'organization_admin' NOT NULL;--> statement-breakpoint
ALTER TABLE "gas_tank_archive_budget_entries" ADD CONSTRAINT "gas_tank_archive_budget_entries_budget_id_gas_tank_archive_budgets_id_fk" FOREIGN KEY ("budget_id") REFERENCES "public"."gas_tank_archive_budgets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "gas_tank_archive_budget_entries" ADD CONSTRAINT "gas_tank_archive_budget_entries_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "gas_tank_archive_budgets" ADD CONSTRAINT "gas_tank_archive_budgets_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "gas_tank_archive_budget_entries_key_uq" ON "gas_tank_archive_budget_entries" USING btree ("budget_id","idempotency_key");--> statement-breakpoint
CREATE UNIQUE INDEX "gas_tank_archive_budget_entries_signature_uq" ON "gas_tank_archive_budget_entries" USING btree ("budget_id","transaction_signature");--> statement-breakpoint
CREATE INDEX "gas_tank_archive_budget_entries_status_idx" ON "gas_tank_archive_budget_entries" USING btree ("budget_id","status");--> statement-breakpoint
CREATE UNIQUE INDEX "gas_tank_archive_budgets_workspace_boundary_uq" ON "gas_tank_archive_budgets" USING btree ("workspace_id","paid_through_boundary");--> statement-breakpoint
-- Classify existing notices by what they are about and by the recipient's role so
-- subscription, renewal, Archive, Gas Tank and retention notices stay admin-only and
-- contributors keep only notices addressed to them.
UPDATE "workspace_notifications" AS "n" SET "audience" = CASE
  WHEN "n"."category" IN ('Workspace & Billing', 'Gas Tank & Network Operations', 'Data Retention & Deletion') THEN 'organization_admin'
  WHEN "m"."role" = 'contributor' THEN 'contributor_self'
  ELSE 'finance_visible'
END
FROM "workspace_memberships" AS "m"
WHERE "m"."workspace_id" = "n"."workspace_id" AND "m"."user_id"::text = "n"."recipient_key";

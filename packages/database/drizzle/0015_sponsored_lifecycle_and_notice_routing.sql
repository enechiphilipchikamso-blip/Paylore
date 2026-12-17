CREATE TABLE "gas_tank_archive_budget_credits" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"budget_id" uuid NOT NULL,
	"workspace_id" uuid NOT NULL,
	"proof_account_id" uuid NOT NULL,
	"credit_lamports" text NOT NULL,
	"close_signature" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "gas_tank_archive_budget_credits_digits" CHECK ("gas_tank_archive_budget_credits"."credit_lamports" ~ '^[0-9]+$')
);
--> statement-breakpoint
CREATE TABLE "gas_tank_balance_checkpoints" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"gas_tank_address" text NOT NULL,
	"signature" text NOT NULL,
	"slot" text NOT NULL,
	"block_time" timestamp with time zone,
	"pre_lamports" text NOT NULL,
	"post_lamports" text NOT NULL,
	"fee_payer" boolean DEFAULT false NOT NULL,
	"fee_lamports" text DEFAULT '0' NOT NULL,
	"failed" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "gas_tank_balance_checkpoints_digits" CHECK ("gas_tank_balance_checkpoints"."pre_lamports" ~ '^[0-9]+$' and "gas_tank_balance_checkpoints"."post_lamports" ~ '^[0-9]+$' and "gas_tank_balance_checkpoints"."fee_lamports" ~ '^[0-9]+$')
);
--> statement-breakpoint
CREATE TABLE "gas_tank_cash_out_operations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"owner_address" text NOT NULL,
	"operation_key" text NOT NULL,
	"settlement_state" text DEFAULT 'PREPARED' NOT NULL,
	"cleanup_state" text DEFAULT 'NOT_REQUIRED' NOT NULL,
	"withdraw_signature" text,
	"withdraw_blockhash" text,
	"cleanup_attempts" integer DEFAULT 0 NOT NULL,
	"next_cleanup_at" timestamp with time zone,
	"last_cleanup_error" text,
	"settled_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "gas_tank_proof_accounts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"workspace_id" uuid NOT NULL,
	"parent_operation_id" uuid,
	"address" text NOT NULL,
	"kind" text NOT NULL,
	"payer_address" text NOT NULL,
	"owner_program" text NOT NULL,
	"close_authority" text NOT NULL,
	"refund_destination" text NOT NULL,
	"creation_signature" text,
	"creation_blockhash" text,
	"funded_lamports" text NOT NULL,
	"state" text DEFAULT 'creating' NOT NULL,
	"creation_block_time" timestamp with time zone,
	"close_signature" text,
	"close_block_time" timestamp with time zone,
	"returned_lamports" text,
	"verified_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "gas_tank_proof_accounts_funded_digits" CHECK ("gas_tank_proof_accounts"."funded_lamports" ~ '^[0-9]+$'),
	CONSTRAINT "gas_tank_proof_accounts_returned_digits" CHECK ("gas_tank_proof_accounts"."returned_lamports" is null or "gas_tank_proof_accounts"."returned_lamports" ~ '^[0-9]+$')
);
--> statement-breakpoint
ALTER TABLE "contributor_confidential_accounts" ADD COLUMN "close_fee_payer_address" text;--> statement-breakpoint
ALTER TABLE "contributor_confidential_accounts" ADD COLUMN "close_rent_destination_address" text;--> statement-breakpoint
ALTER TABLE "contributor_confidential_accounts" ADD COLUMN "close_reconciliation_status" text;--> statement-breakpoint
ALTER TABLE "contributor_confidential_accounts" ADD COLUMN "close_reconciliation_reason" text;--> statement-breakpoint
ALTER TABLE "contributor_confidential_accounts" ADD COLUMN "close_reconciliation_checked_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "contributors" ADD COLUMN "user_id" uuid;--> statement-breakpoint
ALTER TABLE "gas_tank_archive_budgets" ADD COLUMN "locked_rent_at_cutoff_lamports" text DEFAULT '0' NOT NULL;--> statement-breakpoint
ALTER TABLE "gas_tank_archive_budgets" ADD COLUMN "reconstruction_version" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "workspace_notifications" ADD COLUMN "contributor_id" uuid;--> statement-breakpoint
ALTER TABLE "workspace_notifications" ADD COLUMN "allocation_id" uuid;--> statement-breakpoint
ALTER TABLE "gas_tank_archive_budget_credits" ADD CONSTRAINT "gas_tank_archive_budget_credits_budget_id_gas_tank_archive_budgets_id_fk" FOREIGN KEY ("budget_id") REFERENCES "public"."gas_tank_archive_budgets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "gas_tank_archive_budget_credits" ADD CONSTRAINT "gas_tank_archive_budget_credits_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "gas_tank_archive_budget_credits" ADD CONSTRAINT "gas_tank_archive_budget_credits_proof_account_id_gas_tank_proof_accounts_id_fk" FOREIGN KEY ("proof_account_id") REFERENCES "public"."gas_tank_proof_accounts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "gas_tank_balance_checkpoints" ADD CONSTRAINT "gas_tank_balance_checkpoints_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "gas_tank_cash_out_operations" ADD CONSTRAINT "gas_tank_cash_out_operations_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "gas_tank_proof_accounts" ADD CONSTRAINT "gas_tank_proof_accounts_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "gas_tank_proof_accounts" ADD CONSTRAINT "gas_tank_proof_accounts_parent_operation_id_gas_tank_cash_out_operations_id_fk" FOREIGN KEY ("parent_operation_id") REFERENCES "public"."gas_tank_cash_out_operations"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "gas_tank_archive_budget_credits_account_uq" ON "gas_tank_archive_budget_credits" USING btree ("budget_id","proof_account_id");--> statement-breakpoint
CREATE UNIQUE INDEX "gas_tank_balance_checkpoints_signature_uq" ON "gas_tank_balance_checkpoints" USING btree ("workspace_id","gas_tank_address","signature");--> statement-breakpoint
CREATE INDEX "gas_tank_balance_checkpoints_time_idx" ON "gas_tank_balance_checkpoints" USING btree ("workspace_id","block_time");--> statement-breakpoint
CREATE UNIQUE INDEX "gas_tank_cash_out_operations_owner_key_uq" ON "gas_tank_cash_out_operations" USING btree ("workspace_id","owner_address","operation_key");--> statement-breakpoint
CREATE INDEX "gas_tank_cash_out_operations_cleanup_idx" ON "gas_tank_cash_out_operations" USING btree ("cleanup_state","next_cleanup_at");--> statement-breakpoint
CREATE UNIQUE INDEX "gas_tank_proof_accounts_workspace_address_uq" ON "gas_tank_proof_accounts" USING btree ("workspace_id","address");--> statement-breakpoint
CREATE INDEX "gas_tank_proof_accounts_parent_idx" ON "gas_tank_proof_accounts" USING btree ("parent_operation_id");--> statement-breakpoint
CREATE INDEX "gas_tank_proof_accounts_state_idx" ON "gas_tank_proof_accounts" USING btree ("workspace_id","state");--> statement-breakpoint
ALTER TABLE "contributors" ADD CONSTRAINT "contributors_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workspace_notifications" ADD CONSTRAINT "workspace_notifications_contributor_id_contributors_id_fk" FOREIGN KEY ("contributor_id") REFERENCES "public"."contributors"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "workspace_notifications" ADD CONSTRAINT "workspace_notifications_allocation_id_payroll_allocations_id_fk" FOREIGN KEY ("allocation_id") REFERENCES "public"."payroll_allocations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "contributors_workspace_user_uq" ON "contributors" USING btree ("workspace_id","user_id") WHERE "contributors"."user_id" is not null;--> statement-breakpoint
CREATE INDEX "workspace_notifications_contributor_idx" ON "workspace_notifications" USING btree ("contributor_id");--> statement-breakpoint
CREATE INDEX "workspace_notifications_allocation_idx" ON "workspace_notifications" USING btree ("allocation_id");--> statement-breakpoint
ALTER TABLE "contributor_confidential_accounts" ADD CONSTRAINT "confidential_accounts_close_reconciliation_status" CHECK ("contributor_confidential_accounts"."close_reconciliation_status" is null or "contributor_confidential_accounts"."close_reconciliation_status" in ('reconciliation_required', 'manual_review'));--> statement-breakpoint
ALTER TABLE "gas_tank_archive_budgets" ADD CONSTRAINT "gas_tank_archive_budgets_locked_rent_digits" CHECK ("gas_tank_archive_budgets"."locked_rent_at_cutoff_lamports" ~ '^[0-9]+$');
--> statement-breakpoint
-- Notice routing: link every accepted contributor association to the user who accepted it.
-- The user is the one holding the same role in the same workspace through the invited wallet.
-- Associations whose invitation was never accepted have no membership and stay unlinked.
UPDATE "contributors" AS "c" SET "user_id" = "src"."user_id"
FROM (
  SELECT DISTINCT ON ("c2"."workspace_id", "w"."user_id") "c2"."id" AS "contributor_id", "w"."user_id" AS "user_id"
  FROM "contributors" AS "c2"
  INNER JOIN "wallet_identities" AS "w" ON "w"."address" = "c2"."identity_wallet_address"
  INNER JOIN "workspace_memberships" AS "m" ON "m"."workspace_id" = "c2"."workspace_id" AND "m"."user_id" = "w"."user_id" AND "m"."role" = "c2"."role"
  WHERE "c2"."user_id" IS NULL AND "c2"."lifecycle" <> 'left'
  ORDER BY "c2"."workspace_id", "w"."user_id", "c2"."created_at", "c2"."id"
) AS "src"
WHERE "c"."id" = "src"."contributor_id";--> statement-breakpoint
-- Contributors who already left have no membership any more. Their own departure or cleanup notice
-- is the record of which user was addressed, so the association is linked to that recipient.
UPDATE "contributors" AS "c" SET "user_id" = "src"."user_id"
FROM (
  SELECT DISTINCT ON ("c2"."workspace_id", "u"."id") "c2"."id" AS "contributor_id", "u"."id" AS "user_id"
  FROM "contributors" AS "c2"
  INNER JOIN "workspace_notifications" AS "n"
    ON "n"."workspace_id" = "c2"."workspace_id"
   AND "n"."audience" = 'contributor_self'
   AND "n"."event_key" IN ('contributor-offboarding-completed:' || "c2"."id", 'contributor-association-cleanup:' || "c2"."id")
  INNER JOIN "users" AS "u" ON "u"."id"::text = "n"."recipient_key"
  WHERE "c2"."user_id" IS NULL AND "c2"."lifecycle" = 'left'
    AND NOT EXISTS (
      SELECT 1 FROM "contributors" AS "c3"
      WHERE "c3"."workspace_id" = "c2"."workspace_id" AND "c3"."user_id" = "u"."id"
    )
  ORDER BY "c2"."workspace_id", "u"."id", "c2"."created_at", "c2"."id"
) AS "src"
WHERE "c"."id" = "src"."contributor_id";--> statement-breakpoint
-- Notice routing: record the scope existing notices were delivered for. Payroll, claim and recovery
-- notices belong to the allocation named in their event key (and, when addressed to a contributor,
-- to that allocation's own association).
UPDATE "workspace_notifications" AS "n"
SET "allocation_id" = "a"."id",
    "contributor_id" = CASE WHEN "n"."audience" = 'contributor_self' THEN "a"."contributor_id" END
FROM "payroll_allocations" AS "a"
WHERE "n"."workspace_id" = "a"."workspace_id"
  AND "n"."event_key" ~ '^payroll-(settlement|claim-finalization|recovery):[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
  AND "a"."id"::text = substring("n"."event_key" from '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$');--> statement-breakpoint
-- Offboarding and association cleanup notices belong to the association named in their event key.
UPDATE "workspace_notifications" AS "n" SET "contributor_id" = "c"."id"
FROM "contributors" AS "c"
WHERE "n"."audience" = 'contributor_self' AND "n"."contributor_id" IS NULL
  AND "n"."workspace_id" = "c"."workspace_id"
  AND "c"."id"::text = substring("n"."event_key" from '^contributor-(?:offboarding-request|offboarding-completed|association-cleanup(?:-deferred)?):([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})');--> statement-breakpoint
-- Cash-out notices share the idempotency key of the ledger entry that names the contributor.
UPDATE "workspace_notifications" AS "n" SET "contributor_id" = "c"."id"
FROM "workspace_ledger_entries" AS "l"
INNER JOIN "contributors" AS "c" ON "c"."id"::text = "l"."reference_id" AND "c"."workspace_id" = "l"."workspace_id"
WHERE "n"."audience" = 'contributor_self' AND "n"."contributor_id" IS NULL
  AND "l"."workspace_id" = "n"."workspace_id" AND "l"."idempotency_key" = "n"."event_key"
  AND "l"."category" = 'cash_out' AND "l"."reference_type" = 'contributor';--> statement-breakpoint
-- Any other contributor notice was delivered to the one association that user is linked to in that workspace.
UPDATE "workspace_notifications" AS "n" SET "contributor_id" = "c"."id"
FROM "contributors" AS "c"
WHERE "n"."audience" = 'contributor_self' AND "n"."contributor_id" IS NULL
  AND "c"."workspace_id" = "n"."workspace_id" AND "c"."user_id"::text = "n"."recipient_key";

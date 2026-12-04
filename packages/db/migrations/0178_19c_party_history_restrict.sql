-- 19C B4 (#21, #57; owner-approved 2026-12-04) — a party's IBAN-change history is never deleted with the party.
-- The dual-control record (DR-23; 19B S3) pointed at its vendor, employee or company bank account ON DELETE CASCADE,
-- so deleting the party silently deleted its history. RESTRICT makes the DATABASE refuse that delete on every path;
-- the services refuse it first, by name (409, nextStep mark_inactive). The organization and company keys are unchanged.
ALTER TABLE "bank_detail_change_requests" DROP CONSTRAINT "bank_detail_change_employee_tenant_fk";
--> statement-breakpoint
ALTER TABLE "bank_detail_change_requests" DROP CONSTRAINT "bank_detail_change_vendor_tenant_fk";
--> statement-breakpoint
ALTER TABLE "bank_detail_change_requests" DROP CONSTRAINT "bank_detail_change_bank_account_tenant_fk";
--> statement-breakpoint
ALTER TABLE "bank_detail_change_requests" ADD CONSTRAINT "bank_detail_change_employee_tenant_fk" FOREIGN KEY ("organization_id","employee_id") REFERENCES "public"."employees"("organization_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bank_detail_change_requests" ADD CONSTRAINT "bank_detail_change_vendor_tenant_fk" FOREIGN KEY ("organization_id","vendor_id") REFERENCES "public"."vendors"("organization_id","id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bank_detail_change_requests" ADD CONSTRAINT "bank_detail_change_bank_account_tenant_fk" FOREIGN KEY ("organization_id","bank_account_id") REFERENCES "public"."bank_accounts"("organization_id","id") ON DELETE restrict ON UPDATE no action;
-- A05-G01 (owner decision 3, 2026-12-10; this migration approved: "a database guard so that the total a bank line
-- is answered for (its links and the payments settled from it) can never exceed the line's amount, on insert and
-- update").
--
-- What a statement line is answered for is ONE view, bank_line_reconciliation (0100). The link cap (0100,
-- bank_statement_links_caps, BEFORE INSERT) already refuses a NEW LINK beyond the line's amount, counting every
-- source in the view. Nothing refused a RECEIPT created from the line in Review (payments.source_transaction_id,
-- the view's ar_settlement): settling a partly linked line from Review posted the line's full amount, and the line
-- then read as reconciled beyond its amount (1,460 of 1,000 in the Stage 1b figures). Nor did anything refuse an
-- UPDATE that raises a link (the app roles hold no UPDATE grant on links; a direct write did).
--
-- One check, two triggers, both AFTER the write so the view already counts the new row:
--   - payments: on INSERT, and on UPDATE of the line it names, the entry it posted or its amount;
--   - bank_statement_links: on UPDATE of the line it names or its amount (INSERT keeps the 0100 cap).
-- Each takes the company-wide advisory lock the 0100 cap takes, so a link and a settlement of one line cannot both
-- read the same headroom. The service refuses first, in words (reconciliation.service.ts settle, code
-- line_reconciled); this is the boundary for every other writer. Existing rows are not re-checked.
CREATE OR REPLACE FUNCTION assert_bank_line_within_amount(p_transaction_id integer, p_company_id uuid, p_writer text) RETURNS void AS $$
DECLARE
  line_amount numeric;
  answered numeric;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('bank-rec:' || p_company_id::text));
  SELECT abs(amount) INTO line_amount FROM transactions WHERE id = p_transaction_id;
  SELECT coalesce(sum(amount), 0) INTO answered FROM bank_line_reconciliation WHERE transaction_id = p_transaction_id;
  IF answered > line_amount + 0.005 THEN
    RAISE EXCEPTION 'Statement line % is % and would be reconciled for % (%): what a line is answered for cannot exceed its amount.',
      p_transaction_id, line_amount, answered, p_writer USING ERRCODE = 'check_violation';
  END IF;
END $$ LANGUAGE plpgsql;--> statement-breakpoint
CREATE OR REPLACE FUNCTION check_payment_settled_line() RETURNS trigger AS $$
BEGIN
  IF NEW.source_transaction_id IS NOT NULL THEN
    PERFORM assert_bank_line_within_amount(NEW.source_transaction_id, NEW.company_id, 'payment ' || NEW.id);
  END IF;
  RETURN NULL;
END $$ LANGUAGE plpgsql;--> statement-breakpoint
CREATE TRIGGER payments_settled_line_within_amount
  AFTER INSERT OR UPDATE OF source_transaction_id, journal_entry_id, amount ON public."payments"
  FOR EACH ROW EXECUTE FUNCTION check_payment_settled_line();--> statement-breakpoint
CREATE OR REPLACE FUNCTION check_bank_statement_link_update() RETURNS trigger AS $$
BEGIN
  PERFORM assert_bank_line_within_amount(NEW.transaction_id, NEW.company_id, 'link ' || NEW.id);
  RETURN NULL;
END $$ LANGUAGE plpgsql;--> statement-breakpoint
CREATE TRIGGER bank_statement_links_update_within_amount
  AFTER UPDATE OF transaction_id, amount ON public."bank_statement_links"
  FOR EACH ROW EXECUTE FUNCTION check_bank_statement_link_update();

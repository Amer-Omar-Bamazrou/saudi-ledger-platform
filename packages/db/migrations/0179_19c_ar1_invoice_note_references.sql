-- AR-1 (owner, 2026-12-07; this migration approved by name) — a sales NOTE names
-- the same customer and the same company as the invoice it corrects. The sales
-- mirror of 0104's check_bill_references() for supplier notes.
--
-- A note (credit_note, debit_note, advance_credit_note: every row with an
-- original_invoice_id, invoices_note_reference_chk) settles or adds to ONE
-- invoice's receivable, so its customer is that invoice's customer. "Same" is
-- IS NOT DISTINCT FROM: an original with no customer (a simplified sale) is
-- corrected only by a note with none, and a note with none cannot correct an
-- invoice that names one.
--
-- FK checks run OUTSIDE RLS, so invoices_original_invoice_id_fk alone accepts
-- another organisation's invoice. This function is NOT security definer: it
-- reads the original under the writer's RLS, so for a tenant writer another
-- organisation's invoice reads as nothing and the note is refused; for an
-- owner connection that invoice has another company and is refused by the
-- company comparison.
--
-- Rows already written are not re-validated (a trigger fires on writes); the
-- approval path re-checks a draft in the service before it is issued.
CREATE OR REPLACE FUNCTION check_invoice_note_references() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE target record;
BEGIN
  IF NEW.original_invoice_id IS NOT NULL THEN
    SELECT i.company_id, i.customer_id INTO target FROM invoices i WHERE i.id = NEW.original_invoice_id;
    IF NOT FOUND
       OR target.company_id IS DISTINCT FROM NEW.company_id
       OR target.customer_id IS DISTINCT FROM NEW.customer_id THEN
      RAISE EXCEPTION 'invoice %: a % must correct an invoice of the same company and customer', NEW.id, NEW.document_type
        USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END $$;--> statement-breakpoint
CREATE TRIGGER invoices_note_references_check BEFORE INSERT OR UPDATE OF original_invoice_id, customer_id, company_id ON invoices
  FOR EACH ROW EXECUTE FUNCTION check_invoice_note_references();

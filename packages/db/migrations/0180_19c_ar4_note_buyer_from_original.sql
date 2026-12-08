-- AR-4 (owner, 2026-12-08; this migration approved by name: "change 0133's
-- trigger so a sales credit or debit note is issued with its ORIGINAL's buyer
-- capture") — a NOTE states the buyer exactly as the invoice it corrects
-- captured that buyer when it was issued.
--
-- T1c (0133) fixes at issue the parties a document prints, and checks the
-- issuing write against the records: the seller as the company record holds it,
-- the buyer as the CUSTOMER record holds it at that moment. For a note (every
-- row with an original_invoice_id: credit_note, debit_note,
-- advance_credit_note) the buyer is now the ORIGINAL's capture instead, so a
-- customer edited between the original and the note cannot change the buyer the
-- note states, and a note can never store a buyer other than the one it states.
--
-- An original with NO capture (parties_captured_at NULL: an opening invoice
-- migrated in Batch 1C, or one issued before 0133) keeps 0133's rule: the note
-- captures the customer as recorded at its own issue. The seller rule and the
-- immutability of an issued row's capture are unchanged.
--
-- The original is read under the writer's RLS (NOT security definer, as in
-- 0179): an original the writer cannot read refuses the note rather than
-- falling back to the customer record.
--
-- Rows already issued are not re-validated: the trigger fires on the issuing
-- write only, and an issued row's capture never changes.
CREATE OR REPLACE FUNCTION zz_guard_invoice_issued_parties() RETURNS trigger
LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE
  original_found boolean := false;
  original_captured boolean := false;
  original_buyer jsonb;
BEGIN
  IF invoice_is_issued(OLD.status, OLD.is_opening) THEN
    IF NEW.issued_seller IS DISTINCT FROM OLD.issued_seller
       OR NEW.issued_buyer IS DISTINCT FROM OLD.issued_buyer
       OR NEW.parties_captured_at IS DISTINCT FROM OLD.parties_captured_at THEN
      RAISE EXCEPTION 'invoice % is issued: the parties it prints were fixed at issue and never change', OLD.id
        USING ERRCODE = 'check_violation', CONSTRAINT = 'invoice_issued_parties_fixed';
    END IF;
    RETURN NEW;
  END IF;
  IF NOT invoice_is_issued(NEW.status, NEW.is_opening) THEN
    RETURN NEW;  -- a draft prints nothing yet
  END IF;
  -- AR-4: a note's buyer is its original's capture, where the original has one.
  IF NEW.original_invoice_id IS NOT NULL THEN
    SELECT true, i.parties_captured_at IS NOT NULL, i.issued_buyer
      INTO original_found, original_captured, original_buyer
      FROM invoices i WHERE i.id = NEW.original_invoice_id;
    IF NOT COALESCE(original_found, false) THEN
      RAISE EXCEPTION 'invoice %: the invoice it corrects (%) cannot be read, so the buyer it states cannot be checked', NEW.id, NEW.original_invoice_id
        USING ERRCODE = 'check_violation', CONSTRAINT = 'invoice_note_buyer_from_original';
    END IF;
    IF original_captured THEN
      IF NEW.parties_captured_at IS NULL
         OR NEW.issued_seller IS DISTINCT FROM invoice_seller_capture(NEW.company_id)
         OR NEW.issued_buyer IS DISTINCT FROM original_buyer THEN
        RAISE EXCEPTION 'invoice % must be issued with its company''s details as the record holds them at issue and the buyer exactly as the invoice it corrects (%) captured it', NEW.id, NEW.original_invoice_id
          USING ERRCODE = 'check_violation', CONSTRAINT = 'invoice_note_buyer_from_original';
      END IF;
      RETURN NEW;
    END IF;
  END IF;
  -- The ISSUING write: both blocks as the records hold them now, read as the writer
  -- (a company or customer the tenant cannot see reads as absent, and is refused).
  IF NEW.parties_captured_at IS NULL
     OR NEW.issued_seller IS DISTINCT FROM invoice_seller_capture(NEW.company_id)
     OR NEW.issued_buyer IS DISTINCT FROM (CASE WHEN NEW.customer_id IS NULL THEN NULL ELSE invoice_buyer_capture(NEW.customer_id) END) THEN
    RAISE EXCEPTION 'invoice % must be issued with its company''s and its customer''s details as the records hold them at issue', NEW.id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'invoice_parties_from_records';
  END IF;
  RETURN NEW;
END $$;

-- TAYL v1.3.0 (B6) — سداد الموردين بشيك آجل مرتبط بدورة الشيكات الصادرة في الخزينة.
-- دفعة المورد بشيك (رقم + تاريخ استحقاق) تُرحَّل عبر سند صرف داخلي في الخزينة (حساب الموردين ← شيكات صادرة مستحقة)
-- فيُسجَّل الشيك في سجل الشيكات الصادرة، ويتم الصرف من البنك لاحقًا بإجراء «صرف» القائم في الخزينة.
-- أعمدة جديدة فقط (NULL للدفعات القائمة ⇒ سلوكها كما هو). voucher_id = سند الصرف الداخلي (فريد).
ALTER TABLE pur_payments ADD COLUMN cheque_no TEXT CHECK (cheque_no IS NULL OR length(trim(cheque_no)) BETWEEN 1 AND 40);
ALTER TABLE pur_payments ADD COLUMN cheque_bank TEXT CHECK (cheque_bank IS NULL OR length(cheque_bank) <= 120);
ALTER TABLE pur_payments ADD COLUMN cheque_due_date TEXT CHECK (cheque_due_date IS NULL OR date(cheque_due_date) IS cheque_due_date);
ALTER TABLE pur_payments ADD COLUMN voucher_id INTEGER REFERENCES trs_vouchers (id);
CREATE UNIQUE INDEX pur_payments_voucher ON pur_payments (voucher_id) WHERE voucher_id IS NOT NULL;
-- الشيك يُحدَّد بالرقم والاستحقاق معًا، والسند الداخلي لا يخص إلا دفعة بشيك
CREATE TRIGGER pur_payments_cheque_ins BEFORE INSERT ON pur_payments WHEN (NEW.cheque_no IS NULL) <> (NEW.cheque_due_date IS NULL) OR (NEW.voucher_id IS NOT NULL AND NEW.cheque_no IS NULL)
BEGIN SELECT RAISE(ABORT, 'a supplier cheque needs both a number and a due date'); END;
CREATE TRIGGER pur_payments_cheque_upd BEFORE UPDATE ON pur_payments WHEN (NEW.cheque_no IS NULL) <> (NEW.cheque_due_date IS NULL) OR (NEW.voucher_id IS NOT NULL AND NEW.cheque_no IS NULL)
  OR (OLD.voucher_id IS NOT NULL AND NEW.voucher_id IS NOT OLD.voucher_id)
BEGIN SELECT RAISE(ABORT, 'a supplier cheque needs both a number and a due date; its treasury voucher is fixed'); END;

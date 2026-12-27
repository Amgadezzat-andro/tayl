-- TAYL v1.3.0 (الإغلاق — A1) — استرداد نقدية من المورد.
-- 1) دفتر الموردين: نوع حركة جديد 'refund' + عمود gl_source (حركة الاسترداد يتبعها قيد خزينة لا قيد مشتريات) — قيد CHECK ثابت ومفتاح
--    أجنبي على journal_id ⇒ إعادة بناء الجدول (طرفي). الصفوف القائمة تُنسخ بقيمها حرفيًا مع gl_source = 'purchasing'.
--    trigger الإدراج: الحركة تتبع قيد مشتريات مرحّلًا (purchasing) أو قيد خزينة مرحّلًا على حسابها (treasury) — بدل المفتاح الأجنبي.
-- 2) مستند الاسترداد وسطوره (مصادره: دفعات مقدمة غير مستخدمة، إشعارات دائنة غير مطبقة)؛ رقم المستند = رقم سند الخزينة الداخلي (كتحصيلات العملاء وسداد الموردين).
CREATE TABLE pur_ap_entries_new (
  id          INTEGER PRIMARY KEY,
  entry_date  TEXT NOT NULL CHECK (date(entry_date) IS entry_date),
  due_date    TEXT CHECK (due_date IS NULL OR date(due_date) IS due_date),
  branch_id   INTEGER NOT NULL REFERENCES branches (id),
  supplier_id INTEGER NOT NULL REFERENCES pur_suppliers (id),
  ledger      TEXT NOT NULL CHECK (ledger IN ('ap', 'advance')),
  doc_kind    TEXT NOT NULL CHECK (doc_kind IN ('invoice', 'debit_note', 'credit_note', 'payment', 'advance', 'settlement', 'fx', 'reversal', 'refund')),
  doc_id      INTEGER NOT NULL,
  doc_number  TEXT NOT NULL CHECK (length(doc_number) BETWEEN 1 AND 80),
  account_id  INTEGER NOT NULL REFERENCES accounts (id),
  currency_id INTEGER NOT NULL REFERENCES currencies (id),
  debit_fc    TEXT NOT NULL DEFAULT '0' CHECK ((debit_fc = '0' OR ((debit_fc GLOB '[1-9]*' OR debit_fc GLOB '0.[0-9]*') AND debit_fc NOT GLOB '*[^0-9.]*' AND debit_fc NOT GLOB '*.*.*' AND debit_fc NOT GLOB '*.' AND debit_fc NOT GLOB '*.*0' AND (instr(debit_fc, '.') = 0 OR length(debit_fc) - instr(debit_fc, '.') <= 8) AND (CASE WHEN instr(debit_fc, '.') = 0 THEN length(debit_fc) ELSE instr(debit_fc, '.') - 1 END) <= 20))),
  credit_fc   TEXT NOT NULL DEFAULT '0' CHECK ((credit_fc = '0' OR ((credit_fc GLOB '[1-9]*' OR credit_fc GLOB '0.[0-9]*') AND credit_fc NOT GLOB '*[^0-9.]*' AND credit_fc NOT GLOB '*.*.*' AND credit_fc NOT GLOB '*.' AND credit_fc NOT GLOB '*.*0' AND (instr(credit_fc, '.') = 0 OR length(credit_fc) - instr(credit_fc, '.') <= 8) AND (CASE WHEN instr(credit_fc, '.') = 0 THEN length(credit_fc) ELSE instr(credit_fc, '.') - 1 END) <= 20))),
  debit       TEXT NOT NULL DEFAULT '0' CHECK ((debit = '0' OR ((debit GLOB '[1-9]*' OR debit GLOB '0.[0-9]*') AND debit NOT GLOB '*[^0-9.]*' AND debit NOT GLOB '*.*.*' AND debit NOT GLOB '*.' AND debit NOT GLOB '*.*0' AND (instr(debit, '.') = 0 OR length(debit) - instr(debit, '.') <= 8) AND (CASE WHEN instr(debit, '.') = 0 THEN length(debit) ELSE instr(debit, '.') - 1 END) <= 20))),
  credit      TEXT NOT NULL DEFAULT '0' CHECK ((credit = '0' OR ((credit GLOB '[1-9]*' OR credit GLOB '0.[0-9]*') AND credit NOT GLOB '*[^0-9.]*' AND credit NOT GLOB '*.*.*' AND credit NOT GLOB '*.' AND credit NOT GLOB '*.*0' AND (instr(credit, '.') = 0 OR length(credit) - instr(credit, '.') <= 8) AND (CASE WHEN instr(credit, '.') = 0 THEN length(credit) ELSE instr(credit, '.') - 1 END) <= 20))),
  journal_id  INTEGER,
  description TEXT CHECK (description IS NULL OR length(description) <= 300),
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  gl_source   TEXT NOT NULL DEFAULT 'purchasing' CHECK (gl_source IN ('purchasing', 'treasury')),
  CHECK (NOT (debit = '0' AND credit = '0' AND debit_fc = '0' AND credit_fc = '0'))
) STRICT;
INSERT INTO pur_ap_entries_new (id, entry_date, due_date, branch_id, supplier_id, ledger, doc_kind, doc_id, doc_number, account_id, currency_id, debit_fc, credit_fc, debit, credit, journal_id, description, created_at, gl_source) SELECT id, entry_date, due_date, branch_id, supplier_id, ledger, doc_kind, doc_id, doc_number, account_id, currency_id, debit_fc, credit_fc, debit, credit, journal_id, description, created_at, 'purchasing' FROM pur_ap_entries;
-- legacy_alter_table: إعادة التسمية لا تعيد فحص triggers جداول أخرى تشير إلى pur_ap_entries بالاسم (تبقى صحيحة بعد الإعادة)
PRAGMA legacy_alter_table = ON;
DROP TABLE pur_ap_entries;
ALTER TABLE pur_ap_entries_new RENAME TO pur_ap_entries;
PRAGMA legacy_alter_table = OFF;
CREATE INDEX pur_ap_entries_supplier ON pur_ap_entries (supplier_id, ledger, entry_date);
CREATE INDEX pur_ap_entries_account ON pur_ap_entries (account_id, branch_id, entry_date);
CREATE INDEX pur_ap_entries_doc ON pur_ap_entries (doc_kind, doc_id);
CREATE TRIGGER pur_ap_entries_no_update BEFORE UPDATE ON pur_ap_entries BEGIN SELECT RAISE(ABORT, 'supplier account entries are immutable; post a document instead'); END;
CREATE TRIGGER pur_ap_entries_no_delete BEFORE DELETE ON pur_ap_entries BEGIN SELECT RAISE(ABORT, 'supplier account entries are immutable; post a document instead'); END;
CREATE TRIGGER pur_ap_entries_insert_rules BEFORE INSERT ON pur_ap_entries
BEGIN
  SELECT RAISE(ABORT, 'supplier account entries follow a posted journal') WHERE NEW.gl_source = 'purchasing' AND NEW.journal_id IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM pur_journals WHERE id = NEW.journal_id AND gl_number IS NOT NULL);
  SELECT RAISE(ABORT, 'supplier account entries follow a posted treasury journal') WHERE NEW.gl_source = 'treasury'
    AND NOT EXISTS (SELECT 1 FROM trs_journals j JOIN trs_gl_lines l ON l.journal_id = j.id WHERE j.id = NEW.journal_id AND j.gl_number IS NOT NULL AND l.account_id = NEW.account_id);
END;

CREATE TABLE pur_refunds (
  id               INTEGER PRIMARY KEY,
  number           TEXT UNIQUE CHECK (number IS NULL OR length(number) BETWEEN 3 AND 80),
  series_id        INTEGER REFERENCES document_series (id),
  fiscal_year_id   INTEGER REFERENCES fiscal_years (id),
  branch_id        INTEGER NOT NULL REFERENCES branches (id),
  supplier_id      INTEGER NOT NULL REFERENCES pur_suppliers (id),
  treasury_id      INTEGER NOT NULL REFERENCES treasuries (id),
  refund_date      TEXT NOT NULL CHECK (date(refund_date) IS refund_date),
  method           TEXT NOT NULL CHECK (method IN ('cash', 'transfer', 'cheque', 'deposit', 'card', 'other')),
  payment_method_id INTEGER REFERENCES payment_methods (id),
  currency_id      INTEGER NOT NULL REFERENCES currencies (id),
  amount           TEXT NOT NULL CHECK (amount <> '0' AND (amount = '0' OR ((amount GLOB '[1-9]*' OR amount GLOB '0.[0-9]*') AND amount NOT GLOB '*[^0-9.]*' AND amount NOT GLOB '*.*.*' AND amount NOT GLOB '*.' AND amount NOT GLOB '*.*0' AND (instr(amount, '.') = 0 OR length(amount) - instr(amount, '.') <= 8) AND (CASE WHEN instr(amount, '.') = 0 THEN length(amount) ELSE instr(amount, '.') - 1 END) <= 20))),
  base_amount      TEXT CHECK (base_amount IS NULL OR ((base_amount = '0' OR ((base_amount GLOB '[1-9]*' OR base_amount GLOB '0.[0-9]*') AND base_amount NOT GLOB '*[^0-9.]*' AND base_amount NOT GLOB '*.*.*' AND base_amount NOT GLOB '*.' AND base_amount NOT GLOB '*.*0' AND (instr(base_amount, '.') = 0 OR length(base_amount) - instr(base_amount, '.') <= 8) AND (CASE WHEN instr(base_amount, '.') = 0 THEN length(base_amount) ELSE instr(base_amount, '.') - 1 END) <= 20)))),
  source_base      TEXT CHECK (source_base IS NULL OR ((source_base = '0' OR ((source_base GLOB '[1-9]*' OR source_base GLOB '0.[0-9]*') AND source_base NOT GLOB '*[^0-9.]*' AND source_base NOT GLOB '*.*.*' AND source_base NOT GLOB '*.' AND source_base NOT GLOB '*.*0' AND (instr(source_base, '.') = 0 OR length(source_base) - instr(source_base, '.') <= 8) AND (CASE WHEN instr(source_base, '.') = 0 THEN length(source_base) ELSE instr(source_base, '.') - 1 END) <= 20)))),
  rate             TEXT CHECK ((rate = '0' OR ((rate GLOB '[1-9]*' OR rate GLOB '0.[0-9]*') AND rate NOT GLOB '*[^0-9.]*' AND rate NOT GLOB '*.*.*' AND rate NOT GLOB '*.' AND rate NOT GLOB '*.*0' AND (instr(rate, '.') = 0 OR length(rate) - instr(rate, '.') <= 8) AND (CASE WHEN instr(rate, '.') = 0 THEN length(rate) ELSE instr(rate, '.') - 1 END) <= 12))),                 -- نسبة مئوية (14 = 14%) ,
  reference        TEXT CHECK (reference IS NULL OR length(trim(reference)) BETWEEN 1 AND 60),
  cheque_no        TEXT CHECK (cheque_no IS NULL OR length(trim(cheque_no)) BETWEEN 1 AND 40),
  cheque_bank      TEXT CHECK (cheque_bank IS NULL OR length(cheque_bank) <= 120),
  cheque_due_date  TEXT CHECK (cheque_due_date IS NULL OR date(cheque_due_date) IS cheque_due_date),
  reason           TEXT NOT NULL CHECK (length(reason) BETWEEN 3 AND 500),
  override_reason  TEXT CHECK (override_reason IS NULL OR length(override_reason) BETWEEN 3 AND 500),
  notes            TEXT CHECK (notes IS NULL OR length(notes) <= 1000),
  status           TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'posted', 'reversed', 'cancelled')),
  voucher_id       INTEGER REFERENCES trs_vouchers (id),
  fx_journal_id    INTEGER REFERENCES pur_journals (id),
  reversal_reason  TEXT CHECK (reversal_reason IS NULL OR length(reversal_reason) BETWEEN 3 AND 500),
  reversal_date    TEXT CHECK (reversal_date IS NULL OR date(reversal_date) IS reversal_date),
  created_by       INTEGER NOT NULL,
  created_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  posted_by        INTEGER, posted_at TEXT, reversed_by INTEGER, reversed_at TEXT,
  CHECK ((status IN ('posted', 'reversed')) = (number IS NOT NULL AND voucher_id IS NOT NULL AND base_amount IS NOT NULL))
) STRICT;
CREATE INDEX pur_refunds_supplier ON pur_refunds (supplier_id, refund_date);
CREATE TRIGGER pur_refunds_no_delete BEFORE DELETE ON pur_refunds BEGIN SELECT RAISE(ABORT, 'refunds are cancelled or reversed, never deleted'); END;
CREATE TRIGGER pur_refunds_frozen BEFORE UPDATE ON pur_refunds WHEN OLD.status IN ('reversed', 'cancelled')
  OR (OLD.status = 'posted' AND NOT (NEW.status = 'reversed' AND NEW.number = OLD.number AND NEW.amount = OLD.amount AND NEW.base_amount = OLD.base_amount AND NEW.voucher_id = OLD.voucher_id))
BEGIN SELECT RAISE(ABORT, 'posted refunds are immutable (reverse them)'); END;
CREATE TABLE pur_refund_lines (
  id          INTEGER PRIMARY KEY,
  refund_id   INTEGER NOT NULL REFERENCES pur_refunds (id),
  payment_id  INTEGER REFERENCES pur_payments (id),
  credit_id   INTEGER REFERENCES pur_invoices (id),
  amount      TEXT NOT NULL CHECK (amount <> '0' AND (amount = '0' OR ((amount GLOB '[1-9]*' OR amount GLOB '0.[0-9]*') AND amount NOT GLOB '*[^0-9.]*' AND amount NOT GLOB '*.*.*' AND amount NOT GLOB '*.' AND amount NOT GLOB '*.*0' AND (instr(amount, '.') = 0 OR length(amount) - instr(amount, '.') <= 8) AND (CASE WHEN instr(amount, '.') = 0 THEN length(amount) ELSE instr(amount, '.') - 1 END) <= 20))),
  source_base TEXT CHECK (source_base IS NULL OR ((source_base = '0' OR ((source_base GLOB '[1-9]*' OR source_base GLOB '0.[0-9]*') AND source_base NOT GLOB '*[^0-9.]*' AND source_base NOT GLOB '*.*.*' AND source_base NOT GLOB '*.' AND source_base NOT GLOB '*.*0' AND (instr(source_base, '.') = 0 OR length(source_base) - instr(source_base, '.') <= 8) AND (CASE WHEN instr(source_base, '.') = 0 THEN length(source_base) ELSE instr(source_base, '.') - 1 END) <= 20)))),
  CHECK ((payment_id IS NOT NULL) + (credit_id IS NOT NULL) = 1)
) STRICT;
CREATE INDEX pur_refund_lines_refund ON pur_refund_lines (refund_id);
CREATE INDEX pur_refund_lines_payment ON pur_refund_lines (payment_id);
CREATE INDEX pur_refund_lines_credit ON pur_refund_lines (credit_id);
CREATE TRIGGER pur_refund_lines_draft_only BEFORE UPDATE ON pur_refund_lines WHEN (SELECT status FROM pur_refunds WHERE id = OLD.refund_id) <> 'draft' OR NEW.refund_id <> OLD.refund_id
BEGIN SELECT RAISE(ABORT, 'refund lines change only while draft'); END;
CREATE TRIGGER pur_refund_lines_no_delete BEFORE DELETE ON pur_refund_lines WHEN (SELECT status FROM pur_refunds WHERE id = OLD.refund_id) <> 'draft'
BEGIN SELECT RAISE(ABORT, 'refund lines change only while draft'); END;


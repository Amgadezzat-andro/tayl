-- TAYL v1.3.0 (الإغلاق — A1) — رد الرصيد الدائن للعميل نقدًا.
-- 1) دفتر العملاء: نوع حركة جديد 'refund' — قيد CHECK ثابت ⇒ إعادة بناء الجدول (طرفي: لا تشير إليه جداول أخرى)، بنفس الأعمدة والقيم حرفيًا
--    ونفس الفهارس والـ triggers. لا يتغير أي صف.
-- 2) مستند الرد وسطوره (مصادره: سندات تحصيل غير مخصصة، إشعارات دائنة، مردودات)؛ رقم المستند = رقم سند الخزينة الداخلي (كتحصيلات العملاء وسداد الموردين).
CREATE TABLE sal_ar_entries_new (
  id          INTEGER PRIMARY KEY,
  entry_date  TEXT NOT NULL CHECK (date(entry_date) IS entry_date),
  due_date    TEXT CHECK (due_date IS NULL OR date(due_date) IS due_date),
  branch_id   INTEGER NOT NULL REFERENCES branches (id),
  customer_id INTEGER NOT NULL REFERENCES sal_customers (id),
  doc_kind    TEXT NOT NULL CHECK (doc_kind IN ('invoice', 'debit_note', 'credit_note', 'return', 'receipt', 'fx', 'bounce', 'reversal', 'refund')),
  doc_id      INTEGER NOT NULL,
  doc_number  TEXT NOT NULL CHECK (length(doc_number) BETWEEN 1 AND 80),
  account_id  INTEGER NOT NULL REFERENCES accounts (id),
  currency_id INTEGER NOT NULL REFERENCES currencies (id),
  debit_fc    TEXT NOT NULL DEFAULT '0' CHECK ((debit_fc = '0' OR ((debit_fc GLOB '[1-9]*' OR debit_fc GLOB '0.[0-9]*') AND debit_fc NOT GLOB '*[^0-9.]*' AND debit_fc NOT GLOB '*.*.*' AND debit_fc NOT GLOB '*.' AND debit_fc NOT GLOB '*.*0' AND (instr(debit_fc, '.') = 0 OR length(debit_fc) - instr(debit_fc, '.') <= 8) AND (CASE WHEN instr(debit_fc, '.') = 0 THEN length(debit_fc) ELSE instr(debit_fc, '.') - 1 END) <= 20))),
  credit_fc   TEXT NOT NULL DEFAULT '0' CHECK ((credit_fc = '0' OR ((credit_fc GLOB '[1-9]*' OR credit_fc GLOB '0.[0-9]*') AND credit_fc NOT GLOB '*[^0-9.]*' AND credit_fc NOT GLOB '*.*.*' AND credit_fc NOT GLOB '*.' AND credit_fc NOT GLOB '*.*0' AND (instr(credit_fc, '.') = 0 OR length(credit_fc) - instr(credit_fc, '.') <= 8) AND (CASE WHEN instr(credit_fc, '.') = 0 THEN length(credit_fc) ELSE instr(credit_fc, '.') - 1 END) <= 20))),
  debit       TEXT NOT NULL DEFAULT '0' CHECK ((debit = '0' OR ((debit GLOB '[1-9]*' OR debit GLOB '0.[0-9]*') AND debit NOT GLOB '*[^0-9.]*' AND debit NOT GLOB '*.*.*' AND debit NOT GLOB '*.' AND debit NOT GLOB '*.*0' AND (instr(debit, '.') = 0 OR length(debit) - instr(debit, '.') <= 8) AND (CASE WHEN instr(debit, '.') = 0 THEN length(debit) ELSE instr(debit, '.') - 1 END) <= 20))),
  credit      TEXT NOT NULL DEFAULT '0' CHECK ((credit = '0' OR ((credit GLOB '[1-9]*' OR credit GLOB '0.[0-9]*') AND credit NOT GLOB '*[^0-9.]*' AND credit NOT GLOB '*.*.*' AND credit NOT GLOB '*.' AND credit NOT GLOB '*.*0' AND (instr(credit, '.') = 0 OR length(credit) - instr(credit, '.') <= 8) AND (CASE WHEN instr(credit, '.') = 0 THEN length(credit) ELSE instr(credit, '.') - 1 END) <= 20))),
  gl_source   TEXT NOT NULL CHECK (gl_source IN ('sales', 'treasury')),
  journal_id  INTEGER NOT NULL,
  description TEXT CHECK (description IS NULL OR length(description) <= 300),
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  CHECK (NOT (debit = '0' AND credit = '0' AND debit_fc = '0' AND credit_fc = '0'))
) STRICT;
INSERT INTO sal_ar_entries_new (id, entry_date, due_date, branch_id, customer_id, doc_kind, doc_id, doc_number, account_id, currency_id, debit_fc, credit_fc, debit, credit, gl_source, journal_id, description, created_at) SELECT id, entry_date, due_date, branch_id, customer_id, doc_kind, doc_id, doc_number, account_id, currency_id, debit_fc, credit_fc, debit, credit, gl_source, journal_id, description, created_at FROM sal_ar_entries;
-- legacy_alter_table: إعادة التسمية لا تعيد فحص triggers جداول أخرى تشير إلى sal_ar_entries بالاسم (تبقى صحيحة بعد الإعادة)
PRAGMA legacy_alter_table = ON;
DROP TABLE sal_ar_entries;
ALTER TABLE sal_ar_entries_new RENAME TO sal_ar_entries;
PRAGMA legacy_alter_table = OFF;
CREATE INDEX sal_ar_entries_customer ON sal_ar_entries (customer_id, entry_date);
CREATE INDEX sal_ar_entries_account ON sal_ar_entries (account_id, branch_id, entry_date);
CREATE INDEX sal_ar_entries_doc ON sal_ar_entries (doc_kind, doc_id);
CREATE INDEX sal_ar_entries_journal ON sal_ar_entries (gl_source, journal_id);
CREATE TRIGGER sal_ar_entries_no_update BEFORE UPDATE ON sal_ar_entries BEGIN SELECT RAISE(ABORT, 'customer account entries are immutable; post a document instead'); END;
CREATE TRIGGER sal_ar_entries_no_delete BEFORE DELETE ON sal_ar_entries BEGIN SELECT RAISE(ABORT, 'customer account entries are immutable; post a document instead'); END;
CREATE TRIGGER sal_ar_entries_insert_rules BEFORE INSERT ON sal_ar_entries
BEGIN
  SELECT RAISE(ABORT, 'customer account entries follow a posted sales journal') WHERE NEW.gl_source = 'sales'
    AND NOT EXISTS (SELECT 1 FROM sal_journals j JOIN sal_gl_lines l ON l.journal_id = j.id WHERE j.id = NEW.journal_id AND j.gl_number IS NOT NULL AND l.account_id = NEW.account_id);
  SELECT RAISE(ABORT, 'customer account entries follow a posted treasury journal') WHERE NEW.gl_source = 'treasury'
    AND NOT EXISTS (SELECT 1 FROM trs_journals j JOIN trs_gl_lines l ON l.journal_id = j.id WHERE j.id = NEW.journal_id AND j.gl_number IS NOT NULL AND l.account_id = NEW.account_id);
END;

CREATE TABLE sal_refunds (
  id               INTEGER PRIMARY KEY,
  number           TEXT UNIQUE CHECK (number IS NULL OR length(number) BETWEEN 3 AND 80),
  series_id        INTEGER REFERENCES document_series (id),
  fiscal_year_id   INTEGER REFERENCES fiscal_years (id),
  branch_id        INTEGER NOT NULL REFERENCES branches (id),
  customer_id      INTEGER NOT NULL REFERENCES sal_customers (id),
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
  ar_account_id    INTEGER REFERENCES accounts (id),
  fx_journal_id    INTEGER REFERENCES sal_journals (id),
  reversal_reason  TEXT CHECK (reversal_reason IS NULL OR length(reversal_reason) BETWEEN 3 AND 500),
  reversal_date    TEXT CHECK (reversal_date IS NULL OR date(reversal_date) IS reversal_date),
  created_by       INTEGER NOT NULL,
  created_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  posted_by        INTEGER, posted_at TEXT, reversed_by INTEGER, reversed_at TEXT,
  CHECK ((status IN ('posted', 'reversed')) = (number IS NOT NULL AND voucher_id IS NOT NULL AND base_amount IS NOT NULL))
) STRICT;
CREATE INDEX sal_refunds_customer ON sal_refunds (customer_id, refund_date);
CREATE TRIGGER sal_refunds_no_delete BEFORE DELETE ON sal_refunds BEGIN SELECT RAISE(ABORT, 'refunds are cancelled or reversed, never deleted'); END;
CREATE TRIGGER sal_refunds_frozen BEFORE UPDATE ON sal_refunds WHEN OLD.status IN ('reversed', 'cancelled')
  OR (OLD.status = 'posted' AND NOT (NEW.status = 'reversed' AND NEW.number = OLD.number AND NEW.amount = OLD.amount AND NEW.base_amount = OLD.base_amount AND NEW.voucher_id = OLD.voucher_id))
BEGIN SELECT RAISE(ABORT, 'posted refunds are immutable (reverse them)'); END;
CREATE TABLE sal_refund_lines (
  id          INTEGER PRIMARY KEY,
  refund_id   INTEGER NOT NULL REFERENCES sal_refunds (id),
  receipt_id  INTEGER REFERENCES sal_receipts (id),
  credit_id   INTEGER REFERENCES sal_invoices (id),
  return_id   INTEGER REFERENCES sal_returns (id),
  amount      TEXT NOT NULL CHECK (amount <> '0' AND (amount = '0' OR ((amount GLOB '[1-9]*' OR amount GLOB '0.[0-9]*') AND amount NOT GLOB '*[^0-9.]*' AND amount NOT GLOB '*.*.*' AND amount NOT GLOB '*.' AND amount NOT GLOB '*.*0' AND (instr(amount, '.') = 0 OR length(amount) - instr(amount, '.') <= 8) AND (CASE WHEN instr(amount, '.') = 0 THEN length(amount) ELSE instr(amount, '.') - 1 END) <= 20))),
  source_base TEXT CHECK (source_base IS NULL OR ((source_base = '0' OR ((source_base GLOB '[1-9]*' OR source_base GLOB '0.[0-9]*') AND source_base NOT GLOB '*[^0-9.]*' AND source_base NOT GLOB '*.*.*' AND source_base NOT GLOB '*.' AND source_base NOT GLOB '*.*0' AND (instr(source_base, '.') = 0 OR length(source_base) - instr(source_base, '.') <= 8) AND (CASE WHEN instr(source_base, '.') = 0 THEN length(source_base) ELSE instr(source_base, '.') - 1 END) <= 20)))),
  CHECK ((receipt_id IS NOT NULL) + (credit_id IS NOT NULL) + (return_id IS NOT NULL) = 1)
) STRICT;
CREATE INDEX sal_refund_lines_refund ON sal_refund_lines (refund_id);
CREATE INDEX sal_refund_lines_receipt ON sal_refund_lines (receipt_id);
CREATE INDEX sal_refund_lines_credit ON sal_refund_lines (credit_id);
CREATE INDEX sal_refund_lines_return ON sal_refund_lines (return_id);
CREATE TRIGGER sal_refund_lines_draft_only BEFORE UPDATE ON sal_refund_lines WHEN (SELECT status FROM sal_refunds WHERE id = OLD.refund_id) <> 'draft' OR NEW.refund_id <> OLD.refund_id
BEGIN SELECT RAISE(ABORT, 'refund lines change only while draft'); END;
CREATE TRIGGER sal_refund_lines_no_delete BEFORE DELETE ON sal_refund_lines WHEN (SELECT status FROM sal_refunds WHERE id = OLD.refund_id) <> 'draft'
BEGIN SELECT RAISE(ABORT, 'refund lines change only while draft'); END;


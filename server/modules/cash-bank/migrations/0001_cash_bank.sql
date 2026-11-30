-- TAYL Phase 8 (0.9.0) — الخزينة والبنوك: السندات، التحويلات، الشيكات، دفتر الخزينة/البنك، كشوف الحساب والتسوية البنكية.
-- لا تُعدَّل بعد التطبيق؛ أي تغيير = ترحيل جديد. لا رصيد مخزن في أي حقل: رصيد كل خزينة/بنك مشتق من trs_moves المرتبطة بقيودها.
-- كل قيد عبر services.ledger.post() (مصدر سادس treasury). دفعات الموردين تبقى قيودها في المشتريات وتُسجَّل حركتها في الدفتر مرتبطة بقيدها نفسه.

-- ── الإعدادات والربط المحاسبي (صف واحد) ──
CREATE TABLE trs_settings (
  id                              INTEGER PRIMARY KEY CHECK (id = 1),
  cheques_in_account_id           INTEGER REFERENCES accounts (id),   -- شيكات تحت التحصيل (أصل)
  cheques_out_account_id          INTEGER REFERENCES accounts (id),   -- شيكات صادرة مستحقة (التزام)
  transit_account_id              INTEGER REFERENCES accounts (id),   -- تحويلات بالطريق
  bank_fees_account_id            INTEGER REFERENCES accounts (id),
  fx_gain_account_id              INTEGER REFERENCES accounts (id),
  fx_loss_account_id              INTEGER REFERENCES accounts (id),
  unallocated_account_id          INTEGER REFERENCES accounts (id),   -- مقبوضات غير مخصصة/معلقة (لا تتحول إيرادًا تلقائيًا)
  require_payment_approval        INTEGER NOT NULL DEFAULT 0 CHECK (require_payment_approval IN (0, 1)),
  transfers_in_transit            INTEGER NOT NULL DEFAULT 1 CHECK (transfers_in_transit IN (0, 1)),
  duplicate_reference_policy      TEXT NOT NULL DEFAULT 'block' CHECK (duplicate_reference_policy IN ('block', 'warn')),
  rate_type                       TEXT NOT NULL DEFAULT 'average' CHECK (rate_type IN ('buy', 'sell', 'average')),
  match_days                      INTEGER NOT NULL DEFAULT 7 CHECK (match_days BETWEEN 0 AND 90),
  updated_at                      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
) STRICT;
INSERT INTO trs_settings (id) VALUES (1);
CREATE TRIGGER trs_settings_no_delete BEFORE DELETE ON trs_settings BEGIN SELECT RAISE(ABORT, 'treasury settings row is fixed'); END;

-- ── ملف الخزينة/البنك (امتداد لتعريف الخزائن الحالي دون تعديل جدوله) ──
CREATE TABLE trs_profiles (
  treasury_id       INTEGER PRIMARY KEY REFERENCES treasuries (id),
  custodian_user_id INTEGER REFERENCES users (id),
  bank_branch       TEXT CHECK (bank_branch IS NULL OR length(bank_branch) <= 120),
  swift             TEXT CHECK (swift IS NULL OR length(swift) BETWEEN 8 AND 11),
  account_holder    TEXT CHECK (account_holder IS NULL OR length(account_holder) <= 200),
  allow_overdraft   INTEGER NOT NULL DEFAULT 0 CHECK (allow_overdraft IN (0, 1)),
  overdraft_limit   TEXT CHECK (overdraft_limit IS NULL OR ((overdraft_limit = '0' OR ((overdraft_limit GLOB '[1-9]*' OR overdraft_limit GLOB '0.[0-9]*') AND overdraft_limit NOT GLOB '*[^0-9.]*' AND overdraft_limit NOT GLOB '*.*.*' AND overdraft_limit NOT GLOB '*.' AND overdraft_limit NOT GLOB '*.*0' AND (instr(overdraft_limit, '.') = 0 OR length(overdraft_limit) - instr(overdraft_limit, '.') <= 8) AND (CASE WHEN instr(overdraft_limit, '.') = 0 THEN length(overdraft_limit) ELSE instr(overdraft_limit, '.') - 1 END) <= 20)))),
  notes             TEXT CHECK (notes IS NULL OR length(notes) <= 500),
  updated_at        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  CHECK (allow_overdraft = 1 OR overdraft_limit IS NULL)
) STRICT;
CREATE TRIGGER trs_profiles_no_delete BEFORE DELETE ON trs_profiles BEGIN SELECT RAISE(ABORT, 'treasury profiles are kept'); END;
-- لا تغيير للحساب المحاسبي أو العملة أو الفرع لخزينة لها حركات في الدفتر (قاعدة ثانية بعد الخدمة)
CREATE TRIGGER treasuries_locked_after_moves BEFORE UPDATE OF account_id, currency_id, branch_id, kind ON treasuries
WHEN EXISTS (SELECT 1 FROM trs_moves WHERE treasury_id = OLD.id)
  AND (NEW.account_id IS NOT OLD.account_id OR NEW.currency_id <> OLD.currency_id OR NEW.branch_id <> OLD.branch_id OR NEW.kind <> OLD.kind)
BEGIN SELECT RAISE(ABORT, 'treasury with book movements: account, currency, branch and kind are fixed'); END;
CREATE TRIGGER treasuries_no_delete_moves BEFORE DELETE ON treasuries WHEN EXISTS (SELECT 1 FROM trs_moves WHERE treasury_id = OLD.id)
BEGIN SELECT RAISE(ABORT, 'treasury has movements; deactivate instead'); END;

-- ── قيود الخزينة: رأس لكل قيد يُرسل إلى services.ledger.post() وسطوره كما أُرسلت ──
CREATE TABLE trs_journals (
  id               INTEGER PRIMARY KEY,
  source_kind      TEXT NOT NULL CHECK (source_kind IN ('receipt', 'payment', 'transfer', 'cheque', 'reversal')),
  source_id        INTEGER NOT NULL,
  branch_id        INTEGER NOT NULL REFERENCES branches (id),
  entry_date       TEXT NOT NULL CHECK (date(entry_date) IS entry_date),
  description      TEXT NOT NULL CHECK (length(description) BETWEEN 1 AND 300),
  reverses_id      INTEGER UNIQUE REFERENCES trs_journals (id),
  gl_number        TEXT UNIQUE CHECK (gl_number IS NULL OR length(gl_number) BETWEEN 3 AND 80),
  gl_total         TEXT CHECK (gl_total IS NULL OR ((gl_total = '0' OR ((gl_total GLOB '[1-9]*' OR gl_total GLOB '0.[0-9]*') AND gl_total NOT GLOB '*[^0-9.]*' AND gl_total NOT GLOB '*.*.*' AND gl_total NOT GLOB '*.' AND gl_total NOT GLOB '*.*0' AND (instr(gl_total, '.') = 0 OR length(gl_total) - instr(gl_total, '.') <= 8) AND (CASE WHEN instr(gl_total, '.') = 0 THEN length(gl_total) ELSE instr(gl_total, '.') - 1 END) <= 20)))),
  fiscal_period_id INTEGER REFERENCES fiscal_periods (id),
  created_by       INTEGER NOT NULL,
  created_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  CHECK ((gl_number IS NULL) = (gl_total IS NULL))
) STRICT;
CREATE INDEX trs_journals_source ON trs_journals (source_kind, source_id);
CREATE TRIGGER trs_journals_no_delete BEFORE DELETE ON trs_journals BEGIN SELECT RAISE(ABORT, 'treasury journals are immutable'); END;
CREATE TRIGGER trs_journals_update_rules BEFORE UPDATE ON trs_journals
BEGIN
  SELECT RAISE(ABORT, 'treasury journals are immutable') WHERE NOT (OLD.gl_number IS NULL AND NEW.gl_number IS NOT NULL
    AND NEW.source_kind = OLD.source_kind AND NEW.source_id = OLD.source_id AND NEW.branch_id = OLD.branch_id AND NEW.entry_date = OLD.entry_date AND NEW.reverses_id IS OLD.reverses_id);
END;
CREATE TABLE trs_gl_lines (
  id             INTEGER PRIMARY KEY,
  journal_id     INTEGER NOT NULL REFERENCES trs_journals (id),
  line_no        INTEGER NOT NULL CHECK (line_no >= 1),
  role           TEXT NOT NULL CHECK (role IN ('treasury', 'counter', 'cheques_in', 'cheques_out', 'transit', 'fees', 'fx', 'unallocated', 'opening')),
  account_id     INTEGER NOT NULL REFERENCES accounts (id),
  cost_center_id INTEGER REFERENCES cost_centers (id),
  currency_id    INTEGER NOT NULL REFERENCES currencies (id),
  rate           TEXT NOT NULL CHECK ((rate <> '0' AND (rate = '0' OR ((rate GLOB '[1-9]*' OR rate GLOB '0.[0-9]*') AND rate NOT GLOB '*[^0-9.]*' AND rate NOT GLOB '*.*.*' AND rate NOT GLOB '*.' AND rate NOT GLOB '*.*0' AND (instr(rate, '.') = 0 OR length(rate) - instr(rate, '.') <= 12) AND (CASE WHEN instr(rate, '.') = 0 THEN length(rate) ELSE instr(rate, '.') - 1 END) <= 12)))),
  rate_source    TEXT NOT NULL CHECK (rate_source IN ('base', 'table', 'manual')),
  debit_fc       TEXT NOT NULL DEFAULT '0' CHECK ((debit_fc = '0' OR ((debit_fc GLOB '[1-9]*' OR debit_fc GLOB '0.[0-9]*') AND debit_fc NOT GLOB '*[^0-9.]*' AND debit_fc NOT GLOB '*.*.*' AND debit_fc NOT GLOB '*.' AND debit_fc NOT GLOB '*.*0' AND (instr(debit_fc, '.') = 0 OR length(debit_fc) - instr(debit_fc, '.') <= 8) AND (CASE WHEN instr(debit_fc, '.') = 0 THEN length(debit_fc) ELSE instr(debit_fc, '.') - 1 END) <= 20))),
  credit_fc      TEXT NOT NULL DEFAULT '0' CHECK ((credit_fc = '0' OR ((credit_fc GLOB '[1-9]*' OR credit_fc GLOB '0.[0-9]*') AND credit_fc NOT GLOB '*[^0-9.]*' AND credit_fc NOT GLOB '*.*.*' AND credit_fc NOT GLOB '*.' AND credit_fc NOT GLOB '*.*0' AND (instr(credit_fc, '.') = 0 OR length(credit_fc) - instr(credit_fc, '.') <= 8) AND (CASE WHEN instr(credit_fc, '.') = 0 THEN length(credit_fc) ELSE instr(credit_fc, '.') - 1 END) <= 20))),
  debit          TEXT NOT NULL DEFAULT '0' CHECK ((debit = '0' OR ((debit GLOB '[1-9]*' OR debit GLOB '0.[0-9]*') AND debit NOT GLOB '*[^0-9.]*' AND debit NOT GLOB '*.*.*' AND debit NOT GLOB '*.' AND debit NOT GLOB '*.*0' AND (instr(debit, '.') = 0 OR length(debit) - instr(debit, '.') <= 8) AND (CASE WHEN instr(debit, '.') = 0 THEN length(debit) ELSE instr(debit, '.') - 1 END) <= 20))),
  credit         TEXT NOT NULL DEFAULT '0' CHECK ((credit = '0' OR ((credit GLOB '[1-9]*' OR credit GLOB '0.[0-9]*') AND credit NOT GLOB '*[^0-9.]*' AND credit NOT GLOB '*.*.*' AND credit NOT GLOB '*.' AND credit NOT GLOB '*.*0' AND (instr(credit, '.') = 0 OR length(credit) - instr(credit, '.') <= 8) AND (CASE WHEN instr(credit, '.') = 0 THEN length(credit) ELSE instr(credit, '.') - 1 END) <= 20))),
  UNIQUE (journal_id, line_no),
  CHECK ((debit = '0') <> (credit = '0')),
  CHECK ((debit_fc = '0') = (debit = '0') AND (credit_fc = '0') = (credit = '0')),
  CHECK (rate_source <> 'base' OR (rate = '1' AND debit_fc = debit AND credit_fc = credit))
) STRICT;
CREATE INDEX trs_gl_lines_journal ON trs_gl_lines (journal_id);
CREATE TRIGGER trs_gl_lines_insert_rules BEFORE INSERT ON trs_gl_lines
WHEN NOT EXISTS (SELECT 1 FROM trs_journals WHERE id = NEW.journal_id AND gl_number IS NULL)
BEGIN SELECT RAISE(ABORT, 'treasury journal lines are written while posting only'); END;
CREATE TRIGGER trs_gl_lines_no_update BEFORE UPDATE ON trs_gl_lines BEGIN SELECT RAISE(ABORT, 'treasury journal lines are immutable'); END;
CREATE TRIGGER trs_gl_lines_no_delete BEFORE DELETE ON trs_gl_lines BEGIN SELECT RAISE(ABORT, 'treasury journal lines are immutable'); END;

-- ── دفتر الخزينة/البنك: حركة لكل أثر على رصيد خزينة/بنك، مرتبطة بقيدها في الأستاذ (مصدره ورقمه) ──
CREATE TABLE trs_moves (
  id              INTEGER PRIMARY KEY,
  treasury_id     INTEGER NOT NULL REFERENCES treasuries (id),
  branch_id       INTEGER NOT NULL REFERENCES branches (id),
  move_date       TEXT NOT NULL CHECK (date(move_date) IS move_date),
  direction       TEXT NOT NULL CHECK (direction IN ('in', 'out')),
  currency_id     INTEGER NOT NULL REFERENCES currencies (id),
  amount_fc       TEXT NOT NULL CHECK ((amount_fc <> '0' AND (amount_fc = '0' OR ((amount_fc GLOB '[1-9]*' OR amount_fc GLOB '0.[0-9]*') AND amount_fc NOT GLOB '*[^0-9.]*' AND amount_fc NOT GLOB '*.*.*' AND amount_fc NOT GLOB '*.' AND amount_fc NOT GLOB '*.*0' AND (instr(amount_fc, '.') = 0 OR length(amount_fc) - instr(amount_fc, '.') <= 8) AND (CASE WHEN instr(amount_fc, '.') = 0 THEN length(amount_fc) ELSE instr(amount_fc, '.') - 1 END) <= 20)))),
  amount_base     TEXT NOT NULL CHECK ((amount_base = '0' OR ((amount_base GLOB '[1-9]*' OR amount_base GLOB '0.[0-9]*') AND amount_base NOT GLOB '*[^0-9.]*' AND amount_base NOT GLOB '*.*.*' AND amount_base NOT GLOB '*.' AND amount_base NOT GLOB '*.*0' AND (instr(amount_base, '.') = 0 OR length(amount_base) - instr(amount_base, '.') <= 8) AND (CASE WHEN instr(amount_base, '.') = 0 THEN length(amount_base) ELSE instr(amount_base, '.') - 1 END) <= 20))),
  source_kind     TEXT NOT NULL CHECK (source_kind IN ('receipt', 'payment', 'transfer_out', 'transfer_in', 'transfer_fee', 'cheque_collect', 'cheque_clear', 'cheque_return', 'supplier_payment', 'reversal')),
  source_id       INTEGER NOT NULL,
  gl_source_type  TEXT NOT NULL CHECK (gl_source_type IN ('treasury', 'purchasing')),
  gl_source_id    INTEGER NOT NULL,
  gl_number       TEXT NOT NULL,
  reference       TEXT CHECK (reference IS NULL OR length(reference) <= 60),
  description     TEXT CHECK (description IS NULL OR length(description) <= 300),
  legacy          INTEGER NOT NULL DEFAULT 0 CHECK (legacy IN (0, 1)),   -- 1 = حركة تاريخية (0.8.0) مربوطة بقيدها الأصلي دون قيد جديد
  reverses_move_id INTEGER UNIQUE REFERENCES trs_moves (id),
  created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
) STRICT;
CREATE INDEX trs_moves_treasury ON trs_moves (treasury_id, move_date, id);
CREATE INDEX trs_moves_source ON trs_moves (source_kind, source_id);
CREATE INDEX trs_moves_gl ON trs_moves (gl_source_type, gl_source_id);
CREATE TRIGGER trs_moves_no_update BEFORE UPDATE ON trs_moves BEGIN SELECT RAISE(ABORT, 'treasury book movements are immutable'); END;
CREATE TRIGGER trs_moves_no_delete BEFORE DELETE ON trs_moves BEGIN SELECT RAISE(ABORT, 'treasury book movements are immutable'); END;
-- كل حركة يقابلها سطر قيد مرحّل في الأستاذ على حساب الخزينة نفسه وبالاتجاه والمبلغ نفسيهما
CREATE TRIGGER trs_moves_insert_rules BEFORE INSERT ON trs_moves
BEGIN
  SELECT RAISE(ABORT, 'book movement must follow a posted ledger line on the treasury account') WHERE NOT EXISTS
    (SELECT 1 FROM gl_entries g JOIN treasuries t ON t.id = NEW.treasury_id
      WHERE g.source_type = NEW.gl_source_type AND g.source_id = NEW.gl_source_id AND g.doc_number = NEW.gl_number AND g.account_id = t.account_id
        AND g.currency_id = NEW.currency_id AND g.posting_date = NEW.move_date
        AND (CASE NEW.direction WHEN 'in' THEN g.debit_fc ELSE g.credit_fc END) = NEW.amount_fc
        AND (CASE NEW.direction WHEN 'in' THEN g.debit ELSE g.credit END) = NEW.amount_base);
  SELECT RAISE(ABORT, 'book movement currency must be the treasury currency') WHERE (SELECT currency_id FROM treasuries WHERE id = NEW.treasury_id) IS NOT NEW.currency_id;
END;

-- ── سندات القبض والصرف ──
CREATE TABLE trs_vouchers (
  id                 INTEGER PRIMARY KEY,
  kind               TEXT NOT NULL CHECK (kind IN ('receipt', 'payment')),
  is_opening         INTEGER NOT NULL DEFAULT 0 CHECK (is_opening IN (0, 1)),
  number             TEXT UNIQUE CHECK (number IS NULL OR length(number) BETWEEN 3 AND 80),
  series_id          INTEGER REFERENCES document_series (id),
  fiscal_year_id     INTEGER REFERENCES fiscal_years (id),
  fiscal_period_id   INTEGER REFERENCES fiscal_periods (id),
  branch_id          INTEGER NOT NULL REFERENCES branches (id),
  treasury_id        INTEGER NOT NULL REFERENCES treasuries (id),
  voucher_date       TEXT NOT NULL CHECK (date(voucher_date) IS voucher_date),
  party_type         TEXT NOT NULL DEFAULT 'other' CHECK (party_type IN ('customer', 'supplier', 'employee', 'other')),
  party_name         TEXT CHECK (party_name IS NULL OR length(party_name) <= 200),
  supplier_id        INTEGER REFERENCES pur_suppliers (id),
  counter_account_id INTEGER REFERENCES accounts (id),
  unallocated        INTEGER NOT NULL DEFAULT 0 CHECK (unallocated IN (0, 1)),   -- قبض غير مخصص ⇒ حساب المعلق من الإعدادات
  cost_center_id     INTEGER REFERENCES cost_centers (id),
  purpose            TEXT NOT NULL CHECK (length(trim(purpose)) BETWEEN 3 AND 300),
  method             TEXT NOT NULL CHECK (method IN ('cash', 'transfer', 'cheque', 'deposit', 'card', 'other')),
  payment_method_id  INTEGER REFERENCES payment_methods (id),
  reference          TEXT CHECK (reference IS NULL OR length(trim(reference)) BETWEEN 1 AND 60),
  cheque_no          TEXT CHECK (cheque_no IS NULL OR length(trim(cheque_no)) BETWEEN 1 AND 40),
  cheque_bank        TEXT CHECK (cheque_bank IS NULL OR length(cheque_bank) <= 120),
  cheque_due_date    TEXT CHECK (cheque_due_date IS NULL OR date(cheque_due_date) IS cheque_due_date),
  currency_id        INTEGER NOT NULL REFERENCES currencies (id),
  rate               TEXT NOT NULL CHECK ((rate <> '0' AND (rate = '0' OR ((rate GLOB '[1-9]*' OR rate GLOB '0.[0-9]*') AND rate NOT GLOB '*[^0-9.]*' AND rate NOT GLOB '*.*.*' AND rate NOT GLOB '*.' AND rate NOT GLOB '*.*0' AND (instr(rate, '.') = 0 OR length(rate) - instr(rate, '.') <= 12) AND (CASE WHEN instr(rate, '.') = 0 THEN length(rate) ELSE instr(rate, '.') - 1 END) <= 12)))),
  rate_id            INTEGER REFERENCES exchange_rates (id),
  rate_source        TEXT NOT NULL CHECK (rate_source IN ('base', 'table', 'manual')),
  rate_reason        TEXT CHECK (rate_reason IS NULL OR length(rate_reason) BETWEEN 3 AND 300),
  amount             TEXT NOT NULL CHECK ((amount <> '0' AND (amount = '0' OR ((amount GLOB '[1-9]*' OR amount GLOB '0.[0-9]*') AND amount NOT GLOB '*[^0-9.]*' AND amount NOT GLOB '*.*.*' AND amount NOT GLOB '*.' AND amount NOT GLOB '*.*0' AND (instr(amount, '.') = 0 OR length(amount) - instr(amount, '.') <= 8) AND (CASE WHEN instr(amount, '.') = 0 THEN length(amount) ELSE instr(amount, '.') - 1 END) <= 20)))),
  base_amount        TEXT CHECK (base_amount IS NULL OR ((base_amount = '0' OR ((base_amount GLOB '[1-9]*' OR base_amount GLOB '0.[0-9]*') AND base_amount NOT GLOB '*[^0-9.]*' AND base_amount NOT GLOB '*.*.*' AND base_amount NOT GLOB '*.' AND base_amount NOT GLOB '*.*0' AND (instr(base_amount, '.') = 0 OR length(base_amount) - instr(base_amount, '.') <= 8) AND (CASE WHEN instr(base_amount, '.') = 0 THEN length(base_amount) ELSE instr(base_amount, '.') - 1 END) <= 20)))),
  override_reason    TEXT CHECK (override_reason IS NULL OR length(override_reason) BETWEEN 3 AND 500),
  status             TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'submitted', 'approved', 'posted', 'reversed', 'cancelled')),
  statement_line_id  INTEGER,   -- مسودة أنشئت من سطر كشف بنك (رسوم/فوائد/إيداع مباشر) للمراجعة
  journal_id         INTEGER REFERENCES trs_journals (id),
  reversal_journal_id INTEGER REFERENCES trs_journals (id),
  reversal_reason    TEXT CHECK (reversal_reason IS NULL OR length(reversal_reason) BETWEEN 3 AND 500),
  notes              TEXT CHECK (notes IS NULL OR length(notes) <= 1000),
  created_by         INTEGER NOT NULL,
  created_at         TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at         TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  submitted_by INTEGER, submitted_at TEXT, approved_by INTEGER, approved_at TEXT,
  posted_by INTEGER, posted_at TEXT, reversed_by INTEGER, reversed_at TEXT, cancelled_by INTEGER, cancelled_at TEXT,
  CHECK ((status IN ('posted', 'reversed')) = (number IS NOT NULL AND posted_by IS NOT NULL AND journal_id IS NOT NULL AND base_amount IS NOT NULL)),
  CHECK ((status = 'reversed') = (reversed_by IS NOT NULL AND reversal_reason IS NOT NULL AND reversal_journal_id IS NOT NULL)),
  CHECK (method <> 'cheque' OR cheque_no IS NOT NULL),
  CHECK (counter_account_id IS NOT NULL OR unallocated = 1 OR status IN ('draft', 'cancelled')),
  CHECK (unallocated = 0 OR kind = 'receipt'),
  CHECK (is_opening = 0 OR (kind = 'receipt' AND method <> 'cheque'))
) STRICT;
CREATE INDEX trs_vouchers_treasury ON trs_vouchers (treasury_id, status, voucher_date);
CREATE INDEX trs_vouchers_list ON trs_vouchers (kind, status, voucher_date);
-- المرجع (رقم الشيك/التحويل) فريد لكل خزينة ونوع بين السندات المرحّلة ما لم يُقبل التكرار بسبب موثق (override_reason)
CREATE UNIQUE INDEX trs_vouchers_reference ON trs_vouchers (treasury_id, kind, upper(trim(reference))) WHERE status = 'posted' AND reference IS NOT NULL AND override_reason IS NULL;
CREATE TRIGGER trs_vouchers_no_delete BEFORE DELETE ON trs_vouchers BEGIN SELECT RAISE(ABORT, 'vouchers cannot be deleted; cancel the draft instead'); END;
CREATE TRIGGER trs_vouchers_frozen BEFORE UPDATE ON trs_vouchers WHEN OLD.status IN ('posted', 'reversed', 'cancelled')
BEGIN
  SELECT RAISE(ABORT, 'posted vouchers cannot be modified; reverse instead') WHERE NOT (OLD.status = 'posted' AND NEW.status = 'reversed'
    AND NEW.number = OLD.number AND NEW.amount = OLD.amount AND NEW.base_amount = OLD.base_amount AND NEW.journal_id = OLD.journal_id
    AND NEW.voucher_date = OLD.voucher_date AND NEW.treasury_id = OLD.treasury_id);
END;

-- ── التحويلات بين الخزائن والبنوك ──
CREATE TABLE trs_transfers (
  id                INTEGER PRIMARY KEY,
  number            TEXT UNIQUE CHECK (number IS NULL OR length(number) BETWEEN 3 AND 80),
  series_id         INTEGER REFERENCES document_series (id),
  fiscal_year_id    INTEGER REFERENCES fiscal_years (id),
  from_treasury_id  INTEGER NOT NULL REFERENCES treasuries (id),
  to_treasury_id    INTEGER NOT NULL REFERENCES treasuries (id),
  from_branch_id    INTEGER NOT NULL REFERENCES branches (id),
  to_branch_id      INTEGER NOT NULL REFERENCES branches (id),
  transfer_date     TEXT NOT NULL CHECK (date(transfer_date) IS transfer_date),
  value_date        TEXT CHECK (value_date IS NULL OR date(value_date) IS value_date),
  reference         TEXT CHECK (reference IS NULL OR length(trim(reference)) BETWEEN 1 AND 60),
  amount            TEXT NOT NULL CHECK ((amount <> '0' AND (amount = '0' OR ((amount GLOB '[1-9]*' OR amount GLOB '0.[0-9]*') AND amount NOT GLOB '*[^0-9.]*' AND amount NOT GLOB '*.*.*' AND amount NOT GLOB '*.' AND amount NOT GLOB '*.*0' AND (instr(amount, '.') = 0 OR length(amount) - instr(amount, '.') <= 8) AND (CASE WHEN instr(amount, '.') = 0 THEN length(amount) ELSE instr(amount, '.') - 1 END) <= 20)))),            -- بعملة المصدر
  from_rate         TEXT NOT NULL CHECK ((from_rate <> '0' AND (from_rate = '0' OR ((from_rate GLOB '[1-9]*' OR from_rate GLOB '0.[0-9]*') AND from_rate NOT GLOB '*[^0-9.]*' AND from_rate NOT GLOB '*.*.*' AND from_rate NOT GLOB '*.' AND from_rate NOT GLOB '*.*0' AND (instr(from_rate, '.') = 0 OR length(from_rate) - instr(from_rate, '.') <= 12) AND (CASE WHEN instr(from_rate, '.') = 0 THEN length(from_rate) ELSE instr(from_rate, '.') - 1 END) <= 12)))),
  from_rate_source  TEXT NOT NULL CHECK (from_rate_source IN ('base', 'table', 'manual')),
  to_amount         TEXT NOT NULL CHECK ((to_amount <> '0' AND (to_amount = '0' OR ((to_amount GLOB '[1-9]*' OR to_amount GLOB '0.[0-9]*') AND to_amount NOT GLOB '*[^0-9.]*' AND to_amount NOT GLOB '*.*.*' AND to_amount NOT GLOB '*.' AND to_amount NOT GLOB '*.*0' AND (instr(to_amount, '.') = 0 OR length(to_amount) - instr(to_amount, '.') <= 8) AND (CASE WHEN instr(to_amount, '.') = 0 THEN length(to_amount) ELSE instr(to_amount, '.') - 1 END) <= 20)))),         -- بعملة الوجهة
  to_rate           TEXT NOT NULL CHECK ((to_rate <> '0' AND (to_rate = '0' OR ((to_rate GLOB '[1-9]*' OR to_rate GLOB '0.[0-9]*') AND to_rate NOT GLOB '*[^0-9.]*' AND to_rate NOT GLOB '*.*.*' AND to_rate NOT GLOB '*.' AND to_rate NOT GLOB '*.*0' AND (instr(to_rate, '.') = 0 OR length(to_rate) - instr(to_rate, '.') <= 12) AND (CASE WHEN instr(to_rate, '.') = 0 THEN length(to_rate) ELSE instr(to_rate, '.') - 1 END) <= 12)))),
  to_rate_source    TEXT NOT NULL CHECK (to_rate_source IN ('base', 'table', 'manual')),
  fee_amount        TEXT NOT NULL DEFAULT '0' CHECK ((fee_amount = '0' OR ((fee_amount GLOB '[1-9]*' OR fee_amount GLOB '0.[0-9]*') AND fee_amount NOT GLOB '*[^0-9.]*' AND fee_amount NOT GLOB '*.*.*' AND fee_amount NOT GLOB '*.' AND fee_amount NOT GLOB '*.*0' AND (instr(fee_amount, '.') = 0 OR length(fee_amount) - instr(fee_amount, '.') <= 8) AND (CASE WHEN instr(fee_amount, '.') = 0 THEN length(fee_amount) ELSE instr(fee_amount, '.') - 1 END) <= 20))),   -- رسوم بعملة المصدر تُخصم من المصدر
  rate_reason       TEXT CHECK (rate_reason IS NULL OR length(rate_reason) BETWEEN 3 AND 300),
  in_transit        INTEGER NOT NULL CHECK (in_transit IN (0, 1)),
  override_reason   TEXT CHECK (override_reason IS NULL OR length(override_reason) BETWEEN 3 AND 500),
  notes             TEXT CHECK (notes IS NULL OR length(notes) <= 1000),
  status            TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'approved', 'in_transit', 'completed', 'cancelled', 'reversed')),
  out_journal_id    INTEGER REFERENCES trs_journals (id),
  in_journal_id     INTEGER REFERENCES trs_journals (id),
  received_date     TEXT CHECK (received_date IS NULL OR date(received_date) IS received_date),
  reversal_reason   TEXT CHECK (reversal_reason IS NULL OR length(reversal_reason) BETWEEN 3 AND 500),
  created_by INTEGER NOT NULL, created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')), updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  approved_by INTEGER, approved_at TEXT, posted_by INTEGER, posted_at TEXT, received_by INTEGER, received_at TEXT,
  cancelled_by INTEGER, cancelled_at TEXT, reversed_by INTEGER, reversed_at TEXT,
  CHECK (from_treasury_id <> to_treasury_id),
  CHECK (status NOT IN ('in_transit', 'completed', 'reversed') OR (number IS NOT NULL AND out_journal_id IS NOT NULL)),
  CHECK (status <> 'completed' OR in_journal_id IS NOT NULL OR in_transit = 0)
) STRICT;
CREATE INDEX trs_transfers_status ON trs_transfers (status, transfer_date);
CREATE TRIGGER trs_transfers_no_delete BEFORE DELETE ON trs_transfers BEGIN SELECT RAISE(ABORT, 'transfers cannot be deleted; cancel instead'); END;
CREATE TRIGGER trs_transfers_frozen BEFORE UPDATE ON trs_transfers WHEN OLD.status IN ('in_transit', 'completed', 'cancelled', 'reversed')
BEGIN
  SELECT RAISE(ABORT, 'posted transfers change only by receiving or reversal') WHERE NOT (NEW.amount = OLD.amount AND NEW.to_amount = OLD.to_amount AND NEW.fee_amount = OLD.fee_amount
    AND NEW.from_treasury_id = OLD.from_treasury_id AND NEW.to_treasury_id = OLD.to_treasury_id AND NEW.out_journal_id IS OLD.out_journal_id AND NEW.transfer_date = OLD.transfer_date
    AND ((OLD.status = 'in_transit' AND NEW.status IN ('completed', 'reversed')) OR (OLD.status = 'completed' AND NEW.status = 'reversed')));
END;

-- ── الشيكات الواردة والصادرة ──
CREATE TABLE trs_cheques (
  id              INTEGER PRIMARY KEY,
  direction       TEXT NOT NULL CHECK (direction IN ('in', 'out')),
  cheque_no       TEXT NOT NULL CHECK (length(trim(cheque_no)) BETWEEN 1 AND 40),
  bank_name       TEXT CHECK (bank_name IS NULL OR length(bank_name) <= 120),
  party_name      TEXT CHECK (party_name IS NULL OR length(party_name) <= 200),
  treasury_id     INTEGER NOT NULL REFERENCES treasuries (id),   -- الوارد: البنك المودَع فيه للتحصيل؛ الصادر: البنك المسحوب عليه
  branch_id       INTEGER NOT NULL REFERENCES branches (id),
  voucher_id      INTEGER NOT NULL UNIQUE REFERENCES trs_vouchers (id),
  currency_id     INTEGER NOT NULL REFERENCES currencies (id),
  amount          TEXT NOT NULL CHECK ((amount <> '0' AND (amount = '0' OR ((amount GLOB '[1-9]*' OR amount GLOB '0.[0-9]*') AND amount NOT GLOB '*[^0-9.]*' AND amount NOT GLOB '*.*.*' AND amount NOT GLOB '*.' AND amount NOT GLOB '*.*0' AND (instr(amount, '.') = 0 OR length(amount) - instr(amount, '.') <= 8) AND (CASE WHEN instr(amount, '.') = 0 THEN length(amount) ELSE instr(amount, '.') - 1 END) <= 20)))),
  base_amount     TEXT NOT NULL CHECK ((base_amount = '0' OR ((base_amount GLOB '[1-9]*' OR base_amount GLOB '0.[0-9]*') AND base_amount NOT GLOB '*[^0-9.]*' AND base_amount NOT GLOB '*.*.*' AND base_amount NOT GLOB '*.' AND base_amount NOT GLOB '*.*0' AND (instr(base_amount, '.') = 0 OR length(base_amount) - instr(base_amount, '.') <= 8) AND (CASE WHEN instr(base_amount, '.') = 0 THEN length(base_amount) ELSE instr(base_amount, '.') - 1 END) <= 20))),
  rate            TEXT NOT NULL CHECK ((rate <> '0' AND (rate = '0' OR ((rate GLOB '[1-9]*' OR rate GLOB '0.[0-9]*') AND rate NOT GLOB '*[^0-9.]*' AND rate NOT GLOB '*.*.*' AND rate NOT GLOB '*.' AND rate NOT GLOB '*.*0' AND (instr(rate, '.') = 0 OR length(rate) - instr(rate, '.') <= 12) AND (CASE WHEN instr(rate, '.') = 0 THEN length(rate) ELSE instr(rate, '.') - 1 END) <= 12)))),
  rate_source     TEXT NOT NULL CHECK (rate_source IN ('base', 'table', 'manual')),
  issue_date      TEXT NOT NULL CHECK (date(issue_date) IS issue_date),
  due_date        TEXT CHECK (due_date IS NULL OR date(due_date) IS due_date),
  status          TEXT NOT NULL CHECK (status IN ('received', 'under_collection', 'collected', 'rejected', 'returned', 'issued', 'delivered', 'presented', 'cleared', 'cancelled')),
  status_date     TEXT NOT NULL CHECK (date(status_date) IS status_date),
  status_reason   TEXT CHECK (status_reason IS NULL OR length(status_reason) <= 500),
  created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  CHECK ((direction = 'in' AND status IN ('received', 'under_collection', 'collected', 'rejected', 'returned')) OR (direction = 'out' AND status IN ('issued', 'delivered', 'presented', 'cleared', 'cancelled')))
) STRICT;
CREATE INDEX trs_cheques_status ON trs_cheques (direction, status, due_date);
CREATE UNIQUE INDEX trs_cheques_out_no ON trs_cheques (treasury_id, upper(trim(cheque_no))) WHERE direction = 'out' AND status <> 'cancelled';
CREATE TRIGGER trs_cheques_no_delete BEFORE DELETE ON trs_cheques BEGIN SELECT RAISE(ABORT, 'cheques are kept'); END;
-- الانتقالات المسموحة فقط (الحالة النهائية ثابتة)
CREATE TRIGGER trs_cheques_transitions BEFORE UPDATE OF status ON trs_cheques
BEGIN
  SELECT RAISE(ABORT, 'invalid cheque status transition') WHERE NOT (
       (OLD.status = 'received' AND NEW.status IN ('under_collection', 'collected', 'rejected'))
    OR (OLD.status = 'under_collection' AND NEW.status IN ('collected', 'rejected'))
    OR (OLD.status = 'collected' AND NEW.status = 'returned')
    OR (OLD.status = 'issued' AND NEW.status IN ('delivered', 'presented', 'cleared', 'cancelled'))
    OR (OLD.status = 'delivered' AND NEW.status IN ('presented', 'cleared', 'cancelled'))
    OR (OLD.status = 'presented' AND NEW.status IN ('cleared', 'cancelled')));
END;
CREATE TABLE trs_cheque_events (
  id          INTEGER PRIMARY KEY,
  cheque_id   INTEGER NOT NULL REFERENCES trs_cheques (id),
  from_status TEXT NOT NULL, to_status TEXT NOT NULL,
  event_date  TEXT NOT NULL CHECK (date(event_date) IS event_date),
  journal_id  INTEGER REFERENCES trs_journals (id),
  reason      TEXT CHECK (reason IS NULL OR length(reason) <= 500),
  created_by  INTEGER NOT NULL,
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
) STRICT;
CREATE INDEX trs_cheque_events_cheque ON trs_cheque_events (cheque_id);
CREATE TRIGGER trs_cheque_events_no_update BEFORE UPDATE ON trs_cheque_events BEGIN SELECT RAISE(ABORT, 'cheque events are append-only'); END;
CREATE TRIGGER trs_cheque_events_no_delete BEFORE DELETE ON trs_cheque_events BEGIN SELECT RAISE(ABORT, 'cheque events are append-only'); END;

-- ── كشوف الحساب البنكية المستوردة ──
CREATE TABLE trs_statements (
  id              INTEGER PRIMARY KEY,
  treasury_id     INTEGER NOT NULL REFERENCES treasuries (id),
  period_from     TEXT NOT NULL CHECK (date(period_from) IS period_from),
  period_to       TEXT NOT NULL CHECK (date(period_to) IS period_to),
  opening_balance TEXT NOT NULL CHECK (((opening_balance = '0' OR ((opening_balance GLOB '[1-9]*' OR opening_balance GLOB '0.[0-9]*') AND opening_balance NOT GLOB '*[^0-9.]*' AND opening_balance NOT GLOB '*.*.*' AND opening_balance NOT GLOB '*.' AND opening_balance NOT GLOB '*.*0' AND (instr(opening_balance, '.') = 0 OR length(opening_balance) - instr(opening_balance, '.') <= 8) AND (CASE WHEN instr(opening_balance, '.') = 0 THEN length(opening_balance) ELSE instr(opening_balance, '.') - 1 END) <= 20)) OR (opening_balance GLOB '-*' AND substr(opening_balance, 2) <> '0' AND (substr(opening_balance, 2) = '0' OR ((substr(opening_balance, 2) GLOB '[1-9]*' OR substr(opening_balance, 2) GLOB '0.[0-9]*') AND substr(opening_balance, 2) NOT GLOB '*[^0-9.]*' AND substr(opening_balance, 2) NOT GLOB '*.*.*' AND substr(opening_balance, 2) NOT GLOB '*.' AND substr(opening_balance, 2) NOT GLOB '*.*0' AND (instr(substr(opening_balance, 2), '.') = 0 OR length(substr(opening_balance, 2)) - instr(substr(opening_balance, 2), '.') <= 8) AND (CASE WHEN instr(substr(opening_balance, 2), '.') = 0 THEN length(substr(opening_balance, 2)) ELSE instr(substr(opening_balance, 2), '.') - 1 END) <= 20))))),
  closing_balance TEXT NOT NULL CHECK (((closing_balance = '0' OR ((closing_balance GLOB '[1-9]*' OR closing_balance GLOB '0.[0-9]*') AND closing_balance NOT GLOB '*[^0-9.]*' AND closing_balance NOT GLOB '*.*.*' AND closing_balance NOT GLOB '*.' AND closing_balance NOT GLOB '*.*0' AND (instr(closing_balance, '.') = 0 OR length(closing_balance) - instr(closing_balance, '.') <= 8) AND (CASE WHEN instr(closing_balance, '.') = 0 THEN length(closing_balance) ELSE instr(closing_balance, '.') - 1 END) <= 20)) OR (closing_balance GLOB '-*' AND substr(closing_balance, 2) <> '0' AND (substr(closing_balance, 2) = '0' OR ((substr(closing_balance, 2) GLOB '[1-9]*' OR substr(closing_balance, 2) GLOB '0.[0-9]*') AND substr(closing_balance, 2) NOT GLOB '*[^0-9.]*' AND substr(closing_balance, 2) NOT GLOB '*.*.*' AND substr(closing_balance, 2) NOT GLOB '*.' AND substr(closing_balance, 2) NOT GLOB '*.*0' AND (instr(substr(closing_balance, 2), '.') = 0 OR length(substr(closing_balance, 2)) - instr(substr(closing_balance, 2), '.') <= 8) AND (CASE WHEN instr(substr(closing_balance, 2), '.') = 0 THEN length(substr(closing_balance, 2)) ELSE instr(substr(closing_balance, 2), '.') - 1 END) <= 20))))),
  file_name       TEXT CHECK (file_name IS NULL OR length(file_name) <= 200),
  file_hash       TEXT NOT NULL CHECK (length(file_hash) = 64),
  lines           INTEGER NOT NULL CHECK (lines >= 0),
  imported_by     INTEGER NOT NULL,
  imported_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (treasury_id, file_hash),
  CHECK (period_to >= period_from)
) STRICT;
CREATE TRIGGER trs_statements_no_update BEFORE UPDATE ON trs_statements BEGIN SELECT RAISE(ABORT, 'imported statements are immutable'); END;
CREATE TRIGGER trs_statements_no_delete BEFORE DELETE ON trs_statements BEGIN SELECT RAISE(ABORT, 'imported statements are kept'); END;
CREATE TABLE trs_statement_lines (
  id            INTEGER PRIMARY KEY,
  statement_id  INTEGER NOT NULL REFERENCES trs_statements (id),
  treasury_id   INTEGER NOT NULL REFERENCES treasuries (id),
  line_no       INTEGER NOT NULL CHECK (line_no >= 1),
  line_date     TEXT NOT NULL CHECK (date(line_date) IS line_date),
  description   TEXT CHECK (description IS NULL OR length(description) <= 300),
  reference     TEXT CHECK (reference IS NULL OR length(reference) <= 80),
  amount        TEXT NOT NULL CHECK (((amount = '0' OR ((amount GLOB '[1-9]*' OR amount GLOB '0.[0-9]*') AND amount NOT GLOB '*[^0-9.]*' AND amount NOT GLOB '*.*.*' AND amount NOT GLOB '*.' AND amount NOT GLOB '*.*0' AND (instr(amount, '.') = 0 OR length(amount) - instr(amount, '.') <= 8) AND (CASE WHEN instr(amount, '.') = 0 THEN length(amount) ELSE instr(amount, '.') - 1 END) <= 20)) OR (amount GLOB '-*' AND substr(amount, 2) <> '0' AND (substr(amount, 2) = '0' OR ((substr(amount, 2) GLOB '[1-9]*' OR substr(amount, 2) GLOB '0.[0-9]*') AND substr(amount, 2) NOT GLOB '*[^0-9.]*' AND substr(amount, 2) NOT GLOB '*.*.*' AND substr(amount, 2) NOT GLOB '*.' AND substr(amount, 2) NOT GLOB '*.*0' AND (instr(substr(amount, 2), '.') = 0 OR length(substr(amount, 2)) - instr(substr(amount, 2), '.') <= 8) AND (CASE WHEN instr(substr(amount, 2), '.') = 0 THEN length(substr(amount, 2)) ELSE instr(substr(amount, 2), '.') - 1 END) <= 20)))) AND amount <> '0'),   -- موجب = إيداع، سالب = سحب
  line_hash     TEXT NOT NULL CHECK (length(line_hash) = 64),
  status        TEXT NOT NULL DEFAULT 'unmatched' CHECK (status IN ('unmatched', 'suggested', 'matched', 'pending', 'excluded')),
  status_reason TEXT CHECK (status_reason IS NULL OR length(status_reason) <= 500),
  draft_voucher_id INTEGER REFERENCES trs_vouchers (id),
  UNIQUE (statement_id, line_no),
  UNIQUE (treasury_id, line_hash),
  CHECK (status <> 'excluded' OR status_reason IS NOT NULL)
) STRICT;
CREATE INDEX trs_statement_lines_status ON trs_statement_lines (treasury_id, status, line_date);
CREATE TRIGGER trs_statement_lines_no_delete BEFORE DELETE ON trs_statement_lines BEGIN SELECT RAISE(ABORT, 'statement lines are kept'); END;
CREATE TRIGGER trs_statement_lines_fixed BEFORE UPDATE OF statement_id, treasury_id, line_date, amount, line_hash ON trs_statement_lines
BEGIN SELECT RAISE(ABORT, 'statement line values are fixed'); END;

-- ── جلسات التسوية البنكية ومطابقاتها ──
CREATE TABLE trs_recons (
  id                INTEGER PRIMARY KEY,
  treasury_id       INTEGER NOT NULL REFERENCES treasuries (id),
  statement_id      INTEGER REFERENCES trs_statements (id),
  as_of             TEXT NOT NULL CHECK (date(as_of) IS as_of),
  statement_balance TEXT NOT NULL CHECK (((statement_balance = '0' OR ((statement_balance GLOB '[1-9]*' OR statement_balance GLOB '0.[0-9]*') AND statement_balance NOT GLOB '*[^0-9.]*' AND statement_balance NOT GLOB '*.*.*' AND statement_balance NOT GLOB '*.' AND statement_balance NOT GLOB '*.*0' AND (instr(statement_balance, '.') = 0 OR length(statement_balance) - instr(statement_balance, '.') <= 8) AND (CASE WHEN instr(statement_balance, '.') = 0 THEN length(statement_balance) ELSE instr(statement_balance, '.') - 1 END) <= 20)) OR (statement_balance GLOB '-*' AND substr(statement_balance, 2) <> '0' AND (substr(statement_balance, 2) = '0' OR ((substr(statement_balance, 2) GLOB '[1-9]*' OR substr(statement_balance, 2) GLOB '0.[0-9]*') AND substr(statement_balance, 2) NOT GLOB '*[^0-9.]*' AND substr(statement_balance, 2) NOT GLOB '*.*.*' AND substr(statement_balance, 2) NOT GLOB '*.' AND substr(statement_balance, 2) NOT GLOB '*.*0' AND (instr(substr(statement_balance, 2), '.') = 0 OR length(substr(statement_balance, 2)) - instr(substr(statement_balance, 2), '.') <= 8) AND (CASE WHEN instr(substr(statement_balance, 2), '.') = 0 THEN length(substr(statement_balance, 2)) ELSE instr(substr(statement_balance, 2), '.') - 1 END) <= 20))))),
  status            TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'approved')),
  summary           TEXT CHECK (summary IS NULL OR json_valid(summary)),   -- لقطة التقرير عند الاعتماد
  approved_by INTEGER, approved_at TEXT, reopen_reason TEXT, reopened_by INTEGER, reopened_at TEXT,
  created_by INTEGER NOT NULL, created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  CHECK ((status = 'approved') = (approved_by IS NOT NULL AND summary IS NOT NULL))
) STRICT;
CREATE INDEX trs_recons_treasury ON trs_recons (treasury_id, as_of);
CREATE UNIQUE INDEX trs_recons_one_open ON trs_recons (treasury_id) WHERE status = 'open';
CREATE TRIGGER trs_recons_no_delete BEFORE DELETE ON trs_recons BEGIN SELECT RAISE(ABORT, 'reconciliations are kept'); END;
CREATE TABLE trs_matches (
  id                INTEGER PRIMARY KEY,
  recon_id          INTEGER NOT NULL REFERENCES trs_recons (id),
  statement_line_id INTEGER NOT NULL REFERENCES trs_statement_lines (id),
  move_id           INTEGER NOT NULL REFERENCES trs_moves (id),
  amount            TEXT NOT NULL CHECK ((amount <> '0' AND (amount = '0' OR ((amount GLOB '[1-9]*' OR amount GLOB '0.[0-9]*') AND amount NOT GLOB '*[^0-9.]*' AND amount NOT GLOB '*.*.*' AND amount NOT GLOB '*.' AND amount NOT GLOB '*.*0' AND (instr(amount, '.') = 0 OR length(amount) - instr(amount, '.') <= 8) AND (CASE WHEN instr(amount, '.') = 0 THEN length(amount) ELSE instr(amount, '.') - 1 END) <= 20)))),    -- الجزء المطابق (بعملة الحساب، قيمة مطلقة)
  kind              TEXT NOT NULL CHECK (kind IN ('suggested', 'manual')),
  active            INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  created_by        INTEGER NOT NULL,
  created_at        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  removed_by INTEGER, removed_at TEXT
) STRICT;
CREATE INDEX trs_matches_line ON trs_matches (statement_line_id, active);
CREATE INDEX trs_matches_move ON trs_matches (move_id, active);
CREATE TRIGGER trs_matches_no_delete BEFORE DELETE ON trs_matches BEGIN SELECT RAISE(ABORT, 'matches are kept; unmatch instead'); END;
CREATE TRIGGER trs_matches_update_rules BEFORE UPDATE ON trs_matches
BEGIN
  SELECT RAISE(ABORT, 'matches change only by unmatching an open reconciliation') WHERE NOT (OLD.active = 1 AND NEW.active = 0 AND NEW.amount = OLD.amount
    AND (SELECT status FROM trs_recons WHERE id = OLD.recon_id) = 'open');
END;
-- لا مطابقة تتجاوز سطر الكشف أو الحركة، ولا مطابقة على تسوية معتمدة، والاتجاه والحساب متطابقان
CREATE TRIGGER trs_matches_limits BEFORE INSERT ON trs_matches
BEGIN
  SELECT RAISE(ABORT, 'reconciliation is not open') WHERE (SELECT status FROM trs_recons WHERE id = NEW.recon_id) IS NOT 'open';
  SELECT RAISE(ABORT, 'statement line and movement belong to another account') WHERE
    (SELECT treasury_id FROM trs_statement_lines WHERE id = NEW.statement_line_id) IS NOT (SELECT treasury_id FROM trs_recons WHERE id = NEW.recon_id)
    OR (SELECT treasury_id FROM trs_moves WHERE id = NEW.move_id) IS NOT (SELECT treasury_id FROM trs_recons WHERE id = NEW.recon_id);
  SELECT RAISE(ABORT, 'statement line and movement directions differ') WHERE
    ((SELECT amount FROM trs_statement_lines WHERE id = NEW.statement_line_id) GLOB '-*') <> ((SELECT direction FROM trs_moves WHERE id = NEW.move_id) = 'out');
  SELECT RAISE(ABORT, 'match exceeds the statement line') WHERE dec_cmp(dec_add(ifnull((SELECT dec_sum(amount) FROM trs_matches WHERE statement_line_id = NEW.statement_line_id AND active = 1), '0'), NEW.amount),
    ltrim((SELECT amount FROM trs_statement_lines WHERE id = NEW.statement_line_id), '-')) > 0;
  SELECT RAISE(ABORT, 'match exceeds the book movement') WHERE dec_cmp(dec_add(dec_add(ifnull((SELECT dec_sum(amount) FROM trs_matches WHERE move_id = NEW.move_id AND active = 1), '0'),
    ifnull((SELECT dec_sum(amount) FROM trs_clearances WHERE move_id = NEW.move_id AND active = 1), '0')), NEW.amount),
    (SELECT amount_fc FROM trs_moves WHERE id = NEW.move_id)) > 0;
END;

-- حركات دفتر مقاصة دون سطر كشف (مثل الرصيد الافتتاحي المنعكس في رصيد أول مدة الكشف) — بسبب موثق، في تسوية مفتوحة
CREATE TABLE trs_clearances (
  id         INTEGER PRIMARY KEY,
  recon_id   INTEGER NOT NULL REFERENCES trs_recons (id),
  move_id    INTEGER NOT NULL REFERENCES trs_moves (id),
  amount     TEXT NOT NULL CHECK ((amount <> '0' AND (amount = '0' OR ((amount GLOB '[1-9]*' OR amount GLOB '0.[0-9]*') AND amount NOT GLOB '*[^0-9.]*' AND amount NOT GLOB '*.*.*' AND amount NOT GLOB '*.' AND amount NOT GLOB '*.*0' AND (instr(amount, '.') = 0 OR length(amount) - instr(amount, '.') <= 8) AND (CASE WHEN instr(amount, '.') = 0 THEN length(amount) ELSE instr(amount, '.') - 1 END) <= 20)))),
  reason     TEXT NOT NULL CHECK (length(trim(reason)) BETWEEN 3 AND 500),
  active     INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  created_by INTEGER NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
) STRICT;
CREATE INDEX trs_clearances_move ON trs_clearances (move_id, active);
CREATE TRIGGER trs_clearances_no_delete BEFORE DELETE ON trs_clearances BEGIN SELECT RAISE(ABORT, 'clearances are kept'); END;
CREATE TRIGGER trs_clearances_update_rules BEFORE UPDATE ON trs_clearances
BEGIN SELECT RAISE(ABORT, 'clearances change only by removal in an open reconciliation') WHERE NOT (OLD.active = 1 AND NEW.active = 0 AND (SELECT status FROM trs_recons WHERE id = OLD.recon_id) = 'open'); END;
CREATE TRIGGER trs_clearances_limits BEFORE INSERT ON trs_clearances
BEGIN
  SELECT RAISE(ABORT, 'reconciliation is not open') WHERE (SELECT status FROM trs_recons WHERE id = NEW.recon_id) IS NOT 'open';
  SELECT RAISE(ABORT, 'movement belongs to another account') WHERE (SELECT treasury_id FROM trs_moves WHERE id = NEW.move_id) IS NOT (SELECT treasury_id FROM trs_recons WHERE id = NEW.recon_id);
  SELECT RAISE(ABORT, 'clearance exceeds the book movement') WHERE dec_cmp(dec_add(dec_add(ifnull((SELECT dec_sum(amount) FROM trs_clearances WHERE move_id = NEW.move_id AND active = 1), '0'),
    ifnull((SELECT dec_sum(amount) FROM trs_matches WHERE move_id = NEW.move_id AND active = 1), '0')), NEW.amount), (SELECT amount_fc FROM trs_moves WHERE id = NEW.move_id)) > 0;
END;

-- ── منع تكرار الطلبات ──
CREATE TABLE trs_requests (
  idempotency_key TEXT PRIMARY KEY CHECK (length(idempotency_key) BETWEEN 8 AND 100),
  operation       TEXT NOT NULL CHECK (length(operation) BETWEEN 1 AND 40),
  user_id         INTEGER NOT NULL,
  result          TEXT NOT NULL CHECK (json_valid(result)),
  created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
) STRICT;
CREATE TRIGGER trs_requests_no_update BEFORE UPDATE ON trs_requests BEGIN SELECT RAISE(ABORT, 'requests are append-only'); END;
CREATE TRIGGER trs_requests_no_delete BEFORE DELETE ON trs_requests BEGIN SELECT RAISE(ABORT, 'requests are append-only'); END;

-- ── سلاسل الترقيم ──
INSERT INTO document_series (code, doc_type, name_ar, name_en, prefix, is_default) VALUES
  ('RCV', 'trs_receipt',  'سندات القبض',             'Receipt vouchers',          'RCV', 1),
  ('PAY', 'trs_payment',  'سندات الصرف',             'Payment vouchers',          'PAY', 1),
  ('TRF', 'trs_transfer', 'التحويلات بين الخزائن',    'Treasury transfers',        'TRF', 1),
  ('TGL', 'trs_gl',       'قيود الخزينة',            'Treasury journal entries',  'TGL', 1);

-- ── الأستاذ: مصدر سادس (treasury). يستبدل trigger المرحلة 7 دون تعديل ترحيلها (نفس القواعد حرفيًا + قواعد المصدر الجديد) ──
DROP TRIGGER gl_entries_insert_rules;
CREATE TRIGGER gl_entries_insert_rules BEFORE INSERT ON gl_entries
BEGIN
  SELECT RAISE(ABORT, 'unknown ledger source') WHERE NEW.source_type NOT IN ('journal', 'year_closing', 'carry_forward', 'inventory', 'purchasing', 'treasury');
  SELECT RAISE(ABORT, 'closing entries come from the year-end closing only') WHERE NEW.entry_kind = 'closing' AND NEW.source_type <> 'year_closing';
  SELECT RAISE(ABORT, 'group accounts cannot be posted to') WHERE (SELECT is_group FROM accounts WHERE id = NEW.account_id) IS NOT 0;
  SELECT RAISE(ABORT, 'posting period must be open and contain the posting date') WHERE NEW.source_type IN ('journal', 'inventory', 'purchasing', 'treasury') AND NOT EXISTS
    (SELECT 1 FROM fiscal_periods p WHERE p.id = NEW.fiscal_period_id AND p.fiscal_year_id = NEW.fiscal_year_id
       AND p.status = 'open' AND NEW.posting_date BETWEEN p.start_date AND p.end_date);
  SELECT RAISE(ABORT, 'fiscal year is closed for this branch') WHERE NEW.source_type IN ('journal', 'inventory', 'purchasing', 'treasury') AND EXISTS
    (SELECT 1 FROM year_closings c JOIN fiscal_years y ON y.id = c.fiscal_year_id
      WHERE c.branch_id = NEW.branch_id AND c.status = 'active' AND NEW.posting_date <= y.end_date);
  SELECT RAISE(ABORT, 'ledger line must match a line of the posted journal entry') WHERE NEW.source_type = 'journal' AND NOT EXISTS
    (SELECT 1 FROM journal_entries e JOIN journal_lines l ON l.entry_id = e.id
      WHERE e.id = NEW.source_id AND e.status = 'posted' AND e.number = NEW.doc_number AND e.branch_id = NEW.branch_id
        AND e.entry_date = NEW.posting_date AND e.fiscal_period_id = NEW.fiscal_period_id
        AND (CASE WHEN e.entry_type = 'opening'
                    OR (e.entry_type = 'reversal' AND (SELECT o.entry_type FROM journal_entries o WHERE o.id = e.reverses_id) = 'opening')
                  THEN 'opening' ELSE 'normal' END) = NEW.entry_kind
        AND l.id = NEW.source_line_id AND l.account_id = NEW.account_id AND l.cost_center_id IS NEW.cost_center_id
        AND l.currency_id = NEW.currency_id AND l.rate = NEW.rate AND l.rate_source = NEW.rate_source
        AND l.debit_fc = NEW.debit_fc AND l.credit_fc = NEW.credit_fc AND l.debit = NEW.debit AND l.credit = NEW.credit);
  SELECT RAISE(ABORT, 'year-end posting period must contain the date and not be locked') WHERE NEW.source_type IN ('year_closing', 'carry_forward') AND NOT EXISTS
    (SELECT 1 FROM fiscal_periods p WHERE p.id = NEW.fiscal_period_id AND p.fiscal_year_id = NEW.fiscal_year_id
       AND p.status IN ('open', 'closed') AND NEW.posting_date BETWEEN p.start_date AND p.end_date);
  SELECT RAISE(ABORT, 'ledger line must match a line of the posted year-end entry') WHERE NEW.source_type IN ('year_closing', 'carry_forward') AND NOT EXISTS
    (SELECT 1 FROM year_end_entries e JOIN year_end_lines l ON l.entry_id = e.id
      WHERE e.id = NEW.source_id AND e.status = 'posted' AND e.number = NEW.doc_number AND e.branch_id = NEW.branch_id
        AND e.entry_date = NEW.posting_date AND e.fiscal_period_id = NEW.fiscal_period_id AND e.fiscal_year_id = NEW.fiscal_year_id
        AND (CASE e.kind WHEN 'closing' THEN 'year_closing' ELSE 'carry_forward' END) = NEW.source_type
        AND (CASE e.kind WHEN 'closing' THEN 'closing' ELSE 'opening' END) = NEW.entry_kind
        AND l.id = NEW.source_line_id AND l.account_id = NEW.account_id AND l.cost_center_id IS NEW.cost_center_id
        AND l.currency_id = NEW.currency_id AND l.rate = NEW.rate AND l.rate_source = NEW.rate_source
        AND l.debit_fc = NEW.debit_fc AND l.credit_fc = NEW.credit_fc AND l.debit = NEW.debit AND l.credit = NEW.credit);
  SELECT RAISE(ABORT, 'ledger line must match a line of the posted inventory document') WHERE NEW.source_type = 'inventory' AND NOT EXISTS
    (SELECT 1 FROM inv_documents d JOIN inv_gl_lines l ON l.doc_id = d.id
      WHERE d.id = NEW.source_id AND d.status = 'posted' AND d.gl_number = NEW.doc_number AND d.branch_id = NEW.branch_id
        AND d.doc_date = NEW.posting_date AND d.fiscal_period_id = NEW.fiscal_period_id AND NEW.entry_kind = 'normal'
        AND l.id = NEW.source_line_id AND l.account_id = NEW.account_id AND l.cost_center_id IS NEW.cost_center_id
        AND NEW.rate = '1' AND NEW.rate_source = 'base' AND NEW.debit_fc = NEW.debit AND NEW.credit_fc = NEW.credit
        AND l.debit = NEW.debit AND l.credit = NEW.credit);
  SELECT RAISE(ABORT, 'ledger line must match a line of the purchasing journal') WHERE NEW.source_type = 'purchasing' AND NOT EXISTS
    (SELECT 1 FROM pur_journals j JOIN pur_gl_lines l ON l.journal_id = j.id
      WHERE j.id = NEW.source_id AND j.gl_number = NEW.doc_number AND j.branch_id = NEW.branch_id
        AND j.entry_date = NEW.posting_date AND j.fiscal_period_id = NEW.fiscal_period_id AND NEW.entry_kind = 'normal'
        AND l.id = NEW.source_line_id AND l.account_id = NEW.account_id AND l.cost_center_id IS NEW.cost_center_id
        AND l.currency_id = NEW.currency_id AND l.rate = NEW.rate AND l.rate_source = NEW.rate_source
        AND l.debit_fc = NEW.debit_fc AND l.credit_fc = NEW.credit_fc AND l.debit = NEW.debit AND l.credit = NEW.credit);
  -- قيد الخزينة: قيد عادي، وسطر الأستاذ نسخة حرفية من سطر قيد خزينة
  SELECT RAISE(ABORT, 'ledger line must match a line of the treasury journal') WHERE NEW.source_type = 'treasury' AND NOT EXISTS
    (SELECT 1 FROM trs_journals j JOIN trs_gl_lines l ON l.journal_id = j.id
      WHERE j.id = NEW.source_id AND j.gl_number = NEW.doc_number AND j.branch_id = NEW.branch_id
        AND j.entry_date = NEW.posting_date AND j.fiscal_period_id = NEW.fiscal_period_id AND NEW.entry_kind = 'normal'
        AND l.id = NEW.source_line_id AND l.account_id = NEW.account_id AND l.cost_center_id IS NEW.cost_center_id
        AND l.currency_id = NEW.currency_id AND l.rate = NEW.rate AND l.rate_source = NEW.rate_source
        AND l.debit_fc = NEW.debit_fc AND l.credit_fc = NEW.credit_fc AND l.debit = NEW.debit AND l.credit = NEW.credit);
END;

-- ── توافق دفعات الموردين التاريخية (0.8.0): حركات legacy في الدفتر مربوطة بقيودها الأصلية — بلا أي قيد جديد ──
INSERT INTO trs_moves (treasury_id, branch_id, move_date, direction, currency_id, amount_fc, amount_base, source_kind, source_id, gl_source_type, gl_source_id, gl_number, reference, description, legacy)
SELECT p.treasury_id, p.branch_id, p.pay_date, 'out', p.currency_id, p.amount, p.base_amount, 'supplier_payment', p.id, 'purchasing', p.journal_id, j.gl_number, p.reference, 'legacy ' || p.number, 1
FROM pur_payments p JOIN pur_journals j ON j.id = p.journal_id JOIN treasuries t ON t.id = p.treasury_id
WHERE p.status IN ('posted', 'reversed') AND t.account_id IS NOT NULL
  AND EXISTS (SELECT 1 FROM gl_entries g WHERE g.source_type = 'purchasing' AND g.source_id = p.journal_id AND g.account_id = t.account_id AND g.credit_fc = p.amount AND g.credit = p.base_amount)
ORDER BY p.id;
INSERT INTO trs_moves (treasury_id, branch_id, move_date, direction, currency_id, amount_fc, amount_base, source_kind, source_id, gl_source_type, gl_source_id, gl_number, reference, description, legacy, reverses_move_id)
SELECT m.treasury_id, m.branch_id, j.entry_date, 'in', m.currency_id, m.amount_fc, m.amount_base, 'reversal', p.id, 'purchasing', p.reversal_journal_id, j.gl_number, m.reference, 'legacy reversal ' || p.number, 1, m.id
FROM pur_payments p JOIN trs_moves m ON m.source_kind = 'supplier_payment' AND m.source_id = p.id AND m.legacy = 1 JOIN pur_journals j ON j.id = p.reversal_journal_id
WHERE p.status = 'reversed'
ORDER BY p.id;

-- TAYL v1.2.1 (المرحلة 12) — الخزينة: إجراء موثق لتغيير الحسابات الوسيطة (شيكات تحت التحصيل/صادرة، تحويلات بالطريق، مقبوضات غير مخصصة) مع وجود أرصدة مفتوحة.
-- لا تعديل لأي جدول أو بيانات قائمة: جداول جديدة فقط + سلسلة ترقيم + مصدر أستاذ جديد (treasury_adjustment) بنفس قواعد المصادر السابقة حرفيًا.
-- آمن على قاعدة قائمة: لا يقرأ أو يغيّر صفوفًا موجودة؛ والمهاجر يسجّل الملف بـ checksum فلا يُنفَّذ مرتين.

-- ── سجل تغييرات الحسابات الوسيطة (من/إلى، السبب، المستخدم، التاريخ، قيود النقل) — للإلحاق فقط ──
CREATE TABLE trs_account_changes (
  id              INTEGER PRIMARY KEY,
  setting         TEXT NOT NULL CHECK (setting IN ('cheques_in_account_id', 'cheques_out_account_id', 'transit_account_id', 'unallocated_account_id')),
  from_account_id INTEGER REFERENCES accounts (id),
  to_account_id   INTEGER REFERENCES accounts (id),
  transfer_date   TEXT CHECK (transfer_date IS NULL OR date(transfer_date) IS transfer_date),
  reason          TEXT NOT NULL CHECK (length(reason) BETWEEN 3 AND 500),
  open_items      TEXT NOT NULL CHECK (json_valid(open_items)),   -- البنود المفتوحة وأرصدة الحساب القديم لكل فرع/عملة لحظة التغيير
  journals        TEXT NOT NULL CHECK (json_valid(journals)),     -- أرقام قيود النقل
  changed_by      INTEGER NOT NULL,
  changed_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
) STRICT;
CREATE TRIGGER trs_account_changes_no_update BEFORE UPDATE ON trs_account_changes BEGIN SELECT RAISE(ABORT, 'account change log is append-only'); END;
CREATE TRIGGER trs_account_changes_no_delete BEFORE DELETE ON trs_account_changes BEGIN SELECT RAISE(ABORT, 'account change log is append-only'); END;

-- ── قيود النقل (نفس بنية قيود الخزينة) ──
CREATE TABLE trs_acct_journals (
  id               INTEGER PRIMARY KEY,
  source_kind      TEXT NOT NULL CHECK (source_kind IN ('account_transfer')),
  source_id        INTEGER NOT NULL,
  branch_id        INTEGER NOT NULL REFERENCES branches (id),
  entry_date       TEXT NOT NULL CHECK (date(entry_date) IS entry_date),
  description      TEXT NOT NULL CHECK (length(description) BETWEEN 1 AND 300),
  reverses_id      INTEGER UNIQUE REFERENCES trs_acct_journals (id),
  gl_number        TEXT UNIQUE CHECK (gl_number IS NULL OR length(gl_number) BETWEEN 3 AND 80),
  gl_total         TEXT CHECK (gl_total IS NULL OR ((gl_total = '0' OR ((gl_total GLOB '[1-9]*' OR gl_total GLOB '0.[0-9]*') AND gl_total NOT GLOB '*[^0-9.]*' AND gl_total NOT GLOB '*.*.*' AND gl_total NOT GLOB '*.' AND gl_total NOT GLOB '*.*0' AND (instr(gl_total, '.') = 0 OR length(gl_total) - instr(gl_total, '.') <= 8) AND (CASE WHEN instr(gl_total, '.') = 0 THEN length(gl_total) ELSE instr(gl_total, '.') - 1 END) <= 20)))),
  fiscal_period_id INTEGER REFERENCES fiscal_periods (id),
  created_by       INTEGER NOT NULL,
  created_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  CHECK ((gl_number IS NULL) = (gl_total IS NULL))
) STRICT;
CREATE INDEX trs_acct_journals_source ON trs_acct_journals (source_kind, source_id);
CREATE TRIGGER trs_acct_journals_no_delete BEFORE DELETE ON trs_acct_journals BEGIN SELECT RAISE(ABORT, 'treasury account transfer journals are immutable'); END;
CREATE TRIGGER trs_acct_journals_update_rules BEFORE UPDATE ON trs_acct_journals
BEGIN
  SELECT RAISE(ABORT, 'treasury account transfer journals are immutable') WHERE NOT (OLD.gl_number IS NULL AND NEW.gl_number IS NOT NULL
    AND NEW.source_kind = OLD.source_kind AND NEW.source_id = OLD.source_id AND NEW.branch_id = OLD.branch_id AND NEW.entry_date = OLD.entry_date AND NEW.reverses_id IS OLD.reverses_id);
END;
CREATE TABLE trs_acct_gl_lines (
  id             INTEGER PRIMARY KEY,
  journal_id     INTEGER NOT NULL REFERENCES trs_acct_journals (id),
  line_no        INTEGER NOT NULL CHECK (line_no >= 1),
  role           TEXT NOT NULL CHECK (role IN ('from_account', 'to_account')),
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
CREATE INDEX trs_acct_gl_lines_journal ON trs_acct_gl_lines (journal_id);
CREATE TRIGGER trs_acct_gl_lines_insert_rules BEFORE INSERT ON trs_acct_gl_lines
WHEN NOT EXISTS (SELECT 1 FROM trs_acct_journals WHERE id = NEW.journal_id AND gl_number IS NULL)
BEGIN SELECT RAISE(ABORT, 'treasury account transfer lines are written while posting only'); END;
CREATE TRIGGER trs_acct_gl_lines_no_update BEFORE UPDATE ON trs_acct_gl_lines BEGIN SELECT RAISE(ABORT, 'treasury account transfer lines are immutable'); END;
CREATE TRIGGER trs_acct_gl_lines_no_delete BEFORE DELETE ON trs_acct_gl_lines BEGIN SELECT RAISE(ABORT, 'treasury account transfer lines are immutable'); END;

-- ── سلسلة ترقيم قيود النقل ──
INSERT INTO document_series (code, doc_type, name_ar, name_en, prefix, is_default) VALUES
  ('TAJ', 'trs_account_transfer', 'قيود نقل أرصدة الحسابات الوسيطة', 'Intermediary account transfers', 'TAJ', 1);

-- مصدر الأستاذ الجديد (treasury_adjustment) يُضاف إلى trigger gl_entries_insert_rules في manufacturing/0002 (آخر وحدة في ترتيب الترحيل،
-- فلا يستبدله ترحيل وحدة لاحقة في التثبيت الجديد).

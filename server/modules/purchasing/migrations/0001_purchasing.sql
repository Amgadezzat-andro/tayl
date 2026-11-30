-- TAYL Phase 7 (0.8.0) — المشتريات والموردون والحسابات الدائنة.
-- لا تُعدَّل بعد التطبيق؛ أي تغيير = ترحيل جديد.
-- القيم العشرية نصوص قانونية (لا REAL أبدًا): الكميات quantity (8)، المبالغ amount (8)، الأسعار unit_price (10)، أسعار الصرف fx_rate (12)، النسب rate (8).
-- مصدر الحقيقة: المخزون عبر محرك المخزون فقط، والأستاذ عبر services.ledger.post() فقط (مصدر خامس purchasing)، والخزينة = حساب الخزينة في الأستاذ.
-- رصيد المورد غير مخزن في أي حقل: يُستنتج من pur_ap_entries (حركات فرعية غير قابلة للتعديل، كل منها مرتبط بقيده).

-- ── الإعدادات والربط المحاسبي (صف واحد) ──
CREATE TABLE pur_settings (
  id                         INTEGER PRIMARY KEY CHECK (id = 1),
  ap_account_id              INTEGER REFERENCES accounts (id),   -- حساب الموردين (المراقبة) الافتراضي
  advance_account_id         INTEGER REFERENCES accounts (id),   -- دفعات مقدمة للموردين
  grni_account_id            INTEGER REFERENCES accounts (id),   -- مستلم غير مفوتر (وسيط الاستلام/التحميل)
  price_variance_account_id  INTEGER REFERENCES accounts (id),   -- فروق أسعار وتكلفة المستهلك
  fx_gain_account_id         INTEGER REFERENCES accounts (id),
  fx_loss_account_id         INTEGER REFERENCES accounts (id),
  discount_account_id        INTEGER REFERENCES accounts (id),   -- خصم السداد (النقدي) المكتسب
  rate_type                  TEXT NOT NULL DEFAULT 'average' CHECK (rate_type IN ('buy', 'sell', 'average')),
  requisition_approval       INTEGER NOT NULL DEFAULT 1 CHECK (requisition_approval IN (0, 1)),
  order_approval             INTEGER NOT NULL DEFAULT 1 CHECK (order_approval IN (0, 1)),
  approver_must_differ       INTEGER NOT NULL DEFAULT 0 CHECK (approver_must_differ IN (0, 1)),
  allow_direct_orders        INTEGER NOT NULL DEFAULT 1 CHECK (allow_direct_orders IN (0, 1)),
  allow_direct_receipts      INTEGER NOT NULL DEFAULT 1 CHECK (allow_direct_receipts IN (0, 1)),
  allow_direct_invoices      INTEGER NOT NULL DEFAULT 1 CHECK (allow_direct_invoices IN (0, 1)),
  allow_misc_suppliers       INTEGER NOT NULL DEFAULT 1 CHECK (allow_misc_suppliers IN (0, 1)),
  duplicate_invoice_policy   TEXT NOT NULL DEFAULT 'block' CHECK (duplicate_invoice_policy IN ('block', 'warn')),
  qty_tolerance_pct          TEXT NOT NULL DEFAULT '0' CHECK ((qty_tolerance_pct = '0' OR ((qty_tolerance_pct GLOB '[1-9]*' OR qty_tolerance_pct GLOB '0.[0-9]*') AND qty_tolerance_pct NOT GLOB '*[^0-9.]*' AND qty_tolerance_pct NOT GLOB '*.*.*' AND qty_tolerance_pct NOT GLOB '*.' AND qty_tolerance_pct NOT GLOB '*.*0' AND (instr(qty_tolerance_pct, '.') = 0 OR length(qty_tolerance_pct) - instr(qty_tolerance_pct, '.') <= 8) AND (CASE WHEN instr(qty_tolerance_pct, '.') = 0 THEN length(qty_tolerance_pct) ELSE instr(qty_tolerance_pct, '.') - 1 END) <= 12))),
  price_tolerance_pct        TEXT NOT NULL DEFAULT '0' CHECK ((price_tolerance_pct = '0' OR ((price_tolerance_pct GLOB '[1-9]*' OR price_tolerance_pct GLOB '0.[0-9]*') AND price_tolerance_pct NOT GLOB '*[^0-9.]*' AND price_tolerance_pct NOT GLOB '*.*.*' AND price_tolerance_pct NOT GLOB '*.' AND price_tolerance_pct NOT GLOB '*.*0' AND (instr(price_tolerance_pct, '.') = 0 OR length(price_tolerance_pct) - instr(price_tolerance_pct, '.') <= 8) AND (CASE WHEN instr(price_tolerance_pct, '.') = 0 THEN length(price_tolerance_pct) ELSE instr(price_tolerance_pct, '.') - 1 END) <= 12))),
  tax_tolerance_amount       TEXT NOT NULL DEFAULT '0' CHECK ((tax_tolerance_amount = '0' OR ((tax_tolerance_amount GLOB '[1-9]*' OR tax_tolerance_amount GLOB '0.[0-9]*') AND tax_tolerance_amount NOT GLOB '*[^0-9.]*' AND tax_tolerance_amount NOT GLOB '*.*.*' AND tax_tolerance_amount NOT GLOB '*.' AND tax_tolerance_amount NOT GLOB '*.*0' AND (instr(tax_tolerance_amount, '.') = 0 OR length(tax_tolerance_amount) - instr(tax_tolerance_amount, '.') <= 8) AND (CASE WHEN instr(tax_tolerance_amount, '.') = 0 THEN length(tax_tolerance_amount) ELSE instr(tax_tolerance_amount, '.') - 1 END) <= 20))),
  over_receipt_pct           TEXT NOT NULL DEFAULT '0' CHECK ((over_receipt_pct = '0' OR ((over_receipt_pct GLOB '[1-9]*' OR over_receipt_pct GLOB '0.[0-9]*') AND over_receipt_pct NOT GLOB '*[^0-9.]*' AND over_receipt_pct NOT GLOB '*.*.*' AND over_receipt_pct NOT GLOB '*.' AND over_receipt_pct NOT GLOB '*.*0' AND (instr(over_receipt_pct, '.') = 0 OR length(over_receipt_pct) - instr(over_receipt_pct, '.') <= 8) AND (CASE WHEN instr(over_receipt_pct, '.') = 0 THEN length(over_receipt_pct) ELSE instr(over_receipt_pct, '.') - 1 END) <= 12))),
  aging_buckets              TEXT NOT NULL DEFAULT '30,60,90,120' CHECK (length(aging_buckets) BETWEEN 1 AND 60 AND aging_buckets NOT GLOB '*[^0-9,]*'),
  due_soon_days              INTEGER NOT NULL DEFAULT 7 CHECK (due_soon_days BETWEEN 1 AND 365),
  updated_at                 TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
) STRICT;
INSERT INTO pur_settings (id) VALUES (1);
CREATE TRIGGER pur_settings_no_delete BEFORE DELETE ON pur_settings BEGIN SELECT RAISE(ABORT, 'purchasing settings row is fixed'); END;

-- ── رموز الضرائب (قابلة للضبط بالكامل؛ لا نسب ثابتة في الكود) ──
CREATE TABLE pur_tax_codes (
  id          INTEGER PRIMARY KEY,
  code        TEXT NOT NULL UNIQUE CHECK (length(code) BETWEEN 1 AND 30 AND code = upper(code)),
  name_ar     TEXT NOT NULL CHECK (length(name_ar) BETWEEN 1 AND 120),
  name_en     TEXT NOT NULL CHECK (length(name_en) BETWEEN 1 AND 120),
  rate        TEXT NOT NULL CHECK ((rate = '0' OR ((rate GLOB '[1-9]*' OR rate GLOB '0.[0-9]*') AND rate NOT GLOB '*[^0-9.]*' AND rate NOT GLOB '*.*.*' AND rate NOT GLOB '*.' AND rate NOT GLOB '*.*0' AND (instr(rate, '.') = 0 OR length(rate) - instr(rate, '.') <= 8) AND (CASE WHEN instr(rate, '.') = 0 THEN length(rate) ELSE instr(rate, '.') - 1 END) <= 12))),                 -- نسبة مئوية (14 = 14%)
  recoverable INTEGER NOT NULL DEFAULT 1 CHECK (recoverable IN (0, 1)),   -- 0 = تُضاف إلى التكلفة/المصروف
  account_id  INTEGER REFERENCES accounts (id),                    -- ضريبة المدخلات القابلة للاسترداد
  description TEXT CHECK (description IS NULL OR length(description) <= 500),
  is_active   INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  is_usable   INTEGER NOT NULL DEFAULT 1 CHECK (is_usable IN (0, 1)),
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  CHECK (recoverable = 0 OR rate = '0' OR account_id IS NOT NULL)
) STRICT;

-- ── مجموعات الموردين والموردون ──
CREATE TABLE pur_supplier_groups (
  id                 INTEGER PRIMARY KEY,
  code               TEXT NOT NULL UNIQUE CHECK (length(code) BETWEEN 1 AND 30 AND code = upper(code)),
  name_ar            TEXT NOT NULL CHECK (length(name_ar) BETWEEN 1 AND 120),
  name_en            TEXT NOT NULL CHECK (length(name_en) BETWEEN 1 AND 120),
  ap_account_id      INTEGER REFERENCES accounts (id),
  advance_account_id INTEGER REFERENCES accounts (id),
  description        TEXT CHECK (description IS NULL OR length(description) <= 500),
  is_active          INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  created_at         TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at         TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
) STRICT;

CREATE TABLE pur_suppliers (
  id                 INTEGER PRIMARY KEY,
  code               TEXT NOT NULL UNIQUE CHECK (length(code) BETWEEN 1 AND 30 AND code = upper(code)),
  name_ar            TEXT NOT NULL CHECK (length(name_ar) BETWEEN 1 AND 200),
  name_en            TEXT NOT NULL CHECK (length(name_en) BETWEEN 1 AND 200),
  legal_name         TEXT CHECK (legal_name IS NULL OR length(legal_name) <= 200),
  supplier_type      TEXT NOT NULL CHECK (supplier_type IN ('company', 'individual', 'local', 'foreign', 'service_provider', 'miscellaneous')),
  group_id           INTEGER REFERENCES pur_supplier_groups (id),
  phone              TEXT CHECK (phone IS NULL OR (length(phone) BETWEEN 3 AND 40 AND phone NOT GLOB '*[^0-9+() -]*')),
  email              TEXT CHECK (email IS NULL OR (length(email) BETWEEN 3 AND 120 AND email LIKE '%_@_%')),
  address            TEXT CHECK (address IS NULL OR length(address) <= 300),
  city               TEXT CHECK (city IS NULL OR length(city) <= 80),
  country            TEXT CHECK (country IS NULL OR length(country) <= 80),
  contact_person     TEXT CHECK (contact_person IS NULL OR length(contact_person) <= 120),
  tax_number         TEXT CHECK (tax_number IS NULL OR length(tax_number) BETWEEN 2 AND 40),
  registration_no    TEXT CHECK (registration_no IS NULL OR length(registration_no) <= 40),
  einvoice_id        TEXT CHECK (einvoice_id IS NULL OR length(einvoice_id) <= 60),
  currency_id        INTEGER NOT NULL REFERENCES currencies (id),
  payment_term_id    INTEGER REFERENCES payment_terms (id),
  credit_days        INTEGER CHECK (credit_days IS NULL OR credit_days BETWEEN 0 AND 3650),
  credit_limit       TEXT CHECK (credit_limit IS NULL OR ((credit_limit = '0' OR ((credit_limit GLOB '[1-9]*' OR credit_limit GLOB '0.[0-9]*') AND credit_limit NOT GLOB '*[^0-9.]*' AND credit_limit NOT GLOB '*.*.*' AND credit_limit NOT GLOB '*.' AND credit_limit NOT GLOB '*.*0' AND (instr(credit_limit, '.') = 0 OR length(credit_limit) - instr(credit_limit, '.') <= 8) AND (CASE WHEN instr(credit_limit, '.') = 0 THEN length(credit_limit) ELSE instr(credit_limit, '.') - 1 END) <= 20)))),   -- بالعملة الأساسية، اختياري
  ap_account_id      INTEGER REFERENCES accounts (id),   -- NULL = من المجموعة ثم الإعدادات
  advance_account_id INTEGER REFERENCES accounts (id),
  classification     TEXT CHECK (classification IS NULL OR length(classification) <= 60),
  notes              TEXT CHECK (notes IS NULL OR length(notes) <= 1000),
  all_branches       INTEGER NOT NULL DEFAULT 1 CHECK (all_branches IN (0, 1)),
  is_active          INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  created_at         TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at         TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
) STRICT;
CREATE INDEX pur_suppliers_tax ON pur_suppliers (tax_number);
CREATE INDEX pur_suppliers_phone ON pur_suppliers (phone);
CREATE INDEX pur_suppliers_group ON pur_suppliers (group_id);
-- المورد المرتبط بمستندات لا يُحذف (يُوقف فقط)
CREATE TRIGGER pur_suppliers_no_delete_used BEFORE DELETE ON pur_suppliers
WHEN EXISTS (SELECT 1 FROM pur_orders WHERE supplier_id = OLD.id) OR EXISTS (SELECT 1 FROM pur_receipts WHERE supplier_id = OLD.id)
  OR EXISTS (SELECT 1 FROM pur_invoices WHERE supplier_id = OLD.id) OR EXISTS (SELECT 1 FROM pur_payments WHERE supplier_id = OLD.id)
  OR EXISTS (SELECT 1 FROM pur_quotes WHERE supplier_id = OLD.id) OR EXISTS (SELECT 1 FROM pur_ap_entries WHERE supplier_id = OLD.id)
BEGIN SELECT RAISE(ABORT, 'supplier has transactions; deactivate instead'); END;

CREATE TABLE pur_supplier_branches (
  supplier_id INTEGER NOT NULL REFERENCES pur_suppliers (id) ON DELETE CASCADE,
  branch_id   INTEGER NOT NULL REFERENCES branches (id),
  PRIMARY KEY (supplier_id, branch_id)
) STRICT, WITHOUT ROWID;

-- البيانات البنكية: حساسة (تُقنّع لغير المصرح له في العرض والتدقيق)
CREATE TABLE pur_supplier_banks (
  id             INTEGER PRIMARY KEY,
  supplier_id    INTEGER NOT NULL REFERENCES pur_suppliers (id) ON DELETE CASCADE,
  bank_name      TEXT NOT NULL CHECK (length(bank_name) BETWEEN 1 AND 120),
  account_name   TEXT CHECK (account_name IS NULL OR length(account_name) <= 120),
  account_number TEXT CHECK (account_number IS NULL OR length(account_number) BETWEEN 4 AND 34),
  iban           TEXT CHECK (iban IS NULL OR length(iban) BETWEEN 15 AND 34),
  swift          TEXT CHECK (swift IS NULL OR length(swift) BETWEEN 8 AND 11),
  currency_id    INTEGER REFERENCES currencies (id),
  is_default     INTEGER NOT NULL DEFAULT 0 CHECK (is_default IN (0, 1)),
  is_active      INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  created_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  CHECK (account_number IS NOT NULL OR iban IS NOT NULL)
) STRICT;
CREATE INDEX pur_supplier_banks_supplier ON pur_supplier_banks (supplier_id);

-- ── طلبات الشراء الداخلية ──
CREATE TABLE pur_requisitions (
  id              INTEGER PRIMARY KEY,
  number          TEXT UNIQUE CHECK (number IS NULL OR length(number) BETWEEN 3 AND 80),
  series_id       INTEGER REFERENCES document_series (id),
  fiscal_year_id  INTEGER REFERENCES fiscal_years (id),
  branch_id       INTEGER NOT NULL REFERENCES branches (id),
  department      TEXT CHECK (department IS NULL OR length(department) <= 120),
  cost_center_id  INTEGER REFERENCES cost_centers (id),
  warehouse_id    INTEGER REFERENCES inv_warehouses (id),
  req_date        TEXT NOT NULL CHECK (date(req_date) IS req_date),
  needed_by       TEXT CHECK (needed_by IS NULL OR date(needed_by) IS needed_by),
  priority        TEXT NOT NULL DEFAULT 'normal' CHECK (priority IN ('low', 'normal', 'high', 'urgent')),
  reason          TEXT CHECK (reason IS NULL OR length(reason) <= 500),
  notes           TEXT CHECK (notes IS NULL OR length(notes) <= 1000),
  status          TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'submitted', 'under_review', 'approved', 'rejected', 'closed', 'cancelled')),
  status_reason   TEXT CHECK (status_reason IS NULL OR length(status_reason) <= 500),
  submitted_by    INTEGER, submitted_at TEXT,
  reviewed_by     INTEGER, reviewed_at TEXT,
  decided_by      INTEGER, decided_at TEXT,
  closed_by       INTEGER, closed_at TEXT,
  created_by      INTEGER NOT NULL,
  created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_by      INTEGER,
  updated_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  CHECK (status = 'draft' OR status = 'cancelled' OR number IS NOT NULL),
  CHECK (status NOT IN ('rejected', 'closed', 'cancelled') OR status_reason IS NOT NULL OR status = 'closed')
) STRICT;
CREATE INDEX pur_requisitions_status ON pur_requisitions (status, req_date);
CREATE INDEX pur_requisitions_branch ON pur_requisitions (branch_id);
CREATE TRIGGER pur_requisitions_no_delete BEFORE DELETE ON pur_requisitions BEGIN SELECT RAISE(ABORT, 'requisitions are kept; cancel instead'); END;
-- المعتمد لا يُعدَّل (إلا الإغلاق)، والنهائي ثابت
CREATE TRIGGER pur_requisitions_frozen BEFORE UPDATE ON pur_requisitions WHEN OLD.status IN ('approved', 'rejected', 'closed', 'cancelled')
BEGIN
  SELECT RAISE(ABORT, 'approved requisitions cannot be modified') WHERE NOT (OLD.status = 'approved' AND NEW.status = 'closed'
    AND NEW.number = OLD.number AND NEW.branch_id = OLD.branch_id AND NEW.req_date = OLD.req_date);
END;

CREATE TABLE pur_requisition_lines (
  id             INTEGER PRIMARY KEY,
  req_id         INTEGER NOT NULL REFERENCES pur_requisitions (id),
  line_no        INTEGER NOT NULL CHECK (line_no >= 1),
  item_id        INTEGER REFERENCES inv_items (id),
  description    TEXT CHECK (description IS NULL OR length(description) <= 300),
  unit_id        INTEGER REFERENCES units (id),
  factor         TEXT NOT NULL DEFAULT '1' CHECK ((factor <> '0' AND (factor = '0' OR ((factor GLOB '[1-9]*' OR factor GLOB '0.[0-9]*') AND factor NOT GLOB '*[^0-9.]*' AND factor NOT GLOB '*.*.*' AND factor NOT GLOB '*.' AND factor NOT GLOB '*.*0' AND (instr(factor, '.') = 0 OR length(factor) - instr(factor, '.') <= 8) AND (CASE WHEN instr(factor, '.') = 0 THEN length(factor) ELSE instr(factor, '.') - 1 END) <= 20)))),
  qty            TEXT NOT NULL CHECK ((qty <> '0' AND (qty = '0' OR ((qty GLOB '[1-9]*' OR qty GLOB '0.[0-9]*') AND qty NOT GLOB '*[^0-9.]*' AND qty NOT GLOB '*.*.*' AND qty NOT GLOB '*.' AND qty NOT GLOB '*.*0' AND (instr(qty, '.') = 0 OR length(qty) - instr(qty, '.') <= 8) AND (CASE WHEN instr(qty, '.') = 0 THEN length(qty) ELSE instr(qty, '.') - 1 END) <= 20)))),
  base_qty       TEXT NOT NULL CHECK ((base_qty <> '0' AND (base_qty = '0' OR ((base_qty GLOB '[1-9]*' OR base_qty GLOB '0.[0-9]*') AND base_qty NOT GLOB '*[^0-9.]*' AND base_qty NOT GLOB '*.*.*' AND base_qty NOT GLOB '*.' AND base_qty NOT GLOB '*.*0' AND (instr(base_qty, '.') = 0 OR length(base_qty) - instr(base_qty, '.') <= 8) AND (CASE WHEN instr(base_qty, '.') = 0 THEN length(base_qty) ELSE instr(base_qty, '.') - 1 END) <= 20)))),
  approved_qty   TEXT CHECK (approved_qty IS NULL OR ((approved_qty = '0' OR ((approved_qty GLOB '[1-9]*' OR approved_qty GLOB '0.[0-9]*') AND approved_qty NOT GLOB '*[^0-9.]*' AND approved_qty NOT GLOB '*.*.*' AND approved_qty NOT GLOB '*.' AND approved_qty NOT GLOB '*.*0' AND (instr(approved_qty, '.') = 0 OR length(approved_qty) - instr(approved_qty, '.') <= 8) AND (CASE WHEN instr(approved_qty, '.') = 0 THEN length(approved_qty) ELSE instr(approved_qty, '.') - 1 END) <= 20)))),   -- بوحدة الطلب
  spec           TEXT CHECK (spec IS NULL OR length(spec) <= 500),
  warehouse_id   INTEGER REFERENCES inv_warehouses (id),
  cost_center_id INTEGER REFERENCES cost_centers (id),
  notes          TEXT CHECK (notes IS NULL OR length(notes) <= 300),
  UNIQUE (req_id, line_no),
  CHECK (item_id IS NOT NULL OR description IS NOT NULL)
) STRICT;
CREATE INDEX pur_requisition_lines_item ON pur_requisition_lines (item_id);
CREATE TRIGGER pur_requisition_lines_ins BEFORE INSERT ON pur_requisition_lines WHEN (SELECT status FROM pur_requisitions WHERE id = NEW.req_id) IS NOT 'draft'
BEGIN SELECT RAISE(ABORT, 'requisition lines are editable in drafts only'); END;
CREATE TRIGGER pur_requisition_lines_del BEFORE DELETE ON pur_requisition_lines WHEN (SELECT status FROM pur_requisitions WHERE id = OLD.req_id) IS NOT 'draft'
BEGIN SELECT RAISE(ABORT, 'requisition lines are editable in drafts only'); END;
CREATE TRIGGER pur_requisition_lines_upd BEFORE UPDATE ON pur_requisition_lines WHEN (SELECT status FROM pur_requisitions WHERE id = OLD.req_id) NOT IN ('draft', 'submitted', 'under_review')
BEGIN SELECT RAISE(ABORT, 'requisition lines are fixed after the decision'); END;

-- ── طلبات عروض الأسعار والعروض ──
CREATE TABLE pur_rfqs (
  id               INTEGER PRIMARY KEY,
  number           TEXT UNIQUE CHECK (number IS NULL OR length(number) BETWEEN 3 AND 80),
  series_id        INTEGER REFERENCES document_series (id),
  fiscal_year_id   INTEGER REFERENCES fiscal_years (id),
  branch_id        INTEGER NOT NULL REFERENCES branches (id),
  rfq_date         TEXT NOT NULL CHECK (date(rfq_date) IS rfq_date),
  respond_by       TEXT CHECK (respond_by IS NULL OR date(respond_by) IS respond_by),
  requisition_id   INTEGER REFERENCES pur_requisitions (id),
  delivery_terms   TEXT CHECK (delivery_terms IS NULL OR length(delivery_terms) <= 300),
  payment_term_id  INTEGER REFERENCES payment_terms (id),
  notes            TEXT CHECK (notes IS NULL OR length(notes) <= 1000),
  status           TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'sent', 'awarded', 'closed', 'cancelled')),
  awarded_quote_id INTEGER REFERENCES pur_quotes (id),
  award_reason     TEXT CHECK (award_reason IS NULL OR length(award_reason) BETWEEN 3 AND 500),
  awarded_lowest   INTEGER CHECK (awarded_lowest IS NULL OR awarded_lowest IN (0, 1)),
  awarded_by       INTEGER, awarded_at TEXT,
  status_reason    TEXT CHECK (status_reason IS NULL OR length(status_reason) <= 500),
  created_by       INTEGER NOT NULL,
  created_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  CHECK (status = 'draft' OR status = 'cancelled' OR number IS NOT NULL),
  CHECK ((status = 'awarded') = (awarded_quote_id IS NOT NULL) OR status = 'closed'),
  CHECK (awarded_quote_id IS NULL OR awarded_lowest = 1 OR award_reason IS NOT NULL)
) STRICT;
CREATE TRIGGER pur_rfqs_no_delete BEFORE DELETE ON pur_rfqs BEGIN SELECT RAISE(ABORT, 'quotation requests are kept; cancel instead'); END;
CREATE TRIGGER pur_rfqs_awarded_frozen BEFORE UPDATE ON pur_rfqs WHEN OLD.status IN ('awarded', 'closed', 'cancelled')
BEGIN
  SELECT RAISE(ABORT, 'awarded quotation requests are kept as they were') WHERE NOT (OLD.status = 'awarded' AND NEW.status = 'closed' AND NEW.awarded_quote_id IS OLD.awarded_quote_id);
END;

CREATE TABLE pur_rfq_lines (
  id                  INTEGER PRIMARY KEY,
  rfq_id              INTEGER NOT NULL REFERENCES pur_rfqs (id),
  line_no             INTEGER NOT NULL CHECK (line_no >= 1),
  item_id             INTEGER REFERENCES inv_items (id),
  description         TEXT CHECK (description IS NULL OR length(description) <= 300),
  unit_id             INTEGER REFERENCES units (id),
  factor              TEXT NOT NULL DEFAULT '1' CHECK ((factor <> '0' AND (factor = '0' OR ((factor GLOB '[1-9]*' OR factor GLOB '0.[0-9]*') AND factor NOT GLOB '*[^0-9.]*' AND factor NOT GLOB '*.*.*' AND factor NOT GLOB '*.' AND factor NOT GLOB '*.*0' AND (instr(factor, '.') = 0 OR length(factor) - instr(factor, '.') <= 8) AND (CASE WHEN instr(factor, '.') = 0 THEN length(factor) ELSE instr(factor, '.') - 1 END) <= 20)))),
  qty                 TEXT NOT NULL CHECK ((qty <> '0' AND (qty = '0' OR ((qty GLOB '[1-9]*' OR qty GLOB '0.[0-9]*') AND qty NOT GLOB '*[^0-9.]*' AND qty NOT GLOB '*.*.*' AND qty NOT GLOB '*.' AND qty NOT GLOB '*.*0' AND (instr(qty, '.') = 0 OR length(qty) - instr(qty, '.') <= 8) AND (CASE WHEN instr(qty, '.') = 0 THEN length(qty) ELSE instr(qty, '.') - 1 END) <= 20)))),
  base_qty            TEXT NOT NULL CHECK ((base_qty <> '0' AND (base_qty = '0' OR ((base_qty GLOB '[1-9]*' OR base_qty GLOB '0.[0-9]*') AND base_qty NOT GLOB '*[^0-9.]*' AND base_qty NOT GLOB '*.*.*' AND base_qty NOT GLOB '*.' AND base_qty NOT GLOB '*.*0' AND (instr(base_qty, '.') = 0 OR length(base_qty) - instr(base_qty, '.') <= 8) AND (CASE WHEN instr(base_qty, '.') = 0 THEN length(base_qty) ELSE instr(base_qty, '.') - 1 END) <= 20)))),
  requisition_line_id INTEGER REFERENCES pur_requisition_lines (id),
  spec                TEXT CHECK (spec IS NULL OR length(spec) <= 500),
  UNIQUE (rfq_id, line_no),
  CHECK (item_id IS NOT NULL OR description IS NOT NULL)
) STRICT;
CREATE TRIGGER pur_rfq_lines_ins BEFORE INSERT ON pur_rfq_lines WHEN (SELECT status FROM pur_rfqs WHERE id = NEW.rfq_id) IS NOT 'draft'
BEGIN SELECT RAISE(ABORT, 'quotation request lines are editable in drafts only'); END;
CREATE TRIGGER pur_rfq_lines_upd BEFORE UPDATE ON pur_rfq_lines WHEN (SELECT status FROM pur_rfqs WHERE id = OLD.rfq_id) IS NOT 'draft'
BEGIN SELECT RAISE(ABORT, 'quotation request lines are editable in drafts only'); END;
CREATE TRIGGER pur_rfq_lines_del BEFORE DELETE ON pur_rfq_lines WHEN (SELECT status FROM pur_rfqs WHERE id = OLD.rfq_id) IS NOT 'draft'
BEGIN SELECT RAISE(ABORT, 'quotation request lines are editable in drafts only'); END;

CREATE TABLE pur_quotes (
  id              INTEGER PRIMARY KEY,
  rfq_id          INTEGER NOT NULL REFERENCES pur_rfqs (id),
  supplier_id     INTEGER NOT NULL REFERENCES pur_suppliers (id),
  status          TEXT NOT NULL DEFAULT 'invited' CHECK (status IN ('invited', 'received', 'declined')),
  quote_ref       TEXT CHECK (quote_ref IS NULL OR length(quote_ref) <= 60),
  quote_date      TEXT CHECK (quote_date IS NULL OR date(quote_date) IS quote_date),
  valid_until     TEXT CHECK (valid_until IS NULL OR date(valid_until) IS valid_until),
  currency_id     INTEGER NOT NULL REFERENCES currencies (id),
  rate            TEXT NOT NULL DEFAULT '1' CHECK ((rate <> '0' AND (rate = '0' OR ((rate GLOB '[1-9]*' OR rate GLOB '0.[0-9]*') AND rate NOT GLOB '*[^0-9.]*' AND rate NOT GLOB '*.*.*' AND rate NOT GLOB '*.' AND rate NOT GLOB '*.*0' AND (instr(rate, '.') = 0 OR length(rate) - instr(rate, '.') <= 12) AND (CASE WHEN instr(rate, '.') = 0 THEN length(rate) ELSE instr(rate, '.') - 1 END) <= 12)))),
  delivery_days   INTEGER CHECK (delivery_days IS NULL OR delivery_days BETWEEN 0 AND 3650),
  payment_term_id INTEGER REFERENCES payment_terms (id),
  delivery_terms  TEXT CHECK (delivery_terms IS NULL OR length(delivery_terms) <= 300),
  quality_notes   TEXT CHECK (quality_notes IS NULL OR length(quality_notes) <= 500),
  notes           TEXT CHECK (notes IS NULL OR length(notes) <= 1000),
  created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (rfq_id, supplier_id)
) STRICT;
CREATE TRIGGER pur_quotes_no_delete BEFORE DELETE ON pur_quotes WHEN (SELECT status FROM pur_rfqs WHERE id = OLD.rfq_id) IS NOT 'draft'
BEGIN SELECT RAISE(ABORT, 'quotations are kept for review'); END;
CREATE TRIGGER pur_quotes_frozen BEFORE UPDATE ON pur_quotes WHEN (SELECT status FROM pur_rfqs WHERE id = OLD.rfq_id) IN ('awarded', 'closed', 'cancelled')
BEGIN SELECT RAISE(ABORT, 'quotations are kept as they were after the award'); END;

CREATE TABLE pur_quote_lines (
  id           INTEGER PRIMARY KEY,
  quote_id     INTEGER NOT NULL REFERENCES pur_quotes (id),
  rfq_line_id  INTEGER NOT NULL REFERENCES pur_rfq_lines (id),
  unit_id      INTEGER REFERENCES units (id),
  factor       TEXT NOT NULL DEFAULT '1' CHECK ((factor <> '0' AND (factor = '0' OR ((factor GLOB '[1-9]*' OR factor GLOB '0.[0-9]*') AND factor NOT GLOB '*[^0-9.]*' AND factor NOT GLOB '*.*.*' AND factor NOT GLOB '*.' AND factor NOT GLOB '*.*0' AND (instr(factor, '.') = 0 OR length(factor) - instr(factor, '.') <= 8) AND (CASE WHEN instr(factor, '.') = 0 THEN length(factor) ELSE instr(factor, '.') - 1 END) <= 20)))),
  qty          TEXT NOT NULL CHECK ((qty <> '0' AND (qty = '0' OR ((qty GLOB '[1-9]*' OR qty GLOB '0.[0-9]*') AND qty NOT GLOB '*[^0-9.]*' AND qty NOT GLOB '*.*.*' AND qty NOT GLOB '*.' AND qty NOT GLOB '*.*0' AND (instr(qty, '.') = 0 OR length(qty) - instr(qty, '.') <= 8) AND (CASE WHEN instr(qty, '.') = 0 THEN length(qty) ELSE instr(qty, '.') - 1 END) <= 20)))),
  unit_price   TEXT NOT NULL CHECK ((unit_price = '0' OR ((unit_price GLOB '[1-9]*' OR unit_price GLOB '0.[0-9]*') AND unit_price NOT GLOB '*[^0-9.]*' AND unit_price NOT GLOB '*.*.*' AND unit_price NOT GLOB '*.' AND unit_price NOT GLOB '*.*0' AND (instr(unit_price, '.') = 0 OR length(unit_price) - instr(unit_price, '.') <= 10) AND (CASE WHEN instr(unit_price, '.') = 0 THEN length(unit_price) ELSE instr(unit_price, '.') - 1 END) <= 20))),
  discount_pct TEXT NOT NULL DEFAULT '0' CHECK ((discount_pct = '0' OR ((discount_pct GLOB '[1-9]*' OR discount_pct GLOB '0.[0-9]*') AND discount_pct NOT GLOB '*[^0-9.]*' AND discount_pct NOT GLOB '*.*.*' AND discount_pct NOT GLOB '*.' AND discount_pct NOT GLOB '*.*0' AND (instr(discount_pct, '.') = 0 OR length(discount_pct) - instr(discount_pct, '.') <= 8) AND (CASE WHEN instr(discount_pct, '.') = 0 THEN length(discount_pct) ELSE instr(discount_pct, '.') - 1 END) <= 12))),
  tax_code_id  INTEGER REFERENCES pur_tax_codes (id),
  lead_days    INTEGER CHECK (lead_days IS NULL OR lead_days BETWEEN 0 AND 3650),
  notes        TEXT CHECK (notes IS NULL OR length(notes) <= 300),
  UNIQUE (quote_id, rfq_line_id)
) STRICT;
CREATE TRIGGER pur_quote_lines_frozen_upd BEFORE UPDATE ON pur_quote_lines
WHEN (SELECT r.status FROM pur_quotes q JOIN pur_rfqs r ON r.id = q.rfq_id WHERE q.id = OLD.quote_id) IN ('awarded', 'closed', 'cancelled')
BEGIN SELECT RAISE(ABORT, 'quotations are kept as they were after the award'); END;
CREATE TRIGGER pur_quote_lines_frozen_del BEFORE DELETE ON pur_quote_lines
WHEN (SELECT r.status FROM pur_quotes q JOIN pur_rfqs r ON r.id = q.rfq_id WHERE q.id = OLD.quote_id) IN ('awarded', 'closed', 'cancelled')
BEGIN SELECT RAISE(ABORT, 'quotations are kept as they were after the award'); END;
CREATE TRIGGER pur_quote_lines_frozen_ins BEFORE INSERT ON pur_quote_lines
WHEN (SELECT r.status FROM pur_quotes q JOIN pur_rfqs r ON r.id = q.rfq_id WHERE q.id = NEW.quote_id) IN ('awarded', 'closed', 'cancelled')
BEGIN SELECT RAISE(ABORT, 'quotations are kept as they were after the award'); END;

-- ── أوامر الشراء ──
CREATE TABLE pur_orders (
  id                INTEGER PRIMARY KEY,
  number            TEXT UNIQUE CHECK (number IS NULL OR length(number) BETWEEN 3 AND 80),
  series_id         INTEGER REFERENCES document_series (id),
  fiscal_year_id    INTEGER REFERENCES fiscal_years (id),
  branch_id         INTEGER NOT NULL REFERENCES branches (id),
  supplier_id       INTEGER NOT NULL REFERENCES pur_suppliers (id),
  warehouse_id      INTEGER REFERENCES inv_warehouses (id),
  delivery_place    TEXT CHECK (delivery_place IS NULL OR length(delivery_place) <= 200),
  order_date        TEXT NOT NULL CHECK (date(order_date) IS order_date),
  expected_date     TEXT CHECK (expected_date IS NULL OR date(expected_date) IS expected_date),
  currency_id       INTEGER NOT NULL REFERENCES currencies (id),
  rate              TEXT NOT NULL CHECK ((rate <> '0' AND (rate = '0' OR ((rate GLOB '[1-9]*' OR rate GLOB '0.[0-9]*') AND rate NOT GLOB '*[^0-9.]*' AND rate NOT GLOB '*.*.*' AND rate NOT GLOB '*.' AND rate NOT GLOB '*.*0' AND (instr(rate, '.') = 0 OR length(rate) - instr(rate, '.') <= 12) AND (CASE WHEN instr(rate, '.') = 0 THEN length(rate) ELSE instr(rate, '.') - 1 END) <= 12)))),
  rate_id           INTEGER REFERENCES exchange_rates (id),
  rate_source       TEXT NOT NULL CHECK (rate_source IN ('base', 'table', 'manual')),
  payment_term_id   INTEGER REFERENCES payment_terms (id),
  payment_snapshot  TEXT CHECK (payment_snapshot IS NULL OR json_valid(payment_snapshot)),
  delivery_terms    TEXT CHECK (delivery_terms IS NULL OR length(delivery_terms) <= 300),
  source            TEXT NOT NULL DEFAULT 'direct' CHECK (source IN ('direct', 'requisition', 'rfq')),
  requisition_id    INTEGER REFERENCES pur_requisitions (id),
  rfq_id            INTEGER REFERENCES pur_rfqs (id),
  quote_id          INTEGER REFERENCES pur_quotes (id),
  direct_reason     TEXT CHECK (direct_reason IS NULL OR length(direct_reason) BETWEEN 3 AND 500),
  credit_reason     TEXT CHECK (credit_reason IS NULL OR length(credit_reason) BETWEEN 3 AND 500),
  status            TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'submitted', 'approved', 'confirmed', 'partial', 'received', 'closed', 'cancelled')),
  revision          INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0),
  status_reason     TEXT CHECK (status_reason IS NULL OR length(status_reason) <= 500),
  gross             TEXT NOT NULL DEFAULT '0' CHECK ((gross = '0' OR ((gross GLOB '[1-9]*' OR gross GLOB '0.[0-9]*') AND gross NOT GLOB '*[^0-9.]*' AND gross NOT GLOB '*.*.*' AND gross NOT GLOB '*.' AND gross NOT GLOB '*.*0' AND (instr(gross, '.') = 0 OR length(gross) - instr(gross, '.') <= 8) AND (CASE WHEN instr(gross, '.') = 0 THEN length(gross) ELSE instr(gross, '.') - 1 END) <= 20))),
  discount          TEXT NOT NULL DEFAULT '0' CHECK ((discount = '0' OR ((discount GLOB '[1-9]*' OR discount GLOB '0.[0-9]*') AND discount NOT GLOB '*[^0-9.]*' AND discount NOT GLOB '*.*.*' AND discount NOT GLOB '*.' AND discount NOT GLOB '*.*0' AND (instr(discount, '.') = 0 OR length(discount) - instr(discount, '.') <= 8) AND (CASE WHEN instr(discount, '.') = 0 THEN length(discount) ELSE instr(discount, '.') - 1 END) <= 20))),
  tax               TEXT NOT NULL DEFAULT '0' CHECK ((tax = '0' OR ((tax GLOB '[1-9]*' OR tax GLOB '0.[0-9]*') AND tax NOT GLOB '*[^0-9.]*' AND tax NOT GLOB '*.*.*' AND tax NOT GLOB '*.' AND tax NOT GLOB '*.*0' AND (instr(tax, '.') = 0 OR length(tax) - instr(tax, '.') <= 8) AND (CASE WHEN instr(tax, '.') = 0 THEN length(tax) ELSE instr(tax, '.') - 1 END) <= 20))),
  net               TEXT NOT NULL DEFAULT '0' CHECK ((net = '0' OR ((net GLOB '[1-9]*' OR net GLOB '0.[0-9]*') AND net NOT GLOB '*[^0-9.]*' AND net NOT GLOB '*.*.*' AND net NOT GLOB '*.' AND net NOT GLOB '*.*0' AND (instr(net, '.') = 0 OR length(net) - instr(net, '.') <= 8) AND (CASE WHEN instr(net, '.') = 0 THEN length(net) ELSE instr(net, '.') - 1 END) <= 20))),          -- الصافي بعد الخصم قبل الضريبة
  total             TEXT NOT NULL DEFAULT '0' CHECK ((total = '0' OR ((total GLOB '[1-9]*' OR total GLOB '0.[0-9]*') AND total NOT GLOB '*[^0-9.]*' AND total NOT GLOB '*.*.*' AND total NOT GLOB '*.' AND total NOT GLOB '*.*0' AND (instr(total, '.') = 0 OR length(total) - instr(total, '.') <= 8) AND (CASE WHEN instr(total, '.') = 0 THEN length(total) ELSE instr(total, '.') - 1 END) <= 20))),        -- الإجمالي المستحق
  notes             TEXT CHECK (notes IS NULL OR length(notes) <= 1000),
  submitted_by      INTEGER, submitted_at TEXT,
  approved_by       INTEGER, approved_at TEXT,
  confirmed_by      INTEGER, confirmed_at TEXT,
  closed_by         INTEGER, closed_at TEXT,
  created_by        INTEGER NOT NULL,
  created_at        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_by        INTEGER,
  updated_at        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  CHECK (status IN ('draft', 'cancelled') OR number IS NOT NULL),
  CHECK (source <> 'direct' OR direct_reason IS NOT NULL OR status IN ('draft', 'cancelled')),
  CHECK (status NOT IN ('approved', 'confirmed', 'partial', 'received', 'closed') OR approved_by IS NOT NULL),
  CHECK (status NOT IN ('closed', 'cancelled') OR status_reason IS NOT NULL)
) STRICT;
CREATE INDEX pur_orders_supplier ON pur_orders (supplier_id, status);
CREATE INDEX pur_orders_status ON pur_orders (status, order_date);
CREATE INDEX pur_orders_branch ON pur_orders (branch_id);
CREATE TRIGGER pur_orders_no_delete BEFORE DELETE ON pur_orders BEGIN SELECT RAISE(ABORT, 'purchase orders are kept; cancel instead'); END;
-- المعتمد لا يتغير إلا بانتقال حالة مشروع أو بتعديل موثق يعيده مسودة بمراجعة جديدة (لا تغيير صامت)
CREATE TRIGGER pur_orders_approved_frozen BEFORE UPDATE ON pur_orders WHEN OLD.status IN ('approved', 'confirmed', 'partial', 'received', 'closed', 'cancelled')
BEGIN
  SELECT RAISE(ABORT, 'approved purchase orders change through a documented amendment only') WHERE NOT (
    NEW.number IS OLD.number AND NEW.supplier_id = OLD.supplier_id AND NEW.branch_id = OLD.branch_id AND NEW.currency_id = OLD.currency_id
    AND ((NEW.status = OLD.status OR NEW.status IN ('approved', 'confirmed', 'partial', 'received', 'closed')) AND OLD.status NOT IN ('closed', 'cancelled')
         AND NEW.rate = OLD.rate AND NEW.total = OLD.total AND NEW.revision = OLD.revision
      OR (NEW.status = 'draft' AND NEW.revision = OLD.revision + 1 AND OLD.status NOT IN ('received', 'closed', 'cancelled'))
      OR (NEW.status = 'cancelled' AND OLD.status IN ('approved', 'confirmed'))));
END;

CREATE TABLE pur_order_lines (
  id                  INTEGER PRIMARY KEY,
  order_id            INTEGER NOT NULL REFERENCES pur_orders (id),
  line_no             INTEGER NOT NULL CHECK (line_no >= 1),
  line_kind           TEXT NOT NULL CHECK (line_kind IN ('item', 'service')),
  item_id             INTEGER REFERENCES inv_items (id),
  description         TEXT CHECK (description IS NULL OR length(description) <= 300),
  unit_id             INTEGER REFERENCES units (id),
  factor              TEXT NOT NULL DEFAULT '1' CHECK ((factor <> '0' AND (factor = '0' OR ((factor GLOB '[1-9]*' OR factor GLOB '0.[0-9]*') AND factor NOT GLOB '*[^0-9.]*' AND factor NOT GLOB '*.*.*' AND factor NOT GLOB '*.' AND factor NOT GLOB '*.*0' AND (instr(factor, '.') = 0 OR length(factor) - instr(factor, '.') <= 8) AND (CASE WHEN instr(factor, '.') = 0 THEN length(factor) ELSE instr(factor, '.') - 1 END) <= 20)))),
  qty                 TEXT NOT NULL CHECK ((qty <> '0' AND (qty = '0' OR ((qty GLOB '[1-9]*' OR qty GLOB '0.[0-9]*') AND qty NOT GLOB '*[^0-9.]*' AND qty NOT GLOB '*.*.*' AND qty NOT GLOB '*.' AND qty NOT GLOB '*.*0' AND (instr(qty, '.') = 0 OR length(qty) - instr(qty, '.') <= 8) AND (CASE WHEN instr(qty, '.') = 0 THEN length(qty) ELSE instr(qty, '.') - 1 END) <= 20)))),
  base_qty            TEXT NOT NULL CHECK ((base_qty <> '0' AND (base_qty = '0' OR ((base_qty GLOB '[1-9]*' OR base_qty GLOB '0.[0-9]*') AND base_qty NOT GLOB '*[^0-9.]*' AND base_qty NOT GLOB '*.*.*' AND base_qty NOT GLOB '*.' AND base_qty NOT GLOB '*.*0' AND (instr(base_qty, '.') = 0 OR length(base_qty) - instr(base_qty, '.') <= 8) AND (CASE WHEN instr(base_qty, '.') = 0 THEN length(base_qty) ELSE instr(base_qty, '.') - 1 END) <= 20)))),
  unit_price          TEXT NOT NULL CHECK ((unit_price = '0' OR ((unit_price GLOB '[1-9]*' OR unit_price GLOB '0.[0-9]*') AND unit_price NOT GLOB '*[^0-9.]*' AND unit_price NOT GLOB '*.*.*' AND unit_price NOT GLOB '*.' AND unit_price NOT GLOB '*.*0' AND (instr(unit_price, '.') = 0 OR length(unit_price) - instr(unit_price, '.') <= 10) AND (CASE WHEN instr(unit_price, '.') = 0 THEN length(unit_price) ELSE instr(unit_price, '.') - 1 END) <= 20))),
  discount_pct        TEXT NOT NULL DEFAULT '0' CHECK ((discount_pct = '0' OR ((discount_pct GLOB '[1-9]*' OR discount_pct GLOB '0.[0-9]*') AND discount_pct NOT GLOB '*[^0-9.]*' AND discount_pct NOT GLOB '*.*.*' AND discount_pct NOT GLOB '*.' AND discount_pct NOT GLOB '*.*0' AND (instr(discount_pct, '.') = 0 OR length(discount_pct) - instr(discount_pct, '.') <= 8) AND (CASE WHEN instr(discount_pct, '.') = 0 THEN length(discount_pct) ELSE instr(discount_pct, '.') - 1 END) <= 12))),
  discount            TEXT NOT NULL DEFAULT '0' CHECK ((discount = '0' OR ((discount GLOB '[1-9]*' OR discount GLOB '0.[0-9]*') AND discount NOT GLOB '*[^0-9.]*' AND discount NOT GLOB '*.*.*' AND discount NOT GLOB '*.' AND discount NOT GLOB '*.*0' AND (instr(discount, '.') = 0 OR length(discount) - instr(discount, '.') <= 8) AND (CASE WHEN instr(discount, '.') = 0 THEN length(discount) ELSE instr(discount, '.') - 1 END) <= 20))),
  tax_code_id         INTEGER REFERENCES pur_tax_codes (id),
  tax_rate            TEXT NOT NULL DEFAULT '0' CHECK ((tax_rate = '0' OR ((tax_rate GLOB '[1-9]*' OR tax_rate GLOB '0.[0-9]*') AND tax_rate NOT GLOB '*[^0-9.]*' AND tax_rate NOT GLOB '*.*.*' AND tax_rate NOT GLOB '*.' AND tax_rate NOT GLOB '*.*0' AND (instr(tax_rate, '.') = 0 OR length(tax_rate) - instr(tax_rate, '.') <= 8) AND (CASE WHEN instr(tax_rate, '.') = 0 THEN length(tax_rate) ELSE instr(tax_rate, '.') - 1 END) <= 12))),
  tax_recoverable     INTEGER NOT NULL DEFAULT 1 CHECK (tax_recoverable IN (0, 1)),
  gross               TEXT NOT NULL CHECK ((gross = '0' OR ((gross GLOB '[1-9]*' OR gross GLOB '0.[0-9]*') AND gross NOT GLOB '*[^0-9.]*' AND gross NOT GLOB '*.*.*' AND gross NOT GLOB '*.' AND gross NOT GLOB '*.*0' AND (instr(gross, '.') = 0 OR length(gross) - instr(gross, '.') <= 8) AND (CASE WHEN instr(gross, '.') = 0 THEN length(gross) ELSE instr(gross, '.') - 1 END) <= 20))),
  net                 TEXT NOT NULL CHECK ((net = '0' OR ((net GLOB '[1-9]*' OR net GLOB '0.[0-9]*') AND net NOT GLOB '*[^0-9.]*' AND net NOT GLOB '*.*.*' AND net NOT GLOB '*.' AND net NOT GLOB '*.*0' AND (instr(net, '.') = 0 OR length(net) - instr(net, '.') <= 8) AND (CASE WHEN instr(net, '.') = 0 THEN length(net) ELSE instr(net, '.') - 1 END) <= 20))),
  tax                 TEXT NOT NULL DEFAULT '0' CHECK ((tax = '0' OR ((tax GLOB '[1-9]*' OR tax GLOB '0.[0-9]*') AND tax NOT GLOB '*[^0-9.]*' AND tax NOT GLOB '*.*.*' AND tax NOT GLOB '*.' AND tax NOT GLOB '*.*0' AND (instr(tax, '.') = 0 OR length(tax) - instr(tax, '.') <= 8) AND (CASE WHEN instr(tax, '.') = 0 THEN length(tax) ELSE instr(tax, '.') - 1 END) <= 20))),
  total               TEXT NOT NULL CHECK ((total = '0' OR ((total GLOB '[1-9]*' OR total GLOB '0.[0-9]*') AND total NOT GLOB '*[^0-9.]*' AND total NOT GLOB '*.*.*' AND total NOT GLOB '*.' AND total NOT GLOB '*.*0' AND (instr(total, '.') = 0 OR length(total) - instr(total, '.') <= 8) AND (CASE WHEN instr(total, '.') = 0 THEN length(total) ELSE instr(total, '.') - 1 END) <= 20))),
  account_id          INTEGER REFERENCES accounts (id),
  cost_center_id      INTEGER REFERENCES cost_centers (id),
  requisition_line_id INTEGER REFERENCES pur_requisition_lines (id),
  quote_line_id       INTEGER REFERENCES pur_quote_lines (id),
  expected_date       TEXT CHECK (expected_date IS NULL OR date(expected_date) IS expected_date),
  notes               TEXT CHECK (notes IS NULL OR length(notes) <= 300),
  UNIQUE (order_id, line_no),
  CHECK (line_kind = 'service' OR item_id IS NOT NULL),
  CHECK (item_id IS NOT NULL OR description IS NOT NULL)
) STRICT;
CREATE INDEX pur_order_lines_order ON pur_order_lines (order_id);
CREATE INDEX pur_order_lines_item ON pur_order_lines (item_id);
CREATE INDEX pur_order_lines_req ON pur_order_lines (requisition_line_id);
CREATE TRIGGER pur_order_lines_ins BEFORE INSERT ON pur_order_lines WHEN (SELECT status FROM pur_orders WHERE id = NEW.order_id) IS NOT 'draft'
BEGIN SELECT RAISE(ABORT, 'purchase order lines are editable in drafts only'); END;
CREATE TRIGGER pur_order_lines_upd BEFORE UPDATE ON pur_order_lines WHEN (SELECT status FROM pur_orders WHERE id = OLD.order_id) IS NOT 'draft'
BEGIN SELECT RAISE(ABORT, 'purchase order lines are editable in drafts only'); END;
CREATE TRIGGER pur_order_lines_del BEFORE DELETE ON pur_order_lines WHEN (SELECT status FROM pur_orders WHERE id = OLD.order_id) IS NOT 'draft'
BEGIN SELECT RAISE(ABORT, 'purchase order lines are editable in drafts only'); END;

-- سجل المراجعات: لقطة كاملة للأمر المعتمد قبل كل تعديل (لا حذف ولا تعديل)
CREATE TABLE pur_order_revisions (
  id         INTEGER PRIMARY KEY,
  order_id   INTEGER NOT NULL REFERENCES pur_orders (id),
  revision   INTEGER NOT NULL CHECK (revision >= 0),
  snapshot   TEXT NOT NULL CHECK (json_valid(snapshot)),
  reason     TEXT NOT NULL CHECK (length(trim(reason)) BETWEEN 3 AND 500),
  created_by INTEGER NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (order_id, revision)
) STRICT;
CREATE TRIGGER pur_order_revisions_no_update BEFORE UPDATE ON pur_order_revisions BEGIN SELECT RAISE(ABORT, 'order revisions are append-only'); END;
CREATE TRIGGER pur_order_revisions_no_delete BEFORE DELETE ON pur_order_revisions BEGIN SELECT RAISE(ABORT, 'order revisions are append-only'); END;

-- ── استلامات الموردين (الربط بمحرك المخزون: مستند إضافة للمقبول/تحت الفحص، ومستند للمرفوض إلى الحجر) ──
CREATE TABLE pur_receipts (
  id                  INTEGER PRIMARY KEY,
  number              TEXT UNIQUE CHECK (number IS NULL OR length(number) BETWEEN 3 AND 80),
  series_id           INTEGER REFERENCES document_series (id),
  fiscal_year_id      INTEGER REFERENCES fiscal_years (id),
  fiscal_period_id    INTEGER REFERENCES fiscal_periods (id),
  branch_id           INTEGER NOT NULL REFERENCES branches (id),
  supplier_id         INTEGER NOT NULL REFERENCES pur_suppliers (id),
  order_id            INTEGER REFERENCES pur_orders (id),
  warehouse_id        INTEGER NOT NULL REFERENCES inv_warehouses (id),
  reject_warehouse_id INTEGER REFERENCES inv_warehouses (id),
  receipt_date        TEXT NOT NULL CHECK (date(receipt_date) IS receipt_date),
  supplier_doc_no     TEXT CHECK (supplier_doc_no IS NULL OR length(supplier_doc_no) <= 60),
  reference           TEXT CHECK (reference IS NULL OR length(reference) <= 60),
  direct_reason       TEXT CHECK (direct_reason IS NULL OR length(direct_reason) BETWEEN 3 AND 500),
  over_reason         TEXT CHECK (over_reason IS NULL OR length(over_reason) BETWEEN 3 AND 500),
  currency_id         INTEGER NOT NULL REFERENCES currencies (id),
  rate                TEXT NOT NULL CHECK ((rate <> '0' AND (rate = '0' OR ((rate GLOB '[1-9]*' OR rate GLOB '0.[0-9]*') AND rate NOT GLOB '*[^0-9.]*' AND rate NOT GLOB '*.*.*' AND rate NOT GLOB '*.' AND rate NOT GLOB '*.*0' AND (instr(rate, '.') = 0 OR length(rate) - instr(rate, '.') <= 12) AND (CASE WHEN instr(rate, '.') = 0 THEN length(rate) ELSE instr(rate, '.') - 1 END) <= 12)))),
  rate_id             INTEGER REFERENCES exchange_rates (id),
  rate_source         TEXT NOT NULL CHECK (rate_source IN ('base', 'table', 'manual')),
  status              TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'posted', 'reversed', 'cancelled')),
  inv_doc_id          INTEGER REFERENCES inv_documents (id),
  inv_reject_doc_id   INTEGER REFERENCES inv_documents (id),
  total_value         TEXT NOT NULL DEFAULT '0' CHECK ((total_value = '0' OR ((total_value GLOB '[1-9]*' OR total_value GLOB '0.[0-9]*') AND total_value NOT GLOB '*[^0-9.]*' AND total_value NOT GLOB '*.*.*' AND total_value NOT GLOB '*.' AND total_value NOT GLOB '*.*0' AND (instr(total_value, '.') = 0 OR length(total_value) - instr(total_value, '.') <= 8) AND (CASE WHEN instr(total_value, '.') = 0 THEN length(total_value) ELSE instr(total_value, '.') - 1 END) <= 20))),   -- قيمة المخزون بالعملة الأساسية
  notes               TEXT CHECK (notes IS NULL OR length(notes) <= 1000),
  reversal_reason     TEXT CHECK (reversal_reason IS NULL OR length(reversal_reason) BETWEEN 3 AND 500),
  created_by          INTEGER NOT NULL,
  created_at          TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_by          INTEGER,
  updated_at          TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  posted_by           INTEGER, posted_at TEXT,
  reversed_by         INTEGER, reversed_at TEXT,
  cancelled_by        INTEGER, cancelled_at TEXT,
  CHECK ((status IN ('posted', 'reversed')) = (number IS NOT NULL AND posted_by IS NOT NULL AND fiscal_period_id IS NOT NULL)),
  CHECK ((status = 'reversed') = (reversed_by IS NOT NULL AND reversal_reason IS NOT NULL)),
  CHECK (order_id IS NOT NULL OR direct_reason IS NOT NULL OR status IN ('draft', 'cancelled'))
) STRICT;
CREATE INDEX pur_receipts_order ON pur_receipts (order_id);
CREATE INDEX pur_receipts_supplier ON pur_receipts (supplier_id, status);
CREATE INDEX pur_receipts_date ON pur_receipts (receipt_date);
CREATE TRIGGER pur_receipts_no_delete BEFORE DELETE ON pur_receipts BEGIN SELECT RAISE(ABORT, 'receipts cannot be deleted; cancel the draft instead'); END;
CREATE TRIGGER pur_receipts_frozen BEFORE UPDATE ON pur_receipts WHEN OLD.status IN ('posted', 'reversed', 'cancelled')
BEGIN
  SELECT RAISE(ABORT, 'posted receipts cannot be modified; reverse instead') WHERE NOT (OLD.status = 'posted' AND NEW.status = 'reversed'
    AND NEW.number = OLD.number AND NEW.receipt_date = OLD.receipt_date AND NEW.total_value = OLD.total_value AND NEW.supplier_id = OLD.supplier_id
    AND NEW.inv_doc_id IS OLD.inv_doc_id AND NEW.inv_reject_doc_id IS OLD.inv_reject_doc_id);
END;

CREATE TABLE pur_receipt_lines (
  id               INTEGER PRIMARY KEY,
  receipt_id       INTEGER NOT NULL REFERENCES pur_receipts (id),
  line_no          INTEGER NOT NULL CHECK (line_no >= 1),
  order_line_id    INTEGER REFERENCES pur_order_lines (id),
  line_kind        TEXT NOT NULL CHECK (line_kind IN ('item', 'service')),
  item_id          INTEGER REFERENCES inv_items (id),
  description      TEXT CHECK (description IS NULL OR length(description) <= 300),
  unit_id          INTEGER REFERENCES units (id),
  factor           TEXT NOT NULL DEFAULT '1' CHECK ((factor <> '0' AND (factor = '0' OR ((factor GLOB '[1-9]*' OR factor GLOB '0.[0-9]*') AND factor NOT GLOB '*[^0-9.]*' AND factor NOT GLOB '*.*.*' AND factor NOT GLOB '*.' AND factor NOT GLOB '*.*0' AND (instr(factor, '.') = 0 OR length(factor) - instr(factor, '.') <= 8) AND (CASE WHEN instr(factor, '.') = 0 THEN length(factor) ELSE instr(factor, '.') - 1 END) <= 20)))),
  qty_accepted     TEXT NOT NULL DEFAULT '0' CHECK ((qty_accepted = '0' OR ((qty_accepted GLOB '[1-9]*' OR qty_accepted GLOB '0.[0-9]*') AND qty_accepted NOT GLOB '*[^0-9.]*' AND qty_accepted NOT GLOB '*.*.*' AND qty_accepted NOT GLOB '*.' AND qty_accepted NOT GLOB '*.*0' AND (instr(qty_accepted, '.') = 0 OR length(qty_accepted) - instr(qty_accepted, '.') <= 8) AND (CASE WHEN instr(qty_accepted, '.') = 0 THEN length(qty_accepted) ELSE instr(qty_accepted, '.') - 1 END) <= 20))),
  qty_inspection   TEXT NOT NULL DEFAULT '0' CHECK ((qty_inspection = '0' OR ((qty_inspection GLOB '[1-9]*' OR qty_inspection GLOB '0.[0-9]*') AND qty_inspection NOT GLOB '*[^0-9.]*' AND qty_inspection NOT GLOB '*.*.*' AND qty_inspection NOT GLOB '*.' AND qty_inspection NOT GLOB '*.*0' AND (instr(qty_inspection, '.') = 0 OR length(qty_inspection) - instr(qty_inspection, '.') <= 8) AND (CASE WHEN instr(qty_inspection, '.') = 0 THEN length(qty_inspection) ELSE instr(qty_inspection, '.') - 1 END) <= 20))),
  qty_rejected     TEXT NOT NULL DEFAULT '0' CHECK ((qty_rejected = '0' OR ((qty_rejected GLOB '[1-9]*' OR qty_rejected GLOB '0.[0-9]*') AND qty_rejected NOT GLOB '*[^0-9.]*' AND qty_rejected NOT GLOB '*.*.*' AND qty_rejected NOT GLOB '*.' AND qty_rejected NOT GLOB '*.*0' AND (instr(qty_rejected, '.') = 0 OR length(qty_rejected) - instr(qty_rejected, '.') <= 8) AND (CASE WHEN instr(qty_rejected, '.') = 0 THEN length(qty_rejected) ELSE instr(qty_rejected, '.') - 1 END) <= 20))),
  qty              TEXT NOT NULL CHECK ((qty <> '0' AND (qty = '0' OR ((qty GLOB '[1-9]*' OR qty GLOB '0.[0-9]*') AND qty NOT GLOB '*[^0-9.]*' AND qty NOT GLOB '*.*.*' AND qty NOT GLOB '*.' AND qty NOT GLOB '*.*0' AND (instr(qty, '.') = 0 OR length(qty) - instr(qty, '.') <= 8) AND (CASE WHEN instr(qty, '.') = 0 THEN length(qty) ELSE instr(qty, '.') - 1 END) <= 20)))),            -- المستلم = المقبول + تحت الفحص + المرفوض (بوحدة السطر)
  base_qty         TEXT NOT NULL CHECK ((base_qty <> '0' AND (base_qty = '0' OR ((base_qty GLOB '[1-9]*' OR base_qty GLOB '0.[0-9]*') AND base_qty NOT GLOB '*[^0-9.]*' AND base_qty NOT GLOB '*.*.*' AND base_qty NOT GLOB '*.' AND base_qty NOT GLOB '*.*0' AND (instr(base_qty, '.') = 0 OR length(base_qty) - instr(base_qty, '.') <= 8) AND (CASE WHEN instr(base_qty, '.') = 0 THEN length(base_qty) ELSE instr(base_qty, '.') - 1 END) <= 20)))),
  unit_price       TEXT NOT NULL CHECK ((unit_price = '0' OR ((unit_price GLOB '[1-9]*' OR unit_price GLOB '0.[0-9]*') AND unit_price NOT GLOB '*[^0-9.]*' AND unit_price NOT GLOB '*.*.*' AND unit_price NOT GLOB '*.' AND unit_price NOT GLOB '*.*0' AND (instr(unit_price, '.') = 0 OR length(unit_price) - instr(unit_price, '.') <= 10) AND (CASE WHEN instr(unit_price, '.') = 0 THEN length(unit_price) ELSE instr(unit_price, '.') - 1 END) <= 20))),    -- صافي سعر الوحدة بعملة المستند (بعد الخصم، قبل الضريبة القابلة للاسترداد)
  unit_cost        TEXT CHECK (unit_cost IS NULL OR ((unit_cost = '0' OR ((unit_cost GLOB '[1-9]*' OR unit_cost GLOB '0.[0-9]*') AND unit_cost NOT GLOB '*[^0-9.]*' AND unit_cost NOT GLOB '*.*.*' AND unit_cost NOT GLOB '*.' AND unit_cost NOT GLOB '*.*0' AND (instr(unit_cost, '.') = 0 OR length(unit_cost) - instr(unit_cost, '.') <= 10) AND (CASE WHEN instr(unit_cost, '.') = 0 THEN length(unit_cost) ELSE instr(unit_cost, '.') - 1 END) <= 20)))),   -- تكلفة الوحدة بالعملة الأساسية (للمخزون)
  value            TEXT CHECK (value IS NULL OR ((value = '0' OR ((value GLOB '[1-9]*' OR value GLOB '0.[0-9]*') AND value NOT GLOB '*[^0-9.]*' AND value NOT GLOB '*.*.*' AND value NOT GLOB '*.' AND value NOT GLOB '*.*0' AND (instr(value, '.') = 0 OR length(value) - instr(value, '.') <= 8) AND (CASE WHEN instr(value, '.') = 0 THEN length(value) ELSE instr(value, '.') - 1 END) <= 20)))),            -- قيمة المخزون الفعلية بعد الترحيل (أساسية)
  batch_no         TEXT CHECK (batch_no IS NULL OR length(batch_no) BETWEEN 1 AND 60),
  production_date  TEXT CHECK (production_date IS NULL OR date(production_date) IS production_date),
  expiry_date      TEXT CHECK (expiry_date IS NULL OR date(expiry_date) IS expiry_date),
  location_id      INTEGER REFERENCES inv_locations (id),
  serials          TEXT CHECK (serials IS NULL OR (json_valid(serials) AND json_type(serials) = 'array')),
  weight           TEXT CHECK (weight IS NULL OR ((weight = '0' OR ((weight GLOB '[1-9]*' OR weight GLOB '0.[0-9]*') AND weight NOT GLOB '*[^0-9.]*' AND weight NOT GLOB '*.*.*' AND weight NOT GLOB '*.' AND weight NOT GLOB '*.*0' AND (instr(weight, '.') = 0 OR length(weight) - instr(weight, '.') <= 8) AND (CASE WHEN instr(weight, '.') = 0 THEN length(weight) ELSE instr(weight, '.') - 1 END) <= 20)))),   -- إجمالي وزن السطر (أساس توزيع المصروفات)
  volume           TEXT CHECK (volume IS NULL OR ((volume = '0' OR ((volume GLOB '[1-9]*' OR volume GLOB '0.[0-9]*') AND volume NOT GLOB '*[^0-9.]*' AND volume NOT GLOB '*.*.*' AND volume NOT GLOB '*.' AND volume NOT GLOB '*.*0' AND (instr(volume, '.') = 0 OR length(volume) - instr(volume, '.') <= 8) AND (CASE WHEN instr(volume, '.') = 0 THEN length(volume) ELSE instr(volume, '.') - 1 END) <= 20)))),
  inv_line_id      INTEGER REFERENCES inv_document_lines (id),
  inv_reject_line_id INTEGER REFERENCES inv_document_lines (id),
  notes            TEXT CHECK (notes IS NULL OR length(notes) <= 300),
  UNIQUE (receipt_id, line_no),
  CHECK (line_kind = 'service' OR item_id IS NOT NULL),
  CHECK (item_id IS NOT NULL OR description IS NOT NULL)
) STRICT;
CREATE INDEX pur_receipt_lines_receipt ON pur_receipt_lines (receipt_id);
CREATE INDEX pur_receipt_lines_order_line ON pur_receipt_lines (order_line_id);
CREATE INDEX pur_receipt_lines_item ON pur_receipt_lines (item_id);
CREATE TRIGGER pur_receipt_lines_ins BEFORE INSERT ON pur_receipt_lines WHEN (SELECT status FROM pur_receipts WHERE id = NEW.receipt_id) IS NOT 'draft'
BEGIN SELECT RAISE(ABORT, 'receipt lines are editable in drafts only'); END;
CREATE TRIGGER pur_receipt_lines_del BEFORE DELETE ON pur_receipt_lines WHEN (SELECT status FROM pur_receipts WHERE id = OLD.receipt_id) IS NOT 'draft'
BEGIN SELECT RAISE(ABORT, 'receipt lines are editable in drafts only'); END;
-- بعد الترحيل لا يتغير السطر (الربط بحركة المخزون يتم داخل معاملة الترحيل قبل اعتماد الحالة)
CREATE TRIGGER pur_receipt_lines_upd BEFORE UPDATE ON pur_receipt_lines WHEN (SELECT status FROM pur_receipts WHERE id = OLD.receipt_id) IS NOT 'draft'
BEGIN SELECT RAISE(ABORT, 'receipt lines are fixed after posting'); END;

-- ── فواتير الموردين والإشعارات المدينة والدائنة ──
CREATE TABLE pur_invoices (
  id                  INTEGER PRIMARY KEY,
  kind                TEXT NOT NULL CHECK (kind IN ('invoice', 'debit_note', 'credit_note')),
  is_opening          INTEGER NOT NULL DEFAULT 0 CHECK (is_opening IN (0, 1)),
  number              TEXT UNIQUE CHECK (number IS NULL OR length(number) BETWEEN 3 AND 80),
  series_id           INTEGER REFERENCES document_series (id),
  fiscal_year_id      INTEGER REFERENCES fiscal_years (id),
  fiscal_period_id    INTEGER REFERENCES fiscal_periods (id),
  branch_id           INTEGER NOT NULL REFERENCES branches (id),
  supplier_id         INTEGER NOT NULL REFERENCES pur_suppliers (id),
  supplier_invoice_no TEXT CHECK (supplier_invoice_no IS NULL OR length(trim(supplier_invoice_no)) BETWEEN 1 AND 60),
  invoice_date        TEXT NOT NULL CHECK (date(invoice_date) IS invoice_date),
  due_date            TEXT CHECK (due_date IS NULL OR date(due_date) IS due_date),
  currency_id         INTEGER NOT NULL REFERENCES currencies (id),
  rate                TEXT NOT NULL CHECK ((rate <> '0' AND (rate = '0' OR ((rate GLOB '[1-9]*' OR rate GLOB '0.[0-9]*') AND rate NOT GLOB '*[^0-9.]*' AND rate NOT GLOB '*.*.*' AND rate NOT GLOB '*.' AND rate NOT GLOB '*.*0' AND (instr(rate, '.') = 0 OR length(rate) - instr(rate, '.') <= 12) AND (CASE WHEN instr(rate, '.') = 0 THEN length(rate) ELSE instr(rate, '.') - 1 END) <= 12)))),
  rate_id             INTEGER REFERENCES exchange_rates (id),
  rate_source         TEXT NOT NULL CHECK (rate_source IN ('base', 'table', 'manual')),
  rate_reason         TEXT CHECK (rate_reason IS NULL OR length(rate_reason) BETWEEN 3 AND 300),
  payment_term_id     INTEGER REFERENCES payment_terms (id),
  payment_snapshot    TEXT CHECK (payment_snapshot IS NULL OR json_valid(payment_snapshot)),
  cost_center_id      INTEGER REFERENCES cost_centers (id),
  order_id            INTEGER REFERENCES pur_orders (id),
  original_invoice_id INTEGER REFERENCES pur_invoices (id),
  return_id           INTEGER REFERENCES pur_returns (id),
  ap_account_id       INTEGER REFERENCES accounts (id),   -- لقطة حساب المورد عند الترحيل
  direct_reason       TEXT CHECK (direct_reason IS NULL OR length(direct_reason) BETWEEN 3 AND 500),
  duplicate_reason    TEXT CHECK (duplicate_reason IS NULL OR length(duplicate_reason) BETWEEN 3 AND 500),
  over_reason         TEXT CHECK (over_reason IS NULL OR length(over_reason) BETWEEN 3 AND 500),
  match_status        TEXT NOT NULL DEFAULT 'na' CHECK (match_status IN ('na', 'pending', 'matched', 'exception', 'overridden')),
  override_reason     TEXT CHECK (override_reason IS NULL OR length(override_reason) BETWEEN 3 AND 500),
  override_by         INTEGER, override_at TEXT,
  status              TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'posted', 'reversed', 'cancelled')),
  gross               TEXT NOT NULL DEFAULT '0' CHECK ((gross = '0' OR ((gross GLOB '[1-9]*' OR gross GLOB '0.[0-9]*') AND gross NOT GLOB '*[^0-9.]*' AND gross NOT GLOB '*.*.*' AND gross NOT GLOB '*.' AND gross NOT GLOB '*.*0' AND (instr(gross, '.') = 0 OR length(gross) - instr(gross, '.') <= 8) AND (CASE WHEN instr(gross, '.') = 0 THEN length(gross) ELSE instr(gross, '.') - 1 END) <= 20))),
  discount            TEXT NOT NULL DEFAULT '0' CHECK ((discount = '0' OR ((discount GLOB '[1-9]*' OR discount GLOB '0.[0-9]*') AND discount NOT GLOB '*[^0-9.]*' AND discount NOT GLOB '*.*.*' AND discount NOT GLOB '*.' AND discount NOT GLOB '*.*0' AND (instr(discount, '.') = 0 OR length(discount) - instr(discount, '.') <= 8) AND (CASE WHEN instr(discount, '.') = 0 THEN length(discount) ELSE instr(discount, '.') - 1 END) <= 20))),
  tax                 TEXT NOT NULL DEFAULT '0' CHECK ((tax = '0' OR ((tax GLOB '[1-9]*' OR tax GLOB '0.[0-9]*') AND tax NOT GLOB '*[^0-9.]*' AND tax NOT GLOB '*.*.*' AND tax NOT GLOB '*.' AND tax NOT GLOB '*.*0' AND (instr(tax, '.') = 0 OR length(tax) - instr(tax, '.') <= 8) AND (CASE WHEN instr(tax, '.') = 0 THEN length(tax) ELSE instr(tax, '.') - 1 END) <= 20))),
  total               TEXT NOT NULL DEFAULT '0' CHECK ((total = '0' OR ((total GLOB '[1-9]*' OR total GLOB '0.[0-9]*') AND total NOT GLOB '*[^0-9.]*' AND total NOT GLOB '*.*.*' AND total NOT GLOB '*.' AND total NOT GLOB '*.*0' AND (instr(total, '.') = 0 OR length(total) - instr(total, '.') <= 8) AND (CASE WHEN instr(total, '.') = 0 THEN length(total) ELSE instr(total, '.') - 1 END) <= 20))),        -- المستحق للمورد/المخصوم منه بعملة المستند
  base_total          TEXT CHECK (base_total IS NULL OR ((base_total = '0' OR ((base_total GLOB '[1-9]*' OR base_total GLOB '0.[0-9]*') AND base_total NOT GLOB '*[^0-9.]*' AND base_total NOT GLOB '*.*.*' AND base_total NOT GLOB '*.' AND base_total NOT GLOB '*.*0' AND (instr(base_total, '.') = 0 OR length(base_total) - instr(base_total, '.') <= 8) AND (CASE WHEN instr(base_total, '.') = 0 THEN length(base_total) ELSE instr(base_total, '.') - 1 END) <= 20)))),   -- بالعملة الأساسية عند الترحيل
  journal_id          INTEGER REFERENCES pur_journals (id),
  reversal_journal_id INTEGER REFERENCES pur_journals (id),
  reversal_reason     TEXT CHECK (reversal_reason IS NULL OR length(reversal_reason) BETWEEN 3 AND 500),
  notes               TEXT CHECK (notes IS NULL OR length(notes) <= 1000),
  created_by          INTEGER NOT NULL,
  created_at          TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_by          INTEGER,
  updated_at          TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  posted_by           INTEGER, posted_at TEXT,
  reversed_by         INTEGER, reversed_at TEXT,
  cancelled_by        INTEGER, cancelled_at TEXT,
  CHECK ((status IN ('posted', 'reversed')) = (number IS NOT NULL AND posted_by IS NOT NULL AND journal_id IS NOT NULL AND base_total IS NOT NULL)),
  CHECK ((status = 'reversed') = (reversed_by IS NOT NULL AND reversal_reason IS NOT NULL AND reversal_journal_id IS NOT NULL)),
  CHECK (status NOT IN ('posted', 'reversed') OR match_status IN ('na', 'matched', 'overridden')),
  CHECK (match_status <> 'overridden' OR (override_reason IS NOT NULL AND override_by IS NOT NULL)),
  CHECK (kind = 'invoice' OR is_opening = 0),
  CHECK (kind <> 'invoice' OR supplier_invoice_no IS NOT NULL OR is_opening = 1 OR status IN ('draft', 'cancelled'))
) STRICT;
CREATE INDEX pur_invoices_supplier ON pur_invoices (supplier_id, status, due_date);
CREATE INDEX pur_invoices_date ON pur_invoices (invoice_date);
CREATE INDEX pur_invoices_status ON pur_invoices (status, match_status);
-- منع تكرار رقم فاتورة المورد لنفس المورد (الاستثناء الموثق فقط يتجاوزه)
CREATE UNIQUE INDEX pur_invoices_supplier_no ON pur_invoices (supplier_id, kind, upper(trim(supplier_invoice_no)))
  WHERE status = 'posted' AND supplier_invoice_no IS NOT NULL AND duplicate_reason IS NULL;
CREATE TRIGGER pur_invoices_no_delete BEFORE DELETE ON pur_invoices BEGIN SELECT RAISE(ABORT, 'supplier invoices cannot be deleted; cancel the draft instead'); END;
CREATE TRIGGER pur_invoices_frozen BEFORE UPDATE ON pur_invoices WHEN OLD.status IN ('posted', 'reversed', 'cancelled')
BEGIN
  SELECT RAISE(ABORT, 'posted supplier invoices cannot be modified; reverse instead') WHERE NOT (OLD.status = 'posted' AND NEW.status = 'reversed'
    AND NEW.number = OLD.number AND NEW.total = OLD.total AND NEW.base_total = OLD.base_total AND NEW.journal_id = OLD.journal_id
    AND NEW.supplier_id = OLD.supplier_id AND NEW.invoice_date = OLD.invoice_date AND NEW.due_date IS OLD.due_date);
END;

CREATE TABLE pur_invoice_lines (
  id              INTEGER PRIMARY KEY,
  invoice_id      INTEGER NOT NULL REFERENCES pur_invoices (id),
  line_no         INTEGER NOT NULL CHECK (line_no >= 1),
  line_kind       TEXT NOT NULL CHECK (line_kind IN ('item', 'service', 'landed_cost', 'price', 'opening')),
  receipt_line_id INTEGER REFERENCES pur_receipt_lines (id),
  order_line_id   INTEGER REFERENCES pur_order_lines (id),
  return_line_id  INTEGER REFERENCES pur_return_lines (id),
  item_id         INTEGER REFERENCES inv_items (id),
  description     TEXT CHECK (description IS NULL OR length(description) <= 300),
  unit_id         INTEGER REFERENCES units (id),
  factor          TEXT NOT NULL DEFAULT '1' CHECK ((factor <> '0' AND (factor = '0' OR ((factor GLOB '[1-9]*' OR factor GLOB '0.[0-9]*') AND factor NOT GLOB '*[^0-9.]*' AND factor NOT GLOB '*.*.*' AND factor NOT GLOB '*.' AND factor NOT GLOB '*.*0' AND (instr(factor, '.') = 0 OR length(factor) - instr(factor, '.') <= 8) AND (CASE WHEN instr(factor, '.') = 0 THEN length(factor) ELSE instr(factor, '.') - 1 END) <= 20)))),
  qty             TEXT NOT NULL DEFAULT '0' CHECK ((qty = '0' OR ((qty GLOB '[1-9]*' OR qty GLOB '0.[0-9]*') AND qty NOT GLOB '*[^0-9.]*' AND qty NOT GLOB '*.*.*' AND qty NOT GLOB '*.' AND qty NOT GLOB '*.*0' AND (instr(qty, '.') = 0 OR length(qty) - instr(qty, '.') <= 8) AND (CASE WHEN instr(qty, '.') = 0 THEN length(qty) ELSE instr(qty, '.') - 1 END) <= 20))),
  base_qty        TEXT NOT NULL DEFAULT '0' CHECK ((base_qty = '0' OR ((base_qty GLOB '[1-9]*' OR base_qty GLOB '0.[0-9]*') AND base_qty NOT GLOB '*[^0-9.]*' AND base_qty NOT GLOB '*.*.*' AND base_qty NOT GLOB '*.' AND base_qty NOT GLOB '*.*0' AND (instr(base_qty, '.') = 0 OR length(base_qty) - instr(base_qty, '.') <= 8) AND (CASE WHEN instr(base_qty, '.') = 0 THEN length(base_qty) ELSE instr(base_qty, '.') - 1 END) <= 20))),
  unit_price      TEXT NOT NULL DEFAULT '0' CHECK ((unit_price = '0' OR ((unit_price GLOB '[1-9]*' OR unit_price GLOB '0.[0-9]*') AND unit_price NOT GLOB '*[^0-9.]*' AND unit_price NOT GLOB '*.*.*' AND unit_price NOT GLOB '*.' AND unit_price NOT GLOB '*.*0' AND (instr(unit_price, '.') = 0 OR length(unit_price) - instr(unit_price, '.') <= 10) AND (CASE WHEN instr(unit_price, '.') = 0 THEN length(unit_price) ELSE instr(unit_price, '.') - 1 END) <= 20))),
  discount_pct    TEXT NOT NULL DEFAULT '0' CHECK ((discount_pct = '0' OR ((discount_pct GLOB '[1-9]*' OR discount_pct GLOB '0.[0-9]*') AND discount_pct NOT GLOB '*[^0-9.]*' AND discount_pct NOT GLOB '*.*.*' AND discount_pct NOT GLOB '*.' AND discount_pct NOT GLOB '*.*0' AND (instr(discount_pct, '.') = 0 OR length(discount_pct) - instr(discount_pct, '.') <= 8) AND (CASE WHEN instr(discount_pct, '.') = 0 THEN length(discount_pct) ELSE instr(discount_pct, '.') - 1 END) <= 12))),
  discount        TEXT NOT NULL DEFAULT '0' CHECK ((discount = '0' OR ((discount GLOB '[1-9]*' OR discount GLOB '0.[0-9]*') AND discount NOT GLOB '*[^0-9.]*' AND discount NOT GLOB '*.*.*' AND discount NOT GLOB '*.' AND discount NOT GLOB '*.*0' AND (instr(discount, '.') = 0 OR length(discount) - instr(discount, '.') <= 8) AND (CASE WHEN instr(discount, '.') = 0 THEN length(discount) ELSE instr(discount, '.') - 1 END) <= 20))),
  tax_code_id     INTEGER REFERENCES pur_tax_codes (id),
  tax_rate        TEXT NOT NULL DEFAULT '0' CHECK ((tax_rate = '0' OR ((tax_rate GLOB '[1-9]*' OR tax_rate GLOB '0.[0-9]*') AND tax_rate NOT GLOB '*[^0-9.]*' AND tax_rate NOT GLOB '*.*.*' AND tax_rate NOT GLOB '*.' AND tax_rate NOT GLOB '*.*0' AND (instr(tax_rate, '.') = 0 OR length(tax_rate) - instr(tax_rate, '.') <= 8) AND (CASE WHEN instr(tax_rate, '.') = 0 THEN length(tax_rate) ELSE instr(tax_rate, '.') - 1 END) <= 12))),
  tax_recoverable INTEGER NOT NULL DEFAULT 1 CHECK (tax_recoverable IN (0, 1)),
  gross           TEXT NOT NULL DEFAULT '0' CHECK ((gross = '0' OR ((gross GLOB '[1-9]*' OR gross GLOB '0.[0-9]*') AND gross NOT GLOB '*[^0-9.]*' AND gross NOT GLOB '*.*.*' AND gross NOT GLOB '*.' AND gross NOT GLOB '*.*0' AND (instr(gross, '.') = 0 OR length(gross) - instr(gross, '.') <= 8) AND (CASE WHEN instr(gross, '.') = 0 THEN length(gross) ELSE instr(gross, '.') - 1 END) <= 20))),
  net             TEXT NOT NULL CHECK ((net = '0' OR ((net GLOB '[1-9]*' OR net GLOB '0.[0-9]*') AND net NOT GLOB '*[^0-9.]*' AND net NOT GLOB '*.*.*' AND net NOT GLOB '*.' AND net NOT GLOB '*.*0' AND (instr(net, '.') = 0 OR length(net) - instr(net, '.') <= 8) AND (CASE WHEN instr(net, '.') = 0 THEN length(net) ELSE instr(net, '.') - 1 END) <= 20))),
  tax             TEXT NOT NULL DEFAULT '0' CHECK ((tax = '0' OR ((tax GLOB '[1-9]*' OR tax GLOB '0.[0-9]*') AND tax NOT GLOB '*[^0-9.]*' AND tax NOT GLOB '*.*.*' AND tax NOT GLOB '*.' AND tax NOT GLOB '*.*0' AND (instr(tax, '.') = 0 OR length(tax) - instr(tax, '.') <= 8) AND (CASE WHEN instr(tax, '.') = 0 THEN length(tax) ELSE instr(tax, '.') - 1 END) <= 20))),
  total           TEXT NOT NULL CHECK ((total = '0' OR ((total GLOB '[1-9]*' OR total GLOB '0.[0-9]*') AND total NOT GLOB '*[^0-9.]*' AND total NOT GLOB '*.*.*' AND total NOT GLOB '*.' AND total NOT GLOB '*.*0' AND (instr(total, '.') = 0 OR length(total) - instr(total, '.') <= 8) AND (CASE WHEN instr(total, '.') = 0 THEN length(total) ELSE instr(total, '.') - 1 END) <= 20))),
  account_id      INTEGER REFERENCES accounts (id),
  cost_center_id  INTEGER REFERENCES cost_centers (id),
  lc_type         TEXT CHECK (lc_type IS NULL OR lc_type IN ('freight', 'insurance', 'customs', 'handling', 'fees', 'other')),
  lc_basis        TEXT CHECK (lc_basis IS NULL OR lc_basis IN ('value', 'qty', 'weight', 'volume', 'manual')),
  base_amount     TEXT CHECK (base_amount IS NULL OR ((base_amount = '0' OR ((base_amount GLOB '[1-9]*' OR base_amount GLOB '0.[0-9]*') AND base_amount NOT GLOB '*[^0-9.]*' AND base_amount NOT GLOB '*.*.*' AND base_amount NOT GLOB '*.' AND base_amount NOT GLOB '*.*0' AND (instr(base_amount, '.') = 0 OR length(base_amount) - instr(base_amount, '.') <= 8) AND (CASE WHEN instr(base_amount, '.') = 0 THEN length(base_amount) ELSE instr(base_amount, '.') - 1 END) <= 20)))),     -- نصيب السطر من المبلغ الأساسي عند الترحيل
  grni_base       TEXT CHECK (grni_base IS NULL OR ((grni_base = '0' OR ((grni_base GLOB '[1-9]*' OR grni_base GLOB '0.[0-9]*') AND grni_base NOT GLOB '*[^0-9.]*' AND grni_base NOT GLOB '*.*.*' AND grni_base NOT GLOB '*.' AND grni_base NOT GLOB '*.*0' AND (instr(grni_base, '.') = 0 OR length(grni_base) - instr(grni_base, '.') <= 8) AND (CASE WHEN instr(grni_base, '.') = 0 THEN length(grni_base) ELSE instr(grni_base, '.') - 1 END) <= 20)))),         -- المسوّى من المستلم غير المفوتر
  variance_base   TEXT CHECK (variance_base IS NULL OR (((variance_base = '0' OR ((variance_base GLOB '[1-9]*' OR variance_base GLOB '0.[0-9]*') AND variance_base NOT GLOB '*[^0-9.]*' AND variance_base NOT GLOB '*.*.*' AND variance_base NOT GLOB '*.' AND variance_base NOT GLOB '*.*0' AND (instr(variance_base, '.') = 0 OR length(variance_base) - instr(variance_base, '.') <= 8) AND (CASE WHEN instr(variance_base, '.') = 0 THEN length(variance_base) ELSE instr(variance_base, '.') - 1 END) <= 20)) OR (variance_base GLOB '-*' AND substr(variance_base, 2) <> '0' AND (substr(variance_base, 2) = '0' OR ((substr(variance_base, 2) GLOB '[1-9]*' OR substr(variance_base, 2) GLOB '0.[0-9]*') AND substr(variance_base, 2) NOT GLOB '*[^0-9.]*' AND substr(variance_base, 2) NOT GLOB '*.*.*' AND substr(variance_base, 2) NOT GLOB '*.' AND substr(variance_base, 2) NOT GLOB '*.*0' AND (instr(substr(variance_base, 2), '.') = 0 OR length(substr(variance_base, 2)) - instr(substr(variance_base, 2), '.') <= 8) AND (CASE WHEN instr(substr(variance_base, 2), '.') = 0 THEN length(substr(variance_base, 2)) ELSE instr(substr(variance_base, 2), '.') - 1 END) <= 20)))))), -- الفرق (محمل على المخزون أو للفروق)
  notes           TEXT CHECK (notes IS NULL OR length(notes) <= 300),
  UNIQUE (invoice_id, line_no),
  CHECK (line_kind NOT IN ('item', 'price') OR receipt_line_id IS NOT NULL),
  CHECK (line_kind <> 'landed_cost' OR (lc_type IS NOT NULL AND lc_basis IS NOT NULL)),
  CHECK (line_kind NOT IN ('service', 'opening') OR account_id IS NOT NULL OR item_id IS NOT NULL)
) STRICT;
CREATE INDEX pur_invoice_lines_invoice ON pur_invoice_lines (invoice_id);
CREATE INDEX pur_invoice_lines_receipt ON pur_invoice_lines (receipt_line_id);
CREATE INDEX pur_invoice_lines_order ON pur_invoice_lines (order_line_id);
CREATE INDEX pur_invoice_lines_return ON pur_invoice_lines (return_line_id);
CREATE INDEX pur_invoice_lines_item ON pur_invoice_lines (item_id);
CREATE TRIGGER pur_invoice_lines_ins BEFORE INSERT ON pur_invoice_lines WHEN (SELECT status FROM pur_invoices WHERE id = NEW.invoice_id) IS NOT 'draft'
BEGIN SELECT RAISE(ABORT, 'invoice lines are editable in drafts only'); END;
CREATE TRIGGER pur_invoice_lines_del BEFORE DELETE ON pur_invoice_lines WHEN (SELECT status FROM pur_invoices WHERE id = OLD.invoice_id) IS NOT 'draft'
BEGIN SELECT RAISE(ABORT, 'invoice lines are editable in drafts only'); END;
CREATE TRIGGER pur_invoice_lines_upd BEFORE UPDATE ON pur_invoice_lines WHEN (SELECT status FROM pur_invoices WHERE id = OLD.invoice_id) IS NOT 'draft'
BEGIN SELECT RAISE(ABORT, 'invoice lines are fixed after posting'); END;

-- توزيع المصروفات الإضافية على سطور الاستلام (الأساس والقيم محفوظة لكل سطر)
CREATE TABLE pur_lc_allocations (
  id              INTEGER PRIMARY KEY,
  invoice_line_id INTEGER NOT NULL REFERENCES pur_invoice_lines (id),
  receipt_line_id INTEGER NOT NULL REFERENCES pur_receipt_lines (id),
  basis_value     TEXT NOT NULL CHECK ((basis_value = '0' OR ((basis_value GLOB '[1-9]*' OR basis_value GLOB '0.[0-9]*') AND basis_value NOT GLOB '*[^0-9.]*' AND basis_value NOT GLOB '*.*.*' AND basis_value NOT GLOB '*.' AND basis_value NOT GLOB '*.*0' AND (instr(basis_value, '.') = 0 OR length(basis_value) - instr(basis_value, '.') <= 8) AND (CASE WHEN instr(basis_value, '.') = 0 THEN length(basis_value) ELSE instr(basis_value, '.') - 1 END) <= 20))),
  amount          TEXT NOT NULL CHECK ((amount = '0' OR ((amount GLOB '[1-9]*' OR amount GLOB '0.[0-9]*') AND amount NOT GLOB '*[^0-9.]*' AND amount NOT GLOB '*.*.*' AND amount NOT GLOB '*.' AND amount NOT GLOB '*.*0' AND (instr(amount, '.') = 0 OR length(amount) - instr(amount, '.') <= 8) AND (CASE WHEN instr(amount, '.') = 0 THEN length(amount) ELSE instr(amount, '.') - 1 END) <= 20))),        -- بعملة الفاتورة؛ مجموعها = صافي السطر بالضبط
  amount_base     TEXT CHECK (amount_base IS NULL OR ((amount_base = '0' OR ((amount_base GLOB '[1-9]*' OR amount_base GLOB '0.[0-9]*') AND amount_base NOT GLOB '*[^0-9.]*' AND amount_base NOT GLOB '*.*.*' AND amount_base NOT GLOB '*.' AND amount_base NOT GLOB '*.*0' AND (instr(amount_base, '.') = 0 OR length(amount_base) - instr(amount_base, '.') <= 8) AND (CASE WHEN instr(amount_base, '.') = 0 THEN length(amount_base) ELSE instr(amount_base, '.') - 1 END) <= 20)))),
  onhand_base     TEXT CHECK (onhand_base IS NULL OR (((onhand_base = '0' OR ((onhand_base GLOB '[1-9]*' OR onhand_base GLOB '0.[0-9]*') AND onhand_base NOT GLOB '*[^0-9.]*' AND onhand_base NOT GLOB '*.*.*' AND onhand_base NOT GLOB '*.' AND onhand_base NOT GLOB '*.*0' AND (instr(onhand_base, '.') = 0 OR length(onhand_base) - instr(onhand_base, '.') <= 8) AND (CASE WHEN instr(onhand_base, '.') = 0 THEN length(onhand_base) ELSE instr(onhand_base, '.') - 1 END) <= 20)) OR (onhand_base GLOB '-*' AND substr(onhand_base, 2) <> '0' AND (substr(onhand_base, 2) = '0' OR ((substr(onhand_base, 2) GLOB '[1-9]*' OR substr(onhand_base, 2) GLOB '0.[0-9]*') AND substr(onhand_base, 2) NOT GLOB '*[^0-9.]*' AND substr(onhand_base, 2) NOT GLOB '*.*.*' AND substr(onhand_base, 2) NOT GLOB '*.' AND substr(onhand_base, 2) NOT GLOB '*.*0' AND (instr(substr(onhand_base, 2), '.') = 0 OR length(substr(onhand_base, 2)) - instr(substr(onhand_base, 2), '.') <= 8) AND (CASE WHEN instr(substr(onhand_base, 2), '.') = 0 THEN length(substr(onhand_base, 2)) ELSE instr(substr(onhand_base, 2), '.') - 1 END) <= 20)))))),     -- المحمل على المخزون المتبقي
  consumed_base   TEXT CHECK (consumed_base IS NULL OR (((consumed_base = '0' OR ((consumed_base GLOB '[1-9]*' OR consumed_base GLOB '0.[0-9]*') AND consumed_base NOT GLOB '*[^0-9.]*' AND consumed_base NOT GLOB '*.*.*' AND consumed_base NOT GLOB '*.' AND consumed_base NOT GLOB '*.*0' AND (instr(consumed_base, '.') = 0 OR length(consumed_base) - instr(consumed_base, '.') <= 8) AND (CASE WHEN instr(consumed_base, '.') = 0 THEN length(consumed_base) ELSE instr(consumed_base, '.') - 1 END) <= 20)) OR (consumed_base GLOB '-*' AND substr(consumed_base, 2) <> '0' AND (substr(consumed_base, 2) = '0' OR ((substr(consumed_base, 2) GLOB '[1-9]*' OR substr(consumed_base, 2) GLOB '0.[0-9]*') AND substr(consumed_base, 2) NOT GLOB '*[^0-9.]*' AND substr(consumed_base, 2) NOT GLOB '*.*.*' AND substr(consumed_base, 2) NOT GLOB '*.' AND substr(consumed_base, 2) NOT GLOB '*.*0' AND (instr(substr(consumed_base, 2), '.') = 0 OR length(substr(consumed_base, 2)) - instr(substr(consumed_base, 2), '.') <= 8) AND (CASE WHEN instr(substr(consumed_base, 2), '.') = 0 THEN length(substr(consumed_base, 2)) ELSE instr(substr(consumed_base, 2), '.') - 1 END) <= 20)))))), -- نصيب المستهلك/المصروف (لحساب الفروق)
  UNIQUE (invoice_line_id, receipt_line_id)
) STRICT;
CREATE INDEX pur_lc_allocations_receipt ON pur_lc_allocations (receipt_line_id);
CREATE TRIGGER pur_lc_allocations_ins BEFORE INSERT ON pur_lc_allocations
WHEN (SELECT i.status FROM pur_invoice_lines l JOIN pur_invoices i ON i.id = l.invoice_id WHERE l.id = NEW.invoice_line_id) IS NOT 'draft'
BEGIN SELECT RAISE(ABORT, 'cost allocations are editable in drafts only'); END;
CREATE TRIGGER pur_lc_allocations_del BEFORE DELETE ON pur_lc_allocations
WHEN (SELECT i.status FROM pur_invoice_lines l JOIN pur_invoices i ON i.id = l.invoice_id WHERE l.id = OLD.invoice_line_id) IS NOT 'draft'
BEGIN SELECT RAISE(ABORT, 'cost allocations are editable in drafts only'); END;
CREATE TRIGGER pur_lc_allocations_upd BEFORE UPDATE ON pur_lc_allocations
WHEN (SELECT i.status FROM pur_invoice_lines l JOIN pur_invoices i ON i.id = l.invoice_id WHERE l.id = OLD.invoice_line_id) IS NOT 'draft'
BEGIN SELECT RAISE(ABORT, 'cost allocations are fixed after posting'); END;

-- نتائج المطابقة الثلاثية (تُعاد حسابها في المسودة وتُجمّد مع الترحيل)
CREATE TABLE pur_match_results (
  id              INTEGER PRIMARY KEY,
  invoice_id      INTEGER NOT NULL REFERENCES pur_invoices (id),
  invoice_line_id INTEGER REFERENCES pur_invoice_lines (id),
  check_type      TEXT NOT NULL CHECK (check_type IN ('qty', 'price', 'tax', 'receipt', 'order')),
  expected        TEXT, actual TEXT, difference TEXT, tolerance TEXT,
  passed          INTEGER NOT NULL CHECK (passed IN (0, 1)),
  created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
) STRICT;
CREATE INDEX pur_match_results_invoice ON pur_match_results (invoice_id);
CREATE TRIGGER pur_match_results_ins BEFORE INSERT ON pur_match_results WHEN (SELECT status FROM pur_invoices WHERE id = NEW.invoice_id) IS NOT 'draft'
BEGIN SELECT RAISE(ABORT, 'matching results are recorded on drafts only'); END;
CREATE TRIGGER pur_match_results_upd BEFORE UPDATE ON pur_match_results BEGIN SELECT RAISE(ABORT, 'matching results are immutable'); END;
CREATE TRIGGER pur_match_results_del BEFORE DELETE ON pur_match_results WHEN (SELECT status FROM pur_invoices WHERE id = OLD.invoice_id) IS NOT 'draft'
BEGIN SELECT RAISE(ABORT, 'matching results are kept with the posted invoice'); END;

-- ── مرتجعات المشتريات ──
CREATE TABLE pur_returns (
  id                INTEGER PRIMARY KEY,
  number            TEXT UNIQUE CHECK (number IS NULL OR length(number) BETWEEN 3 AND 80),
  series_id         INTEGER REFERENCES document_series (id),
  fiscal_year_id    INTEGER REFERENCES fiscal_years (id),
  fiscal_period_id  INTEGER REFERENCES fiscal_periods (id),
  branch_id         INTEGER NOT NULL REFERENCES branches (id),
  supplier_id       INTEGER NOT NULL REFERENCES pur_suppliers (id),
  receipt_id        INTEGER NOT NULL REFERENCES pur_receipts (id),
  return_date       TEXT NOT NULL CHECK (date(return_date) IS return_date),
  reason            TEXT NOT NULL CHECK (length(trim(reason)) BETWEEN 3 AND 500),
  reference         TEXT CHECK (reference IS NULL OR length(reference) <= 60),
  status            TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'posted', 'reversed', 'cancelled')),
  inv_doc_id        INTEGER REFERENCES inv_documents (id),
  inv_reject_doc_id INTEGER REFERENCES inv_documents (id),
  journal_id        INTEGER REFERENCES pur_journals (id),
  reversal_journal_id INTEGER REFERENCES pur_journals (id),
  total_value       TEXT NOT NULL DEFAULT '0' CHECK ((total_value = '0' OR ((total_value GLOB '[1-9]*' OR total_value GLOB '0.[0-9]*') AND total_value NOT GLOB '*[^0-9.]*' AND total_value NOT GLOB '*.*.*' AND total_value NOT GLOB '*.' AND total_value NOT GLOB '*.*0' AND (instr(total_value, '.') = 0 OR length(total_value) - instr(total_value, '.') <= 8) AND (CASE WHEN instr(total_value, '.') = 0 THEN length(total_value) ELSE instr(total_value, '.') - 1 END) <= 20))),   -- قيمة الاستلام الأصلية للمرتجع (أساسية)
  notes             TEXT CHECK (notes IS NULL OR length(notes) <= 1000),
  reversal_reason   TEXT CHECK (reversal_reason IS NULL OR length(reversal_reason) BETWEEN 3 AND 500),
  created_by        INTEGER NOT NULL,
  created_at        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  posted_by         INTEGER, posted_at TEXT,
  reversed_by       INTEGER, reversed_at TEXT,
  cancelled_by      INTEGER, cancelled_at TEXT,
  CHECK ((status IN ('posted', 'reversed')) = (number IS NOT NULL AND posted_by IS NOT NULL AND fiscal_period_id IS NOT NULL)),
  CHECK ((status = 'reversed') = (reversed_by IS NOT NULL AND reversal_reason IS NOT NULL))
) STRICT;
CREATE INDEX pur_returns_receipt ON pur_returns (receipt_id);
CREATE INDEX pur_returns_supplier ON pur_returns (supplier_id, status);
CREATE TRIGGER pur_returns_no_delete BEFORE DELETE ON pur_returns BEGIN SELECT RAISE(ABORT, 'purchase returns cannot be deleted; cancel the draft instead'); END;
CREATE TRIGGER pur_returns_frozen BEFORE UPDATE ON pur_returns WHEN OLD.status IN ('posted', 'reversed', 'cancelled')
BEGIN
  SELECT RAISE(ABORT, 'posted purchase returns cannot be modified; reverse instead') WHERE NOT (OLD.status = 'posted' AND NEW.status = 'reversed'
    AND NEW.number = OLD.number AND NEW.return_date = OLD.return_date AND NEW.total_value = OLD.total_value AND NEW.inv_doc_id IS OLD.inv_doc_id
    AND NEW.journal_id IS OLD.journal_id);
END;

CREATE TABLE pur_return_lines (
  id              INTEGER PRIMARY KEY,
  return_id       INTEGER NOT NULL REFERENCES pur_returns (id),
  line_no         INTEGER NOT NULL CHECK (line_no >= 1),
  receipt_line_id INTEGER NOT NULL REFERENCES pur_receipt_lines (id),
  from_rejected   INTEGER NOT NULL DEFAULT 0 CHECK (from_rejected IN (0, 1)),   -- من الكمية المرفوضة (مخزن الحجر)
  qty             TEXT NOT NULL CHECK ((qty <> '0' AND (qty = '0' OR ((qty GLOB '[1-9]*' OR qty GLOB '0.[0-9]*') AND qty NOT GLOB '*[^0-9.]*' AND qty NOT GLOB '*.*.*' AND qty NOT GLOB '*.' AND qty NOT GLOB '*.*0' AND (instr(qty, '.') = 0 OR length(qty) - instr(qty, '.') <= 8) AND (CASE WHEN instr(qty, '.') = 0 THEN length(qty) ELSE instr(qty, '.') - 1 END) <= 20)))),          -- بوحدة سطر الاستلام
  base_qty        TEXT NOT NULL CHECK ((base_qty <> '0' AND (base_qty = '0' OR ((base_qty GLOB '[1-9]*' OR base_qty GLOB '0.[0-9]*') AND base_qty NOT GLOB '*[^0-9.]*' AND base_qty NOT GLOB '*.*.*' AND base_qty NOT GLOB '*.' AND base_qty NOT GLOB '*.*0' AND (instr(base_qty, '.') = 0 OR length(base_qty) - instr(base_qty, '.') <= 8) AND (CASE WHEN instr(base_qty, '.') = 0 THEN length(base_qty) ELSE instr(base_qty, '.') - 1 END) <= 20)))),
  serials         TEXT CHECK (serials IS NULL OR (json_valid(serials) AND json_type(serials) = 'array')),
  grni_base       TEXT CHECK (grni_base IS NULL OR ((grni_base = '0' OR ((grni_base GLOB '[1-9]*' OR grni_base GLOB '0.[0-9]*') AND grni_base NOT GLOB '*[^0-9.]*' AND grni_base NOT GLOB '*.*.*' AND grni_base NOT GLOB '*.' AND grni_base NOT GLOB '*.*0' AND (instr(grni_base, '.') = 0 OR length(grni_base) - instr(grni_base, '.') <= 8) AND (CASE WHEN instr(grni_base, '.') = 0 THEN length(grni_base) ELSE instr(grni_base, '.') - 1 END) <= 20)))),      -- قيمة الاستلام الأصلية للكمية المرتجعة
  stock_value     TEXT CHECK (stock_value IS NULL OR ((stock_value = '0' OR ((stock_value GLOB '[1-9]*' OR stock_value GLOB '0.[0-9]*') AND stock_value NOT GLOB '*[^0-9.]*' AND stock_value NOT GLOB '*.*.*' AND stock_value NOT GLOB '*.' AND stock_value NOT GLOB '*.*0' AND (instr(stock_value, '.') = 0 OR length(stock_value) - instr(stock_value, '.') <= 8) AND (CASE WHEN instr(stock_value, '.') = 0 THEN length(stock_value) ELSE instr(stock_value, '.') - 1 END) <= 20)))),  -- قيمة الخروج من المخزون (المتوسط الحالي)
  inv_line_id     INTEGER REFERENCES inv_document_lines (id),
  notes           TEXT CHECK (notes IS NULL OR length(notes) <= 300),
  UNIQUE (return_id, line_no)
) STRICT;
CREATE INDEX pur_return_lines_receipt ON pur_return_lines (receipt_line_id);
CREATE TRIGGER pur_return_lines_ins BEFORE INSERT ON pur_return_lines WHEN (SELECT status FROM pur_returns WHERE id = NEW.return_id) IS NOT 'draft'
BEGIN SELECT RAISE(ABORT, 'return lines are editable in drafts only'); END;
CREATE TRIGGER pur_return_lines_del BEFORE DELETE ON pur_return_lines WHEN (SELECT status FROM pur_returns WHERE id = OLD.return_id) IS NOT 'draft'
BEGIN SELECT RAISE(ABORT, 'return lines are editable in drafts only'); END;
CREATE TRIGGER pur_return_lines_upd BEFORE UPDATE ON pur_return_lines WHEN (SELECT status FROM pur_returns WHERE id = OLD.return_id) IS NOT 'draft'
BEGIN SELECT RAISE(ABORT, 'return lines are fixed after posting'); END;

-- ── المستلم غير المفوتر لكل سطر استلام: حركات غير قابلة للتعديل (الرصيد مشتق) ──
CREATE TABLE pur_grni_moves (
  id              INTEGER PRIMARY KEY,
  receipt_line_id INTEGER NOT NULL REFERENCES pur_receipt_lines (id),
  doc_kind        TEXT NOT NULL CHECK (doc_kind IN ('receipt', 'invoice', 'credit_note', 'return', 'reversal')),
  doc_id          INTEGER NOT NULL,
  move_date       TEXT NOT NULL CHECK (date(move_date) IS move_date),
  qty             TEXT NOT NULL CHECK (((qty = '0' OR ((qty GLOB '[1-9]*' OR qty GLOB '0.[0-9]*') AND qty NOT GLOB '*[^0-9.]*' AND qty NOT GLOB '*.*.*' AND qty NOT GLOB '*.' AND qty NOT GLOB '*.*0' AND (instr(qty, '.') = 0 OR length(qty) - instr(qty, '.') <= 8) AND (CASE WHEN instr(qty, '.') = 0 THEN length(qty) ELSE instr(qty, '.') - 1 END) <= 20)) OR (qty GLOB '-*' AND substr(qty, 2) <> '0' AND (substr(qty, 2) = '0' OR ((substr(qty, 2) GLOB '[1-9]*' OR substr(qty, 2) GLOB '0.[0-9]*') AND substr(qty, 2) NOT GLOB '*[^0-9.]*' AND substr(qty, 2) NOT GLOB '*.*.*' AND substr(qty, 2) NOT GLOB '*.' AND substr(qty, 2) NOT GLOB '*.*0' AND (instr(substr(qty, 2), '.') = 0 OR length(substr(qty, 2)) - instr(substr(qty, 2), '.') <= 8) AND (CASE WHEN instr(substr(qty, 2), '.') = 0 THEN length(substr(qty, 2)) ELSE instr(substr(qty, 2), '.') - 1 END) <= 20))))),     -- موجب = يزيد المستلم غير المفوتر
  value           TEXT NOT NULL CHECK (((value = '0' OR ((value GLOB '[1-9]*' OR value GLOB '0.[0-9]*') AND value NOT GLOB '*[^0-9.]*' AND value NOT GLOB '*.*.*' AND value NOT GLOB '*.' AND value NOT GLOB '*.*0' AND (instr(value, '.') = 0 OR length(value) - instr(value, '.') <= 8) AND (CASE WHEN instr(value, '.') = 0 THEN length(value) ELSE instr(value, '.') - 1 END) <= 20)) OR (value GLOB '-*' AND substr(value, 2) <> '0' AND (substr(value, 2) = '0' OR ((substr(value, 2) GLOB '[1-9]*' OR substr(value, 2) GLOB '0.[0-9]*') AND substr(value, 2) NOT GLOB '*[^0-9.]*' AND substr(value, 2) NOT GLOB '*.*.*' AND substr(value, 2) NOT GLOB '*.' AND substr(value, 2) NOT GLOB '*.*0' AND (instr(substr(value, 2), '.') = 0 OR length(substr(value, 2)) - instr(substr(value, 2), '.') <= 8) AND (CASE WHEN instr(substr(value, 2), '.') = 0 THEN length(substr(value, 2)) ELSE instr(substr(value, 2), '.') - 1 END) <= 20))))),
  created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
) STRICT;
CREATE INDEX pur_grni_moves_line ON pur_grni_moves (receipt_line_id);
CREATE TRIGGER pur_grni_moves_no_update BEFORE UPDATE ON pur_grni_moves BEGIN SELECT RAISE(ABORT, 'GRNI movements are immutable'); END;
CREATE TRIGGER pur_grni_moves_no_delete BEFORE DELETE ON pur_grni_moves BEGIN SELECT RAISE(ABORT, 'GRNI movements are immutable'); END;

-- ── دفعات الموردين (سندات الصرف) ──
CREATE TABLE pur_payments (
  id                  INTEGER PRIMARY KEY,
  number              TEXT UNIQUE CHECK (number IS NULL OR length(number) BETWEEN 3 AND 80),
  series_id           INTEGER REFERENCES document_series (id),
  fiscal_year_id      INTEGER REFERENCES fiscal_years (id),
  fiscal_period_id    INTEGER REFERENCES fiscal_periods (id),
  branch_id           INTEGER NOT NULL REFERENCES branches (id),
  supplier_id         INTEGER NOT NULL REFERENCES pur_suppliers (id),
  treasury_id         INTEGER NOT NULL REFERENCES treasuries (id),
  payment_method_id   INTEGER REFERENCES payment_methods (id),
  pay_date            TEXT NOT NULL CHECK (date(pay_date) IS pay_date),
  currency_id         INTEGER NOT NULL REFERENCES currencies (id),
  rate                TEXT NOT NULL CHECK ((rate <> '0' AND (rate = '0' OR ((rate GLOB '[1-9]*' OR rate GLOB '0.[0-9]*') AND rate NOT GLOB '*[^0-9.]*' AND rate NOT GLOB '*.*.*' AND rate NOT GLOB '*.' AND rate NOT GLOB '*.*0' AND (instr(rate, '.') = 0 OR length(rate) - instr(rate, '.') <= 12) AND (CASE WHEN instr(rate, '.') = 0 THEN length(rate) ELSE instr(rate, '.') - 1 END) <= 12)))),
  rate_id             INTEGER REFERENCES exchange_rates (id),
  rate_source         TEXT NOT NULL CHECK (rate_source IN ('base', 'table', 'manual')),
  rate_reason         TEXT CHECK (rate_reason IS NULL OR length(rate_reason) BETWEEN 3 AND 300),
  amount              TEXT NOT NULL CHECK ((amount <> '0' AND (amount = '0' OR ((amount GLOB '[1-9]*' OR amount GLOB '0.[0-9]*') AND amount NOT GLOB '*[^0-9.]*' AND amount NOT GLOB '*.*.*' AND amount NOT GLOB '*.' AND amount NOT GLOB '*.*0' AND (instr(amount, '.') = 0 OR length(amount) - instr(amount, '.') <= 8) AND (CASE WHEN instr(amount, '.') = 0 THEN length(amount) ELSE instr(amount, '.') - 1 END) <= 20)))),
  advance_amount      TEXT NOT NULL DEFAULT '0' CHECK ((advance_amount = '0' OR ((advance_amount GLOB '[1-9]*' OR advance_amount GLOB '0.[0-9]*') AND advance_amount NOT GLOB '*[^0-9.]*' AND advance_amount NOT GLOB '*.*.*' AND advance_amount NOT GLOB '*.' AND advance_amount NOT GLOB '*.*0' AND (instr(advance_amount, '.') = 0 OR length(advance_amount) - instr(advance_amount, '.') <= 8) AND (CASE WHEN instr(advance_amount, '.') = 0 THEN length(advance_amount) ELSE instr(advance_amount, '.') - 1 END) <= 20))),   -- الجزء غير المخصص (دفعة مقدمة موثقة)
  advance_reason      TEXT CHECK (advance_reason IS NULL OR length(advance_reason) BETWEEN 3 AND 500),
  base_amount         TEXT CHECK (base_amount IS NULL OR ((base_amount = '0' OR ((base_amount GLOB '[1-9]*' OR base_amount GLOB '0.[0-9]*') AND base_amount NOT GLOB '*[^0-9.]*' AND base_amount NOT GLOB '*.*.*' AND base_amount NOT GLOB '*.' AND base_amount NOT GLOB '*.*0' AND (instr(base_amount, '.') = 0 OR length(base_amount) - instr(base_amount, '.') <= 8) AND (CASE WHEN instr(base_amount, '.') = 0 THEN length(base_amount) ELSE instr(base_amount, '.') - 1 END) <= 20)))),
  reference           TEXT CHECK (reference IS NULL OR length(trim(reference)) BETWEEN 1 AND 60),
  notes               TEXT CHECK (notes IS NULL OR length(notes) <= 1000),
  status              TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'posted', 'reversed', 'cancelled')),
  journal_id          INTEGER REFERENCES pur_journals (id),
  reversal_journal_id INTEGER REFERENCES pur_journals (id),
  reversal_reason     TEXT CHECK (reversal_reason IS NULL OR length(reversal_reason) BETWEEN 3 AND 500),
  created_by          INTEGER NOT NULL,
  created_at          TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at          TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  posted_by           INTEGER, posted_at TEXT,
  reversed_by         INTEGER, reversed_at TEXT,
  cancelled_by        INTEGER, cancelled_at TEXT,
  CHECK ((status IN ('posted', 'reversed')) = (number IS NOT NULL AND posted_by IS NOT NULL AND journal_id IS NOT NULL AND base_amount IS NOT NULL)),
  CHECK ((status = 'reversed') = (reversed_by IS NOT NULL AND reversal_reason IS NOT NULL AND reversal_journal_id IS NOT NULL)),
  CHECK (advance_amount = '0' OR advance_reason IS NOT NULL)
) STRICT;
CREATE INDEX pur_payments_supplier ON pur_payments (supplier_id, status);
CREATE INDEX pur_payments_treasury ON pur_payments (treasury_id, pay_date);
-- منع تكرار سند الصرف: المرجع (رقم الشيك/التحويل) فريد لكل خزينة بين السندات المرحّلة
CREATE UNIQUE INDEX pur_payments_reference ON pur_payments (treasury_id, upper(trim(reference))) WHERE status = 'posted' AND reference IS NOT NULL;
CREATE TRIGGER pur_payments_no_delete BEFORE DELETE ON pur_payments BEGIN SELECT RAISE(ABORT, 'payments cannot be deleted; cancel the draft instead'); END;
CREATE TRIGGER pur_payments_frozen BEFORE UPDATE ON pur_payments WHEN OLD.status IN ('posted', 'reversed', 'cancelled')
BEGIN
  SELECT RAISE(ABORT, 'posted payments cannot be modified; reverse instead') WHERE NOT (OLD.status = 'posted' AND NEW.status = 'reversed'
    AND NEW.number = OLD.number AND NEW.amount = OLD.amount AND NEW.base_amount = OLD.base_amount AND NEW.journal_id = OLD.journal_id AND NEW.pay_date = OLD.pay_date);
END;

CREATE TABLE pur_payment_lines (
  id         INTEGER PRIMARY KEY,
  payment_id INTEGER NOT NULL REFERENCES pur_payments (id),
  invoice_id INTEGER NOT NULL REFERENCES pur_invoices (id),
  amount     TEXT NOT NULL CHECK ((amount = '0' OR ((amount GLOB '[1-9]*' OR amount GLOB '0.[0-9]*') AND amount NOT GLOB '*[^0-9.]*' AND amount NOT GLOB '*.*.*' AND amount NOT GLOB '*.' AND amount NOT GLOB '*.*0' AND (instr(amount, '.') = 0 OR length(amount) - instr(amount, '.') <= 8) AND (CASE WHEN instr(amount, '.') = 0 THEN length(amount) ELSE instr(amount, '.') - 1 END) <= 20))),
  discount   TEXT NOT NULL DEFAULT '0' CHECK ((discount = '0' OR ((discount GLOB '[1-9]*' OR discount GLOB '0.[0-9]*') AND discount NOT GLOB '*[^0-9.]*' AND discount NOT GLOB '*.*.*' AND discount NOT GLOB '*.' AND discount NOT GLOB '*.*0' AND (instr(discount, '.') = 0 OR length(discount) - instr(discount, '.') <= 8) AND (CASE WHEN instr(discount, '.') = 0 THEN length(discount) ELSE instr(discount, '.') - 1 END) <= 20))),
  UNIQUE (payment_id, invoice_id),
  CHECK (amount <> '0' OR discount <> '0')
) STRICT;
CREATE TRIGGER pur_payment_lines_ins BEFORE INSERT ON pur_payment_lines WHEN (SELECT status FROM pur_payments WHERE id = NEW.payment_id) IS NOT 'draft'
BEGIN SELECT RAISE(ABORT, 'payment allocations are editable in drafts only'); END;
CREATE TRIGGER pur_payment_lines_upd BEFORE UPDATE ON pur_payment_lines WHEN (SELECT status FROM pur_payments WHERE id = OLD.payment_id) IS NOT 'draft'
BEGIN SELECT RAISE(ABORT, 'payment allocations are editable in drafts only'); END;
CREATE TRIGGER pur_payment_lines_del BEFORE DELETE ON pur_payment_lines WHEN (SELECT status FROM pur_payments WHERE id = OLD.payment_id) IS NOT 'draft'
BEGIN SELECT RAISE(ABORT, 'payment allocations are editable in drafts only'); END;

-- ── التسويات: سداد/دفعة مقدمة/إشعار دائن مقابل فاتورة (لا حذف؛ العكس بعلامة موثقة) ──
CREATE TABLE pur_settlements (
  id                  INTEGER PRIMARY KEY,
  number              TEXT UNIQUE CHECK (number IS NULL OR length(number) BETWEEN 3 AND 80),
  settle_date         TEXT NOT NULL CHECK (date(settle_date) IS settle_date),
  branch_id           INTEGER NOT NULL REFERENCES branches (id),
  supplier_id         INTEGER NOT NULL REFERENCES pur_suppliers (id),
  kind                TEXT NOT NULL CHECK (kind IN ('payment', 'advance', 'credit')),
  payment_id          INTEGER REFERENCES pur_payments (id),
  credit_id           INTEGER REFERENCES pur_invoices (id),     -- إشعار دائن مستخدم
  invoice_id          INTEGER NOT NULL REFERENCES pur_invoices (id),
  currency_id         INTEGER NOT NULL REFERENCES currencies (id),
  amount              TEXT NOT NULL CHECK ((amount = '0' OR ((amount GLOB '[1-9]*' OR amount GLOB '0.[0-9]*') AND amount NOT GLOB '*[^0-9.]*' AND amount NOT GLOB '*.*.*' AND amount NOT GLOB '*.' AND amount NOT GLOB '*.*0' AND (instr(amount, '.') = 0 OR length(amount) - instr(amount, '.') <= 8) AND (CASE WHEN instr(amount, '.') = 0 THEN length(amount) ELSE instr(amount, '.') - 1 END) <= 20))),
  discount            TEXT NOT NULL DEFAULT '0' CHECK ((discount = '0' OR ((discount GLOB '[1-9]*' OR discount GLOB '0.[0-9]*') AND discount NOT GLOB '*[^0-9.]*' AND discount NOT GLOB '*.*.*' AND discount NOT GLOB '*.' AND discount NOT GLOB '*.*0' AND (instr(discount, '.') = 0 OR length(discount) - instr(discount, '.') <= 8) AND (CASE WHEN instr(discount, '.') = 0 THEN length(discount) ELSE instr(discount, '.') - 1 END) <= 20))),
  invoice_base        TEXT NOT NULL CHECK ((invoice_base = '0' OR ((invoice_base GLOB '[1-9]*' OR invoice_base GLOB '0.[0-9]*') AND invoice_base NOT GLOB '*[^0-9.]*' AND invoice_base NOT GLOB '*.*.*' AND invoice_base NOT GLOB '*.' AND invoice_base NOT GLOB '*.*0' AND (instr(invoice_base, '.') = 0 OR length(invoice_base) - instr(invoice_base, '.') <= 8) AND (CASE WHEN instr(invoice_base, '.') = 0 THEN length(invoice_base) ELSE instr(invoice_base, '.') - 1 END) <= 20))),   -- ما سُوّي من رصيد الفاتورة بالعملة الأساسية
  source_base         TEXT NOT NULL CHECK ((source_base = '0' OR ((source_base GLOB '[1-9]*' OR source_base GLOB '0.[0-9]*') AND source_base NOT GLOB '*[^0-9.]*' AND source_base NOT GLOB '*.*.*' AND source_base NOT GLOB '*.' AND source_base NOT GLOB '*.*0' AND (instr(source_base, '.') = 0 OR length(source_base) - instr(source_base, '.') <= 8) AND (CASE WHEN instr(source_base, '.') = 0 THEN length(source_base) ELSE instr(source_base, '.') - 1 END) <= 20))),    -- ما استُخدم من المصدر بالعملة الأساسية
  fx_base             TEXT NOT NULL DEFAULT '0' CHECK (((fx_base = '0' OR ((fx_base GLOB '[1-9]*' OR fx_base GLOB '0.[0-9]*') AND fx_base NOT GLOB '*[^0-9.]*' AND fx_base NOT GLOB '*.*.*' AND fx_base NOT GLOB '*.' AND fx_base NOT GLOB '*.*0' AND (instr(fx_base, '.') = 0 OR length(fx_base) - instr(fx_base, '.') <= 8) AND (CASE WHEN instr(fx_base, '.') = 0 THEN length(fx_base) ELSE instr(fx_base, '.') - 1 END) <= 20)) OR (fx_base GLOB '-*' AND substr(fx_base, 2) <> '0' AND (substr(fx_base, 2) = '0' OR ((substr(fx_base, 2) GLOB '[1-9]*' OR substr(fx_base, 2) GLOB '0.[0-9]*') AND substr(fx_base, 2) NOT GLOB '*[^0-9.]*' AND substr(fx_base, 2) NOT GLOB '*.*.*' AND substr(fx_base, 2) NOT GLOB '*.' AND substr(fx_base, 2) NOT GLOB '*.*0' AND (instr(substr(fx_base, 2), '.') = 0 OR length(substr(fx_base, 2)) - instr(substr(fx_base, 2), '.') <= 8) AND (CASE WHEN instr(substr(fx_base, 2), '.') = 0 THEN length(substr(fx_base, 2)) ELSE instr(substr(fx_base, 2), '.') - 1 END) <= 20))))),   -- فرق العملة المحقق (موجب = ربح)
  journal_id          INTEGER REFERENCES pur_journals (id),
  reversed            INTEGER NOT NULL DEFAULT 0 CHECK (reversed IN (0, 1)),
  reversal_reason     TEXT CHECK (reversal_reason IS NULL OR length(reversal_reason) BETWEEN 3 AND 500),
  reversal_journal_id INTEGER REFERENCES pur_journals (id),
  reversed_by         INTEGER, reversed_at TEXT,
  created_by          INTEGER NOT NULL,
  created_at          TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  CHECK ((kind = 'credit') = (credit_id IS NOT NULL)),
  CHECK (kind = 'credit' OR payment_id IS NOT NULL),
  CHECK (amount <> '0' OR discount <> '0'),
  CHECK (reversed = 0 OR (reversed_by IS NOT NULL AND reversal_reason IS NOT NULL))
) STRICT;
CREATE INDEX pur_settlements_invoice ON pur_settlements (invoice_id, reversed);
CREATE INDEX pur_settlements_payment ON pur_settlements (payment_id, reversed);
CREATE INDEX pur_settlements_credit ON pur_settlements (credit_id, reversed);
CREATE TRIGGER pur_settlements_no_delete BEFORE DELETE ON pur_settlements BEGIN SELECT RAISE(ABORT, 'settlements are kept; reverse instead'); END;
CREATE TRIGGER pur_settlements_update_rules BEFORE UPDATE ON pur_settlements
BEGIN
  SELECT RAISE(ABORT, 'settlements change only by a documented reversal') WHERE NOT (OLD.reversed = 0 AND NEW.reversed = 1
    AND NEW.amount = OLD.amount AND NEW.discount = OLD.discount AND NEW.invoice_id = OLD.invoice_id AND NEW.payment_id IS OLD.payment_id
    AND NEW.credit_id IS OLD.credit_id AND NEW.invoice_base = OLD.invoice_base AND NEW.source_base = OLD.source_base AND NEW.journal_id IS OLD.journal_id);
END;
-- لا سداد يتجاوز المستحق، ولا استخدام يتجاوز المصدر (الدفاع الثاني بعد الخدمة)
CREATE TRIGGER pur_settlements_limits BEFORE INSERT ON pur_settlements
BEGIN
  SELECT RAISE(ABORT, 'settlement target must be a posted invoice or debit note') WHERE
    (SELECT total FROM pur_invoices WHERE id = NEW.invoice_id AND status = 'posted' AND kind IN ('invoice', 'debit_note')) IS NULL;
  SELECT RAISE(ABORT, 'settlement exceeds the invoice outstanding amount') WHERE dec_cmp(
    dec_add(ifnull((SELECT dec_sum(dec_add(amount, discount)) FROM pur_settlements WHERE invoice_id = NEW.invoice_id AND reversed = 0), '0'), dec_add(NEW.amount, NEW.discount)),
    (SELECT total FROM pur_invoices WHERE id = NEW.invoice_id)) > 0;
  SELECT RAISE(ABORT, 'settlement exceeds the credit note amount') WHERE NEW.kind = 'credit' AND (dec_cmp(
    dec_add(ifnull((SELECT dec_sum(amount) FROM pur_settlements WHERE credit_id = NEW.credit_id AND reversed = 0), '0'), NEW.amount),
    ifnull((SELECT total FROM pur_invoices WHERE id = NEW.credit_id AND status = 'posted' AND kind = 'credit_note'), '0')) > 0);
  SELECT RAISE(ABORT, 'settlement exceeds the payment') WHERE NEW.kind IN ('payment', 'advance') AND dec_cmp(
    dec_add(ifnull((SELECT dec_sum(amount) FROM pur_settlements WHERE payment_id = NEW.payment_id AND reversed = 0), '0'), NEW.amount),
    ifnull((SELECT amount FROM pur_payments WHERE id = NEW.payment_id AND status = 'posted'), '0')) > 0;
  SELECT RAISE(ABORT, 'settlement currency must match its documents') WHERE NEW.currency_id IS NOT (SELECT currency_id FROM pur_invoices WHERE id = NEW.invoice_id)
    OR (NEW.payment_id IS NOT NULL AND NEW.currency_id IS NOT (SELECT currency_id FROM pur_payments WHERE id = NEW.payment_id))
    OR (NEW.credit_id IS NOT NULL AND NEW.currency_id IS NOT (SELECT currency_id FROM pur_invoices WHERE id = NEW.credit_id));
END;

-- ── قيود المشتريات: رأس لكل قيد يُرسل إلى services.ledger.post() وسطوره كما أُرسلت ──
CREATE TABLE pur_journals (
  id               INTEGER PRIMARY KEY,
  source_kind      TEXT NOT NULL CHECK (source_kind IN ('invoice', 'debit_note', 'credit_note', 'return', 'payment', 'settlement', 'reversal')),
  source_id        INTEGER NOT NULL,
  branch_id        INTEGER NOT NULL REFERENCES branches (id),
  entry_date       TEXT NOT NULL CHECK (date(entry_date) IS entry_date),
  description      TEXT NOT NULL CHECK (length(description) BETWEEN 1 AND 300),
  reverses_id      INTEGER UNIQUE REFERENCES pur_journals (id),
  gl_number        TEXT UNIQUE CHECK (gl_number IS NULL OR length(gl_number) BETWEEN 3 AND 80),
  gl_total         TEXT CHECK (gl_total IS NULL OR ((gl_total = '0' OR ((gl_total GLOB '[1-9]*' OR gl_total GLOB '0.[0-9]*') AND gl_total NOT GLOB '*[^0-9.]*' AND gl_total NOT GLOB '*.*.*' AND gl_total NOT GLOB '*.' AND gl_total NOT GLOB '*.*0' AND (instr(gl_total, '.') = 0 OR length(gl_total) - instr(gl_total, '.') <= 8) AND (CASE WHEN instr(gl_total, '.') = 0 THEN length(gl_total) ELSE instr(gl_total, '.') - 1 END) <= 20)))),
  fiscal_period_id INTEGER REFERENCES fiscal_periods (id),
  created_by       INTEGER NOT NULL,
  created_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  CHECK ((gl_number IS NULL) = (gl_total IS NULL))
) STRICT;
CREATE INDEX pur_journals_source ON pur_journals (source_kind, source_id);
CREATE TRIGGER pur_journals_no_delete BEFORE DELETE ON pur_journals BEGIN SELECT RAISE(ABORT, 'purchasing journals are immutable'); END;
CREATE TRIGGER pur_journals_update_rules BEFORE UPDATE ON pur_journals
BEGIN
  SELECT RAISE(ABORT, 'purchasing journals are immutable') WHERE NOT (OLD.gl_number IS NULL AND NEW.gl_number IS NOT NULL
    AND NEW.source_kind = OLD.source_kind AND NEW.source_id = OLD.source_id AND NEW.branch_id = OLD.branch_id AND NEW.entry_date = OLD.entry_date
    AND NEW.reverses_id IS OLD.reverses_id);
END;

CREATE TABLE pur_gl_lines (
  id             INTEGER PRIMARY KEY,
  journal_id     INTEGER NOT NULL REFERENCES pur_journals (id),
  line_no        INTEGER NOT NULL CHECK (line_no >= 1),
  role           TEXT NOT NULL CHECK (role IN ('ap', 'advance', 'grni', 'variance', 'expense', 'tax', 'treasury', 'discount', 'fx', 'opening')),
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
CREATE INDEX pur_gl_lines_journal ON pur_gl_lines (journal_id);
CREATE TRIGGER pur_gl_lines_insert_rules BEFORE INSERT ON pur_gl_lines
WHEN NOT EXISTS (SELECT 1 FROM pur_journals WHERE id = NEW.journal_id AND gl_number IS NULL)
BEGIN SELECT RAISE(ABORT, 'purchasing journal lines are written while posting only'); END;
CREATE TRIGGER pur_gl_lines_no_update BEFORE UPDATE ON pur_gl_lines BEGIN SELECT RAISE(ABORT, 'purchasing journal lines are immutable'); END;
CREATE TRIGGER pur_gl_lines_no_delete BEFORE DELETE ON pur_gl_lines BEGIN SELECT RAISE(ABORT, 'purchasing journal lines are immutable'); END;

-- ── الحساب الفرعي للموردين: حركة لكل أثر على حساب المورد أو دفعاته المقدمة (مرتبطة بقيدها) ──
CREATE TABLE pur_ap_entries (
  id          INTEGER PRIMARY KEY,
  entry_date  TEXT NOT NULL CHECK (date(entry_date) IS entry_date),
  due_date    TEXT CHECK (due_date IS NULL OR date(due_date) IS due_date),
  branch_id   INTEGER NOT NULL REFERENCES branches (id),
  supplier_id INTEGER NOT NULL REFERENCES pur_suppliers (id),
  ledger      TEXT NOT NULL CHECK (ledger IN ('ap', 'advance')),
  doc_kind    TEXT NOT NULL CHECK (doc_kind IN ('invoice', 'debit_note', 'credit_note', 'payment', 'advance', 'settlement', 'fx', 'reversal')),
  doc_id      INTEGER NOT NULL,
  doc_number  TEXT NOT NULL CHECK (length(doc_number) BETWEEN 1 AND 80),
  account_id  INTEGER NOT NULL REFERENCES accounts (id),
  currency_id INTEGER NOT NULL REFERENCES currencies (id),
  debit_fc    TEXT NOT NULL DEFAULT '0' CHECK ((debit_fc = '0' OR ((debit_fc GLOB '[1-9]*' OR debit_fc GLOB '0.[0-9]*') AND debit_fc NOT GLOB '*[^0-9.]*' AND debit_fc NOT GLOB '*.*.*' AND debit_fc NOT GLOB '*.' AND debit_fc NOT GLOB '*.*0' AND (instr(debit_fc, '.') = 0 OR length(debit_fc) - instr(debit_fc, '.') <= 8) AND (CASE WHEN instr(debit_fc, '.') = 0 THEN length(debit_fc) ELSE instr(debit_fc, '.') - 1 END) <= 20))),
  credit_fc   TEXT NOT NULL DEFAULT '0' CHECK ((credit_fc = '0' OR ((credit_fc GLOB '[1-9]*' OR credit_fc GLOB '0.[0-9]*') AND credit_fc NOT GLOB '*[^0-9.]*' AND credit_fc NOT GLOB '*.*.*' AND credit_fc NOT GLOB '*.' AND credit_fc NOT GLOB '*.*0' AND (instr(credit_fc, '.') = 0 OR length(credit_fc) - instr(credit_fc, '.') <= 8) AND (CASE WHEN instr(credit_fc, '.') = 0 THEN length(credit_fc) ELSE instr(credit_fc, '.') - 1 END) <= 20))),
  debit       TEXT NOT NULL DEFAULT '0' CHECK ((debit = '0' OR ((debit GLOB '[1-9]*' OR debit GLOB '0.[0-9]*') AND debit NOT GLOB '*[^0-9.]*' AND debit NOT GLOB '*.*.*' AND debit NOT GLOB '*.' AND debit NOT GLOB '*.*0' AND (instr(debit, '.') = 0 OR length(debit) - instr(debit, '.') <= 8) AND (CASE WHEN instr(debit, '.') = 0 THEN length(debit) ELSE instr(debit, '.') - 1 END) <= 20))),
  credit      TEXT NOT NULL DEFAULT '0' CHECK ((credit = '0' OR ((credit GLOB '[1-9]*' OR credit GLOB '0.[0-9]*') AND credit NOT GLOB '*[^0-9.]*' AND credit NOT GLOB '*.*.*' AND credit NOT GLOB '*.' AND credit NOT GLOB '*.*0' AND (instr(credit, '.') = 0 OR length(credit) - instr(credit, '.') <= 8) AND (CASE WHEN instr(credit, '.') = 0 THEN length(credit) ELSE instr(credit, '.') - 1 END) <= 20))),
  journal_id  INTEGER REFERENCES pur_journals (id),
  description TEXT CHECK (description IS NULL OR length(description) <= 300),
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  CHECK (NOT (debit = '0' AND credit = '0' AND debit_fc = '0' AND credit_fc = '0'))
) STRICT;
CREATE INDEX pur_ap_entries_supplier ON pur_ap_entries (supplier_id, ledger, entry_date);
CREATE INDEX pur_ap_entries_account ON pur_ap_entries (account_id, branch_id, entry_date);
CREATE INDEX pur_ap_entries_doc ON pur_ap_entries (doc_kind, doc_id);
CREATE TRIGGER pur_ap_entries_no_update BEFORE UPDATE ON pur_ap_entries BEGIN SELECT RAISE(ABORT, 'supplier account entries are immutable; post a document instead'); END;
CREATE TRIGGER pur_ap_entries_no_delete BEFORE DELETE ON pur_ap_entries BEGIN SELECT RAISE(ABORT, 'supplier account entries are immutable; post a document instead'); END;
-- كل حركة لها قيد مرحّل في الأستاذ (أو حركة صفرية الأساس من تسوية بلا فرق)
CREATE TRIGGER pur_ap_entries_insert_rules BEFORE INSERT ON pur_ap_entries
WHEN NEW.journal_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM pur_journals WHERE id = NEW.journal_id AND gl_number IS NOT NULL)
BEGIN SELECT RAISE(ABORT, 'supplier account entries follow a posted journal'); END;

-- ── منع تكرار الطلبات ──
CREATE TABLE pur_requests (
  idempotency_key TEXT PRIMARY KEY CHECK (length(idempotency_key) BETWEEN 8 AND 100),
  operation       TEXT NOT NULL CHECK (length(operation) BETWEEN 1 AND 40),
  user_id         INTEGER NOT NULL,
  result          TEXT NOT NULL CHECK (json_valid(result)),
  created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
) STRICT;
CREATE TRIGGER pur_requests_no_update BEFORE UPDATE ON pur_requests BEGIN SELECT RAISE(ABORT, 'requests are append-only'); END;
CREATE TRIGGER pur_requests_no_delete BEFORE DELETE ON pur_requests BEGIN SELECT RAISE(ABORT, 'requests are append-only'); END;

-- ── سلاسل الترقيم: لكل نوع، لكل فرع، لكل سنة مالية ──
INSERT INTO document_series (code, doc_type, name_ar, name_en, prefix, is_default) VALUES
  ('PRQ', 'pur_requisition', 'طلبات الشراء الداخلية',      'Purchase requisitions',        'PRQ', 1),
  ('RFQ', 'pur_rfq',         'طلبات عروض الأسعار',         'Requests for quotation',       'RFQ', 1),
  ('PO',  'pur_order',       'أوامر الشراء',               'Purchase orders',              'PO',  1),
  ('GRN', 'pur_receipt',     'استلامات الموردين',          'Goods receipts',               'GRN', 1),
  ('PIN', 'pur_invoice',     'فواتير الموردين',            'Supplier invoices',            'PIN', 1),
  ('PDN', 'pur_debit_note',  'إشعارات مدينة من الموردين',  'Supplier debit notes',         'PDN', 1),
  ('PCN', 'pur_credit_note', 'إشعارات دائنة من الموردين',  'Supplier credit notes',        'PCN', 1),
  ('PRT', 'pur_return',      'مرتجعات المشتريات',          'Purchase returns',             'PRT', 1),
  ('PPY', 'pur_payment',     'سندات صرف الموردين',         'Supplier payments',            'PPY', 1),
  ('PST', 'pur_settlement',  'تسويات حسابات الموردين',     'Supplier settlements',         'PST', 1),
  ('PGL', 'pur_gl',          'قيود المشتريات',             'Purchasing journal entries',   'PGL', 1);

-- ── الأستاذ: مصدر خامس (purchasing). يستبدل trigger المرحلة 6 دون تعديل ترحيلها (نفس القواعد حرفيًا + قواعد المصدر الجديد) ──
DROP TRIGGER gl_entries_insert_rules;
CREATE TRIGGER gl_entries_insert_rules BEFORE INSERT ON gl_entries
BEGIN
  SELECT RAISE(ABORT, 'unknown ledger source') WHERE NEW.source_type NOT IN ('journal', 'year_closing', 'carry_forward', 'inventory', 'purchasing');
  SELECT RAISE(ABORT, 'closing entries come from the year-end closing only') WHERE NEW.entry_kind = 'closing' AND NEW.source_type <> 'year_closing';
  SELECT RAISE(ABORT, 'group accounts cannot be posted to') WHERE (SELECT is_group FROM accounts WHERE id = NEW.account_id) IS NOT 0;
  -- القيد اليومي وقيد المخزون وقيد المشتريات: فترة مفتوحة، والسنة غير مُقفلة لفرعه
  SELECT RAISE(ABORT, 'posting period must be open and contain the posting date') WHERE NEW.source_type IN ('journal', 'inventory', 'purchasing') AND NOT EXISTS
    (SELECT 1 FROM fiscal_periods p WHERE p.id = NEW.fiscal_period_id AND p.fiscal_year_id = NEW.fiscal_year_id
       AND p.status = 'open' AND NEW.posting_date BETWEEN p.start_date AND p.end_date);
  SELECT RAISE(ABORT, 'fiscal year is closed for this branch') WHERE NEW.source_type IN ('journal', 'inventory', 'purchasing') AND EXISTS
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
  -- مستندات الإقفال: فترة غير مقفلة نهائيًا، وسطر الأستاذ نسخة حرفية من سطر مستند مرحّل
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
  -- قيد المخزون: قيد عادي بالعملة الأساسية، وسطر الأستاذ نسخة حرفية من سطر قيد مستند مخزني مرحّل
  SELECT RAISE(ABORT, 'ledger line must match a line of the posted inventory document') WHERE NEW.source_type = 'inventory' AND NOT EXISTS
    (SELECT 1 FROM inv_documents d JOIN inv_gl_lines l ON l.doc_id = d.id
      WHERE d.id = NEW.source_id AND d.status = 'posted' AND d.gl_number = NEW.doc_number AND d.branch_id = NEW.branch_id
        AND d.doc_date = NEW.posting_date AND d.fiscal_period_id = NEW.fiscal_period_id AND NEW.entry_kind = 'normal'
        AND l.id = NEW.source_line_id AND l.account_id = NEW.account_id AND l.cost_center_id IS NEW.cost_center_id
        AND NEW.rate = '1' AND NEW.rate_source = 'base' AND NEW.debit_fc = NEW.debit AND NEW.credit_fc = NEW.credit
        AND l.debit = NEW.debit AND l.credit = NEW.credit);
  -- قيد المشتريات: قيد عادي، وسطر الأستاذ نسخة حرفية من سطر قيد مشتريات (بعملته وسعره ومبلغيه)
  SELECT RAISE(ABORT, 'ledger line must match a line of the purchasing journal') WHERE NEW.source_type = 'purchasing' AND NOT EXISTS
    (SELECT 1 FROM pur_journals j JOIN pur_gl_lines l ON l.journal_id = j.id
      WHERE j.id = NEW.source_id AND j.gl_number = NEW.doc_number AND j.branch_id = NEW.branch_id
        AND j.entry_date = NEW.posting_date AND j.fiscal_period_id = NEW.fiscal_period_id AND NEW.entry_kind = 'normal'
        AND l.id = NEW.source_line_id AND l.account_id = NEW.account_id AND l.cost_center_id IS NEW.cost_center_id
        AND l.currency_id = NEW.currency_id AND l.rate = NEW.rate AND l.rate_source = NEW.rate_source
        AND l.debit_fc = NEW.debit_fc AND l.credit_fc = NEW.credit_fc AND l.debit = NEW.debit AND l.credit = NEW.credit);
END;

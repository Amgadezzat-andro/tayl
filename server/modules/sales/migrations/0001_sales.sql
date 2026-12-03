-- TAYL Phase 10 (1.1.0) — العملاء والمبيعات والحسابات المدينة.
-- لا تُعدَّل بعد التطبيق؛ أي تغيير = ترحيل جديد.
-- القيم العشرية نصوص قانونية (لا REAL أبدًا): الكميات quantity (8)، المبالغ amount (8)، الأسعار unit_price (10)، أسعار الصرف fx_rate (12)، النسب rate (8).
-- مصادر الحقيقة: الأستاذ عبر services.ledger.post() فقط (مصدر ثامن sales)، والمخزون عبر محرك المخزون فقط (source_module = 'sales')،
-- والتحصيل عبر سند القبض القائم في الخزينة (قيده ودفتره هناك؛ لا قيد تحصيل موازٍ هنا).
-- رصيد العميل غير مخزن في أي حقل: يُستنتج من sal_ar_entries (حركات فرعية غير قابلة للتعديل، كل منها مرتبط بقيده المرحّل).

-- ── رموز ضريبة المبيعات (قابلة للضبط بالكامل؛ لا نسب ثابتة في الكود ولا رموز افتراضية) ──
CREATE TABLE sal_tax_codes (
  id          INTEGER PRIMARY KEY,
  code        TEXT NOT NULL UNIQUE CHECK (length(code) BETWEEN 1 AND 30 AND code = upper(code)),
  name_ar     TEXT NOT NULL CHECK (length(name_ar) BETWEEN 1 AND 120),
  name_en     TEXT NOT NULL CHECK (length(name_en) BETWEEN 1 AND 120),
  rate        TEXT NOT NULL CHECK ((rate = '0' OR ((rate GLOB '[1-9]*' OR rate GLOB '0.[0-9]*') AND rate NOT GLOB '*[^0-9.]*' AND rate NOT GLOB '*.*.*' AND rate NOT GLOB '*.' AND rate NOT GLOB '*.*0' AND (instr(rate, '.') = 0 OR length(rate) - instr(rate, '.') <= 8) AND (CASE WHEN instr(rate, '.') = 0 THEN length(rate) ELSE instr(rate, '.') - 1 END) <= 12))),                 -- نسبة مئوية (14 = 14%)
  account_id  INTEGER REFERENCES accounts (id),                        -- ضريبة المخرجات المستحقة (التزام)
  description TEXT CHECK (description IS NULL OR length(description) <= 500),
  is_active   INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  is_usable   INTEGER NOT NULL DEFAULT 1 CHECK (is_usable IN (0, 1)),
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  CHECK (rate = '0' OR account_id IS NOT NULL)
) STRICT;

-- ── الإعدادات والربط المحاسبي (صف واحد؛ لا حسابات افتراضية) ──
CREATE TABLE sal_settings (
  id                            INTEGER PRIMARY KEY CHECK (id = 1),
  ar_account_id                 INTEGER REFERENCES accounts (id),   -- العملاء (حساب المراقبة) الافتراضي
  sales_account_id              INTEGER REFERENCES accounts (id),   -- إيرادات المبيعات
  returns_account_id            INTEGER REFERENCES accounts (id),   -- مردودات المبيعات
  discount_account_id           INTEGER REFERENCES accounts (id),   -- الخصم المسموح به
  gdni_account_id               INTEGER REFERENCES accounts (id),   -- بضاعة مسلّمة غير مفوترة (وسيط التسليم)
  fx_gain_account_id            INTEGER REFERENCES accounts (id),
  fx_loss_account_id            INTEGER REFERENCES accounts (id),
  default_tax_code_id           INTEGER REFERENCES sal_tax_codes (id),
  rate_type                     TEXT NOT NULL DEFAULT 'average' CHECK (rate_type IN ('buy', 'sell', 'average')),
  quotation_approval            INTEGER NOT NULL DEFAULT 1 CHECK (quotation_approval IN (0, 1)),
  order_approval                INTEGER NOT NULL DEFAULT 1 CHECK (order_approval IN (0, 1)),
  invoice_approval              INTEGER NOT NULL DEFAULT 0 CHECK (invoice_approval IN (0, 1)),
  return_approval               INTEGER NOT NULL DEFAULT 0 CHECK (return_approval IN (0, 1)),
  approver_must_differ          INTEGER NOT NULL DEFAULT 0 CHECK (approver_must_differ IN (0, 1)),
  allow_direct_invoices         INTEGER NOT NULL DEFAULT 1 CHECK (allow_direct_invoices IN (0, 1)),          -- فاتورة دون أمر بيع
  allow_invoice_issue           INTEGER NOT NULL DEFAULT 1 CHECK (allow_invoice_issue IN (0, 1)),            -- الفاتورة تصرف المخزون بنفسها (دون مستند تسليم)
  allow_invoice_before_delivery INTEGER NOT NULL DEFAULT 0 CHECK (allow_invoice_before_delivery IN (0, 1)),  -- فاتورة ثم تسليم لاحق
  allow_direct_deliveries       INTEGER NOT NULL DEFAULT 0 CHECK (allow_direct_deliveries IN (0, 1)),        -- تسليم دون أمر بيع
  allow_cash_sales              INTEGER NOT NULL DEFAULT 1 CHECK (allow_cash_sales IN (0, 1)),
  allow_credit_sales            INTEGER NOT NULL DEFAULT 1 CHECK (allow_credit_sales IN (0, 1)),
  credit_policy                 TEXT NOT NULL DEFAULT 'block' CHECK (credit_policy IN ('none', 'warn', 'block')),
  over_delivery_pct             TEXT NOT NULL DEFAULT '0' CHECK ((over_delivery_pct = '0' OR ((over_delivery_pct GLOB '[1-9]*' OR over_delivery_pct GLOB '0.[0-9]*') AND over_delivery_pct NOT GLOB '*[^0-9.]*' AND over_delivery_pct NOT GLOB '*.*.*' AND over_delivery_pct NOT GLOB '*.' AND over_delivery_pct NOT GLOB '*.*0' AND (instr(over_delivery_pct, '.') = 0 OR length(over_delivery_pct) - instr(over_delivery_pct, '.') <= 8) AND (CASE WHEN instr(over_delivery_pct, '.') = 0 THEN length(over_delivery_pct) ELSE instr(over_delivery_pct, '.') - 1 END) <= 12))),
  due_basis                     TEXT NOT NULL DEFAULT 'invoice_date' CHECK (due_basis IN ('invoice_date', 'end_of_month')),
  default_credit_days           INTEGER NOT NULL DEFAULT 0 CHECK (default_credit_days BETWEEN 0 AND 3650),
  quotation_validity_days       INTEGER NOT NULL DEFAULT 15 CHECK (quotation_validity_days BETWEEN 1 AND 365),
  price_deviation_pct           TEXT NOT NULL DEFAULT '25' CHECK ((price_deviation_pct = '0' OR ((price_deviation_pct GLOB '[1-9]*' OR price_deviation_pct GLOB '0.[0-9]*') AND price_deviation_pct NOT GLOB '*[^0-9.]*' AND price_deviation_pct NOT GLOB '*.*.*' AND price_deviation_pct NOT GLOB '*.' AND price_deviation_pct NOT GLOB '*.*0' AND (instr(price_deviation_pct, '.') = 0 OR length(price_deviation_pct) - instr(price_deviation_pct, '.') <= 8) AND (CASE WHEN instr(price_deviation_pct, '.') = 0 THEN length(price_deviation_pct) ELSE instr(price_deviation_pct, '.') - 1 END) <= 12))),
  customer_code_mode            TEXT NOT NULL DEFAULT 'manual' CHECK (customer_code_mode IN ('manual', 'auto')),
  customer_code_prefix          TEXT NOT NULL DEFAULT 'C' CHECK (length(customer_code_prefix) BETWEEN 1 AND 6 AND customer_code_prefix = upper(customer_code_prefix) AND customer_code_prefix NOT GLOB '*[^A-Z0-9-]*'),
  duplicate_tax_policy          TEXT NOT NULL DEFAULT 'block' CHECK (duplicate_tax_policy IN ('block', 'warn')),
  aging_buckets                 TEXT NOT NULL DEFAULT '30,60,90,120' CHECK (length(aging_buckets) BETWEEN 1 AND 60 AND aging_buckets NOT GLOB '*[^0-9,]*'),
  due_soon_days                 INTEGER NOT NULL DEFAULT 7 CHECK (due_soon_days BETWEEN 1 AND 365),
  print_show_tax_number         INTEGER NOT NULL DEFAULT 1 CHECK (print_show_tax_number IN (0, 1)),
  print_terms                   TEXT CHECK (print_terms IS NULL OR length(print_terms) <= 1000),
  print_footer                  TEXT CHECK (print_footer IS NULL OR length(print_footer) <= 500),
  updated_at                    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
) STRICT;
INSERT INTO sal_settings (id) VALUES (1);
CREATE TRIGGER sal_settings_no_delete BEFORE DELETE ON sal_settings BEGIN SELECT RAISE(ABORT, 'sales settings row is fixed'); END;

-- ── دليل العملاء (منفصل عن الموردين) ──
CREATE TABLE sal_customers (
  id                  INTEGER PRIMARY KEY,
  code                TEXT NOT NULL UNIQUE CHECK (length(code) BETWEEN 1 AND 30 AND code = upper(code)),
  name_ar             TEXT NOT NULL CHECK (length(name_ar) BETWEEN 1 AND 200),
  name_en             TEXT NOT NULL CHECK (length(name_en) BETWEEN 1 AND 200),
  customer_type       TEXT NOT NULL CHECK (customer_type IN ('company', 'individual', 'other')),
  tax_number          TEXT CHECK (tax_number IS NULL OR length(tax_number) BETWEEN 2 AND 40),
  registration_no     TEXT CHECK (registration_no IS NULL OR length(registration_no) <= 40),
  phone               TEXT CHECK (phone IS NULL OR (length(phone) BETWEEN 3 AND 40 AND phone NOT GLOB '*[^0-9+() -]*')),
  email               TEXT CHECK (email IS NULL OR (length(email) BETWEEN 3 AND 120 AND email LIKE '%_@_%')),
  contact_person      TEXT CHECK (contact_person IS NULL OR length(contact_person) <= 120),
  address             TEXT CHECK (address IS NULL OR length(address) <= 300),
  city                TEXT CHECK (city IS NULL OR length(city) <= 80),
  governorate         TEXT CHECK (governorate IS NULL OR length(governorate) <= 80),
  country             TEXT CHECK (country IS NULL OR length(country) <= 80),
  branch_id           INTEGER REFERENCES branches (id),              -- NULL = لكل الفروع
  currency_id         INTEGER NOT NULL REFERENCES currencies (id),
  payment_term_id     INTEGER REFERENCES payment_terms (id),
  payment_method_id   INTEGER REFERENCES payment_methods (id),
  credit_days         INTEGER CHECK (credit_days IS NULL OR credit_days BETWEEN 0 AND 3650),
  credit_limit        TEXT CHECK (credit_limit IS NULL OR (credit_limit = '0' OR ((credit_limit GLOB '[1-9]*' OR credit_limit GLOB '0.[0-9]*') AND credit_limit NOT GLOB '*[^0-9.]*' AND credit_limit NOT GLOB '*.*.*' AND credit_limit NOT GLOB '*.' AND credit_limit NOT GLOB '*.*0' AND (instr(credit_limit, '.') = 0 OR length(credit_limit) - instr(credit_limit, '.') <= 8) AND (CASE WHEN instr(credit_limit, '.') = 0 THEN length(credit_limit) ELSE instr(credit_limit, '.') - 1 END) <= 20))),   -- بالعملة الأساسية؛ NULL = بلا حد
  ar_account_id       INTEGER REFERENCES accounts (id),              -- NULL = من الإعدادات
  sales_account_id    INTEGER REFERENCES accounts (id),
  returns_account_id  INTEGER REFERENCES accounts (id),
  discount_account_id INTEGER REFERENCES accounts (id),
  tax_code_id         INTEGER REFERENCES sal_tax_codes (id),
  cost_center_id      INTEGER REFERENCES cost_centers (id),
  notes               TEXT CHECK (notes IS NULL OR length(notes) <= 1000),
  is_active           INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  created_at          TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at          TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
) STRICT;
CREATE INDEX sal_customers_tax ON sal_customers (tax_number);
CREATE INDEX sal_customers_phone ON sal_customers (phone);
CREATE INDEX sal_customers_branch ON sal_customers (branch_id);

-- ── عروض الأسعار ──
CREATE TABLE sal_quotations (
  id              INTEGER PRIMARY KEY,
  number          TEXT UNIQUE CHECK (number IS NULL OR length(number) BETWEEN 3 AND 80),
  series_id       INTEGER REFERENCES document_series (id),
  fiscal_year_id  INTEGER REFERENCES fiscal_years (id),
  branch_id       INTEGER NOT NULL REFERENCES branches (id),
  customer_id     INTEGER NOT NULL REFERENCES sal_customers (id),
  quote_date      TEXT NOT NULL CHECK (date(quote_date) IS quote_date),
  valid_until     TEXT CHECK (valid_until IS NULL OR (date(valid_until) IS valid_until AND valid_until >= quote_date)),
  currency_id     INTEGER NOT NULL REFERENCES currencies (id),
  rate            TEXT NOT NULL CHECK (rate <> '0' AND (rate = '0' OR ((rate GLOB '[1-9]*' OR rate GLOB '0.[0-9]*') AND rate NOT GLOB '*[^0-9.]*' AND rate NOT GLOB '*.*.*' AND rate NOT GLOB '*.' AND rate NOT GLOB '*.*0' AND (instr(rate, '.') = 0 OR length(rate) - instr(rate, '.') <= 12) AND (CASE WHEN instr(rate, '.') = 0 THEN length(rate) ELSE instr(rate, '.') - 1 END) <= 12))),
  rate_id         INTEGER REFERENCES exchange_rates (id),
  rate_source     TEXT NOT NULL CHECK (rate_source IN ('base', 'table', 'manual')),
  rate_reason     TEXT CHECK (rate_reason IS NULL OR length(rate_reason) BETWEEN 3 AND 300),
  payment_term_id INTEGER REFERENCES payment_terms (id),
  terms_snapshot  TEXT CHECK (terms_snapshot IS NULL OR json_valid(terms_snapshot)),
  header_discount TEXT NOT NULL DEFAULT '0' CHECK ((header_discount = '0' OR ((header_discount GLOB '[1-9]*' OR header_discount GLOB '0.[0-9]*') AND header_discount NOT GLOB '*[^0-9.]*' AND header_discount NOT GLOB '*.*.*' AND header_discount NOT GLOB '*.' AND header_discount NOT GLOB '*.*0' AND (instr(header_discount, '.') = 0 OR length(header_discount) - instr(header_discount, '.') <= 8) AND (CASE WHEN instr(header_discount, '.') = 0 THEN length(header_discount) ELSE instr(header_discount, '.') - 1 END) <= 20))),
  gross           TEXT NOT NULL DEFAULT '0' CHECK ((gross = '0' OR ((gross GLOB '[1-9]*' OR gross GLOB '0.[0-9]*') AND gross NOT GLOB '*[^0-9.]*' AND gross NOT GLOB '*.*.*' AND gross NOT GLOB '*.' AND gross NOT GLOB '*.*0' AND (instr(gross, '.') = 0 OR length(gross) - instr(gross, '.') <= 8) AND (CASE WHEN instr(gross, '.') = 0 THEN length(gross) ELSE instr(gross, '.') - 1 END) <= 20))),
  discount        TEXT NOT NULL DEFAULT '0' CHECK ((discount = '0' OR ((discount GLOB '[1-9]*' OR discount GLOB '0.[0-9]*') AND discount NOT GLOB '*[^0-9.]*' AND discount NOT GLOB '*.*.*' AND discount NOT GLOB '*.' AND discount NOT GLOB '*.*0' AND (instr(discount, '.') = 0 OR length(discount) - instr(discount, '.') <= 8) AND (CASE WHEN instr(discount, '.') = 0 THEN length(discount) ELSE instr(discount, '.') - 1 END) <= 20))),
  net             TEXT NOT NULL DEFAULT '0' CHECK ((net = '0' OR ((net GLOB '[1-9]*' OR net GLOB '0.[0-9]*') AND net NOT GLOB '*[^0-9.]*' AND net NOT GLOB '*.*.*' AND net NOT GLOB '*.' AND net NOT GLOB '*.*0' AND (instr(net, '.') = 0 OR length(net) - instr(net, '.') <= 8) AND (CASE WHEN instr(net, '.') = 0 THEN length(net) ELSE instr(net, '.') - 1 END) <= 20))),
  tax             TEXT NOT NULL DEFAULT '0' CHECK ((tax = '0' OR ((tax GLOB '[1-9]*' OR tax GLOB '0.[0-9]*') AND tax NOT GLOB '*[^0-9.]*' AND tax NOT GLOB '*.*.*' AND tax NOT GLOB '*.' AND tax NOT GLOB '*.*0' AND (instr(tax, '.') = 0 OR length(tax) - instr(tax, '.') <= 8) AND (CASE WHEN instr(tax, '.') = 0 THEN length(tax) ELSE instr(tax, '.') - 1 END) <= 20))),
  total           TEXT NOT NULL DEFAULT '0' CHECK ((total = '0' OR ((total GLOB '[1-9]*' OR total GLOB '0.[0-9]*') AND total NOT GLOB '*[^0-9.]*' AND total NOT GLOB '*.*.*' AND total NOT GLOB '*.' AND total NOT GLOB '*.*0' AND (instr(total, '.') = 0 OR length(total) - instr(total, '.') <= 8) AND (CASE WHEN instr(total, '.') = 0 THEN length(total) ELSE instr(total, '.') - 1 END) <= 20))),
  status          TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'approved', 'sent', 'accepted', 'rejected', 'expired', 'converted', 'cancelled')),
  status_reason   TEXT CHECK (status_reason IS NULL OR length(status_reason) BETWEEN 3 AND 500),
  customer_ref    TEXT CHECK (customer_ref IS NULL OR length(customer_ref) <= 60),
  notes           TEXT CHECK (notes IS NULL OR length(notes) <= 1000),
  order_id        INTEGER UNIQUE REFERENCES sal_orders (id),            -- التحويل إلى أمر بيع مرة واحدة فقط
  created_by      INTEGER NOT NULL, created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_by      INTEGER, updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  approved_by     INTEGER, approved_at TEXT, sent_at TEXT, decided_by INTEGER, decided_at TEXT,
  CHECK (status = 'draft' OR status = 'cancelled' OR number IS NOT NULL),
  CHECK ((status = 'converted') = (order_id IS NOT NULL))
) STRICT;
CREATE INDEX sal_quotations_customer ON sal_quotations (customer_id, status);
CREATE INDEX sal_quotations_date ON sal_quotations (quote_date);
CREATE TRIGGER sal_quotations_no_delete BEFORE DELETE ON sal_quotations BEGIN SELECT RAISE(ABORT, 'quotations are kept; cancel instead'); END;
-- بعد الاعتماد: لا تغيير في القيم أو العميل أو العملة (الحالة والمرجع فقط)؛ والحالات النهائية ثابتة
CREATE TRIGGER sal_quotations_frozen BEFORE UPDATE ON sal_quotations WHEN OLD.status <> 'draft'
  AND (NEW.customer_id <> OLD.customer_id OR NEW.branch_id <> OLD.branch_id OR NEW.currency_id <> OLD.currency_id OR NEW.rate <> OLD.rate OR NEW.total <> OLD.total
    OR NEW.net <> OLD.net OR NEW.tax <> OLD.tax OR NEW.quote_date <> OLD.quote_date OR NEW.number IS NOT OLD.number OR NEW.header_discount <> OLD.header_discount
    OR OLD.status IN ('converted', 'cancelled', 'rejected'))
BEGIN SELECT RAISE(ABORT, 'approved quotations are immutable'); END;

CREATE TABLE sal_quotation_lines (
  id              INTEGER PRIMARY KEY,
  quotation_id    INTEGER NOT NULL REFERENCES sal_quotations (id),
  line_no         INTEGER NOT NULL CHECK (line_no >= 1),
  item_id         INTEGER REFERENCES inv_items (id),
  description     TEXT CHECK (description IS NULL OR length(description) <= 300),
  unit_id         INTEGER REFERENCES units (id),
  factor          TEXT NOT NULL DEFAULT '1' CHECK (factor <> '0' AND (factor = '0' OR ((factor GLOB '[1-9]*' OR factor GLOB '0.[0-9]*') AND factor NOT GLOB '*[^0-9.]*' AND factor NOT GLOB '*.*.*' AND factor NOT GLOB '*.' AND factor NOT GLOB '*.*0' AND (instr(factor, '.') = 0 OR length(factor) - instr(factor, '.') <= 8) AND (CASE WHEN instr(factor, '.') = 0 THEN length(factor) ELSE instr(factor, '.') - 1 END) <= 20))),
  qty             TEXT NOT NULL CHECK (qty <> '0' AND (qty = '0' OR ((qty GLOB '[1-9]*' OR qty GLOB '0.[0-9]*') AND qty NOT GLOB '*[^0-9.]*' AND qty NOT GLOB '*.*.*' AND qty NOT GLOB '*.' AND qty NOT GLOB '*.*0' AND (instr(qty, '.') = 0 OR length(qty) - instr(qty, '.') <= 8) AND (CASE WHEN instr(qty, '.') = 0 THEN length(qty) ELSE instr(qty, '.') - 1 END) <= 20))),
  base_qty        TEXT NOT NULL CHECK ((base_qty = '0' OR ((base_qty GLOB '[1-9]*' OR base_qty GLOB '0.[0-9]*') AND base_qty NOT GLOB '*[^0-9.]*' AND base_qty NOT GLOB '*.*.*' AND base_qty NOT GLOB '*.' AND base_qty NOT GLOB '*.*0' AND (instr(base_qty, '.') = 0 OR length(base_qty) - instr(base_qty, '.') <= 8) AND (CASE WHEN instr(base_qty, '.') = 0 THEN length(base_qty) ELSE instr(base_qty, '.') - 1 END) <= 20))),
  unit_price      TEXT NOT NULL CHECK ((unit_price = '0' OR ((unit_price GLOB '[1-9]*' OR unit_price GLOB '0.[0-9]*') AND unit_price NOT GLOB '*[^0-9.]*' AND unit_price NOT GLOB '*.*.*' AND unit_price NOT GLOB '*.' AND unit_price NOT GLOB '*.*0' AND (instr(unit_price, '.') = 0 OR length(unit_price) - instr(unit_price, '.') <= 10) AND (CASE WHEN instr(unit_price, '.') = 0 THEN length(unit_price) ELSE instr(unit_price, '.') - 1 END) <= 20))),
  discount_pct    TEXT NOT NULL DEFAULT '0' CHECK ((discount_pct = '0' OR ((discount_pct GLOB '[1-9]*' OR discount_pct GLOB '0.[0-9]*') AND discount_pct NOT GLOB '*[^0-9.]*' AND discount_pct NOT GLOB '*.*.*' AND discount_pct NOT GLOB '*.' AND discount_pct NOT GLOB '*.*0' AND (instr(discount_pct, '.') = 0 OR length(discount_pct) - instr(discount_pct, '.') <= 8) AND (CASE WHEN instr(discount_pct, '.') = 0 THEN length(discount_pct) ELSE instr(discount_pct, '.') - 1 END) <= 12))),
  discount        TEXT NOT NULL DEFAULT '0' CHECK ((discount = '0' OR ((discount GLOB '[1-9]*' OR discount GLOB '0.[0-9]*') AND discount NOT GLOB '*[^0-9.]*' AND discount NOT GLOB '*.*.*' AND discount NOT GLOB '*.' AND discount NOT GLOB '*.*0' AND (instr(discount, '.') = 0 OR length(discount) - instr(discount, '.') <= 8) AND (CASE WHEN instr(discount, '.') = 0 THEN length(discount) ELSE instr(discount, '.') - 1 END) <= 20))),
  header_discount TEXT NOT NULL DEFAULT '0' CHECK ((header_discount = '0' OR ((header_discount GLOB '[1-9]*' OR header_discount GLOB '0.[0-9]*') AND header_discount NOT GLOB '*[^0-9.]*' AND header_discount NOT GLOB '*.*.*' AND header_discount NOT GLOB '*.' AND header_discount NOT GLOB '*.*0' AND (instr(header_discount, '.') = 0 OR length(header_discount) - instr(header_discount, '.') <= 8) AND (CASE WHEN instr(header_discount, '.') = 0 THEN length(header_discount) ELSE instr(header_discount, '.') - 1 END) <= 20))),
  gross           TEXT NOT NULL CHECK ((gross = '0' OR ((gross GLOB '[1-9]*' OR gross GLOB '0.[0-9]*') AND gross NOT GLOB '*[^0-9.]*' AND gross NOT GLOB '*.*.*' AND gross NOT GLOB '*.' AND gross NOT GLOB '*.*0' AND (instr(gross, '.') = 0 OR length(gross) - instr(gross, '.') <= 8) AND (CASE WHEN instr(gross, '.') = 0 THEN length(gross) ELSE instr(gross, '.') - 1 END) <= 20))),
  net             TEXT NOT NULL CHECK ((net = '0' OR ((net GLOB '[1-9]*' OR net GLOB '0.[0-9]*') AND net NOT GLOB '*[^0-9.]*' AND net NOT GLOB '*.*.*' AND net NOT GLOB '*.' AND net NOT GLOB '*.*0' AND (instr(net, '.') = 0 OR length(net) - instr(net, '.') <= 8) AND (CASE WHEN instr(net, '.') = 0 THEN length(net) ELSE instr(net, '.') - 1 END) <= 20))),
  tax_code_id     INTEGER REFERENCES sal_tax_codes (id),
  tax_rate        TEXT NOT NULL DEFAULT '0' CHECK ((tax_rate = '0' OR ((tax_rate GLOB '[1-9]*' OR tax_rate GLOB '0.[0-9]*') AND tax_rate NOT GLOB '*[^0-9.]*' AND tax_rate NOT GLOB '*.*.*' AND tax_rate NOT GLOB '*.' AND tax_rate NOT GLOB '*.*0' AND (instr(tax_rate, '.') = 0 OR length(tax_rate) - instr(tax_rate, '.') <= 8) AND (CASE WHEN instr(tax_rate, '.') = 0 THEN length(tax_rate) ELSE instr(tax_rate, '.') - 1 END) <= 12))),
  tax             TEXT NOT NULL DEFAULT '0' CHECK ((tax = '0' OR ((tax GLOB '[1-9]*' OR tax GLOB '0.[0-9]*') AND tax NOT GLOB '*[^0-9.]*' AND tax NOT GLOB '*.*.*' AND tax NOT GLOB '*.' AND tax NOT GLOB '*.*0' AND (instr(tax, '.') = 0 OR length(tax) - instr(tax, '.') <= 8) AND (CASE WHEN instr(tax, '.') = 0 THEN length(tax) ELSE instr(tax, '.') - 1 END) <= 20))),
  total           TEXT NOT NULL CHECK ((total = '0' OR ((total GLOB '[1-9]*' OR total GLOB '0.[0-9]*') AND total NOT GLOB '*[^0-9.]*' AND total NOT GLOB '*.*.*' AND total NOT GLOB '*.' AND total NOT GLOB '*.*0' AND (instr(total, '.') = 0 OR length(total) - instr(total, '.') <= 8) AND (CASE WHEN instr(total, '.') = 0 THEN length(total) ELSE instr(total, '.') - 1 END) <= 20))),
  notes           TEXT CHECK (notes IS NULL OR length(notes) <= 300),
  UNIQUE (quotation_id, line_no),
  CHECK (item_id IS NOT NULL OR description IS NOT NULL)
) STRICT;
CREATE INDEX sal_quotation_lines_q ON sal_quotation_lines (quotation_id);
CREATE TRIGGER sal_quotation_lines_ins BEFORE INSERT ON sal_quotation_lines WHEN (SELECT status FROM sal_quotations WHERE id = NEW.quotation_id) IS NOT 'draft'
BEGIN SELECT RAISE(ABORT, 'quotation lines change in draft only'); END;
CREATE TRIGGER sal_quotation_lines_upd BEFORE UPDATE ON sal_quotation_lines WHEN (SELECT status FROM sal_quotations WHERE id = OLD.quotation_id) IS NOT 'draft'
BEGIN SELECT RAISE(ABORT, 'quotation lines change in draft only'); END;
CREATE TRIGGER sal_quotation_lines_del BEFORE DELETE ON sal_quotation_lines WHEN (SELECT status FROM sal_quotations WHERE id = OLD.quotation_id) IS NOT 'draft'
BEGIN SELECT RAISE(ABORT, 'quotation lines change in draft only'); END;

-- ── أوامر البيع (لا قيد ولا حركة مخزون) ──
CREATE TABLE sal_orders (
  id               INTEGER PRIMARY KEY,
  number           TEXT UNIQUE CHECK (number IS NULL OR length(number) BETWEEN 3 AND 80),
  series_id        INTEGER REFERENCES document_series (id),
  fiscal_year_id   INTEGER REFERENCES fiscal_years (id),
  branch_id        INTEGER NOT NULL REFERENCES branches (id),
  customer_id      INTEGER NOT NULL REFERENCES sal_customers (id),
  quotation_id     INTEGER UNIQUE REFERENCES sal_quotations (id),
  order_date       TEXT NOT NULL CHECK (date(order_date) IS order_date),
  expected_date    TEXT CHECK (expected_date IS NULL OR date(expected_date) IS expected_date),
  warehouse_id     INTEGER REFERENCES inv_warehouses (id),
  currency_id      INTEGER NOT NULL REFERENCES currencies (id),
  rate             TEXT NOT NULL CHECK (rate <> '0' AND (rate = '0' OR ((rate GLOB '[1-9]*' OR rate GLOB '0.[0-9]*') AND rate NOT GLOB '*[^0-9.]*' AND rate NOT GLOB '*.*.*' AND rate NOT GLOB '*.' AND rate NOT GLOB '*.*0' AND (instr(rate, '.') = 0 OR length(rate) - instr(rate, '.') <= 12) AND (CASE WHEN instr(rate, '.') = 0 THEN length(rate) ELSE instr(rate, '.') - 1 END) <= 12))),
  rate_id          INTEGER REFERENCES exchange_rates (id),
  rate_source      TEXT NOT NULL CHECK (rate_source IN ('base', 'table', 'manual')),
  rate_reason      TEXT CHECK (rate_reason IS NULL OR length(rate_reason) BETWEEN 3 AND 300),
  payment_term_id  INTEGER REFERENCES payment_terms (id),
  terms_snapshot   TEXT CHECK (terms_snapshot IS NULL OR json_valid(terms_snapshot)),
  header_discount  TEXT NOT NULL DEFAULT '0' CHECK ((header_discount = '0' OR ((header_discount GLOB '[1-9]*' OR header_discount GLOB '0.[0-9]*') AND header_discount NOT GLOB '*[^0-9.]*' AND header_discount NOT GLOB '*.*.*' AND header_discount NOT GLOB '*.' AND header_discount NOT GLOB '*.*0' AND (instr(header_discount, '.') = 0 OR length(header_discount) - instr(header_discount, '.') <= 8) AND (CASE WHEN instr(header_discount, '.') = 0 THEN length(header_discount) ELSE instr(header_discount, '.') - 1 END) <= 20))),
  gross            TEXT NOT NULL DEFAULT '0' CHECK ((gross = '0' OR ((gross GLOB '[1-9]*' OR gross GLOB '0.[0-9]*') AND gross NOT GLOB '*[^0-9.]*' AND gross NOT GLOB '*.*.*' AND gross NOT GLOB '*.' AND gross NOT GLOB '*.*0' AND (instr(gross, '.') = 0 OR length(gross) - instr(gross, '.') <= 8) AND (CASE WHEN instr(gross, '.') = 0 THEN length(gross) ELSE instr(gross, '.') - 1 END) <= 20))),
  discount         TEXT NOT NULL DEFAULT '0' CHECK ((discount = '0' OR ((discount GLOB '[1-9]*' OR discount GLOB '0.[0-9]*') AND discount NOT GLOB '*[^0-9.]*' AND discount NOT GLOB '*.*.*' AND discount NOT GLOB '*.' AND discount NOT GLOB '*.*0' AND (instr(discount, '.') = 0 OR length(discount) - instr(discount, '.') <= 8) AND (CASE WHEN instr(discount, '.') = 0 THEN length(discount) ELSE instr(discount, '.') - 1 END) <= 20))),
  net              TEXT NOT NULL DEFAULT '0' CHECK ((net = '0' OR ((net GLOB '[1-9]*' OR net GLOB '0.[0-9]*') AND net NOT GLOB '*[^0-9.]*' AND net NOT GLOB '*.*.*' AND net NOT GLOB '*.' AND net NOT GLOB '*.*0' AND (instr(net, '.') = 0 OR length(net) - instr(net, '.') <= 8) AND (CASE WHEN instr(net, '.') = 0 THEN length(net) ELSE instr(net, '.') - 1 END) <= 20))),
  tax              TEXT NOT NULL DEFAULT '0' CHECK ((tax = '0' OR ((tax GLOB '[1-9]*' OR tax GLOB '0.[0-9]*') AND tax NOT GLOB '*[^0-9.]*' AND tax NOT GLOB '*.*.*' AND tax NOT GLOB '*.' AND tax NOT GLOB '*.*0' AND (instr(tax, '.') = 0 OR length(tax) - instr(tax, '.') <= 8) AND (CASE WHEN instr(tax, '.') = 0 THEN length(tax) ELSE instr(tax, '.') - 1 END) <= 20))),
  total            TEXT NOT NULL DEFAULT '0' CHECK ((total = '0' OR ((total GLOB '[1-9]*' OR total GLOB '0.[0-9]*') AND total NOT GLOB '*[^0-9.]*' AND total NOT GLOB '*.*.*' AND total NOT GLOB '*.' AND total NOT GLOB '*.*0' AND (instr(total, '.') = 0 OR length(total) - instr(total, '.') <= 8) AND (CASE WHEN instr(total, '.') = 0 THEN length(total) ELSE instr(total, '.') - 1 END) <= 20))),
  total_base       TEXT NOT NULL DEFAULT '0' CHECK ((total_base = '0' OR ((total_base GLOB '[1-9]*' OR total_base GLOB '0.[0-9]*') AND total_base NOT GLOB '*[^0-9.]*' AND total_base NOT GLOB '*.*.*' AND total_base NOT GLOB '*.' AND total_base NOT GLOB '*.*0' AND (instr(total_base, '.') = 0 OR length(total_base) - instr(total_base, '.') <= 8) AND (CASE WHEN instr(total_base, '.') = 0 THEN length(total_base) ELSE instr(total_base, '.') - 1 END) <= 20))),
  status           TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'approved', 'in_progress', 'partial', 'completed', 'closed', 'cancelled')),
  status_reason    TEXT CHECK (status_reason IS NULL OR length(status_reason) BETWEEN 3 AND 500),
  credit_reason    TEXT CHECK (credit_reason IS NULL OR length(credit_reason) BETWEEN 3 AND 500),
  customer_ref     TEXT CHECK (customer_ref IS NULL OR length(customer_ref) <= 60),
  delivery_address TEXT CHECK (delivery_address IS NULL OR length(delivery_address) <= 300),
  notes            TEXT CHECK (notes IS NULL OR length(notes) <= 1000),
  created_by       INTEGER NOT NULL, created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_by       INTEGER, updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  approved_by      INTEGER, approved_at TEXT, closed_by INTEGER, closed_at TEXT,
  CHECK (status IN ('draft', 'cancelled') OR number IS NOT NULL)
) STRICT;
CREATE INDEX sal_orders_customer ON sal_orders (customer_id, status);
CREATE INDEX sal_orders_status ON sal_orders (status, order_date);
CREATE INDEX sal_orders_branch ON sal_orders (branch_id);
CREATE TRIGGER sal_orders_no_delete BEFORE DELETE ON sal_orders BEGIN SELECT RAISE(ABORT, 'sales orders are kept; cancel instead'); END;
CREATE TRIGGER sal_orders_frozen BEFORE UPDATE ON sal_orders WHEN OLD.status <> 'draft'
  AND (NEW.customer_id <> OLD.customer_id OR NEW.branch_id <> OLD.branch_id OR NEW.currency_id <> OLD.currency_id OR NEW.rate <> OLD.rate OR NEW.total <> OLD.total
    OR NEW.net <> OLD.net OR NEW.tax <> OLD.tax OR NEW.order_date <> OLD.order_date OR NEW.number IS NOT OLD.number OR NEW.header_discount <> OLD.header_discount
    OR OLD.status IN ('closed', 'cancelled'))
BEGIN SELECT RAISE(ABORT, 'approved sales orders are immutable'); END;

CREATE TABLE sal_order_lines (
  id                 INTEGER PRIMARY KEY,
  order_id           INTEGER NOT NULL REFERENCES sal_orders (id),
  line_no            INTEGER NOT NULL CHECK (line_no >= 1),
  quotation_line_id  INTEGER REFERENCES sal_quotation_lines (id),
  item_id            INTEGER REFERENCES inv_items (id),
  description        TEXT CHECK (description IS NULL OR length(description) <= 300),
  unit_id            INTEGER REFERENCES units (id),
  factor             TEXT NOT NULL DEFAULT '1' CHECK (factor <> '0' AND (factor = '0' OR ((factor GLOB '[1-9]*' OR factor GLOB '0.[0-9]*') AND factor NOT GLOB '*[^0-9.]*' AND factor NOT GLOB '*.*.*' AND factor NOT GLOB '*.' AND factor NOT GLOB '*.*0' AND (instr(factor, '.') = 0 OR length(factor) - instr(factor, '.') <= 8) AND (CASE WHEN instr(factor, '.') = 0 THEN length(factor) ELSE instr(factor, '.') - 1 END) <= 20))),
  qty                TEXT NOT NULL CHECK (qty <> '0' AND (qty = '0' OR ((qty GLOB '[1-9]*' OR qty GLOB '0.[0-9]*') AND qty NOT GLOB '*[^0-9.]*' AND qty NOT GLOB '*.*.*' AND qty NOT GLOB '*.' AND qty NOT GLOB '*.*0' AND (instr(qty, '.') = 0 OR length(qty) - instr(qty, '.') <= 8) AND (CASE WHEN instr(qty, '.') = 0 THEN length(qty) ELSE instr(qty, '.') - 1 END) <= 20))),
  base_qty           TEXT NOT NULL CHECK ((base_qty = '0' OR ((base_qty GLOB '[1-9]*' OR base_qty GLOB '0.[0-9]*') AND base_qty NOT GLOB '*[^0-9.]*' AND base_qty NOT GLOB '*.*.*' AND base_qty NOT GLOB '*.' AND base_qty NOT GLOB '*.*0' AND (instr(base_qty, '.') = 0 OR length(base_qty) - instr(base_qty, '.') <= 8) AND (CASE WHEN instr(base_qty, '.') = 0 THEN length(base_qty) ELSE instr(base_qty, '.') - 1 END) <= 20))),
  unit_price         TEXT NOT NULL CHECK ((unit_price = '0' OR ((unit_price GLOB '[1-9]*' OR unit_price GLOB '0.[0-9]*') AND unit_price NOT GLOB '*[^0-9.]*' AND unit_price NOT GLOB '*.*.*' AND unit_price NOT GLOB '*.' AND unit_price NOT GLOB '*.*0' AND (instr(unit_price, '.') = 0 OR length(unit_price) - instr(unit_price, '.') <= 10) AND (CASE WHEN instr(unit_price, '.') = 0 THEN length(unit_price) ELSE instr(unit_price, '.') - 1 END) <= 20))),
  discount_pct       TEXT NOT NULL DEFAULT '0' CHECK ((discount_pct = '0' OR ((discount_pct GLOB '[1-9]*' OR discount_pct GLOB '0.[0-9]*') AND discount_pct NOT GLOB '*[^0-9.]*' AND discount_pct NOT GLOB '*.*.*' AND discount_pct NOT GLOB '*.' AND discount_pct NOT GLOB '*.*0' AND (instr(discount_pct, '.') = 0 OR length(discount_pct) - instr(discount_pct, '.') <= 8) AND (CASE WHEN instr(discount_pct, '.') = 0 THEN length(discount_pct) ELSE instr(discount_pct, '.') - 1 END) <= 12))),
  discount           TEXT NOT NULL DEFAULT '0' CHECK ((discount = '0' OR ((discount GLOB '[1-9]*' OR discount GLOB '0.[0-9]*') AND discount NOT GLOB '*[^0-9.]*' AND discount NOT GLOB '*.*.*' AND discount NOT GLOB '*.' AND discount NOT GLOB '*.*0' AND (instr(discount, '.') = 0 OR length(discount) - instr(discount, '.') <= 8) AND (CASE WHEN instr(discount, '.') = 0 THEN length(discount) ELSE instr(discount, '.') - 1 END) <= 20))),
  header_discount    TEXT NOT NULL DEFAULT '0' CHECK ((header_discount = '0' OR ((header_discount GLOB '[1-9]*' OR header_discount GLOB '0.[0-9]*') AND header_discount NOT GLOB '*[^0-9.]*' AND header_discount NOT GLOB '*.*.*' AND header_discount NOT GLOB '*.' AND header_discount NOT GLOB '*.*0' AND (instr(header_discount, '.') = 0 OR length(header_discount) - instr(header_discount, '.') <= 8) AND (CASE WHEN instr(header_discount, '.') = 0 THEN length(header_discount) ELSE instr(header_discount, '.') - 1 END) <= 20))),
  gross              TEXT NOT NULL CHECK ((gross = '0' OR ((gross GLOB '[1-9]*' OR gross GLOB '0.[0-9]*') AND gross NOT GLOB '*[^0-9.]*' AND gross NOT GLOB '*.*.*' AND gross NOT GLOB '*.' AND gross NOT GLOB '*.*0' AND (instr(gross, '.') = 0 OR length(gross) - instr(gross, '.') <= 8) AND (CASE WHEN instr(gross, '.') = 0 THEN length(gross) ELSE instr(gross, '.') - 1 END) <= 20))),
  net                TEXT NOT NULL CHECK ((net = '0' OR ((net GLOB '[1-9]*' OR net GLOB '0.[0-9]*') AND net NOT GLOB '*[^0-9.]*' AND net NOT GLOB '*.*.*' AND net NOT GLOB '*.' AND net NOT GLOB '*.*0' AND (instr(net, '.') = 0 OR length(net) - instr(net, '.') <= 8) AND (CASE WHEN instr(net, '.') = 0 THEN length(net) ELSE instr(net, '.') - 1 END) <= 20))),
  tax_code_id        INTEGER REFERENCES sal_tax_codes (id),
  tax_rate           TEXT NOT NULL DEFAULT '0' CHECK ((tax_rate = '0' OR ((tax_rate GLOB '[1-9]*' OR tax_rate GLOB '0.[0-9]*') AND tax_rate NOT GLOB '*[^0-9.]*' AND tax_rate NOT GLOB '*.*.*' AND tax_rate NOT GLOB '*.' AND tax_rate NOT GLOB '*.*0' AND (instr(tax_rate, '.') = 0 OR length(tax_rate) - instr(tax_rate, '.') <= 8) AND (CASE WHEN instr(tax_rate, '.') = 0 THEN length(tax_rate) ELSE instr(tax_rate, '.') - 1 END) <= 12))),
  tax                TEXT NOT NULL DEFAULT '0' CHECK ((tax = '0' OR ((tax GLOB '[1-9]*' OR tax GLOB '0.[0-9]*') AND tax NOT GLOB '*[^0-9.]*' AND tax NOT GLOB '*.*.*' AND tax NOT GLOB '*.' AND tax NOT GLOB '*.*0' AND (instr(tax, '.') = 0 OR length(tax) - instr(tax, '.') <= 8) AND (CASE WHEN instr(tax, '.') = 0 THEN length(tax) ELSE instr(tax, '.') - 1 END) <= 20))),
  total              TEXT NOT NULL CHECK ((total = '0' OR ((total GLOB '[1-9]*' OR total GLOB '0.[0-9]*') AND total NOT GLOB '*[^0-9.]*' AND total NOT GLOB '*.*.*' AND total NOT GLOB '*.' AND total NOT GLOB '*.*0' AND (instr(total, '.') = 0 OR length(total) - instr(total, '.') <= 8) AND (CASE WHEN instr(total, '.') = 0 THEN length(total) ELSE instr(total, '.') - 1 END) <= 20))),
  account_id         INTEGER REFERENCES accounts (id),
  cost_center_id     INTEGER REFERENCES cost_centers (id),
  notes              TEXT CHECK (notes IS NULL OR length(notes) <= 300),
  UNIQUE (order_id, line_no),
  CHECK (item_id IS NOT NULL OR description IS NOT NULL)
) STRICT;
CREATE INDEX sal_order_lines_order ON sal_order_lines (order_id);
CREATE INDEX sal_order_lines_item ON sal_order_lines (item_id);
CREATE TRIGGER sal_order_lines_ins BEFORE INSERT ON sal_order_lines WHEN (SELECT status FROM sal_orders WHERE id = NEW.order_id) IS NOT 'draft'
BEGIN SELECT RAISE(ABORT, 'order lines change in draft only'); END;
CREATE TRIGGER sal_order_lines_upd BEFORE UPDATE ON sal_order_lines WHEN (SELECT status FROM sal_orders WHERE id = OLD.order_id) IS NOT 'draft'
BEGIN SELECT RAISE(ABORT, 'order lines change in draft only'); END;
CREATE TRIGGER sal_order_lines_del BEFORE DELETE ON sal_order_lines WHEN (SELECT status FROM sal_orders WHERE id = OLD.order_id) IS NOT 'draft'
BEGIN SELECT RAISE(ABORT, 'order lines change in draft only'); END;

-- ── قيود المبيعات: رأس لكل قيد يُرسل إلى services.ledger.post() وسطوره كما أُرسلت ──
CREATE TABLE sal_journals (
  id               INTEGER PRIMARY KEY,
  source_kind      TEXT NOT NULL CHECK (source_kind IN ('invoice', 'credit_note', 'debit_note', 'return', 'settlement', 'reversal')),
  source_id        INTEGER NOT NULL,
  branch_id        INTEGER NOT NULL REFERENCES branches (id),
  entry_date       TEXT NOT NULL CHECK (date(entry_date) IS entry_date),
  description      TEXT NOT NULL CHECK (length(description) BETWEEN 1 AND 300),
  reverses_id      INTEGER UNIQUE REFERENCES sal_journals (id),
  gl_number        TEXT UNIQUE CHECK (gl_number IS NULL OR length(gl_number) BETWEEN 3 AND 80),
  gl_total         TEXT CHECK (gl_total IS NULL OR (gl_total = '0' OR ((gl_total GLOB '[1-9]*' OR gl_total GLOB '0.[0-9]*') AND gl_total NOT GLOB '*[^0-9.]*' AND gl_total NOT GLOB '*.*.*' AND gl_total NOT GLOB '*.' AND gl_total NOT GLOB '*.*0' AND (instr(gl_total, '.') = 0 OR length(gl_total) - instr(gl_total, '.') <= 8) AND (CASE WHEN instr(gl_total, '.') = 0 THEN length(gl_total) ELSE instr(gl_total, '.') - 1 END) <= 20))),
  fiscal_period_id INTEGER REFERENCES fiscal_periods (id),
  created_by       INTEGER NOT NULL,
  created_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  CHECK ((gl_number IS NULL) = (gl_total IS NULL))
) STRICT;
CREATE INDEX sal_journals_source ON sal_journals (source_kind, source_id);
CREATE TRIGGER sal_journals_no_delete BEFORE DELETE ON sal_journals BEGIN SELECT RAISE(ABORT, 'sales journals are immutable'); END;
CREATE TRIGGER sal_journals_update_rules BEFORE UPDATE ON sal_journals
BEGIN
  SELECT RAISE(ABORT, 'sales journals are immutable') WHERE NOT (OLD.gl_number IS NULL AND NEW.gl_number IS NOT NULL
    AND NEW.source_kind = OLD.source_kind AND NEW.source_id = OLD.source_id AND NEW.branch_id = OLD.branch_id AND NEW.entry_date = OLD.entry_date
    AND NEW.reverses_id IS OLD.reverses_id);
END;
CREATE TABLE sal_gl_lines (
  id             INTEGER PRIMARY KEY,
  journal_id     INTEGER NOT NULL REFERENCES sal_journals (id),
  line_no        INTEGER NOT NULL CHECK (line_no >= 1),
  role           TEXT NOT NULL CHECK (role IN ('ar', 'revenue', 'discount', 'returns', 'tax', 'cogs', 'gdni', 'fx', 'opening', 'other')),
  account_id     INTEGER NOT NULL REFERENCES accounts (id),
  cost_center_id INTEGER REFERENCES cost_centers (id),
  currency_id    INTEGER NOT NULL REFERENCES currencies (id),
  rate           TEXT NOT NULL CHECK (rate <> '0' AND (rate = '0' OR ((rate GLOB '[1-9]*' OR rate GLOB '0.[0-9]*') AND rate NOT GLOB '*[^0-9.]*' AND rate NOT GLOB '*.*.*' AND rate NOT GLOB '*.' AND rate NOT GLOB '*.*0' AND (instr(rate, '.') = 0 OR length(rate) - instr(rate, '.') <= 12) AND (CASE WHEN instr(rate, '.') = 0 THEN length(rate) ELSE instr(rate, '.') - 1 END) <= 12))),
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
CREATE INDEX sal_gl_lines_journal ON sal_gl_lines (journal_id);
CREATE TRIGGER sal_gl_lines_insert_rules BEFORE INSERT ON sal_gl_lines
WHEN NOT EXISTS (SELECT 1 FROM sal_journals WHERE id = NEW.journal_id AND gl_number IS NULL)
BEGIN SELECT RAISE(ABORT, 'sales journal lines are written while posting only'); END;
CREATE TRIGGER sal_gl_lines_no_update BEFORE UPDATE ON sal_gl_lines BEGIN SELECT RAISE(ABORT, 'sales journal lines are immutable'); END;
CREATE TRIGGER sal_gl_lines_no_delete BEFORE DELETE ON sal_gl_lines BEGIN SELECT RAISE(ABORT, 'sales journal lines are immutable'); END;

-- ── فواتير المبيعات والإشعارات المدينة والدائنة ──
CREATE TABLE sal_invoices (
  id                  INTEGER PRIMARY KEY,
  kind                TEXT NOT NULL CHECK (kind IN ('invoice', 'credit_note', 'debit_note')),
  is_opening          INTEGER NOT NULL DEFAULT 0 CHECK (is_opening IN (0, 1)),
  number              TEXT UNIQUE CHECK (number IS NULL OR length(number) BETWEEN 3 AND 80),
  series_id           INTEGER REFERENCES document_series (id),
  fiscal_year_id      INTEGER REFERENCES fiscal_years (id),
  fiscal_period_id    INTEGER REFERENCES fiscal_periods (id),
  branch_id           INTEGER NOT NULL REFERENCES branches (id),
  customer_id         INTEGER NOT NULL REFERENCES sal_customers (id),
  order_id            INTEGER REFERENCES sal_orders (id),
  delivery_id         INTEGER REFERENCES sal_deliveries (id),
  related_invoice_id  INTEGER REFERENCES sal_invoices (id),            -- الفاتورة الأصلية للإشعار
  invoice_date        TEXT NOT NULL CHECK (date(invoice_date) IS invoice_date),
  due_date            TEXT CHECK (due_date IS NULL OR date(due_date) IS due_date),
  currency_id         INTEGER NOT NULL REFERENCES currencies (id),
  rate                TEXT NOT NULL CHECK (rate <> '0' AND (rate = '0' OR ((rate GLOB '[1-9]*' OR rate GLOB '0.[0-9]*') AND rate NOT GLOB '*[^0-9.]*' AND rate NOT GLOB '*.*.*' AND rate NOT GLOB '*.' AND rate NOT GLOB '*.*0' AND (instr(rate, '.') = 0 OR length(rate) - instr(rate, '.') <= 12) AND (CASE WHEN instr(rate, '.') = 0 THEN length(rate) ELSE instr(rate, '.') - 1 END) <= 12))),
  rate_id             INTEGER REFERENCES exchange_rates (id),
  rate_source         TEXT NOT NULL CHECK (rate_source IN ('base', 'table', 'manual')),
  rate_reason         TEXT CHECK (rate_reason IS NULL OR length(rate_reason) BETWEEN 3 AND 300),
  payment_term_id     INTEGER REFERENCES payment_terms (id),
  terms_snapshot      TEXT CHECK (terms_snapshot IS NULL OR json_valid(terms_snapshot)),
  sale_type           TEXT NOT NULL DEFAULT 'credit' CHECK (sale_type IN ('credit', 'cash')),
  cash_treasury_id    INTEGER REFERENCES treasuries (id),
  cash_receipt_id     INTEGER REFERENCES sal_receipts (id),
  warehouse_id        INTEGER REFERENCES inv_warehouses (id),
  cost_center_id      INTEGER REFERENCES cost_centers (id),
  customer_ref        TEXT CHECK (customer_ref IS NULL OR length(customer_ref) <= 60),
  reason              TEXT CHECK (reason IS NULL OR length(reason) BETWEEN 3 AND 500),
  direct_reason       TEXT CHECK (direct_reason IS NULL OR length(direct_reason) BETWEEN 3 AND 500),
  credit_reason       TEXT CHECK (credit_reason IS NULL OR length(credit_reason) BETWEEN 3 AND 500),
  over_reason         TEXT CHECK (over_reason IS NULL OR length(over_reason) BETWEEN 3 AND 500),
  notes               TEXT CHECK (notes IS NULL OR length(notes) <= 1000),
  header_discount     TEXT NOT NULL DEFAULT '0' CHECK ((header_discount = '0' OR ((header_discount GLOB '[1-9]*' OR header_discount GLOB '0.[0-9]*') AND header_discount NOT GLOB '*[^0-9.]*' AND header_discount NOT GLOB '*.*.*' AND header_discount NOT GLOB '*.' AND header_discount NOT GLOB '*.*0' AND (instr(header_discount, '.') = 0 OR length(header_discount) - instr(header_discount, '.') <= 8) AND (CASE WHEN instr(header_discount, '.') = 0 THEN length(header_discount) ELSE instr(header_discount, '.') - 1 END) <= 20))),
  gross               TEXT NOT NULL DEFAULT '0' CHECK ((gross = '0' OR ((gross GLOB '[1-9]*' OR gross GLOB '0.[0-9]*') AND gross NOT GLOB '*[^0-9.]*' AND gross NOT GLOB '*.*.*' AND gross NOT GLOB '*.' AND gross NOT GLOB '*.*0' AND (instr(gross, '.') = 0 OR length(gross) - instr(gross, '.') <= 8) AND (CASE WHEN instr(gross, '.') = 0 THEN length(gross) ELSE instr(gross, '.') - 1 END) <= 20))),
  discount            TEXT NOT NULL DEFAULT '0' CHECK ((discount = '0' OR ((discount GLOB '[1-9]*' OR discount GLOB '0.[0-9]*') AND discount NOT GLOB '*[^0-9.]*' AND discount NOT GLOB '*.*.*' AND discount NOT GLOB '*.' AND discount NOT GLOB '*.*0' AND (instr(discount, '.') = 0 OR length(discount) - instr(discount, '.') <= 8) AND (CASE WHEN instr(discount, '.') = 0 THEN length(discount) ELSE instr(discount, '.') - 1 END) <= 20))),
  net                 TEXT NOT NULL DEFAULT '0' CHECK ((net = '0' OR ((net GLOB '[1-9]*' OR net GLOB '0.[0-9]*') AND net NOT GLOB '*[^0-9.]*' AND net NOT GLOB '*.*.*' AND net NOT GLOB '*.' AND net NOT GLOB '*.*0' AND (instr(net, '.') = 0 OR length(net) - instr(net, '.') <= 8) AND (CASE WHEN instr(net, '.') = 0 THEN length(net) ELSE instr(net, '.') - 1 END) <= 20))),
  tax                 TEXT NOT NULL DEFAULT '0' CHECK ((tax = '0' OR ((tax GLOB '[1-9]*' OR tax GLOB '0.[0-9]*') AND tax NOT GLOB '*[^0-9.]*' AND tax NOT GLOB '*.*.*' AND tax NOT GLOB '*.' AND tax NOT GLOB '*.*0' AND (instr(tax, '.') = 0 OR length(tax) - instr(tax, '.') <= 8) AND (CASE WHEN instr(tax, '.') = 0 THEN length(tax) ELSE instr(tax, '.') - 1 END) <= 20))),
  total               TEXT NOT NULL DEFAULT '0' CHECK ((total = '0' OR ((total GLOB '[1-9]*' OR total GLOB '0.[0-9]*') AND total NOT GLOB '*[^0-9.]*' AND total NOT GLOB '*.*.*' AND total NOT GLOB '*.' AND total NOT GLOB '*.*0' AND (instr(total, '.') = 0 OR length(total) - instr(total, '.') <= 8) AND (CASE WHEN instr(total, '.') = 0 THEN length(total) ELSE instr(total, '.') - 1 END) <= 20))),
  base_total          TEXT CHECK (base_total IS NULL OR (base_total = '0' OR ((base_total GLOB '[1-9]*' OR base_total GLOB '0.[0-9]*') AND base_total NOT GLOB '*[^0-9.]*' AND base_total NOT GLOB '*.*.*' AND base_total NOT GLOB '*.' AND base_total NOT GLOB '*.*0' AND (instr(base_total, '.') = 0 OR length(base_total) - instr(base_total, '.') <= 8) AND (CASE WHEN instr(base_total, '.') = 0 THEN length(base_total) ELSE instr(base_total, '.') - 1 END) <= 20))),
  total_cost          TEXT CHECK (total_cost IS NULL OR (total_cost = '0' OR ((total_cost GLOB '[1-9]*' OR total_cost GLOB '0.[0-9]*') AND total_cost NOT GLOB '*[^0-9.]*' AND total_cost NOT GLOB '*.*.*' AND total_cost NOT GLOB '*.' AND total_cost NOT GLOB '*.*0' AND (instr(total_cost, '.') = 0 OR length(total_cost) - instr(total_cost, '.') <= 8) AND (CASE WHEN instr(total_cost, '.') = 0 THEN length(total_cost) ELSE instr(total_cost, '.') - 1 END) <= 20))),
  ar_account_id       INTEGER REFERENCES accounts (id),
  journal_id          INTEGER REFERENCES sal_journals (id),
  reversal_journal_id INTEGER REFERENCES sal_journals (id),
  inv_doc_id          INTEGER REFERENCES inv_documents (id),            -- مستند الصرف عند صرف الفاتورة للمخزون بنفسها
  status              TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'approved', 'posted', 'reversed', 'cancelled')),
  reversal_reason     TEXT CHECK (reversal_reason IS NULL OR length(reversal_reason) BETWEEN 3 AND 500),
  created_by          INTEGER NOT NULL, created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_by          INTEGER, updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  approved_by         INTEGER, approved_at TEXT, posted_by INTEGER, posted_at TEXT, reversed_by INTEGER, reversed_at TEXT, cancelled_by INTEGER, cancelled_at TEXT,
  CHECK (kind = 'invoice' OR sale_type = 'credit'),
  CHECK (sale_type = 'credit' OR cash_treasury_id IS NOT NULL),
  CHECK (status NOT IN ('posted', 'reversed') OR (number IS NOT NULL AND journal_id IS NOT NULL AND base_total IS NOT NULL AND ar_account_id IS NOT NULL)),
  CHECK (status <> 'reversed' OR (reversal_journal_id IS NOT NULL AND reversal_reason IS NOT NULL))
) STRICT;
CREATE INDEX sal_invoices_customer ON sal_invoices (customer_id, status, due_date);
CREATE INDEX sal_invoices_date ON sal_invoices (invoice_date);
CREATE INDEX sal_invoices_status ON sal_invoices (status, kind);
CREATE INDEX sal_invoices_order ON sal_invoices (order_id);
CREATE INDEX sal_invoices_related ON sal_invoices (related_invoice_id);
CREATE TRIGGER sal_invoices_no_delete BEFORE DELETE ON sal_invoices BEGIN SELECT RAISE(ABORT, 'sales invoices cannot be deleted; cancel the draft instead'); END;
-- المرحّلة لا تُعدَّل: الانتقال الوحيد المسموح هو العكس (وربط سند التحصيل النقدي)، والمعكوسة والملغاة ثابتة
CREATE TRIGGER sal_invoices_frozen BEFORE UPDATE ON sal_invoices WHEN OLD.status IN ('posted', 'reversed', 'cancelled')
  AND NOT (OLD.status = 'posted' AND NEW.status = 'reversed' AND NEW.total = OLD.total AND NEW.base_total = OLD.base_total AND NEW.number = OLD.number AND NEW.journal_id = OLD.journal_id)
  AND NOT (OLD.status = 'posted' AND NEW.status = 'posted' AND OLD.cash_receipt_id IS NULL AND NEW.cash_receipt_id IS NOT NULL AND NEW.total = OLD.total AND NEW.base_total = OLD.base_total
    AND NEW.number = OLD.number AND NEW.journal_id = OLD.journal_id AND NEW.customer_id = OLD.customer_id)
BEGIN SELECT RAISE(ABORT, 'posted sales invoices are immutable; reverse or issue a note instead'); END;

CREATE TABLE sal_invoice_lines (
  id               INTEGER PRIMARY KEY,
  invoice_id       INTEGER NOT NULL REFERENCES sal_invoices (id),
  line_no          INTEGER NOT NULL CHECK (line_no >= 1),
  line_kind        TEXT NOT NULL CHECK (line_kind IN ('item', 'service', 'opening', 'adjustment')),
  item_id          INTEGER REFERENCES inv_items (id),
  description      TEXT CHECK (description IS NULL OR length(description) <= 300),
  unit_id          INTEGER REFERENCES units (id),
  factor           TEXT NOT NULL DEFAULT '1' CHECK (factor <> '0' AND (factor = '0' OR ((factor GLOB '[1-9]*' OR factor GLOB '0.[0-9]*') AND factor NOT GLOB '*[^0-9.]*' AND factor NOT GLOB '*.*.*' AND factor NOT GLOB '*.' AND factor NOT GLOB '*.*0' AND (instr(factor, '.') = 0 OR length(factor) - instr(factor, '.') <= 8) AND (CASE WHEN instr(factor, '.') = 0 THEN length(factor) ELSE instr(factor, '.') - 1 END) <= 20))),
  qty              TEXT NOT NULL CHECK (qty <> '0' AND (qty = '0' OR ((qty GLOB '[1-9]*' OR qty GLOB '0.[0-9]*') AND qty NOT GLOB '*[^0-9.]*' AND qty NOT GLOB '*.*.*' AND qty NOT GLOB '*.' AND qty NOT GLOB '*.*0' AND (instr(qty, '.') = 0 OR length(qty) - instr(qty, '.') <= 8) AND (CASE WHEN instr(qty, '.') = 0 THEN length(qty) ELSE instr(qty, '.') - 1 END) <= 20))),
  base_qty         TEXT NOT NULL CHECK ((base_qty = '0' OR ((base_qty GLOB '[1-9]*' OR base_qty GLOB '0.[0-9]*') AND base_qty NOT GLOB '*[^0-9.]*' AND base_qty NOT GLOB '*.*.*' AND base_qty NOT GLOB '*.' AND base_qty NOT GLOB '*.*0' AND (instr(base_qty, '.') = 0 OR length(base_qty) - instr(base_qty, '.') <= 8) AND (CASE WHEN instr(base_qty, '.') = 0 THEN length(base_qty) ELSE instr(base_qty, '.') - 1 END) <= 20))),
  unit_price       TEXT NOT NULL CHECK ((unit_price = '0' OR ((unit_price GLOB '[1-9]*' OR unit_price GLOB '0.[0-9]*') AND unit_price NOT GLOB '*[^0-9.]*' AND unit_price NOT GLOB '*.*.*' AND unit_price NOT GLOB '*.' AND unit_price NOT GLOB '*.*0' AND (instr(unit_price, '.') = 0 OR length(unit_price) - instr(unit_price, '.') <= 10) AND (CASE WHEN instr(unit_price, '.') = 0 THEN length(unit_price) ELSE instr(unit_price, '.') - 1 END) <= 20))),
  discount_pct     TEXT NOT NULL DEFAULT '0' CHECK ((discount_pct = '0' OR ((discount_pct GLOB '[1-9]*' OR discount_pct GLOB '0.[0-9]*') AND discount_pct NOT GLOB '*[^0-9.]*' AND discount_pct NOT GLOB '*.*.*' AND discount_pct NOT GLOB '*.' AND discount_pct NOT GLOB '*.*0' AND (instr(discount_pct, '.') = 0 OR length(discount_pct) - instr(discount_pct, '.') <= 8) AND (CASE WHEN instr(discount_pct, '.') = 0 THEN length(discount_pct) ELSE instr(discount_pct, '.') - 1 END) <= 12))),
  discount         TEXT NOT NULL DEFAULT '0' CHECK ((discount = '0' OR ((discount GLOB '[1-9]*' OR discount GLOB '0.[0-9]*') AND discount NOT GLOB '*[^0-9.]*' AND discount NOT GLOB '*.*.*' AND discount NOT GLOB '*.' AND discount NOT GLOB '*.*0' AND (instr(discount, '.') = 0 OR length(discount) - instr(discount, '.') <= 8) AND (CASE WHEN instr(discount, '.') = 0 THEN length(discount) ELSE instr(discount, '.') - 1 END) <= 20))),
  header_discount  TEXT NOT NULL DEFAULT '0' CHECK ((header_discount = '0' OR ((header_discount GLOB '[1-9]*' OR header_discount GLOB '0.[0-9]*') AND header_discount NOT GLOB '*[^0-9.]*' AND header_discount NOT GLOB '*.*.*' AND header_discount NOT GLOB '*.' AND header_discount NOT GLOB '*.*0' AND (instr(header_discount, '.') = 0 OR length(header_discount) - instr(header_discount, '.') <= 8) AND (CASE WHEN instr(header_discount, '.') = 0 THEN length(header_discount) ELSE instr(header_discount, '.') - 1 END) <= 20))),
  gross            TEXT NOT NULL CHECK ((gross = '0' OR ((gross GLOB '[1-9]*' OR gross GLOB '0.[0-9]*') AND gross NOT GLOB '*[^0-9.]*' AND gross NOT GLOB '*.*.*' AND gross NOT GLOB '*.' AND gross NOT GLOB '*.*0' AND (instr(gross, '.') = 0 OR length(gross) - instr(gross, '.') <= 8) AND (CASE WHEN instr(gross, '.') = 0 THEN length(gross) ELSE instr(gross, '.') - 1 END) <= 20))),
  net              TEXT NOT NULL CHECK ((net = '0' OR ((net GLOB '[1-9]*' OR net GLOB '0.[0-9]*') AND net NOT GLOB '*[^0-9.]*' AND net NOT GLOB '*.*.*' AND net NOT GLOB '*.' AND net NOT GLOB '*.*0' AND (instr(net, '.') = 0 OR length(net) - instr(net, '.') <= 8) AND (CASE WHEN instr(net, '.') = 0 THEN length(net) ELSE instr(net, '.') - 1 END) <= 20))),
  tax_code_id      INTEGER REFERENCES sal_tax_codes (id),
  tax_rate         TEXT NOT NULL DEFAULT '0' CHECK ((tax_rate = '0' OR ((tax_rate GLOB '[1-9]*' OR tax_rate GLOB '0.[0-9]*') AND tax_rate NOT GLOB '*[^0-9.]*' AND tax_rate NOT GLOB '*.*.*' AND tax_rate NOT GLOB '*.' AND tax_rate NOT GLOB '*.*0' AND (instr(tax_rate, '.') = 0 OR length(tax_rate) - instr(tax_rate, '.') <= 8) AND (CASE WHEN instr(tax_rate, '.') = 0 THEN length(tax_rate) ELSE instr(tax_rate, '.') - 1 END) <= 12))),
  tax              TEXT NOT NULL DEFAULT '0' CHECK ((tax = '0' OR ((tax GLOB '[1-9]*' OR tax GLOB '0.[0-9]*') AND tax NOT GLOB '*[^0-9.]*' AND tax NOT GLOB '*.*.*' AND tax NOT GLOB '*.' AND tax NOT GLOB '*.*0' AND (instr(tax, '.') = 0 OR length(tax) - instr(tax, '.') <= 8) AND (CASE WHEN instr(tax, '.') = 0 THEN length(tax) ELSE instr(tax, '.') - 1 END) <= 20))),
  total            TEXT NOT NULL CHECK ((total = '0' OR ((total GLOB '[1-9]*' OR total GLOB '0.[0-9]*') AND total NOT GLOB '*[^0-9.]*' AND total NOT GLOB '*.*.*' AND total NOT GLOB '*.' AND total NOT GLOB '*.*0' AND (instr(total, '.') = 0 OR length(total) - instr(total, '.') <= 8) AND (CASE WHEN instr(total, '.') = 0 THEN length(total) ELSE instr(total, '.') - 1 END) <= 20))),
  account_id       INTEGER REFERENCES accounts (id),
  cost_center_id   INTEGER REFERENCES cost_centers (id),
  order_line_id    INTEGER REFERENCES sal_order_lines (id),
  delivery_line_id INTEGER REFERENCES sal_delivery_lines (id),
  deliver_later    INTEGER NOT NULL DEFAULT 0 CHECK (deliver_later IN (0, 1)),
  inv_line_id      INTEGER REFERENCES inv_document_lines (id),
  cost             TEXT CHECK (cost IS NULL OR (cost = '0' OR ((cost GLOB '[1-9]*' OR cost GLOB '0.[0-9]*') AND cost NOT GLOB '*[^0-9.]*' AND cost NOT GLOB '*.*.*' AND cost NOT GLOB '*.' AND cost NOT GLOB '*.*0' AND (instr(cost, '.') = 0 OR length(cost) - instr(cost, '.') <= 8) AND (CASE WHEN instr(cost, '.') = 0 THEN length(cost) ELSE instr(cost, '.') - 1 END) <= 20))),            -- تكلفة البضاعة المباعة المعترف بها في هذه الفاتورة
  base_net         TEXT CHECK (base_net IS NULL OR (base_net = '0' OR ((base_net GLOB '[1-9]*' OR base_net GLOB '0.[0-9]*') AND base_net NOT GLOB '*[^0-9.]*' AND base_net NOT GLOB '*.*.*' AND base_net NOT GLOB '*.' AND base_net NOT GLOB '*.*0' AND (instr(base_net, '.') = 0 OR length(base_net) - instr(base_net, '.') <= 8) AND (CASE WHEN instr(base_net, '.') = 0 THEN length(base_net) ELSE instr(base_net, '.') - 1 END) <= 20))),
  base_tax         TEXT CHECK (base_tax IS NULL OR (base_tax = '0' OR ((base_tax GLOB '[1-9]*' OR base_tax GLOB '0.[0-9]*') AND base_tax NOT GLOB '*[^0-9.]*' AND base_tax NOT GLOB '*.*.*' AND base_tax NOT GLOB '*.' AND base_tax NOT GLOB '*.*0' AND (instr(base_tax, '.') = 0 OR length(base_tax) - instr(base_tax, '.') <= 8) AND (CASE WHEN instr(base_tax, '.') = 0 THEN length(base_tax) ELSE instr(base_tax, '.') - 1 END) <= 20))),
  notes            TEXT CHECK (notes IS NULL OR length(notes) <= 300),
  UNIQUE (invoice_id, line_no),
  CHECK (item_id IS NOT NULL OR description IS NOT NULL),
  CHECK (NOT (delivery_line_id IS NOT NULL AND deliver_later = 1)),
  CHECK (line_kind <> 'item' OR item_id IS NOT NULL)
) STRICT;
CREATE INDEX sal_invoice_lines_invoice ON sal_invoice_lines (invoice_id);
CREATE INDEX sal_invoice_lines_order ON sal_invoice_lines (order_line_id);
CREATE INDEX sal_invoice_lines_delivery ON sal_invoice_lines (delivery_line_id);
CREATE INDEX sal_invoice_lines_item ON sal_invoice_lines (item_id);
CREATE TRIGGER sal_invoice_lines_ins BEFORE INSERT ON sal_invoice_lines WHEN (SELECT status FROM sal_invoices WHERE id = NEW.invoice_id) IS NOT 'draft'
BEGIN SELECT RAISE(ABORT, 'invoice lines change in draft only'); END;
CREATE TRIGGER sal_invoice_lines_del BEFORE DELETE ON sal_invoice_lines WHEN (SELECT status FROM sal_invoices WHERE id = OLD.invoice_id) IS NOT 'draft'
BEGIN SELECT RAISE(ABORT, 'invoice lines change in draft only'); END;
-- قيم الترحيل (التكلفة والمبلغان الأساسيان وسطر المخزون) تُكتب أثناء الترحيل قبل تغيّر الحالة؛ بعده لا تعديل
CREATE TRIGGER sal_invoice_lines_upd BEFORE UPDATE ON sal_invoice_lines WHEN (SELECT status FROM sal_invoices WHERE id = OLD.invoice_id) IN ('posted', 'reversed', 'cancelled')
BEGIN SELECT RAISE(ABORT, 'invoice lines change in draft only'); END;
-- المعتمدة (قبل الترحيل) لا تتغير قيمها؛ التعديل بإعادتها إلى مسودة
CREATE TRIGGER sal_invoices_approved_frozen BEFORE UPDATE ON sal_invoices WHEN OLD.status = 'approved' AND NEW.status = 'approved'
  AND (NEW.total <> OLD.total OR NEW.customer_id <> OLD.customer_id OR NEW.currency_id <> OLD.currency_id OR NEW.invoice_date <> OLD.invoice_date OR NEW.rate <> OLD.rate)
BEGIN SELECT RAISE(ABORT, 'approved invoices are immutable; return to draft first'); END;

-- ── مستندات التسليم (مستند صرف مخزني عبر محرك المخزون) ──
CREATE TABLE sal_deliveries (
  id               INTEGER PRIMARY KEY,
  number           TEXT UNIQUE CHECK (number IS NULL OR length(number) BETWEEN 3 AND 80),
  series_id        INTEGER REFERENCES document_series (id),
  fiscal_year_id   INTEGER REFERENCES fiscal_years (id),
  fiscal_period_id INTEGER REFERENCES fiscal_periods (id),
  branch_id        INTEGER NOT NULL REFERENCES branches (id),
  customer_id      INTEGER NOT NULL REFERENCES sal_customers (id),
  order_id         INTEGER REFERENCES sal_orders (id),
  invoice_id       INTEGER REFERENCES sal_invoices (id),     -- تسليم لاحق لفاتورة سبقت التسليم
  warehouse_id     INTEGER NOT NULL REFERENCES inv_warehouses (id),
  delivery_date    TEXT NOT NULL CHECK (date(delivery_date) IS delivery_date),
  status           TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'posted', 'reversed', 'cancelled')),
  direct_reason    TEXT CHECK (direct_reason IS NULL OR length(direct_reason) BETWEEN 3 AND 500),
  over_reason      TEXT CHECK (over_reason IS NULL OR length(over_reason) BETWEEN 3 AND 500),
  receiver_name    TEXT CHECK (receiver_name IS NULL OR length(receiver_name) <= 120),
  notes            TEXT CHECK (notes IS NULL OR length(notes) <= 1000),
  inv_doc_id       INTEGER UNIQUE REFERENCES inv_documents (id),
  total_cost       TEXT CHECK (total_cost IS NULL OR (total_cost = '0' OR ((total_cost GLOB '[1-9]*' OR total_cost GLOB '0.[0-9]*') AND total_cost NOT GLOB '*[^0-9.]*' AND total_cost NOT GLOB '*.*.*' AND total_cost NOT GLOB '*.' AND total_cost NOT GLOB '*.*0' AND (instr(total_cost, '.') = 0 OR length(total_cost) - instr(total_cost, '.') <= 8) AND (CASE WHEN instr(total_cost, '.') = 0 THEN length(total_cost) ELSE instr(total_cost, '.') - 1 END) <= 20))),
  reversal_reason  TEXT CHECK (reversal_reason IS NULL OR length(reversal_reason) BETWEEN 3 AND 500),
  created_by       INTEGER NOT NULL, created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_by       INTEGER, updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  posted_by        INTEGER, posted_at TEXT, reversed_by INTEGER, reversed_at TEXT,
  CHECK (order_id IS NULL OR invoice_id IS NULL),
  CHECK (status NOT IN ('posted', 'reversed') OR (number IS NOT NULL AND inv_doc_id IS NOT NULL))
) STRICT;
CREATE INDEX sal_deliveries_order ON sal_deliveries (order_id);
CREATE INDEX sal_deliveries_invoice ON sal_deliveries (invoice_id);
CREATE INDEX sal_deliveries_customer ON sal_deliveries (customer_id, status);
CREATE TRIGGER sal_deliveries_no_delete BEFORE DELETE ON sal_deliveries BEGIN SELECT RAISE(ABORT, 'deliveries cannot be deleted; cancel the draft instead'); END;
CREATE TRIGGER sal_deliveries_frozen BEFORE UPDATE ON sal_deliveries WHEN OLD.status IN ('posted', 'reversed', 'cancelled')
  AND NOT (OLD.status = 'posted' AND NEW.status = 'reversed' AND NEW.number = OLD.number AND NEW.inv_doc_id = OLD.inv_doc_id)
BEGIN SELECT RAISE(ABORT, 'posted deliveries are immutable; reverse instead'); END;

CREATE TABLE sal_delivery_lines (
  id              INTEGER PRIMARY KEY,
  delivery_id     INTEGER NOT NULL REFERENCES sal_deliveries (id),
  line_no         INTEGER NOT NULL CHECK (line_no >= 1),
  order_line_id   INTEGER REFERENCES sal_order_lines (id),
  invoice_line_id INTEGER REFERENCES sal_invoice_lines (id),
  item_id         INTEGER NOT NULL REFERENCES inv_items (id),
  unit_id         INTEGER NOT NULL REFERENCES units (id),
  factor          TEXT NOT NULL CHECK (factor <> '0' AND (factor = '0' OR ((factor GLOB '[1-9]*' OR factor GLOB '0.[0-9]*') AND factor NOT GLOB '*[^0-9.]*' AND factor NOT GLOB '*.*.*' AND factor NOT GLOB '*.' AND factor NOT GLOB '*.*0' AND (instr(factor, '.') = 0 OR length(factor) - instr(factor, '.') <= 8) AND (CASE WHEN instr(factor, '.') = 0 THEN length(factor) ELSE instr(factor, '.') - 1 END) <= 20))),
  qty             TEXT NOT NULL CHECK (qty <> '0' AND (qty = '0' OR ((qty GLOB '[1-9]*' OR qty GLOB '0.[0-9]*') AND qty NOT GLOB '*[^0-9.]*' AND qty NOT GLOB '*.*.*' AND qty NOT GLOB '*.' AND qty NOT GLOB '*.*0' AND (instr(qty, '.') = 0 OR length(qty) - instr(qty, '.') <= 8) AND (CASE WHEN instr(qty, '.') = 0 THEN length(qty) ELSE instr(qty, '.') - 1 END) <= 20))),
  base_qty        TEXT NOT NULL CHECK (base_qty <> '0' AND (base_qty = '0' OR ((base_qty GLOB '[1-9]*' OR base_qty GLOB '0.[0-9]*') AND base_qty NOT GLOB '*[^0-9.]*' AND base_qty NOT GLOB '*.*.*' AND base_qty NOT GLOB '*.' AND base_qty NOT GLOB '*.*0' AND (instr(base_qty, '.') = 0 OR length(base_qty) - instr(base_qty, '.') <= 8) AND (CASE WHEN instr(base_qty, '.') = 0 THEN length(base_qty) ELSE instr(base_qty, '.') - 1 END) <= 20))),
  batch_id        INTEGER REFERENCES inv_batches (id),
  location_id     INTEGER REFERENCES inv_locations (id),
  serials         TEXT CHECK (serials IS NULL OR json_valid(serials)),
  inv_line_id     INTEGER REFERENCES inv_document_lines (id),
  cost            TEXT CHECK (cost IS NULL OR (cost = '0' OR ((cost GLOB '[1-9]*' OR cost GLOB '0.[0-9]*') AND cost NOT GLOB '*[^0-9.]*' AND cost NOT GLOB '*.*.*' AND cost NOT GLOB '*.' AND cost NOT GLOB '*.*0' AND (instr(cost, '.') = 0 OR length(cost) - instr(cost, '.') <= 8) AND (CASE WHEN instr(cost, '.') = 0 THEN length(cost) ELSE instr(cost, '.') - 1 END) <= 20))),
  notes           TEXT CHECK (notes IS NULL OR length(notes) <= 300),
  UNIQUE (delivery_id, line_no),
  CHECK (order_line_id IS NULL OR invoice_line_id IS NULL)
) STRICT;
CREATE INDEX sal_delivery_lines_delivery ON sal_delivery_lines (delivery_id);
CREATE INDEX sal_delivery_lines_order ON sal_delivery_lines (order_line_id);
CREATE INDEX sal_delivery_lines_invoice ON sal_delivery_lines (invoice_line_id);
CREATE TRIGGER sal_delivery_lines_ins BEFORE INSERT ON sal_delivery_lines WHEN (SELECT status FROM sal_deliveries WHERE id = NEW.delivery_id) IS NOT 'draft'
BEGIN SELECT RAISE(ABORT, 'delivery lines change in draft only'); END;
CREATE TRIGGER sal_delivery_lines_del BEFORE DELETE ON sal_delivery_lines WHEN (SELECT status FROM sal_deliveries WHERE id = OLD.delivery_id) IS NOT 'draft'
BEGIN SELECT RAISE(ABORT, 'delivery lines change in draft only'); END;
CREATE TRIGGER sal_delivery_lines_upd BEFORE UPDATE ON sal_delivery_lines WHEN (SELECT status FROM sal_deliveries WHERE id = OLD.delivery_id) IN ('posted', 'reversed', 'cancelled')
BEGIN SELECT RAISE(ABORT, 'delivery lines change in draft only'); END;

-- البضاعة المسلّمة غير المفوترة لكل سطر تسليم (قيمة بالعملة الأساسية) — الرصيد يعود إلى صفر بالضبط عند الفوترة الكاملة
CREATE TABLE sal_gdni_moves (
  id               INTEGER PRIMARY KEY,
  delivery_line_id INTEGER NOT NULL REFERENCES sal_delivery_lines (id),
  doc_kind         TEXT NOT NULL CHECK (doc_kind IN ('delivery', 'invoice', 'reversal')),
  doc_id           INTEGER NOT NULL,
  move_date        TEXT NOT NULL CHECK (date(move_date) IS move_date),
  qty              TEXT NOT NULL CHECK (((qty = '0' OR ((qty GLOB '[1-9]*' OR qty GLOB '0.[0-9]*') AND qty NOT GLOB '*[^0-9.]*' AND qty NOT GLOB '*.*.*' AND qty NOT GLOB '*.' AND qty NOT GLOB '*.*0' AND (instr(qty, '.') = 0 OR length(qty) - instr(qty, '.') <= 8) AND (CASE WHEN instr(qty, '.') = 0 THEN length(qty) ELSE instr(qty, '.') - 1 END) <= 20)) OR (qty GLOB '-*' AND substr(qty, 2) <> '0' AND (substr(qty, 2) = '0' OR ((substr(qty, 2) GLOB '[1-9]*' OR substr(qty, 2) GLOB '0.[0-9]*') AND substr(qty, 2) NOT GLOB '*[^0-9.]*' AND substr(qty, 2) NOT GLOB '*.*.*' AND substr(qty, 2) NOT GLOB '*.' AND substr(qty, 2) NOT GLOB '*.*0' AND (instr(substr(qty, 2), '.') = 0 OR length(substr(qty, 2)) - instr(substr(qty, 2), '.') <= 8) AND (CASE WHEN instr(substr(qty, 2), '.') = 0 THEN length(substr(qty, 2)) ELSE instr(substr(qty, 2), '.') - 1 END) <= 20))))),
  value            TEXT NOT NULL CHECK (((value = '0' OR ((value GLOB '[1-9]*' OR value GLOB '0.[0-9]*') AND value NOT GLOB '*[^0-9.]*' AND value NOT GLOB '*.*.*' AND value NOT GLOB '*.' AND value NOT GLOB '*.*0' AND (instr(value, '.') = 0 OR length(value) - instr(value, '.') <= 8) AND (CASE WHEN instr(value, '.') = 0 THEN length(value) ELSE instr(value, '.') - 1 END) <= 20)) OR (value GLOB '-*' AND substr(value, 2) <> '0' AND (substr(value, 2) = '0' OR ((substr(value, 2) GLOB '[1-9]*' OR substr(value, 2) GLOB '0.[0-9]*') AND substr(value, 2) NOT GLOB '*[^0-9.]*' AND substr(value, 2) NOT GLOB '*.*.*' AND substr(value, 2) NOT GLOB '*.' AND substr(value, 2) NOT GLOB '*.*0' AND (instr(substr(value, 2), '.') = 0 OR length(substr(value, 2)) - instr(substr(value, 2), '.') <= 8) AND (CASE WHEN instr(substr(value, 2), '.') = 0 THEN length(substr(value, 2)) ELSE instr(substr(value, 2), '.') - 1 END) <= 20))))),
  created_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
) STRICT;
CREATE INDEX sal_gdni_moves_line ON sal_gdni_moves (delivery_line_id);
CREATE INDEX sal_gdni_moves_doc ON sal_gdni_moves (doc_kind, doc_id);
CREATE TRIGGER sal_gdni_moves_no_update BEFORE UPDATE ON sal_gdni_moves BEGIN SELECT RAISE(ABORT, 'GDNI movements are immutable'); END;
CREATE TRIGGER sal_gdni_moves_no_delete BEFORE DELETE ON sal_gdni_moves BEGIN SELECT RAISE(ABORT, 'GDNI movements are immutable'); END;
-- لا فوترة تتجاوز المسلّم: الرصيد الكمي لسطر التسليم لا يصبح سالبًا
CREATE TRIGGER sal_gdni_moves_no_negative AFTER INSERT ON sal_gdni_moves
WHEN dec_cmp((SELECT dec_sum(qty) FROM sal_gdni_moves WHERE delivery_line_id = NEW.delivery_line_id), '0') < 0
BEGIN SELECT RAISE(ABORT, 'invoiced quantity exceeds the delivered quantity'); END;

-- ── مردودات المبيعات ──
CREATE TABLE sal_returns (
  id                      INTEGER PRIMARY KEY,
  number                  TEXT UNIQUE CHECK (number IS NULL OR length(number) BETWEEN 3 AND 80),
  series_id               INTEGER REFERENCES document_series (id),
  fiscal_year_id          INTEGER REFERENCES fiscal_years (id),
  fiscal_period_id        INTEGER REFERENCES fiscal_periods (id),
  branch_id               INTEGER NOT NULL REFERENCES branches (id),
  customer_id             INTEGER NOT NULL REFERENCES sal_customers (id),
  invoice_id              INTEGER NOT NULL REFERENCES sal_invoices (id),
  return_date             TEXT NOT NULL CHECK (date(return_date) IS return_date),
  reason                  TEXT NOT NULL CHECK (length(reason) BETWEEN 3 AND 500),
  warehouse_id            INTEGER REFERENCES inv_warehouses (id),          -- إعادة للمخزون الصالح
  quarantine_warehouse_id INTEGER REFERENCES inv_warehouses (id),          -- التالف/تحت الفحص (مخزن حجر)
  currency_id             INTEGER NOT NULL REFERENCES currencies (id),
  rate                    TEXT NOT NULL CHECK (rate <> '0' AND (rate = '0' OR ((rate GLOB '[1-9]*' OR rate GLOB '0.[0-9]*') AND rate NOT GLOB '*[^0-9.]*' AND rate NOT GLOB '*.*.*' AND rate NOT GLOB '*.' AND rate NOT GLOB '*.*0' AND (instr(rate, '.') = 0 OR length(rate) - instr(rate, '.') <= 12) AND (CASE WHEN instr(rate, '.') = 0 THEN length(rate) ELSE instr(rate, '.') - 1 END) <= 12))),
  rate_source             TEXT NOT NULL CHECK (rate_source IN ('base', 'table', 'manual')),
  gross                   TEXT NOT NULL DEFAULT '0' CHECK ((gross = '0' OR ((gross GLOB '[1-9]*' OR gross GLOB '0.[0-9]*') AND gross NOT GLOB '*[^0-9.]*' AND gross NOT GLOB '*.*.*' AND gross NOT GLOB '*.' AND gross NOT GLOB '*.*0' AND (instr(gross, '.') = 0 OR length(gross) - instr(gross, '.') <= 8) AND (CASE WHEN instr(gross, '.') = 0 THEN length(gross) ELSE instr(gross, '.') - 1 END) <= 20))),
  discount                TEXT NOT NULL DEFAULT '0' CHECK ((discount = '0' OR ((discount GLOB '[1-9]*' OR discount GLOB '0.[0-9]*') AND discount NOT GLOB '*[^0-9.]*' AND discount NOT GLOB '*.*.*' AND discount NOT GLOB '*.' AND discount NOT GLOB '*.*0' AND (instr(discount, '.') = 0 OR length(discount) - instr(discount, '.') <= 8) AND (CASE WHEN instr(discount, '.') = 0 THEN length(discount) ELSE instr(discount, '.') - 1 END) <= 20))),
  net                     TEXT NOT NULL DEFAULT '0' CHECK ((net = '0' OR ((net GLOB '[1-9]*' OR net GLOB '0.[0-9]*') AND net NOT GLOB '*[^0-9.]*' AND net NOT GLOB '*.*.*' AND net NOT GLOB '*.' AND net NOT GLOB '*.*0' AND (instr(net, '.') = 0 OR length(net) - instr(net, '.') <= 8) AND (CASE WHEN instr(net, '.') = 0 THEN length(net) ELSE instr(net, '.') - 1 END) <= 20))),
  tax                     TEXT NOT NULL DEFAULT '0' CHECK ((tax = '0' OR ((tax GLOB '[1-9]*' OR tax GLOB '0.[0-9]*') AND tax NOT GLOB '*[^0-9.]*' AND tax NOT GLOB '*.*.*' AND tax NOT GLOB '*.' AND tax NOT GLOB '*.*0' AND (instr(tax, '.') = 0 OR length(tax) - instr(tax, '.') <= 8) AND (CASE WHEN instr(tax, '.') = 0 THEN length(tax) ELSE instr(tax, '.') - 1 END) <= 20))),
  total                   TEXT NOT NULL DEFAULT '0' CHECK ((total = '0' OR ((total GLOB '[1-9]*' OR total GLOB '0.[0-9]*') AND total NOT GLOB '*[^0-9.]*' AND total NOT GLOB '*.*.*' AND total NOT GLOB '*.' AND total NOT GLOB '*.*0' AND (instr(total, '.') = 0 OR length(total) - instr(total, '.') <= 8) AND (CASE WHEN instr(total, '.') = 0 THEN length(total) ELSE instr(total, '.') - 1 END) <= 20))),
  base_total              TEXT CHECK (base_total IS NULL OR (base_total = '0' OR ((base_total GLOB '[1-9]*' OR base_total GLOB '0.[0-9]*') AND base_total NOT GLOB '*[^0-9.]*' AND base_total NOT GLOB '*.*.*' AND base_total NOT GLOB '*.' AND base_total NOT GLOB '*.*0' AND (instr(base_total, '.') = 0 OR length(base_total) - instr(base_total, '.') <= 8) AND (CASE WHEN instr(base_total, '.') = 0 THEN length(base_total) ELSE instr(base_total, '.') - 1 END) <= 20))),
  total_cost              TEXT CHECK (total_cost IS NULL OR (total_cost = '0' OR ((total_cost GLOB '[1-9]*' OR total_cost GLOB '0.[0-9]*') AND total_cost NOT GLOB '*[^0-9.]*' AND total_cost NOT GLOB '*.*.*' AND total_cost NOT GLOB '*.' AND total_cost NOT GLOB '*.*0' AND (instr(total_cost, '.') = 0 OR length(total_cost) - instr(total_cost, '.') <= 8) AND (CASE WHEN instr(total_cost, '.') = 0 THEN length(total_cost) ELSE instr(total_cost, '.') - 1 END) <= 20))),
  ar_account_id           INTEGER REFERENCES accounts (id),
  journal_id              INTEGER REFERENCES sal_journals (id),
  reversal_journal_id     INTEGER REFERENCES sal_journals (id),
  restock_doc_id          INTEGER REFERENCES inv_documents (id),
  quarantine_doc_id       INTEGER REFERENCES inv_documents (id),
  status                  TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'approved', 'posted', 'reversed', 'cancelled')),
  reversal_reason         TEXT CHECK (reversal_reason IS NULL OR length(reversal_reason) BETWEEN 3 AND 500),
  created_by              INTEGER NOT NULL, created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_by              INTEGER, updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  approved_by             INTEGER, approved_at TEXT, posted_by INTEGER, posted_at TEXT, reversed_by INTEGER, reversed_at TEXT,
  CHECK (status NOT IN ('posted', 'reversed') OR (number IS NOT NULL AND journal_id IS NOT NULL AND base_total IS NOT NULL)),
  CHECK (status <> 'reversed' OR (reversal_journal_id IS NOT NULL AND reversal_reason IS NOT NULL))
) STRICT;
CREATE INDEX sal_returns_invoice ON sal_returns (invoice_id);
CREATE INDEX sal_returns_customer ON sal_returns (customer_id, status);
CREATE TRIGGER sal_returns_no_delete BEFORE DELETE ON sal_returns BEGIN SELECT RAISE(ABORT, 'sales returns cannot be deleted; cancel the draft instead'); END;
CREATE TRIGGER sal_returns_frozen BEFORE UPDATE ON sal_returns WHEN OLD.status IN ('posted', 'reversed', 'cancelled')
  AND NOT (OLD.status = 'posted' AND NEW.status = 'reversed' AND NEW.total = OLD.total AND NEW.number = OLD.number AND NEW.journal_id = OLD.journal_id)
BEGIN SELECT RAISE(ABORT, 'posted sales returns are immutable; reverse instead'); END;

CREATE TABLE sal_return_lines (
  id              INTEGER PRIMARY KEY,
  return_id       INTEGER NOT NULL REFERENCES sal_returns (id),
  line_no         INTEGER NOT NULL CHECK (line_no >= 1),
  invoice_line_id INTEGER NOT NULL REFERENCES sal_invoice_lines (id),
  item_id         INTEGER REFERENCES inv_items (id),
  unit_id         INTEGER REFERENCES units (id),
  factor          TEXT NOT NULL DEFAULT '1' CHECK (factor <> '0' AND (factor = '0' OR ((factor GLOB '[1-9]*' OR factor GLOB '0.[0-9]*') AND factor NOT GLOB '*[^0-9.]*' AND factor NOT GLOB '*.*.*' AND factor NOT GLOB '*.' AND factor NOT GLOB '*.*0' AND (instr(factor, '.') = 0 OR length(factor) - instr(factor, '.') <= 8) AND (CASE WHEN instr(factor, '.') = 0 THEN length(factor) ELSE instr(factor, '.') - 1 END) <= 20))),
  qty             TEXT NOT NULL CHECK (qty <> '0' AND (qty = '0' OR ((qty GLOB '[1-9]*' OR qty GLOB '0.[0-9]*') AND qty NOT GLOB '*[^0-9.]*' AND qty NOT GLOB '*.*.*' AND qty NOT GLOB '*.' AND qty NOT GLOB '*.*0' AND (instr(qty, '.') = 0 OR length(qty) - instr(qty, '.') <= 8) AND (CASE WHEN instr(qty, '.') = 0 THEN length(qty) ELSE instr(qty, '.') - 1 END) <= 20))),
  base_qty        TEXT NOT NULL CHECK ((base_qty = '0' OR ((base_qty GLOB '[1-9]*' OR base_qty GLOB '0.[0-9]*') AND base_qty NOT GLOB '*[^0-9.]*' AND base_qty NOT GLOB '*.*.*' AND base_qty NOT GLOB '*.' AND base_qty NOT GLOB '*.*0' AND (instr(base_qty, '.') = 0 OR length(base_qty) - instr(base_qty, '.') <= 8) AND (CASE WHEN instr(base_qty, '.') = 0 THEN length(base_qty) ELSE instr(base_qty, '.') - 1 END) <= 20))),
  disposition     TEXT NOT NULL CHECK (disposition IN ('restock', 'damaged', 'inspection', 'none')),
  gross           TEXT NOT NULL CHECK ((gross = '0' OR ((gross GLOB '[1-9]*' OR gross GLOB '0.[0-9]*') AND gross NOT GLOB '*[^0-9.]*' AND gross NOT GLOB '*.*.*' AND gross NOT GLOB '*.' AND gross NOT GLOB '*.*0' AND (instr(gross, '.') = 0 OR length(gross) - instr(gross, '.') <= 8) AND (CASE WHEN instr(gross, '.') = 0 THEN length(gross) ELSE instr(gross, '.') - 1 END) <= 20))),
  discount        TEXT NOT NULL DEFAULT '0' CHECK ((discount = '0' OR ((discount GLOB '[1-9]*' OR discount GLOB '0.[0-9]*') AND discount NOT GLOB '*[^0-9.]*' AND discount NOT GLOB '*.*.*' AND discount NOT GLOB '*.' AND discount NOT GLOB '*.*0' AND (instr(discount, '.') = 0 OR length(discount) - instr(discount, '.') <= 8) AND (CASE WHEN instr(discount, '.') = 0 THEN length(discount) ELSE instr(discount, '.') - 1 END) <= 20))),
  net             TEXT NOT NULL CHECK ((net = '0' OR ((net GLOB '[1-9]*' OR net GLOB '0.[0-9]*') AND net NOT GLOB '*[^0-9.]*' AND net NOT GLOB '*.*.*' AND net NOT GLOB '*.' AND net NOT GLOB '*.*0' AND (instr(net, '.') = 0 OR length(net) - instr(net, '.') <= 8) AND (CASE WHEN instr(net, '.') = 0 THEN length(net) ELSE instr(net, '.') - 1 END) <= 20))),
  tax             TEXT NOT NULL DEFAULT '0' CHECK ((tax = '0' OR ((tax GLOB '[1-9]*' OR tax GLOB '0.[0-9]*') AND tax NOT GLOB '*[^0-9.]*' AND tax NOT GLOB '*.*.*' AND tax NOT GLOB '*.' AND tax NOT GLOB '*.*0' AND (instr(tax, '.') = 0 OR length(tax) - instr(tax, '.') <= 8) AND (CASE WHEN instr(tax, '.') = 0 THEN length(tax) ELSE instr(tax, '.') - 1 END) <= 20))),
  total           TEXT NOT NULL CHECK ((total = '0' OR ((total GLOB '[1-9]*' OR total GLOB '0.[0-9]*') AND total NOT GLOB '*[^0-9.]*' AND total NOT GLOB '*.*.*' AND total NOT GLOB '*.' AND total NOT GLOB '*.*0' AND (instr(total, '.') = 0 OR length(total) - instr(total, '.') <= 8) AND (CASE WHEN instr(total, '.') = 0 THEN length(total) ELSE instr(total, '.') - 1 END) <= 20))),
  inv_line_id     INTEGER REFERENCES inv_document_lines (id),
  cost            TEXT CHECK (cost IS NULL OR (cost = '0' OR ((cost GLOB '[1-9]*' OR cost GLOB '0.[0-9]*') AND cost NOT GLOB '*[^0-9.]*' AND cost NOT GLOB '*.*.*' AND cost NOT GLOB '*.' AND cost NOT GLOB '*.*0' AND (instr(cost, '.') = 0 OR length(cost) - instr(cost, '.') <= 8) AND (CASE WHEN instr(cost, '.') = 0 THEN length(cost) ELSE instr(cost, '.') - 1 END) <= 20))),
  notes           TEXT CHECK (notes IS NULL OR length(notes) <= 300),
  UNIQUE (return_id, line_no)
) STRICT;
CREATE INDEX sal_return_lines_return ON sal_return_lines (return_id);
CREATE INDEX sal_return_lines_invoice_line ON sal_return_lines (invoice_line_id);
CREATE TRIGGER sal_return_lines_ins BEFORE INSERT ON sal_return_lines WHEN (SELECT status FROM sal_returns WHERE id = NEW.return_id) IS NOT 'draft'
BEGIN SELECT RAISE(ABORT, 'return lines change in draft only'); END;
CREATE TRIGGER sal_return_lines_del BEFORE DELETE ON sal_return_lines WHEN (SELECT status FROM sal_returns WHERE id = OLD.return_id) IS NOT 'draft'
BEGIN SELECT RAISE(ABORT, 'return lines change in draft only'); END;
CREATE TRIGGER sal_return_lines_upd BEFORE UPDATE ON sal_return_lines WHEN (SELECT status FROM sal_returns WHERE id = OLD.return_id) IN ('posted', 'reversed', 'cancelled')
BEGIN SELECT RAISE(ABORT, 'return lines change in draft only'); END;

-- ── سندات تحصيل العملاء: طبقة العميل فوق سند القبض القائم في الخزينة (القيد والدفتر هناك) ──
CREATE TABLE sal_receipts (
  id                INTEGER PRIMARY KEY,
  number            TEXT UNIQUE CHECK (number IS NULL OR length(number) BETWEEN 3 AND 80),   -- رقم سند القبض في الخزينة
  branch_id         INTEGER NOT NULL REFERENCES branches (id),
  customer_id       INTEGER NOT NULL REFERENCES sal_customers (id),
  treasury_id       INTEGER NOT NULL REFERENCES treasuries (id),
  receipt_date      TEXT NOT NULL CHECK (date(receipt_date) IS receipt_date),
  method            TEXT NOT NULL CHECK (method IN ('cash', 'transfer', 'cheque', 'deposit', 'card', 'other')),
  payment_method_id INTEGER REFERENCES payment_methods (id),
  currency_id       INTEGER NOT NULL REFERENCES currencies (id),
  amount            TEXT NOT NULL CHECK (amount <> '0' AND (amount = '0' OR ((amount GLOB '[1-9]*' OR amount GLOB '0.[0-9]*') AND amount NOT GLOB '*[^0-9.]*' AND amount NOT GLOB '*.*.*' AND amount NOT GLOB '*.' AND amount NOT GLOB '*.*0' AND (instr(amount, '.') = 0 OR length(amount) - instr(amount, '.') <= 8) AND (CASE WHEN instr(amount, '.') = 0 THEN length(amount) ELSE instr(amount, '.') - 1 END) <= 20))),
  base_amount       TEXT CHECK (base_amount IS NULL OR (base_amount = '0' OR ((base_amount GLOB '[1-9]*' OR base_amount GLOB '0.[0-9]*') AND base_amount NOT GLOB '*[^0-9.]*' AND base_amount NOT GLOB '*.*.*' AND base_amount NOT GLOB '*.' AND base_amount NOT GLOB '*.*0' AND (instr(base_amount, '.') = 0 OR length(base_amount) - instr(base_amount, '.') <= 8) AND (CASE WHEN instr(base_amount, '.') = 0 THEN length(base_amount) ELSE instr(base_amount, '.') - 1 END) <= 20))),
  rate              TEXT CHECK (rate IS NULL OR (rate <> '0' AND (rate = '0' OR ((rate GLOB '[1-9]*' OR rate GLOB '0.[0-9]*') AND rate NOT GLOB '*[^0-9.]*' AND rate NOT GLOB '*.*.*' AND rate NOT GLOB '*.' AND rate NOT GLOB '*.*0' AND (instr(rate, '.') = 0 OR length(rate) - instr(rate, '.') <= 12) AND (CASE WHEN instr(rate, '.') = 0 THEN length(rate) ELSE instr(rate, '.') - 1 END) <= 12)))),
  reference         TEXT CHECK (reference IS NULL OR length(reference) <= 60),
  cheque_no         TEXT CHECK (cheque_no IS NULL OR length(cheque_no) <= 40),
  cheque_bank       TEXT CHECK (cheque_bank IS NULL OR length(cheque_bank) <= 120),
  cheque_due_date   TEXT CHECK (cheque_due_date IS NULL OR date(cheque_due_date) IS cheque_due_date),
  override_reason   TEXT CHECK (override_reason IS NULL OR length(override_reason) BETWEEN 3 AND 500),
  notes             TEXT CHECK (notes IS NULL OR length(notes) <= 1000),
  source            TEXT NOT NULL DEFAULT 'manual' CHECK (source IN ('manual', 'cash_invoice')),
  status            TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'posted', 'reversed', 'bounced', 'cancelled')),
  voucher_id        INTEGER UNIQUE REFERENCES trs_vouchers (id),
  ar_account_id     INTEGER REFERENCES accounts (id),
  reversal_reason   TEXT CHECK (reversal_reason IS NULL OR length(reversal_reason) BETWEEN 3 AND 500),
  created_by        INTEGER NOT NULL, created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_by        INTEGER, updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  posted_by         INTEGER, posted_at TEXT, reversed_by INTEGER, reversed_at TEXT,
  CHECK (status NOT IN ('posted', 'reversed', 'bounced') OR (voucher_id IS NOT NULL AND number IS NOT NULL AND base_amount IS NOT NULL AND ar_account_id IS NOT NULL))
) STRICT;
CREATE INDEX sal_receipts_customer ON sal_receipts (customer_id, status);
CREATE INDEX sal_receipts_date ON sal_receipts (receipt_date);
CREATE TRIGGER sal_receipts_no_delete BEFORE DELETE ON sal_receipts BEGIN SELECT RAISE(ABORT, 'customer receipts cannot be deleted; cancel the draft instead'); END;
CREATE TRIGGER sal_receipts_frozen BEFORE UPDATE ON sal_receipts WHEN OLD.status IN ('posted', 'reversed', 'bounced', 'cancelled')
  AND NOT (OLD.status = 'posted' AND NEW.status IN ('reversed', 'bounced') AND NEW.amount = OLD.amount AND NEW.voucher_id = OLD.voucher_id AND NEW.number = OLD.number)
BEGIN SELECT RAISE(ABORT, 'posted customer receipts are immutable; reverse instead'); END;

-- التخصيص المبدئي في المسودة (يتحول إلى تسويات عند الترحيل)
CREATE TABLE sal_receipt_lines (
  id         INTEGER PRIMARY KEY,
  receipt_id INTEGER NOT NULL REFERENCES sal_receipts (id),
  invoice_id INTEGER NOT NULL REFERENCES sal_invoices (id),
  amount     TEXT NOT NULL CHECK (amount <> '0' AND (amount = '0' OR ((amount GLOB '[1-9]*' OR amount GLOB '0.[0-9]*') AND amount NOT GLOB '*[^0-9.]*' AND amount NOT GLOB '*.*.*' AND amount NOT GLOB '*.' AND amount NOT GLOB '*.*0' AND (instr(amount, '.') = 0 OR length(amount) - instr(amount, '.') <= 8) AND (CASE WHEN instr(amount, '.') = 0 THEN length(amount) ELSE instr(amount, '.') - 1 END) <= 20))),
  UNIQUE (receipt_id, invoice_id)
) STRICT;
CREATE TRIGGER sal_receipt_lines_ins BEFORE INSERT ON sal_receipt_lines WHEN (SELECT status FROM sal_receipts WHERE id = NEW.receipt_id) IS NOT 'draft'
BEGIN SELECT RAISE(ABORT, 'receipt allocations change in draft only; allocate the posted receipt instead'); END;
CREATE TRIGGER sal_receipt_lines_del BEFORE DELETE ON sal_receipt_lines WHEN (SELECT status FROM sal_receipts WHERE id = OLD.receipt_id) IS NOT 'draft'
BEGIN SELECT RAISE(ABORT, 'receipt allocations change in draft only'); END;
CREATE TRIGGER sal_receipt_lines_upd BEFORE UPDATE ON sal_receipt_lines BEGIN SELECT RAISE(ABORT, 'receipt allocations are replaced, not updated'); END;

-- ── تسويات حسابات العملاء: تخصيص التحصيلات والإشعارات الدائنة والمردودات على الفواتير ──
CREATE TABLE sal_settlements (
  id                  INTEGER PRIMARY KEY,
  settle_date         TEXT NOT NULL CHECK (date(settle_date) IS settle_date),
  branch_id           INTEGER NOT NULL REFERENCES branches (id),
  customer_id         INTEGER NOT NULL REFERENCES sal_customers (id),
  kind                TEXT NOT NULL CHECK (kind IN ('receipt', 'credit')),
  receipt_id          INTEGER REFERENCES sal_receipts (id),
  credit_id           INTEGER REFERENCES sal_invoices (id),        -- إشعار دائن مستخدم
  return_id           INTEGER REFERENCES sal_returns (id),         -- مردود مستخدم
  invoice_id          INTEGER NOT NULL REFERENCES sal_invoices (id),
  currency_id         INTEGER NOT NULL REFERENCES currencies (id),
  amount              TEXT NOT NULL CHECK (amount <> '0' AND (amount = '0' OR ((amount GLOB '[1-9]*' OR amount GLOB '0.[0-9]*') AND amount NOT GLOB '*[^0-9.]*' AND amount NOT GLOB '*.*.*' AND amount NOT GLOB '*.' AND amount NOT GLOB '*.*0' AND (instr(amount, '.') = 0 OR length(amount) - instr(amount, '.') <= 8) AND (CASE WHEN instr(amount, '.') = 0 THEN length(amount) ELSE instr(amount, '.') - 1 END) <= 20))),
  invoice_base        TEXT NOT NULL CHECK ((invoice_base = '0' OR ((invoice_base GLOB '[1-9]*' OR invoice_base GLOB '0.[0-9]*') AND invoice_base NOT GLOB '*[^0-9.]*' AND invoice_base NOT GLOB '*.*.*' AND invoice_base NOT GLOB '*.' AND invoice_base NOT GLOB '*.*0' AND (instr(invoice_base, '.') = 0 OR length(invoice_base) - instr(invoice_base, '.') <= 8) AND (CASE WHEN instr(invoice_base, '.') = 0 THEN length(invoice_base) ELSE instr(invoice_base, '.') - 1 END) <= 20))),
  source_base         TEXT NOT NULL CHECK ((source_base = '0' OR ((source_base GLOB '[1-9]*' OR source_base GLOB '0.[0-9]*') AND source_base NOT GLOB '*[^0-9.]*' AND source_base NOT GLOB '*.*.*' AND source_base NOT GLOB '*.' AND source_base NOT GLOB '*.*0' AND (instr(source_base, '.') = 0 OR length(source_base) - instr(source_base, '.') <= 8) AND (CASE WHEN instr(source_base, '.') = 0 THEN length(source_base) ELSE instr(source_base, '.') - 1 END) <= 20))),
  fx_base             TEXT NOT NULL DEFAULT '0' CHECK (((fx_base = '0' OR ((fx_base GLOB '[1-9]*' OR fx_base GLOB '0.[0-9]*') AND fx_base NOT GLOB '*[^0-9.]*' AND fx_base NOT GLOB '*.*.*' AND fx_base NOT GLOB '*.' AND fx_base NOT GLOB '*.*0' AND (instr(fx_base, '.') = 0 OR length(fx_base) - instr(fx_base, '.') <= 8) AND (CASE WHEN instr(fx_base, '.') = 0 THEN length(fx_base) ELSE instr(fx_base, '.') - 1 END) <= 20)) OR (fx_base GLOB '-*' AND substr(fx_base, 2) <> '0' AND (substr(fx_base, 2) = '0' OR ((substr(fx_base, 2) GLOB '[1-9]*' OR substr(fx_base, 2) GLOB '0.[0-9]*') AND substr(fx_base, 2) NOT GLOB '*[^0-9.]*' AND substr(fx_base, 2) NOT GLOB '*.*.*' AND substr(fx_base, 2) NOT GLOB '*.' AND substr(fx_base, 2) NOT GLOB '*.*0' AND (instr(substr(fx_base, 2), '.') = 0 OR length(substr(fx_base, 2)) - instr(substr(fx_base, 2), '.') <= 8) AND (CASE WHEN instr(substr(fx_base, 2), '.') = 0 THEN length(substr(fx_base, 2)) ELSE instr(substr(fx_base, 2), '.') - 1 END) <= 20))))),
  journal_id          INTEGER REFERENCES sal_journals (id),
  reversed            INTEGER NOT NULL DEFAULT 0 CHECK (reversed IN (0, 1)),
  reversal_reason     TEXT CHECK (reversal_reason IS NULL OR length(reversal_reason) BETWEEN 3 AND 500),
  reversal_journal_id INTEGER REFERENCES sal_journals (id),
  reversed_on         TEXT CHECK (reversed_on IS NULL OR date(reversed_on) IS reversed_on),   -- التاريخ المحاسبي لإلغاء التسوية (للأعمار حتى تاريخ)
  reversed_by         INTEGER, reversed_at TEXT,
  created_by          INTEGER NOT NULL,
  created_at          TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  CHECK ((kind = 'receipt') = (receipt_id IS NOT NULL)),
  CHECK (kind = 'receipt' OR ((credit_id IS NOT NULL) <> (return_id IS NOT NULL))),
  CHECK (kind = 'credit' OR (credit_id IS NULL AND return_id IS NULL)),
  CHECK (reversed = 0 OR (reversed_by IS NOT NULL AND reversal_reason IS NOT NULL AND reversed_on IS NOT NULL))
) STRICT;
CREATE INDEX sal_settlements_invoice ON sal_settlements (invoice_id, reversed);
CREATE INDEX sal_settlements_receipt ON sal_settlements (receipt_id, reversed);
CREATE INDEX sal_settlements_credit ON sal_settlements (credit_id, reversed);
CREATE INDEX sal_settlements_return ON sal_settlements (return_id, reversed);
CREATE TRIGGER sal_settlements_no_delete BEFORE DELETE ON sal_settlements BEGIN SELECT RAISE(ABORT, 'settlements are kept; reverse instead'); END;
CREATE TRIGGER sal_settlements_update_rules BEFORE UPDATE ON sal_settlements
BEGIN
  SELECT RAISE(ABORT, 'settlements change only by a documented reversal') WHERE NOT (OLD.reversed = 0 AND NEW.reversed = 1
    AND NEW.amount = OLD.amount AND NEW.invoice_id = OLD.invoice_id AND NEW.receipt_id IS OLD.receipt_id AND NEW.credit_id IS OLD.credit_id
    AND NEW.return_id IS OLD.return_id AND NEW.invoice_base = OLD.invoice_base AND NEW.source_base = OLD.source_base AND NEW.journal_id IS OLD.journal_id);
END;
-- لا تحصيل يتجاوز المستحق، ولا استخدام يتجاوز المصدر، ولا تخصيص بين عملتين (الدفاع الثاني بعد الخدمة)
CREATE TRIGGER sal_settlements_limits BEFORE INSERT ON sal_settlements
BEGIN
  SELECT RAISE(ABORT, 'settlement target must be a posted invoice or debit note') WHERE
    (SELECT total FROM sal_invoices WHERE id = NEW.invoice_id AND status = 'posted' AND kind IN ('invoice', 'debit_note')) IS NULL;
  SELECT RAISE(ABORT, 'settlement exceeds the invoice outstanding amount') WHERE dec_cmp(
    dec_add(ifnull((SELECT dec_sum(amount) FROM sal_settlements WHERE invoice_id = NEW.invoice_id AND reversed = 0), '0'), NEW.amount),
    (SELECT total FROM sal_invoices WHERE id = NEW.invoice_id)) > 0;
  SELECT RAISE(ABORT, 'settlement exceeds the receipt amount') WHERE NEW.kind = 'receipt' AND dec_cmp(
    dec_add(ifnull((SELECT dec_sum(amount) FROM sal_settlements WHERE receipt_id = NEW.receipt_id AND reversed = 0), '0'), NEW.amount),
    ifnull((SELECT amount FROM sal_receipts WHERE id = NEW.receipt_id AND status = 'posted'), '0')) > 0;
  SELECT RAISE(ABORT, 'settlement exceeds the credit note amount') WHERE NEW.credit_id IS NOT NULL AND dec_cmp(
    dec_add(ifnull((SELECT dec_sum(amount) FROM sal_settlements WHERE credit_id = NEW.credit_id AND reversed = 0), '0'), NEW.amount),
    ifnull((SELECT total FROM sal_invoices WHERE id = NEW.credit_id AND status = 'posted' AND kind = 'credit_note'), '0')) > 0;
  SELECT RAISE(ABORT, 'settlement exceeds the return amount') WHERE NEW.return_id IS NOT NULL AND dec_cmp(
    dec_add(ifnull((SELECT dec_sum(amount) FROM sal_settlements WHERE return_id = NEW.return_id AND reversed = 0), '0'), NEW.amount),
    ifnull((SELECT total FROM sal_returns WHERE id = NEW.return_id AND status = 'posted'), '0')) > 0;
  SELECT RAISE(ABORT, 'settlement currency and customer must match its documents') WHERE NEW.currency_id IS NOT (SELECT currency_id FROM sal_invoices WHERE id = NEW.invoice_id)
    OR NEW.customer_id IS NOT (SELECT customer_id FROM sal_invoices WHERE id = NEW.invoice_id)
    OR (NEW.receipt_id IS NOT NULL AND (NEW.currency_id IS NOT (SELECT currency_id FROM sal_receipts WHERE id = NEW.receipt_id) OR NEW.customer_id IS NOT (SELECT customer_id FROM sal_receipts WHERE id = NEW.receipt_id)))
    OR (NEW.credit_id IS NOT NULL AND (NEW.currency_id IS NOT (SELECT currency_id FROM sal_invoices WHERE id = NEW.credit_id) OR NEW.customer_id IS NOT (SELECT customer_id FROM sal_invoices WHERE id = NEW.credit_id)))
    OR (NEW.return_id IS NOT NULL AND (NEW.currency_id IS NOT (SELECT currency_id FROM sal_returns WHERE id = NEW.return_id) OR NEW.customer_id IS NOT (SELECT customer_id FROM sal_returns WHERE id = NEW.return_id)));
END;

-- ── الحساب الفرعي للعملاء: حركة لكل أثر على حساب العميل، مرتبطة بقيدها المرحّل (مبيعات أو خزينة) ──
CREATE TABLE sal_ar_entries (
  id          INTEGER PRIMARY KEY,
  entry_date  TEXT NOT NULL CHECK (date(entry_date) IS entry_date),
  due_date    TEXT CHECK (due_date IS NULL OR date(due_date) IS due_date),
  branch_id   INTEGER NOT NULL REFERENCES branches (id),
  customer_id INTEGER NOT NULL REFERENCES sal_customers (id),
  doc_kind    TEXT NOT NULL CHECK (doc_kind IN ('invoice', 'debit_note', 'credit_note', 'return', 'receipt', 'fx', 'bounce', 'reversal')),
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
CREATE INDEX sal_ar_entries_customer ON sal_ar_entries (customer_id, entry_date);
CREATE INDEX sal_ar_entries_account ON sal_ar_entries (account_id, branch_id, entry_date);
CREATE INDEX sal_ar_entries_doc ON sal_ar_entries (doc_kind, doc_id);
CREATE INDEX sal_ar_entries_journal ON sal_ar_entries (gl_source, journal_id);
CREATE TRIGGER sal_ar_entries_no_update BEFORE UPDATE ON sal_ar_entries BEGIN SELECT RAISE(ABORT, 'customer account entries are immutable; post a document instead'); END;
CREATE TRIGGER sal_ar_entries_no_delete BEFORE DELETE ON sal_ar_entries BEGIN SELECT RAISE(ABORT, 'customer account entries are immutable; post a document instead'); END;
-- كل حركة تتبع قيدًا مرحّلًا في الأستاذ على حسابها نفسه
CREATE TRIGGER sal_ar_entries_insert_rules BEFORE INSERT ON sal_ar_entries
BEGIN
  SELECT RAISE(ABORT, 'customer account entries follow a posted sales journal') WHERE NEW.gl_source = 'sales'
    AND NOT EXISTS (SELECT 1 FROM sal_journals j JOIN sal_gl_lines l ON l.journal_id = j.id WHERE j.id = NEW.journal_id AND j.gl_number IS NOT NULL AND l.account_id = NEW.account_id);
  SELECT RAISE(ABORT, 'customer account entries follow a posted treasury journal') WHERE NEW.gl_source = 'treasury'
    AND NOT EXISTS (SELECT 1 FROM trs_journals j JOIN trs_gl_lines l ON l.journal_id = j.id WHERE j.id = NEW.journal_id AND j.gl_number IS NOT NULL AND l.account_id = NEW.account_id);
END;

-- العميل المرتبط بمستندات أو حركات لا يُحذف (يُوقف فقط)
CREATE TRIGGER sal_customers_no_delete_used BEFORE DELETE ON sal_customers
WHEN EXISTS (SELECT 1 FROM sal_quotations WHERE customer_id = OLD.id) OR EXISTS (SELECT 1 FROM sal_orders WHERE customer_id = OLD.id)
  OR EXISTS (SELECT 1 FROM sal_invoices WHERE customer_id = OLD.id) OR EXISTS (SELECT 1 FROM sal_deliveries WHERE customer_id = OLD.id)
  OR EXISTS (SELECT 1 FROM sal_receipts WHERE customer_id = OLD.id) OR EXISTS (SELECT 1 FROM sal_returns WHERE customer_id = OLD.id)
  OR EXISTS (SELECT 1 FROM sal_ar_entries WHERE customer_id = OLD.id)
BEGIN SELECT RAISE(ABORT, 'customer has transactions; deactivate instead'); END;

-- ── منع تكرار الطلبات ──
CREATE TABLE sal_requests (
  idempotency_key TEXT PRIMARY KEY CHECK (length(idempotency_key) BETWEEN 8 AND 100),
  operation       TEXT NOT NULL CHECK (length(operation) BETWEEN 1 AND 40),
  user_id         INTEGER NOT NULL,
  result          TEXT NOT NULL CHECK (json_valid(result)),
  created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
) STRICT;
CREATE TRIGGER sal_requests_no_update BEFORE UPDATE ON sal_requests BEGIN SELECT RAISE(ABORT, 'requests are append-only'); END;
CREATE TRIGGER sal_requests_no_delete BEFORE DELETE ON sal_requests BEGIN SELECT RAISE(ABORT, 'requests are append-only'); END;

-- ── سلاسل الترقيم: لكل نوع، لكل فرع، لكل سنة مالية (التحصيل يحمل رقم سند القبض في الخزينة) ──
INSERT INTO document_series (code, doc_type, name_ar, name_en, prefix, is_default) VALUES
  ('SQT', 'sal_quotation',   'عروض أسعار المبيعات',          'Sales quotations',          'SQT', 1),
  ('SO',  'sal_order',       'أوامر البيع',                  'Sales orders',              'SO',  1),
  ('DLV', 'sal_delivery',    'مستندات تسليم المبيعات',       'Sales deliveries',          'DLV', 1),
  ('SIN', 'sal_invoice',     'فواتير المبيعات',              'Sales invoices',            'SIN', 1),
  ('SCN', 'sal_credit_note', 'إشعارات دائنة للعملاء',        'Customer credit notes',     'SCN', 1),
  ('SDN', 'sal_debit_note',  'إشعارات مدينة للعملاء',        'Customer debit notes',      'SDN', 1),
  ('SRT', 'sal_return',      'مردودات المبيعات',             'Sales returns',             'SRT', 1),
  ('SGL', 'sal_gl',          'قيود المبيعات',                'Sales journal entries',     'SGL', 1);

-- ── الأستاذ: مصدر ثامن (sales). يستبدل trigger المرحلة 9 دون تعديل ترحيلها (نفس القواعد حرفيًا + قواعد المصدر الجديد) ──
DROP TRIGGER gl_entries_insert_rules;
CREATE TRIGGER gl_entries_insert_rules BEFORE INSERT ON gl_entries
BEGIN
  SELECT RAISE(ABORT, 'unknown ledger source') WHERE NEW.source_type NOT IN ('journal', 'year_closing', 'carry_forward', 'inventory', 'purchasing', 'treasury', 'fixed_assets', 'sales');
  SELECT RAISE(ABORT, 'closing entries come from the year-end closing only') WHERE NEW.entry_kind = 'closing' AND NEW.source_type <> 'year_closing';
  SELECT RAISE(ABORT, 'group accounts cannot be posted to') WHERE (SELECT is_group FROM accounts WHERE id = NEW.account_id) IS NOT 0;
  SELECT RAISE(ABORT, 'posting period must be open and contain the posting date') WHERE NEW.source_type IN ('journal', 'inventory', 'purchasing', 'treasury', 'fixed_assets', 'sales') AND NOT EXISTS
    (SELECT 1 FROM fiscal_periods p WHERE p.id = NEW.fiscal_period_id AND p.fiscal_year_id = NEW.fiscal_year_id
       AND p.status = 'open' AND NEW.posting_date BETWEEN p.start_date AND p.end_date);
  SELECT RAISE(ABORT, 'fiscal year is closed for this branch') WHERE NEW.source_type IN ('journal', 'inventory', 'purchasing', 'treasury', 'fixed_assets', 'sales') AND EXISTS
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
  -- قيد الأصول الثابتة: قيد عادي، وسطر الأستاذ نسخة حرفية من سطر قيد أصول
  SELECT RAISE(ABORT, 'ledger line must match a line of the fixed asset journal') WHERE NEW.source_type = 'fixed_assets' AND NOT EXISTS
    (SELECT 1 FROM fa_journals j JOIN fa_gl_lines l ON l.journal_id = j.id
      WHERE j.id = NEW.source_id AND j.gl_number = NEW.doc_number AND j.branch_id = NEW.branch_id
        AND j.entry_date = NEW.posting_date AND j.fiscal_period_id = NEW.fiscal_period_id AND NEW.entry_kind = 'normal'
        AND l.id = NEW.source_line_id AND l.account_id = NEW.account_id AND l.cost_center_id IS NEW.cost_center_id
        AND l.currency_id = NEW.currency_id AND l.rate = NEW.rate AND l.rate_source = NEW.rate_source
        AND l.debit_fc = NEW.debit_fc AND l.credit_fc = NEW.credit_fc AND l.debit = NEW.debit AND l.credit = NEW.credit);
  -- [م10] قيد المبيعات: قيد عادي، وسطر الأستاذ نسخة حرفية من سطر قيد مبيعات
  SELECT RAISE(ABORT, 'ledger line must match a line of the sales journal') WHERE NEW.source_type = 'sales' AND NOT EXISTS
    (SELECT 1 FROM sal_journals j JOIN sal_gl_lines l ON l.journal_id = j.id
      WHERE j.id = NEW.source_id AND j.gl_number = NEW.doc_number AND j.branch_id = NEW.branch_id
        AND j.entry_date = NEW.posting_date AND j.fiscal_period_id = NEW.fiscal_period_id AND NEW.entry_kind = 'normal'
        AND l.id = NEW.source_line_id AND l.account_id = NEW.account_id AND l.cost_center_id IS NEW.cost_center_id
        AND l.currency_id = NEW.currency_id AND l.rate = NEW.rate AND l.rate_source = NEW.rate_source
        AND l.debit_fc = NEW.debit_fc AND l.credit_fc = NEW.credit_fc AND l.debit = NEW.debit AND l.credit = NEW.credit);
END;

-- TAYL Phase 9 (1.0.0) — الأصول الثابتة: الدليل والتصنيفات، الاقتناء والرسملة والمشروعات تحت التنفيذ، الإهلاك، التحسينات،
-- انخفاض القيمة، النقل، الاستبعاد والبيع، جرد الأصول.
-- لا تُعدَّل بعد التطبيق؛ أي تغيير = ترحيل جديد. لا تكلفة ولا مجمع ولا قيمة دفترية مخزنة في سجل الأصل: كلها مشتقة من fa_txns
-- المرتبطة بقيودها. التقديرات (العمر/التخريدية/الطريقة) سجل تاريخي fa_estimates (تغيير التقدير للمستقبل لا يعيد كتابة الماضي).
-- كل قيد عبر services.ledger.post() (مصدر سابع fixed_assets).

-- ── الإعدادات (صف واحد) ──
CREATE TABLE fa_settings (
  id                         INTEGER PRIMARY KEY CHECK (id = 1),
  convention                 TEXT NOT NULL DEFAULT 'daily' CHECK (convention IN ('daily', 'full_month', 'next_month')),   -- بداية/نهاية الإهلاك خلال الشهر
  idle_policy                TEXT NOT NULL DEFAULT 'continue' CHECK (idle_policy IN ('continue', 'suspend')),             -- الأصل المتوقف مؤقتًا
  require_approval           INTEGER NOT NULL DEFAULT 0 CHECK (require_approval IN (0, 1)),
  cip_account_id             INTEGER REFERENCES accounts (id),     -- أصول/مشروعات تحت التنفيذ
  interbranch_account_id     INTEGER REFERENCES accounts (id),     -- وسيط النقل بين الفروع (الأستاذ قيد لكل فرع)
  disposal_clearing_account_id INTEGER REFERENCES accounts (id),   -- مقابل البيع الافتراضي (يُحصَّل لاحقًا بسند قبض الخزينة)
  updated_at                 TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
) STRICT;
INSERT INTO fa_settings (id) VALUES (1);
CREATE TRIGGER fa_settings_no_delete BEFORE DELETE ON fa_settings BEGIN SELECT RAISE(ABORT, 'fixed asset settings row is fixed'); END;

-- ── الإدارات والأقسام والمواقع ──
CREATE TABLE fa_locations (
  id         INTEGER PRIMARY KEY,
  kind       TEXT NOT NULL CHECK (kind IN ('department', 'section', 'location')),
  code       TEXT NOT NULL CHECK (length(code) BETWEEN 1 AND 30),
  name_ar    TEXT NOT NULL CHECK (length(name_ar) BETWEEN 1 AND 200),
  name_en    TEXT NOT NULL CHECK (length(name_en) BETWEEN 1 AND 200),
  branch_id  INTEGER REFERENCES branches (id),
  is_active  INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  description TEXT CHECK (description IS NULL OR length(description) <= 500),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  UNIQUE (kind, code)
) STRICT;

-- ── التصنيفات ──
CREATE TABLE fa_categories (
  id                          INTEGER PRIMARY KEY,
  code                        TEXT NOT NULL UNIQUE CHECK (length(code) BETWEEN 1 AND 30),
  name_ar                     TEXT NOT NULL CHECK (length(name_ar) BETWEEN 1 AND 200),
  name_en                     TEXT NOT NULL CHECK (length(name_en) BETWEEN 1 AND 200),
  method                      TEXT NOT NULL CHECK (method IN ('straight_line', 'reducing_balance', 'none')),   -- none = لا إهلاك (الأراضي)
  useful_life_months          INTEGER CHECK (useful_life_months IS NULL OR useful_life_months BETWEEN 1 AND 1200),
  rate                        TEXT CHECK (rate IS NULL OR ((rate <> '0' AND (rate = '0' OR ((rate GLOB '[1-9]*' OR rate GLOB '0.[0-9]*') AND rate NOT GLOB '*[^0-9.]*' AND rate NOT GLOB '*.*.*' AND rate NOT GLOB '*.' AND rate NOT GLOB '*.*0' AND (instr(rate, '.') = 0 OR length(rate) - instr(rate, '.') <= 4) AND (CASE WHEN instr(rate, '.') = 0 THEN length(rate) ELSE instr(rate, '.') - 1 END) <= 3))))),        -- نسبة سنوية للقسط المتناقص
  salvage_pct                 TEXT CHECK (salvage_pct IS NULL OR ((salvage_pct = '0' OR ((salvage_pct GLOB '[1-9]*' OR salvage_pct GLOB '0.[0-9]*') AND salvage_pct NOT GLOB '*[^0-9.]*' AND salvage_pct NOT GLOB '*.*.*' AND salvage_pct NOT GLOB '*.' AND salvage_pct NOT GLOB '*.*0' AND (instr(salvage_pct, '.') = 0 OR length(salvage_pct) - instr(salvage_pct, '.') <= 4) AND (CASE WHEN instr(salvage_pct, '.') = 0 THEN length(salvage_pct) ELSE instr(salvage_pct, '.') - 1 END) <= 3)))),
  asset_account_id            INTEGER NOT NULL REFERENCES accounts (id),
  accum_account_id            INTEGER REFERENCES accounts (id),
  expense_account_id          INTEGER REFERENCES accounts (id),
  impairment_loss_account_id  INTEGER REFERENCES accounts (id),
  accum_impairment_account_id INTEGER REFERENCES accounts (id),   -- فارغ = مجمع الإهلاك
  disposal_account_id         INTEGER REFERENCES accounts (id),   -- أرباح/خسائر الاستبعاد
  is_active                   INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  description                 TEXT CHECK (description IS NULL OR length(description) <= 500),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  CHECK (method = 'none' OR (useful_life_months IS NOT NULL AND accum_account_id IS NOT NULL AND expense_account_id IS NOT NULL)),
  CHECK (method <> 'reducing_balance' OR rate IS NOT NULL)
) STRICT;

-- ── المشروعات تحت التنفيذ (CIP) ──
CREATE TABLE fa_projects (
  id             INTEGER PRIMARY KEY,
  code           TEXT NOT NULL UNIQUE CHECK (length(code) BETWEEN 1 AND 30),
  name_ar        TEXT NOT NULL CHECK (length(name_ar) BETWEEN 1 AND 200),
  name_en        TEXT NOT NULL CHECK (length(name_en) BETWEEN 1 AND 200),
  branch_id      INTEGER NOT NULL REFERENCES branches (id),
  cost_center_id INTEGER REFERENCES cost_centers (id),
  cip_account_id INTEGER NOT NULL REFERENCES accounts (id),
  start_date     TEXT NOT NULL CHECK (date(start_date) IS start_date),
  status         TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'capitalized', 'cancelled')),
  description    TEXT CHECK (description IS NULL OR length(description) <= 500),
  created_by INTEGER NOT NULL, created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
) STRICT;
CREATE TRIGGER fa_projects_no_delete BEFORE DELETE ON fa_projects WHEN EXISTS (SELECT 1 FROM fa_project_txns WHERE project_id = OLD.id)
BEGIN SELECT RAISE(ABORT, 'project has cost movements'); END;
CREATE TRIGGER fa_projects_locked BEFORE UPDATE OF branch_id, cip_account_id ON fa_projects WHEN EXISTS (SELECT 1 FROM fa_project_txns WHERE project_id = OLD.id)
BEGIN SELECT RAISE(ABORT, 'project with cost movements: branch and account are fixed'); END;

-- ── الأصول ──
CREATE TABLE fa_assets (
  id                          INTEGER PRIMARY KEY,
  code                        TEXT NOT NULL UNIQUE CHECK (length(code) BETWEEN 1 AND 40),
  name_ar                     TEXT NOT NULL CHECK (length(name_ar) BETWEEN 1 AND 200),
  name_en                     TEXT NOT NULL CHECK (length(name_en) BETWEEN 1 AND 200),
  description                 TEXT CHECK (description IS NULL OR length(description) <= 1000),
  category_id                 INTEGER NOT NULL REFERENCES fa_categories (id),
  parent_id                   INTEGER REFERENCES fa_assets (id),
  serial_no                   TEXT CHECK (serial_no IS NULL OR length(serial_no) <= 100),
  manufacturer                TEXT CHECK (manufacturer IS NULL OR length(manufacturer) <= 120),
  model                       TEXT CHECK (model IS NULL OR length(model) <= 120),
  purchase_date               TEXT CHECK (purchase_date IS NULL OR date(purchase_date) IS purchase_date),
  receipt_date                TEXT CHECK (receipt_date IS NULL OR date(receipt_date) IS receipt_date),
  ready_date                  TEXT CHECK (ready_date IS NULL OR date(ready_date) IS ready_date),
  dep_start_date              TEXT CHECK (dep_start_date IS NULL OR date(dep_start_date) IS dep_start_date),
  branch_id                   INTEGER NOT NULL REFERENCES branches (id),
  department_id               INTEGER REFERENCES fa_locations (id),
  section_id                  INTEGER REFERENCES fa_locations (id),
  location_id                 INTEGER REFERENCES fa_locations (id),
  cost_center_id              INTEGER REFERENCES cost_centers (id),
  custodian                   TEXT CHECK (custodian IS NULL OR length(custodian) <= 120),
  custodian_user_id           INTEGER REFERENCES users (id),
  supplier_id                 INTEGER REFERENCES pur_suppliers (id),
  invoice_no                  TEXT CHECK (invoice_no IS NULL OR length(invoice_no) <= 60),
  acquisition_ref             TEXT CHECK (acquisition_ref IS NULL OR length(acquisition_ref) <= 60),
  project_id                  INTEGER REFERENCES fa_projects (id),
  asset_account_id            INTEGER NOT NULL REFERENCES accounts (id),
  accum_account_id            INTEGER REFERENCES accounts (id),
  expense_account_id          INTEGER REFERENCES accounts (id),
  impairment_loss_account_id  INTEGER REFERENCES accounts (id),
  accum_impairment_account_id INTEGER REFERENCES accounts (id),
  disposal_account_id         INTEGER REFERENCES accounts (id),
  status                      TEXT NOT NULL DEFAULT 'under_construction'
                              CHECK (status IN ('under_construction', 'ready', 'active', 'idle', 'disposed', 'sold', 'cancelled')),
  notes                       TEXT CHECK (notes IS NULL OR length(notes) <= 1000),
  created_by INTEGER NOT NULL, created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  CHECK (parent_id IS NULL OR parent_id <> id),
  CHECK (dep_start_date IS NULL OR ready_date IS NOT NULL)
) STRICT;
CREATE INDEX fa_assets_category ON fa_assets (category_id);
CREATE INDEX fa_assets_branch ON fa_assets (branch_id, status);
CREATE INDEX fa_assets_location ON fa_assets (location_id);
CREATE INDEX fa_assets_cc ON fa_assets (cost_center_id);
CREATE INDEX fa_assets_name ON fa_assets (name_ar);
-- لا حذف لأصل له حركات؛ الحسابات وتاريخ بدء الإهلاك ثابتة بعد الحركات؛ الحالات النهائية لا تعود
CREATE TRIGGER fa_assets_no_delete BEFORE DELETE ON fa_assets WHEN EXISTS (SELECT 1 FROM fa_txns WHERE asset_id = OLD.id)
BEGIN SELECT RAISE(ABORT, 'asset has movements; it cannot be deleted'); END;
CREATE TRIGGER fa_assets_accounts_locked BEFORE UPDATE OF asset_account_id, accum_account_id, expense_account_id, impairment_loss_account_id, accum_impairment_account_id, category_id ON fa_assets
WHEN EXISTS (SELECT 1 FROM fa_txns WHERE asset_id = OLD.id)
BEGIN SELECT RAISE(ABORT, 'asset with movements: category and accounts are fixed'); END;
CREATE TRIGGER fa_assets_dep_start_locked BEFORE UPDATE OF dep_start_date, ready_date ON fa_assets
WHEN EXISTS (SELECT 1 FROM fa_dep_lines WHERE asset_id = OLD.id AND active = 1)
BEGIN SELECT RAISE(ABORT, 'depreciation started: ready and depreciation start dates are fixed'); END;
CREATE TRIGGER fa_assets_branch_by_transfer BEFORE UPDATE OF branch_id ON fa_assets
WHEN EXISTS (SELECT 1 FROM fa_txns WHERE asset_id = OLD.id) AND NOT EXISTS (SELECT 1 FROM fa_transfers WHERE asset_id = OLD.id AND status = 'posting' AND to_branch_id = NEW.branch_id)
BEGIN SELECT RAISE(ABORT, 'asset branch changes only through a transfer document'); END;
CREATE TRIGGER fa_assets_status_rules BEFORE UPDATE OF status ON fa_assets WHEN NEW.status <> OLD.status
BEGIN
  SELECT RAISE(ABORT, 'invalid asset status transition') WHERE
    OLD.status = 'cancelled'
    -- مستبعد/مباع نهائي؛ يعود فقط بعكس مستند الاستبعاد (لا مستند استبعاد مرحّل قائم) إلى حالة تشغيلية
    OR (OLD.status IN ('disposed', 'sold') AND (NEW.status NOT IN ('ready', 'active', 'idle')
        OR EXISTS (SELECT 1 FROM fa_documents WHERE asset_id = OLD.id AND kind = 'disposal' AND status = 'posted')))
    OR (NEW.status = 'cancelled' AND (OLD.status NOT IN ('under_construction', 'ready') OR EXISTS (SELECT 1 FROM fa_txns WHERE asset_id = OLD.id AND reversed_by IS NULL AND kind <> 'reversal')))
    OR (NEW.status IN ('active', 'idle') AND OLD.status = 'under_construction')
    OR (NEW.status IN ('disposed', 'sold') AND OLD.status NOT IN ('ready', 'active', 'idle'))
    OR (NEW.status = 'under_construction' AND OLD.status <> 'ready');
END;

-- ── التقديرات (العمر، التخريدية، الطريقة، المعدل) — سجل تاريخي؛ التعديل المباشر مسموح قبل بدء الإهلاك فقط ──
CREATE TABLE fa_estimates (
  id                 INTEGER PRIMARY KEY,
  asset_id           INTEGER NOT NULL REFERENCES fa_assets (id),
  effective_date     TEXT NOT NULL CHECK (date(effective_date) IS effective_date),
  method             TEXT NOT NULL CHECK (method IN ('straight_line', 'reducing_balance', 'none')),
  useful_life_months INTEGER CHECK (useful_life_months IS NULL OR useful_life_months BETWEEN 1 AND 1200),
  rate               TEXT CHECK (rate IS NULL OR ((rate <> '0' AND (rate = '0' OR ((rate GLOB '[1-9]*' OR rate GLOB '0.[0-9]*') AND rate NOT GLOB '*[^0-9.]*' AND rate NOT GLOB '*.*.*' AND rate NOT GLOB '*.' AND rate NOT GLOB '*.*0' AND (instr(rate, '.') = 0 OR length(rate) - instr(rate, '.') <= 4) AND (CASE WHEN instr(rate, '.') = 0 THEN length(rate) ELSE instr(rate, '.') - 1 END) <= 3))))),
  salvage            TEXT NOT NULL DEFAULT '0' CHECK ((salvage = '0' OR ((salvage GLOB '[1-9]*' OR salvage GLOB '0.[0-9]*') AND salvage NOT GLOB '*[^0-9.]*' AND salvage NOT GLOB '*.*.*' AND salvage NOT GLOB '*.' AND salvage NOT GLOB '*.*0' AND (instr(salvage, '.') = 0 OR length(salvage) - instr(salvage, '.') <= 8) AND (CASE WHEN instr(salvage, '.') = 0 THEN length(salvage) ELSE instr(salvage, '.') - 1 END) <= 20))),
  doc_id             INTEGER REFERENCES fa_documents (id),
  created_by INTEGER NOT NULL, created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  CHECK (method = 'none' OR useful_life_months IS NOT NULL),
  CHECK (method <> 'reducing_balance' OR rate IS NOT NULL)
) STRICT;
CREATE INDEX fa_estimates_asset ON fa_estimates (asset_id, effective_date, id);
CREATE TRIGGER fa_estimates_no_delete BEFORE DELETE ON fa_estimates WHEN EXISTS (SELECT 1 FROM fa_dep_lines WHERE asset_id = OLD.asset_id AND active = 1)
BEGIN SELECT RAISE(ABORT, 'estimates are kept once depreciation started'); END;
CREATE TRIGGER fa_estimates_update_rules BEFORE UPDATE ON fa_estimates WHEN EXISTS (SELECT 1 FROM fa_dep_lines WHERE asset_id = OLD.asset_id AND active = 1)
BEGIN SELECT RAISE(ABORT, 'depreciation started: change estimates through an estimate change document'); END;

-- ── قيود الأصول: رأس لكل قيد يُرسل إلى services.ledger.post() وسطوره كما أُرسلت ──
CREATE TABLE fa_journals (
  id               INTEGER PRIMARY KEY,
  source_kind      TEXT NOT NULL CHECK (source_kind IN ('document', 'depreciation', 'transfer', 'reversal')),
  source_id        INTEGER NOT NULL,
  branch_id        INTEGER NOT NULL REFERENCES branches (id),
  entry_date       TEXT NOT NULL CHECK (date(entry_date) IS entry_date),
  description      TEXT NOT NULL CHECK (length(description) BETWEEN 1 AND 300),
  reverses_id      INTEGER UNIQUE REFERENCES fa_journals (id),
  gl_number        TEXT UNIQUE CHECK (gl_number IS NULL OR length(gl_number) BETWEEN 3 AND 80),
  gl_total         TEXT CHECK (gl_total IS NULL OR ((gl_total = '0' OR ((gl_total GLOB '[1-9]*' OR gl_total GLOB '0.[0-9]*') AND gl_total NOT GLOB '*[^0-9.]*' AND gl_total NOT GLOB '*.*.*' AND gl_total NOT GLOB '*.' AND gl_total NOT GLOB '*.*0' AND (instr(gl_total, '.') = 0 OR length(gl_total) - instr(gl_total, '.') <= 8) AND (CASE WHEN instr(gl_total, '.') = 0 THEN length(gl_total) ELSE instr(gl_total, '.') - 1 END) <= 20)))),
  fiscal_period_id INTEGER REFERENCES fiscal_periods (id),
  created_by       INTEGER NOT NULL,
  created_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  CHECK ((gl_number IS NULL) = (gl_total IS NULL))
) STRICT;
CREATE INDEX fa_journals_source ON fa_journals (source_kind, source_id);
CREATE TRIGGER fa_journals_no_delete BEFORE DELETE ON fa_journals BEGIN SELECT RAISE(ABORT, 'fixed asset journals are immutable'); END;
CREATE TRIGGER fa_journals_update_rules BEFORE UPDATE ON fa_journals
BEGIN
  SELECT RAISE(ABORT, 'fixed asset journals are immutable') WHERE NOT (OLD.gl_number IS NULL AND NEW.gl_number IS NOT NULL
    AND NEW.source_kind = OLD.source_kind AND NEW.source_id = OLD.source_id AND NEW.branch_id = OLD.branch_id AND NEW.entry_date = OLD.entry_date AND NEW.reverses_id IS OLD.reverses_id);
END;
CREATE TABLE fa_gl_lines (
  id             INTEGER PRIMARY KEY,
  journal_id     INTEGER NOT NULL REFERENCES fa_journals (id),
  line_no        INTEGER NOT NULL CHECK (line_no >= 1),
  role           TEXT NOT NULL CHECK (role IN ('asset', 'accum', 'expense', 'impairment_loss', 'accum_impairment', 'disposal', 'counter', 'cip', 'interbranch', 'proceeds', 'selling_expenses', 'maintenance')),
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
CREATE INDEX fa_gl_lines_journal ON fa_gl_lines (journal_id);
CREATE TRIGGER fa_gl_lines_insert_rules BEFORE INSERT ON fa_gl_lines
WHEN NOT EXISTS (SELECT 1 FROM fa_journals WHERE id = NEW.journal_id AND gl_number IS NULL)
BEGIN SELECT RAISE(ABORT, 'fixed asset journal lines are written while posting only'); END;
CREATE TRIGGER fa_gl_lines_no_update BEFORE UPDATE ON fa_gl_lines BEGIN SELECT RAISE(ABORT, 'fixed asset journal lines are immutable'); END;
CREATE TRIGGER fa_gl_lines_no_delete BEFORE DELETE ON fa_gl_lines BEGIN SELECT RAISE(ABORT, 'fixed asset journal lines are immutable'); END;

-- ── مستندات الأصول: اقتناء، تكلفة مشروع، رسملة، تحسين/مصروف، انخفاض قيمة وعكسه، تغيير تقدير، استبعاد ──
CREATE TABLE fa_documents (
  id                  INTEGER PRIMARY KEY,
  kind                TEXT NOT NULL CHECK (kind IN ('acquisition', 'project_cost', 'capitalization', 'improvement', 'impairment', 'impairment_reversal', 'estimate_change', 'disposal')),
  number              TEXT UNIQUE CHECK (number IS NULL OR length(number) BETWEEN 3 AND 80),
  series_id           INTEGER REFERENCES document_series (id),
  fiscal_year_id      INTEGER REFERENCES fiscal_years (id),
  status              TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'submitted', 'approved', 'posted', 'reversed', 'cancelled')),
  branch_id           INTEGER NOT NULL REFERENCES branches (id),
  doc_date            TEXT NOT NULL CHECK (date(doc_date) IS doc_date),
  asset_id            INTEGER REFERENCES fa_assets (id),
  project_id          INTEGER REFERENCES fa_projects (id),
  currency_id         INTEGER NOT NULL REFERENCES currencies (id),
  rate                TEXT NOT NULL DEFAULT '1' CHECK ((rate <> '0' AND (rate = '0' OR ((rate GLOB '[1-9]*' OR rate GLOB '0.[0-9]*') AND rate NOT GLOB '*[^0-9.]*' AND rate NOT GLOB '*.*.*' AND rate NOT GLOB '*.' AND rate NOT GLOB '*.*0' AND (instr(rate, '.') = 0 OR length(rate) - instr(rate, '.') <= 12) AND (CASE WHEN instr(rate, '.') = 0 THEN length(rate) ELSE instr(rate, '.') - 1 END) <= 12)))),
  rate_source         TEXT NOT NULL DEFAULT 'base' CHECK (rate_source IN ('base', 'table', 'manual')),
  rate_reason         TEXT CHECK (rate_reason IS NULL OR length(rate_reason) BETWEEN 3 AND 300),
  amount              TEXT NOT NULL DEFAULT '0' CHECK ((amount = '0' OR ((amount GLOB '[1-9]*' OR amount GLOB '0.[0-9]*') AND amount NOT GLOB '*[^0-9.]*' AND amount NOT GLOB '*.*.*' AND amount NOT GLOB '*.' AND amount NOT GLOB '*.*0' AND (instr(amount, '.') = 0 OR length(amount) - instr(amount, '.') <= 8) AND (CASE WHEN instr(amount, '.') = 0 THEN length(amount) ELSE instr(amount, '.') - 1 END) <= 20))),           -- بعملة المستند
  base_amount         TEXT CHECK (base_amount IS NULL OR ((base_amount = '0' OR ((base_amount GLOB '[1-9]*' OR base_amount GLOB '0.[0-9]*') AND base_amount NOT GLOB '*[^0-9.]*' AND base_amount NOT GLOB '*.*.*' AND base_amount NOT GLOB '*.' AND base_amount NOT GLOB '*.*0' AND (instr(base_amount, '.') = 0 OR length(base_amount) - instr(base_amount, '.') <= 8) AND (CASE WHEN instr(base_amount, '.') = 0 THEN length(base_amount) ELSE instr(base_amount, '.') - 1 END) <= 20)))),
  counter_account_id  INTEGER REFERENCES accounts (id),
  cost_center_id      INTEGER REFERENCES cost_centers (id),
  pur_invoice_line_id INTEGER REFERENCES pur_invoice_lines (id),                     -- من فاتورة مشتريات مرحّلة: بلا قيد جديد
  capitalize          INTEGER CHECK (capitalize IS NULL OR capitalize IN (0, 1)),    -- التحسين: رأسمالي/تشغيلي
  improvement_type    TEXT CHECK (improvement_type IS NULL OR improvement_type IN ('addition', 'improvement', 'component_replacement', 'life_extension', 'capacity_increase', 'maintenance')),
  life_extension_months INTEGER CHECK (life_extension_months IS NULL OR life_extension_months BETWEEN 0 AND 1200),
  expense_account_id  INTEGER REFERENCES accounts (id),                               -- التحسين التشغيلي: حساب مصروف الصيانة
  new_method          TEXT CHECK (new_method IS NULL OR new_method IN ('straight_line', 'reducing_balance', 'none')),
  new_life_months     INTEGER CHECK (new_life_months IS NULL OR new_life_months BETWEEN 1 AND 1200),
  new_rate            TEXT CHECK (new_rate IS NULL OR ((new_rate <> '0' AND (new_rate = '0' OR ((new_rate GLOB '[1-9]*' OR new_rate GLOB '0.[0-9]*') AND new_rate NOT GLOB '*[^0-9.]*' AND new_rate NOT GLOB '*.*.*' AND new_rate NOT GLOB '*.' AND new_rate NOT GLOB '*.*0' AND (instr(new_rate, '.') = 0 OR length(new_rate) - instr(new_rate, '.') <= 4) AND (CASE WHEN instr(new_rate, '.') = 0 THEN length(new_rate) ELSE instr(new_rate, '.') - 1 END) <= 3))))),
  new_salvage         TEXT CHECK (new_salvage IS NULL OR ((new_salvage = '0' OR ((new_salvage GLOB '[1-9]*' OR new_salvage GLOB '0.[0-9]*') AND new_salvage NOT GLOB '*[^0-9.]*' AND new_salvage NOT GLOB '*.*.*' AND new_salvage NOT GLOB '*.' AND new_salvage NOT GLOB '*.*0' AND (instr(new_salvage, '.') = 0 OR length(new_salvage) - instr(new_salvage, '.') <= 8) AND (CASE WHEN instr(new_salvage, '.') = 0 THEN length(new_salvage) ELSE instr(new_salvage, '.') - 1 END) <= 20)))),
  recoverable_amount  TEXT CHECK (recoverable_amount IS NULL OR ((recoverable_amount = '0' OR ((recoverable_amount GLOB '[1-9]*' OR recoverable_amount GLOB '0.[0-9]*') AND recoverable_amount NOT GLOB '*[^0-9.]*' AND recoverable_amount NOT GLOB '*.*.*' AND recoverable_amount NOT GLOB '*.' AND recoverable_amount NOT GLOB '*.*0' AND (instr(recoverable_amount, '.') = 0 OR length(recoverable_amount) - instr(recoverable_amount, '.') <= 8) AND (CASE WHEN instr(recoverable_amount, '.') = 0 THEN length(recoverable_amount) ELSE instr(recoverable_amount, '.') - 1 END) <= 20)))),
  disposal_reason     TEXT CHECK (disposal_reason IS NULL OR disposal_reason IN ('sale', 'damage', 'loss', 'scrap', 'donation', 'other')),
  proceeds            TEXT CHECK (proceeds IS NULL OR ((proceeds = '0' OR ((proceeds GLOB '[1-9]*' OR proceeds GLOB '0.[0-9]*') AND proceeds NOT GLOB '*[^0-9.]*' AND proceeds NOT GLOB '*.*.*' AND proceeds NOT GLOB '*.' AND proceeds NOT GLOB '*.*0' AND (instr(proceeds, '.') = 0 OR length(proceeds) - instr(proceeds, '.') <= 8) AND (CASE WHEN instr(proceeds, '.') = 0 THEN length(proceeds) ELSE instr(proceeds, '.') - 1 END) <= 20)))),
  selling_expenses    TEXT CHECK (selling_expenses IS NULL OR ((selling_expenses = '0' OR ((selling_expenses GLOB '[1-9]*' OR selling_expenses GLOB '0.[0-9]*') AND selling_expenses NOT GLOB '*[^0-9.]*' AND selling_expenses NOT GLOB '*.*.*' AND selling_expenses NOT GLOB '*.' AND selling_expenses NOT GLOB '*.*0' AND (instr(selling_expenses, '.') = 0 OR length(selling_expenses) - instr(selling_expenses, '.') <= 8) AND (CASE WHEN instr(selling_expenses, '.') = 0 THEN length(selling_expenses) ELSE instr(selling_expenses, '.') - 1 END) <= 20)))),
  proceeds_account_id INTEGER REFERENCES accounts (id),
  expenses_account_id INTEGER REFERENCES accounts (id),
  ready_date          TEXT CHECK (ready_date IS NULL OR date(ready_date) IS ready_date),
  supplier_id         INTEGER REFERENCES pur_suppliers (id),
  invoice_no          TEXT CHECK (invoice_no IS NULL OR length(invoice_no) <= 60),
  reason              TEXT CHECK (reason IS NULL OR length(reason) <= 1000),
  supporting_docs     TEXT CHECK (supporting_docs IS NULL OR length(supporting_docs) <= 500),
  details             TEXT CHECK (details IS NULL OR json_valid(details)),         -- لقطة الحساب عند الترحيل
  journal_id          INTEGER REFERENCES fa_journals (id),
  reversal_journal_id INTEGER REFERENCES fa_journals (id),
  reversal_reason     TEXT CHECK (reversal_reason IS NULL OR length(reversal_reason) BETWEEN 3 AND 500),
  notes               TEXT CHECK (notes IS NULL OR length(notes) <= 1000),
  created_by INTEGER NOT NULL, created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  submitted_by INTEGER, submitted_at TEXT, approved_by INTEGER, approved_at TEXT, posted_by INTEGER, posted_at TEXT,
  reversed_by INTEGER, reversed_at TEXT, cancelled_by INTEGER, cancelled_at TEXT,
  CHECK (status NOT IN ('posted', 'reversed') OR number IS NOT NULL),
  CHECK (kind NOT IN ('acquisition', 'improvement', 'impairment', 'impairment_reversal', 'estimate_change', 'disposal') OR asset_id IS NOT NULL),
  CHECK (kind NOT IN ('project_cost', 'capitalization') OR project_id IS NOT NULL)
) STRICT;
CREATE INDEX fa_documents_asset ON fa_documents (asset_id, kind, status);
CREATE INDEX fa_documents_kind ON fa_documents (kind, status, doc_date);
-- سطر فاتورة المشتريات يُستخدم لأصل/مشروع واحد فقط (لا رسملة مكررة)
CREATE UNIQUE INDEX fa_documents_pur_line ON fa_documents (pur_invoice_line_id) WHERE pur_invoice_line_id IS NOT NULL AND status NOT IN ('cancelled', 'reversed');
-- استبعاد واحد فعال لكل أصل
CREATE UNIQUE INDEX fa_documents_one_disposal ON fa_documents (asset_id) WHERE kind = 'disposal' AND status NOT IN ('cancelled', 'reversed');
CREATE TRIGGER fa_documents_no_delete BEFORE DELETE ON fa_documents BEGIN SELECT RAISE(ABORT, 'documents cannot be deleted; cancel the draft instead'); END;
CREATE TRIGGER fa_documents_frozen BEFORE UPDATE ON fa_documents WHEN OLD.status IN ('posted', 'reversed', 'cancelled')
BEGIN
  SELECT RAISE(ABORT, 'posted documents are immutable; reverse instead') WHERE NOT (OLD.status = 'posted' AND NEW.status = 'reversed'
    AND NEW.amount = OLD.amount AND NEW.base_amount IS OLD.base_amount AND NEW.asset_id IS OLD.asset_id AND NEW.doc_date = OLD.doc_date AND NEW.journal_id IS OLD.journal_id);
END;

-- توزيع الرسملة على الأصول الناتجة
CREATE TABLE fa_cap_lines (
  id        INTEGER PRIMARY KEY,
  doc_id    INTEGER NOT NULL REFERENCES fa_documents (id),
  asset_id  INTEGER NOT NULL REFERENCES fa_assets (id),
  amount    TEXT NOT NULL CHECK ((amount <> '0' AND (amount = '0' OR ((amount GLOB '[1-9]*' OR amount GLOB '0.[0-9]*') AND amount NOT GLOB '*[^0-9.]*' AND amount NOT GLOB '*.*.*' AND amount NOT GLOB '*.' AND amount NOT GLOB '*.*0' AND (instr(amount, '.') = 0 OR length(amount) - instr(amount, '.') <= 8) AND (CASE WHEN instr(amount, '.') = 0 THEN length(amount) ELSE instr(amount, '.') - 1 END) <= 20)))),
  UNIQUE (doc_id, asset_id)
) STRICT;
CREATE TRIGGER fa_cap_lines_no_change BEFORE UPDATE ON fa_cap_lines WHEN (SELECT status FROM fa_documents WHERE id = OLD.doc_id) IN ('posted', 'reversed')
BEGIN SELECT RAISE(ABORT, 'capitalization lines of a posted document are immutable'); END;
CREATE TRIGGER fa_cap_lines_no_delete BEFORE DELETE ON fa_cap_lines WHEN (SELECT status FROM fa_documents WHERE id = OLD.doc_id) IN ('posted', 'reversed')
BEGIN SELECT RAISE(ABORT, 'capitalization lines of a posted document are immutable'); END;

-- ── حركات الأصل: التكلفة ومجمع الإهلاك وانخفاض القيمة (بإشارة) — مصدر كل الأرصدة؛ كل حركة مرتبطة بقيدها ──
CREATE TABLE fa_txns (
  id             INTEGER PRIMARY KEY,
  asset_id       INTEGER NOT NULL REFERENCES fa_assets (id),
  branch_id      INTEGER NOT NULL REFERENCES branches (id),
  txn_date       TEXT NOT NULL CHECK (date(txn_date) IS txn_date),
  kind           TEXT NOT NULL CHECK (kind IN ('acquisition', 'capitalization', 'improvement', 'depreciation', 'impairment', 'impairment_reversal', 'disposal', 'transfer_out', 'transfer_in', 'reversal')),
  cost           TEXT NOT NULL DEFAULT '0' CHECK (((cost = '0' OR ((cost GLOB '[1-9]*' OR cost GLOB '0.[0-9]*') AND cost NOT GLOB '*[^0-9.]*' AND cost NOT GLOB '*.*.*' AND cost NOT GLOB '*.' AND cost NOT GLOB '*.*0' AND (instr(cost, '.') = 0 OR length(cost) - instr(cost, '.') <= 8) AND (CASE WHEN instr(cost, '.') = 0 THEN length(cost) ELSE instr(cost, '.') - 1 END) <= 20)) OR (cost GLOB '-*' AND substr(cost, 2) <> '0' AND (substr(cost, 2) = '0' OR ((substr(cost, 2) GLOB '[1-9]*' OR substr(cost, 2) GLOB '0.[0-9]*') AND substr(cost, 2) NOT GLOB '*[^0-9.]*' AND substr(cost, 2) NOT GLOB '*.*.*' AND substr(cost, 2) NOT GLOB '*.' AND substr(cost, 2) NOT GLOB '*.*0' AND (instr(substr(cost, 2), '.') = 0 OR length(substr(cost, 2)) - instr(substr(cost, 2), '.') <= 8) AND (CASE WHEN instr(substr(cost, 2), '.') = 0 THEN length(substr(cost, 2)) ELSE instr(substr(cost, 2), '.') - 1 END) <= 20))))),
  accum          TEXT NOT NULL DEFAULT '0' CHECK (((accum = '0' OR ((accum GLOB '[1-9]*' OR accum GLOB '0.[0-9]*') AND accum NOT GLOB '*[^0-9.]*' AND accum NOT GLOB '*.*.*' AND accum NOT GLOB '*.' AND accum NOT GLOB '*.*0' AND (instr(accum, '.') = 0 OR length(accum) - instr(accum, '.') <= 8) AND (CASE WHEN instr(accum, '.') = 0 THEN length(accum) ELSE instr(accum, '.') - 1 END) <= 20)) OR (accum GLOB '-*' AND substr(accum, 2) <> '0' AND (substr(accum, 2) = '0' OR ((substr(accum, 2) GLOB '[1-9]*' OR substr(accum, 2) GLOB '0.[0-9]*') AND substr(accum, 2) NOT GLOB '*[^0-9.]*' AND substr(accum, 2) NOT GLOB '*.*.*' AND substr(accum, 2) NOT GLOB '*.' AND substr(accum, 2) NOT GLOB '*.*0' AND (instr(substr(accum, 2), '.') = 0 OR length(substr(accum, 2)) - instr(substr(accum, 2), '.') <= 8) AND (CASE WHEN instr(substr(accum, 2), '.') = 0 THEN length(substr(accum, 2)) ELSE instr(substr(accum, 2), '.') - 1 END) <= 20))))),
  impairment     TEXT NOT NULL DEFAULT '0' CHECK (((impairment = '0' OR ((impairment GLOB '[1-9]*' OR impairment GLOB '0.[0-9]*') AND impairment NOT GLOB '*[^0-9.]*' AND impairment NOT GLOB '*.*.*' AND impairment NOT GLOB '*.' AND impairment NOT GLOB '*.*0' AND (instr(impairment, '.') = 0 OR length(impairment) - instr(impairment, '.') <= 8) AND (CASE WHEN instr(impairment, '.') = 0 THEN length(impairment) ELSE instr(impairment, '.') - 1 END) <= 20)) OR (impairment GLOB '-*' AND substr(impairment, 2) <> '0' AND (substr(impairment, 2) = '0' OR ((substr(impairment, 2) GLOB '[1-9]*' OR substr(impairment, 2) GLOB '0.[0-9]*') AND substr(impairment, 2) NOT GLOB '*[^0-9.]*' AND substr(impairment, 2) NOT GLOB '*.*.*' AND substr(impairment, 2) NOT GLOB '*.' AND substr(impairment, 2) NOT GLOB '*.*0' AND (instr(substr(impairment, 2), '.') = 0 OR length(substr(impairment, 2)) - instr(substr(impairment, 2), '.') <= 8) AND (CASE WHEN instr(substr(impairment, 2), '.') = 0 THEN length(substr(impairment, 2)) ELSE instr(substr(impairment, 2), '.') - 1 END) <= 20))))),
  doc_id         INTEGER REFERENCES fa_documents (id),
  dep_line_id    INTEGER REFERENCES fa_dep_lines (id),
  transfer_id    INTEGER REFERENCES fa_transfers (id),
  gl_source_type TEXT NOT NULL CHECK (gl_source_type IN ('fixed_assets', 'purchasing')),
  gl_source_id   INTEGER NOT NULL,
  gl_number      TEXT NOT NULL,
  reverses_id    INTEGER UNIQUE REFERENCES fa_txns (id),
  reversed_by    INTEGER,
  description    TEXT CHECK (description IS NULL OR length(description) <= 300),
  created_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
) STRICT;
CREATE INDEX fa_txns_asset ON fa_txns (asset_id, txn_date, id);
CREATE INDEX fa_txns_date ON fa_txns (txn_date, kind);
CREATE INDEX fa_txns_gl ON fa_txns (gl_source_type, gl_source_id);
CREATE TRIGGER fa_txns_no_delete BEFORE DELETE ON fa_txns BEGIN SELECT RAISE(ABORT, 'asset movements are immutable'); END;
CREATE TRIGGER fa_txns_update_rules BEFORE UPDATE ON fa_txns
BEGIN
  SELECT RAISE(ABORT, 'asset movements are immutable') WHERE NOT (OLD.reversed_by IS NULL AND NEW.reversed_by IS NOT NULL
    AND NEW.cost = OLD.cost AND NEW.accum = OLD.accum AND NEW.impairment = OLD.impairment AND NEW.asset_id = OLD.asset_id AND NEW.txn_date = OLD.txn_date
    AND NEW.gl_source_id = OLD.gl_source_id AND NEW.gl_number = OLD.gl_number AND NEW.kind = OLD.kind);
END;
-- كل حركة تتبع قيدًا مرحّلًا في الأستاذ بنفس المصدر والرقم والتاريخ؛ ولا تصبح التكلفة أو المجمع أو الانخفاض سالبًا
CREATE TRIGGER fa_txns_insert_rules BEFORE INSERT ON fa_txns
BEGIN
  SELECT RAISE(ABORT, 'asset movement must follow a posted ledger entry') WHERE NOT EXISTS
    (SELECT 1 FROM gl_entries g WHERE g.source_type = NEW.gl_source_type AND g.source_id = NEW.gl_source_id AND g.doc_number = NEW.gl_number AND g.posting_date = NEW.txn_date);
  SELECT RAISE(ABORT, 'asset cost, accumulated depreciation and impairment cannot become negative') WHERE
    dec_cmp(dec_add(ifnull((SELECT dec_sum(cost) FROM fa_txns WHERE asset_id = NEW.asset_id), '0'), NEW.cost), '0') < 0
    OR dec_cmp(dec_add(ifnull((SELECT dec_sum(accum) FROM fa_txns WHERE asset_id = NEW.asset_id), '0'), NEW.accum), '0') < 0
    OR dec_cmp(dec_add(ifnull((SELECT dec_sum(impairment) FROM fa_txns WHERE asset_id = NEW.asset_id), '0'), NEW.impairment), '0') < 0;
  SELECT RAISE(ABORT, 'disposed asset: no further movements') WHERE NEW.kind NOT IN ('disposal', 'reversal', 'depreciation')
    AND (SELECT status FROM fa_assets WHERE id = NEW.asset_id) IN ('disposed', 'sold', 'cancelled');
END;

-- ── المشروعات تحت التنفيذ: حركات التكلفة والرسملة (رصيد المشروع لا يصبح سالبًا ⇒ لا رسملة مكررة) ──
CREATE TABLE fa_project_txns (
  id             INTEGER PRIMARY KEY,
  project_id     INTEGER NOT NULL REFERENCES fa_projects (id),
  txn_date       TEXT NOT NULL CHECK (date(txn_date) IS txn_date),
  kind           TEXT NOT NULL CHECK (kind IN ('cost', 'capitalization', 'reversal')),
  amount         TEXT NOT NULL CHECK (((amount = '0' OR ((amount GLOB '[1-9]*' OR amount GLOB '0.[0-9]*') AND amount NOT GLOB '*[^0-9.]*' AND amount NOT GLOB '*.*.*' AND amount NOT GLOB '*.' AND amount NOT GLOB '*.*0' AND (instr(amount, '.') = 0 OR length(amount) - instr(amount, '.') <= 8) AND (CASE WHEN instr(amount, '.') = 0 THEN length(amount) ELSE instr(amount, '.') - 1 END) <= 20)) OR (amount GLOB '-*' AND substr(amount, 2) <> '0' AND (substr(amount, 2) = '0' OR ((substr(amount, 2) GLOB '[1-9]*' OR substr(amount, 2) GLOB '0.[0-9]*') AND substr(amount, 2) NOT GLOB '*[^0-9.]*' AND substr(amount, 2) NOT GLOB '*.*.*' AND substr(amount, 2) NOT GLOB '*.' AND substr(amount, 2) NOT GLOB '*.*0' AND (instr(substr(amount, 2), '.') = 0 OR length(substr(amount, 2)) - instr(substr(amount, 2), '.') <= 8) AND (CASE WHEN instr(substr(amount, 2), '.') = 0 THEN length(substr(amount, 2)) ELSE instr(substr(amount, 2), '.') - 1 END) <= 20)))) AND amount <> '0'),
  doc_id         INTEGER NOT NULL REFERENCES fa_documents (id),
  gl_source_type TEXT NOT NULL CHECK (gl_source_type IN ('fixed_assets', 'purchasing')),
  gl_source_id   INTEGER NOT NULL,
  gl_number      TEXT NOT NULL,
  description    TEXT CHECK (description IS NULL OR length(description) <= 300),
  reverses_id    INTEGER UNIQUE REFERENCES fa_project_txns (id),
  created_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
) STRICT;
CREATE INDEX fa_project_txns_project ON fa_project_txns (project_id, txn_date);
CREATE TRIGGER fa_project_txns_no_update BEFORE UPDATE ON fa_project_txns BEGIN SELECT RAISE(ABORT, 'project movements are immutable'); END;
CREATE TRIGGER fa_project_txns_no_delete BEFORE DELETE ON fa_project_txns BEGIN SELECT RAISE(ABORT, 'project movements are immutable'); END;
CREATE TRIGGER fa_project_txns_insert_rules BEFORE INSERT ON fa_project_txns
BEGIN
  SELECT RAISE(ABORT, 'project movement must follow a posted ledger entry') WHERE NOT EXISTS
    (SELECT 1 FROM gl_entries g WHERE g.source_type = NEW.gl_source_type AND g.source_id = NEW.gl_source_id AND g.doc_number = NEW.gl_number);
  SELECT RAISE(ABORT, 'capitalization exceeds the project balance') WHERE
    dec_cmp(dec_add(ifnull((SELECT dec_sum(amount) FROM fa_project_txns WHERE project_id = NEW.project_id), '0'), NEW.amount), '0') < 0;
END;

-- ── دفعات الإهلاك وسطورها ──
CREATE TABLE fa_dep_runs (
  id              INTEGER PRIMARY KEY,
  number          TEXT NOT NULL UNIQUE CHECK (length(number) BETWEEN 3 AND 80),
  series_id       INTEGER REFERENCES document_series (id),
  period          TEXT NOT NULL CHECK (period GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]'),
  period_end      TEXT NOT NULL CHECK (date(period_end) IS period_end),
  branch_id       INTEGER REFERENCES branches (id),          -- فارغ = كل الفروع المصرح بها
  category_id     INTEGER REFERENCES fa_categories (id),
  status          TEXT NOT NULL DEFAULT 'posted' CHECK (status IN ('posted', 'reversed')),
  assets          INTEGER NOT NULL CHECK (assets >= 0),
  total           TEXT NOT NULL CHECK ((total = '0' OR ((total GLOB '[1-9]*' OR total GLOB '0.[0-9]*') AND total NOT GLOB '*[^0-9.]*' AND total NOT GLOB '*.*.*' AND total NOT GLOB '*.' AND total NOT GLOB '*.*0' AND (instr(total, '.') = 0 OR length(total) - instr(total, '.') <= 8) AND (CASE WHEN instr(total, '.') = 0 THEN length(total) ELSE instr(total, '.') - 1 END) <= 20))),
  reversal_reason TEXT CHECK (reversal_reason IS NULL OR length(reversal_reason) BETWEEN 3 AND 500),
  reversal_date   TEXT CHECK (reversal_date IS NULL OR date(reversal_date) IS reversal_date),
  created_by INTEGER NOT NULL, created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  reversed_by INTEGER, reversed_at TEXT
) STRICT;
CREATE INDEX fa_dep_runs_period ON fa_dep_runs (period, status);
CREATE TRIGGER fa_dep_runs_no_delete BEFORE DELETE ON fa_dep_runs BEGIN SELECT RAISE(ABORT, 'depreciation runs are kept'); END;
CREATE TRIGGER fa_dep_runs_update_rules BEFORE UPDATE ON fa_dep_runs
BEGIN
  SELECT RAISE(ABORT, 'posted depreciation runs are immutable; reverse instead') WHERE NOT (OLD.status = 'posted' AND NEW.status = 'reversed'
    AND NEW.total = OLD.total AND NEW.assets = OLD.assets AND NEW.period = OLD.period);
END;
CREATE TABLE fa_dep_lines (
  id             INTEGER PRIMARY KEY,
  run_id         INTEGER REFERENCES fa_dep_runs (id),
  doc_id         INTEGER REFERENCES fa_documents (id),          -- إهلاك حتى تاريخ مستند (استبعاد/تحسين/انخفاض/نقل)
  transfer_id    INTEGER REFERENCES fa_transfers (id),
  asset_id       INTEGER NOT NULL REFERENCES fa_assets (id),
  branch_id      INTEGER NOT NULL REFERENCES branches (id),
  cost_center_id INTEGER REFERENCES cost_centers (id),
  from_date      TEXT NOT NULL CHECK (date(from_date) IS from_date),
  to_date        TEXT NOT NULL CHECK (date(to_date) IS to_date),
  amount         TEXT NOT NULL CHECK ((amount = '0' OR ((amount GLOB '[1-9]*' OR amount GLOB '0.[0-9]*') AND amount NOT GLOB '*[^0-9.]*' AND amount NOT GLOB '*.*.*' AND amount NOT GLOB '*.' AND amount NOT GLOB '*.*0' AND (instr(amount, '.') = 0 OR length(amount) - instr(amount, '.') <= 8) AND (CASE WHEN instr(amount, '.') = 0 THEN length(amount) ELSE instr(amount, '.') - 1 END) <= 20))),
  hypo_amount    TEXT NOT NULL DEFAULT '0' CHECK ((hypo_amount = '0' OR ((hypo_amount GLOB '[1-9]*' OR hypo_amount GLOB '0.[0-9]*') AND hypo_amount NOT GLOB '*[^0-9.]*' AND hypo_amount NOT GLOB '*.*.*' AND hypo_amount NOT GLOB '*.' AND hypo_amount NOT GLOB '*.*0' AND (instr(hypo_amount, '.') = 0 OR length(hypo_amount) - instr(hypo_amount, '.') <= 8) AND (CASE WHEN instr(hypo_amount, '.') = 0 THEN length(hypo_amount) ELSE instr(hypo_amount, '.') - 1 END) <= 20))),   -- الإهلاك لو لم يحدث انخفاض (حد عكس الانخفاض)
  suspended      INTEGER NOT NULL DEFAULT 0 CHECK (suspended IN (0, 1)),
  basis          TEXT NOT NULL CHECK (json_valid(basis)),
  journal_id     INTEGER REFERENCES fa_journals (id),
  active         INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1)),
  created_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  CHECK (to_date >= from_date),
  CHECK ((run_id IS NOT NULL) + (doc_id IS NOT NULL) + (transfer_id IS NOT NULL) = 1),
  CHECK (amount = '0' OR journal_id IS NOT NULL)
) STRICT;
CREATE INDEX fa_dep_lines_asset ON fa_dep_lines (asset_id, active, to_date);
CREATE INDEX fa_dep_lines_run ON fa_dep_lines (run_id);
CREATE INDEX fa_dep_lines_period ON fa_dep_lines (to_date, active);
CREATE TRIGGER fa_dep_lines_no_delete BEFORE DELETE ON fa_dep_lines BEGIN SELECT RAISE(ABORT, 'depreciation lines are kept'); END;
CREATE TRIGGER fa_dep_lines_update_rules BEFORE UPDATE ON fa_dep_lines
BEGIN
  SELECT RAISE(ABORT, 'depreciation lines change only by reversal') WHERE NOT (OLD.active = 1 AND NEW.active = 0 AND NEW.amount = OLD.amount
    AND NEW.from_date = OLD.from_date AND NEW.to_date = OLD.to_date AND NEW.asset_id = OLD.asset_id);
END;
-- لا تداخل ولا تكرار: كل سطر يبدأ بعد آخر سطر فعال للأصل، ولا قبل تاريخ بدء الإهلاك
CREATE TRIGGER fa_dep_lines_insert_rules BEFORE INSERT ON fa_dep_lines
BEGIN
  SELECT RAISE(ABORT, 'depreciation period overlaps an existing depreciation') WHERE EXISTS
    (SELECT 1 FROM fa_dep_lines WHERE asset_id = NEW.asset_id AND active = 1 AND to_date >= NEW.from_date);
  SELECT RAISE(ABORT, 'depreciation before the depreciation start date') WHERE
    (SELECT dep_start_date FROM fa_assets WHERE id = NEW.asset_id) IS NULL OR NEW.from_date < (SELECT dep_start_date FROM fa_assets WHERE id = NEW.asset_id);
  SELECT RAISE(ABORT, 'asset is not depreciable in its status') WHERE (SELECT status FROM fa_assets WHERE id = NEW.asset_id) NOT IN ('ready', 'active', 'idle');
END;

-- ── نقل الأصول ──
CREATE TABLE fa_transfers (
  id                  INTEGER PRIMARY KEY,
  number              TEXT UNIQUE CHECK (number IS NULL OR length(number) BETWEEN 3 AND 80),
  series_id           INTEGER REFERENCES document_series (id),
  asset_id            INTEGER NOT NULL REFERENCES fa_assets (id),
  status              TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'submitted', 'approved', 'posting', 'posted', 'cancelled')),
  transfer_date       TEXT NOT NULL CHECK (date(transfer_date) IS transfer_date),
  from_branch_id      INTEGER NOT NULL REFERENCES branches (id),
  to_branch_id        INTEGER NOT NULL REFERENCES branches (id),
  from_department_id  INTEGER REFERENCES fa_locations (id), to_department_id INTEGER REFERENCES fa_locations (id),
  from_section_id     INTEGER REFERENCES fa_locations (id), to_section_id    INTEGER REFERENCES fa_locations (id),
  from_location_id    INTEGER REFERENCES fa_locations (id), to_location_id   INTEGER REFERENCES fa_locations (id),
  from_cost_center_id INTEGER REFERENCES cost_centers (id), to_cost_center_id INTEGER REFERENCES cost_centers (id),
  from_custodian      TEXT CHECK (from_custodian IS NULL OR length(from_custodian) <= 120),
  to_custodian        TEXT CHECK (to_custodian IS NULL OR length(to_custodian) <= 120),
  reason              TEXT NOT NULL CHECK (length(trim(reason)) BETWEEN 3 AND 500),
  out_journal_id      INTEGER REFERENCES fa_journals (id),
  in_journal_id       INTEGER REFERENCES fa_journals (id),
  requested_by INTEGER NOT NULL, created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  submitted_by INTEGER, submitted_at TEXT, approved_by INTEGER, approved_at TEXT, posted_by INTEGER, posted_at TEXT, cancelled_by INTEGER, cancelled_at TEXT,
  CHECK (status NOT IN ('posting', 'posted') OR number IS NOT NULL)
) STRICT;
CREATE INDEX fa_transfers_asset ON fa_transfers (asset_id, transfer_date);
-- لا تداخل: نقل واحد مفتوح لكل أصل
CREATE UNIQUE INDEX fa_transfers_one_open ON fa_transfers (asset_id) WHERE status IN ('draft', 'submitted', 'approved', 'posting');
CREATE TRIGGER fa_transfers_no_delete BEFORE DELETE ON fa_transfers BEGIN SELECT RAISE(ABORT, 'transfers cannot be deleted; cancel instead'); END;
CREATE TRIGGER fa_transfers_frozen BEFORE UPDATE ON fa_transfers WHEN OLD.status IN ('posted', 'cancelled')
BEGIN SELECT RAISE(ABORT, 'posted transfers are immutable'); END;

-- ── جرد الأصول ──
CREATE TABLE fa_counts (
  id          INTEGER PRIMARY KEY,
  number      TEXT NOT NULL UNIQUE CHECK (length(number) BETWEEN 3 AND 80),
  branch_id   INTEGER NOT NULL REFERENCES branches (id),
  location_id INTEGER REFERENCES fa_locations (id),
  category_id INTEGER REFERENCES fa_categories (id),
  count_date  TEXT NOT NULL CHECK (date(count_date) IS count_date),
  status      TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'review', 'approved', 'cancelled')),
  notes       TEXT CHECK (notes IS NULL OR length(notes) <= 1000),
  created_by INTEGER NOT NULL, created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  submitted_by INTEGER, submitted_at TEXT, approved_by INTEGER, approved_at TEXT
) STRICT;
CREATE TRIGGER fa_counts_no_delete BEFORE DELETE ON fa_counts BEGIN SELECT RAISE(ABORT, 'asset counts are kept'); END;
CREATE TRIGGER fa_counts_frozen BEFORE UPDATE ON fa_counts WHEN OLD.status IN ('approved', 'cancelled')
BEGIN SELECT RAISE(ABORT, 'approved asset counts are immutable'); END;
CREATE TABLE fa_count_lines (
  id                  INTEGER PRIMARY KEY,
  count_id            INTEGER NOT NULL REFERENCES fa_counts (id),
  asset_id            INTEGER REFERENCES fa_assets (id),                -- فارغ = أصل موجود غير مسجل
  expected_location_id INTEGER REFERENCES fa_locations (id),
  expected_custodian  TEXT,
  expected_status     TEXT,
  found               INTEGER CHECK (found IS NULL OR found IN (0, 1)),
  found_location_id   INTEGER REFERENCES fa_locations (id),
  found_custodian     TEXT CHECK (found_custodian IS NULL OR length(found_custodian) <= 120),
  found_condition     TEXT CHECK (found_condition IS NULL OR found_condition IN ('good', 'damaged', 'idle', 'needs_repair')),
  description         TEXT CHECK (description IS NULL OR length(description) <= 300),
  serial_no           TEXT CHECK (serial_no IS NULL OR length(serial_no) <= 100),
  result              TEXT NOT NULL DEFAULT 'not_counted' CHECK (result IN ('not_counted', 'matched', 'location_diff', 'custodian_diff', 'status_diff', 'missing', 'unregistered', 'needs_review')),
  notes               TEXT CHECK (notes IS NULL OR length(notes) <= 500),
  counted_by INTEGER, counted_at TEXT,
  CHECK (asset_id IS NOT NULL OR description IS NOT NULL)
) STRICT;
CREATE UNIQUE INDEX fa_count_lines_asset ON fa_count_lines (count_id, asset_id) WHERE asset_id IS NOT NULL;
CREATE TRIGGER fa_count_lines_frozen_u BEFORE UPDATE ON fa_count_lines WHEN (SELECT status FROM fa_counts WHERE id = OLD.count_id) IN ('approved', 'cancelled')
BEGIN SELECT RAISE(ABORT, 'approved asset counts are immutable'); END;
CREATE TRIGGER fa_count_lines_frozen_i BEFORE INSERT ON fa_count_lines WHEN (SELECT status FROM fa_counts WHERE id = NEW.count_id) <> 'open'
BEGIN SELECT RAISE(ABORT, 'asset count is not open'); END;
CREATE TRIGGER fa_count_lines_no_delete BEFORE DELETE ON fa_count_lines BEGIN SELECT RAISE(ABORT, 'count lines are kept'); END;

-- ── منع تكرار الطلبات ──
CREATE TABLE fa_requests (
  idempotency_key TEXT PRIMARY KEY CHECK (length(idempotency_key) BETWEEN 8 AND 100),
  operation       TEXT NOT NULL,
  user_id         INTEGER NOT NULL,
  result          TEXT NOT NULL CHECK (json_valid(result)),
  created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
) STRICT;
CREATE TRIGGER fa_requests_no_update BEFORE UPDATE ON fa_requests BEGIN SELECT RAISE(ABORT, 'requests are append-only'); END;
CREATE TRIGGER fa_requests_no_delete BEFORE DELETE ON fa_requests BEGIN SELECT RAISE(ABORT, 'requests are append-only'); END;

-- ── سلاسل الترقيم ──
INSERT INTO document_series (code, doc_type, name_ar, name_en, prefix, is_default) VALUES
  ('FAD', 'fa_document',     'مستندات الأصول الثابتة', 'Fixed asset documents',   'FAD', 1),
  ('FDR', 'fa_depreciation', 'دفعات الإهلاك',           'Depreciation runs',       'FDR', 1),
  ('FTR', 'fa_transfer',     'نقل الأصول',               'Asset transfers',         'FTR', 1),
  ('FCT', 'fa_count',        'جرد الأصول',               'Asset counts',            'FCT', 1),
  ('FGL', 'fa_gl',           'قيود الأصول الثابتة',     'Fixed asset journal entries', 'FGL', 1);

-- ── الأستاذ: مصدر سابع (fixed_assets). يستبدل trigger المرحلة 8 دون تعديل ترحيلها (نفس القواعد حرفيًا + قواعد المصدر الجديد) ──
DROP TRIGGER gl_entries_insert_rules;
CREATE TRIGGER gl_entries_insert_rules BEFORE INSERT ON gl_entries
BEGIN
  SELECT RAISE(ABORT, 'unknown ledger source') WHERE NEW.source_type NOT IN ('journal', 'year_closing', 'carry_forward', 'inventory', 'purchasing', 'treasury', 'fixed_assets');
  SELECT RAISE(ABORT, 'closing entries come from the year-end closing only') WHERE NEW.entry_kind = 'closing' AND NEW.source_type <> 'year_closing';
  SELECT RAISE(ABORT, 'group accounts cannot be posted to') WHERE (SELECT is_group FROM accounts WHERE id = NEW.account_id) IS NOT 0;
  SELECT RAISE(ABORT, 'posting period must be open and contain the posting date') WHERE NEW.source_type IN ('journal', 'inventory', 'purchasing', 'treasury', 'fixed_assets') AND NOT EXISTS
    (SELECT 1 FROM fiscal_periods p WHERE p.id = NEW.fiscal_period_id AND p.fiscal_year_id = NEW.fiscal_year_id
       AND p.status = 'open' AND NEW.posting_date BETWEEN p.start_date AND p.end_date);
  SELECT RAISE(ABORT, 'fiscal year is closed for this branch') WHERE NEW.source_type IN ('journal', 'inventory', 'purchasing', 'treasury', 'fixed_assets') AND EXISTS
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
END;


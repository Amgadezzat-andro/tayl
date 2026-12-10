-- TAYL Phase 11 (1.2.0) — التصنيع ومحاسبة التكاليف الصناعية.
-- لا تُعدَّل بعد التطبيق؛ أي تغيير = ترحيل جديد.
-- القيم العشرية نصوص قانونية (لا REAL أبدًا): الكميات quantity (8)، المبالغ amount (8)، تكلفة الوحدة والمعدلات unit_cost (10)، النسب rate (8).
-- مصادر الحقيقة: الأستاذ عبر services.ledger.post() فقط (مصدر تاسع manufacturing)، والمخزون عبر محرك المخزون فقط
-- (source_module = 'manufacturing': صرف الخامات ومرتجعها واستلام الإنتاج بحساب مقابل = حساب الإنتاج تحت التشغيل).
-- لا أرصدة مخزون ولا أرصدة حسابات موازية: الإنتاج تحت التشغيل لكل أمر = مجموع mfg_wip_moves (حركات غير قابلة للتعديل،
-- كل منها مرتبط بمستندها المرحّل)، ويطابق رصيد حساب WIP في الأستاذ.

-- ── الإعدادات والربط المحاسبي ──
CREATE TABLE mfg_settings (
  id                            INTEGER PRIMARY KEY CHECK (id = 1),
  wip_account_id                INTEGER REFERENCES accounts (id),
  labor_applied_account_id      INTEGER REFERENCES accounts (id),
  overhead_applied_account_id   INTEGER REFERENCES accounts (id),
  overhead_expense_account_id   INTEGER REFERENCES accounts (id),
  overhead_counter_account_id   INTEGER REFERENCES accounts (id),
  abnormal_scrap_account_id     INTEGER REFERENCES accounts (id),
  variance_account_id           INTEGER REFERENCES accounts (id),
  order_approval                INTEGER NOT NULL DEFAULT 1 CHECK (order_approval IN (0, 1)),
  approver_must_differ          INTEGER NOT NULL DEFAULT 0 CHECK (approver_must_differ IN (0, 1)),
  allow_without_bom             INTEGER NOT NULL DEFAULT 0 CHECK (allow_without_bom IN (0, 1)),
  allow_duplicate_bom_lines     INTEGER NOT NULL DEFAULT 0 CHECK (allow_duplicate_bom_lines IN (0, 1)),
  over_issue_pct                TEXT NOT NULL DEFAULT '0' CHECK ((over_issue_pct = '0' OR ((over_issue_pct GLOB '[1-9]*' OR over_issue_pct GLOB '0.[0-9]*') AND over_issue_pct NOT GLOB '*[^0-9.]*' AND over_issue_pct NOT GLOB '*.*.*' AND over_issue_pct NOT GLOB '*.' AND over_issue_pct NOT GLOB '*.*0' AND (instr(over_issue_pct, '.') = 0 OR length(over_issue_pct) - instr(over_issue_pct, '.') <= 8) AND (CASE WHEN instr(over_issue_pct, '.') = 0 THEN length(over_issue_pct) ELSE instr(over_issue_pct, '.') - 1 END) <= 12))),
  over_receipt_pct              TEXT NOT NULL DEFAULT '0' CHECK ((over_receipt_pct = '0' OR ((over_receipt_pct GLOB '[1-9]*' OR over_receipt_pct GLOB '0.[0-9]*') AND over_receipt_pct NOT GLOB '*[^0-9.]*' AND over_receipt_pct NOT GLOB '*.*.*' AND over_receipt_pct NOT GLOB '*.' AND over_receipt_pct NOT GLOB '*.*0' AND (instr(over_receipt_pct, '.') = 0 OR length(over_receipt_pct) - instr(over_receipt_pct, '.') <= 8) AND (CASE WHEN instr(over_receipt_pct, '.') = 0 THEN length(over_receipt_pct) ELSE instr(over_receipt_pct, '.') - 1 END) <= 12))),
  std_cost_source               TEXT NOT NULL DEFAULT 'average' CHECK (std_cost_source IN ('average', 'standard')),
  updated_at                    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
) STRICT;
INSERT INTO mfg_settings (id) VALUES (1);
CREATE TRIGGER mfg_settings_no_delete BEFORE DELETE ON mfg_settings BEGIN SELECT RAISE(ABORT, 'manufacturing settings row is fixed'); END;

-- ── دليل المنتجات الصناعية: ربط آمن بأصناف المخزون (لا تكرار لتعريف الصنف) + بيانات التصنيع فقط ──
CREATE TABLE mfg_products (
  id                    INTEGER PRIMARY KEY,
  item_id               INTEGER NOT NULL UNIQUE REFERENCES inv_items (id),
  mfg_role              TEXT NOT NULL CHECK (mfg_role IN ('finished', 'semi_finished', 'raw_material', 'packaging', 'auxiliary', 'by_product', 'scrap')),
  default_warehouse_id  INTEGER REFERENCES inv_warehouses (id),
  wip_account_id        INTEGER REFERENCES accounts (id),
  cogs_account_id       INTEGER REFERENCES accounts (id),
  variance_account_id   INTEGER REFERENCES accounts (id),
  standard_cost         TEXT CHECK (standard_cost IS NULL OR (standard_cost = '0' OR ((standard_cost GLOB '[1-9]*' OR standard_cost GLOB '0.[0-9]*') AND standard_cost NOT GLOB '*[^0-9.]*' AND standard_cost NOT GLOB '*.*.*' AND standard_cost NOT GLOB '*.' AND standard_cost NOT GLOB '*.*0' AND (instr(standard_cost, '.') = 0 OR length(standard_cost) - instr(standard_cost, '.') <= 10) AND (CASE WHEN instr(standard_cost, '.') = 0 THEN length(standard_cost) ELSE instr(standard_cost, '.') - 1 END) <= 20))),
  recovery_value        TEXT CHECK (recovery_value IS NULL OR (recovery_value = '0' OR ((recovery_value GLOB '[1-9]*' OR recovery_value GLOB '0.[0-9]*') AND recovery_value NOT GLOB '*[^0-9.]*' AND recovery_value NOT GLOB '*.*.*' AND recovery_value NOT GLOB '*.' AND recovery_value NOT GLOB '*.*0' AND (instr(recovery_value, '.') = 0 OR length(recovery_value) - instr(recovery_value, '.') <= 10) AND (CASE WHEN instr(recovery_value, '.') = 0 THEN length(recovery_value) ELSE instr(recovery_value, '.') - 1 END) <= 20))),
  notes                 TEXT CHECK (notes IS NULL OR length(notes) <= 1000),
  is_active             INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  created_by            INTEGER,
  created_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
) STRICT;
CREATE INDEX mfg_products_role ON mfg_products (mfg_role);

-- ── مراكز الإنتاج (مرتبطة بمراكز التكلفة القائمة؛ لا دليل مالي مكرر) ──
CREATE TABLE mfg_work_centers (
  id               INTEGER PRIMARY KEY,
  code             TEXT NOT NULL UNIQUE CHECK (length(code) BETWEEN 1 AND 30 AND code = upper(code)),
  name_ar          TEXT NOT NULL CHECK (length(name_ar) BETWEEN 1 AND 120),
  name_en          TEXT NOT NULL CHECK (length(name_en) BETWEEN 1 AND 120),
  branch_id        INTEGER NOT NULL REFERENCES branches (id),
  cost_center_id   INTEGER REFERENCES cost_centers (id),
  labor_rate       TEXT NOT NULL DEFAULT '0' CHECK ((labor_rate = '0' OR ((labor_rate GLOB '[1-9]*' OR labor_rate GLOB '0.[0-9]*') AND labor_rate NOT GLOB '*[^0-9.]*' AND labor_rate NOT GLOB '*.*.*' AND labor_rate NOT GLOB '*.' AND labor_rate NOT GLOB '*.*0' AND (instr(labor_rate, '.') = 0 OR length(labor_rate) - instr(labor_rate, '.') <= 10) AND (CASE WHEN instr(labor_rate, '.') = 0 THEN length(labor_rate) ELSE instr(labor_rate, '.') - 1 END) <= 20))),
  machine_rate     TEXT NOT NULL DEFAULT '0' CHECK ((machine_rate = '0' OR ((machine_rate GLOB '[1-9]*' OR machine_rate GLOB '0.[0-9]*') AND machine_rate NOT GLOB '*[^0-9.]*' AND machine_rate NOT GLOB '*.*.*' AND machine_rate NOT GLOB '*.' AND machine_rate NOT GLOB '*.*0' AND (instr(machine_rate, '.') = 0 OR length(machine_rate) - instr(machine_rate, '.') <= 10) AND (CASE WHEN instr(machine_rate, '.') = 0 THEN length(machine_rate) ELSE instr(machine_rate, '.') - 1 END) <= 20))),
  overhead_basis   TEXT NOT NULL DEFAULT 'none' CHECK (overhead_basis IN ('none', 'labor_hours', 'machine_hours', 'labor_cost_pct', 'output_qty')),
  overhead_rate    TEXT NOT NULL DEFAULT '0' CHECK ((overhead_rate = '0' OR ((overhead_rate GLOB '[1-9]*' OR overhead_rate GLOB '0.[0-9]*') AND overhead_rate NOT GLOB '*[^0-9.]*' AND overhead_rate NOT GLOB '*.*.*' AND overhead_rate NOT GLOB '*.' AND overhead_rate NOT GLOB '*.*0' AND (instr(overhead_rate, '.') = 0 OR length(overhead_rate) - instr(overhead_rate, '.') <= 10) AND (CASE WHEN instr(overhead_rate, '.') = 0 THEN length(overhead_rate) ELSE instr(overhead_rate, '.') - 1 END) <= 20))),
  capacity_hours   TEXT CHECK (capacity_hours IS NULL OR (capacity_hours = '0' OR ((capacity_hours GLOB '[1-9]*' OR capacity_hours GLOB '0.[0-9]*') AND capacity_hours NOT GLOB '*[^0-9.]*' AND capacity_hours NOT GLOB '*.*.*' AND capacity_hours NOT GLOB '*.' AND capacity_hours NOT GLOB '*.*0' AND (instr(capacity_hours, '.') = 0 OR length(capacity_hours) - instr(capacity_hours, '.') <= 8) AND (CASE WHEN instr(capacity_hours, '.') = 0 THEN length(capacity_hours) ELSE instr(capacity_hours, '.') - 1 END) <= 20))),
  operation_unit   TEXT NOT NULL DEFAULT 'hour' CHECK (operation_unit IN ('hour', 'cycle', 'batch')),
  description      TEXT CHECK (description IS NULL OR length(description) <= 500),
  is_active        INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  created_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  CHECK (overhead_basis <> 'none' OR overhead_rate = '0')
) STRICT;
CREATE INDEX mfg_work_centers_branch ON mfg_work_centers (branch_id);

-- ── مراحل الإنتاج (ترتيب + مركز إنتاج افتراضي + زمن معياري افتراضي لكل وحدة) ──
CREATE TABLE mfg_stages (
  id                 INTEGER PRIMARY KEY,
  code               TEXT NOT NULL UNIQUE CHECK (length(code) BETWEEN 1 AND 30 AND code = upper(code)),
  name_ar            TEXT NOT NULL CHECK (length(name_ar) BETWEEN 1 AND 120),
  name_en            TEXT NOT NULL CHECK (length(name_en) BETWEEN 1 AND 120),
  work_center_id     INTEGER NOT NULL REFERENCES mfg_work_centers (id),
  sort_order         INTEGER NOT NULL DEFAULT 0 CHECK (sort_order BETWEEN 0 AND 9999),
  std_labor_hours    TEXT NOT NULL DEFAULT '0' CHECK ((std_labor_hours = '0' OR ((std_labor_hours GLOB '[1-9]*' OR std_labor_hours GLOB '0.[0-9]*') AND std_labor_hours NOT GLOB '*[^0-9.]*' AND std_labor_hours NOT GLOB '*.*.*' AND std_labor_hours NOT GLOB '*.' AND std_labor_hours NOT GLOB '*.*0' AND (instr(std_labor_hours, '.') = 0 OR length(std_labor_hours) - instr(std_labor_hours, '.') <= 8) AND (CASE WHEN instr(std_labor_hours, '.') = 0 THEN length(std_labor_hours) ELSE instr(std_labor_hours, '.') - 1 END) <= 20))),
  std_machine_hours  TEXT NOT NULL DEFAULT '0' CHECK ((std_machine_hours = '0' OR ((std_machine_hours GLOB '[1-9]*' OR std_machine_hours GLOB '0.[0-9]*') AND std_machine_hours NOT GLOB '*[^0-9.]*' AND std_machine_hours NOT GLOB '*.*.*' AND std_machine_hours NOT GLOB '*.' AND std_machine_hours NOT GLOB '*.*0' AND (instr(std_machine_hours, '.') = 0 OR length(std_machine_hours) - instr(std_machine_hours, '.') <= 8) AND (CASE WHEN instr(std_machine_hours, '.') = 0 THEN length(std_machine_hours) ELSE instr(std_machine_hours, '.') - 1 END) <= 20))),
  description        TEXT CHECK (description IS NULL OR length(description) <= 500),
  is_active          INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  created_at         TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at         TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
) STRICT;

-- ── قوائم المواد (الوصفات) بإصدارات: المسودة وحدها تُعدَّل؛ المعتمد ثابت؛ الأوامر تحتفظ بلقطة ──
CREATE TABLE mfg_boms (
  id                    INTEGER PRIMARY KEY,
  product_item_id       INTEGER NOT NULL REFERENCES inv_items (id),
  version               INTEGER NOT NULL CHECK (version BETWEEN 1 AND 9999),
  status                TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'approved', 'inactive')),
  valid_from            TEXT NOT NULL CHECK (date(valid_from) IS valid_from),
  valid_to              TEXT CHECK (valid_to IS NULL OR date(valid_to) IS valid_to),
  output_qty            TEXT NOT NULL CHECK ((output_qty <> '0' AND (output_qty = '0' OR ((output_qty GLOB '[1-9]*' OR output_qty GLOB '0.[0-9]*') AND output_qty NOT GLOB '*[^0-9.]*' AND output_qty NOT GLOB '*.*.*' AND output_qty NOT GLOB '*.' AND output_qty NOT GLOB '*.*0' AND (instr(output_qty, '.') = 0 OR length(output_qty) - instr(output_qty, '.') <= 8) AND (CASE WHEN instr(output_qty, '.') = 0 THEN length(output_qty) ELSE instr(output_qty, '.') - 1 END) <= 20)))),
  normal_spoilage_pct   TEXT NOT NULL DEFAULT '0' CHECK ((normal_spoilage_pct = '0' OR ((normal_spoilage_pct GLOB '[1-9]*' OR normal_spoilage_pct GLOB '0.[0-9]*') AND normal_spoilage_pct NOT GLOB '*[^0-9.]*' AND normal_spoilage_pct NOT GLOB '*.*.*' AND normal_spoilage_pct NOT GLOB '*.' AND normal_spoilage_pct NOT GLOB '*.*0' AND (instr(normal_spoilage_pct, '.') = 0 OR length(normal_spoilage_pct) - instr(normal_spoilage_pct, '.') <= 8) AND (CASE WHEN instr(normal_spoilage_pct, '.') = 0 THEN length(normal_spoilage_pct) ELSE instr(normal_spoilage_pct, '.') - 1 END) <= 12))),
  notes                 TEXT CHECK (notes IS NULL OR length(notes) <= 1000),
  copied_from_id        INTEGER REFERENCES mfg_boms (id),
  created_by            INTEGER NOT NULL,
  created_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_by            INTEGER,
  updated_at            TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  approved_by           INTEGER,
  approved_at           TEXT,
  deactivated_by        INTEGER,
  deactivated_at        TEXT,
  deactivate_reason     TEXT CHECK (deactivate_reason IS NULL OR length(deactivate_reason) BETWEEN 3 AND 500),
  UNIQUE (product_item_id, version),
  CHECK (valid_to IS NULL OR valid_to >= valid_from),
  CHECK ((status = 'draft') = (approved_by IS NULL))
) STRICT;
CREATE INDEX mfg_boms_product ON mfg_boms (product_item_id, status);
CREATE TRIGGER mfg_boms_no_delete BEFORE DELETE ON mfg_boms BEGIN SELECT RAISE(ABORT, 'bills of materials are kept; deactivate instead'); END;
CREATE TRIGGER mfg_boms_frozen BEFORE UPDATE ON mfg_boms WHEN OLD.status <> 'draft'
BEGIN
  SELECT RAISE(ABORT, 'an approved bill of materials is frozen') WHERE NEW.product_item_id IS NOT OLD.product_item_id OR NEW.version IS NOT OLD.version
    OR NEW.output_qty IS NOT OLD.output_qty OR NEW.normal_spoilage_pct IS NOT OLD.normal_spoilage_pct OR NEW.valid_from IS NOT OLD.valid_from
    OR NEW.status = 'draft' OR (OLD.status = 'inactive' AND NEW.status <> 'inactive');
END;
CREATE TABLE mfg_bom_lines (
  id               INTEGER PRIMARY KEY,
  bom_id           INTEGER NOT NULL REFERENCES mfg_boms (id),
  line_no          INTEGER NOT NULL CHECK (line_no >= 1),
  item_id          INTEGER NOT NULL REFERENCES inv_items (id),
  stage_id         INTEGER REFERENCES mfg_stages (id),
  qty              TEXT NOT NULL CHECK ((qty <> '0' AND (qty = '0' OR ((qty GLOB '[1-9]*' OR qty GLOB '0.[0-9]*') AND qty NOT GLOB '*[^0-9.]*' AND qty NOT GLOB '*.*.*' AND qty NOT GLOB '*.' AND qty NOT GLOB '*.*0' AND (instr(qty, '.') = 0 OR length(qty) - instr(qty, '.') <= 8) AND (CASE WHEN instr(qty, '.') = 0 THEN length(qty) ELSE instr(qty, '.') - 1 END) <= 20)))),
  unit_id          INTEGER NOT NULL REFERENCES units (id),
  factor           TEXT NOT NULL CHECK ((factor <> '0' AND (factor = '0' OR ((factor GLOB '[1-9]*' OR factor GLOB '0.[0-9]*') AND factor NOT GLOB '*[^0-9.]*' AND factor NOT GLOB '*.*.*' AND factor NOT GLOB '*.' AND factor NOT GLOB '*.*0' AND (instr(factor, '.') = 0 OR length(factor) - instr(factor, '.') <= 8) AND (CASE WHEN instr(factor, '.') = 0 THEN length(factor) ELSE instr(factor, '.') - 1 END) <= 20)))),
  base_qty         TEXT NOT NULL CHECK ((base_qty <> '0' AND (base_qty = '0' OR ((base_qty GLOB '[1-9]*' OR base_qty GLOB '0.[0-9]*') AND base_qty NOT GLOB '*[^0-9.]*' AND base_qty NOT GLOB '*.*.*' AND base_qty NOT GLOB '*.' AND base_qty NOT GLOB '*.*0' AND (instr(base_qty, '.') = 0 OR length(base_qty) - instr(base_qty, '.') <= 8) AND (CASE WHEN instr(base_qty, '.') = 0 THEN length(base_qty) ELSE instr(base_qty, '.') - 1 END) <= 20)))),
  scrap_pct        TEXT NOT NULL DEFAULT '0' CHECK ((scrap_pct = '0' OR ((scrap_pct GLOB '[1-9]*' OR scrap_pct GLOB '0.[0-9]*') AND scrap_pct NOT GLOB '*[^0-9.]*' AND scrap_pct NOT GLOB '*.*.*' AND scrap_pct NOT GLOB '*.' AND scrap_pct NOT GLOB '*.*0' AND (instr(scrap_pct, '.') = 0 OR length(scrap_pct) - instr(scrap_pct, '.') <= 8) AND (CASE WHEN instr(scrap_pct, '.') = 0 THEN length(scrap_pct) ELSE instr(scrap_pct, '.') - 1 END) <= 12))),
  consumption_pct  TEXT NOT NULL DEFAULT '100' CHECK ((consumption_pct = '0' OR ((consumption_pct GLOB '[1-9]*' OR consumption_pct GLOB '0.[0-9]*') AND consumption_pct NOT GLOB '*[^0-9.]*' AND consumption_pct NOT GLOB '*.*.*' AND consumption_pct NOT GLOB '*.' AND consumption_pct NOT GLOB '*.*0' AND (instr(consumption_pct, '.') = 0 OR length(consumption_pct) - instr(consumption_pct, '.') <= 8) AND (CASE WHEN instr(consumption_pct, '.') = 0 THEN length(consumption_pct) ELSE instr(consumption_pct, '.') - 1 END) <= 12))),
  notes            TEXT CHECK (notes IS NULL OR length(notes) <= 300),
  UNIQUE (bom_id, line_no)
) STRICT;
CREATE INDEX mfg_bom_lines_bom ON mfg_bom_lines (bom_id);
CREATE INDEX mfg_bom_lines_item ON mfg_bom_lines (item_id);
CREATE TABLE mfg_bom_outputs (
  id               INTEGER PRIMARY KEY,
  bom_id           INTEGER NOT NULL REFERENCES mfg_boms (id),
  line_no          INTEGER NOT NULL CHECK (line_no >= 1),
  item_id          INTEGER NOT NULL REFERENCES inv_items (id),
  kind             TEXT NOT NULL CHECK (kind IN ('co_product', 'by_product', 'scrap')),
  qty              TEXT NOT NULL CHECK ((qty <> '0' AND (qty = '0' OR ((qty GLOB '[1-9]*' OR qty GLOB '0.[0-9]*') AND qty NOT GLOB '*[^0-9.]*' AND qty NOT GLOB '*.*.*' AND qty NOT GLOB '*.' AND qty NOT GLOB '*.*0' AND (instr(qty, '.') = 0 OR length(qty) - instr(qty, '.') <= 8) AND (CASE WHEN instr(qty, '.') = 0 THEN length(qty) ELSE instr(qty, '.') - 1 END) <= 20)))),
  cost_weight      TEXT NOT NULL DEFAULT '1' CHECK ((cost_weight = '0' OR ((cost_weight GLOB '[1-9]*' OR cost_weight GLOB '0.[0-9]*') AND cost_weight NOT GLOB '*[^0-9.]*' AND cost_weight NOT GLOB '*.*.*' AND cost_weight NOT GLOB '*.' AND cost_weight NOT GLOB '*.*0' AND (instr(cost_weight, '.') = 0 OR length(cost_weight) - instr(cost_weight, '.') <= 10) AND (CASE WHEN instr(cost_weight, '.') = 0 THEN length(cost_weight) ELSE instr(cost_weight, '.') - 1 END) <= 20))),
  notes            TEXT CHECK (notes IS NULL OR length(notes) <= 300),
  UNIQUE (bom_id, line_no)
) STRICT;
CREATE INDEX mfg_bom_outputs_bom ON mfg_bom_outputs (bom_id);
CREATE TABLE mfg_bom_operations (
  id               INTEGER PRIMARY KEY,
  bom_id           INTEGER NOT NULL REFERENCES mfg_boms (id),
  seq              INTEGER NOT NULL CHECK (seq BETWEEN 1 AND 999),
  stage_id         INTEGER NOT NULL REFERENCES mfg_stages (id),
  work_center_id   INTEGER NOT NULL REFERENCES mfg_work_centers (id),
  labor_hours      TEXT NOT NULL DEFAULT '0' CHECK ((labor_hours = '0' OR ((labor_hours GLOB '[1-9]*' OR labor_hours GLOB '0.[0-9]*') AND labor_hours NOT GLOB '*[^0-9.]*' AND labor_hours NOT GLOB '*.*.*' AND labor_hours NOT GLOB '*.' AND labor_hours NOT GLOB '*.*0' AND (instr(labor_hours, '.') = 0 OR length(labor_hours) - instr(labor_hours, '.') <= 8) AND (CASE WHEN instr(labor_hours, '.') = 0 THEN length(labor_hours) ELSE instr(labor_hours, '.') - 1 END) <= 20))),
  machine_hours    TEXT NOT NULL DEFAULT '0' CHECK ((machine_hours = '0' OR ((machine_hours GLOB '[1-9]*' OR machine_hours GLOB '0.[0-9]*') AND machine_hours NOT GLOB '*[^0-9.]*' AND machine_hours NOT GLOB '*.*.*' AND machine_hours NOT GLOB '*.' AND machine_hours NOT GLOB '*.*0' AND (instr(machine_hours, '.') = 0 OR length(machine_hours) - instr(machine_hours, '.') <= 8) AND (CASE WHEN instr(machine_hours, '.') = 0 THEN length(machine_hours) ELSE instr(machine_hours, '.') - 1 END) <= 20))),
  notes            TEXT CHECK (notes IS NULL OR length(notes) <= 300),
  UNIQUE (bom_id, seq)
) STRICT;
CREATE INDEX mfg_bom_operations_bom ON mfg_bom_operations (bom_id);
CREATE TRIGGER mfg_bom_lines_ins BEFORE INSERT ON mfg_bom_lines WHEN (SELECT status FROM mfg_boms WHERE id = NEW.bom_id) IS NOT 'draft'
BEGIN SELECT RAISE(ABORT, 'bom lines change in draft only'); END;
CREATE TRIGGER mfg_bom_lines_upd BEFORE UPDATE ON mfg_bom_lines WHEN (SELECT status FROM mfg_boms WHERE id = OLD.bom_id) IS NOT 'draft'
BEGIN SELECT RAISE(ABORT, 'bom lines change in draft only'); END;
CREATE TRIGGER mfg_bom_lines_del BEFORE DELETE ON mfg_bom_lines WHEN (SELECT status FROM mfg_boms WHERE id = OLD.bom_id) IS NOT 'draft'
BEGIN SELECT RAISE(ABORT, 'bom lines change in draft only'); END;
CREATE TRIGGER mfg_bom_outputs_ins BEFORE INSERT ON mfg_bom_outputs WHEN (SELECT status FROM mfg_boms WHERE id = NEW.bom_id) IS NOT 'draft'
BEGIN SELECT RAISE(ABORT, 'bom outputs change in draft only'); END;
CREATE TRIGGER mfg_bom_outputs_upd BEFORE UPDATE ON mfg_bom_outputs WHEN (SELECT status FROM mfg_boms WHERE id = OLD.bom_id) IS NOT 'draft'
BEGIN SELECT RAISE(ABORT, 'bom outputs change in draft only'); END;
CREATE TRIGGER mfg_bom_outputs_del BEFORE DELETE ON mfg_bom_outputs WHEN (SELECT status FROM mfg_boms WHERE id = OLD.bom_id) IS NOT 'draft'
BEGIN SELECT RAISE(ABORT, 'bom outputs change in draft only'); END;
CREATE TRIGGER mfg_bom_operations_ins BEFORE INSERT ON mfg_bom_operations WHEN (SELECT status FROM mfg_boms WHERE id = NEW.bom_id) IS NOT 'draft'
BEGIN SELECT RAISE(ABORT, 'bom operations change in draft only'); END;
CREATE TRIGGER mfg_bom_operations_upd BEFORE UPDATE ON mfg_bom_operations WHEN (SELECT status FROM mfg_boms WHERE id = OLD.bom_id) IS NOT 'draft'
BEGIN SELECT RAISE(ABORT, 'bom operations change in draft only'); END;
CREATE TRIGGER mfg_bom_operations_del BEFORE DELETE ON mfg_bom_operations WHEN (SELECT status FROM mfg_boms WHERE id = OLD.bom_id) IS NOT 'draft'
BEGIN SELECT RAISE(ABORT, 'bom operations change in draft only'); END;

-- ── أوامر الإنتاج: لقطة الوصفة والتكلفة المعيارية تُحفظ عند الاعتماد ولا تتغير بتعديل الوصفة لاحقًا ──
CREATE TABLE mfg_orders (
  id                   INTEGER PRIMARY KEY,
  number               TEXT UNIQUE CHECK (number IS NULL OR length(number) BETWEEN 3 AND 60),
  series_id            INTEGER REFERENCES document_series (id),
  fiscal_year_id       INTEGER REFERENCES fiscal_years (id),
  branch_id            INTEGER NOT NULL REFERENCES branches (id),
  product_item_id      INTEGER NOT NULL REFERENCES inv_items (id),
  bom_id               INTEGER REFERENCES mfg_boms (id),
  bom_snapshot         TEXT CHECK (bom_snapshot IS NULL OR json_valid(bom_snapshot)),
  std_snapshot         TEXT CHECK (std_snapshot IS NULL OR json_valid(std_snapshot)),
  std_unit_cost        TEXT CHECK (std_unit_cost IS NULL OR (std_unit_cost = '0' OR ((std_unit_cost GLOB '[1-9]*' OR std_unit_cost GLOB '0.[0-9]*') AND std_unit_cost NOT GLOB '*[^0-9.]*' AND std_unit_cost NOT GLOB '*.*.*' AND std_unit_cost NOT GLOB '*.' AND std_unit_cost NOT GLOB '*.*0' AND (instr(std_unit_cost, '.') = 0 OR length(std_unit_cost) - instr(std_unit_cost, '.') <= 10) AND (CASE WHEN instr(std_unit_cost, '.') = 0 THEN length(std_unit_cost) ELSE instr(std_unit_cost, '.') - 1 END) <= 20))),
  qty_required         TEXT NOT NULL CHECK ((qty_required <> '0' AND (qty_required = '0' OR ((qty_required GLOB '[1-9]*' OR qty_required GLOB '0.[0-9]*') AND qty_required NOT GLOB '*[^0-9.]*' AND qty_required NOT GLOB '*.*.*' AND qty_required NOT GLOB '*.' AND qty_required NOT GLOB '*.*0' AND (instr(qty_required, '.') = 0 OR length(qty_required) - instr(qty_required, '.') <= 8) AND (CASE WHEN instr(qty_required, '.') = 0 THEN length(qty_required) ELSE instr(qty_required, '.') - 1 END) <= 20)))),
  qty_planned          TEXT NOT NULL CHECK ((qty_planned <> '0' AND (qty_planned = '0' OR ((qty_planned GLOB '[1-9]*' OR qty_planned GLOB '0.[0-9]*') AND qty_planned NOT GLOB '*[^0-9.]*' AND qty_planned NOT GLOB '*.*.*' AND qty_planned NOT GLOB '*.' AND qty_planned NOT GLOB '*.*0' AND (instr(qty_planned, '.') = 0 OR length(qty_planned) - instr(qty_planned, '.') <= 8) AND (CASE WHEN instr(qty_planned, '.') = 0 THEN length(qty_planned) ELSE instr(qty_planned, '.') - 1 END) <= 20)))),
  order_date           TEXT NOT NULL CHECK (date(order_date) IS order_date),
  start_date           TEXT CHECK (start_date IS NULL OR date(start_date) IS start_date),
  due_date             TEXT CHECK (due_date IS NULL OR date(due_date) IS due_date),
  source_warehouse_id  INTEGER NOT NULL REFERENCES inv_warehouses (id),
  output_warehouse_id  INTEGER NOT NULL REFERENCES inv_warehouses (id),
  cost_center_id       INTEGER REFERENCES cost_centers (id),
  wip_account_id       INTEGER REFERENCES accounts (id),
  priority             TEXT NOT NULL DEFAULT 'normal' CHECK (priority IN ('low', 'normal', 'high', 'urgent')),
  notes                TEXT CHECK (notes IS NULL OR length(notes) <= 1000),
  no_bom_reason        TEXT CHECK (no_bom_reason IS NULL OR length(no_bom_reason) BETWEEN 3 AND 500),
  status               TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'approved', 'planned', 'in_progress', 'partial', 'completed', 'closed', 'cancelled', 'reversed')),
  created_by           INTEGER NOT NULL,
  created_at           TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_by           INTEGER,
  updated_at           TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  approved_by          INTEGER,
  approved_at          TEXT,
  planned_by           INTEGER,
  planned_at           TEXT,
  closed_by            INTEGER,
  closed_at            TEXT,
  close_date           TEXT CHECK (close_date IS NULL OR date(close_date) IS close_date),
  close_reason         TEXT CHECK (close_reason IS NULL OR length(close_reason) <= 500),
  close_journal_id     INTEGER,
  close_variance       TEXT NOT NULL DEFAULT '0' CHECK (((close_variance = '0' OR ((close_variance GLOB '[1-9]*' OR close_variance GLOB '0.[0-9]*') AND close_variance NOT GLOB '*[^0-9.]*' AND close_variance NOT GLOB '*.*.*' AND close_variance NOT GLOB '*.' AND close_variance NOT GLOB '*.*0' AND (instr(close_variance, '.') = 0 OR length(close_variance) - instr(close_variance, '.') <= 8) AND (CASE WHEN instr(close_variance, '.') = 0 THEN length(close_variance) ELSE instr(close_variance, '.') - 1 END) <= 20)) OR (close_variance GLOB '-*' AND substr(close_variance, 2) <> '0' AND (substr(close_variance, 2) = '0' OR ((substr(close_variance, 2) GLOB '[1-9]*' OR substr(close_variance, 2) GLOB '0.[0-9]*') AND substr(close_variance, 2) NOT GLOB '*[^0-9.]*' AND substr(close_variance, 2) NOT GLOB '*.*.*' AND substr(close_variance, 2) NOT GLOB '*.' AND substr(close_variance, 2) NOT GLOB '*.*0' AND (instr(substr(close_variance, 2), '.') = 0 OR length(substr(close_variance, 2)) - instr(substr(close_variance, 2), '.') <= 8) AND (CASE WHEN instr(substr(close_variance, 2), '.') = 0 THEN length(substr(close_variance, 2)) ELSE instr(substr(close_variance, 2), '.') - 1 END) <= 20))))),
  cancelled_by         INTEGER,
  cancelled_at         TEXT,
  cancel_reason        TEXT CHECK (cancel_reason IS NULL OR length(cancel_reason) BETWEEN 3 AND 500),
  CHECK ((status = 'draft') = (approved_by IS NULL) OR status IN ('cancelled')),
  CHECK (due_date IS NULL OR start_date IS NULL OR due_date >= start_date),
  CHECK (status = 'draft' OR status = 'cancelled' OR wip_account_id IS NOT NULL)
) STRICT;
CREATE INDEX mfg_orders_status ON mfg_orders (status, due_date);
CREATE INDEX mfg_orders_product ON mfg_orders (product_item_id);
CREATE INDEX mfg_orders_branch ON mfg_orders (branch_id, order_date);
CREATE INDEX mfg_orders_bom ON mfg_orders (bom_id);
CREATE TRIGGER mfg_orders_no_delete BEFORE DELETE ON mfg_orders BEGIN SELECT RAISE(ABORT, 'production orders are kept; cancel instead'); END;
CREATE TRIGGER mfg_orders_frozen BEFORE UPDATE ON mfg_orders WHEN OLD.status NOT IN ('draft')
BEGIN
  SELECT RAISE(ABORT, 'an approved production order is frozen') WHERE NEW.product_item_id IS NOT OLD.product_item_id OR NEW.bom_id IS NOT OLD.bom_id
    OR NEW.bom_snapshot IS NOT OLD.bom_snapshot OR NEW.std_snapshot IS NOT OLD.std_snapshot OR NEW.qty_planned IS NOT OLD.qty_planned
    OR NEW.branch_id IS NOT OLD.branch_id OR NEW.wip_account_id IS NOT OLD.wip_account_id OR NEW.number IS NOT OLD.number
    OR NEW.source_warehouse_id IS NOT OLD.source_warehouse_id OR NEW.output_warehouse_id IS NOT OLD.output_warehouse_id OR NEW.cost_center_id IS NOT OLD.cost_center_id
    OR OLD.status IN ('cancelled', 'reversed');
END;
CREATE TABLE mfg_order_materials (
  id               INTEGER PRIMARY KEY,
  order_id         INTEGER NOT NULL REFERENCES mfg_orders (id),
  line_no          INTEGER NOT NULL CHECK (line_no >= 1),
  item_id          INTEGER NOT NULL REFERENCES inv_items (id),
  stage_id         INTEGER REFERENCES mfg_stages (id),
  std_qty          TEXT NOT NULL CHECK ((std_qty = '0' OR ((std_qty GLOB '[1-9]*' OR std_qty GLOB '0.[0-9]*') AND std_qty NOT GLOB '*[^0-9.]*' AND std_qty NOT GLOB '*.*.*' AND std_qty NOT GLOB '*.' AND std_qty NOT GLOB '*.*0' AND (instr(std_qty, '.') = 0 OR length(std_qty) - instr(std_qty, '.') <= 8) AND (CASE WHEN instr(std_qty, '.') = 0 THEN length(std_qty) ELSE instr(std_qty, '.') - 1 END) <= 20))),
  qty_per_unit     TEXT NOT NULL CHECK ((qty_per_unit = '0' OR ((qty_per_unit GLOB '[1-9]*' OR qty_per_unit GLOB '0.[0-9]*') AND qty_per_unit NOT GLOB '*[^0-9.]*' AND qty_per_unit NOT GLOB '*.*.*' AND qty_per_unit NOT GLOB '*.' AND qty_per_unit NOT GLOB '*.*0' AND (instr(qty_per_unit, '.') = 0 OR length(qty_per_unit) - instr(qty_per_unit, '.') <= 10) AND (CASE WHEN instr(qty_per_unit, '.') = 0 THEN length(qty_per_unit) ELSE instr(qty_per_unit, '.') - 1 END) <= 20))),
  scrap_pct        TEXT NOT NULL DEFAULT '0' CHECK ((scrap_pct = '0' OR ((scrap_pct GLOB '[1-9]*' OR scrap_pct GLOB '0.[0-9]*') AND scrap_pct NOT GLOB '*[^0-9.]*' AND scrap_pct NOT GLOB '*.*.*' AND scrap_pct NOT GLOB '*.' AND scrap_pct NOT GLOB '*.*0' AND (instr(scrap_pct, '.') = 0 OR length(scrap_pct) - instr(scrap_pct, '.') <= 8) AND (CASE WHEN instr(scrap_pct, '.') = 0 THEN length(scrap_pct) ELSE instr(scrap_pct, '.') - 1 END) <= 12))),
  std_unit_cost    TEXT NOT NULL DEFAULT '0' CHECK ((std_unit_cost = '0' OR ((std_unit_cost GLOB '[1-9]*' OR std_unit_cost GLOB '0.[0-9]*') AND std_unit_cost NOT GLOB '*[^0-9.]*' AND std_unit_cost NOT GLOB '*.*.*' AND std_unit_cost NOT GLOB '*.' AND std_unit_cost NOT GLOB '*.*0' AND (instr(std_unit_cost, '.') = 0 OR length(std_unit_cost) - instr(std_unit_cost, '.') <= 10) AND (CASE WHEN instr(std_unit_cost, '.') = 0 THEN length(std_unit_cost) ELSE instr(std_unit_cost, '.') - 1 END) <= 20))),
  UNIQUE (order_id, line_no)
) STRICT;
CREATE INDEX mfg_order_materials_order ON mfg_order_materials (order_id);
CREATE INDEX mfg_order_materials_item ON mfg_order_materials (item_id);
CREATE TABLE mfg_order_operations (
  id                 INTEGER PRIMARY KEY,
  order_id           INTEGER NOT NULL REFERENCES mfg_orders (id),
  seq                INTEGER NOT NULL CHECK (seq BETWEEN 1 AND 999),
  stage_id           INTEGER NOT NULL REFERENCES mfg_stages (id),
  work_center_id     INTEGER NOT NULL REFERENCES mfg_work_centers (id),
  std_labor_hours    TEXT NOT NULL CHECK ((std_labor_hours = '0' OR ((std_labor_hours GLOB '[1-9]*' OR std_labor_hours GLOB '0.[0-9]*') AND std_labor_hours NOT GLOB '*[^0-9.]*' AND std_labor_hours NOT GLOB '*.*.*' AND std_labor_hours NOT GLOB '*.' AND std_labor_hours NOT GLOB '*.*0' AND (instr(std_labor_hours, '.') = 0 OR length(std_labor_hours) - instr(std_labor_hours, '.') <= 8) AND (CASE WHEN instr(std_labor_hours, '.') = 0 THEN length(std_labor_hours) ELSE instr(std_labor_hours, '.') - 1 END) <= 20))),
  std_machine_hours  TEXT NOT NULL CHECK ((std_machine_hours = '0' OR ((std_machine_hours GLOB '[1-9]*' OR std_machine_hours GLOB '0.[0-9]*') AND std_machine_hours NOT GLOB '*[^0-9.]*' AND std_machine_hours NOT GLOB '*.*.*' AND std_machine_hours NOT GLOB '*.' AND std_machine_hours NOT GLOB '*.*0' AND (instr(std_machine_hours, '.') = 0 OR length(std_machine_hours) - instr(std_machine_hours, '.') <= 8) AND (CASE WHEN instr(std_machine_hours, '.') = 0 THEN length(std_machine_hours) ELSE instr(std_machine_hours, '.') - 1 END) <= 20))),
  labor_per_unit     TEXT NOT NULL CHECK ((labor_per_unit = '0' OR ((labor_per_unit GLOB '[1-9]*' OR labor_per_unit GLOB '0.[0-9]*') AND labor_per_unit NOT GLOB '*[^0-9.]*' AND labor_per_unit NOT GLOB '*.*.*' AND labor_per_unit NOT GLOB '*.' AND labor_per_unit NOT GLOB '*.*0' AND (instr(labor_per_unit, '.') = 0 OR length(labor_per_unit) - instr(labor_per_unit, '.') <= 10) AND (CASE WHEN instr(labor_per_unit, '.') = 0 THEN length(labor_per_unit) ELSE instr(labor_per_unit, '.') - 1 END) <= 20))),
  machine_per_unit   TEXT NOT NULL CHECK ((machine_per_unit = '0' OR ((machine_per_unit GLOB '[1-9]*' OR machine_per_unit GLOB '0.[0-9]*') AND machine_per_unit NOT GLOB '*[^0-9.]*' AND machine_per_unit NOT GLOB '*.*.*' AND machine_per_unit NOT GLOB '*.' AND machine_per_unit NOT GLOB '*.*0' AND (instr(machine_per_unit, '.') = 0 OR length(machine_per_unit) - instr(machine_per_unit, '.') <= 10) AND (CASE WHEN instr(machine_per_unit, '.') = 0 THEN length(machine_per_unit) ELSE instr(machine_per_unit, '.') - 1 END) <= 20))),
  labor_rate         TEXT NOT NULL CHECK ((labor_rate = '0' OR ((labor_rate GLOB '[1-9]*' OR labor_rate GLOB '0.[0-9]*') AND labor_rate NOT GLOB '*[^0-9.]*' AND labor_rate NOT GLOB '*.*.*' AND labor_rate NOT GLOB '*.' AND labor_rate NOT GLOB '*.*0' AND (instr(labor_rate, '.') = 0 OR length(labor_rate) - instr(labor_rate, '.') <= 10) AND (CASE WHEN instr(labor_rate, '.') = 0 THEN length(labor_rate) ELSE instr(labor_rate, '.') - 1 END) <= 20))),
  machine_rate       TEXT NOT NULL CHECK ((machine_rate = '0' OR ((machine_rate GLOB '[1-9]*' OR machine_rate GLOB '0.[0-9]*') AND machine_rate NOT GLOB '*[^0-9.]*' AND machine_rate NOT GLOB '*.*.*' AND machine_rate NOT GLOB '*.' AND machine_rate NOT GLOB '*.*0' AND (instr(machine_rate, '.') = 0 OR length(machine_rate) - instr(machine_rate, '.') <= 10) AND (CASE WHEN instr(machine_rate, '.') = 0 THEN length(machine_rate) ELSE instr(machine_rate, '.') - 1 END) <= 20))),
  overhead_basis     TEXT NOT NULL CHECK (overhead_basis IN ('none', 'labor_hours', 'machine_hours', 'labor_cost_pct', 'output_qty')),
  overhead_rate      TEXT NOT NULL CHECK ((overhead_rate = '0' OR ((overhead_rate GLOB '[1-9]*' OR overhead_rate GLOB '0.[0-9]*') AND overhead_rate NOT GLOB '*[^0-9.]*' AND overhead_rate NOT GLOB '*.*.*' AND overhead_rate NOT GLOB '*.' AND overhead_rate NOT GLOB '*.*0' AND (instr(overhead_rate, '.') = 0 OR length(overhead_rate) - instr(overhead_rate, '.') <= 10) AND (CASE WHEN instr(overhead_rate, '.') = 0 THEN length(overhead_rate) ELSE instr(overhead_rate, '.') - 1 END) <= 20))),
  UNIQUE (order_id, seq)
) STRICT;
CREATE INDEX mfg_order_operations_order ON mfg_order_operations (order_id);
CREATE TABLE mfg_order_outputs (
  id               INTEGER PRIMARY KEY,
  order_id         INTEGER NOT NULL REFERENCES mfg_orders (id),
  line_no          INTEGER NOT NULL CHECK (line_no >= 1),
  item_id          INTEGER NOT NULL REFERENCES inv_items (id),
  kind             TEXT NOT NULL CHECK (kind IN ('main', 'co_product', 'by_product', 'scrap')),
  planned_qty      TEXT NOT NULL CHECK ((planned_qty = '0' OR ((planned_qty GLOB '[1-9]*' OR planned_qty GLOB '0.[0-9]*') AND planned_qty NOT GLOB '*[^0-9.]*' AND planned_qty NOT GLOB '*.*.*' AND planned_qty NOT GLOB '*.' AND planned_qty NOT GLOB '*.*0' AND (instr(planned_qty, '.') = 0 OR length(planned_qty) - instr(planned_qty, '.') <= 8) AND (CASE WHEN instr(planned_qty, '.') = 0 THEN length(planned_qty) ELSE instr(planned_qty, '.') - 1 END) <= 20))),
  cost_weight      TEXT NOT NULL DEFAULT '1' CHECK ((cost_weight = '0' OR ((cost_weight GLOB '[1-9]*' OR cost_weight GLOB '0.[0-9]*') AND cost_weight NOT GLOB '*[^0-9.]*' AND cost_weight NOT GLOB '*.*.*' AND cost_weight NOT GLOB '*.' AND cost_weight NOT GLOB '*.*0' AND (instr(cost_weight, '.') = 0 OR length(cost_weight) - instr(cost_weight, '.') <= 10) AND (CASE WHEN instr(cost_weight, '.') = 0 THEN length(cost_weight) ELSE instr(cost_weight, '.') - 1 END) <= 20))),
  std_unit_value   TEXT NOT NULL DEFAULT '0' CHECK ((std_unit_value = '0' OR ((std_unit_value GLOB '[1-9]*' OR std_unit_value GLOB '0.[0-9]*') AND std_unit_value NOT GLOB '*[^0-9.]*' AND std_unit_value NOT GLOB '*.*.*' AND std_unit_value NOT GLOB '*.' AND std_unit_value NOT GLOB '*.*0' AND (instr(std_unit_value, '.') = 0 OR length(std_unit_value) - instr(std_unit_value, '.') <= 10) AND (CASE WHEN instr(std_unit_value, '.') = 0 THEN length(std_unit_value) ELSE instr(std_unit_value, '.') - 1 END) <= 20))),
  UNIQUE (order_id, line_no)
) STRICT;
CREATE INDEX mfg_order_outputs_order ON mfg_order_outputs (order_id);
CREATE TRIGGER mfg_order_materials_lock BEFORE INSERT ON mfg_order_materials WHEN (SELECT status FROM mfg_orders WHERE id = NEW.order_id) IS NOT 'draft'
BEGIN SELECT RAISE(ABORT, 'order snapshot is written at approval only'); END;
CREATE TRIGGER mfg_order_materials_fixed BEFORE UPDATE ON mfg_order_materials BEGIN SELECT RAISE(ABORT, 'order snapshot is immutable'); END;
CREATE TRIGGER mfg_order_materials_keep BEFORE DELETE ON mfg_order_materials WHEN (SELECT status FROM mfg_orders WHERE id = OLD.order_id) IS NOT 'draft'
BEGIN SELECT RAISE(ABORT, 'order snapshot is immutable'); END;
CREATE TRIGGER mfg_order_operations_lock BEFORE INSERT ON mfg_order_operations WHEN (SELECT status FROM mfg_orders WHERE id = NEW.order_id) IS NOT 'draft'
BEGIN SELECT RAISE(ABORT, 'order snapshot is written at approval only'); END;
CREATE TRIGGER mfg_order_operations_fixed BEFORE UPDATE ON mfg_order_operations BEGIN SELECT RAISE(ABORT, 'order snapshot is immutable'); END;
CREATE TRIGGER mfg_order_operations_keep BEFORE DELETE ON mfg_order_operations WHEN (SELECT status FROM mfg_orders WHERE id = OLD.order_id) IS NOT 'draft'
BEGIN SELECT RAISE(ABORT, 'order snapshot is immutable'); END;
CREATE TRIGGER mfg_order_outputs_lock BEFORE INSERT ON mfg_order_outputs WHEN (SELECT status FROM mfg_orders WHERE id = NEW.order_id) IS NOT 'draft'
BEGIN SELECT RAISE(ABORT, 'order snapshot is written at approval only'); END;
CREATE TRIGGER mfg_order_outputs_fixed BEFORE UPDATE ON mfg_order_outputs BEGIN SELECT RAISE(ABORT, 'order snapshot is immutable'); END;
CREATE TRIGGER mfg_order_outputs_keep BEFORE DELETE ON mfg_order_outputs WHEN (SELECT status FROM mfg_orders WHERE id = OLD.order_id) IS NOT 'draft'
BEGIN SELECT RAISE(ABORT, 'order snapshot is immutable'); END;

-- ── قيود التصنيع: رأس لكل قيد يُرسل إلى services.ledger.post() وسطوره كما أُرسلت ──
CREATE TABLE mfg_journals (
  id               INTEGER PRIMARY KEY,
  source_kind      TEXT NOT NULL CHECK (source_kind IN ('time', 'overhead_actual', 'allocation', 'receipt', 'close', 'reversal')),
  source_id        INTEGER NOT NULL,
  branch_id        INTEGER NOT NULL REFERENCES branches (id),
  entry_date       TEXT NOT NULL CHECK (date(entry_date) IS entry_date),
  description      TEXT NOT NULL CHECK (length(description) BETWEEN 1 AND 300),
  reverses_id      INTEGER UNIQUE REFERENCES mfg_journals (id),
  gl_number        TEXT UNIQUE CHECK (gl_number IS NULL OR length(gl_number) BETWEEN 3 AND 80),
  gl_total         TEXT CHECK (gl_total IS NULL OR (gl_total = '0' OR ((gl_total GLOB '[1-9]*' OR gl_total GLOB '0.[0-9]*') AND gl_total NOT GLOB '*[^0-9.]*' AND gl_total NOT GLOB '*.*.*' AND gl_total NOT GLOB '*.' AND gl_total NOT GLOB '*.*0' AND (instr(gl_total, '.') = 0 OR length(gl_total) - instr(gl_total, '.') <= 8) AND (CASE WHEN instr(gl_total, '.') = 0 THEN length(gl_total) ELSE instr(gl_total, '.') - 1 END) <= 20))),
  fiscal_period_id INTEGER REFERENCES fiscal_periods (id),
  created_by       INTEGER NOT NULL,
  created_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  CHECK ((gl_number IS NULL) = (gl_total IS NULL))
) STRICT;
CREATE INDEX mfg_journals_source ON mfg_journals (source_kind, source_id);
CREATE TRIGGER mfg_journals_no_delete BEFORE DELETE ON mfg_journals BEGIN SELECT RAISE(ABORT, 'manufacturing journals are immutable'); END;
CREATE TRIGGER mfg_journals_update_rules BEFORE UPDATE ON mfg_journals
BEGIN
  SELECT RAISE(ABORT, 'manufacturing journals are immutable') WHERE NOT (OLD.gl_number IS NULL AND NEW.gl_number IS NOT NULL
    AND NEW.source_kind = OLD.source_kind AND NEW.source_id = OLD.source_id AND NEW.branch_id = OLD.branch_id AND NEW.entry_date = OLD.entry_date
    AND NEW.reverses_id IS OLD.reverses_id);
END;
CREATE TABLE mfg_gl_lines (
  id             INTEGER PRIMARY KEY,
  journal_id     INTEGER NOT NULL REFERENCES mfg_journals (id),
  line_no        INTEGER NOT NULL CHECK (line_no >= 1),
  role           TEXT NOT NULL CHECK (role IN ('wip', 'labor', 'machine', 'overhead', 'overhead_expense', 'counter', 'abnormal', 'variance')),
  account_id     INTEGER NOT NULL REFERENCES accounts (id),
  cost_center_id INTEGER REFERENCES cost_centers (id),
  currency_id    INTEGER NOT NULL REFERENCES currencies (id),
  rate           TEXT NOT NULL CHECK (rate = '1'),
  rate_source    TEXT NOT NULL CHECK (rate_source = 'base'),
  debit_fc       TEXT NOT NULL DEFAULT '0' CHECK ((debit_fc = '0' OR ((debit_fc GLOB '[1-9]*' OR debit_fc GLOB '0.[0-9]*') AND debit_fc NOT GLOB '*[^0-9.]*' AND debit_fc NOT GLOB '*.*.*' AND debit_fc NOT GLOB '*.' AND debit_fc NOT GLOB '*.*0' AND (instr(debit_fc, '.') = 0 OR length(debit_fc) - instr(debit_fc, '.') <= 8) AND (CASE WHEN instr(debit_fc, '.') = 0 THEN length(debit_fc) ELSE instr(debit_fc, '.') - 1 END) <= 20))),
  credit_fc      TEXT NOT NULL DEFAULT '0' CHECK ((credit_fc = '0' OR ((credit_fc GLOB '[1-9]*' OR credit_fc GLOB '0.[0-9]*') AND credit_fc NOT GLOB '*[^0-9.]*' AND credit_fc NOT GLOB '*.*.*' AND credit_fc NOT GLOB '*.' AND credit_fc NOT GLOB '*.*0' AND (instr(credit_fc, '.') = 0 OR length(credit_fc) - instr(credit_fc, '.') <= 8) AND (CASE WHEN instr(credit_fc, '.') = 0 THEN length(credit_fc) ELSE instr(credit_fc, '.') - 1 END) <= 20))),
  debit          TEXT NOT NULL DEFAULT '0' CHECK ((debit = '0' OR ((debit GLOB '[1-9]*' OR debit GLOB '0.[0-9]*') AND debit NOT GLOB '*[^0-9.]*' AND debit NOT GLOB '*.*.*' AND debit NOT GLOB '*.' AND debit NOT GLOB '*.*0' AND (instr(debit, '.') = 0 OR length(debit) - instr(debit, '.') <= 8) AND (CASE WHEN instr(debit, '.') = 0 THEN length(debit) ELSE instr(debit, '.') - 1 END) <= 20))),
  credit         TEXT NOT NULL DEFAULT '0' CHECK ((credit = '0' OR ((credit GLOB '[1-9]*' OR credit GLOB '0.[0-9]*') AND credit NOT GLOB '*[^0-9.]*' AND credit NOT GLOB '*.*.*' AND credit NOT GLOB '*.' AND credit NOT GLOB '*.*0' AND (instr(credit, '.') = 0 OR length(credit) - instr(credit, '.') <= 8) AND (CASE WHEN instr(credit, '.') = 0 THEN length(credit) ELSE instr(credit, '.') - 1 END) <= 20))),
  UNIQUE (journal_id, line_no),
  CHECK ((debit = '0') <> (credit = '0')),
  CHECK (debit_fc = debit AND credit_fc = credit)
) STRICT;
CREATE INDEX mfg_gl_lines_journal ON mfg_gl_lines (journal_id);
CREATE INDEX mfg_gl_lines_account ON mfg_gl_lines (account_id);
CREATE TRIGGER mfg_gl_lines_insert_rules BEFORE INSERT ON mfg_gl_lines
WHEN NOT EXISTS (SELECT 1 FROM mfg_journals WHERE id = NEW.journal_id AND gl_number IS NULL)
BEGIN SELECT RAISE(ABORT, 'manufacturing journal lines are written while posting only'); END;
CREATE TRIGGER mfg_gl_lines_no_update BEFORE UPDATE ON mfg_gl_lines BEGIN SELECT RAISE(ABORT, 'manufacturing journal lines are immutable'); END;
CREATE TRIGGER mfg_gl_lines_no_delete BEFORE DELETE ON mfg_gl_lines BEGIN SELECT RAISE(ABORT, 'manufacturing journal lines are immutable'); END;

-- ── صرف الخامات ومرتجعها (المخزون عبر المحرك المركزي: إذن صرف/مرتجع بمصدر manufacturing) ──
CREATE TABLE mfg_material_docs (
  id                  INTEGER PRIMARY KEY,
  kind                TEXT NOT NULL CHECK (kind IN ('issue', 'return')),
  number              TEXT UNIQUE CHECK (number IS NULL OR length(number) BETWEEN 3 AND 60),
  series_id           INTEGER REFERENCES document_series (id),
  fiscal_year_id      INTEGER REFERENCES fiscal_years (id),
  fiscal_period_id    INTEGER REFERENCES fiscal_periods (id),
  order_id            INTEGER NOT NULL REFERENCES mfg_orders (id),
  branch_id           INTEGER NOT NULL REFERENCES branches (id),
  warehouse_id        INTEGER NOT NULL REFERENCES inv_warehouses (id),
  doc_date            TEXT NOT NULL CHECK (date(doc_date) IS doc_date),
  stage_id            INTEGER REFERENCES mfg_stages (id),
  return_of_id        INTEGER REFERENCES mfg_material_docs (id),
  status              TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'posted', 'reversed', 'cancelled')),
  over_reason         TEXT CHECK (over_reason IS NULL OR length(over_reason) BETWEEN 3 AND 500),
  override_reason     TEXT CHECK (override_reason IS NULL OR length(override_reason) BETWEEN 3 AND 500),
  notes               TEXT CHECK (notes IS NULL OR length(notes) <= 1000),
  inv_doc_id          INTEGER REFERENCES inv_documents (id),
  total_value         TEXT CHECK (total_value IS NULL OR (total_value = '0' OR ((total_value GLOB '[1-9]*' OR total_value GLOB '0.[0-9]*') AND total_value NOT GLOB '*[^0-9.]*' AND total_value NOT GLOB '*.*.*' AND total_value NOT GLOB '*.' AND total_value NOT GLOB '*.*0' AND (instr(total_value, '.') = 0 OR length(total_value) - instr(total_value, '.') <= 8) AND (CASE WHEN instr(total_value, '.') = 0 THEN length(total_value) ELSE instr(total_value, '.') - 1 END) <= 20))),
  created_by          INTEGER NOT NULL,
  created_at          TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  updated_at          TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  posted_by           INTEGER,
  posted_at           TEXT,
  reversed_by         INTEGER,
  reversed_at         TEXT,
  reversal_date       TEXT CHECK (reversal_date IS NULL OR date(reversal_date) IS reversal_date),
  reversal_reason     TEXT CHECK (reversal_reason IS NULL OR length(reversal_reason) BETWEEN 3 AND 500),
  reversal_inv_doc_id INTEGER REFERENCES inv_documents (id),
  CHECK ((status IN ('posted', 'reversed')) = (inv_doc_id IS NOT NULL)),
  CHECK (kind = 'return' OR return_of_id IS NULL)
) STRICT;
CREATE INDEX mfg_material_docs_order ON mfg_material_docs (order_id, kind, status);
CREATE INDEX mfg_material_docs_date ON mfg_material_docs (doc_date);
CREATE TRIGGER mfg_material_docs_no_delete BEFORE DELETE ON mfg_material_docs BEGIN SELECT RAISE(ABORT, 'material documents are kept; cancel instead'); END;
CREATE TRIGGER mfg_material_docs_frozen BEFORE UPDATE ON mfg_material_docs WHEN OLD.status IN ('reversed', 'cancelled')
  OR (OLD.status = 'posted' AND (NEW.status NOT IN ('posted', 'reversed') OR NEW.inv_doc_id IS NOT OLD.inv_doc_id OR NEW.total_value IS NOT OLD.total_value OR NEW.order_id IS NOT OLD.order_id OR NEW.doc_date IS NOT OLD.doc_date))
BEGIN SELECT RAISE(ABORT, 'a posted material document is frozen'); END;
CREATE TABLE mfg_material_lines (
  id                 INTEGER PRIMARY KEY,
  doc_id             INTEGER NOT NULL REFERENCES mfg_material_docs (id),
  line_no            INTEGER NOT NULL CHECK (line_no >= 1),
  order_material_id  INTEGER REFERENCES mfg_order_materials (id),
  item_id            INTEGER NOT NULL REFERENCES inv_items (id),
  unit_id            INTEGER NOT NULL REFERENCES units (id),
  qty                TEXT NOT NULL CHECK ((qty <> '0' AND (qty = '0' OR ((qty GLOB '[1-9]*' OR qty GLOB '0.[0-9]*') AND qty NOT GLOB '*[^0-9.]*' AND qty NOT GLOB '*.*.*' AND qty NOT GLOB '*.' AND qty NOT GLOB '*.*0' AND (instr(qty, '.') = 0 OR length(qty) - instr(qty, '.') <= 8) AND (CASE WHEN instr(qty, '.') = 0 THEN length(qty) ELSE instr(qty, '.') - 1 END) <= 20)))),
  factor             TEXT NOT NULL CHECK ((factor <> '0' AND (factor = '0' OR ((factor GLOB '[1-9]*' OR factor GLOB '0.[0-9]*') AND factor NOT GLOB '*[^0-9.]*' AND factor NOT GLOB '*.*.*' AND factor NOT GLOB '*.' AND factor NOT GLOB '*.*0' AND (instr(factor, '.') = 0 OR length(factor) - instr(factor, '.') <= 8) AND (CASE WHEN instr(factor, '.') = 0 THEN length(factor) ELSE instr(factor, '.') - 1 END) <= 20)))),
  base_qty           TEXT NOT NULL CHECK ((base_qty <> '0' AND (base_qty = '0' OR ((base_qty GLOB '[1-9]*' OR base_qty GLOB '0.[0-9]*') AND base_qty NOT GLOB '*[^0-9.]*' AND base_qty NOT GLOB '*.*.*' AND base_qty NOT GLOB '*.' AND base_qty NOT GLOB '*.*0' AND (instr(base_qty, '.') = 0 OR length(base_qty) - instr(base_qty, '.') <= 8) AND (CASE WHEN instr(base_qty, '.') = 0 THEN length(base_qty) ELSE instr(base_qty, '.') - 1 END) <= 20)))),
  batch_id           INTEGER REFERENCES inv_batches (id),
  location_id        INTEGER REFERENCES inv_locations (id),
  serials            TEXT CHECK (serials IS NULL OR json_valid(serials)),
  override_fefo      INTEGER NOT NULL DEFAULT 0 CHECK (override_fefo IN (0, 1)),
  ref_line_id        INTEGER REFERENCES mfg_material_lines (id),
  inv_line_id        INTEGER REFERENCES inv_document_lines (id),
  value              TEXT CHECK (value IS NULL OR (value = '0' OR ((value GLOB '[1-9]*' OR value GLOB '0.[0-9]*') AND value NOT GLOB '*[^0-9.]*' AND value NOT GLOB '*.*.*' AND value NOT GLOB '*.' AND value NOT GLOB '*.*0' AND (instr(value, '.') = 0 OR length(value) - instr(value, '.') <= 8) AND (CASE WHEN instr(value, '.') = 0 THEN length(value) ELSE instr(value, '.') - 1 END) <= 20))),
  UNIQUE (doc_id, line_no)
) STRICT;
CREATE INDEX mfg_material_lines_doc ON mfg_material_lines (doc_id);
CREATE INDEX mfg_material_lines_om ON mfg_material_lines (order_material_id);
CREATE TRIGGER mfg_material_lines_ins BEFORE INSERT ON mfg_material_lines WHEN (SELECT status FROM mfg_material_docs WHERE id = NEW.doc_id) IS NOT 'draft'
BEGIN SELECT RAISE(ABORT, 'material lines change in draft only'); END;
CREATE TRIGGER mfg_material_lines_del BEFORE DELETE ON mfg_material_lines WHEN (SELECT status FROM mfg_material_docs WHERE id = OLD.doc_id) IS NOT 'draft'
BEGIN SELECT RAISE(ABORT, 'material lines change in draft only'); END;
CREATE TRIGGER mfg_material_lines_upd BEFORE UPDATE ON mfg_material_lines WHEN (SELECT status FROM mfg_material_docs WHERE id = OLD.doc_id) IN ('reversed', 'cancelled')
  OR ((SELECT status FROM mfg_material_docs WHERE id = OLD.doc_id) = 'posted' AND (NEW.base_qty IS NOT OLD.base_qty OR NEW.item_id IS NOT OLD.item_id OR NEW.value IS NOT OLD.value))
BEGIN SELECT RAISE(ABORT, 'material lines change in draft only'); END;

-- ── تسجيل العمالة الصناعية وساعات التشغيل (عنصر تكلفة فقط؛ لا رواتب ولا شؤون موظفين) ──
CREATE TABLE mfg_time_entries (
  id                  INTEGER PRIMARY KEY,
  number              TEXT NOT NULL UNIQUE CHECK (length(number) BETWEEN 3 AND 60),
  series_id           INTEGER REFERENCES document_series (id),
  order_id            INTEGER NOT NULL REFERENCES mfg_orders (id),
  operation_id        INTEGER REFERENCES mfg_order_operations (id),
  branch_id           INTEGER NOT NULL REFERENCES branches (id),
  stage_id            INTEGER REFERENCES mfg_stages (id),
  work_center_id      INTEGER NOT NULL REFERENCES mfg_work_centers (id),
  cost_center_id      INTEGER REFERENCES cost_centers (id),
  entry_date          TEXT NOT NULL CHECK (date(entry_date) IS entry_date),
  labor_hours         TEXT NOT NULL DEFAULT '0' CHECK ((labor_hours = '0' OR ((labor_hours GLOB '[1-9]*' OR labor_hours GLOB '0.[0-9]*') AND labor_hours NOT GLOB '*[^0-9.]*' AND labor_hours NOT GLOB '*.*.*' AND labor_hours NOT GLOB '*.' AND labor_hours NOT GLOB '*.*0' AND (instr(labor_hours, '.') = 0 OR length(labor_hours) - instr(labor_hours, '.') <= 8) AND (CASE WHEN instr(labor_hours, '.') = 0 THEN length(labor_hours) ELSE instr(labor_hours, '.') - 1 END) <= 20))),
  labor_rate          TEXT NOT NULL DEFAULT '0' CHECK ((labor_rate = '0' OR ((labor_rate GLOB '[1-9]*' OR labor_rate GLOB '0.[0-9]*') AND labor_rate NOT GLOB '*[^0-9.]*' AND labor_rate NOT GLOB '*.*.*' AND labor_rate NOT GLOB '*.' AND labor_rate NOT GLOB '*.*0' AND (instr(labor_rate, '.') = 0 OR length(labor_rate) - instr(labor_rate, '.') <= 10) AND (CASE WHEN instr(labor_rate, '.') = 0 THEN length(labor_rate) ELSE instr(labor_rate, '.') - 1 END) <= 20))),
  labor_cost          TEXT NOT NULL DEFAULT '0' CHECK ((labor_cost = '0' OR ((labor_cost GLOB '[1-9]*' OR labor_cost GLOB '0.[0-9]*') AND labor_cost NOT GLOB '*[^0-9.]*' AND labor_cost NOT GLOB '*.*.*' AND labor_cost NOT GLOB '*.' AND labor_cost NOT GLOB '*.*0' AND (instr(labor_cost, '.') = 0 OR length(labor_cost) - instr(labor_cost, '.') <= 8) AND (CASE WHEN instr(labor_cost, '.') = 0 THEN length(labor_cost) ELSE instr(labor_cost, '.') - 1 END) <= 20))),
  machine_hours       TEXT NOT NULL DEFAULT '0' CHECK ((machine_hours = '0' OR ((machine_hours GLOB '[1-9]*' OR machine_hours GLOB '0.[0-9]*') AND machine_hours NOT GLOB '*[^0-9.]*' AND machine_hours NOT GLOB '*.*.*' AND machine_hours NOT GLOB '*.' AND machine_hours NOT GLOB '*.*0' AND (instr(machine_hours, '.') = 0 OR length(machine_hours) - instr(machine_hours, '.') <= 8) AND (CASE WHEN instr(machine_hours, '.') = 0 THEN length(machine_hours) ELSE instr(machine_hours, '.') - 1 END) <= 20))),
  machine_rate        TEXT NOT NULL DEFAULT '0' CHECK ((machine_rate = '0' OR ((machine_rate GLOB '[1-9]*' OR machine_rate GLOB '0.[0-9]*') AND machine_rate NOT GLOB '*[^0-9.]*' AND machine_rate NOT GLOB '*.*.*' AND machine_rate NOT GLOB '*.' AND machine_rate NOT GLOB '*.*0' AND (instr(machine_rate, '.') = 0 OR length(machine_rate) - instr(machine_rate, '.') <= 10) AND (CASE WHEN instr(machine_rate, '.') = 0 THEN length(machine_rate) ELSE instr(machine_rate, '.') - 1 END) <= 20))),
  machine_cost        TEXT NOT NULL DEFAULT '0' CHECK ((machine_cost = '0' OR ((machine_cost GLOB '[1-9]*' OR machine_cost GLOB '0.[0-9]*') AND machine_cost NOT GLOB '*[^0-9.]*' AND machine_cost NOT GLOB '*.*.*' AND machine_cost NOT GLOB '*.' AND machine_cost NOT GLOB '*.*0' AND (instr(machine_cost, '.') = 0 OR length(machine_cost) - instr(machine_cost, '.') <= 8) AND (CASE WHEN instr(machine_cost, '.') = 0 THEN length(machine_cost) ELSE instr(machine_cost, '.') - 1 END) <= 20))),
  overhead_basis      TEXT NOT NULL DEFAULT 'none' CHECK (overhead_basis IN ('none', 'labor_hours', 'machine_hours', 'labor_cost_pct', 'output_qty')),
  overhead_rate       TEXT NOT NULL DEFAULT '0' CHECK ((overhead_rate = '0' OR ((overhead_rate GLOB '[1-9]*' OR overhead_rate GLOB '0.[0-9]*') AND overhead_rate NOT GLOB '*[^0-9.]*' AND overhead_rate NOT GLOB '*.*.*' AND overhead_rate NOT GLOB '*.' AND overhead_rate NOT GLOB '*.*0' AND (instr(overhead_rate, '.') = 0 OR length(overhead_rate) - instr(overhead_rate, '.') <= 10) AND (CASE WHEN instr(overhead_rate, '.') = 0 THEN length(overhead_rate) ELSE instr(overhead_rate, '.') - 1 END) <= 20))),
  overhead_amount     TEXT NOT NULL DEFAULT '0' CHECK ((overhead_amount = '0' OR ((overhead_amount GLOB '[1-9]*' OR overhead_amount GLOB '0.[0-9]*') AND overhead_amount NOT GLOB '*[^0-9.]*' AND overhead_amount NOT GLOB '*.*.*' AND overhead_amount NOT GLOB '*.' AND overhead_amount NOT GLOB '*.*0' AND (instr(overhead_amount, '.') = 0 OR length(overhead_amount) - instr(overhead_amount, '.') <= 8) AND (CASE WHEN instr(overhead_amount, '.') = 0 THEN length(overhead_amount) ELSE instr(overhead_amount, '.') - 1 END) <= 20))),
  rate_reason         TEXT CHECK (rate_reason IS NULL OR length(rate_reason) BETWEEN 3 AND 500),
  notes               TEXT CHECK (notes IS NULL OR length(notes) <= 1000),
  status              TEXT NOT NULL DEFAULT 'posted' CHECK (status IN ('posted', 'reversed')),
  journal_id          INTEGER REFERENCES mfg_journals (id),
  reversal_journal_id INTEGER REFERENCES mfg_journals (id),
  created_by          INTEGER NOT NULL,
  created_at          TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  reversed_by         INTEGER,
  reversed_at         TEXT,
  reversal_date       TEXT CHECK (reversal_date IS NULL OR date(reversal_date) IS reversal_date),
  reversal_reason     TEXT CHECK (reversal_reason IS NULL OR length(reversal_reason) BETWEEN 3 AND 500),
  CHECK (labor_cost <> '0' OR machine_cost <> '0' OR labor_hours <> '0' OR machine_hours <> '0')
) STRICT;
CREATE INDEX mfg_time_entries_order ON mfg_time_entries (order_id, status);
CREATE INDEX mfg_time_entries_wc ON mfg_time_entries (work_center_id, entry_date);
CREATE TRIGGER mfg_time_entries_no_delete BEFORE DELETE ON mfg_time_entries BEGIN SELECT RAISE(ABORT, 'time entries are kept; reverse instead'); END;
CREATE TRIGGER mfg_time_entries_frozen BEFORE UPDATE ON mfg_time_entries WHEN OLD.status = 'reversed'
  OR NEW.labor_cost IS NOT OLD.labor_cost OR NEW.machine_cost IS NOT OLD.machine_cost OR NEW.overhead_amount IS NOT OLD.overhead_amount
  OR NEW.order_id IS NOT OLD.order_id OR NEW.entry_date IS NOT OLD.entry_date OR (OLD.journal_id IS NOT NULL AND NEW.journal_id IS NOT OLD.journal_id)
BEGIN SELECT RAISE(ABORT, 'a posted time entry is frozen'); END;

-- ── التكاليف الصناعية غير المباشرة الفعلية (مصروف فعلي مقابل حساب مستحق/محدد) ──
CREATE TABLE mfg_overhead_actuals (
  id                  INTEGER PRIMARY KEY,
  number              TEXT NOT NULL UNIQUE CHECK (length(number) BETWEEN 3 AND 60),
  series_id           INTEGER REFERENCES document_series (id),
  branch_id           INTEGER NOT NULL REFERENCES branches (id),
  work_center_id      INTEGER REFERENCES mfg_work_centers (id),
  cost_center_id      INTEGER REFERENCES cost_centers (id),
  entry_date          TEXT NOT NULL CHECK (date(entry_date) IS entry_date),
  category            TEXT NOT NULL CHECK (category IN ('electricity', 'water', 'fuel', 'rent', 'supplies', 'other')),
  amount              TEXT NOT NULL CHECK ((amount <> '0' AND (amount = '0' OR ((amount GLOB '[1-9]*' OR amount GLOB '0.[0-9]*') AND amount NOT GLOB '*[^0-9.]*' AND amount NOT GLOB '*.*.*' AND amount NOT GLOB '*.' AND amount NOT GLOB '*.*0' AND (instr(amount, '.') = 0 OR length(amount) - instr(amount, '.') <= 8) AND (CASE WHEN instr(amount, '.') = 0 THEN length(amount) ELSE instr(amount, '.') - 1 END) <= 20)))),
  expense_account_id  INTEGER NOT NULL REFERENCES accounts (id),
  counter_account_id  INTEGER NOT NULL REFERENCES accounts (id),
  description         TEXT CHECK (description IS NULL OR length(description) <= 300),
  status              TEXT NOT NULL DEFAULT 'posted' CHECK (status IN ('posted', 'reversed')),
  allocation_id       INTEGER,
  journal_id          INTEGER REFERENCES mfg_journals (id),
  reversal_journal_id INTEGER REFERENCES mfg_journals (id),
  created_by          INTEGER NOT NULL,
  created_at          TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  reversed_by         INTEGER,
  reversed_at         TEXT,
  reversal_date       TEXT CHECK (reversal_date IS NULL OR date(reversal_date) IS reversal_date),
  reversal_reason     TEXT CHECK (reversal_reason IS NULL OR length(reversal_reason) BETWEEN 3 AND 500)
) STRICT;
CREATE INDEX mfg_overhead_actuals_wc ON mfg_overhead_actuals (work_center_id, entry_date);
CREATE TRIGGER mfg_overhead_actuals_no_delete BEFORE DELETE ON mfg_overhead_actuals BEGIN SELECT RAISE(ABORT, 'overhead entries are kept; reverse instead'); END;
CREATE TRIGGER mfg_overhead_actuals_frozen BEFORE UPDATE ON mfg_overhead_actuals WHEN OLD.status = 'reversed'
  OR NEW.amount IS NOT OLD.amount OR NEW.entry_date IS NOT OLD.entry_date OR NEW.work_center_id IS NOT OLD.work_center_id
  OR (OLD.allocation_id IS NOT NULL AND NEW.allocation_id IS NOT NULL AND NEW.allocation_id IS NOT OLD.allocation_id)
  OR (NEW.status = 'reversed' AND NEW.allocation_id IS NOT NULL)
BEGIN SELECT RAISE(ABORT, 'an overhead entry is frozen; an allocated entry is reversed after its allocation'); END;

-- ── تحميل التكاليف غير المباشرة بالمعدل الفعلي (دفعة توزيع لكل مركز وفترة؛ كل مصروف يُحمَّل مرة واحدة) ──
CREATE TABLE mfg_allocations (
  id                  INTEGER PRIMARY KEY,
  number              TEXT NOT NULL UNIQUE CHECK (length(number) BETWEEN 3 AND 60),
  series_id           INTEGER REFERENCES document_series (id),
  branch_id           INTEGER NOT NULL REFERENCES branches (id),
  work_center_id      INTEGER NOT NULL REFERENCES mfg_work_centers (id),
  basis               TEXT NOT NULL CHECK (basis IN ('labor_hours', 'machine_hours', 'labor_cost', 'output_qty')),
  period_from         TEXT NOT NULL CHECK (date(period_from) IS period_from),
  period_to           TEXT NOT NULL CHECK (date(period_to) IS period_to),
  entry_date          TEXT NOT NULL CHECK (date(entry_date) IS entry_date),
  total_amount        TEXT NOT NULL CHECK ((total_amount <> '0' AND (total_amount = '0' OR ((total_amount GLOB '[1-9]*' OR total_amount GLOB '0.[0-9]*') AND total_amount NOT GLOB '*[^0-9.]*' AND total_amount NOT GLOB '*.*.*' AND total_amount NOT GLOB '*.' AND total_amount NOT GLOB '*.*0' AND (instr(total_amount, '.') = 0 OR length(total_amount) - instr(total_amount, '.') <= 8) AND (CASE WHEN instr(total_amount, '.') = 0 THEN length(total_amount) ELSE instr(total_amount, '.') - 1 END) <= 20)))),
  total_basis         TEXT NOT NULL CHECK ((total_basis <> '0' AND (total_basis = '0' OR ((total_basis GLOB '[1-9]*' OR total_basis GLOB '0.[0-9]*') AND total_basis NOT GLOB '*[^0-9.]*' AND total_basis NOT GLOB '*.*.*' AND total_basis NOT GLOB '*.' AND total_basis NOT GLOB '*.*0' AND (instr(total_basis, '.') = 0 OR length(total_basis) - instr(total_basis, '.') <= 8) AND (CASE WHEN instr(total_basis, '.') = 0 THEN length(total_basis) ELSE instr(total_basis, '.') - 1 END) <= 20)))),
  rate                TEXT NOT NULL CHECK ((rate = '0' OR ((rate GLOB '[1-9]*' OR rate GLOB '0.[0-9]*') AND rate NOT GLOB '*[^0-9.]*' AND rate NOT GLOB '*.*.*' AND rate NOT GLOB '*.' AND rate NOT GLOB '*.*0' AND (instr(rate, '.') = 0 OR length(rate) - instr(rate, '.') <= 10) AND (CASE WHEN instr(rate, '.') = 0 THEN length(rate) ELSE instr(rate, '.') - 1 END) <= 20))),
  status              TEXT NOT NULL DEFAULT 'posted' CHECK (status IN ('posted', 'reversed')),
  journal_id          INTEGER REFERENCES mfg_journals (id),
  reversal_journal_id INTEGER REFERENCES mfg_journals (id),
  notes               TEXT CHECK (notes IS NULL OR length(notes) <= 1000),
  created_by          INTEGER NOT NULL,
  created_at          TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  reversed_by         INTEGER,
  reversed_at         TEXT,
  reversal_date       TEXT CHECK (reversal_date IS NULL OR date(reversal_date) IS reversal_date),
  reversal_reason     TEXT CHECK (reversal_reason IS NULL OR length(reversal_reason) BETWEEN 3 AND 500),
  CHECK (period_to >= period_from)
) STRICT;
CREATE TRIGGER mfg_allocations_no_delete BEFORE DELETE ON mfg_allocations BEGIN SELECT RAISE(ABORT, 'allocations are kept; reverse instead'); END;
CREATE TRIGGER mfg_allocations_frozen BEFORE UPDATE ON mfg_allocations WHEN OLD.status = 'reversed' OR NEW.total_amount IS NOT OLD.total_amount OR NEW.rate IS NOT OLD.rate
BEGIN SELECT RAISE(ABORT, 'an allocation is frozen'); END;
CREATE TABLE mfg_allocation_lines (
  id             INTEGER PRIMARY KEY,
  allocation_id  INTEGER NOT NULL REFERENCES mfg_allocations (id),
  order_id       INTEGER NOT NULL REFERENCES mfg_orders (id),
  stage_id       INTEGER REFERENCES mfg_stages (id),
  basis_qty      TEXT NOT NULL CHECK ((basis_qty = '0' OR ((basis_qty GLOB '[1-9]*' OR basis_qty GLOB '0.[0-9]*') AND basis_qty NOT GLOB '*[^0-9.]*' AND basis_qty NOT GLOB '*.*.*' AND basis_qty NOT GLOB '*.' AND basis_qty NOT GLOB '*.*0' AND (instr(basis_qty, '.') = 0 OR length(basis_qty) - instr(basis_qty, '.') <= 8) AND (CASE WHEN instr(basis_qty, '.') = 0 THEN length(basis_qty) ELSE instr(basis_qty, '.') - 1 END) <= 20))),
  amount         TEXT NOT NULL CHECK ((amount = '0' OR ((amount GLOB '[1-9]*' OR amount GLOB '0.[0-9]*') AND amount NOT GLOB '*[^0-9.]*' AND amount NOT GLOB '*.*.*' AND amount NOT GLOB '*.' AND amount NOT GLOB '*.*0' AND (instr(amount, '.') = 0 OR length(amount) - instr(amount, '.') <= 8) AND (CASE WHEN instr(amount, '.') = 0 THEN length(amount) ELSE instr(amount, '.') - 1 END) <= 20)))
) STRICT;
CREATE INDEX mfg_allocation_lines_alloc ON mfg_allocation_lines (allocation_id);
CREATE TRIGGER mfg_allocation_lines_fixed BEFORE UPDATE ON mfg_allocation_lines BEGIN SELECT RAISE(ABORT, 'allocation lines are immutable'); END;
CREATE TRIGGER mfg_allocation_lines_keep BEFORE DELETE ON mfg_allocation_lines BEGIN SELECT RAISE(ABORT, 'allocation lines are immutable'); END;

-- ── استلام الإنتاج التام ونصف التام والمنتجات الثانوية والمخلفات والتالف (التكلفة من محرك تكلفة الإنتاج) ──
CREATE TABLE mfg_receipts (
  id                  INTEGER PRIMARY KEY,
  number              TEXT NOT NULL UNIQUE CHECK (length(number) BETWEEN 3 AND 60),
  series_id           INTEGER REFERENCES document_series (id),
  fiscal_period_id    INTEGER REFERENCES fiscal_periods (id),
  order_id            INTEGER NOT NULL REFERENCES mfg_orders (id),
  branch_id           INTEGER NOT NULL REFERENCES branches (id),
  stage_id            INTEGER REFERENCES mfg_stages (id),
  receipt_date        TEXT NOT NULL CHECK (date(receipt_date) IS receipt_date),
  is_final            INTEGER NOT NULL DEFAULT 0 CHECK (is_final IN (0, 1)),
  processed_qty       TEXT NOT NULL CHECK ((processed_qty = '0' OR ((processed_qty GLOB '[1-9]*' OR processed_qty GLOB '0.[0-9]*') AND processed_qty NOT GLOB '*[^0-9.]*' AND processed_qty NOT GLOB '*.*.*' AND processed_qty NOT GLOB '*.' AND processed_qty NOT GLOB '*.*0' AND (instr(processed_qty, '.') = 0 OR length(processed_qty) - instr(processed_qty, '.') <= 8) AND (CASE WHEN instr(processed_qty, '.') = 0 THEN length(processed_qty) ELSE instr(processed_qty, '.') - 1 END) <= 20))),
  good_qty            TEXT NOT NULL CHECK ((good_qty = '0' OR ((good_qty GLOB '[1-9]*' OR good_qty GLOB '0.[0-9]*') AND good_qty NOT GLOB '*[^0-9.]*' AND good_qty NOT GLOB '*.*.*' AND good_qty NOT GLOB '*.' AND good_qty NOT GLOB '*.*0' AND (instr(good_qty, '.') = 0 OR length(good_qty) - instr(good_qty, '.') <= 8) AND (CASE WHEN instr(good_qty, '.') = 0 THEN length(good_qty) ELSE instr(good_qty, '.') - 1 END) <= 20))),
  damaged_qty         TEXT NOT NULL DEFAULT '0' CHECK ((damaged_qty = '0' OR ((damaged_qty GLOB '[1-9]*' OR damaged_qty GLOB '0.[0-9]*') AND damaged_qty NOT GLOB '*[^0-9.]*' AND damaged_qty NOT GLOB '*.*.*' AND damaged_qty NOT GLOB '*.' AND damaged_qty NOT GLOB '*.*0' AND (instr(damaged_qty, '.') = 0 OR length(damaged_qty) - instr(damaged_qty, '.') <= 8) AND (CASE WHEN instr(damaged_qty, '.') = 0 THEN length(damaged_qty) ELSE instr(damaged_qty, '.') - 1 END) <= 20))),
  normal_spoilage_qty TEXT NOT NULL DEFAULT '0' CHECK ((normal_spoilage_qty = '0' OR ((normal_spoilage_qty GLOB '[1-9]*' OR normal_spoilage_qty GLOB '0.[0-9]*') AND normal_spoilage_qty NOT GLOB '*[^0-9.]*' AND normal_spoilage_qty NOT GLOB '*.*.*' AND normal_spoilage_qty NOT GLOB '*.' AND normal_spoilage_qty NOT GLOB '*.*0' AND (instr(normal_spoilage_qty, '.') = 0 OR length(normal_spoilage_qty) - instr(normal_spoilage_qty, '.') <= 8) AND (CASE WHEN instr(normal_spoilage_qty, '.') = 0 THEN length(normal_spoilage_qty) ELSE instr(normal_spoilage_qty, '.') - 1 END) <= 20))),
  abnormal_qty        TEXT NOT NULL DEFAULT '0' CHECK ((abnormal_qty = '0' OR ((abnormal_qty GLOB '[1-9]*' OR abnormal_qty GLOB '0.[0-9]*') AND abnormal_qty NOT GLOB '*[^0-9.]*' AND abnormal_qty NOT GLOB '*.*.*' AND abnormal_qty NOT GLOB '*.' AND abnormal_qty NOT GLOB '*.*0' AND (instr(abnormal_qty, '.') = 0 OR length(abnormal_qty) - instr(abnormal_qty, '.') <= 8) AND (CASE WHEN instr(abnormal_qty, '.') = 0 THEN length(abnormal_qty) ELSE instr(abnormal_qty, '.') - 1 END) <= 20))),
  wip_before          TEXT NOT NULL CHECK (((wip_before = '0' OR ((wip_before GLOB '[1-9]*' OR wip_before GLOB '0.[0-9]*') AND wip_before NOT GLOB '*[^0-9.]*' AND wip_before NOT GLOB '*.*.*' AND wip_before NOT GLOB '*.' AND wip_before NOT GLOB '*.*0' AND (instr(wip_before, '.') = 0 OR length(wip_before) - instr(wip_before, '.') <= 8) AND (CASE WHEN instr(wip_before, '.') = 0 THEN length(wip_before) ELSE instr(wip_before, '.') - 1 END) <= 20)) OR (wip_before GLOB '-*' AND substr(wip_before, 2) <> '0' AND (substr(wip_before, 2) = '0' OR ((substr(wip_before, 2) GLOB '[1-9]*' OR substr(wip_before, 2) GLOB '0.[0-9]*') AND substr(wip_before, 2) NOT GLOB '*[^0-9.]*' AND substr(wip_before, 2) NOT GLOB '*.*.*' AND substr(wip_before, 2) NOT GLOB '*.' AND substr(wip_before, 2) NOT GLOB '*.*0' AND (instr(substr(wip_before, 2), '.') = 0 OR length(substr(wip_before, 2)) - instr(substr(wip_before, 2), '.') <= 8) AND (CASE WHEN instr(substr(wip_before, 2), '.') = 0 THEN length(substr(wip_before, 2)) ELSE instr(substr(wip_before, 2), '.') - 1 END) <= 20))))),
  applied_overhead    TEXT NOT NULL DEFAULT '0' CHECK ((applied_overhead = '0' OR ((applied_overhead GLOB '[1-9]*' OR applied_overhead GLOB '0.[0-9]*') AND applied_overhead NOT GLOB '*[^0-9.]*' AND applied_overhead NOT GLOB '*.*.*' AND applied_overhead NOT GLOB '*.' AND applied_overhead NOT GLOB '*.*0' AND (instr(applied_overhead, '.') = 0 OR length(applied_overhead) - instr(applied_overhead, '.') <= 8) AND (CASE WHEN instr(applied_overhead, '.') = 0 THEN length(applied_overhead) ELSE instr(applied_overhead, '.') - 1 END) <= 20))),
  relieved            TEXT NOT NULL CHECK ((relieved = '0' OR ((relieved GLOB '[1-9]*' OR relieved GLOB '0.[0-9]*') AND relieved NOT GLOB '*[^0-9.]*' AND relieved NOT GLOB '*.*.*' AND relieved NOT GLOB '*.' AND relieved NOT GLOB '*.*0' AND (instr(relieved, '.') = 0 OR length(relieved) - instr(relieved, '.') <= 8) AND (CASE WHEN instr(relieved, '.') = 0 THEN length(relieved) ELSE instr(relieved, '.') - 1 END) <= 20))),
  byproduct_value     TEXT NOT NULL DEFAULT '0' CHECK ((byproduct_value = '0' OR ((byproduct_value GLOB '[1-9]*' OR byproduct_value GLOB '0.[0-9]*') AND byproduct_value NOT GLOB '*[^0-9.]*' AND byproduct_value NOT GLOB '*.*.*' AND byproduct_value NOT GLOB '*.' AND byproduct_value NOT GLOB '*.*0' AND (instr(byproduct_value, '.') = 0 OR length(byproduct_value) - instr(byproduct_value, '.') <= 8) AND (CASE WHEN instr(byproduct_value, '.') = 0 THEN length(byproduct_value) ELSE instr(byproduct_value, '.') - 1 END) <= 20))),
  joint_cost          TEXT NOT NULL CHECK ((joint_cost = '0' OR ((joint_cost GLOB '[1-9]*' OR joint_cost GLOB '0.[0-9]*') AND joint_cost NOT GLOB '*[^0-9.]*' AND joint_cost NOT GLOB '*.*.*' AND joint_cost NOT GLOB '*.' AND joint_cost NOT GLOB '*.*0' AND (instr(joint_cost, '.') = 0 OR length(joint_cost) - instr(joint_cost, '.') <= 8) AND (CASE WHEN instr(joint_cost, '.') = 0 THEN length(joint_cost) ELSE instr(joint_cost, '.') - 1 END) <= 20))),
  abnormal_value      TEXT NOT NULL DEFAULT '0' CHECK ((abnormal_value = '0' OR ((abnormal_value GLOB '[1-9]*' OR abnormal_value GLOB '0.[0-9]*') AND abnormal_value NOT GLOB '*[^0-9.]*' AND abnormal_value NOT GLOB '*.*.*' AND abnormal_value NOT GLOB '*.' AND abnormal_value NOT GLOB '*.*0' AND (instr(abnormal_value, '.') = 0 OR length(abnormal_value) - instr(abnormal_value, '.') <= 8) AND (CASE WHEN instr(abnormal_value, '.') = 0 THEN length(abnormal_value) ELSE instr(abnormal_value, '.') - 1 END) <= 20))),
  stock_value         TEXT NOT NULL CHECK ((stock_value = '0' OR ((stock_value GLOB '[1-9]*' OR stock_value GLOB '0.[0-9]*') AND stock_value NOT GLOB '*[^0-9.]*' AND stock_value NOT GLOB '*.*.*' AND stock_value NOT GLOB '*.' AND stock_value NOT GLOB '*.*0' AND (instr(stock_value, '.') = 0 OR length(stock_value) - instr(stock_value, '.') <= 8) AND (CASE WHEN instr(stock_value, '.') = 0 THEN length(stock_value) ELSE instr(stock_value, '.') - 1 END) <= 20))),
  rounding            TEXT NOT NULL DEFAULT '0' CHECK (((rounding = '0' OR ((rounding GLOB '[1-9]*' OR rounding GLOB '0.[0-9]*') AND rounding NOT GLOB '*[^0-9.]*' AND rounding NOT GLOB '*.*.*' AND rounding NOT GLOB '*.' AND rounding NOT GLOB '*.*0' AND (instr(rounding, '.') = 0 OR length(rounding) - instr(rounding, '.') <= 8) AND (CASE WHEN instr(rounding, '.') = 0 THEN length(rounding) ELSE instr(rounding, '.') - 1 END) <= 20)) OR (rounding GLOB '-*' AND substr(rounding, 2) <> '0' AND (substr(rounding, 2) = '0' OR ((substr(rounding, 2) GLOB '[1-9]*' OR substr(rounding, 2) GLOB '0.[0-9]*') AND substr(rounding, 2) NOT GLOB '*[^0-9.]*' AND substr(rounding, 2) NOT GLOB '*.*.*' AND substr(rounding, 2) NOT GLOB '*.' AND substr(rounding, 2) NOT GLOB '*.*0' AND (instr(substr(rounding, 2), '.') = 0 OR length(substr(rounding, 2)) - instr(substr(rounding, 2), '.') <= 8) AND (CASE WHEN instr(substr(rounding, 2), '.') = 0 THEN length(substr(rounding, 2)) ELSE instr(substr(rounding, 2), '.') - 1 END) <= 20))))),
  unit_cost           TEXT CHECK (unit_cost IS NULL OR (unit_cost = '0' OR ((unit_cost GLOB '[1-9]*' OR unit_cost GLOB '0.[0-9]*') AND unit_cost NOT GLOB '*[^0-9.]*' AND unit_cost NOT GLOB '*.*.*' AND unit_cost NOT GLOB '*.' AND unit_cost NOT GLOB '*.*0' AND (instr(unit_cost, '.') = 0 OR length(unit_cost) - instr(unit_cost, '.') <= 10) AND (CASE WHEN instr(unit_cost, '.') = 0 THEN length(unit_cost) ELSE instr(unit_cost, '.') - 1 END) <= 20))),
  std_unit_cost       TEXT CHECK (std_unit_cost IS NULL OR (std_unit_cost = '0' OR ((std_unit_cost GLOB '[1-9]*' OR std_unit_cost GLOB '0.[0-9]*') AND std_unit_cost NOT GLOB '*[^0-9.]*' AND std_unit_cost NOT GLOB '*.*.*' AND std_unit_cost NOT GLOB '*.' AND std_unit_cost NOT GLOB '*.*0' AND (instr(std_unit_cost, '.') = 0 OR length(std_unit_cost) - instr(std_unit_cost, '.') <= 10) AND (CASE WHEN instr(std_unit_cost, '.') = 0 THEN length(std_unit_cost) ELSE instr(std_unit_cost, '.') - 1 END) <= 20))),
  cost_detail         TEXT NOT NULL CHECK (json_valid(cost_detail)),
  over_reason         TEXT CHECK (over_reason IS NULL OR length(over_reason) BETWEEN 3 AND 500),
  notes               TEXT CHECK (notes IS NULL OR length(notes) <= 1000),
  status              TEXT NOT NULL DEFAULT 'posted' CHECK (status IN ('posted', 'reversed')),
  journal_id          INTEGER REFERENCES mfg_journals (id),
  reversal_journal_id INTEGER REFERENCES mfg_journals (id),
  created_by          INTEGER NOT NULL,
  created_at          TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  reversed_by         INTEGER,
  reversed_at         TEXT,
  reversal_date       TEXT CHECK (reversal_date IS NULL OR date(reversal_date) IS reversal_date),
  reversal_reason     TEXT CHECK (reversal_reason IS NULL OR length(reversal_reason) BETWEEN 3 AND 500)
) STRICT;
CREATE INDEX mfg_receipts_order ON mfg_receipts (order_id, status);
CREATE INDEX mfg_receipts_date ON mfg_receipts (receipt_date);
CREATE TRIGGER mfg_receipts_no_delete BEFORE DELETE ON mfg_receipts BEGIN SELECT RAISE(ABORT, 'production receipts are kept; reverse instead'); END;
-- القيم تُكتب داخل معاملة الترحيل وحدها (الرقم مؤقت PENDING-…)؛ بعد إسناد الرقم يتجمد المستند إلا الانتقال إلى «معكوس»
CREATE TRIGGER mfg_receipts_frozen BEFORE UPDATE ON mfg_receipts WHEN OLD.number NOT GLOB 'PENDING-*' AND (OLD.status = 'reversed' OR NEW.relieved IS NOT OLD.relieved
  OR NEW.stock_value IS NOT OLD.stock_value OR NEW.rounding IS NOT OLD.rounding OR NEW.abnormal_value IS NOT OLD.abnormal_value OR NEW.number IS NOT OLD.number
  OR NEW.order_id IS NOT OLD.order_id OR NEW.receipt_date IS NOT OLD.receipt_date OR NEW.journal_id IS NOT OLD.journal_id)
BEGIN SELECT RAISE(ABORT, 'a production receipt is frozen'); END;
CREATE TABLE mfg_receipt_lines (
  id             INTEGER PRIMARY KEY,
  receipt_id     INTEGER NOT NULL REFERENCES mfg_receipts (id),
  line_no        INTEGER NOT NULL CHECK (line_no >= 1),
  output_id      INTEGER REFERENCES mfg_order_outputs (id),
  item_id        INTEGER NOT NULL REFERENCES inv_items (id),
  kind           TEXT NOT NULL CHECK (kind IN ('main', 'co_product', 'by_product', 'scrap')),
  quality        TEXT NOT NULL CHECK (quality IN ('good', 'inspection', 'damaged')),
  qty            TEXT NOT NULL CHECK ((qty <> '0' AND (qty = '0' OR ((qty GLOB '[1-9]*' OR qty GLOB '0.[0-9]*') AND qty NOT GLOB '*[^0-9.]*' AND qty NOT GLOB '*.*.*' AND qty NOT GLOB '*.' AND qty NOT GLOB '*.*0' AND (instr(qty, '.') = 0 OR length(qty) - instr(qty, '.') <= 8) AND (CASE WHEN instr(qty, '.') = 0 THEN length(qty) ELSE instr(qty, '.') - 1 END) <= 20)))),
  warehouse_id   INTEGER REFERENCES inv_warehouses (id),
  batch_no       TEXT CHECK (batch_no IS NULL OR length(batch_no) BETWEEN 1 AND 60),
  production_date TEXT CHECK (production_date IS NULL OR date(production_date) IS production_date),
  expiry_date    TEXT CHECK (expiry_date IS NULL OR date(expiry_date) IS expiry_date),
  serials        TEXT CHECK (serials IS NULL OR json_valid(serials)),
  value          TEXT NOT NULL CHECK ((value = '0' OR ((value GLOB '[1-9]*' OR value GLOB '0.[0-9]*') AND value NOT GLOB '*[^0-9.]*' AND value NOT GLOB '*.*.*' AND value NOT GLOB '*.' AND value NOT GLOB '*.*0' AND (instr(value, '.') = 0 OR length(value) - instr(value, '.') <= 8) AND (CASE WHEN instr(value, '.') = 0 THEN length(value) ELSE instr(value, '.') - 1 END) <= 20))),
  unit_cost      TEXT NOT NULL CHECK ((unit_cost = '0' OR ((unit_cost GLOB '[1-9]*' OR unit_cost GLOB '0.[0-9]*') AND unit_cost NOT GLOB '*[^0-9.]*' AND unit_cost NOT GLOB '*.*.*' AND unit_cost NOT GLOB '*.' AND unit_cost NOT GLOB '*.*0' AND (instr(unit_cost, '.') = 0 OR length(unit_cost) - instr(unit_cost, '.') <= 10) AND (CASE WHEN instr(unit_cost, '.') = 0 THEN length(unit_cost) ELSE instr(unit_cost, '.') - 1 END) <= 20))),
  inv_doc_id     INTEGER REFERENCES inv_documents (id),
  inv_line_id    INTEGER REFERENCES inv_document_lines (id),
  UNIQUE (receipt_id, line_no),
  CHECK ((quality = 'damaged') = (warehouse_id IS NULL)),
  CHECK (quality <> 'damaged' OR kind = 'main')
) STRICT;
CREATE INDEX mfg_receipt_lines_receipt ON mfg_receipt_lines (receipt_id);
CREATE INDEX mfg_receipt_lines_item ON mfg_receipt_lines (item_id);
CREATE TRIGGER mfg_receipt_lines_fixed BEFORE UPDATE ON mfg_receipt_lines WHEN (SELECT number FROM mfg_receipts WHERE id = OLD.receipt_id) NOT GLOB 'PENDING-*'
  AND (NEW.value IS NOT OLD.value OR NEW.qty IS NOT OLD.qty OR NEW.item_id IS NOT OLD.item_id OR NEW.unit_cost IS NOT OLD.unit_cost OR NEW.inv_line_id IS NOT OLD.inv_line_id OR NEW.inv_doc_id IS NOT OLD.inv_doc_id)
BEGIN SELECT RAISE(ABORT, 'production receipt lines are immutable'); END;
CREATE TRIGGER mfg_receipt_lines_keep BEFORE DELETE ON mfg_receipt_lines BEGIN SELECT RAISE(ABORT, 'production receipt lines are immutable'); END;

-- ── نقل التكلفة بين المراحل داخل الأمر (إعادة تصنيف داخل حساب WIP نفسه: لا قيد) ──
CREATE TABLE mfg_stage_transfers (
  id               INTEGER PRIMARY KEY,
  number           TEXT NOT NULL UNIQUE CHECK (length(number) BETWEEN 3 AND 60),
  series_id        INTEGER REFERENCES document_series (id),
  order_id         INTEGER NOT NULL REFERENCES mfg_orders (id),
  branch_id        INTEGER NOT NULL REFERENCES branches (id),
  transfer_date    TEXT NOT NULL CHECK (date(transfer_date) IS transfer_date),
  from_stage_id    INTEGER NOT NULL REFERENCES mfg_stages (id),
  to_stage_id      INTEGER NOT NULL REFERENCES mfg_stages (id),
  qty              TEXT NOT NULL CHECK ((qty <> '0' AND (qty = '0' OR ((qty GLOB '[1-9]*' OR qty GLOB '0.[0-9]*') AND qty NOT GLOB '*[^0-9.]*' AND qty NOT GLOB '*.*.*' AND qty NOT GLOB '*.' AND qty NOT GLOB '*.*0' AND (instr(qty, '.') = 0 OR length(qty) - instr(qty, '.') <= 8) AND (CASE WHEN instr(qty, '.') = 0 THEN length(qty) ELSE instr(qty, '.') - 1 END) <= 20)))),
  amount           TEXT NOT NULL CHECK ((amount = '0' OR ((amount GLOB '[1-9]*' OR amount GLOB '0.[0-9]*') AND amount NOT GLOB '*[^0-9.]*' AND amount NOT GLOB '*.*.*' AND amount NOT GLOB '*.' AND amount NOT GLOB '*.*0' AND (instr(amount, '.') = 0 OR length(amount) - instr(amount, '.') <= 8) AND (CASE WHEN instr(amount, '.') = 0 THEN length(amount) ELSE instr(amount, '.') - 1 END) <= 20))),
  is_final         INTEGER NOT NULL DEFAULT 0 CHECK (is_final IN (0, 1)),
  notes            TEXT CHECK (notes IS NULL OR length(notes) <= 1000),
  status           TEXT NOT NULL DEFAULT 'posted' CHECK (status IN ('posted', 'reversed')),
  created_by       INTEGER NOT NULL,
  created_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  reversed_by      INTEGER,
  reversed_at      TEXT,
  reversal_date    TEXT CHECK (reversal_date IS NULL OR date(reversal_date) IS reversal_date),
  reversal_reason  TEXT CHECK (reversal_reason IS NULL OR length(reversal_reason) BETWEEN 3 AND 500),
  CHECK (from_stage_id <> to_stage_id)
) STRICT;
CREATE INDEX mfg_stage_transfers_order ON mfg_stage_transfers (order_id);
CREATE TRIGGER mfg_stage_transfers_no_delete BEFORE DELETE ON mfg_stage_transfers BEGIN SELECT RAISE(ABORT, 'stage transfers are kept; reverse instead'); END;
CREATE TRIGGER mfg_stage_transfers_frozen BEFORE UPDATE ON mfg_stage_transfers WHEN OLD.status = 'reversed' OR NEW.amount IS NOT OLD.amount OR NEW.qty IS NOT OLD.qty
BEGIN SELECT RAISE(ABORT, 'a stage transfer is frozen'); END;

-- ── دفتر الإنتاج تحت التشغيل لكل أمر: حركات بإشارة (موجب = مدين WIP) غير قابلة للتعديل؛ العكس بحركة مرآة ──
CREATE TABLE mfg_wip_moves (
  id           INTEGER PRIMARY KEY,
  order_id     INTEGER NOT NULL REFERENCES mfg_orders (id),
  move_date    TEXT NOT NULL CHECK (date(move_date) IS move_date),
  stage_id     INTEGER REFERENCES mfg_stages (id),
  element      TEXT NOT NULL CHECK (element IN ('material', 'labor', 'machine', 'overhead', 'transfer', 'output', 'byproduct', 'scrap', 'abnormal', 'variance')),
  source_kind  TEXT NOT NULL CHECK (source_kind IN ('issue', 'return', 'time', 'allocation', 'receipt', 'transfer', 'close')),
  source_id    INTEGER NOT NULL,
  amount       TEXT NOT NULL CHECK (((amount = '0' OR ((amount GLOB '[1-9]*' OR amount GLOB '0.[0-9]*') AND amount NOT GLOB '*[^0-9.]*' AND amount NOT GLOB '*.*.*' AND amount NOT GLOB '*.' AND amount NOT GLOB '*.*0' AND (instr(amount, '.') = 0 OR length(amount) - instr(amount, '.') <= 8) AND (CASE WHEN instr(amount, '.') = 0 THEN length(amount) ELSE instr(amount, '.') - 1 END) <= 20)) OR (amount GLOB '-*' AND substr(amount, 2) <> '0' AND (substr(amount, 2) = '0' OR ((substr(amount, 2) GLOB '[1-9]*' OR substr(amount, 2) GLOB '0.[0-9]*') AND substr(amount, 2) NOT GLOB '*[^0-9.]*' AND substr(amount, 2) NOT GLOB '*.*.*' AND substr(amount, 2) NOT GLOB '*.' AND substr(amount, 2) NOT GLOB '*.*0' AND (instr(substr(amount, 2), '.') = 0 OR length(substr(amount, 2)) - instr(substr(amount, 2), '.') <= 8) AND (CASE WHEN instr(substr(amount, 2), '.') = 0 THEN length(substr(amount, 2)) ELSE instr(substr(amount, 2), '.') - 1 END) <= 20))))),
  qty          TEXT NOT NULL DEFAULT '0' CHECK (((qty = '0' OR ((qty GLOB '[1-9]*' OR qty GLOB '0.[0-9]*') AND qty NOT GLOB '*[^0-9.]*' AND qty NOT GLOB '*.*.*' AND qty NOT GLOB '*.' AND qty NOT GLOB '*.*0' AND (instr(qty, '.') = 0 OR length(qty) - instr(qty, '.') <= 8) AND (CASE WHEN instr(qty, '.') = 0 THEN length(qty) ELSE instr(qty, '.') - 1 END) <= 20)) OR (qty GLOB '-*' AND substr(qty, 2) <> '0' AND (substr(qty, 2) = '0' OR ((substr(qty, 2) GLOB '[1-9]*' OR substr(qty, 2) GLOB '0.[0-9]*') AND substr(qty, 2) NOT GLOB '*[^0-9.]*' AND substr(qty, 2) NOT GLOB '*.*.*' AND substr(qty, 2) NOT GLOB '*.' AND substr(qty, 2) NOT GLOB '*.*0' AND (instr(substr(qty, 2), '.') = 0 OR length(substr(qty, 2)) - instr(substr(qty, 2), '.') <= 8) AND (CASE WHEN instr(substr(qty, 2), '.') = 0 THEN length(substr(qty, 2)) ELSE instr(substr(qty, 2), '.') - 1 END) <= 20))))),
  reverses_id  INTEGER UNIQUE REFERENCES mfg_wip_moves (id),
  created_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
) STRICT;
CREATE INDEX mfg_wip_moves_order ON mfg_wip_moves (order_id, move_date);
CREATE INDEX mfg_wip_moves_source ON mfg_wip_moves (source_kind, source_id);
CREATE TRIGGER mfg_wip_moves_no_update BEFORE UPDATE ON mfg_wip_moves BEGIN SELECT RAISE(ABORT, 'wip moves are immutable'); END;
CREATE TRIGGER mfg_wip_moves_no_delete BEFORE DELETE ON mfg_wip_moves BEGIN SELECT RAISE(ABORT, 'wip moves are immutable'); END;

-- ── منع التكرار (مفتاح الطلب) ──
CREATE TABLE mfg_requests (
  idempotency_key TEXT PRIMARY KEY CHECK (length(idempotency_key) BETWEEN 8 AND 100),
  operation       TEXT NOT NULL CHECK (length(operation) BETWEEN 1 AND 40),
  user_id         INTEGER NOT NULL,
  result          TEXT NOT NULL CHECK (json_valid(result)),
  created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
) STRICT;
CREATE TRIGGER mfg_requests_no_update BEFORE UPDATE ON mfg_requests BEGIN SELECT RAISE(ABORT, 'requests are append-only'); END;
CREATE TRIGGER mfg_requests_no_delete BEFORE DELETE ON mfg_requests BEGIN SELECT RAISE(ABORT, 'requests are append-only'); END;

-- ── سلاسل الترقيم: لكل نوع، لكل فرع، لكل سنة مالية ──
INSERT INTO document_series (code, doc_type, name_ar, name_en, prefix, is_default) VALUES
  ('MPO', 'mfg_order',      'أوامر الإنتاج',                     'Production orders',           'MPO', 1),
  ('MIS', 'mfg_issue',      'صرف خامات للإنتاج',                 'Material issues',             'MIS', 1),
  ('MRN', 'mfg_return',     'مرتجعات خامات من الإنتاج',          'Material returns',            'MRN', 1),
  ('MLB', 'mfg_time',       'تسجيل العمالة وساعات التشغيل',      'Labor and machine time',      'MLB', 1),
  ('MOH', 'mfg_overhead',   'تكاليف صناعية غير مباشرة فعلية',    'Actual manufacturing overhead', 'MOH', 1),
  ('MOA', 'mfg_allocation', 'توزيع التكاليف الصناعية',           'Overhead allocations',        'MOA', 1),
  ('MRC', 'mfg_receipt',    'استلام الإنتاج',                    'Production receipts',         'MRC', 1),
  ('MST', 'mfg_transfer',   'نقل التكلفة بين المراحل',           'Stage cost transfers',        'MST', 1),
  ('MGL', 'mfg_gl',         'قيود التصنيع',                      'Manufacturing journal entries', 'MGL', 1);

-- ── الأستاذ: مصدر تاسع (manufacturing). يستبدل trigger المرحلة 10 دون تعديل ترحيلها (نفس القواعد حرفيًا + قواعد المصدر الجديد) ──
DROP TRIGGER gl_entries_insert_rules;
CREATE TRIGGER gl_entries_insert_rules BEFORE INSERT ON gl_entries
BEGIN
  SELECT RAISE(ABORT, 'unknown ledger source') WHERE NEW.source_type NOT IN ('journal', 'year_closing', 'carry_forward', 'inventory', 'purchasing', 'treasury', 'fixed_assets', 'sales', 'manufacturing');
  SELECT RAISE(ABORT, 'closing entries come from the year-end closing only') WHERE NEW.entry_kind = 'closing' AND NEW.source_type <> 'year_closing';
  SELECT RAISE(ABORT, 'group accounts cannot be posted to') WHERE (SELECT is_group FROM accounts WHERE id = NEW.account_id) IS NOT 0;
  SELECT RAISE(ABORT, 'posting period must be open and contain the posting date') WHERE NEW.source_type IN ('journal', 'inventory', 'purchasing', 'treasury', 'fixed_assets', 'sales', 'manufacturing') AND NOT EXISTS
    (SELECT 1 FROM fiscal_periods p WHERE p.id = NEW.fiscal_period_id AND p.fiscal_year_id = NEW.fiscal_year_id
       AND p.status = 'open' AND NEW.posting_date BETWEEN p.start_date AND p.end_date);
  SELECT RAISE(ABORT, 'fiscal year is closed for this branch') WHERE NEW.source_type IN ('journal', 'inventory', 'purchasing', 'treasury', 'fixed_assets', 'sales', 'manufacturing') AND EXISTS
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
  -- [م11] قيد التصنيع: قيد عادي بالعملة الأساسية، وسطر الأستاذ نسخة حرفية من سطر قيد تصنيع
  SELECT RAISE(ABORT, 'ledger line must match a line of the manufacturing journal') WHERE NEW.source_type = 'manufacturing' AND NOT EXISTS
    (SELECT 1 FROM mfg_journals j JOIN mfg_gl_lines l ON l.journal_id = j.id
      WHERE j.id = NEW.source_id AND j.gl_number = NEW.doc_number AND j.branch_id = NEW.branch_id
        AND j.entry_date = NEW.posting_date AND j.fiscal_period_id = NEW.fiscal_period_id AND NEW.entry_kind = 'normal'
        AND l.id = NEW.source_line_id AND l.account_id = NEW.account_id AND l.cost_center_id IS NEW.cost_center_id
        AND l.currency_id = NEW.currency_id AND l.rate = NEW.rate AND l.rate_source = NEW.rate_source
        AND l.debit_fc = NEW.debit_fc AND l.credit_fc = NEW.credit_fc AND l.debit = NEW.debit AND l.credit = NEW.credit);
END;

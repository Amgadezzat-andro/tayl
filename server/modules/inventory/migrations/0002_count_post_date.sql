-- TAYL Phase 8 (0.9.0) — إصلاح تاريخ ترحيل فروق الجرد. لا يُعدَّل بعد التطبيق.
-- سياسة تغيير تاريخ مستند تسوية الجرد: معطّلة افتراضيًا؛ عند تفعيلها يلزم أيضًا صلاحية inventory_counts.change_post_date.
CREATE TABLE inv_count_policy (
  id                     INTEGER PRIMARY KEY CHECK (id = 1),
  allow_post_date_change INTEGER NOT NULL DEFAULT 0 CHECK (allow_post_date_change IN (0, 1)),
  updated_at             TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
) STRICT;
INSERT INTO inv_count_policy (id) VALUES (1);
CREATE TRIGGER inv_count_policy_no_delete BEFORE DELETE ON inv_count_policy BEGIN SELECT RAISE(ABORT, 'count policy row is fixed'); END;

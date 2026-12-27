-- TAYL v1.2.1 (مراجعة الاعتماد) — فهرسان لحارس حسابات المراقبة: «هل هذا الحساب حساب مخزون/بضاعة بالطريق؟» بسؤال مفهرس لحساب واحد
-- بدل مسح كل الحركات في كل مستند. فهارس فقط: لا جداول ولا بيانات تُقرأ أو تُغيَّر؛ IF NOT EXISTS فلا ضرر من التكرار.
CREATE INDEX IF NOT EXISTS inv_moves_account ON inv_moves (inventory_account_id);
CREATE INDEX IF NOT EXISTS inv_gl_lines_role_account ON inv_gl_lines (role, account_id);

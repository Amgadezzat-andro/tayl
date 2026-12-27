'use strict';
/**
 * نطاق المشروع (القسم 4 من الدستور).
 *  - status يُشتق وقت التشغيل: الوحدة المحمّلة = active وإلا planned (للتوافق).
 *  - [مراجعة 1.2.0] state = حالة الاكتمال من المراجعة الفعلية (docs/ERP_GAP_ANALYSIS.md):
 *    complete | partial | planned | review ؛ وتُفرض planned وقت التشغيل إن لم تُحمّل الوحدة ولا أيٌّ من providedBy.
 *  - providedBy: وحدات تنفّذ البند فعليًا وإن لم يكن له وحدة باسمه.
 *  - noteAr/noteEn: سطر مختصر بأهم ما ينقص أو يحتاج مراجعة.
 *  - [v1.3.0] حُدِّثت الحالات بعد إصلاحات 1.2.1 (FIX-01..08) و1.3.0 (A1 رد/استرداد، B3/B11 النسخ، B7 أعمار الأقساط) — انظر docs/FINAL_ERP_COMPLETION_AUDIT.md.
 */
module.exports = [
  { id: 'company-setup',  group: 'foundation', ar: 'تأسيس الشركة والإعدادات', en: 'Company Setup & Settings', state: 'complete',
    noteAr: 'شركة واحدة؛ الدقة الافتراضية للمبالغ 8 منازل', noteEn: 'Single company; default amount precision is 8 decimals' },
  { id: 'security',       group: 'foundation', ar: 'المستخدمون والصلاحيات والأمان', en: 'Users, Permissions & Security', state: 'review',
    noteAr: 'تعديل دور مشترك يمنح صلاحيات لمستخدمي فروع أخرى؛ لا إدارة جلسات', noteEn: 'Editing a shared role grants rights across branches; no session management' },
  { id: 'fiscal-years',   group: 'foundation', ar: 'السنوات المالية', en: 'Fiscal Years', state: 'complete',
    noteAr: 'الفترات على مستوى الشركة (لا إقفال لكل دفتر فرعي)', noteEn: 'Periods are company-wide (no per-subledger close)' },
  { id: 'chart-accounts', group: 'finance', ar: 'دليل الحسابات', en: 'Chart of Accounts', state: 'complete' },
  { id: 'journal',        group: 'finance', ar: 'القيود اليومية والحسابات العامة', en: 'Journal & General Ledger', state: 'complete',
    noteAr: 'لا قيود متكررة ولا استيراد قيود', noteEn: 'No recurring entries or journal import' },
  { id: 'financial-statements', group: 'finance', ar: 'القوائم المالية', en: 'Financial Statements', state: 'complete' },
  { id: 'year-end',       group: 'finance', ar: 'الإقفال السنوي وترحيل الأرصدة', en: 'Year-End Closing & Carry-Forward', state: 'complete' },
  { id: 'treasury',       group: 'finance', ar: 'الخزائن والبنوك', en: 'Cash & Banks', state: 'complete' },
  { id: 'currencies',     group: 'finance', ar: 'العملات وأسعار الصرف', en: 'Currencies & Exchange Rates', state: 'partial',
    noteAr: 'لا إعادة تقييم لأرصدة العملات الأجنبية آخر الفترة (تصميم A2 بانتظار الاعتماد)', noteEn: 'No period-end revaluation of foreign-currency balances' },
  { id: 'payment-terms',  group: 'finance', ar: 'شروط وطرق السداد', en: 'Payment Terms & Methods', state: 'complete',
    noteAr: 'الأعمار والمستحقات لكل قسط بتاريخ استحقاقه (1.3.0)', noteEn: 'Aging and due reports per installment due date (1.3.0)' },
  { id: 'parties',        group: 'finance', ar: 'العملاء والموردون', en: 'Customers & Suppliers', state: 'complete', providedBy: ['sales', 'purchasing'] },
  { id: 'cash-bank',      group: 'finance', ar: 'الخزينة والبنوك: القبض والصرف والتسوية البنكية', en: 'Treasury & banks: receipts, payments & reconciliation', state: 'review',   // [م8]
    noteAr: 'رصيد سالب بالتاريخ الرجعي؛ تغيير حسابات الوسيط يترك أرصدة معلقة', noteEn: 'Back-dating allows negative balances; changing clearing accounts strands balances' },
  { id: 'notes',          group: 'finance', ar: 'أوراق القبض والدفع', en: 'Notes Receivable & Payable', state: 'planned',
    noteAr: 'الشيكات فقط؛ لا كمبيالات ولا تظهير ولا خصم', noteEn: 'Cheques only; no promissory notes, endorsement or discounting' },
  { id: 'sales',          group: 'trade', ar: 'العملاء والمبيعات والمرتجعات والتحصيلات', en: 'Customers, Sales, Returns & Receivables', state: 'complete',   // [م10] [1.3.0 رد الرصيد الدائن]
    noteAr: 'رد الرصيد الدائن نقدًا متاح (1.3.0)؛ تكلفة المبيعات بلا مركز تكلفة', noteEn: 'Cash refund of credit balances available (1.3.0); COGS lacks cost center' },
  { id: 'purchasing',     group: 'trade', ar: 'المشتريات والمرتجعات والموردون', en: 'Purchases, Returns & Payables', state: 'review',   // [م7]
    noteAr: 'تحميل تكاليف بين فرعين يخل بأرصدة الفروع؛ سند عام يُرحَّل على حساب الموردين', noteEn: 'Cross-branch landed cost misstates branches; general vouchers post to AP control' },
  { id: 'units',          group: 'inventory', ar: 'وحدات القياس', en: 'Units of Measure', state: 'complete' },
  { id: 'inventory',      group: 'inventory', ar: 'المخازن والأصناف', en: 'Warehouses & Items', state: 'complete',
    noteAr: 'عكس إذن الإضافة بعد تغير المتوسط صُحح (1.2.1)', noteEn: 'Receipt reversal after an average change fixed (1.2.1)' },
  { id: 'costing',        group: 'inventory', ar: 'محرك تقييم التكلفة (FIFO / متوسط مرجح)', en: 'Costing Engine (FIFO / Weighted Avg)', state: 'partial', providedBy: ['inventory'],
    noteAr: 'المتوسط المرجح فقط؛ FIFO غير مدعوم', noteEn: 'Weighted average only; FIFO not supported' },
  { id: 'manufacturing',  group: 'production', ar: 'التصنيع وأوامر الإنتاج', en: 'Manufacturing & Production Orders', state: 'complete',
    noteAr: 'حارس التاريخ الرجعي للاستلام والمدخلات (1.2.1)', noteEn: 'Back-dating guard on receipts and inputs (1.2.1)' },
  { id: 'landed-costs',   group: 'production', ar: 'تحميل المصروفات على المشتريات والإنتاج', en: 'Landed & Production Cost Allocation', state: 'partial', providedBy: ['purchasing', 'manufacturing'],
    noteAr: 'لا قيد لتسوية فروق تحميل الأعباء الصناعية', noteEn: 'Over/under-absorbed overhead is never cleared by an entry' },
  { id: 'cost-centers',   group: 'production', ar: 'مراكز التكلفة', en: 'Cost Centers', state: 'partial',
    noteAr: 'لا توزيع بين المراكز ولا تقارير هرمية', noteEn: 'No cost-center allocation or hierarchical reporting' },
  { id: 'sales-reps',     group: 'trade', ar: 'المناديب والعمولات', en: 'Sales Reps & Commissions', state: 'planned' },
  { id: 'fixed-assets',   group: 'assets', ar: 'الأصول الثابتة والإهلاك', en: 'Fixed Assets & Depreciation', state: 'complete',
    noteAr: 'الهبوط/التحسين بتاريخ رجعي ممنوع (1.2.1)؛ لا نموذج إعادة تقييم', noteEn: 'Back-dated impairment/improvement blocked (1.2.1); no revaluation model' },
  { id: 'reports',        group: 'reports', ar: 'التقارير المالية والتشغيلية', en: 'Financial & Operational Reports', state: 'partial', providedBy: ['financial-statements'],
    noteAr: 'لا إقرار ضريبة قيمة مضافة ولا موازنات', noteEn: 'No VAT return or budgets' },
  { id: 'import-export',  group: 'reports', ar: 'استيراد/تصدير Excel وPDF', en: 'Excel Import/Export & PDF', state: 'partial', providedBy: ['system'],
    noteAr: 'الاستيراد لدليل الحسابات والمراكز والوحدات فقط', noteEn: 'Import only for accounts, cost centers and units' },
  { id: 'backup-ui',      group: 'operations', ar: 'النسخ الاحتياطي والاستعادة', en: 'Backup & Restore', state: 'partial', providedBy: ['system'],
    noteAr: 'سطر الأوامر وملفات ويندوز؛ نسخ ما قبل الترقية محمية وسجل للاستعادة (1.3.0)؛ لا شاشة ولا جدولة', noteEn: 'Command line and Windows scripts; pre-upgrade backups protected, restore log (1.3.0); no screen or schedule' },
  { id: 'system-admin',   group: 'operations', ar: 'إدارة إعدادات النظام والتشغيل', en: 'System Administration', state: 'partial', providedBy: ['system'],
    noteAr: 'لا شاشة لإدارة التشغيل', noteEn: 'No system administration screen' },
];
module.exports.STATES = ['complete', 'partial', 'planned', 'review'];
module.exports.REVIEWED_ON = '2026-12-27';

'use strict';
/*
 * قالب الطباعة الرسمي للمستندات التجارية (v1.3.0 — B1).
 * يبني كائن `doc` منظَّمًا يرافق حمولة الطباعة القديمة (title/meta/columns/rows) دون أن يكسرها:
 * الواجهة (TAYL.ui.printFrom) ترسم القالب الرسمي متى وُجد `doc`، وإلا الجدول البسيط كما كان.
 * كل النصوص تُترجم هنا بلغة الطلب (ar/en) ⇒ الواجهة لا تحتاج مفاتيح جديدة، والاتجاه RTL/LTR يأتي في `dir`.
 * مشترك بين الوحدات (المبيعات الآن، والمشتريات يمكنها استخدامه بنفس الشكل).
 */

const pickLang = (lang, ar, en) => (lang === 'ar' ? ar || en || '' : en || ar || '');

/** رأس الشركة: الاسمان، العنوان بلغة الطباعة، الرقم الضريبي والسجل، والشعار (رابط داخلي لنفس المصدر ⇒ يسمح به CSP). */
function companyBlock(company, lang, t) {
  const c = company || {};
  return {
    nameAr: c.nameAr || '', nameEn: c.nameEn || '', name: pickLang(lang, c.nameAr, c.nameEn),
    addressAr: c.addressAr || null, addressEn: c.addressEn || null, address: pickLang(lang, c.addressAr, c.addressEn) || null,
    phone: c.phone || null, email: c.email || null, taxNumber: c.taxNumber || null, commercialRegister: c.commercialRegister || null,
    hasLogo: !!c.hasLogo, logoUrl: c.hasLogo ? `/api/company/logo?v=${c.logoSha256 || ''}` : null,
    labels: { taxNumber: t('company.taxNumber'), commercialRegister: t('company.commercialRegister'), phone: t('company.phone'), email: t('company.email') },
  };
}

/** ملخص الضريبة: تجميع السطور حسب (رمز الضريبة، النسبة) ⇒ الوعاء والضريبة. lines: [{ taxCodeId, taxRate, net, tax }]. */
function taxSummary(D, lines, codeName) {
  const groups = new Map();
  for (const l of lines) {
    const k = `${l.taxCodeId || 0}|${l.taxRate || '0'}`;
    const g = groups.get(k) || { taxCodeId: l.taxCodeId || null, name: codeName(l.taxCodeId), rate: l.taxRate || '0', taxable: '0', tax: '0' };
    g.taxable = D.canonical(D.add(g.taxable, l.net || '0'));
    g.tax = D.canonical(D.add(g.tax, l.tax || '0'));
    groups.set(k, g);
  }
  return [...groups.values()];
}

/**
 * يجمع كائن القالب. المدخلات مترجمة مسبقًا إلا العناوين الثابتة التي تُترجم هنا.
 * columns: [{ label, num }] ؛ rows: مصفوفات نصية ؛ fields/totals: [{ label, value, grand? }].
 */
function buildDoc({ lang, t, company, title, number, status, draft, party, fields, columns, rows, totals, tax, notes, footer, issuedAt }) {
  return {
    template: 'commercial-v1', lang, dir: lang === 'ar' ? 'rtl' : 'ltr',
    company: companyBlock(company, lang, t),
    title, number: number || null, status: status || null, draft: !!draft,
    party,
    fields: (fields || []).filter((f) => f && f.value !== null && f.value !== undefined && f.value !== ''),
    columns, rows,
    totals: (totals || []).filter(Boolean),
    taxSummary: tax ? { columns: tax.columns, rows: tax.rows } : null,
    notes: (notes || []).filter((n) => n && String(n).trim()),
    footer: footer || null,
    issuedAt: issuedAt || null,
    labels: { party: t('print.billTo'), docData: t('print.docData'), taxSummary: t('print.taxSummary'), notes: t('sal.notes'),
      signAuthorized: t('print.signAuthorized'), signReceiver: t('print.signReceiver'), issuedAt: t('fs.issuedAt'), draft: t('sal.status.draft') },
  };
}

module.exports = { companyBlock, taxSummary, buildDoc, pickLang };

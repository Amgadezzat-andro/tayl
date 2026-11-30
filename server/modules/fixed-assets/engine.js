'use strict';

/**
 * محرك الإهلاك.
 *  الطريقة «العمر المتبقي» (Remaining-life): كل فترة تُحسب من القيمة الدفترية في بدايتها:
 *    القسط الثابت:  (القيمة الدفترية − التخريدية) × أشهر الفترة ÷ الأشهر المتبقية حتى نهاية العمر.
 *    المتناقص:      القيمة الدفترية × المعدل السنوي ÷ 12 × أشهر الفترة (لا تنزل عن التخريدية).
 *    آخر فترة في العمر تأخذ المتبقي حتى التخريدية بالضبط ⇒ لا بواقي تقريب.
 *  بلا تغيير في التقدير يساوي القسط الثابت (التكلفة − التخريدية) ÷ العمر تمامًا؛ ومع تغيير التقدير أو تحسين أو انخفاض قيمة
 *  يتوزع الأثر على المستقبل فقط دون إعادة كتابة الإهلاك التاريخي (تغيير في التقدير المحاسبي).
 *  الأشهر كسرية بالأيام (أيام الفترة في كل شهر ÷ أيام ذلك الشهر) ⇒ الإهلاك اليومي النسبي، وفي اصطلاحي «الشهر الكامل»
 *  و«الشهر التالي» تكون الفترات أشهرًا كاملة. كل قسمة بدقة وسيطة عالية ثم اعتماد واحد بسياسة المبالغ (لا تقريب مبكر).
 *  الإهلاك الافتراضي (لو لم يحدث انخفاض قيمة) يُحسب بالمعادلة نفسها على (التكلفة − الإهلاك الافتراضي) — حد عكس الانخفاض.
 */
function createEngine(services, C) {
  const { D, db } = C;
  const Z = '0';
  // ── التواريخ (UTC، بلا Number في المبالغ) ──
  const toD = (s) => new Date(s + 'T00:00:00Z');
  const fmt = (d) => d.toISOString().slice(0, 10);
  const addDays = (s, n) => { const d = toD(s); d.setUTCDate(d.getUTCDate() + n); return fmt(d); };
  const dim = (y, m) => new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  function addMonths(s, n) {
    const d = toD(s); const y = d.getUTCFullYear(); const m = d.getUTCMonth() + n; const day = d.getUTCDate();
    const ty = y + Math.floor(m / 12); const tm = ((m % 12) + 12) % 12;
    return fmt(new Date(Date.UTC(ty, tm, Math.min(day, dim(ty, tm)))));
  }
  const monthStart = (s) => s.slice(0, 8) + '01';
  const monthEnd = (s) => { const d = toD(s); return fmt(new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0))); };
  const daysBetween = (a, b) => Math.round((toD(b) - toD(a)) / 86400000) + 1;   // شامل الطرفين (عدد أيام صحيح)
  /**
   * أشهر كسرية في [a, b] شاملة كعدد صحيح من «وحدات شهرية»: كل يوم يزن L ÷ أيام شهره، و L = م.م.أ(28، 29، 30، 31) = 377580
   * ⇒ الشهر الكامل = L بالضبط، والجمع صحيح تمامًا بلا قسمة وسيطة؛ القسمة الوحيدة في حساب المبلغ نفسه.
   */
  const L = 377580;
  function units(a, b) {
    if (b < a) return 0;
    const ya = Number(a.slice(0, 4)); const ma = Number(a.slice(5, 7)) - 1; const da = Number(a.slice(8, 10));
    const yb = Number(b.slice(0, 4)); const mb = Number(b.slice(5, 7)) - 1; const db_ = Number(b.slice(8, 10));
    const wa = L / dim(ya, ma); const wb = L / dim(yb, mb);
    if (ya === yb && ma === mb) return (db_ - da + 1) * wa;                 // داخل شهر واحد
    const first = (dim(ya, ma) - da + 1) * wa;                             // بقية الشهر الأول
    const last = db_ * wb;                                                 // أول الشهر الأخير حتى b
    const full = (yb * 12 + mb) - (ya * 12 + ma) - 1;                       // أشهر كاملة بينهما
    return first + full * L + last;
  }
  const months = (a, b) => D.div(String(units(a, b)), String(L));
  /** بداية الإهلاك من تاريخ الجاهزية حسب الاصطلاح. */
  function startFor(readyDate, convention) {
    if (convention === 'full_month') return monthStart(readyDate);
    if (convention === 'next_month') return addDays(monthEnd(readyDate), 1);
    return readyDate;
  }
  /** آخر يوم يُهلك قبل حدث في تاريخ: الاستبعاد يشمل يومه (يومي)، والتغييرات تسري من يومها. */
  function cutoff(onDate, convention, purpose) {
    if (convention === 'daily') return purpose === 'disposal' ? onDate : addDays(onDate, -1);
    if (convention === 'next_month' && purpose === 'disposal') return monthEnd(onDate);
    return addDays(monthStart(onDate), -1);
  }
  /** نهاية العمر = بداية الإهلاك + العمر بالأشهر − يوم، ممتدة بأيام الإيقاف (سياسة الإيقاف). */
  function endOfLife(asset, est, suspendedDays = 0) {
    if (!asset.dep_start_date || !est || !est.useful_life_months) return null;
    return addDays(addMonths(asset.dep_start_date, est.useful_life_months), -1 + suspendedDays);
  }
  const clamp = (x, max) => (D.lt(x, Z) ? Z : D.gt(x, max) ? D.canonical(max) : D.canonical(x));
  /** مبلغ فترة لقيمة دفترية معينة (حقيقية أو افتراضية). */
  function amountFor(method, nbv, salvage, rate, from, to, eol) {
    const dep = D.sub(nbv, salvage);
    if (!D.gt(dep, Z)) return Z;
    if (eol && to >= eol) return D.canonical(dep);                       // آخر فترة: المتبقي بالضبط
    const u = units(from, to);
    let x;
    if (method === 'reducing_balance') x = D.div(D.mul(D.mul(nbv, rate), String(u)), String(1200 * L));
    else { const rem = units(from, eol); if (rem <= 0) return D.canonical(dep); x = D.div(D.mul(dep, String(u)), String(rem)); }
    return clamp(C.amt(x), dep);
  }
  /**
   * سطر إهلاك مخطط لأصل حتى تاريخ: من اليوم التالي لآخر إهلاك (أو بداية الإهلاك) حتى toDate.
   * يعيد null إن لم يكن هناك ما يُهلك (أرض، غير جاهز، مستبعد، وصل للتخريدية، أو الفترة مغطاة).
   */
  function plan(asset, toDate, { st, est, suspendedDays = 0, policy } = {}) {
    if (!['ready', 'active', 'idle'].includes(asset.status) || !asset.dep_start_date) return null;
    st = st || C.state(asset.id);
    const from = st.depreciatedTo ? addDays(st.depreciatedTo, 1) : asset.dep_start_date;
    const start = from < asset.dep_start_date ? asset.dep_start_date : from;
    if (start > toDate) return null;
    est = est || C.estimate(asset.id, start);
    if (!est || est.method === 'none') return null;
    policy = policy || C.settings();
    const eol = endOfLife(asset, est, suspendedDays);
    const basis = { method: est.method, lifeMonths: est.useful_life_months, rate: est.rate, salvage: est.salvage, nbvStart: st.nbv, costStart: st.cost, endOfLife: eol,
      months: D.canonical(D.commit(months(start, toDate), 'rate')), remainingMonths: eol ? D.canonical(D.commit(months(start, eol), 'rate')) : null, convention: policy.convention, estimateId: est.id };
    if (asset.status === 'idle' && policy.idle_policy === 'suspend') return { assetId: asset.id, from: start, to: toDate, amount: Z, hypo: Z, suspended: 1, basis: { ...basis, suspended: true } };
    const amount = amountFor(est.method, st.nbv, est.salvage, est.rate, start, toDate, eol);
    const hypo = amountFor(est.method, D.canonical(D.sub(st.cost, st.hypoAccum)), est.salvage, est.rate, start, toDate, eol);
    if (D.isZero(amount) && D.isZero(hypo)) return null;
    return { assetId: asset.id, from: start, to: toDate, amount, hypo, suspended: 0, basis };
  }
  const suspendedDaysOf = (assetId) => {
    const r = db.prepare('SELECT from_date f, to_date t FROM fa_dep_lines WHERE asset_id = ? AND active = 1 AND suspended = 1').all(assetId);
    return r.reduce((n, x) => n + daysBetween(x.f, x.t), 0);
  };
  /** سطور القيد لسطر إهلاك: مصروف الإهلاك (بمركز تكلفة الأصل) مدين ← مجمع الإهلاك دائن. */
  function glFor(asset, line) {
    if (D.isZero(line.amount)) return [];
    return [C.J.baseLine('expense', asset.expense_account_id, line.amount, asset.cost_center_id), C.J.baseLine('accum', asset.accum_account_id, C.neg(line.amount))];
  }
  /** تسجيل سطر إهلاك وحركته بعد ترحيل قيده. */
  function record(asset, line, { runId = null, docId = null, transferId = null, journal }) {
    const id = Number(C.stmt(`INSERT INTO fa_dep_lines (run_id, doc_id, transfer_id, asset_id, branch_id, cost_center_id, from_date, to_date, amount, hypo_amount, suspended, basis, journal_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(runId, docId, transferId, asset.id, asset.branch_id, asset.cost_center_id, line.from, line.to, line.amount, line.hypo, line.suspended,
      JSON.stringify(line.basis), D.isZero(line.amount) ? null : journal.journalId).lastInsertRowid);
    if (!D.isZero(line.amount)) C.addTxn({ assetId: asset.id, branchId: asset.branch_id, date: journal.date, kind: 'depreciation', accum: line.amount, depLineId: id, docId, transferId,
      glSourceId: journal.journalId, glNumber: journal.glNumber, description: `${line.from} → ${line.to}` });
    return id;
  }
  /** الإهلاك المستحق حتى قبل حدث (استبعاد/تغيير/نقل) — يُضاف لقيد المستند نفسه. */
  function catchUp(asset, onDate, purpose) {
    const s = C.settings();
    const to = cutoff(onDate, s.convention, purpose);
    const st = C.state(asset.id);
    if (st.depreciatedTo && st.depreciatedTo > to && purpose === 'disposal') {
      C.fail(409, 'DEPRECIATED_BEYOND_DATE', 'الأصل مُهلك بعد تاريخ المستند؛ اعكس دفعة الإهلاك اللاحقة أولًا', { depreciatedTo: st.depreciatedTo, date: onDate });
    }
    return plan(asset, to, { st, policy: s, suspendedDays: suspendedDaysOf(asset.id) });
  }
  return { months, units, addMonths, addDays, monthStart, monthEnd, startFor, cutoff, endOfLife, plan, glFor, record, catchUp, suspendedDaysOf, amountFor, daysBetween };
}

module.exports = { createEngine };

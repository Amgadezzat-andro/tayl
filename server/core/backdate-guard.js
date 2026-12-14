'use strict';
const { HttpError } = require('./errors');

/**
 * [v1.2.1] حارس التاريخ الرجعي الموحد — مبني على الأثر المحاسبي لا على «قِدم» المستند.
 *
 * كل وحدة تحدد «الحركات المؤثرة» على ما تحسبه (تكلفة/قيمة/رصيد تاريخي) لكل كيان (أمر إنتاج، أصل، خزينة...)،
 * والحارس يرفض المستند إذا كان تاريخه يسبق آخر حركة مؤثرة منها — لأن احتسابه عندئذٍ سيعتمد على أرصدة لاحقة
 * لتاريخه (أو يغيّر أرصدة سبق احتسابها). المستندات القديمة التي لا تمس شيئًا محسوبًا لا تُمنع.
 * (المرجع: حارس المخزون BACKDATED_MOVEMENT — لا حركة بتاريخ أقدم من آخر حركة على المجمع نفسه.)
 *
 *   const g = createBackdateGuard(db);
 *   g.assert({ date, code: 'MFG_BACKDATED_RECEIPT', message: '...', entity: { order: 'MO-1' },
 *     sources: [{ kind: 'wip_move', sql: 'SELECT max(move_date) d FROM mfg_wip_moves WHERE order_id = ?', params: [id] }] });
 *
 * كل مصدر يعيد عمودًا واحدًا d (تاريخ آخر حركة أو NULL). allowEqual = true (الافتراضي): التاريخ المساوي مقبول؛ false: يُرفض أيضًا؛
 * سياسة «نفس اليوم» تتبع ترتيب الترحيل كما في المخزون.
 * الخطأ: 409 بالرمز المحدد، وتفاصيل { date, lastMovementDate, lastMovementKind, ...entity } لتظهر للمستخدم سبب الرفض.
 */
function createBackdateGuard(db) {
  /** آخر حركة مؤثرة من بين المصادر: { date, kind } أو null. */
  function latest(sources) {
    let best = null;
    for (const s of sources) {
      const r = db.prepare(s.sql).get(...(s.params || []));
      const d = r ? r.d : null;
      if (d && (!best || d > best.date)) best = { date: d, kind: s.kind };
    }
    return best;
  }
  function assert({ date, sources, code, message, entity = {}, allowEqual = true }) {
    const last = latest(sources);
    if (!last) return null;
    if (date < last.date || (!allowEqual && date === last.date)) {
      throw new HttpError(409, code, message, { ...entity, date, lastMovementDate: last.date, lastMovementKind: last.kind });
    }
    return last;
  }
  return { latest, assert };
}

module.exports = { createBackdateGuard };

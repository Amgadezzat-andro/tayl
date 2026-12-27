'use strict';
/*
 * هيكل الواجهة: التشغيل ← (تأسيس | دخول | البرنامج)، التوجيه بالـ hash، القائمة حسب الصلاحيات،
 * والرأس (المستخدم، الفرع الحالي، حالة الجلسة والخادم، الساعة، اللغة).
 * إخفاء عناصر القائمة هنا للراحة فقط؛ الحماية الفعلية في الخادم.
 */
(() => {
  const { el, t, toast, errorText, panel } = TAYL.ui;
  const api = TAYL.api;
  const $ = (id) => document.getElementById(id);
  // القائمة مجمّعة: الرئيسية، الإعداد المحاسبي (م2)، البيانات المرجعية (م2)، الأستاذ العام (م3)، الإدارة، الحساب
  // [م8] القائمة منظمة حسب الوحدات الفعلية (لا شاشة محذوفة): المحاسبة ← الأستاذ ← التقارير والإقفال ← الخزينة ← المشتريات ← المخزون ← المرجعية ← الإدارة
  const NAV = [
    { group: null, items: ['dashboard'] },
    { group: 'nav.group.accounting', items: ['accounts', 'costCenters', 'currencies', 'fiscalYears'] },
    { group: 'nav.group.ledger', items: ['journal', 'openingEntries', 'journalRegister', 'accountStatement', 'trialBalance', 'controlRecon', 'documentSeries'] },
    { group: 'nav.group.reports', items: ['financialStatements', 'fsSettings', 'yearEnd', 'yearEndReports'] },
    { group: 'nav.group.treasury', items: ['trsDashboard', 'treasury', 'trsBanks', 'trsReceipts', 'trsPayments', 'trsTransfers', 'trsChequesIn', 'trsChequesOut', 'trsReconciliations', 'trsCashBook', 'trsBankBook', 'trsLiquidity', 'trsReports', 'trsSettings'] },   // [م8]
    { group: 'nav.group.fixedAssets', items: ['faDashboard', 'faAssets', 'faCategories', 'faNewAsset', 'faUnderConstruction', 'faProjects', 'faCapitalization', 'faSchedule', 'faDepRun', 'faDepRuns',
      'faImprovements', 'faImpairments', 'faTransfers', 'faDisposals', 'faCounts', 'faHistory', 'faReports', 'faSettings'] },   // [م9]
    { group: 'nav.group.sales', items: ['salDashboard', 'salCustomers', 'salStatement', 'salQuotations', 'salOrders', 'salDeliveries', 'salInvoices', 'salReturns', 'salReceipts', 'salRefunds', 'salNotes',
      'salCustomerReports', 'salSalesReports', 'salControlReports', 'salSettings'] },   // [م10]
    { group: 'nav.group.manufacturing', items: ['mfgDashboard', 'mfgProducts', 'mfgBoms', 'mfgBom', 'mfgStages', 'mfgWorkCenters', 'mfgOrders', 'mfgOrder', 'mfgMrp', 'mfgIssues', 'mfgReturns',
      'mfgLabor', 'mfgOverhead', 'mfgAllocations', 'mfgWip', 'mfgReceipts', 'mfgScrap', 'mfgCosting', 'mfgVariances', 'mfgSettings', 'mfgReports'] },   // [م11]
    { group: 'nav.group.purchasing', items: ['purDashboard', 'purSuppliers', 'purSupplierGroups', 'purRequisitions', 'purRfqs', 'purOrders', 'purReceipts', 'purInvoices', 'purMatching', 'purLandedCosts', 'purReturns', 'purAccounts', 'purPayments', 'purRefunds', 'purReports', 'purSettings'] },   // [م7]
    { group: 'nav.group.inventory', items: ['invDashboard', 'invItems', 'invGroups', 'invUnits', 'invWarehouses', 'invDocuments', 'invTransfers', 'invCounts', 'invBatches', 'invReservations', 'invSettings', 'invReports'] },   // [م6]
    { group: 'nav.group.reference', items: ['paymentTerms', 'paymentMethods', 'units'] },
    { group: 'nav.group.admin', items: ['company', 'branches', 'users', 'roles', 'settings', 'audit'] },
    { group: null, items: ['account'] },
  ];
  const WARN_MS = 2 * 60000;
  let authView = null;      // آخر شاشة دخول/تأسيس معروضة (لإعادة رسمها عند تبديل اللغة)
  let serverDown = false;

  const app = {
    session: null,
    can(p) {
      const u = this.session && this.session.user;
      if (!u) return false;
      if (Array.isArray(p)) return p.some((x) => this.can(x));
      return !p || u.isSuperAdmin || u.permissions.includes(p);
    },
    async refreshSession() { this.session = await api.get('/api/auth/session'); renderChrome(); },
    start(s) { this.session = s; showApp(); },
    afterSetup(username) { showAuth('login', { message: 'setup.done', username }); },
    navigate(name) { if (location.hash === '#/' + name) route(); else location.hash = '#/' + name; },
    rerender() { route(); },
    /** [م8] إعادة رسم الشاشة الحالية من الخادم داخل الصفحة نفسها (بعد نجاح إجراء) مع الحفاظ على موضع التمرير. */
    async refresh() { const y = window.scrollY; await route(); window.scrollTo(0, y); },
  };

  // ── الدخول والتأسيس ──
  function showAuth(kind, opts = {}) {
    app.session = null;
    authView = { kind, opts };
    $('view-app').hidden = true;
    $('view-auth').hidden = false;
    $('boot').hidden = true;
    $('auth-lang').textContent = t('lang.switch');
    if (kind === 'setup') TAYL.auth.setup($('auth-body'), app);
    else if (kind === 'error') $('auth-body').replaceChildren(el('p', { class: 'form-alert', text: t('status.unreachable') }), TAYL.ui.button('common.retry', () => location.reload(), 'btn primary'));
    else TAYL.auth.login($('auth-body'), app, opts);
  }

  // ── البرنامج ──
  function showApp() {
    authView = null;
    $('auth-body').replaceChildren();   // لا تبقى كلمة مرور مكتوبة في عناصر مخفية
    $('view-auth').hidden = true;
    $('boot').hidden = true;
    $('view-app').hidden = false;
    renderChrome();
    if (!location.hash.startsWith('#/')) location.hash = '#/dashboard'; else route();
  }

  function allowed(name) {
    const v = TAYL.views[name];
    return v && app.can(v.perm);
  }

  function renderChrome() {
    const s = app.session;
    if (!s) return;
    const forced = s.user.mustChangePassword;
    const current = currentRoute();
    renderNav(forced, current);

    $('user-name').textContent = s.user.displayName;
    const sel = $('branch-select');
    sel.replaceChildren(...(s.branches.length ? s.branches : [null]).map((b) => el('option', { value: b ? String(b.id) : '', text: b ? `${b.code} — ${TAYL.ui.name(b)}` : t('dash.noBranch') })));
    sel.value = s.branch ? String(s.branch.id) : '';
    sel.disabled = s.branches.length < 2;
    $('lang-toggle').textContent = t('lang.switch');
    $('logout').textContent = t('auth.logout');
    $('keys-help').textContent = t('keys.button');
    tick();
  }

  // ── [م8] القائمة الجانبية: بحث سريع، طي/فتح المجموعات، طي القائمة كلها، حفظ الحالة لكل مستخدم ──
  const KEY_NAV = () => 'tayl.nav.' + (app.session ? app.session.user.id : 0);
  let navState = null; let navQuery = '';
  function loadNav() {
    if (navState && navState.user === KEY_NAV()) return navState;
    let v = {};
    try { v = JSON.parse(localStorage.getItem(KEY_NAV()) || '{}') || {}; } catch { v = {}; }
    navState = { user: KEY_NAV(), collapsed: !!v.collapsed, groups: v.groups && typeof v.groups === 'object' ? v.groups : {} };
    return navState;
  }
  function saveNav() { try { localStorage.setItem(KEY_NAV(), JSON.stringify({ collapsed: navState.collapsed, groups: navState.groups })); } catch { /* التخزين غير متاح */ } }
  function navToolbar() {
    if ($('nav-tools')) return;
    const search = el('input', { type: 'search', id: 'nav-search', class: 'nav-search', autocomplete: 'off', role: 'searchbox' });
    const all = el('button', { type: 'button', id: 'nav-all', class: 'nav-tool' });
    const side = el('button', { type: 'button', id: 'nav-toggle', class: 'nav-tool nav-toggle' });
    search.addEventListener('input', () => { navQuery = search.value.trim(); renderNav(app.session.user.mustChangePassword, currentRoute()); });
    search.addEventListener('keydown', (e) => {
      const first = $('nav').querySelector('a.nav-item:not([hidden])');
      if (e.key === 'Enter' && first) { e.preventDefault(); first.click(); search.value = ''; navQuery = ''; renderNav(app.session.user.mustChangePassword, currentRoute()); }
      else if (e.key === 'ArrowDown' && first) { e.preventDefault(); first.focus(); }
      else if (e.key === 'Escape') { search.value = ''; navQuery = ''; renderNav(app.session.user.mustChangePassword, currentRoute()); }
    });
    all.addEventListener('click', () => {
      const st = loadNav(); const groups = NAV.filter((g) => g.group).map((g) => g.group);
      const anyOpen = groups.some((g) => !st.groups[g]);
      for (const g of groups) st.groups[g] = anyOpen;
      saveNav(); renderNav(app.session.user.mustChangePassword, currentRoute());
    });
    side.addEventListener('click', () => { const st = loadNav(); st.collapsed = !st.collapsed; saveNav(); applyCollapsed(); });
    $('nav').before(el('div', { id: 'nav-tools', class: 'nav-tools' }, search, el('div', { class: 'nav-tool-row' }, all, side)));
    // التنقل بالأسهم داخل القائمة
    $('nav').addEventListener('keydown', (e) => {
      if (!['ArrowDown', 'ArrowUp'].includes(e.key)) return;
      const links = [...$('nav').querySelectorAll('a.nav-item:not([hidden]), button.nav-head')].filter((x) => x.offsetParent !== null);
      const i = links.indexOf(document.activeElement);
      if (i < 0) return;
      e.preventDefault();
      const j = e.key === 'ArrowDown' ? Math.min(links.length - 1, i + 1) : i - 1;
      if (j < 0) $('nav-search').focus(); else links[j].focus();
    });
  }
  function applyCollapsed() {
    const st = loadNav();
    $('view-app').classList.toggle('nav-collapsed', st.collapsed);
    const side = $('nav-toggle');
    side.textContent = st.collapsed ? '»' : '«';
    side.setAttribute('aria-expanded', String(!st.collapsed));
    side.setAttribute('aria-label', t(st.collapsed ? 'nav.expandSide' : 'nav.collapseSide'));
    side.title = side.getAttribute('aria-label');
  }
  function renderNav(forced, current) {
    navToolbar();
    const st = loadNav();
    const q = navQuery.toLowerCase();
    const search = $('nav-search');
    search.placeholder = t('nav.search'); search.setAttribute('aria-label', t('nav.search'));
    const allBtn = $('nav-all');
    const anyOpen = NAV.some((g) => g.group && !st.groups[g.group]);
    allBtn.textContent = t(anyOpen ? 'nav.collapseAll' : 'nav.expandAll');
    $('nav').replaceChildren(...NAV.map((g) => {
      const items = g.items.filter((n) => allowed(n) && (!forced || n === 'account'));
      const hits = q ? items.filter((n) => t(TAYL.views[n].key).toLowerCase().includes(q) || (g.group && t(g.group).toLowerCase().includes(q))) : items;
      if (!hits.length) return null;
      const open = q ? true : (!g.group || !st.groups[g.group] || items.includes(current));
      const listId = g.group ? 'nav-g-' + g.group.replace(/\W/g, '-') : null;
      const head = g.group ? el('h3', null, el('button', { type: 'button', class: 'nav-head', 'aria-expanded': String(open), 'aria-controls': listId, text: t(g.group),
        on: { click: () => { st.groups[g.group] = open; saveNav(); renderNav(forced, currentRoute()); } } })) : null;
      return el('div', { class: 'nav-group' + (open ? '' : ' closed') }, head, el('div', { id: listId, class: 'nav-list', hidden: !open }, hits.map((n) => el('a', {
        class: 'nav-item' + (n === current ? ' current' : ''), href: '#/' + n, 'aria-current': n === current ? 'page' : null, text: t(TAYL.views[n].key),
      }))));
    }).filter(Boolean));
    if (q && !$('nav').children.length) $('nav').append(el('p', { class: 'nav-empty', text: t('nav.noResults') }));
    applyCollapsed();
  }

  function currentRoute() {
    const n = (location.hash.match(/^#\/([a-zA-Z]+)/) || [])[1];
    return n || 'dashboard';
  }

  let routeSeq = 0;
  async function route() {
    if (!app.session) return;
    let name = currentRoute();
    if (app.session.user.mustChangePassword) name = 'account';
    if (!allowed(name)) name = 'dashboard';
    if (name !== currentRoute()) history.replaceState(null, '', '#/' + name);   // العنوان يطابق الشاشة المعروضة فعلًا
    renderChrome();
    TAYL.keys.setPage([]);           // اختصارات الشاشة السابقة لا تبقى فعّالة
    const page = $('page');
    const seq = ++routeSeq;
    page.setAttribute('aria-busy', 'true');
    try {
      const holder = el('div');
      await TAYL.views[name].render(holder, app);
      if (seq !== routeSeq) return;
      TAYL.ui.fill(page, ...holder.childNodes);
    } catch (e) {
      if (seq !== routeSeq || (e && e.status === 401)) return;
      TAYL.ui.fill(page, panel(null, el('p', { class: 'form-alert', text: errorText(e) })));
    } finally {
      page.removeAttribute('aria-busy');
    }
    $('page').focus({ preventScroll: true });
  }

  // ── الساعة والجلسة والخادم ──
  function tick() {
    const now = new Date();
    const h = now.getHours();
    if (app.session) {
      $('greeting').textContent = t('greeting.withName', { greeting: t(h < 12 ? 'greeting.morning' : h < 18 ? 'greeting.afternoon' : 'greeting.evening'), name: app.session.user.displayName });
      $('date').textContent = now.toLocaleDateString(TAYL.ui.locale(), { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' });
      const idleMs = app.session.session.idleMinutes * 60000;
      const left = Math.min(idleMs - (Date.now() - api.lastActivity), app.session.session.expiresAt - Date.now());
      $('session-state').textContent = t('session.left', { min: Math.max(0, Math.ceil(left / 60000)) });
      $('session-state').className = 'chip' + (left < WARN_MS ? ' warn' : '');
      const banner = $('banner');
      if (serverDown) { banner.hidden = false; banner.replaceChildren(el('span', { text: t('status.unreachable') })); }
      else if (left <= 0) { window.dispatchEvent(new CustomEvent('tayl:unauthenticated')); }
      else if (left < WARN_MS) {
        banner.hidden = false;
        banner.replaceChildren(el('span', { text: t('session.expiring') }), TAYL.ui.button('session.extend', () => app.refreshSession().catch(() => {}), 'btn small'));
      } else banner.hidden = true;
    }
    $('clock').textContent = now.toLocaleTimeString('en-GB');
  }

  async function pollHealth() {
    let down = false;
    try { const h = await fetch('/api/system/health', { headers: { Accept: 'application/json' } }); down = !h.ok; } catch { down = true; }
    serverDown = down;
    const dot = $('server-state');
    dot.className = 'dot ' + (down ? 'bad' : 'ok');
    dot.title = t(down ? 'status.fail' : 'status.ok');
    dot.setAttribute('aria-label', t('status.server') + ': ' + dot.title);
  }

  // ── الأحداث ──
  window.addEventListener('hashchange', route);
  window.addEventListener('tayl:unauthenticated', () => {
    if (!app.session) return;
    api.clear();
    showAuth('login', { message: 'auth.sessionExpired', username: app.session.user.username });
  });

  async function toggleLang() {
    await window.I18N.set(window.I18N.lang === 'ar' ? 'en' : 'ar');
    if (authView) showAuth(authView.kind, authView.opts); else { renderChrome(); route(); }
  }

  async function boot() {
    let status = null;
    try { status = await (await fetch('/api/setup/status')).json(); } catch { /* الخادم غير متاح */ }
    await window.I18N.init(status && status.defaultLanguage);
    $('lang-toggle').addEventListener('click', toggleLang);
    $('keys-help').addEventListener('click', () => TAYL.keys.help());
    $('auth-lang').addEventListener('click', toggleLang);
    $('logout').addEventListener('click', async () => {
      try { await api.post('/api/auth/logout'); } catch { /* الجلسة منتهية أصلًا */ }
      api.clear();
      showAuth('login', { message: 'auth.loggedOut' });
    });
    $('branch-select').addEventListener('change', async (ev) => {
      try {
        app.session = await api.post('/api/auth/branch', { branchId: Number.parseInt(ev.target.value, 10) });
        toast(t('session.branchSwitched', { code: app.session.branch.code }));
        route();
      } catch (e) { toast(errorText(e), 'bad'); renderChrome(); }
    });
    setInterval(tick, 1000);
    setInterval(pollHealth, 30000);
    tick();

    if (!status) return showAuth('error');
    if (!status.setupCompleted) return showAuth('setup');
    try { app.start(await api.get('/api/auth/session', { quiet401: true })); } catch { showAuth('login'); }
    pollHealth();
  }
  TAYL.app = app;
  boot();
})();

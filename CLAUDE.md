# TAYL ERP — working guide for Claude

Arabic-first ERP (accounting / finance / cost only). Node ≥ 22, `better-sqlite3`, `decimal.js`. No build step, no framework.
Read this instead of re-reading the codebase; open the specific files listed below only when you need them.

## Hard rules (from every phase brief)
- Never open/modify `data/tayl.db` (production DB). Tests use temp DBs (`tests/helpers.js startReady()`).
- Never edit an applied migration. New schema = new file `server/modules/<mod>/migrations/NNNN_name.sql` (checksummed).
- No commit/push unless asked. No new runtime dependencies without justification.
- All GL postings go through `services.ledger.post()` — in practice via `server/core/subledger-journal.js` (`createJournalWriter`). Never `INSERT INTO gl_entries` (tests grep for it).
- Each subledger source has its own journal tables and a rule in the `gl_entries_insert_rules` trigger. Adding a source = DROP/CREATE that trigger in the new migration with the previous text **verbatim** + one new rule (latest copy: `server/modules/manufacturing/migrations/0002_ledger_source_treasury_adjustment.sql`). Put it in a migration of the **last module in load order** (manufacturing), or a later module's migration on fresh installs will overwrite it.
- Money/qty are canonical decimal TEXT with generated CHECKs (no REAL). In JS use `services.decimal` (D) only, never Number. **Divide last, then `D.commit`** — `mul` after a non-terminating `div` throws `PRECISION_OVERFLOW`.
- Don't claim tests passed unless run. Report in Arabic, file `docs/PHASEn_REPORT.md`.

## Layout
- `server/app.js` — module registry (order resolved from `dependsOn`).
- `server/core/` — db (`inTransaction` = BEGIN IMMEDIATE), migrator, audit, permissions (`resource.action`, two parts only), master.js (`createMasterService` + `registerMasterRoutes`), validate.js, decimal/, xlsx/, subledger-journal.js.
- `server/modules/<mod>/index.js` registers permissions, routes, `services.usage` (delete protection), `services.ledger.registerIntegrity`, `services.fiscal.registerPeriodActivity`.
- Phase modules: journal (3), year-end (4), financial-statements (5), inventory (6, `engine.js` = only writer of stock moves), purchasing (7), cash-bank (8, treasury vouchers/book/cheques/recon), fixed-assets (9), sales (10, v1.1.0), manufacturing (11, v1.2.0) — BOMs/orders/issues/labor/overhead/receipts; stock only via inventory docs with counter = WIP; per-order WIP subledger `mfg_wip_moves` reconciled to GL; cost engine in `costing.js`.
- **v1.2.1 (phase 12, integrity fixes):** `services.backdate` (`core/backdate-guard.js`, impact-based "no doc before last affecting move": mfg receipts/inputs, FA value changes, treasury moves inside an approved bank recon). `services.ledger.registerControl({ key, accounts(), subledger(), allowOpening?, includes?(id), subledgerFc?() })` — every subledger module registers its control accounts (`includes` = indexed single-account check used by guards — keep it equal to `accounts()`, a test asserts this); `integrity()` reconciles GL vs subledger **by value** per (account, branch) → `CONTROL_ACCOUNT_MISMATCH`, and per foreign currency by original amount → `CONTROL_ACCOUNT_FC_MISMATCH` (never compare base-per-currency: realised FX lines are base-currency lines); manual/opening journals on control accounts → `CONTROL_ACCOUNT_MANUAL` (only inventory allows *opening*); general treasury vouchers, manual inventory docs and FA docs can't use control accounts. Treasury bank/cash and FA accounts are deliberately NOT strict controls (external entries allowed by phase 8/9 design). New ledger source `treasury_adjustment` (documented transfer of intermediary account balances, `cash-bank/intermediary.js`). Sensitive settings locked when open: treasury intermediaries (FIX-05), GRNI/GDNI (`ledger.assertControlSettingChange`), precision policy after postings, branch of a used cost center.
- **v1.3.0 (phase 13, closure):** customer refunds `sales/refunds.js` (`sal_refunds`, sources receipt/credit_note/return) and supplier refunds `purchasing/refunds.js` (`pur_refunds`, sources advance/credit_note). Both post an internal treasury voucher (number = voucher number, no own series) + subledger entry `doc_kind='refund'`; `pur_ap_entries.gl_source` ('purchasing'|'treasury') tells which journal table owns the line (sales already had `gl_source`). FX = voucher base − source base, posted as a module `settlement` journal (base-only line, fc 0). Sources with posted refunds can't be reversed/unapplied (`SOURCE_HAS_REFUNDS`); remaining/outstanding helpers subtract refunds. Backups: `-pre-migration.db` never pruned, `restore-log.jsonl` → `system.backup_restored` audit on next start. Aging per installment via `services.paymentTerms.openInstallments`. A2 FX revaluation = design only (`docs/A2_FX_REVALUATION_DESIGN.md`), awaiting owner approval.
- UI: `public/js/views/<mod>.js` (IIFE, `TAYL.views.<name> = { key, perm, render }`), nav groups in `public/js/app.js` NAV, script tag in `public/index.html`. Helpers: `TAYL.ui` (el, t, fill, panel, form, table, modal…), `TAYL.masterView`, `TAYL.combobox`.
- i18n: `public/locales/{ar,en}.json` (flat keys, `json.dumps(indent=2, ensure_ascii=False)`). Tests require: every literal key in JS, every `err.CODE`, `val.CODE`, `audit.action.*`, `perm.res.*`, `perm.special.*`, `series.doc.*`, `journal.type.<source>_<kind>` in both languages; no Arabic literals in JS; no inline `style` (CSP `style-src 'self'` — set widths via `el.style`).

## Reuse patterns (copy from purchasing/sales)
- Module-local `common.js`: idempotency table `<prefix>_requests` + `once(ctx,key,op,fn)`, `dec()` parsing, `rateFor()` (rate table at doc date or manual w/ permission+reason), `issueNumber()` (numbering per branch/fiscal year), `preflight()` (no future date, open period, branch scope).
- Inventory from another module: `services.inventory.documents.createDraft(ctx, body, { sourceModule })` then `.post(ctx, id, {}, { internal: true })`; lock the source in `engine.js` (see `'purchases'`/`'sales'` checks).
- Treasury from another module: `services.cashBank.vouchers.create/post/reverse(..., { internal: true })`, `addCounterGuard`, `onChequeEvent` (used by sales receipts). `trs_moves` only accepts gl sources treasury/purchasing.
- Reports: `REPORTS` map → `{ columns: [{key,label,type}], rows, totals }`, `run()` adds scope/meta, `table()` for print/xlsx (numeric cells).

## Tests
- `npm test` (all `tests/*.test.js` + `tests/regression/<version>/*.test.js`, fixed clock 2026-11-30, ~45 s; 359 tests at v1.2.1 + review follow-up). Single file: `node --test tests/sales.test.js`; debug server errors with `TAYL_TEST_ECHO=1`.
- Seeds chain: `seedYears → seedInv → seedPur → seedTrs → seedFa`; sales: `tests/sal-helpers.js seedSal` (on seedPur); manufacturing: `tests/mfg-helpers.js seedMfg` (on seedSal). Fixtures must not use control accounts as counters (opening stock → `seed.A.opening`), or integrity fails.
- Treasury rule: vouchers dated in a period before "today's" period need `treasury.override_period_date` + reason → use November 2026 dates for receipts in tests.
- Browser E2E (not in npm test): install `puppeteer-core@23.11.1` outside the repo, run `PUPPETEER_PATH=<dir>/node_modules/puppeteer-core CHROME_PATH=/usr/bin/google-chrome node tests/e2e/phaseN-e2e.js . <shots>`.
- Upgrade test per release: `git archive <prev-commit> --prefix=vX/ | tar -x -C <dir>`, symlink node_modules, `node tests/upgrade/from-X.js <dir>/vX <work>`.

## Delivery convention
- Bump `package.json` + `package-lock.json` version; add `docs/PHASEn_REPORT.md` and a section in `docs/ARCHITECTURE.md`.
- Zip to `../TAYL-vX.Y.Z.zip` (folder `tayl/`, excluding node_modules, data, .git, CLAUDE.md) and `../TAYL-vX.Y.Z-delivery/` (logs/, test-database/, CHANGED_FILES.txt, report copy).

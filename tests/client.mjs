/**
 * Client unit tests (pure modules): list ops, hash router round-trip,
 * sync-pill state machine, optimistic rollback. Run via `npm test`.
 */
import assert from 'node:assert/strict';
import { applyListOps } from '../src/client/listops.js';
import { parse, format } from '../src/client/router.js';
import * as store from '../src/client/store.js';
import { churnPlanCSV, isWaiting, defaultTaxYear, idleInfo, priorYearIndex } from '../src/client/util.js';

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

test('default tax year: last year through Oct 31, this year from Nov 1', () => {
  assert.equal(defaultTaxYear('2026-01-01'), 2025);
  assert.equal(defaultTaxYear('2026-06-15'), 2025);
  assert.equal(defaultTaxYear('2026-10-31'), 2025);
  assert.equal(defaultTaxYear('2026-11-01'), 2026);
  assert.equal(defaultTaxYear('2026-12-31'), 2026);
  assert.equal(defaultTaxYear('2027-01-01'), 2026);
});

test('idle projects: amber at 45 days, brown at 60, skips complete/archived/detached, blocked counts', () => {
  const cfg = { amber: 45, deep: 60 };
  const NOW = '2026-12-22';
  const p = (o) => ({ pipeline_status: 'PREP', last_activity_at: '2026-12-01T10:00:00Z', ...o });
  assert.equal(idleInfo(p({}), 'ACTIVE_PROJECT', cfg, NOW).level, 0);
  assert.equal(idleInfo(p({ last_activity_at: '2026-11-07T10:00:00Z' }), 'ACTIVE_PROJECT', cfg, NOW).level, 1, '45 days');
  assert.equal(idleInfo(p({ last_activity_at: '2026-11-08T10:00:00Z' }), 'ACTIVE_PROJECT', cfg, NOW).level, 0, '44 days');
  assert.equal(idleInfo(p({ last_activity_at: '2026-10-23T10:00:00Z' }), 'ACTIVE_PROJECT', cfg, NOW).level, 2, '60 days');
  assert.equal(idleInfo(p({ last_activity_at: '2026-01-01T00:00:00Z', pipeline_status: 'BLOCKED' }), 'ACTIVE_PROJECT', cfg, NOW).level, 2, 'blocked counts');
  assert.equal(idleInfo(p({ last_activity_at: '2026-01-01T00:00:00Z', pipeline_status: 'COMPLETE' }), 'ACTIVE_PROJECT', cfg, NOW), null);
  assert.equal(idleInfo(p({ last_activity_at: '2026-01-01T00:00:00Z', archived: true }), 'ACTIVE_PROJECT', cfg, NOW), null);
  assert.equal(idleInfo(p({ last_activity_at: '2026-01-01T00:00:00Z' }), 'PENDING_DETACH', cfg, NOW), null);
  assert.equal(idleInfo(p({ last_activity_at: '2026-01-01T00:00:00Z' }), 'DETACH', cfg, NOW), null);
  assert.equal(idleInfo(p({ last_activity_at: '', stage_changed_at: '2026-11-01T00:00:00Z' }), 'ACTIVE_PROJECT', cfg, NOW).level, 1, 'falls back to the stage change');
  assert.equal(idleInfo(p({ last_activity_at: '', stage_changed_at: '', created_at: '2026-12-20T00:00:00Z' }), 'ACTIVE_PROJECT', cfg, NOW).level, 0, 'then created date');
});

test('idle projects: a tax year that has not ended counts from Jan 1 after it', () => {
  const cfg = { amber: 45, deep: 60 };
  const p = (o) => ({ pipeline_status: 'DOC_GATHERING', last_activity_at: '2026-03-01T00:00:00Z', tax_year: 2026, ...o });
  assert.equal(idleInfo(p({}), 'ACTIVE_PROJECT', cfg, '2026-12-22').level, 0, 'TY2026 in Dec 2026: not idle');
  assert.equal(idleInfo(p({}), 'ACTIVE_PROJECT', cfg, '2027-02-14').level, 0, 'day 44 after Jan 1');
  assert.equal(idleInfo(p({}), 'ACTIVE_PROJECT', cfg, '2027-02-15').level, 1, 'day 45 after Jan 1');
  assert.equal(idleInfo(p({}), 'ACTIVE_PROJECT', cfg, '2027-03-02').level, 2, 'day 60');
  assert.equal(idleInfo(p({ tax_year: 2027 }), 'ACTIVE_PROJECT', cfg, '2027-03-02').level, 0, 'TY2027 waits until 2028');
  assert.equal(idleInfo(p({ last_activity_at: '2027-02-01T00:00:00Z' }), 'ACTIVE_PROJECT', cfg, '2027-03-10').level, 0, 'later activity wins');
  assert.equal(idleInfo(p({ tax_year: 2025 }), 'ACTIVE_PROJECT', cfg, '2026-12-22').level, 2, 'older years unchanged');
});

test('prior-year dependency: later years wait on an earlier open return, and it ends when that is done', () => {
  const P = (id, org, ty, o) => ({ project_id: id, org_id: org, tax_year: ty, filing_type: 'F1040_SCHC', pipeline_status: 'PREP', ...o });
  const all = [P('a22', '1', 2022), P('a23', '1', 2023), P('a24', '1', 2024), P('a25', '1', 2025), P('b25', '2', 2025)];
  const prior = priorYearIndex(all);
  assert.equal(prior(all[0]), null, 'the oldest return waits on nothing');
  assert.deepEqual(prior(all[1]).blockers.map((x) => x.project_id), ['a22']);
  assert.deepEqual(prior(all[3]).blockers.map((x) => x.project_id), ['a22', 'a23', 'a24'], 'every earlier open year, oldest first');
  assert.equal(prior(all[4]), null, 'another pro is unaffected');
  // earlier year done or archived: not a blocker
  const done = [P('a22', '1', 2022, { pipeline_status: 'COMPLETE', stage_changed_at: '2026-12-10T00:00:00Z' }), P('a23', '1', 2023), P('a24', '1', 2024, { archived: true })];
  const p2 = priorYearIndex(done);
  assert.equal(p2(done[1]).blockers.length, 0);
  assert.equal(p2(done[1]).doneAt, '2026-12-10');
  // amendments and elections do not hold up a later year; and they are never held themselves
  const odd = [P('x22', '1', 2022, { filing_type: 'AMENDMENT' }), P('x23', '1', 2023), P('x24', '1', 2024, { filing_type: 'S_CORP_ELECTION' })];
  const p3 = priorYearIndex(odd);
  assert.equal(p3(odd[1]), null);
  assert.equal(p3(odd[2]), null);
  // a finished or archived return is never "waiting"
  assert.equal(prior({ ...all[1], pipeline_status: 'COMPLETE' }), null);
  assert.equal(prior({ ...all[1], archived: true }), null);
});

test('idle projects: a return waiting on an earlier year is not idle, and its clock starts the day that one finished', () => {
  const cfg = { amber: 45, deep: 60 };
  const NOW = '2026-12-22';
  const old = { pipeline_status: 'PREP', last_activity_at: '2025-01-01T00:00:00Z', tax_year: 2023 };
  assert.equal(idleInfo(old, 'ACTIVE_PROJECT', cfg, NOW).level, 2, 'no dependency: brown as before');
  assert.equal(idleInfo(old, 'ACTIVE_PROJECT', cfg, NOW, { blockers: [{ tax_year: 2022 }], doneAt: '' }), null, 'waiting: not idle');
  assert.equal(idleInfo(old, 'ACTIVE_PROJECT', cfg, NOW, { blockers: [], doneAt: '2026-12-10' }).level, 0, 'freed 12 days ago: fresh clock');
  assert.equal(idleInfo(old, 'ACTIVE_PROJECT', cfg, NOW, { blockers: [], doneAt: '2026-11-01' }).level, 1, 'freed 51 days ago: counts from then');
  assert.equal(idleInfo({ ...old, last_activity_at: '2026-12-20T00:00:00Z' }, 'ACTIVE_PROJECT', cfg, NOW, { blockers: [], doneAt: '2026-11-01' }).level, 0, 'later activity wins');
});

const rows = [
  { org_id: '3', business_name: 'Cedar', state: 'CO', lifecycle_status: 'ACTIVE_PROJECT', at_risk: false },
  { org_id: '1', business_name: 'alpha', state: 'CA', lifecycle_status: 'CLOSED_WON', at_risk: true },
  { org_id: '2', business_name: 'Beta', state: 'CO', lifecycle_status: 'ACTIVE_PROJECT', at_risk: false },
  { org_id: '4', business_name: 'Delta', state: '', lifecycle_status: 'ONBOARDED', at_risk: false },
];
const columns = [
  { key: 'org_id', sortVal: (r) => Number(r.org_id) },
  { key: 'business_name' },
  { key: 'state' },
  { key: 'lifecycle_status', groupOrder: ['CLOSED_WON', 'ONBOARDED', 'ACTIVE_PROJECT'] },
  { key: 'at_risk', text: (r) => (r.at_risk ? 'Yes' : 'No') },
];

test('filter contains / equals / not / empty / not_empty', () => {
  const f = (filters) => applyListOps(rows, { filters }, columns).rows.map((r) => r.org_id);
  assert.deepEqual(f([{ col: 'state', op: 'equals', val: 'co' }]).sort(), ['2', '3']);
  assert.deepEqual(f([{ col: 'business_name', op: 'contains', val: 'ta' }]).sort(), ['2', '4']);
  assert.deepEqual(f([{ col: 'state', op: 'not', val: 'CO' }]).sort(), ['1', '4']);
  assert.deepEqual(f([{ col: 'state', op: 'empty' }]), ['4']);
  assert.deepEqual(f([{ col: 'at_risk', op: 'equals', val: 'yes' }]), ['1']);
  assert.deepEqual(f([{ col: 'state', op: 'not_empty' }, { col: 'state', op: 'equals', val: 'CO' }]).sort(), ['2', '3']);
});

test('churn preview CSV has only org, business, action and counts, and defuses formulas', () => {
  const csv = churnPlanCSV({ actions: [
    { kind: 'CONFIRM', org_id: '504380', business_name: 'Sanchez, Electric', action: 'ASK', projects: ['P1', 'P2'], kept_complete: 1 },
    { kind: 'TBC', org_id: '9', business_name: '=HYPERLINK("x")', action: 'NOTIFY' },
  ] });
  const lines = csv.split('\n');
  assert.equal(lines[0], 'Org ID,Business,Type,Action,Open returns,Complete returns kept');
  assert.equal(lines[1], '504380,"Sanchez, Electric",Canceled (needs confirmation),ASK,2,1');
  assert.ok(lines[2].startsWith("9,\"'=HYPERLINK"), lines[2]);
  assert.equal(churnPlanCSV({ actions: [] }).split('\n').length, 2);
});

test('sort is case-insensitive, numeric-aware, empties last, asc/desc', () => {
  const s = (sort) => applyListOps(rows, { sort }, columns).rows.map((r) => r.business_name);
  assert.deepEqual(s({ col: 'business_name', dir: 'asc' }), ['alpha', 'Beta', 'Cedar', 'Delta']);
  assert.deepEqual(s({ col: 'business_name', dir: 'desc' }), ['Delta', 'Cedar', 'Beta', 'alpha']);
  assert.deepEqual(applyListOps(rows, { sort: { col: 'state', dir: 'asc' } }, columns).rows.map((r) => r.org_id).slice(-1), ['4']);
  assert.deepEqual(applyListOps(rows, { sort: { col: 'org_id', dir: 'asc' } }, columns).rows.map((r) => r.org_id), ['1', '2', '3', '4']);
});

test('group respects groupOrder and keeps sort within groups', () => {
  const g = applyListOps(rows, { sort: { col: 'business_name', dir: 'asc' }, group: 'lifecycle_status' }, columns);
  assert.equal(g.grouped, true);
  assert.deepEqual(g.groups.map((x) => x.key), ['CLOSED_WON', 'ONBOARDED', 'ACTIVE_PROJECT']);
  assert.deepEqual(g.groups[2].rows.map((r) => r.business_name), ['Beta', 'Cedar']);
  assert.equal(g.count, 4);
  assert.deepEqual(g.flat.map((r) => r.org_id), ['1', '4', '2', '3']);
});

test('list ops are idempotent and do not mutate input', () => {
  const st = { filters: [{ col: 'state', op: 'equals', val: 'CO' }], sort: { col: 'business_name', dir: 'desc' }, group: null };
  const before = JSON.stringify(rows);
  const a = applyListOps(rows, st, columns);
  const b = applyListOps(a.rows, st, columns);
  assert.deepEqual(a.rows, b.rows);
  assert.equal(JSON.stringify(rows), before);
});

test('view state survives a hash round-trip (filters/sort/group/hide + drawer)', () => {
  const list = JSON.stringify({ filters: [{ col: 'state', op: 'equals', val: 'C&O = "x"' }], sort: { col: 'state', dir: 'desc' }, group: 'lifecycle_status', hidden: ['dba'] });
  const route = { view: 'pros', id: '', tab: '', savedView: 'risk', list, drawer: { kind: 'pro', id: '749297', tab: 'notes' } };
  const back = parse('#' + format(route));
  assert.equal(back.view, 'pros');
  assert.equal(back.savedView, 'risk');
  assert.deepEqual(JSON.parse(back.list), JSON.parse(list));
  assert.deepEqual(back.drawer, { kind: 'pro', id: '749297', tab: 'notes' });
  const page = parse('#' + format({ view: 'project', id: 'PRJ-1-2025-SCORP', tab: 'stages' }));
  assert.deepEqual([page.view, page.id, page.tab, page.drawer], ['project', 'PRJ-1-2025-SCORP', 'stages', null]);
  assert.equal(parse('').view, 'home');
  assert.equal(parse('#/pros?drawer=bogus:1').drawer, null);
});

test('sync bus: idle → saving → idle, and error keeps a retry', () => {
  assert.equal(store.getState().sync.phase, 'idle');
  store.syncStart('task');
  assert.equal(store.getState().sync.phase, 'saving');
  assert.equal(store.getState().sync.label, 'task');
  store.syncStart('note');
  store.syncDone();
  assert.equal(store.getState().sync.phase, 'saving', 'still saving while another call is in flight');
  store.syncDone();
  assert.equal(store.getState().sync.phase, 'idle');
  let retried = false;
  store.syncStart('stage');
  store.syncFail('stage', () => { retried = true; });
  assert.equal(store.getState().sync.phase, 'error');
  store.getState().sync.retry();
  assert.equal(retried, true);
});

test('mutate: optimistic change rolls back + toasts on failure, sticks on success', async () => {
  globalThis.window = {};
  let calls = 0;
  globalThis.fetch = async (url, init) => {
    calls++;
    const body = JSON.parse(init.body);
    const ok = body.action === 'good';
    return { json: async () => (ok ? { ok: true, data: { v: 2 } } : { ok: false, error: 'This pro was changed by someone else.', code: 'CONFLICT' }) };
  };
  store.setState({ flag: 1, toasts: [] });
  const opt = () => { const prev = store.getState().flag; store.setState({ flag: 99 }); return () => store.setState({ flag: prev }); };
  await assert.rejects(store.mutate({ label: 'x', what: 'x', action: 'bad', optimistic: opt }));
  assert.equal(store.getState().flag, 1, 'rolled back');
  assert.equal(store.getState().sync.phase, 'error');
  assert.match(store.getState().toasts[0].msg, /changed by someone else/);
  assert.equal(store.getState().toasts[0].action.label, 'Refresh');
  let applied = null;
  const data = await store.mutate({ label: 'y', action: 'good', optimistic: opt, apply: (d) => { applied = d; } });
  assert.equal(store.getState().flag, 99);
  assert.deepEqual(applied, { v: 2 });
  assert.equal(store.getState().sync.phase, 'idle');
  assert.equal(calls, 2);
});

test('a BUSY save is retried quietly and succeeds; one that stays busy surfaces after the retries', async () => {
  globalThis.window = {};
  store.BUSY_RETRY_MS.splice(0, store.BUSY_RETRY_MS.length, 1, 1, 1);
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    return { json: async () => (calls < 3 ? { ok: false, error: 'busy', code: 'BUSY' } : { ok: true, data: { saved: true } }) };
  };
  store.setState({ toasts: [] });
  const d = await store.mutate({ label: 'z', what: 'z', action: 'x' });
  assert.deepEqual(d, { saved: true });
  assert.equal(calls, 3);
  assert.equal(store.getState().toasts.length, 0, 'no error shown');
  calls = 0;
  globalThis.fetch = async () => { calls++; return { json: async () => ({ ok: false, error: 'busy', code: 'BUSY' }) }; };
  await assert.rejects(store.mutate({ label: 'z', what: 'z', action: 'x' }));
  assert.equal(calls, 4, '1 try + 3 retries');
});

test('two quick edits to one pro run in order, each with the latest row_version', async () => {
  let version = 5;
  const seen = [];
  globalThis.fetch = async (url, init) => {
    const { payload } = JSON.parse(init.body);
    seen.push(payload.row_version);
    await new Promise((r) => setTimeout(r, 20));
    if (payload.row_version !== version) return { json: async () => ({ ok: false, error: 'conflict', code: 'CONFLICT' }) };
    version++;
    return { json: async () => ({ ok: true, data: { pro: { org_id: '1', ...payload.patch, row_version: version }, tasks: [] } }) };
  };
  store.setState({ pros: [{ org_id: '1', vertical: 'A', state: 'CO', row_version: 5 }], details: { pro: {}, project: {} }, projects: [], myTasks: [] });
  const a = store.updatePro({ org_id: '1' }, { vertical: 'B' });
  const b = store.updatePro({ org_id: '1' }, { state: 'CA' });
  assert.equal(store.getState().pros[0].vertical, 'B', 'optimistic');
  await Promise.all([a, b]);
  assert.deepEqual(seen, [5, 6]);
  assert.deepEqual([store.getState().pros[0].vertical, store.getState().pros[0].state, store.getState().pros[0].row_version], ['B', 'CA', 7]);
});

test('a failed edit rolls back only its own fields and never lowers row_version', async () => {
  globalThis.fetch = async () => ({ json: async () => ({ ok: false, error: 'nope', code: 'VALIDATION' }) });
  store.setState({ pros: [{ org_id: '1', vertical: 'B', state: 'CA', row_version: 7 }], toasts: [] });
  await assert.rejects(store.updatePro({ org_id: '1' }, { vertical: 'X' }));
  const p = store.getState().pros[0];
  assert.deepEqual([p.vertical, p.state, p.row_version], ['B', 'CA', 7]);
});

test('waiting badge: only release-order tasks with an open earlier step', () => {
  const t = (id, o) => ({ task_id: id, status: 'NOT_STARTED', due_anchor: 'PROJECT_START', blocked_by: '', ...o });
  const all = [t('r'), t('p', { due_anchor: 'RELEASED', blocked_by: 'r' }), t('old', { blocked_by: 'r' })];
  assert.equal(isWaiting(all[1], all), true);
  assert.equal(isWaiting(all[2], all), false, 'ordinary dependencies keep the blocked badge');
  all[0].status = 'SKIPPED';
  assert.equal(isWaiting(all[1], all), false);
});

test('New pro form: submit only uses names it declares (a stray startWarn/yearWarn made Create pro do nothing, silently)', async () => {
  const fs = await import('node:fs');
  const src = fs.readFileSync(new URL('../src/client/lists.jsx', import.meta.url), 'utf8');
  const a = src.indexOf('export function NewProModal');
  const b = src.indexOf('export function NewProjectModal');
  assert.ok(a > 0 && b > a);
  const body = src.slice(a, b);
  for (const name of ['startWarn', 'yearWarn']) {
    if (new RegExp('\\b' + name + '\\b').test(body)) assert.ok(new RegExp('(const|let|var) ' + name + '\\b').test(body), name + ' is used in NewProModal but never declared');
  }
  assert.ok(/catch \(e\) \{[^}]*toast\('error'/s.test(body), 'a failure other than a server error must show a message');
});

let failed = 0;
for (const t of tests) {
  try { await t.fn(); console.log('  ✓ ' + t.name); } catch (e) { failed++; console.log('  ✗ ' + t.name + '\n    ' + String(e.stack || e).split('\n').slice(0, 5).join('\n    ')); }
}
console.log(`\n${tests.length - failed}/${tests.length} client tests passed`);
process.exit(failed ? 1 : 0);

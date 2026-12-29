/**
 * Server test suite — runs the real src/server/*.js under Node against the
 * in-memory Apps Script fakes. `npm test`.
 */
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createGas } from './gas-fake.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ADMIN = 'morgan.admin@housecallpro.com';
const ADV_A = 'ashley.advisor@housecallpro.com';
const ADV_B = 'tara.advisor@housecallpro.com';
const OS = 'cherrie.groves@housecallpro.com';
const PREP = 'jordan.preparer@housecallpro.com';
const PEER = 'casey.peer@housecallpro.com';
const BK = 'devon.bk@housecallpro.com';

const YR = new Date().getFullYear();
const asUser = (gas, email, fn) => { gas.setUser(email); try { return fn(); } finally { gas.setUser(ADMIN); } };
const tests = [];
const test = (name, fn) => tests.push({ name, fn });

/** Fresh app: setup() as admin + a roster. */
function fresh() {
  const gas = createGas({ user: ADMIN });
  gas.ctx.setup();
  const idSheet = gas.spreadsheet().getSheetByName('Identity');
  const header = idSheet.data[0];
  const add = (name, email, roles, extra = {}) => {
    const row = header.map(h => ({ name, email, active: 'TRUE', roles, accepting_new: 'TRUE', color: '', ...extra })[h] ?? '');
    idSheet.data.push(row);
  };
  add('Ashley Advisor', ADV_A, 'ADVISOR,PREPARER');
  add('Tara Advisor', ADV_B, 'ADVISOR');
  add('Cherrie Groves', OS, 'OS');
  add('Jordan Preparer', PREP, 'PREPARER');
  add('Casey Peer', PEER, 'PEER_REVIEWER');
  add('Devon Bk', BK, 'BK_LEAD');
  gas.ctx.Db.clearCache();
  return gas;
}

function sfdcSheet(gas, rows) {
  const header = ['Account Name', 'Case Owner', 'Org ID', 'Case Number', 'Service Time (Days)', 'Sub-Status Notes', 'Created Date', 'Case Record Type', 'Date/Time Closed'];
  const id = gas.addSpreadsheet('SFDC feed', [{ name: 'Report', data: [header, ...rows] }]);
  gas.call('saveSettings', { settings: { sfdc_sheet_id: id } });
  return id;
}

/* ------------------------------------------------------------------ */

test('setup creates every tab, seeds templates, installs triggers, adds admin', () => {
  const gas = fresh();
  const ss = gas.spreadsheet();
  for (const t of ['Pros', 'Projects', 'Tasks', 'TaskTemplates', 'TemplateVersions', 'AuditLog', 'Notes', 'TimeEntries',
    'ProjectStageHistory', 'OutstandingItems', 'Identity', 'SfdcIntakeQueue', 'IntakeAnswers']) {
    assert.ok(ss.getSheetByName(t), 'missing tab ' + t);
  }
  assert.equal(ss.getSheetByName('Sheet1'), null);
  const tpl = gas.call('getTemplates', { scope: 'PROJECT' });
  assert.equal(tpl.templates.length, 25);
  assert.equal(tpl.versions[0].version, 1);
  assert.deepEqual(gas.state.triggers.sort(), ['churnTrigger', 'dailyExportTrigger', 'digestTrigger', 'feedbackEmailTrigger', 'sfdcSyncTrigger', 'timerAutoStopTrigger']);
  // re-running is idempotent
  gas.ctx.setup();
  assert.equal(gas.call('getTemplates', { scope: 'PROJECT' }).templates.length, 25);
  assert.equal(gas.state.triggers.length, 6);
});

test('non-roster user is refused with a readable message', () => {
  const gas = fresh();
  const res = gas.raw('bootstrap', {}, 'stranger@housecallpro.com');
  assert.equal(res.ok, false);
  assert.equal(res.code, 'NO_ACCESS');
  assert.match(res.error, /not on the Tax Manager team roster/);
  const html = (gas.setUser('stranger@housecallpro.com'), gas.ctx.doGet({}).getContent());
  const b64 = html.match(/var b = "([A-Za-z0-9_=-]+)"/)[1];
  assert.equal(JSON.parse(Buffer.from(b64, 'base64').toString('utf8')).code, 'NO_ACCESS');
});

test('doGet inlines the boot payload safely', () => {
  const gas = fresh();
  gas.call('createPro', { fields: { org_id: '1', business_name: 'Evil </script><script>alert(1)</script> LLC' } });
  const html = gas.ctx.doGet({}).getContent();
  assert.ok(!html.includes('</script><script>alert'), 'payload must not break out of the script tag');
  const b64 = html.match(/var b = "([A-Za-z0-9_=-]+)"/)[1];
  const boot = JSON.parse(Buffer.from(b64, 'base64').toString('utf8'));
  assert.equal(boot.ok, true);
  assert.equal(boot.data.pros[0].business_name, 'Evil </script><script>alert(1)</script> LLC');
});

test('case owner resolver: first.last, drops middle names, blank when not on roster', () => {
  const gas = fresh();
  const I = gas.ctx.Identity;
  assert.equal(I.emailFromName('Angel Julia Marcos'), 'angel.marcos@housecallpro.com');
  assert.equal(I.emailFromName('Cherrie Groves'), 'cherrie.groves@housecallpro.com');
  assert.equal(I.resolveCaseOwner('Cherrie Groves'), OS);
  assert.equal(I.resolveCaseOwner('Angel Julia Marcos'), '');
  assert.equal(I.resolveCaseOwner('Cher'), '');
});

test('SFDC sync: creates pros per new Org ID, dedups, filters record type, seeds notes, flags unknown OS', () => {
  const gas = fresh();
  sfdcSheet(gas, [
    ['Cedar Creek Plumbing', 'Cherrie Groves', '322284', '2258751', 1.01, 'Pre-intro email sent', `${YR}-01-08`, 'Tax Onboarding', ''],
    ['Atrium Air', 'Angel Julia Marcos', '485748', '2256937', 1.87, '', `${YR}-02-11`, 'Tax Onboarding', ''],
    ['Some Payroll Co', 'Cherrie Groves', '999001', '2250000', 2, '', `${YR}-02-11`, 'Payroll Onboarding', ''],
    ['Cedar Creek Plumbing (dup)', 'Cherrie Groves', '322284', '2258752', 1, '', `${YR}-01-08`, 'Tax Onboarding', ''],
  ]);
  const s1 = gas.call('runSfdcSync', {});
  assert.equal(s1.created, 2);
  assert.equal(s1.skipped_type, 1);
  assert.equal(s1.existing, 1);
  assert.equal(s1.flagged_os, 1);
  const boot = gas.call('bootstrap', {});
  const cedar = boot.pros.find(p => p.org_id === '322284');
  assert.equal(cedar.assigned_os_email, OS);
  assert.equal(cedar.lifecycle_status, 'CLOSED_WON');
  assert.ok(cedar.assigned_advisor_email, 'load balancer assigned an advisor');
  const atrium = boot.pros.find(p => p.org_id === '485748');
  assert.ok(!atrium.assigned_os_email);
  assert.equal(atrium.needs_os_assignment, true);
  assert.equal(boot.inbox.length, 2);
  const detail = gas.call('getProDetail', { org_id: '322284' });
  assert.equal(detail.notes[0].body, 'Pre-intro email sent');
  assert.equal(detail.notes[0].author_email, 'salesforce');
  // second run is a no-op
  const s2 = gas.call('runSfdcSync', {});
  assert.equal(s2.created, 0);
  assert.equal(s2.existing, 3);
});

test('load balancer: fewest active pros, round-robin tiebreak, archived excluded', () => {
  const gas = fresh();
  const a = gas.call('createPro', { fields: { org_id: '10', business_name: 'A' } });
  const b = gas.call('createPro', { fields: { org_id: '11', business_name: 'B' } });
  assert.notEqual(a.assigned_advisor_email, b.assigned_advisor_email, 'ties alternate');
  const c = gas.call('createPro', { fields: { org_id: '12', business_name: 'C' } });
  assert.equal(c.assigned_advisor_email, a.assigned_advisor_email, 'round-robin: least-recently-assigned wins');
  // Archive two of one advisor's pros → they become least loaded
  gas.call('archivePro', { org_id: '10', reason: 'test' });
  gas.call('archivePro', { org_id: '12', reason: 'test' });
  const d = gas.call('createPro', { fields: { org_id: '13', business_name: 'D' } });
  assert.equal(d.assigned_advisor_email, a.assigned_advisor_email);
  // Not accepting → skipped
  const idSheet = gas.spreadsheet().getSheetByName('Identity');
  const h = idSheet.data[0];
  const row = idSheet.data.find(r => r[h.indexOf('email')] === a.assigned_advisor_email);
  row[h.indexOf('accepting_new')] = 'FALSE';
  gas.ctx.Db.clearCache();
  const e = gas.call('createPro', { fields: { org_id: '14', business_name: 'E' } });
  assert.notEqual(e.assigned_advisor_email, a.assigned_advisor_email);
});

test('claim from inbox: lifecycle → onboarding scheduled, pro tasks materialized with role assignees + due dates', () => {
  const gas = fresh();
  sfdcSheet(gas, [['Cedar Creek Plumbing', 'Cherrie Groves', '322284', '2258751', 1, '', `${YR}-01-08`, 'Tax Onboarding', '']]);
  gas.call('runSfdcSync', {});
  const res = gas.call('claimInbox', { id: '2258751' }, OS);
  assert.equal(res.pro.lifecycle_status, 'ONBOARDING_SCHEDULED');
  assert.equal(res.tasks.length, 10);
  const drive = res.tasks.find(t => t.title === 'Provision Drive folder');
  assert.equal(drive.assignee_email, OS);
  assert.match(drive.due_date, /^\d{4}-\d{2}-\d{2}$/);
  const bk = res.tasks.find(t => t.title === 'Confirm books status with BK lead');
  assert.equal(bk.assignee_email, '');
  assert.equal(bk.assignee_role, 'BK_LEAD');
  // filling BK lead later assigns the open role task
  const upd = gas.call('updatePro', { org_id: '322284', patch: { bk_lead_email: BK } });
  assert.ok(upd.tasks.some(t => t.task_id === bk.task_id && t.assignee_email === BK));
  // cannot claim twice
  assert.throws(() => gas.call('claimInbox', { id: '2258751' }), /Already claimed/);
  assert.equal(gas.call('bootstrap', {}).inbox.length, 0);
});

test('filing tasks date themselves from the deadline (7, 6, 5 days before), stay undated when late, follow edits, keep hand dates', () => {
  const gas = fresh();
  gas.call('createPro', { fields: { org_id: '8501', business_name: 'Auto Filing Co', assigned_advisor_email: ADV_A } });
  const p = gas.call('createProject', { fields: { org_id: '8501', filing_type: 'S_CORP', tax_year: YR } }).project; // deadline Mar 15 of next year
  const dates = (id) => ['E-file return', 'Confirm IRS acceptance', 'Deliver signed copies to Drive folder'].map(n => gas.ctx.Db.where('Tasks', t => t.entity_id === id && t.title === n)[0]);
  const ymd = (d) => d.toISOString().slice(0, 10);
  const minus = (iso, n) => ymd(new Date(Date.parse(iso + 'T00:00:00Z') - n * 864e5));
  assert.deepEqual(dates(p.project_id).map(t => t.due_date), [minus(p.filing_deadline, 7), minus(p.filing_deadline, 6), minus(p.filing_deadline, 5)]);
  // a hand-typed date on one task detaches it from the rule
  const mine = dates(p.project_id)[1];
  gas.call('updateTask', { task_id: mine.task_id, patch: { due_date: '2030-01-01' } });
  // deadline edit moves the others, not the hand-dated one
  let cur = gas.ctx.Db.get('Projects', p.project_id);
  const newDl = (YR + 2) + '-03-15';
  gas.call('updateProject', { project_id: p.project_id, patch: { filing_deadline: newDl }, row_version: cur.row_version });
  const after = dates(p.project_id);
  assert.equal(after[0].due_date, minus(newDl, 7));
  assert.equal(after[1].due_date, '2030-01-01', 'hand-typed date kept');
  // deadline already past: the filing tasks go undated
  cur = gas.ctx.Db.get('Projects', p.project_id);
  gas.call('updateProject', { project_id: p.project_id, patch: { filing_deadline: (YR - 3) + '-03-15', project_start_date: YR + '-02-01' }, row_version: cur.row_version });
  assert.ok(!dates(p.project_id)[0].due_date, 'deadline in the past: undated');
  // typing a real e-file date wins
  cur = gas.ctx.Db.get('Projects', p.project_id);
  gas.call('updateProject', { project_id: p.project_id, patch: { efile_date: YR + '-04-01' }, row_version: cur.row_version });
  assert.equal(dates(p.project_id)[0].due_date, YR + '-04-01');
  assert.equal(dates(p.project_id)[2].due_date, YR + '-04-03');
});

test('filing dates card: dates blank filing tasks for 2026+, lists older years, never touches them, undo clears', () => {
  const gas = fresh();
  gas.call('createPro', { fields: { org_id: '8502', business_name: 'Blank Co', assigned_advisor_email: ADV_A } });
  const cur = gas.call('createProject', { fields: { org_id: '8502', filing_type: 'F1040', tax_year: YR } }).project;
  const old = gas.call('createProject', { fields: { org_id: '8502', filing_type: 'F1040', tax_year: 2024 } }).project;
  const ef = (p) => gas.ctx.Db.where('Tasks', t => t.entity_id === p.project_id && t.title === 'E-file return')[0];
  // pretend they were created before the rule: blank them
  [cur, old].forEach(p => gas.ctx.Db.where('Tasks', t => t.entity_id === p.project_id && t.due_anchor === 'EFILE_DATE').forEach(t => gas.ctx.Db.update('Tasks', t.task_id, { due_date: '' })));
  const pv = gas.call('filingDatesPreview', {});
  assert.equal(pv.totals.projects, 1);
  assert.equal(pv.totals.tasks, 3);
  assert.equal(pv.totals.manual_projects, 1);
  assert.equal(ef(cur).due_date, '', 'preview wrote nothing');
  const run = gas.call('filingDatesApply', {});
  assert.equal(run.tasks, 3);
  assert.notEqual(ef(cur).due_date, '');
  assert.ok(!ef(old).due_date, 'older year untouched');
  assert.equal(gas.call('filingDatesPreview', {}).totals.projects, 0, 'second run is a no-op');
  assert.equal(gas.call('filingDatesUndo', {}).tasks, 3);
  assert.equal(ef(cur).due_date, '');
});

test('a project started after its usual deadline gets deadline = start + 60; early tasks dated, extension and filing tasks undated until a date is typed', () => {
  const gas = fresh();
  gas.call('createPro', { fields: { org_id: '8503', business_name: 'Late Co', assigned_advisor_email: ADV_A } });
  const start = (YR + 1) + '-06-01'; // the usual deadline for tax year YR is (YR+1)-03-15, before this start
  const res = gas.call('createProject', { fields: { org_id: '8503', filing_type: 'S_CORP', tax_year: YR, project_start_date: start } });
  assert.equal(res.project.filing_deadline, (YR + 1) + '-07-31', 'start + 60 days');
  const t = (title) => res.tasks.find(x => x.title === title);
  assert.equal(t('Review status of INHA books').due_date, start, 'early tasks dated from the start');
  assert.ok(!t('File extension').due_date && !t('E-file return').due_date, 'deadline-driven tasks undated');
  const cur = gas.ctx.Db.get('Projects', res.project.project_id);
  gas.call('updateProject', { project_id: res.project.project_id, patch: { project_start_date: (YR + 1) + '-06-10' }, row_version: cur.row_version });
  assert.ok(!gas.ctx.Db.get('Tasks', t('E-file return').task_id).due_date, 'a start edit does not date them');
  const cur2 = gas.ctx.Db.get('Projects', res.project.project_id);
  gas.call('updateProject', { project_id: res.project.project_id, patch: { efile_date: (YR + 1) + '-07-20' }, row_version: cur2.row_version });
  assert.equal(gas.ctx.Db.get('Tasks', t('E-file return').task_id).due_date, (YR + 1) + '-07-20', 'typing an e-file date dates them');
});

test('project create: id, deadline, stage history, lifecycle bump, template tasks with subtasks/blocked-by/checklist', () => {
  const gas = fresh();
  gas.call('createPro', { fields: { org_id: '749297', business_name: 'Hundred Year Plumbing', lifecycle_status: 'ONBOARDED', bk_lead_email: BK } });
  const res = gas.call('createProject', { fields: { org_id: '749297', filing_type: 'S_CORP', tax_year: 2025, tax_preparer_email: PREP, project_start_date: '2026-01-05' } });
  const p = res.project;
  assert.equal(p.project_id, 'PRJ-749297-2025-SCORP');
  assert.equal(p.filing_deadline, '2026-03-15');
  assert.equal(res.pro.lifecycle_status, 'ACTIVE_PROJECT');
  assert.equal(res.tasks.length, 25);
  const parent = res.tasks.find(t => t.title === 'Complete Income/Deduction Info');
  const subs = res.tasks.filter(t => t.parent_task_id === parent.task_id);
  assert.equal(subs.length, 3);
  const file = res.tasks.find(t => t.title === 'File extension');
  const det = res.tasks.find(t => t.title === 'Determine if extension is needed');
  assert.equal(file.blocked_by, det.task_id);
  assert.equal(file.due_date, '2026-03-01', 'FILING_DEADLINE -14');
  const peer = res.tasks.find(t => t.title === 'Peer Review Verification');
  assert.equal(peer.checklist.length, 10);
  assert.equal(peer.assignee_email, '');
  const efile = res.tasks.find(t => t.title === 'E-file return');
  assert.ok(!efile.due_date, 'no e-file date and the deadline has passed: left undated');
  assert.equal(res.tasks.find(t => t.title === 'Review status of INHA books').assignee_email, BK);
  // second project same year/type gets suffixed id
  const again = gas.call('createProject', { fields: { org_id: '749297', filing_type: 'S_CORP', tax_year: 2025 } });
  assert.equal(again.project.project_id, 'PRJ-749297-2025-SCORP-2');
  const detail = gas.call('getProjectDetail', { project_id: p.project_id });
  assert.equal(detail.history.length, 1);
  assert.equal(detail.history[0].to_stage, 'IN_QUEUE');
  // setting e-file date re-anchors filing tasks; assigning peer fills role
  const up = gas.call('updateProject', { project_id: p.project_id, patch: { efile_date: '2026-03-01', peer_reviewer_email: PEER }, row_version: p.row_version });
  const efile2 = up.tasks.find(t => t.task_id === efile.task_id);
  assert.equal(efile2.due_date, '2026-03-01');
  assert.ok(up.tasks.some(t => t.task_id === peer.task_id && t.assignee_email === PEER));
});

test('task cascade: parent done → children done; last child done → parent done; reopen child → parent reopens', () => {
  const gas = fresh();
  gas.call('createPro', { fields: { org_id: '1', business_name: 'X' } });
  const { tasks } = gas.call('createProject', { fields: { org_id: '1', filing_type: 'F1040_SCHC', tax_year: 2025 } });
  const parent = tasks.find(t => t.title === 'Complete Income/Deduction Info');
  const subs = tasks.filter(t => t.parent_task_id === parent.task_id);
  let r = gas.call('setTaskStatus', { task_id: parent.task_id, status: 'DONE' });
  assert.equal(r.tasks.length, 4);
  assert.ok(r.tasks.every(t => t.status === 'DONE'));
  r = gas.call('setTaskStatus', { task_id: subs[0].task_id, status: 'IN_PROGRESS' });
  assert.equal(r.tasks.find(t => t.task_id === parent.task_id).status, 'IN_PROGRESS');
  r = gas.call('setTaskStatus', { task_id: subs[0].task_id, status: 'DONE' });
  assert.equal(r.tasks.find(t => t.task_id === parent.task_id).status, 'DONE');
  assert.ok(r.tasks.find(t => t.task_id === parent.task_id).completed_by);
});

test('optimistic concurrency: stale row_version is rejected with CONFLICT', () => {
  const gas = fresh();
  const pro = gas.call('createPro', { fields: { org_id: '5', business_name: 'Five' } });
  const a = gas.call('updatePro', { org_id: '5', patch: { vertical: 'HVAC' }, row_version: pro.row_version });
  assert.equal(a.pro.row_version, pro.row_version + 1);
  const res = gas.raw('updatePro', { org_id: '5', patch: { vertical: 'Plumbing' }, row_version: pro.row_version });
  assert.equal(res.ok, false);
  assert.equal(res.code, 'CONFLICT');
  const audit = gas.call('getProDetail', { org_id: '5' }).audit;
  assert.ok(audit.some(x => x.field === 'vertical' && x.to_value === 'HVAC'));
});

test('stage transitions: history with days in prev stage, blocked needs reason, leaving blocked clears it', () => {
  const gas = fresh();
  gas.call('createPro', { fields: { org_id: '2', business_name: 'Two' } });
  let p = gas.call('createProject', { fields: { org_id: '2', filing_type: 'PARTNERSHIP', tax_year: 2025 } }).project;
  assert.throws(() => gas.call('updateProject', { project_id: p.project_id, patch: { pipeline_status: 'BLOCKED' } }), /blocker reason/);
  p = gas.call('updateProject', { project_id: p.project_id, patch: { pipeline_status: 'BLOCKED', blocker_reason: 'Waiting on CPA' } }).project;
  assert.equal(p.blocker_reason, 'Waiting on CPA');
  p = gas.call('updateProject', { project_id: p.project_id, patch: { pipeline_status: 'PREP' } }).project;
  assert.equal(p.blocker_reason, '');
  const h = gas.call('getProjectDetail', { project_id: p.project_id }).history;
  assert.deepEqual(h.map(x => x.to_stage), ['IN_QUEUE', 'BLOCKED', 'PREP']);
  assert.equal(h[1].from_stage, 'IN_QUEUE');
  assert.equal(typeof h[1].days_in_prev_stage, 'number');
  assert.equal(h[0].days_in_prev_stage, null);
  assert.throws(() => gas.call('updateProject', { project_id: p.project_id, patch: { pipeline_status: 'NOPE' } }), /not a valid/);
});

test('timer: one per user, conflict prompt, force switch, auto-stop after max hours', () => {
  const gas = fresh();
  gas.call('createPro', { fields: { org_id: '3', business_name: 'Three' } });
  const p1 = gas.call('createProject', { fields: { org_id: '3', filing_type: 'S_CORP', tax_year: 2024 } }).project;
  const p2 = gas.call('createProject', { fields: { org_id: '3', filing_type: 'S_CORP', tax_year: 2025 } }).project;
  const s1 = gas.call('startTimer', { project_id: p1.project_id }, PREP);
  assert.ok(s1.entry.entry_id);
  const again = gas.call('startTimer', { project_id: p1.project_id }, PREP);
  assert.equal(again.entry.entry_id, s1.entry.entry_id, 'same project → same running timer');
  const c = gas.call('startTimer', { project_id: p2.project_id }, PREP);
  assert.ok(c.conflict);
  assert.match(c.conflict.label, /Three · TY2024/);
  // someone else can time the same project concurrently
  assert.ok(gas.call('startTimer', { project_id: p2.project_id }, ADV_A).entry);
  const f = gas.call('startTimer', { project_id: p2.project_id, force: true }, PREP);
  assert.equal(f.stopped.entry_id, s1.entry.entry_id);
  assert.ok(f.stopped.stopped_at);
  assert.throws(() => gas.call('stopTimer', { entry_id: f.entry.entry_id }, ADV_A), /someone else/);
  // forgot to stop: make it 9h old then run the hourly trigger
  const sh = gas.spreadsheet().getSheetByName('TimeEntries');
  const hdr = sh.data[0];
  const row = sh.data.find(r => r[hdr.indexOf('entry_id')] === f.entry.entry_id);
  row[hdr.indexOf('started_at')] = new Date(Date.now() - 9 * 3600e3).toISOString();
  gas.ctx.Db.clearCache();
  gas.ctx.timerAutoStopTrigger();
  const t = gas.call('getProjectDetail', { project_id: p2.project_id }).time.find(x => x.entry_id === f.entry.entry_id);
  assert.equal(t.auto_stopped, true);
  assert.equal(t.duration_min, 480);
  assert.equal(gas.call('bootstrap', {}, PREP).timer, null);
});

test('notes: append thread, only author can edit/delete', () => {
  const gas = fresh();
  gas.call('createPro', { fields: { org_id: '4', business_name: 'Four' } });
  const n = gas.call('addNote', { entity_type: 'PRO', entity_id: '4', body: 'IAC scheduled' }, OS);
  assert.throws(() => gas.call('editNote', { note_id: n.note_id, body: 'x' }, ADV_A), /your own notes/);
  const e = gas.call('editNote', { note_id: n.note_id, body: 'IAC scheduled 5/12' }, OS);
  assert.ok(e.edited_at);
  gas.call('addNote', { entity_type: 'PRO', entity_id: '4', body: 'Second' }, ADV_A);
  const notes = gas.call('getProDetail', { org_id: '4' }).notes;
  assert.deepEqual(notes.map(x => x.body), ['IAC scheduled 5/12', 'Second']);
  gas.call('deleteNote', { note_id: n.note_id }, OS);
  assert.equal(gas.call('getProDetail', { org_id: '4' }).notes.length, 1);
});

test('outstanding items: add, resolve, delete', () => {
  const gas = fresh();
  gas.call('createPro', { fields: { org_id: '6', business_name: 'Six' } });
  const p = gas.call('createProject', { fields: { org_id: '6', filing_type: 'C_CORP', tax_year: 2025 } }).project;
  const i = gas.call('addOutstanding', { project_id: p.project_id, item: '1099-NEC summary', owner_email: OS, due_date: '2026-10-01' });
  gas.call('resolveOutstanding', { item_id: i.item_id, resolved: true });
  assert.equal(gas.call('getProjectDetail', { project_id: p.project_id }).outstanding[0].resolved, true);
  gas.call('deleteOutstanding', { item_id: i.item_id });
  assert.equal(gas.call('getProjectDetail', { project_id: p.project_id }).outstanding.length, 0);
});

test('my tasks + progress in bootstrap', () => {
  const gas = fresh();
  gas.call('createPro', { fields: { org_id: '7', business_name: 'Seven', assigned_advisor_email: ADV_A } });
  const { tasks, project } = gas.call('createProject', { fields: { org_id: '7', filing_type: 'S_CORP', tax_year: 2025, tax_preparer_email: PREP } });
  const mine = tasks.filter(t => t.assignee_email === PREP);
  gas.call('setTaskStatus', { task_id: mine[0].task_id, status: 'DONE' }, PREP);
  gas.ctx.Db.update('Projects', project.project_id, { pipeline_status: 'QA' }, null, { system: true });
  const boot = gas.call('bootstrap', {}, PREP);
  assert.equal(boot.myTasks.length, mine.filter(t => !gas.ctx.Release.notYet(gas.ctx.Db.get('Tasks', t.task_id), gas.ctx.Db.get('Projects', project.project_id))).length, 'later dated steps wait until near or reached');
  assert.ok(boot.myTasks.length > 0 && boot.myTasks.length < mine.length);
  assert.ok(boot.myTasks.every(t => t.biz === 'Seven' && t.project_id === project.project_id));
  const proj = boot.projects.find(p => p.project_id === project.project_id);
  assert.equal(proj.progress, Math.round(100 / 25));
  assert.equal(proj.business_name, 'Seven');
  assert.equal(boot.pros.find(p => p.org_id === '7').projects, 1);
  const apply = boot.myTasks.find(t => t.title === 'Apply peer-review changes');
  assert.equal(apply.blocked_count, 1);
});

test('permissions: templates + settings are admin-only', () => {
  const gas = fresh();
  const r = gas.raw('saveTemplate', { template: { scope: 'PRO', title: 'x', section: 'ADVISORY_WORK' } }, OS);
  assert.equal(r.code, 'FORBIDDEN');
  const t = gas.call('saveTemplate', { template: { scope: 'PRO', title: 'Quarterly check-in', section: 'ADVISORY_WORK', default_role: 'ADVISOR', due_anchor: 'CLAIMED_AT', offset_days: 90 } });
  assert.ok(t.template_id);
  const v = gas.call('publishTemplates', { scope: 'PRO', note: 'add check-in' });
  assert.equal(v.version, 2);
  assert.equal(v.versions.length, 2);
});

test('prefs are per user even though the app runs as the deployer', () => {
  const gas = fresh();
  gas.call('savePrefs', { prefs: { density: 'compact', dark: true } }, OS);
  assert.equal(gas.call('bootstrap', {}, OS).prefs.density, 'compact');
  assert.equal(gas.call('bootstrap', {}, ADV_A).prefs.density, 'cozy');
});

/* ---------------- workbook extraction ---------------- */

function filledWorkbook() {
  const tabs = JSON.parse(fs.readFileSync(path.join(HERE, 'fixtures', 'workbook-template.json'), 'utf8'));
  const set = (tab, a1, v) => {
    const t = tabs.find(x => x.name === tab);
    const m = a1.match(/^([A-Z]+)(\d+)$/);
    const c = m[1].split('').reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0) - 1;
    const r = Number(m[2]) - 1;
    while (t.values.length <= r) t.values.push([]);
    t.values[r][c] = v;
  };
  const G = 'General Information';
  set(G, 'C8', '322284'); set(G, 'E8', 'Cedar Creek Plumbing'); set(G, 'H9', 'S - Corp'); set(G, 'I9', '2024');
  set(G, 'J9', 2019); set(G, 'K9', 'Plumbing'); set(G, 'C9', '1/1/2025'); set(G, 'E9', 'Cedar Creek Plumbing & Rooter');
  set(G, 'K11', 'OR'); set(G, 'K14', 'Pacific');
  set(G, 'C11', 'Shane Kessler'); set(G, 'C13', 'shane@cedarcreek.com'); set(G, 'C14', 0.6);
  set(G, 'F11', 'Dana Kessler'); set(G, 'F14', '40%');
  set(G, 'C16', 'Yes'); set(G, 'F16', 'Self-managed in QBO'); set(G, 'C17', 'Devon Bk'); set(G, 'F17', 'Gusto');
  set(G, 'C18', 'Owner prefers email');
  set(G, 'F22', 'Yes — OR + WA'); set(G, 'G22', 'service revenue'); set(G, 'F23', '2 W-2, 5 1099');
  set('SCorp  CCorp  Partnerships', 'F4', 'Yes — 2020');
  set('Sole Prop', 'F4', 'Yes');
  return tabs;
}

test('workbook extraction keys off labels (template layout)', () => {
  const gas = fresh();
  const roster = gas.ctx.Identity.roster();
  const out = gas.ctx.Intake.extract(filledWorkbook(), { roster });
  const f = Object.fromEntries(out.rows.filter(r => r.kind === 'field').map(r => [r.field, r.value]));
  assert.equal(f.org_id, '322284');
  assert.equal(f.business_name, 'Cedar Creek Plumbing');
  assert.equal(f.dba, 'Cedar Creek Plumbing & Rooter');
  assert.equal(f.entity_type, 'S_CORP');
  assert.equal(f.last_filing_year, 2024);
  assert.equal(f.year_started, 2019);
  assert.equal(f.vertical, 'Plumbing');
  assert.equal(f.state, 'OR');
  assert.equal(f.time_zone, 'America/Los_Angeles');
  assert.equal(f.scope_start_date, '2025-01-01');
  assert.equal(f.books_with_hcp, true);
  assert.equal(f.bk_lead_email, BK);
  assert.equal(f.payroll_servicer, 'Gusto');
  const owners = out.rows.filter(r => r.kind === 'owner');
  assert.equal(owners.length, 2);
  assert.equal(owners[0].value.pct, 60);
  assert.equal(owners[0].value.email, 'shane@cedarcreek.com');
  assert.equal(out.warnings.length, 0, out.warnings.join('; '));
  assert.equal(out.entityTab, 'Entity');
  const answers = out.rows.filter(r => r.kind === 'answer');
  assert.ok(answers.some(a => a.branch === 'GENERAL' && a.value === 'Yes — OR + WA' && a.notes === 'service revenue'));
  assert.ok(answers.some(a => a.branch === 'ENTITY' && a.value === 'Yes — 2020'));
  assert.ok(!answers.some(a => a.branch === 'SCHED_C'), 'sole prop tab not read for an S-Corp');
  assert.ok(out.rows.some(r => r.kind === 'note' && r.value === 'Owner prefers email'));
});

test('workbook extraction survives inserted rows / moved labels', () => {
  const gas = fresh();
  const tabs = filledWorkbook();
  const g = tabs[0];
  g.values.splice(6, 0, ['', 'An inserted row the rep added']);
  g.values.splice(19, 0, []);
  g.merges = g.merges.map(m => [m[0] >= 19 ? m[0] + 2 : m[0] >= 6 ? m[0] + 1 : m[0], m[1], m[2], m[3]]);
  const out = gas.ctx.Intake.extract(tabs, { roster: gas.ctx.Identity.roster() });
  const f = Object.fromEntries(out.rows.filter(r => r.kind === 'field').map(r => [r.field, r.value]));
  assert.equal(f.business_name, 'Cedar Creek Plumbing');
  assert.equal(f.entity_type, 'S_CORP');
  assert.equal(f.payroll_servicer, 'Gusto');
  assert.ok(out.rows.some(r => r.kind === 'answer' && r.value === '2 W-2, 5 1099'));
});

test('workbook warnings: owner % and entity mismatch; apply writes pro, answers (is_current), notes', () => {
  const gas = fresh();
  const tabs = filledWorkbook();
  tabs[0].values[13][5] = '30%';
  gas.call('createPro', { fields: { org_id: '322284', business_name: 'Cedar', entity_type: 'SOLE_PROP_SCHED_C' } });
  const out = gas.ctx.Intake.extract(tabs, { roster: gas.ctx.Identity.roster(), entityType: 'SOLE_PROP_SCHED_C' });
  assert.ok(out.warnings.some(w => /sums to 90/.test(w)));
  assert.ok(out.warnings.some(w => /Workbook says S-Corp/.test(w)));
  const res = gas.call('applyWorkbook', { org_id: '322284', rows: out.rows, filename: 'Tax Notes.xlsx' });
  assert.equal(res.pro.entity_type, 'S_CORP');
  assert.equal(res.pro.owner1_name, 'Shane Kessler');
  assert.equal(res.pro.owner2_pct, 30);
  assert.equal(res.pro.bk_lead_email, BK);
  // re-apply with a changed answer keeps history
  const again = out.rows.map(r => r.value === 'Yes — OR + WA' ? { ...r, value: 'Yes — OR only' } : r);
  gas.call('applyWorkbook', { org_id: '322284', rows: again });
  const all = gas.ctx.Db.list('IntakeAnswers').filter(a => a.question.startsWith('Did you do work'));
  assert.equal(all.length, 2);
  assert.equal(all.filter(a => a.is_current).length, 1);
  assert.equal(all.find(a => a.is_current).answer, 'Yes — OR only');
  assert.ok(gas.call('getProDetail', { org_id: '322284' }).notes.some(n => /Owner prefers email/.test(n.body)));
});

/* ---------------- migration ---------------- */

test('Asana CSV import: pros then projects, enum/people matching, tasks pre-completed by stage', () => {
  const gas = fresh();
  const pros = [
    'Name,Org ID,Entity Type,State,Advisor,OS,Section/Column,At Risk,Notes',
    '"Apex Tree, and Crane",405783,Partnership,co,Tara Advisor,cherrie.groves@housecallpro.com,Active project,No,"Long-time pro"',
    'Davis Plumbing,442827,Sole Prop,CO,Ashley Advisor,,Onboarded,yes,',
    'No id row,,S-Corp,CO,,,,,',
  ].join('\n');
  const prev = gas.call('importPreview', { kind: 'pros', csv: pros });
  assert.equal(prev.creates, 2);
  assert.equal(prev.error_count, 1);
  const res = gas.call('importApply', { kind: 'pros', csv: pros });
  assert.equal(res.created, 2);
  const apex = gas.call('getProDetail', { org_id: '405783' }).pro;
  assert.equal(apex.business_name, 'Apex Tree, and Crane');
  assert.equal(apex.entity_type, 'PARTNERSHIP');
  assert.equal(apex.state, 'CO');
  assert.equal(apex.assigned_advisor_email, ADV_B);
  assert.equal(apex.assigned_os_email, OS);
  assert.equal(apex.lifecycle_status, 'ACTIVE_PROJECT');
  const projects = [
    'Task Name,Org ID,Filing Type,Tax Year,Return Stage,Due Date,Extension Needed?,Assignee Email',
    'Apex Tree 2024,405783,1065,2024,Waiting for Pro,03/15/2025,Yes,jordan.preparer@housecallpro.com',
    'Davis Plumbing,,1040 + Sched C,2024,Complete,04/15/2025,No,',
  ].join('\n');
  const pr = gas.call('importApply', { kind: 'projects', csv: projects });
  assert.equal(pr.created, 2, pr.errors.join('; '));
  const boot = gas.call('bootstrap', {});
  const apexP = boot.projects.find(p => p.org_id === '405783');
  assert.equal(apexP.pipeline_status, 'WFP');
  assert.equal(apexP.filing_type, 'PARTNERSHIP');
  assert.equal(apexP.filing_deadline, '2025-03-15');
  assert.equal(apexP.extension_needed, true);
  assert.equal(apexP.tax_preparer_email, PREP);
  const tasks = gas.call('getProjectDetail', { project_id: apexP.project_id }).tasks;
  assert.ok(tasks.filter(t => t.section === 'DOC_GATHERING' || t.section === 'PREP').every(t => t.status === 'DONE'));
  assert.ok(tasks.filter(t => t.section === 'CLIENT_REVIEW').every(t => t.status === 'NOT_STARTED'));
  const davis = boot.projects.find(p => p.org_id === '442827');
  assert.equal(davis.pipeline_status, 'COMPLETE');
  assert.equal(davis.progress, 100);
  // re-import updates instead of duplicating
  const again = gas.call('importApply', { kind: 'projects', csv: projects });
  assert.equal(again.updated, 2);
  assert.equal(gas.call('bootstrap', {}).projects.length, 2);
});

/* ---------------- reports ---------------- */

test('reports compute from live data', () => {
  const gas = fresh();
  gas.call('createPro', { fields: { org_id: '8', business_name: 'Eight', assigned_advisor_email: ADV_A, at_risk: true, at_risk_reason: 'Unresponsive' } });
  const p = gas.call('createProject', { fields: { org_id: '8', filing_type: 'S_CORP', tax_year: 2024, filing_deadline: '2025-03-15' } }).project;
  // a return that was already in Doc gathering when it was created (e.g. imported from Asana)
  const mid = gas.call('createProject', { fields: { org_id: '8', filing_type: 'F1040_SCHC', tax_year: 2025, pipeline_status: 'DOC_GATHERING' } }).project;
  // both were created 3 days ago
  const hist = gas.spreadsheet().getSheetByName('ProjectStageHistory');
  const at = hist.data[0].indexOf('changed_at');
  for (let i = 1; i < hist.data.length; i++) hist.data[i][at] = new Date(Date.now() - 3 * 86400000).toISOString();
  gas.ctx.Db.clearCache();
  gas.call('updateProject', { project_id: p.project_id, patch: { pipeline_status: 'PREP' } });
  gas.call('updateProject', { project_id: mid.project_id, patch: { pipeline_status: 'PREP' } });
  gas.call('updateProject', { project_id: p.project_id, patch: { pipeline_status: 'QA' } }); // a catch-up click seconds later
  const r = gas.call('getReports', {});
  assert.equal(r.pipeline.find(x => x.stage === 'QA').count, 1);
  assert.equal(r.pipeline.find(x => x.stage === 'QA').overdue, 1);
  const q = r.cycle.rows.find(x => x.stage === 'IN_QUEUE');
  assert.equal(q.count, 1);
  assert.equal(q.avg_days, 3);
  assert.ok(!r.cycle.rows.find(x => x.stage === 'DOC_GATHERING'), 'a stay that began before Tax Manager is left out');
  assert.ok(!r.cycle.rows.find(x => x.stage === 'PREP'), 'a stay under an hour is left out');
  assert.equal(r.intervals.length, 3);
  assert.equal(r.intervals.find(x => x.stage === 'DOC_GATHERING').partial, true);
  assert.equal(r.intervals.find(x => x.stage === 'PREP').quick, true);
  assert.equal(r.intervals.find(x => x.stage === 'IN_QUEUE').advisor_email, ADV_A);
  assert.equal(r.risk.length, 1);
  assert.ok(r.advisor.find(a => a.advisor_email === ADV_A).open_projects >= 1);
  assert.ok(r.balance.next);
});

/* ---------------- regressions from code review ---------------- */

test('writes keep working past the sheet\'s initial 1,000-row grid', () => {
  const gas = fresh();
  gas.call('createPro', { fields: { org_id: '9', business_name: 'Nine' } });
  for (let i = 0; i < 1050; i++) gas.call('addNote', { entity_type: 'PRO', entity_id: '9', body: 'n' + i });
  assert.ok(gas.spreadsheet().getSheetByName('Notes').data.length > 1000);
  assert.equal(gas.call('getProDetail', { org_id: '9' }).notes.length, 1050);
});

test('wizard progress + Drive link are system writes: they never invalidate a user edit', () => {
  const gas = fresh();
  const folder = gas.addFolder('client data');
  gas.call('saveSettings', { settings: { drive_parent_id: folder } });
  const pro = gas.call('createPro', { fields: { org_id: '11', business_name: 'Eleven' } });
  gas.call('saveIntakeProgress', { org_id: '11', state: { step: 'A2', completed: ['A0', 'A1'] } });
  gas.call('provisionDrive', { org_id: '11' });
  const r = gas.call('updatePro', { org_id: '11', patch: { lifecycle_status: 'ONBOARDED' }, row_version: pro.row_version });
  assert.equal(r.pro.lifecycle_status, 'ONBOARDED');
  assert.equal(gas.call('getIntake', { org_id: '11' }).pro.intake_state.step, 'A2');
});

test('SFDC sync: a bad row is reported and skipped, the rest still import', () => {
  const gas = fresh();
  sfdcSheet(gas, [
    ['Broken Row Co', 'Cherrie Groves', 'N/A', '1', 1, '', '2026-01-01', 'Tax Onboarding', ''],
    ['Good Row Co', 'Cherrie Groves', '222', '2', 1, '', '2026-01-01', 'Tax Onboarding', ''],
  ]);
  const s = gas.call('runSfdcSync', {});
  assert.equal(s.created, 1);
  assert.equal(s.errors.length, 1);
  assert.match(s.errors[0], /N\/A/);
  assert.ok(gas.call('getProDetail', { org_id: '222' }).pro);
  assert.ok(gas.state.props.LAST_SFDC_SYNC, 'sync timestamp still recorded');
});

test('claim of an inbox item whose pro is gone leaves the item claimable', () => {
  const gas = fresh();
  sfdcSheet(gas, [['Gone Co', 'Cherrie Groves', '333', '3', 1, '', '2026-01-01', 'Tax Onboarding', '']]);
  gas.call('runSfdcSync', {});
  const pros = gas.spreadsheet().getSheetByName('Pros');
  pros.data = pros.data.filter((r, i) => i === 0 || r[pros.data[0].indexOf('org_id')] !== '333');
  gas.ctx.Db.clearCache();
  assert.throws(() => gas.call('claimInbox', { id: '3' }), /missing/);
  assert.equal(gas.ctx.Db.get('SfdcIntakeQueue', '3').state, 'NEW');
});

test('workbook upload with date cells returns serializable data', () => {
  const gas = fresh();
  gas.call('createPro', { fields: { org_id: '322284', business_name: 'Cedar' } });
  const tabs = filledWorkbook();
  tabs[0].values[8][2] = new Date('2025-01-01T07:00:00Z'); // Scope Start as a real Date
  tabs[0].values[3][3] = new Date('2026-09-01T06:00:00Z'); // Onboarding Date
  gas.state.nextConvertedId = gas.addSpreadsheet('converted', tabs.map((t) => ({ name: t.name, data: t.values })));
  const res = gas.raw('uploadWorkbook', { org_id: '322284', filename: 'Tax Notes.xlsx', base64: Buffer.from('x').toString('base64') });
  assert.equal(res.ok, true, res.error);
  const f = Object.fromEntries(res.data.rows.filter((r) => r.kind === 'field').map((r) => [r.field, r.value]));
  assert.equal(f.scope_start_date, '2025-01-01');
  assert.ok(!JSON.stringify(res.data.tabs).includes('"$date'), 'no Date objects in payload');
  assert.ok(res.data.tabs[0].values.flat().every((v) => !(v instanceof Date)));
});

test('daily export writes friendly Pros / Tax Returns / report tabs and appends pipeline history once per day', () => {
  const gas = fresh();
  gas.call('createPro', { fields: { org_id: '21', business_name: 'Export Co', assigned_advisor_email: ADV_A, entity_type: 'S_CORP' } });
  const p = gas.call('createProject', { fields: { org_id: '21', filing_type: 'S_CORP', tax_year: 2025, filing_deadline: '2020-03-15' } }).project;
  const r1 = gas.call('runExport', {});
  const ss = gas.spreadsheet(gas.state.props.EXPORT_SHEET_ID);
  const tab = (n) => ss.getSheetByName(n).data;
  const pros = tab('Pros');
  assert.equal(pros[1][pros[0].indexOf('Business')], 'Export Co');
  assert.equal(pros[1][pros[0].indexOf('Entity type')], 'S-Corp');
  assert.equal(pros[1][pros[0].indexOf('Tax advisor')], 'Ashley Advisor');
  const ret = tab('Tax Returns');
  assert.equal(ret[1][ret[0].indexOf('Project ID')], p.project_id);
  assert.equal(ret[1][ret[0].indexOf('Stage')], 'In queue');
  assert.equal(ret[1][ret[0].indexOf('Past deadline')], 'Yes');
  for (const n of ['About', 'Pipeline snapshot', 'Stage cycle time', 'Per-advisor summary', 'Advisor load balance', 'Logged time', 'At-risk pros', 'Pipeline history']) assert.ok(ss.getSheetByName(n), n);
  const h1 = tab('Pipeline history').length;
  gas.call('runExport', {});
  assert.equal(tab('Pipeline history').length, h1, 're-running the same day replaces, not duplicates');
  assert.equal(r1.counts.Pros, 1);
  assert.equal(gas.call('getSettings', {}).export.last.counts['Tax Returns'], 1);
  assert.equal(gas.raw('runExport', {}, OS).code, 'FORBIDDEN');
});


test('SFDC sync only takes cases created this calendar year or later', () => {
  const gas = fresh();
  sfdcSheet(gas, [
    ['Old ISO Co', 'Cherrie Groves', '801', 'C801', 1, '', '2022-05-01', 'Tax Onboarding', ''],
    ['Old US Co', 'Cherrie Groves', '802', 'C802', 1, '', `12/31/${YR - 1} 5:00 PM`, 'Tax Onboarding', ''],
    ['New US Co', 'Cherrie Groves', '803', 'C803', 1, '', `1/2/${YR} 9:15 AM`, 'Tax Onboarding', ''],
    ['New Date Co', 'Cherrie Groves', '804', 'C804', 1, '', new Date(YR, 2, 5), 'Tax Onboarding', ''],
    ['No Date Co', 'Cherrie Groves', '805', 'C805', 1, '', '', 'Tax Onboarding', ''],
  ]);
  const s = gas.call('runSfdcSync', {});
  assert.equal(s.skipped_old, 2);
  assert.equal(s.created, 3);
  assert.equal(s.cutoff, YR + '-01-01');
  const boot = gas.call('bootstrap', {});
  assert.deepEqual(boot.inbox.map(q => q.org_id).sort(), ['803', '804', '805']);
  assert.equal(boot.inbox.find(q => q.org_id === '803').created_date, YR + '-01-02');
  assert.ok(!boot.pros.find(p => p.org_id === '801'));
});

test('SFDC sync uses Date/Time Opened as the case date when the feed has it', () => {
  const gas = fresh();
  const header = ['Account Name', 'Case Owner', 'Org ID', 'Case Number', 'Service Time (Days)', 'Sub-Status Notes', 'CREATED_DATE', 'Case Record Type', 'Date/Time Closed', 'DATE_TIME_OPENED'];
  const id = gas.addSpreadsheet('SFDC feed', [{ name: 'Report', data: [header,
    ['Opened Co', 'Cherrie Groves', '811', 'C811', 1, '', `7/4/${YR} 10:12 AM`, 'Tax Onboarding', '', `11/30/${YR} 3:15 PM`],
    ['Old Created Co', 'Cherrie Groves', '812', 'C812', 1, '', `3/1/${YR - 1} 9:00 AM`, 'Tax Onboarding', '', `1/5/${YR} 9:00 AM`],
    ['Blank Opened Co', 'Cherrie Groves', '813', 'C813', 1, '', `2/2/${YR} 9:00 AM`, 'Tax Onboarding', '', ''],
  ] }]);
  gas.call('saveSettings', { settings: { sfdc_sheet_id: id } });
  const s = gas.call('runSfdcSync', {});
  assert.equal(s.created, 3, 'a case opened this year is not skipped for an older created date');
  const inbox = gas.call('bootstrap', {}).inbox;
  const d = (o) => inbox.find(q => q.org_id === o).created_date;
  assert.equal(d('811'), YR + '-11-30');
  assert.equal(d('812'), YR + '-01-05');
  assert.equal(d('813'), YR + '-02-02', 'falls back to Created Date when Opened is blank');
});

test('SFDC sync reads the Tax Onboarding Cases layout (owner full name, blank Type, no Created Date)', () => {
  const gas = fresh();
  const header = ['STATUS', 'SUB_STATUS', 'DATE_TIME_CLOSED', 'CASE_NUMBER', 'ACCOUNT_NAME', 'TYPE', 'SUB_STATUS_NOTES', 'DATE_TIME_OPENED', 'CASE_OWNER_FULL_NAME', 'TIME_SERVICE_DAYS', 'SERVICE_TIME_DAYS', 'ORG_ID'];
  const id = gas.addSpreadsheet('SFDC feed', [{ name: 'Tax Onboarding Cases', data: [header,
    ['New', '', '', 'C821', 'Opened Co', '', '', `11/30/${YR} 3:15 PM`, 'Cherrie Groves', 10.6, 10.6, '821'],
  ] }]);
  gas.call('saveSettings', { settings: { sfdc_sheet_id: id } });
  const s = gas.call('runSfdcSync', {});
  assert.equal(s.created, 1, 'a blank Type column does not skip the case');
  const boot = gas.call('bootstrap', {});
  assert.equal(boot.inbox.find(x => x.org_id === '821').created_date, YR + '-11-30');
  const pro = boot.pros.find(p => p.org_id === '821');
  assert.ok(pro.assigned_os_email, 'case owner was read, so the OS is assigned rather than flagged');
});

test('SFDC sync refuses a sheet without a Created Date column', () => {
  const gas = fresh();
  const id = gas.addSpreadsheet('SFDC feed', [{ name: 'Report', data: [['Account Name', 'Org ID', 'Case Record Type'], ['X', '1', 'Tax Onboarding']] }]);
  gas.call('saveSettings', { settings: { sfdc_sheet_id: id } });
  assert.match(gas.raw('runSfdcSync', {}).error, /Created Date/);
});

test('cleanup removes untouched pre-year Inbox cases, keeps worked ones, trashes empty folders', () => {
  const gas = fresh();
  const parent = gas.addFolder('Client data');
  gas.call('saveSettings', { settings: { drive_parent_id: parent } });
  const make = (org, name, date) => gas.ctx.Locks.withLock(() => gas.ctx.Sfdc.createFromCase(
    { org_id: org, business_name: name, case_owner: 'Cherrie Groves', case_number: 'K' + org, notes: 'SF note', created_date: date, record_type: 'Tax Onboarding' },
    { created: 0, created_ids: [], flagged_os: 0 }));
  make('901', 'Stale One', '2022-01-10');
  make('902', 'Stale Worked', '2023-04-02');
  make('903', 'Stale With Files', '2024-08-15');
  make('904', 'Current Co', YR + '-02-01');
  gas.call('createProject', { fields: { org_id: '902', filing_type: 'F1040_SCHC', tax_year: 2023 } });
  const withFiles = gas.call('getProDetail', { org_id: '903' }).pro.drive_folder_id;
  gas.state.folders[withFiles].files = 2;
  const staleFolder = gas.call('getProDetail', { org_id: '901' }).pro.drive_folder_id;
  const loadBefore = gas.ctx.Assign.loads().reduce((n, l) => n + l.count, 0);

  const plan = gas.call('sfdcCleanupPreview', {});
  assert.deepEqual(plan.remove.map(r => r.org_id).sort(), ['901', '903']);
  assert.deepEqual(plan.keep.map(r => [r.org_id, r.reason]), [['902', 'has a tax return']]);
  assert.equal(gas.raw('sfdcCleanup', {}, OS).code, 'FORBIDDEN');

  const res = gas.call('sfdcCleanup', {});
  assert.equal(res.removed, 1);
  assert.equal(res.pros_removed, 1);
  assert.equal(res.folders_trashed, 1);
  assert.equal(res.dismissed, 2);
  assert.ok(gas.state.folders[staleFolder].trashed);
  assert.ok(!gas.state.folders[withFiles].trashed);
  const boot = gas.call('bootstrap', {});
  assert.deepEqual(boot.inbox.map(q => q.org_id), ['904']);
  assert.ok(!boot.pros.find(p => p.org_id === '901'), 'untouched stale pro removed');
  assert.ok(boot.pros.find(p => p.org_id === '902') && boot.pros.find(p => p.org_id === '903'), 'worked pros kept');
  assert.equal(gas.ctx.Assign.loads().reduce((n, l) => n + l.count, 0), loadBefore - 1, 'advisor load drops');
  assert.equal(gas.ctx.Db.where('Notes', n => n.entity_id === '901').length, 0);
  assert.equal(gas.call('sfdcCleanupPreview', {}).remove.length, 0, 'second run has nothing left');
});

test('SFDC sync skips cases already closed on first sight; cleanup removes untouched closed Inbox items', () => {
  const gas = fresh();
  const header = ['Account Name', 'Case Owner', 'Org ID', 'Case Number', 'Service Time (Days)', 'Sub-Status Notes', 'DATE_TIME_OPENED', 'Date/Time Closed'];
  const id = gas.addSpreadsheet('SFDC feed', [{ name: 'Report', data: [header,
    ['Open Co', 'Cherrie Groves', '831', 'C831', 1, '', `11/18/${YR} 3:00 PM`, ''],
    ['Closed Co', 'Cherrie Groves', '832', 'C832', 1, '', `7/1/${YR} 9:00 AM`, `7/20/${YR} 9:00 AM`],
  ] }]);
  gas.call('saveSettings', { settings: { sfdc_sheet_id: id } });
  const s = gas.call('runSfdcSync', {});
  assert.equal(s.created, 1);
  assert.equal(s.skipped_closed, 1);
  assert.deepEqual(gas.call('bootstrap', {}).inbox.map(q => q.org_id), ['831']);
  // A closed case that is already in the Inbox (imported before this rule) is cleaned up
  gas.ctx.Locks.withLock(() => gas.ctx.Sfdc.createFromCase(
    { org_id: '833', business_name: 'Old Closed', case_owner: 'Cherrie Groves', case_number: 'C833', notes: '', created_date: YR + '-06-01', date_closed: `6/9/${YR} 9:00 AM`, record_type: '' },
    { created: 0, created_ids: [], flagged_os: 0 }));
  const plan = gas.call('sfdcCleanupPreview', {});
  assert.deepEqual(plan.remove.map(r => r.org_id), ['833']);
  assert.equal(gas.call('sfdcCleanup', {}).removed, 1);
  const boot = gas.call('bootstrap', {});
  assert.deepEqual(boot.inbox.map(q => q.org_id), ['831'], 'the open case stays in the Inbox');
  assert.ok(!boot.pros.find(p => p.org_id === '833'));
});

function reviewProject(gas, org, extra = {}) {
  gas.call('createPro', { fields: { org_id: org, business_name: 'Review Co ' + org, assigned_advisor_email: ADV_A } });
  return gas.call('createProject', { fields: { org_id: org, filing_type: 'F1040_SCHC', tax_year: 2025, tax_preparer_email: PREP, pipeline_status: 'PREP', ...extra } }).project;
}
const reviewTasks = (gas, pid) => gas.call('getProjectDetail', { project_id: pid }).tasks;
const taskNamed = (tasks, re) => tasks.find(t => re.test(t.title));

test('peer review: submit validates, moves to QA, closes self-review, opens the reviewer task', () => {
  const gas = fresh();
  const p = reviewProject(gas, '601');
  const base = { project_id: p.project_id, safe_harbor_amount: '$1,250', add_ons: ['Schedule C'], comments: 'Pro used transcript; no K-1.' };
  assert.equal(gas.raw('submitPeerReview', { ...base, add_ons: [] }, PREP).code, 'VALIDATION');
  assert.equal(gas.raw('submitPeerReview', { ...base, add_ons: ['No add-ons', 'Schedule C'] }, PREP).code, 'VALIDATION');
  assert.equal(gas.raw('submitPeerReview', { ...base, safe_harbor_amount: 'lots' }, PREP).code, 'VALIDATION');
  const res = gas.call('submitPeerReview', base, PREP);
  assert.equal(res.review.status, 'SUBMITTED');
  assert.equal(res.review.safe_harbor_amount, '1250.00');
  assert.equal(res.review.submitted_by, PREP);
  assert.equal(res.review.advisor_email, ADV_A);
  assert.equal(res.review.business_name, 'Review Co 601');
  assert.equal(res.project.pipeline_status, 'QA');
  assert.equal(res.project.add_ons, 'Schedule C');
  const tasks = reviewTasks(gas, p.project_id);
  assert.equal(taskNamed(tasks, /submit for peer review/i).status, 'DONE');
  const rt = taskNamed(tasks, /peer review verification/i);
  assert.equal(rt.task_id, res.review.review_task_id);
  assert.equal(rt.assignee_email, '');
  assert.ok(rt.due_date, 'review task gets a due date');
  assert.equal(gas.raw('submitPeerReview', base, PREP).code, 'CONFLICT', 'one open review per return');
  const d = gas.call('getProjectDetail', { project_id: p.project_id });
  assert.match(d.notes[d.notes.length - 1].body, /Submitted for peer review.*Schedule C.*\$1,250\.00/s);
  assert.equal(d.reviews.length, 1);
  assert.equal(gas.call('bootstrap', {}, PEER).reviews.length, 1);
});

test('peer review: claim → rework → resubmit → complete drives tasks, stage, notes and the report', () => {
  const gas = fresh();
  const p = reviewProject(gas, '602');
  const id = gas.call('submitPeerReview', { project_id: p.project_id, add_ons: ['Schedule C', 'Additional State(s)'], comments: 'CO + UT' }, PREP).review.review_id;
  assert.equal(gas.raw('claimPeerReview', { review_id: id }, PREP).code, 'FORBIDDEN', 'submitter can\'t claim');
  assert.equal(gas.raw('claimPeerReview', { review_id: id }, ADV_B).code, 'FORBIDDEN', 'needs PEER_REVIEWER role');
  const c = gas.call('claimPeerReview', { review_id: id }, PEER);
  assert.equal(c.review.status, 'IN_REVIEW');
  assert.equal(c.project.peer_reviewer_email, PEER);
  const rt = taskNamed(c.tasks, /peer review verification/i);
  assert.equal(rt.assignee_email, PEER);
  assert.equal(rt.status, 'IN_PROGRESS');
  assert.ok(gas.call('bootstrap', {}, PEER).myTasks.some(t => t.task_id === rt.task_id), 'shows in the reviewer\'s My Tasks');
  assert.equal(gas.raw('claimPeerReview', { review_id: id }, ADMIN).code, 'CONFLICT', 'already claimed');

  assert.equal(gas.raw('reworkPeerReview', { review_id: id, notes: 'x' }, ADV_A).code, 'FORBIDDEN');
  assert.equal(gas.raw('reworkPeerReview', { review_id: id, notes: ' ' }, PEER).code, 'VALIDATION');
  const w = gas.call('reworkPeerReview', { review_id: id, notes: 'UT apportionment missing' }, PEER);
  assert.equal(w.review.status, 'REWORK');
  assert.equal(w.review.rework_count, 1);
  const at = taskNamed(w.tasks, /apply peer-review changes/i);
  assert.equal(at.assignee_email, PREP);
  assert.equal(at.blocked_by, '');
  assert.ok(gas.call('bootstrap', {}, PREP).myTasks.some(t => t.task_id === at.task_id), 'rework shows in the preparer\'s My Tasks');

  assert.equal(gas.raw('resubmitPeerReview', { review_id: id }, ADV_B).code, 'FORBIDDEN');
  const s = gas.call('resubmitPeerReview', { review_id: id, note: 'Added UT TC-65' }, PREP);
  assert.equal(s.review.status, 'IN_REVIEW');
  assert.equal(s.review.round, 2);
  assert.equal(taskNamed(s.tasks, /apply peer-review changes/i).status, 'DONE');

  const done = gas.call('completePeerReview', { review_id: id, notes: 'Looks good', advance: true }, PEER);
  assert.equal(done.review.status, 'COMPLETE');
  assert.equal(done.review.completed_by, PEER);
  assert.equal(done.project.pipeline_status, 'CLIENT_REVIEW');
  assert.equal(taskNamed(reviewTasks(gas, p.project_id), /peer review verification/i).status, 'DONE');
  const d = gas.call('getProjectDetail', { project_id: p.project_id });
  const bodies = d.notes.map(n => n.body).join('\n');
  assert.match(bodies, /needs rework \(round 1\)[\s\S]*UT apportionment missing/);
  assert.match(bodies, /Resubmitted for peer review \(round 2\)/);
  assert.match(bodies, /Peer review complete after 2 rounds/);
  assert.deepEqual(d.reviews[0].events.map(e => e.action), ['SUBMITTED', 'CLAIMED', 'REWORK', 'RESUBMITTED', 'COMPLETED']);
  assert.equal(gas.call('bootstrap', {}).reviews.length, 0, 'closed reviews leave the open queue');
  assert.equal(gas.call('getPeerReviews', { closed: true }).length, 1);

  const rep = gas.call('getReports', {}).peer;
  assert.equal(rep.queue.completed, 1);
  assert.deepEqual(pickR(rep.reviewers[0]), { reviewer_email: PEER, completed: 1, sent_back: 1, rework_rate: 100 });
  assert.equal(rep.submitters[0].submitted_by, PREP);
  assert.equal(rep.submitters[0].reworked, 1);
  assert.equal(rep.log[0].rounds, 2);
  assert.ok(rep.log[0].hours_to_claim != null);

  gas.call('runExport', {});
  const ex = gas.spreadsheet(gas.state.props.EXPORT_SHEET_ID);
  const rows = ex.getSheetByName('Peer reviews').data;
  assert.equal(rows[1][rows[0].indexOf('Status')], 'Review complete');
  assert.equal(rows[1][rows[0].indexOf('Reviewer')], 'Casey Peer');
  assert.ok(ex.getSheetByName('Peer review summary'));
});
function pickR(r) { return { reviewer_email: r.reviewer_email, completed: r.completed, sent_back: r.sent_back, rework_rate: r.rework_rate }; }

test('peer review: designated reviewer gets the task at submit; release and cancel', () => {
  const gas = fresh();
  const p = reviewProject(gas, '603', { peer_reviewer_email: PEER });
  const sub = gas.call('submitPeerReview', { project_id: p.project_id, add_ons: ['No add-ons'] }, PREP);
  assert.equal(sub.review.reviewer_email, PEER);
  assert.ok(!sub.project.add_ons, '"No add-ons" leaves the project field empty');
  assert.equal(taskNamed(sub.tasks, /peer review verification/i).assignee_email, PEER);
  const id = sub.review.review_id;
  gas.call('claimPeerReview', { review_id: id }, PEER);
  const rel = gas.call('releasePeerReview', { review_id: id }, PEER);
  assert.equal(rel.review.status, 'SUBMITTED');
  assert.equal(rel.review.reviewer_email, '');
  assert.equal(taskNamed(rel.tasks, /peer review verification/i).assignee_email, '');
  assert.equal(gas.raw('cancelPeerReview', { review_id: id, reason: 'dup' }, ADV_B).code, 'FORBIDDEN');
  assert.equal(gas.raw('cancelPeerReview', { review_id: id, reason: '' }, PREP).code, 'VALIDATION');
  assert.equal(gas.call('cancelPeerReview', { review_id: id, reason: 'Sent too early' }, PREP).review.status, 'CANCELLED');
  // a fresh review can follow a cancelled one, and the reviewer's checklist starts over
  const again = gas.call('submitPeerReview', { project_id: p.project_id, add_ons: ['Schedule C'] }, PREP);
  assert.equal(again.review.status, 'SUBMITTED');
  assert.ok(taskNamed(again.tasks, /peer review verification/i).checklist.every(c => !c.checked));
  assert.equal(gas.raw('submitPeerReview', { project_id: p.project_id, add_ons: ['Schedule C'], reviewer_email: PREP }, PREP).code, 'CONFLICT');
});

test('new tabs and columns appear after a code update without re-running setup', () => {
  const gas = fresh();
  const ss = gas.spreadsheet();
  ss.deleteSheet(ss.getSheetByName('PeerReviews'));
  delete gas.state.props.SCHEMA_SIG;
  gas.ctx.Db.clearCache();
  gas.call('bootstrap', {});
  assert.ok(ss.getSheetByName('PeerReviews'), 'tab recreated on first use');
  assert.ok(gas.state.props.SCHEMA_SIG);
});


test('SFDC: reads the Tax OB Cases layout (UPPER_SNAKE headers) and picks the tab from a #gid link', () => {
  const gas = fresh();
  const header = ['ACCOUNT_NAME', 'CASE_OWNER', 'ORG_ID', 'CASE_NUMBER', 'SERVICE_TIME_DAYS', 'SUB_STATUS_NOTES', 'CREATED_DATE', 'CASE_RECORD_TYPE', 'DATE_TIME_CLOSED'];
  const id = gas.addSpreadsheet('Tax ACE SF Reports Refresh', [
    { name: 'Emails', data: [['x']], sheetId: 0 },
    { name: 'Tax OB Cases', sheetId: 98552997, data: [header,
      ['Breathe Easy HVAC', 'Cherrie Groves', '952000', '2266806', '0.16', 'Multi-Product Onboarding', `9/18/${YR} 2:54 PM`, 'Tax Onboarding', ''],
      ['Old Co', 'Cherrie Groves', '111', '1', '1', '', '3/1/2024 9:00 AM', 'Tax Onboarding', ''],
    ] },
  ]);
  gas.call('saveSettings', { settings: { sfdc_sheet_id: `https://docs.google.com/spreadsheets/d/${id}/edit?gid=98552997#gid=98552997`, sfdc_tab: '' } });
  assert.equal(gas.state.props.SFDC_SOURCE_TAB, 'Tax OB Cases');
  const s = gas.call('runSfdcSync', {});
  assert.equal(s.tab, 'Tax OB Cases');
  assert.equal(s.created, 1);
  assert.equal(s.skipped_old, 1);
  const q = gas.call('bootstrap', {}).inbox[0];
  assert.equal(q.business_name, 'Breathe Easy HVAC');
  assert.equal(q.created_date, YR + '-09-18');
  assert.equal(q.resolved_os_email, OS);
  assert.equal(gas.raw('saveSettings', { settings: { sfdc_sheet_id: `https://docs.google.com/spreadsheets/d/${id}/edit#gid=42` } }).code, 'VALIDATION');
});

test('case owner nicknames and double first names resolve when unambiguous', () => {
  const gas = fresh();
  const idSheet = gas.spreadsheet().getSheetByName('Identity');
  const h = idSheet.data[0];
  const add = (name, email) => idSheet.data.push(h.map(c => ({ name, email, active: 'TRUE', roles: 'OS', accepting_new: 'TRUE' })[c] ?? ''));
  add('Cyril Bernal', 'cyril.bernal@housecallpro.com');
  add('Angel Julia Marcos', 'angeljulia.marcos@housecallpro.com');
  add('Sam Smith', 'sam.smith@housecallpro.com');
  add('Samantha Smith', 'samantha.smith@housecallpro.com');
  add('MC Mesina', 'dale.mesina@housecallpro.com');
  add('Pat Lee', 'pat.lee@housecallpro.com');
  add('Pat Lee', 'patricia.lee@housecallpro.com');
  gas.ctx.Db.clearCache();
  const r = (n) => gas.ctx.Identity.resolveCaseOwner(n);
  assert.equal(r('Cy Bernal'), 'cyril.bernal@housecallpro.com');
  assert.equal(r('Angel Julia Marcos'), 'angeljulia.marcos@housecallpro.com');
  assert.equal(r('Sam Smith'), 'sam.smith@housecallpro.com', 'exact match wins');
  assert.equal(r('Sa Smith'), '', 'ambiguous → no guess');
  assert.equal(r('Mc Mesina'), 'dale.mesina@housecallpro.com', 'matches the roster name, any case');
  assert.equal(r('Pat Lee'), 'pat.lee@housecallpro.com', 'the email still wins when it matches');
});

test('audit rows append without reading the whole log', () => {
  const gas = fresh();
  gas.call('createPro', { fields: { org_id: '71', business_name: 'Audit Co' } });
  const log = gas.spreadsheet().getSheetByName('AuditLog');
  const before = log.data.length;
  gas.ctx.Db.clearCache();
  gas.ctx.Locks.withLock(() => gas.ctx.Audit.log('PRO', '71', 'Test', 'f', 'a', 'b'));
  assert.equal(log.data.length, before + 1);
  assert.equal(gas.call('getProDetail', { org_id: '71' }).audit[0].action, 'Test');
});

test('task fresh start: open advisor tasks from before this week move to TasksArchive', () => {
  const gas = fresh();
  gas.call('createPro', { fields: { org_id: '81', business_name: 'Old Tasks Co', assigned_advisor_email: ADV_A } });
  const p = gas.call('createProject', { fields: { org_id: '81', filing_type: 'F1040_SCHC', tax_year: 2025, tax_preparer_email: PREP } }).project;
  const tasks = gas.ctx.Db.list('Tasks').filter(t => t.entity_id === p.project_id);
  const done = tasks.find(t => t.assignee_role === 'ADVISOR');
  gas.call('setTaskStatus', { task_id: done.task_id, status: 'DONE' });
  // age everything to two weeks ago, except one brand-new advisor task
  const sh = gas.spreadsheet().getSheetByName('Tasks');
  const col = sh.data[0].indexOf('created_at');
  const old = new Date(Date.now() - 14 * 864e5).toISOString();
  sh.data.slice(1).forEach(r => { r[col] = old; });
  gas.ctx.Db.clearCache();
  const fresh1 = gas.call('createTask', { entity_type: 'PROJECT', entity_id: p.project_id, section: 'PREP', title: 'New this week', assignee_email: ADV_A });
  const openAdv = tasks.filter(t => t.task_id !== done.task_id && t.assignee_email === ADV_A).length;
  const preview = gas.call('taskCleanupPreview', { scope: 'ADVISOR' });
  assert.equal(preview.count, openAdv);
  assert.equal(preview.by_person[0].email, ADV_A);
  assert.equal(gas.raw('taskCleanup', { scope: 'ADVISOR' }, ADV_A).code, 'FORBIDDEN');
  const res = gas.call('taskCleanup', { scope: 'ADVISOR' });
  assert.equal(res.cleared, openAdv);
  const left = gas.ctx.Db.list('Tasks').filter(t => t.entity_id === p.project_id);
  assert.ok(left.find(t => t.task_id === fresh1.task_id), 'this week\'s task stays');
  assert.ok(left.find(t => t.task_id === done.task_id), 'done tasks stay');
  assert.ok(left.some(t => t.assignee_email === PREP), 'preparer tasks stay with the advisor scope');
  assert.equal(gas.ctx.Db.list('TasksArchive').length, openAdv);
  assert.match(gas.ctx.Db.list('TasksArchive')[0].cleared_reason, /Fresh start/);
  assert.ok(!gas.call('bootstrap', {}, ADV_A).myTasks.some(t => t.status !== 'DONE' && t.task_id !== fresh1.task_id));
  // Everyone scope picks up the rest
  const all = gas.call('taskCleanup', { scope: 'ALL' });
  assert.ok(all.cleared > 0);
  assert.equal(gas.ctx.Db.list('Tasks').filter(t => t.entity_id === p.project_id && t.status !== 'DONE').map(t => t.task_id).join(), fresh1.task_id);
});

test('churn: canceled pros get a confirm card, only a person archives, keep sticks, saves withdraw', () => {
  const gas = fresh();
  gas.call('createPro', { fields: { org_id: '504380', business_name: 'Sanchez Electric', assigned_advisor_email: ADV_A } });
  const mk = (org, name) => gas.call('createPro', { fields: { org_id: org, business_name: name, assigned_advisor_email: ADV_B } });
  mk('423392', 'Flaming Ice'); mk('322284', 'Cedar Creek'); mk('777022', 'Open Case Co');
  const open = gas.call('createProject', { fields: { org_id: '504380', filing_type: 'F1040_SCHC', tax_year: 2025 } }).project;
  const done = gas.call('createProject', { fields: { org_id: '504380', filing_type: 'F1040_SCHC', tax_year: 2024, pipeline_status: 'COMPLETE', efile_date: '2025-04-01' } }).project;
  const header = ['Cancellation Notes', 'Resolution Date/Time', 'Case Owner', 'Status', 'Sub-Status', 'Account Name', 'Org ID'];
  const rows = [
    ['', '', 'A', 'In Progress', '', 'Open Case Co', '777022'],
    ['', '', 'A', 'Closed', 'Lost', 'Sanchez Electric', '504380'],
    ['', '', 'A', 'Closed', 'Lost', 'Flaming Ice', '423392'],
    ['', '', 'A', 'Closed', 'Saved', 'Flaming Ice', '423392'],
    ['', '', 'A', 'Closed', 'Saved', 'Cedar Creek', '322284'],
    ['', '', 'A', 'Closed', 'Lost', 'Cedar Creek', '322284'],
    ['', '', 'A', 'Closed', 'Lost', 'Not Ours', '999999'],
  ];
  const id = gas.addSpreadsheet('Bizsol Retention Data - All Time', [{ name: 'Tax', data: [header, ...rows], sheetId: 482008257 }]);
  gas.call('saveSettings', { settings: { churn_sheet_id: `https://docs.google.com/spreadsheets/d/${id}/edit?gid=482008257#gid=482008257` } });
  const pv = gas.call('churnPreview', {});
  assert.deepEqual(pv.actions.filter(a => a.action === 'ASK').map(a => a.org_id).sort(), ['322284', '504380']);
  assert.equal(pv.to_ask, 2);
  assert.equal(pv.returns_to_archive, 1);
  assert.equal(pv.complete_returns_kept, 1);
  assert.equal(pv.not_in_tax_manager, 1);
  assert.equal(gas.ctx.churnTrigger(), null, 'daily run stays off until an admin turns it on');
  const r = gas.call('churnRun', {});
  assert.equal(r.asked, 2);
  assert.equal(gas.state.props.CHURN_ENABLED, 'true');
  // nothing was archived by the run
  let boot = gas.call('bootstrap', {});
  assert.ok(!boot.pros.find(p => p.org_id === '504380').archived, 'the job never archives by itself');
  assert.ok(!boot.projects.find(p => p.project_id === open.project_id).archived);
  // who sees the cards: the pro's advisor, and admins; nobody else
  const cards = (who) => gas.call('bootstrap', {}, who).cancel_reviews.map(c => c.org_id).sort();
  assert.deepEqual(cards(ADV_A), ['504380']);
  assert.deepEqual(cards(ADV_B), ['322284']);
  assert.deepEqual(cards(ADMIN), ['322284', '504380']);
  assert.deepEqual(cards(PREP), []);
  // re-running doesn't duplicate
  assert.equal(gas.ctx.churnTrigger().asked, 0);
  // only the advisor or an admin may decide
  assert.equal(gas.raw('confirmCancellation', { id: 'CANCEL-504380-1' }, ADV_B).code, 'FORBIDDEN');
  assert.equal(gas.raw('confirmCancellation', { id: 'CANCEL-504380-1' }, PREP).code, 'FORBIDDEN');
  // the advisor confirms: pro + non-complete return archived, complete return kept
  const res = gas.call('confirmCancellation', { id: 'CANCEL-504380-1' }, ADV_A);
  assert.ok(res.pro.archived);
  assert.match(res.pro.archive_reason, /Closed - Canceled/);
  boot = gas.call('bootstrap', {});
  assert.ok(boot.projects.find(p => p.project_id === open.project_id).archived);
  assert.ok(!boot.projects.find(p => p.project_id === done.project_id).archived, 'complete return kept');
  assert.equal(gas.raw('confirmCancellation', { id: 'CANCEL-504380-1' }, ADMIN).code, 'CONFLICT', 'second click sees it is decided');
  assert.deepEqual(cards(ADMIN), ['322284']);
  // a manual restore sticks: the same cancellation doesn't come back
  gas.call('restorePro', { org_id: '504380' });
  assert.equal(gas.ctx.churnTrigger().asked, 0);
  // a NEW canceled case raises a new card; "keep" dismisses it and sticks
  gas.spreadsheet(id).getSheetByName('Tax').data.push(['', '', 'B', 'Closed', 'Lost', 'Sanchez Electric', '504380']);
  assert.equal(gas.ctx.churnTrigger().asked, 1);
  gas.call('keepPro', { id: 'CANCEL-504380-2' }, ADMIN);
  assert.ok(!gas.call('bootstrap', {}).pros.find(p => p.org_id === '504380').archived);
  assert.equal(gas.ctx.churnTrigger().asked, 0, 'kept: not raised again');
  // a save after the cancellation withdraws the waiting card for 322284
  gas.spreadsheet(id).getSheetByName('Tax').data.push(['', '', 'B', 'Closed', 'Saved', 'Cedar Creek', '322284']);
  const w = gas.ctx.churnTrigger();
  assert.equal(w.withdrawn, 1);
  assert.deepEqual(cards(ADMIN), []);
  assert.equal(gas.ctx.Db.get('CancelReviews', 'CANCEL-322284-1').status, 'WITHDRAWN');
});

test('churn on the Tax Detach tab: only Closed - Canceled asks for confirmation; open and To Be Churned are notices', () => {
  const gas = fresh();
  for (const [org, name] of [['11', 'A Co'], ['12', 'B Co'], ['13', 'C Co'], ['14', 'D Co'], ['15', 'E Co']]) {
    gas.call('createPro', { fields: { org_id: org, business_name: name, assigned_advisor_email: ADV_A } });
  }
  const header = ['DATE_TIME_OPENED', 'CASE_NUMBER', 'STATUS', 'ACCOUNT_NAME', 'ORG_ID'];
  const rows = [ // newest first, like the report
    ['12/3/2026 9:00 AM', 105, 'In Progress', 'D Co', 14],
    ['12/2/2026 9:00 AM', 104, 'Closed - Saved', 'E Co', 15],
    ['12/1/2026 9:00 AM', 103, 'To Be Churned', 'C Co', 13],
    ['11/30/2026 9:00 AM', 102, 'In Progress', 'B Co', 12],
    ['11/29/2026 9:00 AM', 101, 'Closed - Canceled', 'A Co', 11],
    ['11/28/2026 9:00 AM', 100, 'Closed - Canceled', 'D Co', 14],
    ['11/20/2026 9:00 AM', 99, 'Closed - Canceled', 'E Co', 15],
    ['11/10/2026 9:00 AM', 98, 'Closed', 'B Co', 12],
  ];
  const id = gas.addSpreadsheet('Tax Detach feed', [{ name: 'Tax Detach', data: [header, ...rows], sheetId: 1292773762 }]);
  gas.call('saveSettings', { settings: { churn_sheet_id: `https://docs.google.com/spreadsheets/d/${id}/edit#gid=1292773762` } });
  const pv = gas.call('churnPreview', {});
  const by = (kind, action) => pv.actions.filter(a => a.kind === kind && a.action === action).map(a => a.org_id).sort();
  assert.deepEqual(by('CONFIRM', 'ASK'), ['11'], 'only a closed canceled case with nothing newer asks for confirmation');
  assert.deepEqual(by('RETENTION', 'NOTIFY'), ['12', '14'], 'open case newer than a cancel is a retention notice, not a confirm');
  assert.deepEqual(by('TBC', 'NOTIFY'), ['13']);
  // the To Be Churned notice can be switched off
  gas.call('saveSettings', { settings: { churn_tbc: false } });
  assert.deepEqual(gas.call('churnPreview', {}).actions.filter(a => a.kind === 'TBC'), []);
  gas.call('saveSettings', { settings: { churn_tbc: true } });
  const r = gas.call('churnRun', {});
  assert.equal(r.asked, 1); assert.equal(r.retention_notices, 2); assert.equal(r.tbc_notices, 1);
  const adv = gas.call('bootstrap', {}, ADV_A);
  assert.deepEqual(adv.cancel_reviews.map(c => c.org_id), ['11']);
  assert.deepEqual(adv.notices.filter(n => n.kind === 'RETENTION_OPEN').map(n => n.org_id).sort(), ['12', '14']);
  assert.deepEqual(adv.notices.filter(n => n.kind === 'TBC').map(n => n.org_id), ['13']);
  assert.ok(!gas.call('bootstrap', {}, ADMIN).notices.length, 'admins no longer get heads-up notices by default');
  assert.equal(gas.raw('saveSettings', { settings: { churn_notice_admin: ADV_A } }).code, 'VALIDATION', 'only an admin can be the visibility admin');
  // no pro was archived, and re-running sends nothing twice
  assert.ok(gas.call('bootstrap', {}).pros.every(p => !p.archived));
  const again = gas.ctx.churnTrigger();
  assert.equal(again.asked, 0); assert.equal(again.retention_notices, 0); assert.equal(again.tbc_notices, 0);
  // "Got it" is remembered: the same case's notice doesn't come back
  const n = adv.notices.find(x => x.kind === 'TBC');
  gas.call('dismissNotice', { id: n.notice_id }, ADV_A);
  assert.equal(gas.ctx.churnTrigger().tbc_notices, 0);
  assert.ok(!gas.call('bootstrap', {}, ADV_A).notices.some(x => x.kind === 'TBC'));
  // the one visibility admin gets notices from now on, even for earlier cases
  gas.call('saveSettings', { settings: { churn_notice_admin: ADMIN.toUpperCase() } });
  assert.equal(gas.call('getSettings', {}).churn.notice_admin, ADMIN);
  gas.ctx.churnTrigger();
  assert.ok(gas.call('bootstrap', {}, ADMIN).notices.some(n => n.kind === 'TBC'), 'the chosen admin gets the notices');
  // when the retention case for B closes as canceled, its heads-up clears and a card appears
  assert.ok(gas.call('bootstrap', {}, ADV_A).notices.some(x => x.org_id === '12'));
  // the retention case for B closes as canceled: now it asks for confirmation
  gas.spreadsheet(id).getSheetByName('Tax Detach').data.splice(1, 0, ['12/4/2026 9:00 AM', 106, 'Closed - Canceled', 'B Co', 12]);
  assert.equal(gas.ctx.churnTrigger().asked, 1);
  assert.deepEqual(gas.call('bootstrap', {}, ADV_A).cancel_reviews.map(c => c.org_id).sort(), ['11', '12']);
  assert.ok(!gas.call('bootstrap', {}, ADV_A).notices.some(x => x.org_id === '12'), 'its heads-up cleared on its own');
  // advisor keeps D (open case): archiving/keeping clears; and old copies sent to other admins are cleaned up
  gas.ctx.Notices.add({ notice_id: 'OLD-1', recipient_email: 'x.other@housecallpro.com', kind: 'TBC', org_id: '13', business_name: 'C Co', message: 'm' });
  gas.ctx.churnTrigger();
  assert.ok(gas.ctx.Db.get('Notices', 'OLD-1').dismissed_at, 'notices to people who should not get them are cleared');
});

test('changing a pro\'s advisor moves its open returns and open advisor tasks', () => {
  const gas = fresh();
  gas.call('createPro', { fields: { org_id: '91', business_name: 'Handoff Co', assigned_advisor_email: ADV_A } });
  const open = gas.call('createProject', { fields: { org_id: '91', filing_type: 'F1040_SCHC', tax_year: 2025 } }).project;
  const done = gas.call('createProject', { fields: { org_id: '91', filing_type: 'F1040_SCHC', tax_year: 2024, pipeline_status: 'COMPLETE', efile_date: '2025-04-01' } }).project;
  const other = gas.call('createProject', { fields: { org_id: '91', filing_type: 'S_CORP', tax_year: 2025 } }).project;
  gas.call('updateProject', { project_id: other.project_id, patch: { tax_advisor_email: ADV_B } });
  const pro = gas.call('getProDetail', { org_id: '91' }).pro;
  const res = gas.call('updatePro', { org_id: '91', patch: { assigned_advisor_email: ADV_B }, row_version: pro.row_version });
  assert.deepEqual(res.projects.map(p => p.project_id), [open.project_id]);
  const after = gas.call('bootstrap', {}).projects;
  assert.equal(after.find(p => p.project_id === open.project_id).tax_advisor_email, ADV_B);
  assert.equal(after.find(p => p.project_id === done.project_id).tax_advisor_email, ADV_A, 'completed return keeps its history');
  const advTasks = gas.call('getProjectDetail', { project_id: open.project_id }).tasks.filter(t => t.assignee_role === 'ADVISOR');
  assert.ok(advTasks.length && advTasks.every(t => t.assignee_email === ADV_B));
  // project-level change hands over that return's preparer tasks too
  gas.call('updateProject', { project_id: open.project_id, patch: { tax_preparer_email: PREP } });
  gas.call('updateProject', { project_id: open.project_id, patch: { tax_preparer_email: ADV_A } });
  const prepTasks = gas.call('getProjectDetail', { project_id: open.project_id }).tasks.filter(t => t.assignee_role === 'PREPARER' && t.status !== 'DONE');
  assert.ok(prepTasks.every(t => t.assignee_email === ADV_A));
});


test('feedback: anyone can send (with a screenshot); the weekly email sends only new items, once', () => {
  const gas = fresh();
  assert.equal(gas.raw('submitFeedback', { kind: 'BUG', message: ' ' }, PREP).code, 'VALIDATION');
  const png = Buffer.from('fake png').toString('base64');
  const f = gas.call('submitFeedback', { kind: 'BUG', message: 'Timer froze on <Summit>', page: '#/project/PRJ-1', screenshot: { mime: 'image/png', base64: png } }, PREP);
  assert.ok(f.screenshot_url);
  gas.call('submitFeedback', { kind: 'IDEA', message: 'Bulk reassign would help' }, OS);
  assert.equal(gas.raw('feedbackStatus', {}, PREP).code, 'FORBIDDEN');
  assert.equal(gas.call('feedbackStatus', {}).unsent, 2);
  gas.call('saveSettings', { settings: { feedback_email: 'shelby.lead@housecallpro.com' } });
  const r = gas.ctx.feedbackEmailTrigger();
  assert.equal(r.items, 2);
  const mail = gas.state.mail[0];
  assert.equal(mail.to, 'shelby.lead@housecallpro.com');
  assert.match(mail.subject, /2 new/);
  assert.match(mail.htmlBody, /Timer froze on &lt;Summit&gt;/, 'escaped');
  assert.match(mail.htmlBody, /Bugs \(1\)[\s\S]*Ideas \(1\)/);
  assert.match(mail.htmlBody, /Jordan Preparer/);
  assert.equal(gas.ctx.feedbackEmailTrigger().sent, false, 'nothing new → no email');
  assert.equal(gas.state.mail.length, 1);
});

test('morning digest: per-person tasks, deadlines and reviews; Slack DM or email; quiet people skipped', () => {
  const gas = fresh();
  gas.call('createPro', { fields: { org_id: '61', business_name: 'Digest Co', assigned_advisor_email: ADV_A } });
  const p = gas.call('createProject', { fields: { org_id: '61', filing_type: 'S_CORP', tax_year: 2025, tax_preparer_email: PREP, filing_deadline: gas.ctx.addDays_(gas.ctx.todayIso_(), 5) } }).project;
  const t = gas.call('createTask', { entity_type: 'PROJECT', entity_id: p.project_id, section: 'PREP', title: 'Late thing', assignee_email: PREP, due_date: gas.ctx.addDays_(gas.ctx.todayIso_(), -2) });
  gas.call('submitPeerReview', { project_id: p.project_id, add_ons: ['No add-ons'] }, PREP);
  const prev = gas.call('digestPreview', {}, PREP).text;
  assert.match(prev, /Good morning, Jordan/);
  assert.match(prev, /1 overdue/);
  assert.match(prev, /Late thing — Digest Co · TY2025/);
  assert.match(prev, /Return deadlines[\s\S]*Digest Co · TY2025 S-Corp/);
  assert.match(gas.call('digestPreview', {}, PEER).text, /1 waiting in the queue/);
  assert.equal(gas.call('digestPreview', {}, BK).text, '', 'nothing to say');
  assert.equal(gas.ctx.digestTrigger(), null, 'off by default');

  assert.equal(gas.raw('saveSettings', { settings: { slack_token: 'nope' } }).code, 'VALIDATION');
  gas.call('saveSettings', { settings: { slack_token: 'xoxb-123-abc', digest_channel: 'slack' } });
  assert.equal(gas.call('getSettings', {}).digest.slack_token_hint, '…-abc');
  assert.ok(!JSON.stringify(gas.call('getSettings', {})).includes('xoxb-123-abc'), 'token never sent to the browser');
  gas.state.fetchReply = (url) => (url.includes('lookupByEmail') ? { ok: true, user: { id: 'U' + url.length } } : { ok: true });
  const sum = gas.ctx.Digest.sendAll();
  assert.ok(sum.sent >= 2 && sum.nothing >= 1 && !sum.failed.length);
  const posts = gas.state.fetches.filter(f => f.url.endsWith('chat.postMessage'));
  assert.equal(posts.length, sum.sent);
  assert.equal(posts[0].opts.headers.Authorization, 'Bearer xoxb-123-abc');
  const lookups = gas.state.fetches.filter(f => f.url.includes('lookupByEmail')).length;
  gas.ctx.Digest.sendAll();
  assert.equal(gas.state.fetches.filter(f => f.url.includes('lookupByEmail')).length, lookups, 'Slack user IDs are cached');

  gas.state.fetchReply = (url) => (url.includes('lookupByEmail') ? { ok: false, error: 'users_not_found' } : { ok: true });
  gas.state.props.SLACK_USER_IDS = '{}';
  assert.match(gas.ctx.Digest.sendAll().failed[0], /users_not_found/);

  gas.call('saveSettings', { settings: { digest_channel: 'email' } });
  gas.state.mail = [];
  gas.call('digestTest', {}, PREP);
  assert.equal(gas.state.mail[0].to, PREP);
  assert.match(gas.state.mail[0].htmlBody, /<b>Good morning, Jordan!<\/b>/);
});


test('timer: stop uses the click time, a repeat stop adds nothing, short sessions log 1 minute, getTimer reflects the server', () => {
  const gas = fresh();
  gas.call('createPro', { fields: { org_id: '51', business_name: 'Timer Co' } });
  const p = gas.call('createProject', { fields: { org_id: '51', filing_type: 'F1040_SCHC', tax_year: 2025 } }).project;
  const e = gas.call('startTimer', { project_id: p.project_id }, PREP).entry;
  assert.equal(gas.call('getTimer', {}, PREP).entry_id, e.entry_id);
  assert.match(gas.call('getTimer', {}, PREP).label, /Timer Co · TY2025/);
  // pretend it started 50 minutes ago; the click happened 20 minutes ago (the save is late)
  const sh = gas.spreadsheet().getSheetByName('TimeEntries');
  const col = sh.data[0].indexOf('started_at');
  sh.data[1][col] = new Date(Date.now() - 50 * 60000).toISOString();
  gas.ctx.Db.clearCache();
  const stopped = gas.call('stopTimer', { entry_id: e.entry_id, at: new Date(Date.now() - 20 * 60000).toISOString() }, PREP);
  assert.equal(stopped.duration_min, 30);
  const again = gas.call('stopTimer', { entry_id: e.entry_id, at: new Date().toISOString() }, PREP);
  assert.equal(again.duration_min, 30, 'a retried stop never adds time');
  assert.equal(gas.call('getTimer', {}, PREP), null);
  const backdate = (id, sec) => { const r = sh.data.find(x => x[0] === id); r[col] = new Date(Date.now() - sec * 1000).toISOString(); gas.ctx.Db.clearCache(); };
  const quick = gas.call('startTimer', { project_id: p.project_id }, PREP).entry;
  backdate(quick.entry_id, 10);
  assert.equal(gas.call('stopTimer', { entry_id: quick.entry_id }, PREP).duration_min, 1, 'a few seconds still logs 1 minute');
  // a click time from the future or before the start is ignored
  const odd = gas.call('startTimer', { project_id: p.project_id }, PREP).entry;
  backdate(odd.entry_id, 10);
  assert.equal(gas.call('stopTimer', { entry_id: odd.entry_id, at: '1999-01-01T00:00:00Z' }, PREP).duration_min, 1);
});

test('contest: points from on-time tasks and stage moves, team split, skin pref, admin can turn it off', () => {
  const gas = fresh();
  gas.call('createPro', { fields: { org_id: '61', business_name: 'Game Co', assigned_advisor_email: ADV_A } });
  const { tasks, project } = gas.call('createProject', { fields: { org_id: '61', filing_type: 'S_CORP', tax_year: 2025, tax_preparer_email: PREP } });
  const mine = tasks.filter(t => t.assignee_email === PREP);
  gas.call('updateTask', { task_id: mine[0].task_id, patch: { due_date: '2099-01-01' } }, PREP);
  gas.call('setTaskStatus', { task_id: mine[0].task_id, status: 'DONE' }, PREP);
  gas.call('updateProject', { project_id: project.project_id, patch: { pipeline_status: 'DOC_GATHERING' } }, PREP);
  const g = gas.call('getGame', {}, PREP);
  assert.equal(g.enabled, true);
  const me = g.people.find(p => p.email === PREP);
  assert.equal(me.breakdown.tasks, 10, 'on-time task is worth 10');
  assert.equal(me.breakdown.stages, 20, 'a forward stage move is worth 20');
  assert.equal(me.points, 30);
  assert.equal(g.people[0].email, PREP, 'leader first');
  assert.equal(me.team, 'B');
  assert.equal(g.people.find(p => p.email === ADV_A).team, 'A', 'advisors default to team A');
  assert.equal(g.teams.B, 30);
  assert.ok(me.badges.find(b => b.id === 'ontime').have === 1);
  gas.call('savePrefs', { prefs: { skin: 'seance' } }, PREP);
  assert.equal(gas.call('bootstrap', {}, PREP).prefs.skin, 'seance');
  assert.throws(() => gas.call('saveSettings', { settings: { game_end: 'Oct 31' } }, ADMIN), /2026-10-31/);
  gas.call('saveSettings', { settings: { game_enabled: false } }, ADMIN);
  assert.equal(gas.call('getGame', {}, PREP).enabled, false);
  assert.equal(gas.call('bootstrap', {}, PREP).config.game_enabled, false);
});

test('engagement specialist (ES): tasks go to ES, fall back to advisor, follow changes, copy to projects', () => {
  const gas = fresh();
  const ES1 = 'erin.es@housecallpro.com', ES2 = 'eli.es@housecallpro.com';
  const idSheet = gas.spreadsheet().getSheetByName('Identity');
  const h = idSheet.data[0];
  [['Erin ES', ES1], ['Eli ES', ES2]].forEach(([name, email]) => idSheet.data.push(h.map(c => ({ name, email, active: 'TRUE', roles: 'ES', accepting_new: 'FALSE' })[c] ?? '')));
  gas.ctx.Db.clearCache();
  for (const [scope, anchor] of [['PRO', 'CLAIMED_AT'], ['PROJECT', 'PROJECT_START']]) {
    gas.call('saveTemplate', { template: { scope, title: 'ES check-in ' + scope, section: scope === 'PRO' ? 'ADVISORY_WORK' : 'PREP', default_role: 'ES', due_anchor: anchor, offset_days: 3 } });
  }
  gas.call('publishTemplates', { scope: 'PRO', note: 'es' });
  gas.call('publishTemplates', { scope: 'PROJECT', note: 'es' });
  const esTask = (tasks, scope) => tasks.find(t => t.title === 'ES check-in ' + scope);

  // blank ES -> falls back to the advisor
  gas.call('createPro', { fields: { org_id: '9001', business_name: 'ES Fallback Co', assigned_advisor_email: ADV_A } });
  gas.ctx.Tasks.materialize('PRO', gas.ctx.Db.get('Pros', '9001')); // normally happens when the OS claims the inbox case
  let d = gas.call('getProDetail', { org_id: '9001' });
  assert.equal(esTask(d.tasks, 'PRO').assignee_email, ADV_A);
  assert.equal(esTask(d.tasks, 'PRO').assignee_role, 'ES');

  // setting ES moves the open task off the advisor
  gas.call('updatePro', { org_id: '9001', patch: { assigned_es_email: ES1 } });
  d = gas.call('getProDetail', { org_id: '9001' });
  assert.equal(d.pro.assigned_es_email, ES1);
  assert.equal(esTask(d.tasks, 'PRO').assignee_email, ES1);

  // new project copies the ES and routes ES tasks to them
  const res = gas.call('createProject', { fields: { org_id: '9001', filing_type: 'F1040', tax_year: 2025 } });
  assert.equal(res.project.es_email, ES1);
  let pd = gas.call('getProjectDetail', { project_id: res.project.project_id });
  assert.equal(esTask(pd.tasks, 'PROJECT').assignee_email, ES1);

  // changing the ES re-assigns open tasks on the pro and its open projects
  gas.call('updatePro', { org_id: '9001', patch: { assigned_es_email: ES2 } });
  d = gas.call('getProDetail', { org_id: '9001' });
  assert.equal(esTask(d.tasks, 'PRO').assignee_email, ES2);
  pd = gas.call('getProjectDetail', { project_id: res.project.project_id });
  assert.equal(pd.project.es_email, ES2);
  assert.equal(esTask(pd.tasks, 'PROJECT').assignee_email, ES2);

  // clearing the ES hands open ES tasks back to the advisor
  gas.call('updatePro', { org_id: '9001', patch: { assigned_es_email: '' } });
  d = gas.call('getProDetail', { org_id: '9001' });
  assert.equal(esTask(d.tasks, 'PRO').assignee_email, ADV_A);
  pd = gas.call('getProjectDetail', { project_id: res.project.project_id });
  assert.equal(esTask(pd.tasks, 'PROJECT').assignee_email, ADV_A);

  // with ES still blank, an advisor change carries the fallback tasks along
  gas.call('updatePro', { org_id: '9001', patch: { assigned_advisor_email: ADV_B } });
  d = gas.call('getProDetail', { org_id: '9001' });
  assert.equal(esTask(d.tasks, 'PRO').assignee_email, ADV_B);

  // ES tasks show up in the ES's My Tasks
  gas.call('updatePro', { org_id: '9001', patch: { assigned_es_email: ES1 } });
  const boot = gas.call('bootstrap', {}, ES1);
  assert.ok(boot.myTasks.some(t => t.title === 'ES check-in PRO'));
});

test('My Tasks context: stage, docs, progress, past-stage flag; not needed leaves the list and unblocks', () => {
  const gas = fresh();
  gas.call('createPro', { fields: { org_id: '7301', business_name: 'Context Co', assigned_advisor_email: ADV_A, doc_collection_status: 'RECEIVED' } });
  const p = gas.call('createProject', { fields: { org_id: '7301', filing_type: 'F1040_SCHC', tax_year: 2025 } }).project;
  gas.call('createTask', { entity_type: 'PROJECT', entity_id: p.project_id, section: 'DOC_GATHERING', title: 'Doc check', assignee_email: ADV_A });
  const mine = () => gas.call('bootstrap', {}, ADV_A).myTasks.filter(t => t.entity_id === p.project_id);
  let list = mine();
  assert.ok(list.length > 0);
  const docTask = list.find(t => t.section === 'DOC_GATHERING');
  assert.equal(docTask.stage, 'IN_QUEUE');
  assert.equal(docTask.docs, 'RECEIVED');
  assert.ok(docTask.proj_total >= docTask.sec_total && docTask.sec_total > 0);
  assert.equal(docTask.past_stage, '', 'not past while in queue');
  // move the project on: earlier-stage tasks are flagged, extension work is not
  gas.call('updateProject', { project_id: p.project_id, patch: { pipeline_status: 'PREP' } });
  list = mine();
  const d1 = list.find(t => t.section === 'DOC_GATHERING');
  assert.equal(d1.past_stage, 'PREP');
  assert.equal(d1.stage, 'PREP');
  const ext = list.find(t => t.section === 'EXTENSION');
  if (ext) assert.equal(ext.past_stage, '');
  // not needed: reason in the audit log, leaves My Tasks, never DONE, no longer blocks
  const before = mine().length;
  const res = gas.call('setTaskStatus', { task_id: d1.task_id, status: 'SKIPPED', reason: 'docs came in weeks ago' });
  assert.equal(res.tasks.find(t => t.task_id === d1.task_id).status, 'SKIPPED');
  assert.equal(mine().length, before - 1);
  assert.ok(gas.ctx.Db.list('AuditLog').some(a => a.action === 'Marked task not needed' && a.to_value === 'docs came in weeks ago'));
  assert.equal(gas.ctx.Db.get('Tasks', d1.task_id).completed_at || '', '');
});

test('not needed: reason required, releases tasks waiting on it, can be undone', () => {
  const gas = fresh();
  gas.call('createPro', { fields: { org_id: '7302', business_name: 'Release Co', assigned_advisor_email: ADV_A } });
  const p = gas.call('createProject', { fields: { org_id: '7302', filing_type: 'F1040_SCHC', tax_year: 2025 } }).project;
  const a = gas.call('createTask', { entity_type: 'PROJECT', entity_id: p.project_id, section: 'GENERAL', title: 'First step', assignee_email: ADV_A });
  const b = gas.call('createTask', { entity_type: 'PROJECT', entity_id: p.project_id, section: 'GENERAL', title: 'Next step', assignee_email: ADV_A });
  gas.call('updateTask', { task_id: b.task_id, patch: { blocked_by: a.task_id } });
  const blocked = () => gas.call('bootstrap', {}, ADV_A).myTasks.find(t => t.task_id === b.task_id).blocked_count;
  assert.equal(blocked(), 1);
  assert.throws(() => gas.call('setTaskStatus', { task_id: a.task_id, status: 'SKIPPED' }), /reason/i);
  assert.throws(() => gas.call('setTaskStatus', { task_id: a.task_id, status: 'SKIPPED', reason: '   ' }), /reason/i);
  assert.equal(blocked(), 1, 'a refused change releases nothing');
  gas.call('setTaskStatus', { task_id: a.task_id, status: 'SKIPPED', reason: 'client has no extension' });
  assert.equal(blocked(), 0, 'next task is released');
  assert.ok(gas.ctx.Db.list('AuditLog').some(x => x.action === 'Marked task not needed' && x.to_value === 'client has no extension'));
  gas.call('setTaskStatus', { task_id: a.task_id, status: 'NOT_STARTED' });
  assert.equal(blocked(), 1, 'undo puts the wait back');
});

test('bookkeeper reassign: one-time move of unassigned BK tasks to ES / advisor, audited, idempotent', () => {
  const gas = fresh();
  const ES1 = 'erin.es@housecallpro.com';
  const idSheet = gas.spreadsheet().getSheetByName('Identity');
  const h = idSheet.data[0];
  idSheet.data.push(h.map(c => ({ name: 'Erin ES', email: ES1, active: 'TRUE', roles: 'ES', accepting_new: 'FALSE' })[c] ?? ''));
  gas.ctx.Db.clearCache();
  gas.call('createPro', { fields: { org_id: '7001', business_name: 'BK Co', assigned_advisor_email: ADV_A } });
  gas.call('createPro', { fields: { org_id: '7002', business_name: 'Archived Co', assigned_advisor_email: ADV_B } });
  const p1 = gas.call('createProject', { fields: { org_id: '7001', filing_type: 'F1040_SCHC', tax_year: 2025 } }).project;
  const p2 = gas.call('createProject', { fields: { org_id: '7002', filing_type: 'F1040_SCHC', tax_year: 2025 } }).project;
  // templates: one ES task, one advisor task, both created as old BK-role tasks
  const esT = gas.call('saveTemplate', { template: { scope: 'PROJECT', title: 'BK es-task', section: 'DOC_GATHERING', default_role: 'ES', due_anchor: 'PROJECT_START', offset_days: 1 } });
  const advT = gas.call('saveTemplate', { template: { scope: 'PROJECT', title: 'BK adv-task', section: 'DOC_GATHERING', default_role: 'ADVISOR', due_anchor: 'PROJECT_START', offset_days: 1 } });
  const mk = (proj, tp, over = {}) => gas.ctx.Db.insert('Tasks', Object.assign({
    task_id: gas.ctx.uid_('T'), entity_type: 'PROJECT', entity_id: proj, section: 'DOC_GATHERING', title: tp.title, assignee_email: '', assignee_role: 'BK',
    status: 'NOT_STARTED', sort_order: 99, template_id: tp.template_id }, over));
  const a = mk(p1.project_id, esT), b = mk(p1.project_id, advT);
  const done = mk(p1.project_id, esT, { status: 'DONE' });
  const mine = mk(p1.project_id, esT, { assignee_email: PREP });
  const orphan = mk(p1.project_id, { title: 'No template', template_id: '' });
  const arch = mk(p2.project_id, advT);
  gas.call('archiveProject', { project_id: p2.project_id, reason: 'test' });

  assert.equal(gas.raw('bkReassignPreview', {}, ADV_A).code, 'FORBIDDEN');
  const pv = gas.call('bkReassignPreview', {});
  assert.equal(pv.count, 2);
  assert.equal(pv.by_role.ES, 1);
  assert.equal(pv.by_role.ADVISOR, 1);
  assert.equal(pv.skipped.no_template, 1);
  assert.ok(pv.skipped.archived >= 1);

  const r = gas.call('bkReassign', {});
  assert.equal(r.changed, 2);
  assert.equal(r.remaining, 0);
  const row = id => gas.ctx.Db.get('Tasks', id);
  assert.equal(row(a.task_id).assignee_role, 'ES');
  assert.equal(row(a.task_id).assignee_email, ES1);
  assert.equal(row(b.task_id).assignee_role, 'ADVISOR');
  assert.equal(row(b.task_id).assignee_email, ADV_A);
  assert.equal(row(done.task_id).assignee_role, 'BK', 'done tasks untouched');
  assert.equal(row(mine.task_id).assignee_email, PREP, 'already-assigned tasks untouched');
  assert.ok(!row(orphan.task_id).assignee_email);
  assert.equal(row(arch.task_id).assignee_role, 'BK');
  assert.equal(gas.ctx.Db.list('AuditLog').filter(x => /Reassigned bookkeeper task/.test(x.action)).length, 2);
  // idempotent
  assert.equal(gas.call('bkReassignPreview', {}).count, 0);
  assert.equal(gas.call('bkReassign', {}).changed, 0);
});

test('bookkeeper reassign: ES tasks wait when the roster has no single ES; pro field is opt-in', () => {
  const gas = fresh();
  gas.call('createPro', { fields: { org_id: '7101', business_name: 'No ES Co', assigned_advisor_email: ADV_A } });
  const p = gas.call('createProject', { fields: { org_id: '7101', filing_type: 'F1040_SCHC', tax_year: 2025 } }).project;
  const tp = gas.call('saveTemplate', { template: { scope: 'PROJECT', title: 'BK es-task', section: 'DOC_GATHERING', default_role: 'ES', due_anchor: 'PROJECT_START', offset_days: 1 } });
  const t = gas.ctx.Db.insert('Tasks', { task_id: gas.ctx.uid_('T'), entity_type: 'PROJECT', entity_id: p.project_id, section: 'DOC_GATHERING', title: tp.title, assignee_email: '', assignee_role: 'BK', status: 'NOT_STARTED', sort_order: 99, template_id: tp.template_id });
  let pv = gas.call('bkReassignPreview', {});
  assert.equal(pv.count, 0);
  assert.equal(pv.held_es, 1);
  const idSheet = gas.spreadsheet().getSheetByName('Identity');
  const h = idSheet.data[0];
  idSheet.data.push(h.map(c => ({ name: 'Erin ES', email: 'erin.es@housecallpro.com', active: 'TRUE', roles: 'ES' })[c] ?? ''));
  gas.ctx.Db.clearCache();
  pv = gas.call('bkReassignPreview', { setProFields: true });
  assert.equal(pv.count, 1);
  assert.equal(pv.pros_to_set, 1);
  const r = gas.call('bkReassign', { setProFields: true });
  assert.equal(r.pros_set, 1);
  assert.equal(gas.ctx.Db.get('Pros', '7101').assigned_es_email, 'erin.es@housecallpro.com');
  assert.equal(gas.ctx.Db.get('Tasks', t.task_id).assignee_email, 'erin.es@housecallpro.com');
});

/* ------------------------------------------------------------------ */

test('restore: brings back the full task set with later steps waiting; dating option; preview writes nothing; done steps stay; undo removes', () => {
  const gas = fresh();
  gas.call('releaseApply', {}); // templates follow the release order
  gas.call('createPro', { fields: { org_id: '8101', business_name: 'Rest A', lifecycle_status: 'ONBOARDED', assigned_advisor_email: ADV_A } });
  const p = gas.call('createProject', { fields: { org_id: '8101', filing_type: 'F1040', tax_year: YR, tax_advisor_email: ADV_A } }).project;
  const tasksOf = () => gas.ctx.Db.where('Tasks', t => t.entity_id === p.project_id);
  const all = tasksOf();
  const doneKeep = all.find(t => t.section === 'EXTENSION');
  gas.ctx.Db.update('Tasks', doneKeep.task_id, { status: 'DONE' });
  // old cleanup: everything else is gone
  gas.ctx.Db.removeMany('Tasks', all.filter(t => t.task_id !== doneKeep.task_id).map(t => t.task_id));
  assert.equal(tasksOf().length, 1);
  const pv = gas.call('restorePreview', {});
  assert.equal(pv.totals.projects, 1);
  assert.equal(tasksOf().length, 1, 'preview wrote nothing');
  const run = gas.call('restoreApply', { mode: 'TODAY' });
  assert.equal(run.projects, 1);
  const after = tasksOf();
  assert.ok(after.some(t => t.section === 'PREP') && after.some(t => t.section === 'FILING_DELIVERY'), 'later sections come back too');
  const prepT = after.filter(t => t.section === 'PREP');
  assert.ok(prepT.every(t => t.due_anchor === 'RELEASED' && !t.due_date && t.blocked_by), 'prep comes back waiting');
  assert.ok(after.filter(t => t.due_anchor === 'PROJECT_START').every(t => t.due_date >= gas.ctx.todayIso_()), 'dated from the day it is applied');
  assert.equal(after.filter(t => t.template_id === doneKeep.template_id).length, 1, 'the done step is not duplicated');
  const review = after.find(t => /review documents for quality/i.test(t.title));
  const thanks = after.find(t => /thanking for documents/i.test(t.title));
  assert.ok(review && review.due_date && thanks && !thanks.due_date && thanks.blocked_by.includes(review.task_id), 'thank-you email waits for the review');
  assert.equal(gas.call('restorePreview', {}).totals.projects, 0, 'second run is a no-op');
  const undo = gas.call('restoreUndo', {});
  assert.equal(tasksOf().length, 1);
  assert.equal(undo.removed, run.tasks);
  // dating from the project start instead
  gas.call('restoreApply', { mode: 'PROJECT_START' });
  const rev = tasksOf().find(t => /review documents for quality/i.test(t.title));
  assert.equal(rev.due_date, gas.ctx.addDays_(p.project_start_date, rev.offset_days));
});

test('waiting tasks stay out of My Tasks, the morning digest and overdue counts, and show in the project', () => {
  const gas = fresh();
  gas.call('releaseApply', {});
  gas.call('createPro', { fields: { org_id: '8201', business_name: 'Wait Co', assigned_advisor_email: ADV_A } });
  const p = gas.call('createProject', { fields: { org_id: '8201', filing_type: 'F1040', tax_year: YR, tax_advisor_email: ADV_A, tax_preparer_email: PREP } }).project;
  const tasks = () => gas.ctx.Db.where('Tasks', t => t.entity_id === p.project_id);
  const prep = tasks().find(t => t.section === 'PREP');
  const past = gas.ctx.addDays_(gas.ctx.todayIso_(), -3);
  assert.ok(prep.blocked_by && prep.due_anchor === 'RELEASED');
  // even with a stale date and an owner, it is held back from the daily lists
  gas.ctx.Db.update('Tasks', prep.task_id, { assignee_email: PREP, due_date: past });
  const mine = asUser(gas, PREP, () => gas.call('bootstrap', {})).myTasks.map(t => t.task_id);
  assert.ok(!mine.includes(prep.task_id), 'not in My Tasks');
  assert.doesNotMatch(gas.call('digestPreview', {}, PREP).text, new RegExp(prep.title.replace(/[^\w ]/g, '.')), 'not in the morning digest');
  assert.equal((gas.ctx.Game.scores().people.find(x => x.email === PREP) || { stats: {} }).stats.overdue_open || 0, 0, 'not an overdue task');
  // still in the project's task list
  assert.ok(gas.call('getProjectDetail', { project_id: p.project_id }).tasks.some(t => t.task_id === prep.task_id));
});

test('hold a tax year: its later steps leave My Tasks, the digest and overdue counts; document gathering stays; clearing brings them back', () => {
  const gas = fresh();
  gas.call('createPro', { fields: { org_id: '8301', business_name: 'Hold Co', assigned_advisor_email: ADV_A } });
  const p = gas.call('createProject', { fields: { org_id: '8301', filing_type: 'F1040', tax_year: 2026, tax_advisor_email: ADV_A, tax_preparer_email: PREP } }).project;
  const other = gas.call('createProject', { fields: { org_id: '8301', filing_type: 'F1040', tax_year: 2025, tax_advisor_email: ADV_A, tax_preparer_email: PREP } }).project;
  const past = gas.ctx.addDays_(gas.ctx.todayIso_(), -3);
  const tasks = (proj) => gas.ctx.Db.where('Tasks', t => t.entity_id === proj.project_id);
  const pick = (proj, sec) => tasks(proj).find(t => t.section === sec && !t.parent_task_id);
  // give a doc gathering task and a prep task (not waiting) to the preparer, both overdue
  const dg = pick(p, 'DOC_GATHERING'), prep = pick(p, 'PREP'), prep25 = pick(other, 'PREP');
  const ext = tasks(p).find(t => /determine if extension/i.test(t.title));
  [dg, prep, prep25, ext].forEach(t => gas.ctx.Db.update('Tasks', t.task_id, { assignee_email: PREP, due_date: past }));
  gas.ctx.Db.update('Projects', other.project_id, { pipeline_status: 'COMPLETE' }); // an open 2025 return would make 2026 wait on it (separate rule)
  const mine = () => asUser(gas, PREP, () => gas.call('bootstrap', {})).myTasks.map(t => t.task_id);
  assert.ok(mine().includes(prep.task_id), 'before: later steps show');
  const pv = gas.call('holdPreview', { years: '2026' });
  assert.ok(pv.tasks >= 3 && pv.by_section.some(x => x.section === 'PREP') && !pv.by_section.some(x => x.section === 'DOC_GATHERING'));
  assert.ok(mine().includes(prep.task_id));
  assert.equal(gas.raw('saveSettings', { settings: { daily_hold_years: '20x6' } }).code, 'VALIDATION');
  const overdueIn = () => Number((gas.call('digestPreview', {}, PREP).text.match(/(\d+) overdue/) || [0, 0])[1]);
  assert.equal(overdueIn(), 4);
  gas.call('saveSettings', { settings: { daily_hold_years: '2026' } });
  assert.equal(gas.call('getSettings', {}).hold_years, '2026');
  const now = mine();
  assert.ok(!now.includes(prep.task_id), 'prep of the held year leaves My Tasks');
  assert.ok(now.includes(dg.task_id) && now.includes(ext.task_id), 'document gathering and the extension decision stay');
  assert.ok(now.includes(prep25.task_id), 'other tax years are untouched');
  assert.equal(overdueIn(), 3, 'the digest drops the held later step');
  assert.ok(gas.call('getProjectDetail', { project_id: p.project_id }).tasks.some(t => t.task_id === prep.task_id), 'still in the project');
  gas.call('saveSettings', { settings: { daily_hold_years: '' } });
  assert.ok(mine().includes(prep.task_id), 'clearing brings them back');
});

test('start date fix: wrong early start dates move to the creation day, tasks re-date, done tasks stay, undo puts it back', () => {
  const gas = fresh();
  gas.call('createPro', { fields: { org_id: '8401', business_name: 'Start Co', assigned_advisor_email: ADV_A } });
  const bad = gas.call('createProject', { fields: { org_id: '8401', filing_type: 'F1040', tax_year: YR, project_start_date: (YR - 2) + '-01-01' } }).project;
  const ok = gas.call('createProject', { fields: { org_id: '8401', filing_type: 'S_CORP', tax_year: YR - 1 } }).project;
  gas.call('createProject', { fields: { org_id: '8401', filing_type: 'PARTNERSHIP', tax_year: YR - 1, project_start_date: (YR - 1) + '-01-01' } }); // older year: left alone
  const tasksOf = (p) => gas.ctx.Db.where('Tasks', t => t.entity_id === p.project_id);
  const first = () => tasksOf(bad).find(t => /review status of inha/i.test(t.title));
  const doneT = tasksOf(bad).find(t => /check doc request/i.test(t.title));
  gas.ctx.Db.update('Tasks', doneT.task_id, { status: 'DONE' });
  const doneDue = gas.ctx.Db.get('Tasks', doneT.task_id).due_date;
  assert.equal(first().due_date, (YR - 2) + '-01-01');
  const pv = gas.call('startFixPreview', {});
  assert.deepEqual(pv.rows.map(r => r.project_id), [bad.project_id], 'only the suspect project');
  assert.equal(first().due_date, (YR - 2) + '-01-01', 'preview wrote nothing');
  const run = gas.call('startFixApply', {});
  assert.equal(run.projects, 1);
  const created = String(gas.ctx.Db.get('Projects', bad.project_id).created_at).slice(0, 10);
  assert.equal(gas.ctx.Db.get('Projects', bad.project_id).project_start_date, created);
  assert.equal(first().due_date, created);
  assert.equal(gas.ctx.Db.get('Tasks', doneT.task_id).due_date, doneDue, 'done task keeps its date');
  assert.equal(gas.call('startFixPreview', {}).totals.projects, 0, 'second run is a no-op');
  const undo = gas.call('startFixUndo', {});
  assert.equal(undo.projects, 1);
  assert.equal(first().due_date, (YR - 2) + '-01-01');
  assert.equal(gas.call('startFixApply', { mode: 'TODAY' }).projects, 1, 'today mode moves the start to today');
  assert.equal(first().due_date, gas.ctx.todayIso_());
});

test('release order: later steps wait for the step before; preview then apply; release dates them; undo', () => {
  const gas = fresh();
  gas.call('createPro', { fields: { org_id: '8001', business_name: 'Rel A', lifecycle_status: 'ONBOARDED', assigned_advisor_email: ADV_A } });
  gas.call('createPro', { fields: { org_id: '8002', business_name: 'Rel B', lifecycle_status: 'ONBOARDED', assigned_advisor_email: ADV_A } });
  const mk = (org, extra) => gas.call('createProject', { fields: { org_id: org, filing_type: 'F1040', tax_year: YR, tax_advisor_email: ADV_A, ...(extra || {}) } }).project;
  const a = mk('8001');
  const tasksOf = (p) => gas.ctx.Db.where('Tasks', t => t.entity_id === p.project_id);
  const bySec = (p, sec) => tasksOf(p).filter(t => t.section === sec);
  const title = (p, re) => tasksOf(p).find(t => re.test(t.title));
  // a new project starts today: early tasks are dated
  assert.equal(a.project_start_date, gas.ctx.todayIso_());
  assert.ok(bySec(a, 'DOC_GATHERING').every(t => t.due_date));
  const before = tasksOf(a).map(t => t.due_anchor + t.due_date + t.blocked_by).join();

  const pv = gas.call('releasePreview', {});
  assert.equal(pv.missing.length, 0);
  assert.deepEqual(pv.rows.map(r => r.project_id), [a.project_id]);
  assert.ok(pv.totals.tasks > 10 && pv.totals.templates > 5);
  assert.equal(tasksOf(a).map(t => t.due_anchor + t.due_date + t.blocked_by).join(), before, 'preview wrote nothing');

  const run = gas.call('releaseApply', {});
  assert.equal(run.projects, 1);
  const review = title(a, /review documents for quality/i);
  const prep = bySec(a, 'PREP');
  const thanks = title(a, /thanking for documents/i);
  assert.ok(thanks.due_anchor === 'RELEASED' && !thanks.due_date && thanks.blocked_by.includes(review.task_id), 'the thank-you email waits for the document review');
  assert.ok(prep.length > 3 && prep.every(t => t.due_anchor === 'RELEASED' && !t.due_date && t.blocked_by.includes(review.task_id)));
  assert.ok(bySec(a, 'DOC_GATHERING').filter(t => !/thanking/i.test(t.title)).every(t => t.due_anchor === 'PROJECT_START' && t.due_date), 'other doc gathering untouched');
  assert.ok(bySec(a, 'EXTENSION').every(t => t.due_date), 'extension untouched');
  assert.ok(bySec(a, 'FILING_DELIVERY').every(t => t.due_anchor === 'EFILE_DATE'), 'filing stays on the e-file date');
  assert.equal(gas.call('releasePreview', {}).totals.tasks, 0, 'second run is a no-op');

  // held tasks stay out of My Tasks; early ones show
  const held = prep[0];
  const early = bySec(a, 'DOC_GATHERING')[0];
  gas.ctx.Db.update('Tasks', held.task_id, { assignee_email: ADV_A });
  gas.ctx.Db.update('Tasks', early.task_id, { assignee_email: ADV_A });
  const mine = () => asUser(gas, ADV_A, () => gas.call('bootstrap', {})).myTasks.map(t => t.task_id);
  assert.ok(!mine().includes(held.task_id));
  assert.ok(mine().includes(early.task_id));

  // finishing the document review releases prep and dates it from today
  gas.call('setTaskStatus', { task_id: review.task_id, status: 'DONE' });
  const released = tasksOf(a).filter(t => t.section === 'PREP');
  assert.ok(released.every(t => t.due_date >= gas.ctx.todayIso_()));
  assert.ok(gas.ctx.Db.get('Tasks', thanks.task_id).due_date, 'thank-you email is dated once the review is done');
  assert.ok(mine().includes(held.task_id));
  // the next step is still held until the one before it is done
  const self = title(a, /self-review and submit/i);
  const peer = title(a, /peer review verification/i);
  assert.ok(peer.blocked_by.includes(self.task_id) && !peer.due_date);
  const client = bySec(a, 'CLIENT_REVIEW');
  assert.ok(client.every(t => !t.due_date));
  // "not needed" releases too
  gas.call('setTaskStatus', { task_id: self.task_id, status: 'SKIPPED', reason: 'skipped' });
  assert.ok(gas.ctx.Db.get('Tasks', peer.task_id).due_date);

  // a new project follows the changed templates
  const c = mk('8002', { tax_year: YR + 1 });
  assert.ok(bySec(c, 'PREP').every(t => t.due_anchor === 'RELEASED' && !t.due_date && t.blocked_by));

  // undo puts it all back on project start
  const u = gas.call('releaseUndo', {});
  assert.ok(u.templates > 5);
  const c2 = tasksOf(c).filter(t => t.section === 'PREP');
  assert.ok(c2.every(t => t.due_anchor === 'PROJECT_START' && t.due_date && !t.blocked_by));
  assert.equal(gas.raw('releaseApply', {}, PREP).code, 'FORBIDDEN');
});

test('snooze: 1 to 5 days with a logged action, only on the document check / client call / 8879; returns on its date; report', () => {
  const gas = fresh();
  gas.call('createPro', { fields: { org_id: '8301', business_name: 'Snooze Co', lifecycle_status: 'ONBOARDED', assigned_advisor_email: ADV_A } });
  const p = gas.call('createProject', { fields: { org_id: '8301', filing_type: 'F1040', tax_year: YR, tax_advisor_email: ADV_A } }).project;
  const tasks = gas.ctx.Db.where('Tasks', t => t.entity_id === p.project_id);
  const check = tasks.find(t => /check doc request/i.test(t.title));
  const other = tasks.find(t => /have doc collection call/i.test(t.title));
  gas.ctx.Db.update('Tasks', check.task_id, { assignee_email: ADV_A });
  const mine = () => asUser(gas, ADV_A, () => gas.call('bootstrap', {}));
  assert.ok(mine().myTasks.some(t => t.task_id === check.task_id));
  // validation
  assert.throws(() => gas.call('snoozeTask', { task_id: check.task_id, days: 6, action: 'CALL' }, ADV_A), /1 to 5/);
  assert.throws(() => gas.call('snoozeTask', { task_id: check.task_id, days: 3, action: '' }, ADV_A), /what you did/);
  assert.throws(() => gas.call('snoozeTask', { task_id: other.task_id, days: 3, action: 'CALL' }, ADV_A), /can't be snoozed/);
  assert.equal(gas.raw('snoozeTask', { task_id: check.task_id, days: 3, action: 'CALL' }, PREP).code, 'FORBIDDEN');
  // snooze: leaves My Tasks, shows under Snoozed, report lists it
  gas.call('snoozeTask', { task_id: check.task_id, days: 3, action: 'TEXT', note: 'waiting on 1099s' }, ADV_A);
  const b = mine();
  assert.ok(!b.myTasks.some(t => t.task_id === check.task_id));
  assert.ok(b.snoozed_mine.some(t => t.task_id === check.task_id));
  const rep = gas.call('snoozedReport', {});
  assert.equal(rep.rows.length, 1);
  assert.equal(rep.rows[0].returns, gas.ctx.addDays_(gas.ctx.todayIso_(), 3));
  assert.match(rep.rows[0].last_action, /Sent a text: waiting on 1099s/);
  assert.ok(gas.ctx.Db.where('AuditLog', r => r.action === 'Snoozed task' && r.entity_id === p.project_id).length === 1);
  // it comes back on its date by itself
  gas.ctx.Db.update('Tasks', check.task_id, { snoozed_until: gas.ctx.addDays_(gas.ctx.todayIso_(), -1) });
  assert.ok(mine().myTasks.some(t => t.task_id === check.task_id));
  // bring back now
  gas.call('snoozeTask', { task_id: check.task_id, days: 1, action: 'MESSAGE' }, ADV_A);
  gas.call('unsnoozeTask', { task_id: check.task_id }, ADV_A);
  assert.ok(mine().myTasks.some(t => t.task_id === check.task_id));
});

test('detach: a pending cancellation card shows the pro as Pending detach; keep or withdraw restores the old status', () => {
  const gas = fresh();
  gas.call('createPro', { fields: { org_id: '9001', business_name: 'Detach Co', lifecycle_status: 'ACTIVE_PROJECT', assigned_advisor_email: ADV_A } });
  gas.call('createPro', { fields: { org_id: '9002', business_name: 'Keep Co', lifecycle_status: 'ONBOARDED', assigned_advisor_email: ADV_A } });
  const header = ['Status', 'Sub-Status', 'Account Name', 'Org ID'];
  const id = gas.addSpreadsheet('Retention', [{ name: 'Tax', data: [header, ['Closed', 'Lost', 'Detach Co', '9001'], ['Closed', 'Lost', 'Keep Co', '9002']], sheetId: 5 }]);
  gas.call('saveSettings', { settings: { churn_sheet_id: `https://docs.google.com/spreadsheets/d/${id}/edit#gid=5` } });
  assert.equal(gas.call('churnRun', {}).asked, 2);
  const life = (o) => gas.ctx.Db.get('Pros', o).lifecycle_status;
  assert.equal(life('9001'), 'PENDING_DETACH');
  assert.equal(life('9002'), 'PENDING_DETACH');
  assert.equal(gas.ctx.LABELS.LIFECYCLE_STATUS.PENDING_DETACH, 'Pending detach');
  assert.equal(gas.ctx.LABELS.LIFECYCLE_STATUS.DETACH, 'Detach');
  // the advisor keeps one: the old status comes back
  gas.call('keepPro', { id: 'CANCEL-9002-1' }, ADV_A);
  assert.equal(life('9002'), 'ONBOARDED');
  // confirming archives; the pro becomes Detach
  gas.call('confirmCancellation', { id: 'CANCEL-9001-1' }, ADV_A);
  assert.equal(life('9001'), 'DETACH');
  assert.ok(gas.ctx.Db.get('Pros', '9001').archived);
  // restoring from the Archive puts the lifecycle on Advisory only, with an audit row
  gas.call('restorePro', { org_id: '9001' });
  assert.equal(life('9001'), 'ADVISORY_ONLY');
  assert.ok(!gas.ctx.Db.get('Pros', '9001').archived);
  assert.ok(gas.ctx.Db.where('AuditLog', r => r.entity_id === '9001' && r.action === 'Lifecycle reset on restore').length === 1);
});

test('last activity: people reset the clock, bulk cards do not, pro notes touch all open projects, backfill runs once', () => {
  const gas = fresh();
  gas.call('createPro', { fields: { org_id: '8601', business_name: 'Idle Co', assigned_advisor_email: ADV_A } });
  const a = gas.call('createProject', { fields: { org_id: '8601', filing_type: 'F1040', tax_year: YR } }).project;
  const b = gas.call('createProject', { fields: { org_id: '8601', filing_type: 'S_CORP', tax_year: YR } }).project;
  const at = (p) => gas.ctx.Db.get('Projects', p.project_id).last_activity_at || '';
  const OLD = '2020-01-01T00:00:00.000Z';
  const age = () => [a, b].forEach(p => gas.ctx.Db.update('Projects', p.project_id, { last_activity_at: OLD }, null, { system: true }));
  assert.ok(at(a) && at(b), 'creating a project stamps it');
  // each of these counts
  const counts = {
    'edit a field': () => gas.call('updateProject', { project_id: a.project_id, patch: { states_covered: 'CO' }, row_version: gas.ctx.Db.get('Projects', a.project_id).row_version }),
    'change the stage': () => gas.call('updateProject', { project_id: a.project_id, patch: { pipeline_status: 'PREP' }, row_version: gas.ctx.Db.get('Projects', a.project_id).row_version }),
    'complete a task': () => { const t = gas.ctx.Db.where('Tasks', x => x.entity_id === a.project_id && x.status !== 'DONE' && !x.blocked_by)[0]; gas.call('setTaskStatus', { task_id: t.task_id, status: 'DONE', row_version: t.row_version }); },
    'add a project note': () => gas.call('addNote', { entity_type: 'PROJECT', entity_id: a.project_id, body: 'hello' }),
    'add an outstanding item': () => gas.call('addOutstanding', { project_id: a.project_id, item: 'W-2' }),
  };
  Object.keys(counts).forEach(k => { age(); const r = gas.ctx.Db.get('Projects', a.project_id).row_version; counts[k](); assert.notEqual(at(a), OLD, k + ' resets the clock'); assert.equal(at(b), OLD, k + ' leaves other projects alone'); });
  // a note on the pro (a logged call) touches every open project of that pro
  age(); gas.call('addNote', { entity_type: 'PRO', entity_id: '8601', body: 'called' });
  assert.ok(at(a) !== OLD && at(b) !== OLD, 'pro note touches all its projects');
  // bookkeeping write: no row_version bump
  const v = gas.ctx.Db.get('Projects', b.project_id).row_version;
  gas.call('addNote', { entity_type: 'PROJECT', entity_id: b.project_id, body: 'x' });
  assert.equal(gas.ctx.Db.get('Projects', b.project_id).row_version, v, 'stamping does not bump row_version');
  // viewing and bulk cards do not count
  age(); gas.call('getProjectDetail', { project_id: a.project_id }); gas.call('bootstrap', {});
  assert.equal(at(a), OLD, 'viewing does not count');
  gas.call('startFixApply', { mode: 'TODAY' });
  gas.call('releaseApply', {});
  assert.equal(at(a), OLD, 'bulk cards do not count');
  // threshold
  assert.equal(gas.call('bootstrap', {}).stale.amber, 45);
  assert.equal(gas.call('bootstrap', {}).stale.deep, 60);
  gas.call('saveSettings', { settings: { stale_days: 30, stale_deep_days: 50 } });
  assert.equal(gas.call('bootstrap', {}).stale.deep, 50);
  assert.throws(() => { const r = gas.call('saveSettings', { settings: { stale_days: 40, stale_deep_days: 40 } }); if (r && r.ok === false) throw new Error(r.error); });
  assert.throws(() => { const r = gas.call('saveSettings', { settings: { stale_days: 2 } }); if (r && r.ok === false) throw new Error(r.error); });
  // backfill: from audit log, skipping bulk rows, only once
  gas.ctx.Db.update('Projects', a.project_id, { last_activity_at: '' }, null, { system: true });
  gas.ctx.Audit.log('PROJECT', a.project_id, 'Later steps now wait for the step before', 'tasks', '', '1');
  const pv = gas.call('activityPreview', {});
  assert.ok(pv.projects >= 1);
  const res = gas.call('activityBackfill', {});
  assert.ok(res.projects >= 1);
  assert.ok(at(a) && at(a) < '2999', 'backfilled');
  assert.throws(() => { gas.call('activityBackfill', {}); });
});

test('stage rule: later dated steps stay off My Tasks until the project reaches them or their date is near; restore can be limited to a year', () => {
  const gas = fresh();
  gas.call('createPro', { fields: { org_id: '8701', business_name: 'Stage Co', assigned_advisor_email: ADV_A } });
  const p = gas.call('createProject', { fields: { org_id: '8701', filing_type: 'F1040', tax_year: YR, tax_advisor_email: ADV_A, tax_preparer_email: PREP } }).project;
  const tasks = () => gas.ctx.Db.where('Tasks', t => t.entity_id === p.project_id);
  const filing = tasks().find(t => t.title === 'E-file return');
  const ext = tasks().find(t => /File extension/i.test(t.title));
  const dg = tasks().find(t => t.section === 'DOC_GATHERING' && !t.blocked_by);
  const today = gas.ctx.todayIso_();
  const set = (t, d) => gas.ctx.Db.update('Tasks', t.task_id, { assignee_email: PREP, due_date: d });
  set(filing, gas.ctx.addDays_(today, 90)); set(ext, gas.ctx.addDays_(today, 90)); set(dg, gas.ctx.addDays_(today, 5));
  const mine = () => asUser(gas, PREP, () => gas.call('bootstrap', {})).myTasks.map(t => t.task_id);
  let m = mine();
  assert.ok(m.includes(dg.task_id), 'doc gathering shows');
  assert.ok(!m.includes(filing.task_id), 'filing 90 days out stays in the project');
  assert.ok(!m.includes(ext.task_id), 'extension 90 days out stays in the project');
  set(ext, gas.ctx.addDays_(today, 10));
  assert.ok(mine().includes(ext.task_id), 'extension within two weeks shows');
  set(ext, gas.ctx.addDays_(today, 90));
  set(filing, gas.ctx.addDays_(today, 10));
  assert.ok(mine().includes(filing.task_id), 'filing within two weeks shows');
  set(filing, gas.ctx.addDays_(today, 90));
  const cur = gas.ctx.Db.get('Projects', p.project_id);
  gas.call('updateProject', { project_id: p.project_id, patch: { pipeline_status: 'FILING_DELIVERY' }, row_version: cur.row_version });
  assert.ok(mine().includes(filing.task_id), 'shows once the project reaches filing');
  // restore limited to one year
  gas.call('createPro', { fields: { org_id: '8702', business_name: 'Empty Co', assigned_advisor_email: ADV_A } });
  const a = gas.call('createProject', { fields: { org_id: '8702', filing_type: 'F1040', tax_year: YR } }).project;
  const b = gas.call('createProject', { fields: { org_id: '8702', filing_type: 'F1040', tax_year: YR - 1 } }).project;
  [a, b].forEach(x => gas.ctx.Db.removeMany('Tasks', gas.ctx.Db.where('Tasks', t => t.entity_id === x.project_id).map(t => t.task_id)));
  const all = gas.call('restorePreview', {});
  const one = gas.call('restorePreview', { mode: 'TODAY', year: String(YR) });
  assert.ok(all.totals.projects >= 2 && one.totals.projects === 1 && one.rows[0].project_id === a.project_id);
  assert.equal(gas.raw('restorePreview', { year: '26' }).code, 'VALIDATION');
  gas.call('restoreApply', { mode: 'TODAY', year: String(YR) });
  assert.ok(gas.ctx.Db.where('Tasks', t => t.entity_id === a.project_id).length > 0);
  assert.equal(gas.ctx.Db.where('Tasks', t => t.entity_id === b.project_id).length, 0, 'other year untouched');
});


test('possible detach: tag only from the billing feed, review card, keep/confirm, stale feed, archive cascade', () => {
  const gas = fresh();
  const iso = (d) => d.toISOString().slice(0, 10);
  const today = iso(new Date());
  const ago = (n) => iso(new Date(Date.now() - n * 86400000));
  const mk = (org) => gas.call('createPro', { fields: { org_id: org, business_name: 'Co ' + org, assigned_advisor_email: ADV_A } });
  ['21', '22', '23', '24', '25', '26'].forEach(mk);
  const H = ['Organization ID', 'Plan Name', 'Plan Type', 'Plan Start Date', 'Plan End Date', 'Status'];
  const feed = (rows, acct) => {
    const tabs = [{ name: 'Tax - Data Feed', data: [H, ...rows] }];
    if (acct) tabs.push({ name: 'Accounting - Data Feed', data: [H, ...acct] });
    const id = gas.addSpreadsheet('Billing feed', tabs);
    gas.call('saveSettings', { settings: { billing_sheet_id: id } });
  };
  feed([
    [21, 'Tax', 'x', '2025-01-01', ago(200), 'Historical'],          // tax ended, accounting ended
    [22, 'Tax', 'x', '2025-01-01', ago(100), 'Historical'],          // tax-only drop
    [23, 'Tax', 'x', '2025-01-01', today, 'Current'],                // still active
    [24, 'Tax', 'x', '2025-01-01', ago(300), 'Historical'],          // ended, then a new current plan
    [24, 'Tax', 'x', ago(250), today, 'Current'],
    // 25 has no tax row (onboarding)
  ], [
    [21, 'Acct', 'x', '2025-01-01', ago(210), 'Historical'],
    [22, 'Acct', 'x', '2025-01-01', today, 'Current'],
  ]);
  const pv = gas.call('planFlagPreview', {});
  assert.equal(pv.stale, false);
  assert.deepEqual(pv.to_flag.map(c => c.org_id).sort(), ['21', '22']);
  assert.match(pv.to_flag.find(c => c.org_id === '21').detail, /Accounting: ended/);
  assert.match(pv.to_flag.find(c => c.org_id === '22').detail, /Accounting: is still active/);
  assert.ok(gas.call('bootstrap', {}).pros.every(p => !p.possible_detach), 'preview writes nothing');
  assert.equal(gas.call('bootstrap', {}).cancel_reviews.length, 0);
  const r = gas.call('planFlagRun', {});
  assert.equal(r.flagged, 2);
  const boot = gas.call('bootstrap', {});
  const p21 = boot.pros.find(p => p.org_id === '21');
  assert.ok(p21.possible_detach);
  assert.notEqual(p21.lifecycle_status, 'PENDING_DETACH', 'tag only, never pending detach');
  assert.equal(boot.cancel_reviews.filter(c => c.source === 'PLAN').length, 2);
  assert.ok(gas.call('bootstrap', {}, ADV_A).cancel_reviews.length === 2, 'advisor sees the cards');
  assert.equal(gas.ctx.churnTrigger(), null, 'daily churn run stays off, but the flag run happens');
  assert.equal(gas.call('planFlagPreview', {}).to_flag.length, 0, 'running again raises nothing twice');
  // keep: tag cleared, not raised again, pro untouched
  const c22 = boot.cancel_reviews.find(c => c.org_id === '22');
  gas.call('keepPro', { id: c22.review_id }, ADV_A);
  let b2 = gas.call('bootstrap', {});
  assert.ok(!b2.pros.find(p => p.org_id === '22').possible_detach);
  assert.ok(!b2.pros.find(p => p.org_id === '22').archived);
  assert.equal(gas.call('planFlagPreview', {}).to_flag.length, 0, 'kept: not raised again for the same end date');
  // confirm: detach + archive pro and open returns
  const pr = gas.call('createProject', { fields: { org_id: '21', filing_type: 'F1040', tax_year: YR - 1 } }).project;
  const c21 = b2.cancel_reviews.find(c => c.org_id === '21');
  gas.call('confirmCancellation', { id: c21.review_id }, ADV_A);
  b2 = gas.call('bootstrap', {});
  const q = b2.pros.find(p => p.org_id === '21');
  assert.equal(q.lifecycle_status, 'DETACH'); assert.ok(q.archived); assert.equal(q.possible_detach || '', '');
  assert.ok(b2.projects.find(x => x.project_id === pr.project_id).archived, 'open return archived with the pro');
  // stale feed flags and clears nothing
  mk('27');
  feed([[27, 'Tax', 'x', '2025-01-01', ago(50), 'Historical'], [23, 'Tax', 'x', '2025-01-01', ago(30), 'Current']]);
  const st = gas.call('planFlagPreview', {});
  assert.equal(st.stale, true); assert.equal(st.to_flag.length, 0);
  assert.equal(gas.call('planFlagRun', {}).flagged, 0);
  // the flag clears itself when the plan comes back
  feed([[22, 'Tax', 'x', '2025-01-01', ago(100), 'Historical'], [27, 'Tax', 'x', '2025-01-01', ago(60), 'Historical'], [23, 'Tax', 'x', '2025-01-01', today, 'Current']]);
  gas.call('planFlagRun', {});
  assert.ok(gas.call('bootstrap', {}).pros.find(p => p.org_id === '27').possible_detach);
  feed([[27, 'Tax', 'x', '2025-01-01', ago(60), 'Historical'], [27, 'Tax', 'x', ago(1), today, 'Current'], [23, 'Tax', 'x', '2025-01-01', today, 'Current']]);
  gas.call('planFlagRun', {});
  const b3 = gas.call('bootstrap', {});
  assert.ok(!b3.pros.find(p => p.org_id === '27').possible_detach);
  assert.equal(b3.cancel_reviews.filter(c => c.org_id === '27').length, 0, 'waiting card withdrawn');
});

test('archiving a pro always archives its open returns; leftover returns can be cleaned up', () => {
  const gas = fresh();
  ['31', '32'].forEach(o => gas.call('createPro', { fields: { org_id: o, business_name: 'Co ' + o, assigned_advisor_email: ADV_A } }));
  const a = gas.call('createProject', { fields: { org_id: '31', filing_type: 'F1040', tax_year: YR - 1 } }).project;
  const b = gas.call('createProject', { fields: { org_id: '32', filing_type: 'F1040', tax_year: YR - 1 } }).project;
  const r = gas.call('archivePro', { org_id: '31', reason: 'test' });
  assert.ok(r.pro.archived); assert.deepEqual(r.projects.map(x => x.project_id), [a.project_id]);
  gas.ctx.Pros.archive('32', 'test'); // an old-style archive that left its return behind
  const pv = gas.call('orphanReturnsPreview', {});
  assert.deepEqual(pv.returns.map(x => x.project_id), [b.project_id]);
  assert.equal(gas.call('archiveOrphanReturns', {}).archived, 1);
  assert.equal(gas.call('orphanReturnsPreview', {}).returns.length, 0);
});


test('archive ignores any opt-out: open returns always go, completed ones stay, all restorable', () => {
  const gas = fresh();
  gas.call('createPro', { fields: { org_id: '61', business_name: 'Co 61', assigned_advisor_email: ADV_A } });
  const open = gas.call('createProject', { fields: { org_id: '61', filing_type: 'F1040', tax_year: YR - 1 } }).project;
  const done = gas.call('createProject', { fields: { org_id: '61', filing_type: 'F1040', tax_year: YR - 2 } }).project;
  gas.ctx.Projects.update(done.project_id, { pipeline_status: 'COMPLETE' }, done.version);
  const r = gas.call('archivePro', { org_id: '61', reason: 'x', cascade: false });
  assert.deepEqual(r.projects.map(x => x.project_id), [open.project_id]);
  assert.ok(!gas.ctx.Db.get('Projects', done.project_id).archived, 'completed return stays');
  gas.call('restoreProject', { project_id: open.project_id });
  assert.ok(!gas.ctx.Db.get('Projects', open.project_id).archived, 'restorable');
});

test('setting Lifecycle to Detach archives the pro and its open returns together; completed stay', () => {
  const gas = fresh();
  gas.call('createPro', { fields: { org_id: '62', business_name: 'Co 62', assigned_advisor_email: ADV_A } });
  const open = gas.call('createProject', { fields: { org_id: '62', filing_type: 'F1040', tax_year: YR - 1 } }).project;
  const done = gas.call('createProject', { fields: { org_id: '62', filing_type: 'F1040', tax_year: YR - 2 } }).project;
  gas.ctx.Projects.update(done.project_id, { pipeline_status: 'COMPLETE' }, done.version);
  const pro = gas.ctx.Db.get('Pros', '62');
  const r = gas.call('updatePro', { org_id: '62', row_version: pro.row_version, patch: { lifecycle_status: 'DETACH' } });
  assert.equal(r.pro.lifecycle_status, 'DETACH');
  assert.ok(r.pro.archived, 'pro archived');
  assert.deepEqual(r.projects.map(x => x.project_id), [open.project_id]);
  assert.ok(gas.ctx.Db.get('Projects', open.project_id).archived);
  assert.ok(!gas.ctx.Db.get('Projects', done.project_id).archived);
});

test('snowflake tab: created by setup, cross-check note on the card, stale warning, never flags on its own', () => {
  const gas = fresh();
  const ss = gas.spreadsheet();
  const tab = ss.getSheetByName('SnowflakeTaxFeed');
  assert.ok(tab, 'setup creates the Snowflake tab');
  assert.deepEqual(tab.data[0], ['ORG_ID', 'PLAN_FAMILY', 'STARTED_ON', 'ENDED_ON', 'IS_ACTIVE', 'CANCELED_FLAG', 'CANCELLATION_TYPE', 'CANCELED_BY', 'PLAN_NAME_AT_CHURN', 'AS_OF']);
  const iso = (d) => d.toISOString().slice(0, 10);
  const today = iso(new Date());
  const ago = (n) => iso(new Date(Date.now() - n * 86400000));
  ['41', '42', '43'].forEach(o => gas.call('createPro', { fields: { org_id: o, business_name: 'Co ' + o, assigned_advisor_email: ADV_A } }));
  const H = ['Organization ID', 'Plan Name', 'Plan Type', 'Plan Start Date', 'Plan End Date', 'Status'];
  const bid = gas.addSpreadsheet('Billing', [{ name: 'Tax - Data Feed', data: [H,
    [41, 'Tax', 'x', '2025-01-01', ago(40), 'Historical'],   // ended in billing, Snowflake agrees
    [42, 'Tax', 'x', '2025-01-01', ago(30), 'Historical'],   // ended in billing, Snowflake says active
    [43, 'Tax', 'x', '2025-01-01', today, 'Current'],        // current in billing, Snowflake says ended
  ] }]);
  gas.call('saveSettings', { settings: { billing_sheet_id: bid } });
  // no data yet: no cross-check, nothing breaks
  let pv = gas.call('planFlagPreview', {});
  assert.equal(pv.snowflake.present, false);
  const asOf = ago(1) + ' 07:45:30.000 -0800';
  const row = (o, active, ended, type) => [o, 'Tax', '2025-01-01', ended, active, active ? 0 : 1, type, '', '', asOf];
  tab.data.push(row(41, 0, ago(40), 'Product Removed'), row(42, 1, '', ''), row(43, 0, ago(5), 'SaaS Churn'));
  pv = gas.call('planFlagPreview', {});
  assert.equal(pv.snowflake.present, true); assert.equal(pv.snowflake.stale, false);
  assert.deepEqual(pv.to_flag.map(c => c.org_id).sort(), ['41', '42'], 'flags follow billing only');
  assert.match(pv.to_flag.find(c => c.org_id === '41').detail, /Snowflake agrees/);
  assert.match(pv.to_flag.find(c => c.org_id === '42').detail, /Snowflake shows the tax plan still active/);
  assert.equal(pv.snowflake.disagree, 1);
  assert.deepEqual(pv.snowflake.snowflake_only.map(x => x.org_id), ['43']);
  // a week-old export is still fine, a 12-day-old one warns but does not stop the flag
  tab.data.forEach((r, i) => { if (i) r[9] = ago(12) + ' 07:45:30.000 -0800'; });
  pv = gas.call('planFlagPreview', {});
  assert.equal(pv.snowflake.stale, true); assert.match(pv.snowflake.warning, /out of date/);
  assert.equal(pv.to_flag.length, 2);
});

test('returns left under archived pros get a review card; confirm archives them, keep leaves them, no card once none are left', () => {
  const gas = fresh();
  ['51', '52', '53'].forEach(o => gas.call('createPro', { fields: { org_id: o, business_name: 'Co ' + o, assigned_advisor_email: ADV_A } }));
  const mk = (o, y) => gas.call('createProject', { fields: { org_id: o, filing_type: 'F1040', tax_year: y } }).project;
  const a1 = mk('51', YR - 1), a2 = mk('51', YR - 2), p52 = mk('52', YR - 1), c = mk('53', YR - 1);
  ['51', '52'].forEach(o => gas.ctx.Pros.archive(o, 'hand archived'));
  const iso = (d) => d.toISOString().slice(0, 10);
  const bid = gas.addSpreadsheet('Billing', [{ name: 'Tax - Data Feed', data: [['Organization ID', 'Plan Name', 'Plan Type', 'Plan Start Date', 'Plan End Date', 'Status'], [53, 'Tax', 'x', '2025-01-01', iso(new Date()), 'Current']] }]);
  gas.call('saveSettings', { settings: { billing_sheet_id: bid } });
  const pv = gas.call('planFlagPreview', {});
  assert.deepEqual(pv.return_cards.to_raise.map(x => x.org_id).sort(), ['51', '52']);
  assert.match(pv.return_cards.to_raise.find(x => x.org_id === '51').detail, /2 open returns/);
  assert.equal(gas.call('bootstrap', {}).cancel_reviews.length, 0, 'preview writes nothing');
  assert.equal(pv.return_cards_enabled, false, 'opt-in: off by default');
  assert.equal(gas.call('planFlagRun', {}).returns_raised, 0, 'off by default: no return cards');
  assert.equal(gas.call('bootstrap', {}).cancel_reviews.filter(x => x.source === 'RETURNS').length, 0);
  gas.call('saveSettings', { settings: { return_cards_enabled: true } });
  const r = gas.call('planFlagRun', {});
  assert.equal(r.returns_raised, 2);
  assert.equal(gas.call('planFlagRun', {}).returns_raised, 0, 'not raised twice');
  const cards = gas.call('bootstrap', {}, ADV_A).cancel_reviews.filter(x => x.source === 'RETURNS');
  assert.equal(cards.length, 2, 'the advisor sees them');
  const c51 = cards.find(x => x.org_id === '51'), c52 = cards.find(x => x.org_id === '52');
  gas.call('confirmCancellation', { id: c51.review_id }, ADV_A);
  let bt = gas.call('bootstrap', {});
  assert.ok([a1, a2].every(x => bt.projects.find(p => p.project_id === x.project_id).archived), 'its returns are archived');
  assert.ok(!bt.projects.find(p => p.project_id === c.project_id).archived, 'other pros untouched');
  gas.call('keepPro', { id: c52.review_id }, ADV_A);
  bt = gas.call('bootstrap', {});
  assert.ok(!bt.projects.find(p => p.project_id === p52.project_id).archived, 'kept: left open');
  assert.equal(gas.call('planFlagPreview', {}).return_cards.to_raise.length, 0, 'a kept card is not raised again');
});

/* ------------------------------------------------------------------ */

test('prior-year wait: later-year tasks leave My Tasks and the digest (doc gathering stays) until the earlier return is complete', () => {
  const gas = fresh();
  gas.call('createPro', { fields: { org_id: '8801', business_name: 'Years Co', assigned_advisor_email: ADV_A } });
  const mk = (ty) => gas.call('createProject', { fields: { org_id: '8801', filing_type: 'F1040', tax_year: ty, tax_advisor_email: ADV_A, tax_preparer_email: PREP } }).project;
  const old = mk(YR - 1), cur = mk(YR);
  const today = gas.ctx.todayIso_();
  const ts = (p) => gas.ctx.Db.where('Tasks', t => t.entity_id === p.project_id);
  const dg = ts(cur).find(t => t.section === 'DOC_GATHERING' && !t.blocked_by);
  const prep = ts(cur).find(t => t.section === 'PREP' && !t.blocked_by) || ts(cur).find(t => t.section === 'PREP');
  gas.ctx.Db.update('Tasks', prep.task_id, { blocked_by: '', due_anchor: 'PROJECT_START', status: 'NOT_STARTED', assignee_email: PREP, due_date: today });
  gas.ctx.Db.update('Tasks', dg.task_id, { assignee_email: PREP, due_date: today });
  const mine = () => asUser(gas, PREP, () => gas.call('bootstrap', {})).myTasks.map(t => t.task_id);
  const digest = () => gas.ctx.Digest.preview(PREP).text;
  let m = mine();
  assert.ok(m.includes(dg.task_id), 'doc gathering shows while waiting');
  assert.ok(!m.includes(prep.task_id), 'prep is off My Tasks while the earlier year is open');
  assert.ok(ts(cur).some(t => t.task_id === prep.task_id), 'the task is still on the project');
  gas.ctx.Db.update('Tasks', prep.task_id, { title: 'ZZ Waiting prep task' });
  assert.ok(!/ZZ Waiting prep task/.test(digest()), 'digest leaves it out');
  // the older year itself waits on nothing
  ts(old).forEach((t) => gas.ctx.Db.update('Tasks', t.task_id, { assignee_email: PREP, due_date: today }));
  assert.ok(ts(old).some(t => mine().includes(t.task_id)), 'oldest year is unaffected');
  ts(old).forEach((t) => gas.ctx.Db.update('Tasks', t.task_id, { assignee_email: '' })); // keep the digest short enough to list ours
  // earlier year complete -> later year's tasks come back
  gas.ctx.Db.update('Projects', old.project_id, { pipeline_status: 'COMPLETE' });
  assert.ok(mine().includes(prep.task_id), 'back on My Tasks once the earlier year is complete');
  assert.ok(/ZZ Waiting prep task/.test(digest()), 'back in the digest');
});

let failed = 0;
for (const t of tests) {
  try {
    await t.fn();
    console.log('  ✓ ' + t.name);
  } catch (e) {
    failed++;
    console.log('  ✗ ' + t.name + '\n    ' + (e.stack || e).toString().split('\n').slice(0, 6).join('\n    '));
  }
}
console.log(`\n${tests.length - failed}/${tests.length} passed`);
process.exit(failed ? 1 : 0);

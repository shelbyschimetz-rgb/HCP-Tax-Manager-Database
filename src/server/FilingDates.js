/**
 * FilingDates: one-time catch-up for filing tasks (E-file return, Confirm IRS acceptance, Deliver signed
 * copies) that have no due date because nobody typed an e-file date. They now date themselves from the filing
 * deadline (7, 6 and 5 days before it), or from project start + 45 days when the deadline has already passed.
 * New projects and later edits do that on their own; this card dates the ones that already exist.
 * Applies to tax year 2026 up to the current year (later years are skipped). Earlier years are listed for manual handling and never changed.
 * plan() writes nothing. run() remembers the projects so undo() can clear those dates again.
 */

var FilingDates = (function () {
  var OPEN = ['NOT_STARTED', 'IN_PROGRESS', 'BLOCKED'];
  var FIRST_YEAR = 2026;

  function plan() {
    var pros = {};
    Db.list('Pros').forEach(function (x) { pros[x.org_id] = x; });
    var by = {};
    Db.list('Tasks').forEach(function (t) {
      if (t.entity_type === 'PROJECT' && t.due_anchor === 'EFILE_DATE' && !t.due_date && OPEN.indexOf(t.status) >= 0) (by[t.entity_id] = by[t.entity_id] || []).push(t);
    });
    var apply = [], manual = [], tasksApply = 0, tasksManual = 0, future = 0;
    var thisYear = Number(todayIso_().slice(0, 4));
    Db.list('Projects').forEach(function (p) {
      if (p.archived || p.pipeline_status === 'COMPLETE' || !by[p.project_id]) return;
      var ts = by[p.project_id];
      var base = Tasks.efileBase(p);
      var row = { project_id: p.project_id, business_name: pros[p.org_id] ? pros[p.org_id].business_name : p.org_id, tax_year: p.tax_year,
        stage: p.pipeline_status, deadline: p.filing_deadline || '', tasks: ts.length };
      if (Number(p.tax_year) < FIRST_YEAR) { manual.push(row); tasksManual += ts.length; return; }
      if (Number(p.tax_year) > thisYear) { future++; return; } // a later return can't be worked yet; its year may also be a typo
      if (!base) return;
      row.basis = p.efile_date ? 'e-file date' : (p.filing_deadline && base === addDays_(p.filing_deadline, -7)) ? 'deadline − 7' : 'start + 45 (deadline passed)';
      row.first = base;
      apply.push(row); tasksApply += ts.length;
    });
    var sortFn = function (a, b) { return (a.business_name || '').localeCompare(b.business_name || ''); };
    apply.sort(sortFn); manual.sort(sortFn);
    var late = apply.filter(function (r) { return r.basis !== 'deadline − 7' && r.basis !== 'e-file date'; }).length;
    return { totals: { projects: apply.length, tasks: tasksApply, late: late, manual_projects: manual.length, manual_tasks: tasksManual, future_projects: future },
      rows: apply.slice(0, 300), manual: manual.slice(0, 300) };
  }

  function run() {
    var pl = plan();
    if (!pl.rows.length) return { projects: 0, tasks: 0 };
    var ids = {}, n = 0;
    pl.rows.forEach(function (r) { ids[r.project_id] = 1; });
    Db.list('Tasks').forEach(function (t) {
      if (!ids[t.entity_id] || t.entity_type !== 'PROJECT' || t.due_anchor !== 'EFILE_DATE' || t.due_date || OPEN.indexOf(t.status) < 0) return;
      var p = Db.get('Projects', t.entity_id);
      var due = Tasks.computeDue('EFILE_DATE', t.offset_days, 'PROJECT', p);
      if (!due) return;
      Db.update('Tasks', t.task_id, { due_date: due });
      n++;
    });
    setProp_(PROP.LAST_FILINGDATES, JSON.stringify({ ran_at: nowIso_(), by: Identity.currentEmail(), projects: pl.totals.projects, tasks: n, ids: Object.keys(ids) }));
    return { projects: pl.totals.projects, tasks: n };
  }

  /** Clear the dates again on the projects it touched (filing tasks still following the rule). */
  function undo() {
    var raw = getProp_(PROP.LAST_FILINGDATES);
    if (!raw) throw new AppError('Nothing to undo.', 'VALIDATION');
    var last = JSON.parse(raw), ids = {}, n = 0;
    last.ids.forEach(function (id) { ids[id] = 1; });
    Db.list('Tasks').forEach(function (t) {
      if (!ids[t.entity_id] || t.entity_type !== 'PROJECT' || t.due_anchor !== 'EFILE_DATE' || !t.due_date || OPEN.indexOf(t.status) < 0) return;
      Db.update('Tasks', t.task_id, { due_date: '' });
      n++;
    });
    setProp_(PROP.LAST_FILINGDATES, '');
    return { tasks: n };
  }

  function status() {
    var raw = getProp_(PROP.LAST_FILINGDATES);
    var last = raw ? JSON.parse(raw) : null;
    if (last) delete last.ids;
    return { last: last };
  }

  return { plan: plan, run: run, undo: undo, status: status };
})();

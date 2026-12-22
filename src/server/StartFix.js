/**
 * StartFix: one-time repair of project start dates that were typed wrong (for example Jan 1 of an
 * earlier year). A start date is "suspect" when the project is open and its start is in an earlier year
 * than the tax year, or is January 1 of the tax year or earlier. Only the current tax year is looked at. The corrected start is the day the
 * project was created (the default; what the form would have defaulted to) or today. Changing the start re-dates the
 * project's open start-based tasks; done tasks and tasks waiting on an earlier step are left alone.
 * plan() writes nothing. run() remembers each old date so undo() can put it back.
 */

var StartFix = (function () {
  var OPEN = ['NOT_STARTED', 'IN_PROGRESS', 'BLOCKED'];

  function suspect_(p) {
    var s = String(p.project_start_date || '');
    var y = Number(p.tax_year);
    if (!s || !y || p.archived || p.pipeline_status === 'COMPLETE') return false;
    if (y < Number(todayIso_().slice(0, 4))) return false; // older returns may have been started on purpose
    var sy = Number(s.slice(0, 4));
    return (sy < y && y <= Number(todayIso_().slice(0, 4))) || (s.slice(5) === '01-01' && sy <= y);
  }

  function created_(p) {
    var c = String(p.created_at || '').slice(0, 10);
    return /^\d{4}-\d{2}-\d{2}$/.test(c) ? c : todayIso_();
  }

  function target_(p, mode) { return mode === 'TODAY' ? todayIso_() : created_(p); }

  function plan(mode) {
    mode = mode === 'TODAY' ? 'TODAY' : 'CREATED';
    var pros = {};
    Db.list('Pros').forEach(function (x) { pros[x.org_id] = x; });
    var tasks = Db.list('Tasks');
    var by = {};
    tasks.forEach(function (t) { if (t.entity_type === 'PROJECT') (by[t.entity_id] = by[t.entity_id] || []).push(t); });
    var rows = [], moved = 0;
    Db.list('Projects').forEach(function (p) {
      if (!suspect_(p)) return;
      var to = target_(p, mode);
      if (to === p.project_start_date) return;
      var n = 0, first = '', firstTo = '';
      (by[p.project_id] || []).forEach(function (t) {
        if (t.due_anchor !== 'PROJECT_START' || OPEN.indexOf(t.status) < 0) return;
        var next = Tasks.computeDue('PROJECT_START', t.offset_days, 'PROJECT', { project_start_date: to });
        if (next === (t.due_date || '')) return;
        n++;
        if (!first || (t.due_date || '') < first) { first = t.due_date || ''; firstTo = next; }
      });
      moved += n;
      rows.push({ project_id: p.project_id, business_name: pros[p.org_id] ? pros[p.org_id].business_name : p.org_id, tax_year: p.tax_year,
        stage: p.pipeline_status, from: p.project_start_date, to: to, tasks: n, first_from: first, first_to: firstTo });
    });
    rows.sort(function (a, b) { return (a.business_name || '').localeCompare(b.business_name || ''); });
    return { mode: mode, totals: { projects: rows.length, tasks: moved }, rows: rows.slice(0, 300), today: todayIso_() };
  }

  function run(mode) {
    var p = plan(mode);
    if (!p.rows.length) return { projects: 0, tasks: 0, mode: p.mode };
    var undo = [];
    p.rows.forEach(function (r) {
      Projects.update(r.project_id, { project_start_date: r.to });
      undo.push({ id: r.project_id, from: r.from, to: r.to });
    });
    setProp_(PROP.LAST_STARTFIX, JSON.stringify({ ran_at: nowIso_(), by: Identity.currentEmail(), mode: p.mode, projects: p.totals.projects, tasks: p.totals.tasks, undo: undo }));
    return { projects: p.totals.projects, tasks: p.totals.tasks, mode: p.mode };
  }

  /** Put each start date back, unless someone has changed it since. */
  function undo() {
    var raw = getProp_(PROP.LAST_STARTFIX);
    if (!raw) throw new AppError('Nothing to undo.', 'VALIDATION');
    var last = JSON.parse(raw);
    var done = 0, skipped = 0;
    last.undo.forEach(function (u) {
      var cur = Db.get('Projects', u.id);
      if (!cur || cur.project_start_date !== u.to) { skipped++; return; }
      Projects.update(u.id, { project_start_date: u.from });
      done++;
    });
    setProp_(PROP.LAST_STARTFIX, '');
    return { projects: done, skipped: skipped };
  }

  function status() {
    var raw = getProp_(PROP.LAST_STARTFIX);
    var last = raw ? JSON.parse(raw) : null;
    if (last) delete last.undo;
    return { last: last };
  }

  return { plan: plan, run: run, undo: undo, status: status };
})();

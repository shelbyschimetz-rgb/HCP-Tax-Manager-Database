/**
 * Restore: put back the document-gathering and extension tasks that the old "fresh start"
 * cleanup moved to TasksArchive, for projects that are still in Doc gathering or In queue.
 *
 * Only those two sections come back, created fresh from the current templates (so the thank-you
 * email waits for the document review), dated from the project. Steps the project already has are
 * left alone (done or not), and nothing from preparation onward is brought back.
 * plan() writes nothing. run() stores the project list so undo() can remove what it added.
 */

var Restore = (function () {
  var STAGES = ['DOC_GATHERING', 'IN_QUEUE'];
  var OPEN = ['NOT_STARTED', 'IN_PROGRESS', 'BLOCKED'];

  function dated_(p, mode) {
    if (mode === 'PROJECT_START') return p;
    var o = {};
    for (var k in p) o[k] = p[k];
    o.project_start_date = todayIso_();
    return o;
  }

  function candidates_(mode, year) {
    var pros = {};
    Db.list('Pros').forEach(function (p) { pros[p.org_id] = p; });
    var tasks = Db.list('Tasks');
    var by = {};
    tasks.forEach(function (t) {
      if (t.entity_type !== 'PROJECT') return;
      (by[t.entity_id] = by[t.entity_id] || []).push(t);
    });
    var out = [];
    Db.list('Projects').forEach(function (p) {
      if (p.archived === true || String(p.archived).toUpperCase() === 'TRUE') return;
      if (STAGES.indexOf(p.pipeline_status) < 0) return;
      if (year && String(p.tax_year) !== year) return;
      var mine = by[p.project_id] || [];
      var openDoc = mine.some(function (t) { return t.section === 'DOC_GATHERING' && OPEN.indexOf(t.status) >= 0; });
      if (openDoc) return;
      var rows = Tasks.materialize('PROJECT', dated_(p, mode), { dryRun: true });
      if (!rows.length) return;
      out.push({ project: p, pro: pros[p.org_id], rows: rows, existing: mine.length });
    });
    return out;
  }

  function year_(y) {
    y = String(y == null ? '' : y).trim();
    if (y && !/^\d{4}$/.test(y)) throw new AppError('Tax year looks like 2026, or leave it empty for every year.', 'VALIDATION');
    return y;
  }

  function plan(mode, year) {
    mode = mode === 'PROJECT_START' ? 'PROJECT_START' : 'TODAY';
    year = year_(year);
    var c = candidates_(mode, year);
    var total = 0;
    var rows = c.map(function (x) {
      total += x.rows.length;
      return {
        project_id: x.project.project_id, business_name: x.pro ? x.pro.business_name : x.project.org_id,
        tax_year: x.project.tax_year, stage: x.project.pipeline_status, advisor: x.project.tax_advisor_email || '',
        has_tasks: x.existing, add: x.rows.length,
        waiting: x.rows.filter(function (r) { return r.due_anchor === 'RELEASED' && r.blocked_by; }).length,
        overdue: x.rows.filter(function (r) { return r.due_date && r.due_date < todayIso_() && !(r.due_anchor === 'RELEASED' && r.blocked_by); }).length,
      };
    }).sort(function (a, b) { return (a.business_name || '').localeCompare(b.business_name || ''); });
    return {
      totals: { projects: rows.length, tasks: total, waiting: rows.reduce(function (n, r) { return n + r.waiting; }, 0), empty_projects: rows.filter(function (r) { return !r.has_tasks; }).length,
        overdue: rows.reduce(function (n, r) { return n + r.overdue; }, 0) },
      rows: rows.slice(0, 600), today: todayIso_(), mode: mode, year: year,
    };
  }

  function run(mode, year) {
    mode = mode === 'PROJECT_START' ? 'PROJECT_START' : 'TODAY';
    year = year_(year);
    var c = candidates_(mode, year);
    var ranAt = nowIso_();
    var ids = [];
    var count = 0;
    c.forEach(function (x) {
      var made = Tasks.materialize('PROJECT', dated_(x.project, mode), {});
      count += made.length;
      if (made.length) ids.push(x.project.project_id);
    });
    var text = ids.join(',');
    setProp_(PROP.LAST_RESTORE, JSON.stringify({ mode: mode, year: year, ran_at: ranAt, by: Identity.currentEmail(), projects: ids.length, tasks: count, ids: text.length < 8000 ? ids : [] }));
    if (text.length >= 8000) setProp_(PROP.LAST_RESTORE + '_IDS', text);
    return { ran_at: ranAt, projects: ids.length, tasks: count, mode: mode, year: year };
  }

  /** Remove what the last restore added, if it is still untouched (not started). */
  function undo() {
    var raw = getProp_(PROP.LAST_RESTORE);
    if (!raw) throw new AppError('Nothing to undo.', 'VALIDATION');
    var last = JSON.parse(raw);
    var ids = last.ids && last.ids.length ? last.ids : String(getProp_(PROP.LAST_RESTORE + '_IDS') || '').split(',').filter(Boolean);
    var set = {};
    ids.forEach(function (id) { set[id] = true; });
    var drop = Db.where('Tasks', function (t) {
      return t.entity_type === 'PROJECT' && set[t.entity_id] && t.template_id &&
        String(t.created_at) >= last.ran_at && t.status === 'NOT_STARTED' && Number(t.row_version) <= 1;
    }).map(function (t) { return t.task_id; });
    var kept = Db.where('Tasks', function (t) {
      return t.entity_type === 'PROJECT' && set[t.entity_id] && t.template_id && String(t.created_at) >= last.ran_at;
    }).length - drop.length;
    Db.removeMany('Tasks', drop);
    var now = nowIso_(), me = Identity.currentEmail();
    Db.append('AuditLog', ids.map(function (id) {
      return { audit_id: uid_('A'), ts: now, actor_email: me, entity_type: 'PROJECT', entity_id: id,
        action: 'Undid restored document tasks', field: 'tasks', from_value: '', to_value: 'removed' };
    }));
    setProp_(PROP.LAST_RESTORE, '');
    setProp_(PROP.LAST_RESTORE + '_IDS', '');
    return { projects: ids.length, removed: drop.length, kept: kept };
  }

  function status() {
    var raw = getProp_(PROP.LAST_RESTORE);
    var last = raw ? JSON.parse(raw) : null;
    if (last) delete last.ids;
    return { last: last };
  }

  return { plan: plan, run: run, undo: undo, status: status };
})();

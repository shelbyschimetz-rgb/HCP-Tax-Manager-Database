/**
 * Tax year gate: a project for tax year N cannot be worked until the gate
 * opens (by default January 1 of N+1). Until then every task on it is
 * "waiting": it stays out of My Tasks, the daily digest and overdue counts.
 *
 * The rule is data, not code (script properties, editable in Reports >
 * Settings): GATE_ENABLED, GATE_OPEN_MD ("01-01") and GATE_YEAR_OFFSET (1).
 * Whether a project is gated is computed from its tax year and today's date,
 * so nothing has to run on January 1: the gate simply stops matching.
 *
 * The one-time reset (plan / run) moves the project start date of untouched
 * in-progress projects to the opening day, which re-dates their tasks
 * through the normal PROJECT_START anchor.
 */

var Gate = (function () {
  var OPEN_TASK = ['NOT_STARTED', 'IN_PROGRESS', 'BLOCKED'];
  var UNTOUCHED_STAGES = ['IN_QUEUE', 'IN_QUEUE_ESCALATED', 'DOC_GATHERING'];

  function settings() {
    var md = String(getProp_(PROP.GATE_OPEN_MD, '01-01'));
    if (!/^(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(md)) md = '01-01';
    var off = Number(getProp_(PROP.GATE_YEAR_OFFSET, '1'));
    if (isNaN(off)) off = 1;
    return { enabled: getProp_(PROP.GATE_ENABLED, 'false') === 'true', open_md: md, year_offset: off };
  }

  function save(s) {
    if ('gate_enabled' in s) setProp_(PROP.GATE_ENABLED, s.gate_enabled ? 'true' : 'false');
    if ('gate_open_md' in s) {
      var md = String(s.gate_open_md || '').trim();
      if (!/^(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(md)) throw new AppError('The opening day looks like 01-01 (month-day).', 'VALIDATION');
      setProp_(PROP.GATE_OPEN_MD, md);
    }
    if ('gate_year_offset' in s) {
      var n = Number(s.gate_year_offset);
      if (!(n === Math.round(n)) || n < 0 || n > 3) throw new AppError('Years after the tax year must be a whole number from 0 to 3.', 'VALIDATION');
      setProp_(PROP.GATE_YEAR_OFFSET, n);
    }
  }

  function openDate(taxYear, s) {
    s = s || settings();
    return (Number(taxYear) + s.year_offset) + '-' + s.open_md;
  }

  /** True while the gate is on, the date has not arrived and nobody opened the project early. */
  function isClosed(p, s, today) {
    s = s || settings();
    if (!s.enabled || !p || !p.tax_year || p.gate_opened_at) return false;
    return (today || todayIso_()) < openDate(p.tax_year, s);
  }

  /** Default project start for a new project: today, or the opening day if that is later. */
  function defaultStart(taxYear) {
    var s = settings();
    var today = todayIso_();
    if (!s.enabled || !taxYear) return today;
    var open = openDate(taxYear, s);
    return open > today ? open : today;
  }

  /** Set of project ids whose tasks are waiting right now. */
  function closedIndex(projects) {
    var s = settings();
    var today = todayIso_();
    var out = {};
    if (!s.enabled) return out;
    (projects || Db.list('Projects')).forEach(function (p) { if (isClosed(p, s, today)) out[p.project_id] = true; });
    return out;
  }

  /** What the reset would do. Writes nothing. */
  function plan() {
    var s = settings();
    var today = todayIso_();
    var pros = {};
    Db.list('Pros').forEach(function (p) { pros[p.org_id] = p; });
    var byProject = {};
    Db.list('Tasks').forEach(function (t) {
      if (t.entity_type !== 'PROJECT') return;
      (byProject[t.entity_id] || (byProject[t.entity_id] = [])).push(t);
    });
    var rows = [];
    var patches = { projects: {}, tasks: {} };
    var totals = { projects: 0, reset: 0, left_open: 0, already_ok: 0, tasks_redated: 0, tasks_waiting: 0, manual_dates_untouched: 0, deadline_tasks_untouched: 0 };
    Db.list('Projects').forEach(function (p) {
      if (p.archived || p.pipeline_status === 'COMPLETE' || !p.tax_year || p.gate_opened_at) return;
      var open = openDate(p.tax_year, s);
      if (today >= open) return;
      var tasks = byProject[p.project_id] || [];
      var openTasks = tasks.filter(function (t) { return OPEN_TASK.indexOf(t.status) >= 0; });
      var started = tasks.some(function (t) { return t.status === 'DONE'; }) || UNTOUCHED_STAGES.indexOf(p.pipeline_status) < 0;
      var pro = pros[p.org_id];
      var row = {
        project_id: p.project_id, org_id: p.org_id, business_name: pro ? pro.business_name : p.org_id,
        tax_year: p.tax_year, stage: p.pipeline_status, advisor: p.tax_advisor_email || '',
        old_start: p.project_start_date || '', new_start: open, opens: open, open_tasks: openTasks.length,
        tasks_redated: 0, manual_dates: 0, deadline_tasks: 0, action: '',
      };
      totals.projects++;
      totals.tasks_waiting += openTasks.length;
      if (started) {
        row.action = 'LEFT_OPEN';
        row.new_start = row.old_start;
        totals.left_open++;
        patches.projects[p.project_id] = { gate_opened_at: today };
        rows.push(row);
        return;
      }
      var needsMove = (p.project_start_date || '') < open;
      row.action = needsMove ? 'RESET' : 'ALREADY_OK';
      if (needsMove) {
        totals.reset++;
        patches.projects[p.project_id] = { project_start_date: open };
        var rec = {}; for (var k in p) rec[k] = p[k];
        rec.project_start_date = open;
        openTasks.forEach(function (t) {
          if (t.due_anchor === 'PROJECT_START') {
            var due = Tasks.computeDue('PROJECT_START', t.offset_days, 'PROJECT', rec);
            if (due !== (t.due_date || '')) { patches.tasks[t.task_id] = { due_date: due }; row.tasks_redated++; }
          } else if (t.due_date && t.due_date < open) {
            if (t.due_anchor) row.deadline_tasks++; else row.manual_dates++;
          }
        });
        totals.tasks_redated += row.tasks_redated;
        totals.manual_dates_untouched += row.manual_dates;
        totals.deadline_tasks_untouched += row.deadline_tasks;
      } else {
        totals.already_ok++;
      }
      rows.push(row);
    });
    rows.sort(function (a, b) { return a.action < b.action ? -1 : a.action > b.action ? 1 : (a.business_name || '').localeCompare(b.business_name || ''); });
    var byYear = {};
    rows.forEach(function (r) { byYear[r.tax_year] = (byYear[r.tax_year] || 0) + 1; });
    return {
      settings: s, today: today, totals: totals, rows: rows,
      by_year: Object.keys(byYear).sort().map(function (y) { return { tax_year: Number(y), projects: byYear[y] }; }),
      _patches: patches,
    };
  }

  /** The one-time reset. Turns the gate on, then moves untouched projects to the opening day. */
  function run() {
    var p = plan();
    var s = settings();
    setProp_(PROP.GATE_ENABLED, 'true');
    var pp = p._patches;
    var oldStart = {};
    Db.list('Projects').forEach(function (x) { oldStart[x.project_id] = x.project_start_date || ''; });
    Db.updateMany('Projects', pp.projects);
    Db.updateMany('Tasks', pp.tasks);
    var now = nowIso_();
    var me = Identity.currentEmail();
    var audit = [];
    p.rows.forEach(function (r) {
      if (r.action === 'RESET') {
        audit.push({ audit_id: uid_('A'), ts: now, actor_email: me, entity_type: 'PROJECT', entity_id: r.project_id,
          action: 'Tax year gate reset', field: 'project_start_date', from_value: oldStart[r.project_id], to_value: r.new_start });
      } else if (r.action === 'LEFT_OPEN') {
        audit.push({ audit_id: uid_('A'), ts: now, actor_email: me, entity_type: 'PROJECT', entity_id: r.project_id,
          action: 'Tax year gate: work already started, left open', field: 'gate_opened_at', from_value: '', to_value: p.today });
      }
    });
    Db.append('AuditLog', audit);
    var result = { ran_at: now, by: me, totals: p.totals, settings: s };
    setProp_(PROP.LAST_GATE_RESET, JSON.stringify(result));
    delete p._patches;
    return { totals: p.totals, rows: p.rows, by_year: p.by_year, settings: settings(), today: p.today };
  }

  /** Open one project before its gate date (an early filer). Due dates count from today. */
  function openEarly(projectId, me) {
    var proj = Db.get('Projects', projectId);
    if (!proj) throw new AppError('Project not found.', 'NOT_FOUND');
    var isAdmin = Identity.hasRole(me, ['EXEC', 'ADMIN']);
    if (!isAdmin && me.email !== proj.tax_advisor_email) throw new AppError("Only the project's advisor or an admin can open a project early.", 'FORBIDDEN');
    var today = todayIso_();
    if (!isClosed(proj, settings(), today)) throw new AppError('This project is already open.', 'VALIDATION');
    var next = Db.update('Projects', projectId, { gate_opened_at: today, project_start_date: today });
    var tasks = Tasks.reanchor('PROJECT', next, ['PROJECT_START']);
    Audit.log('PROJECT', projectId, 'Opened project early (tax year gate)', 'gate_opened_at', '', today);
    return { project: next, tasks: tasks };
  }

  function status() {
    var last = getProp_(PROP.LAST_GATE_RESET);
    var s = settings();
    return { enabled: s.enabled, open_md: s.open_md, year_offset: s.year_offset, last_reset: last ? JSON.parse(last) : null };
  }

  return { settings: settings, save: save, openDate: openDate, isClosed: isClosed, defaultStart: defaultStart,
    closedIndex: closedIndex, plan: plan, run: run, openEarly: openEarly, status: status };
})();

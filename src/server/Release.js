/**
 * Release: later work on a return stays out of sight until the step before it is done.
 *
 *   Document gathering (except the thank-you email) and the extension decision start with the project (project start).
 *   The thank-you email and tax return preparation are released when "Review documents for quality and completeness" is done.
 *   Peer review verification is released when "Self-review and submit for peer review" is done.
 *   Client review is released when "Apply peer-review changes" is done.
 *   Filing and delivery stay on the e-file date.
 *
 * The rule is the task's own dependency (blocked_by). A task with an open dependency is "held":
 * it is not shown in My Tasks or the daily email. Tasks on the RELEASED anchor have no date until
 * the last dependency is done; then they are dated that day plus the template's offset.
 * "Not needed" counts as done, so skipping a step releases what waits on it.
 *
 * plan / run / undo move existing templates and open tasks onto this order. plan writes nothing.
 */

var Release = (function () {
  var OPEN_TASK = ['NOT_STARTED', 'IN_PROGRESS', 'BLOCKED'];
  var ANCHOR = 'RELEASED';

  // [section or null, title pattern or null, blocked-by title pattern]; null title means every task in the section.
  var RULES = [
    { section: 'DOC_GATHERING', title: /send email to pro thanking/i, after: /review documents for quality/i, label: 'Thank-you email after the document review' },
    { section: 'PREP', title: null, after: /review documents for quality/i, label: 'Tax return preparation after documents are reviewed' },
    { section: 'INTERNAL_REVIEW_QC', title: /peer review verification/i, after: /self-review and submit/i, label: 'Peer review after self-review is submitted' },
    { section: 'INTERNAL_REVIEW_QC', title: /apply peer-review changes/i, after: /peer review verification/i, label: 'Applying changes after the peer review' },
    { section: 'CLIENT_REVIEW', title: null, after: /apply peer-review changes/i, label: 'Client review after the peer-review changes' },
  ];

  function closed(t) { return !t || t.status === 'DONE' || t.status === 'SKIPPED'; }

  /** True when the task is on the release order, is open, and something it waits on is still open. */
  function held(t, byId) {
    if (!t || t.due_anchor !== ANCHOR || OPEN_TASK.indexOf(t.status) < 0 || !t.blocked_by) return false;
    return String(t.blocked_by).split(',').some(function (id) { return id && byId[id] && !closed(byId[id]); });
  }

  /**
   * Tax years whose later steps stay out of the daily lists (My Tasks, the morning digest, overdue counts).
   * The tasks stay in their projects. Document gathering and the extension decision stay on the lists.
   */
  function holdYears() {
    return String(getProp_(PROP.DAILY_HOLD_YEARS) || '').split(/[,\s]+/).filter(function (y) { return /^\d{4}$/.test(y); });
  }

  /** True for an open task on a project of a held tax year that is not document gathering or the extension decision. */
  function heldByYear(t, rec, years) {
    if (!t || !rec || !years || !years.length || t.entity_type !== 'PROJECT') return false;
    if (OPEN_TASK.indexOf(t.status) < 0 || years.indexOf(String(rec.tax_year)) < 0) return false;
    if (t.section === 'DOC_GATHERING' || /determine if extension is needed/i.test(t.title || '')) return false;
    return true;
  }

  var RETURN_TYPES = ['F1040_SCHC', 'F1040', 'S_CORP', 'PARTNERSHIP', 'C_CORP', 'UNKNOWN'];
  function isReturn_(p) { return !p.filing_type || RETURN_TYPES.indexOf(p.filing_type) >= 0; }
  function isOpenReturn_(p) { return !p.archived && p.pipeline_status !== 'COMPLETE' && isReturn_(p); }

  /**
   * A return waits on an earlier year when the same pro has an earlier-year return that is still open
   * (not Complete, not archived; amendments, elections, formations and dissolutions don't count).
   * Same rule as the "Waiting on TY..." banner in the app (priorYearIndex in util.js). Takes every project
   * once and returns a function (project) => true when that project is waiting.
   */
  function priorYearWaiting(projects) {
    var open = {};
    (projects || []).forEach(function (p) {
      if (!p || !p.org_id || !isOpenReturn_(p) || !Number(p.tax_year)) return;
      var y = Number(p.tax_year);
      if (!open[p.org_id] || y < open[p.org_id]) open[p.org_id] = y; // oldest open year per pro
    });
    return function (project) {
      if (!project || !isOpenReturn_(project)) return false;
      var y = Number(project.tax_year);
      return !!(y && open[project.org_id] && open[project.org_id] < y);
    };
  }

  /**
   * Tasks on a return that waits on an earlier year stay out of the daily lists (My Tasks, the digest, overdue counts).
   * They stay on the project. Document gathering and the extension decision stay on the lists, as on any other project.
   */
  function heldByPriorYear(t, rec, waiting) {
    if (!t || !rec || !waiting || t.entity_type !== 'PROJECT' || OPEN_TASK.indexOf(t.status) < 0) return false;
    if (t.section === 'DOC_GATHERING' || /determine if extension is needed/i.test(t.title || '')) return false;
    return waiting(rec);
  }

  var NEAR_DAYS = 14;

  /**
   * A dated later step (extension, filing) stays out of the daily lists until its project has reached that
   * stage, or the task's own date is within two weeks (or past). Document gathering is always on the lists.
   * Steps that were released by the step before them are handled by held(); a Blocked project keeps everything.
   */
  function notYet(t, rec) {
    if (!t || !rec || t.entity_type !== 'PROJECT' || OPEN_TASK.indexOf(t.status) < 0) return false;
    if (t.section === 'DOC_GATHERING' || t.due_anchor === ANCHOR) return false;
    var seq = ENUMS.PIPELINE_SEQUENCE;
    var stage = seq.indexOf(rec.pipeline_status);
    if (stage < 0) return false;
    var secStage = seq.indexOf(SECTION_STAGE[t.section]);
    // Extension steps follow their own dates, not the stage.
    if (secStage < 0 || (t.section !== 'EXTENSION' && secStage <= stage)) return false;
    var due = String(t.due_date || '').slice(0, 10);
    if (due && due <= addDays_(todayIso_(), NEAR_DAYS)) return false;
    return true;
  }

  /** What would leave the daily lists: counts by section and by person, for the open tasks assigned to someone. */
  function holdPreview(years) {
    var projects = {};
    Db.list('Projects').forEach(function (p) { if (!p.archived) projects[p.project_id] = p; });
    var tasks = Db.list('Tasks');
    var byId = indexTasks(tasks);
    var sections = {}, people = {}, projs = {}, total = 0;
    tasks.forEach(function (t) {
      var rec = projects[t.entity_id];
      if (!rec || !heldByYear(t, rec, years) || Snoozed_(t)) return;
      if (held(t, byId)) return; // already out of the lists
      if (!t.assignee_email) return;
      total++;
      sections[t.section] = (sections[t.section] || 0) + 1;
      people[t.assignee_email] = (people[t.assignee_email] || 0) + 1;
      projs[t.entity_id] = true;
    });
    return {
      years: years, tasks: total, projects: Object.keys(projs).length,
      by_section: Object.keys(sections).map(function (k) { return { section: k, count: sections[k] }; }),
      by_person: Object.keys(people).map(function (k) { return { email: k, count: people[k] }; }).sort(function (a, b) { return b.count - a.count; }),
    };
  }
  function Snoozed_(t) { return Snooze.isSnoozed(t); }

  function indexTasks(list) {
    var by = {};
    (list || Db.list('Tasks')).forEach(function (t) { by[t.task_id] = t; });
    return by;
  }

  /** When a task closes, date the tasks it was holding if nothing else holds them. Returns changed rows. */
  function onClosed(task) {
    var out = [];
    if (!closed(task) || task.entity_type !== 'PROJECT') return out;
    var all = Tasks.forEntity('PROJECT', task.entity_id);
    var by = indexTasks(all);
    all.forEach(function (t) {
      if (t.due_anchor !== ANCHOR || t.due_date || OPEN_TASK.indexOf(t.status) < 0) return;
      if (String(t.blocked_by || '').split(',').indexOf(task.task_id) < 0) return;
      if (held(t, by)) return;
      out.push(Db.update('Tasks', t.task_id, { due_date: addDays_(todayIso_(), t.offset_days || 0) }));
    });
    return out;
  }

  function templatePlan_() {
    var tpls = Templates.active('PROJECT');
    var changes = [];
    var missing = [];
    RULES.forEach(function (rule) {
      var blocker = tpls.filter(function (t) { return rule.after.test(t.title); })[0];
      if (!blocker) { missing.push(rule.label); return; }
      tpls.filter(function (t) {
        return t.section === rule.section && (!rule.title || rule.title.test(t.title)) && t.template_id !== blocker.template_id;
      }).forEach(function (t) {
        var ids = String(t.blocked_by_template_ids || '').split(/[,\s]+/).filter(Boolean);
        if (ids.indexOf(blocker.template_id) >= 0 && t.due_anchor === ANCHOR) return;
        if (ids.indexOf(blocker.template_id) < 0) ids.push(blocker.template_id);
        var off = Math.max(0, Number(t.offset_days || 0) - Number(blocker.offset_days || 0));
        changes.push({ template_id: t.template_id, title: t.title, section: t.section, patch: { blocked_by_template_ids: ids.join(','), due_anchor: ANCHOR, offset_days: off },
          before: { blocked_by_template_ids: t.blocked_by_template_ids || '', due_anchor: t.due_anchor, offset_days: t.offset_days || 0 } });
      });
    });
    return { changes: changes, missing: missing };
  }

  /** Open tasks (on live returns) whose new blocker is not done yet. */
  function taskPlan_(tp) {
    var projects = {};
    Db.list('Projects').forEach(function (p) { projects[p.project_id] = p; });
    var byProject = {};
    Db.list('Tasks').forEach(function (t) {
      if (t.entity_type !== 'PROJECT') return;
      (byProject[t.entity_id] || (byProject[t.entity_id] = [])).push(t);
    });
    var tplById = {};
    Templates.all('PROJECT').forEach(function (t) { tplById[t.template_id] = t; });
    var patches = {};
    var perProject = {};
    Object.keys(byProject).forEach(function (pid) {
      var p = projects[pid];
      if (!p || p.archived || p.pipeline_status === 'COMPLETE') return;
      var tasks = byProject[pid];
      var byTpl = {};
      tasks.forEach(function (t) { if (t.template_id) byTpl[t.template_id] = t; });
      tp.changes.forEach(function (c) {
        var t = byTpl[c.template_id];
        if (!t || t.status !== 'NOT_STARTED') return;
        var ids = c.patch.blocked_by_template_ids.split(',').filter(Boolean);
        var mine = String(t.blocked_by || '').split(',').filter(Boolean);
        var open = false;
        ids.forEach(function (tid) {
          var b = byTpl[tid];
          if (!b) return;
          if (mine.indexOf(b.task_id) < 0) mine.push(b.task_id);
          if (!closed(b)) open = true;
        });
        if (!open) return; // the step before is already done: nothing to hold
        patches[t.task_id] = { blocked_by: mine.join(','), due_anchor: ANCHOR, due_date: '', offset_days: c.patch.offset_days };
        perProject[pid] = (perProject[pid] || 0) + 1;
      });
    });
    return { patches: patches, perProject: perProject, projects: projects };
  }

  function plan() {
    var tp = templatePlan_();
    var tk = taskPlan_(tp);
    var pros = {};
    Db.list('Pros').forEach(function (p) { pros[p.org_id] = p; });
    var rows = Object.keys(tk.perProject).map(function (pid) {
      var p = tk.projects[pid];
      return { project_id: pid, org_id: p.org_id, business_name: pros[p.org_id] ? pros[p.org_id].business_name : p.org_id,
        tax_year: p.tax_year, stage: p.pipeline_status, advisor: p.tax_advisor_email || '', tasks: tk.perProject[pid] };
    }).sort(function (a, b) { return (a.business_name || '').localeCompare(b.business_name || ''); });
    return {
      totals: { templates: tp.changes.length, tasks: Object.keys(tk.patches).length, projects: rows.length },
      templates: tp.changes.map(function (c) { return { title: c.title, section: c.section, offset_days: c.patch.offset_days }; }),
      missing: tp.missing, rows: rows.slice(0, 600), today: todayIso_(),
    };
  }

  function run() {
    var tp = templatePlan_();
    var tk = taskPlan_(tp);
    var undo = tp.changes.map(function (c) { return { id: c.template_id, before: c.before }; });
    tp.changes.forEach(function (c) { Db.update('TaskTemplates', c.template_id, c.patch); });
    Db.updateMany('Tasks', tk.patches);
    var now = nowIso_(), me = Identity.currentEmail();
    Db.append('AuditLog', Object.keys(tk.perProject).map(function (pid) {
      return { audit_id: uid_('A'), ts: now, actor_email: me, entity_type: 'PROJECT', entity_id: pid,
        action: 'Later steps now wait for the step before', field: 'tasks', from_value: '', to_value: tk.perProject[pid] + ' tasks' };
    }));
    if (tp.changes.length) Templates.publish('PROJECT', 'Later steps are released by the step before them');
    var out = { ran_at: now, by: me, templates: tp.changes.length, tasks: Object.keys(tk.patches).length, projects: Object.keys(tk.perProject).length, undo: undo };
    setProp_(PROP.LAST_RELEASE, JSON.stringify(out));
    delete out.undo;
    return out;
  }

  /** Put templates back as they were and give the waiting tasks their project-start dates again. */
  function undo() {
    var raw = getProp_(PROP.LAST_RELEASE);
    if (!raw) throw new AppError('Nothing to undo.', 'VALIDATION');
    var last = JSON.parse(raw);
    var before = {};
    last.undo.forEach(function (u) { before[u.id] = u.before; Db.update('TaskTemplates', u.id, u.before); });
    var projects = {};
    Db.list('Projects').forEach(function (p) { projects[p.project_id] = p; });
    var tasks = Db.list('Tasks');
    var byTpl = {};
    tasks.forEach(function (t) { if (t.template_id && t.entity_type === 'PROJECT') (byTpl[t.entity_id + '|' + t.template_id] = t); });
    var patches = {};
    var count = {};
    tasks.forEach(function (t) {
      if (t.entity_type !== 'PROJECT' || t.due_anchor !== ANCHOR || OPEN_TASK.indexOf(t.status) < 0 || !before[t.template_id]) return;
      var b = before[t.template_id];
      var ids = String(b.blocked_by_template_ids || '').split(/[,\s]+/).filter(Boolean)
        .map(function (tid) { var x = byTpl[t.entity_id + '|' + tid]; return x ? x.task_id : ''; }).filter(Boolean);
      var rec = projects[t.entity_id];
      patches[t.task_id] = { blocked_by: ids.join(','), due_anchor: b.due_anchor, offset_days: b.offset_days,
        due_date: rec ? Tasks.computeDue(b.due_anchor, b.offset_days, 'PROJECT', rec) : '' };
      count[t.entity_id] = (count[t.entity_id] || 0) + 1;
    });
    Db.updateMany('Tasks', patches);
    if (last.undo.length) Templates.publish('PROJECT', 'Later steps back on project start');
    setProp_(PROP.LAST_RELEASE, '');
    return { templates: last.undo.length, tasks: Object.keys(patches).length, projects: Object.keys(count).length };
  }

  function status() {
    var raw = getProp_(PROP.LAST_RELEASE);
    var last = raw ? JSON.parse(raw) : null;
    if (last) delete last.undo;
    return { last: last };
  }

  return { priorYearWaiting: priorYearWaiting, heldByPriorYear: heldByPriorYear, held: held, holdYears: holdYears, heldByYear: heldByYear, notYet: notYet, holdPreview: holdPreview, indexTasks: indexTasks, onClosed: onClosed, plan: plan, run: run, undo: undo, status: status, ANCHOR: ANCHOR };
})();

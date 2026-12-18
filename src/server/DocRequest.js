/**
 * DocRequest: tax return work waits for the document request email.
 *
 * Document gathering starts the day a project is created (anchored to project
 * start). Return preparation (and, if chosen, internal review and client
 * review) is anchored to the day the document request email went out, stored
 * on the project as doc_request_sent_at. Until that date is set those tasks
 * have no due date and are "waiting": they stay out of My Tasks and the daily
 * email. Setting the date gives them due dates (date + the template offset).
 *
 * The one-time move (plan / run) re-anchors existing open tasks and the
 * project templates. plan writes nothing. undo puts everything back on
 * project start.
 */

var DocRequest = (function () {
  var OPEN_TASK = ['NOT_STARTED', 'IN_PROGRESS', 'BLOCKED'];
  var EARLY_STAGES = ['IN_QUEUE', 'IN_QUEUE_ESCALATED', 'DOC_GATHERING'];
  var DEFAULT_SECTIONS = ['PREP', 'INTERNAL_REVIEW_QC', 'CLIENT_REVIEW'];
  var ANCHOR = 'DOC_REQUEST_SENT';

  function sectionsOf(list) {
    var ok = DEFAULT_SECTIONS;
    var out = (list && list.length ? list : DEFAULT_SECTIONS).filter(function (s) { return ok.indexOf(s) >= 0; });
    return out.length ? out : DEFAULT_SECTIONS;
  }

  /** An open task on a project whose date depends on a document request that has not been sent. */
  function waiting(t) {
    return !!t && t.entity_type === 'PROJECT' && t.due_anchor === ANCHOR && !t.due_date && OPEN_TASK.indexOf(t.status) >= 0;
  }

  function candidates(sections) {
    var projects = {};
    Db.list('Projects').forEach(function (p) { projects[p.project_id] = p; });
    var rows = {};
    Db.list('Tasks').forEach(function (t) {
      if (t.entity_type !== 'PROJECT' || OPEN_TASK.indexOf(t.status) < 0) return;
      if (t.due_anchor !== 'PROJECT_START' || sections.indexOf(t.section) < 0) return;
      var p = projects[t.entity_id];
      if (!p || p.archived || p.pipeline_status === 'COMPLETE' || EARLY_STAGES.indexOf(p.pipeline_status) < 0) return;
      (rows[p.project_id] || (rows[p.project_id] = { project: p, tasks: [] })).tasks.push(t);
    });
    return rows;
  }

  function plan(sectionList) {
    var sections = sectionsOf(sectionList);
    var pros = {};
    Db.list('Pros').forEach(function (p) { pros[p.org_id] = p; });
    var cand = candidates(sections);
    var rows = [];
    var totals = { projects: 0, tasks: 0, with_date: 0, waiting: 0, templates: 0 };
    Object.keys(cand).forEach(function (id) {
      var p = cand[id].project, n = cand[id].tasks.length;
      var sent = !!p.doc_request_sent_at;
      totals.projects++; totals.tasks += n;
      if (sent) totals.with_date += n; else totals.waiting += n;
      rows.push({
        project_id: id, org_id: p.org_id, business_name: pros[p.org_id] ? pros[p.org_id].business_name : p.org_id,
        tax_year: p.tax_year, stage: p.pipeline_status, advisor: p.tax_advisor_email || '', tasks: n,
        doc_request_sent_at: p.doc_request_sent_at || '',
      });
    });
    totals.templates = Templates.active('PROJECT').filter(function (t) { return sections.indexOf(t.section) >= 0 && t.due_anchor === 'PROJECT_START'; }).length;
    rows.sort(function (a, b) { return (a.business_name || '').localeCompare(b.business_name || ''); });
    return { sections: sections, totals: totals, rows: rows.slice(0, 600), today: todayIso_() };
  }

  function apply_(sections, fromAnchor, toAnchor, onlyOpenEarly) {
    var cand = onlyOpenEarly ? candidates(sections) : null;
    var patches = {};
    var projectsTouched = {};
    var byId = {};
    Db.list('Projects').forEach(function (p) { byId[p.project_id] = p; });
    Db.list('Tasks').forEach(function (t) {
      if (t.entity_type !== 'PROJECT' || OPEN_TASK.indexOf(t.status) < 0 || t.due_anchor !== fromAnchor) return;
      if (onlyOpenEarly) { if (!cand[t.entity_id] || sections.indexOf(t.section) < 0) return; }
      var p = byId[t.entity_id];
      if (!p) return;
      patches[t.task_id] = { due_anchor: toAnchor, due_date: Tasks.computeDue(toAnchor, t.offset_days, 'PROJECT', p) };
      projectsTouched[t.entity_id] = (projectsTouched[t.entity_id] || 0) + 1;
    });
    Db.updateMany('Tasks', patches);
    var tpl = 0;
    Templates.all('PROJECT').forEach(function (t) {
      if (t.due_anchor === fromAnchor && sections.indexOf(t.section) >= 0) { Db.update('TaskTemplates', t.template_id, { due_anchor: toAnchor }); tpl++; }
    });
    return { patches: Object.keys(patches).length, projects: projectsTouched, templates: tpl };
  }

  function audit_(projects, action, from, to) {
    var now = nowIso_(), me = Identity.currentEmail();
    Db.append('AuditLog', Object.keys(projects).map(function (id) {
      return { audit_id: uid_('A'), ts: now, actor_email: me, entity_type: 'PROJECT', entity_id: id,
        action: action, field: 'due_anchor', from_value: from, to_value: to + ' (' + projects[id] + ' tasks)' };
    }));
  }

  /** The one-time move: untouched projects' prep tasks and the templates follow the document request. */
  function run(sectionList) {
    var sections = sectionsOf(sectionList);
    var res = apply_(sections, 'PROJECT_START', ANCHOR, true);
    audit_(res.projects, 'Prep tasks now follow the document request', 'PROJECT_START', ANCHOR);
    if (res.templates) Templates.publish('PROJECT', 'Return prep follows the document request email');
    var out = { ran_at: nowIso_(), by: Identity.currentEmail(), sections: sections, tasks: res.patches, projects: Object.keys(res.projects).length, templates: res.templates };
    setProp_(PROP.LAST_DOC_REQUEST, JSON.stringify(out));
    return out;
  }

  /** Put every open task and template that follows the document request back on project start. */
  function undo() {
    var res = apply_(DEFAULT_SECTIONS, ANCHOR, 'PROJECT_START', false);
    audit_(res.projects, 'Prep tasks back on project start', ANCHOR, 'PROJECT_START');
    if (res.templates) Templates.publish('PROJECT', 'Return prep back on project start');
    setProp_(PROP.LAST_DOC_REQUEST, '');
    return { tasks: res.patches, projects: Object.keys(res.projects).length, templates: res.templates };
  }

  function status() {
    var last = getProp_(PROP.LAST_DOC_REQUEST);
    return { sections: DEFAULT_SECTIONS, last: last ? JSON.parse(last) : null };
  }

  return { waiting: waiting, plan: plan, run: run, undo: undo, status: status, ANCHOR: ANCHOR };
})();

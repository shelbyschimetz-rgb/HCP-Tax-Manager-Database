/**
 * One-time bookkeeper-task reassignment. The BK Lead role is retired:
 * open, unassigned bookkeeper-role tasks move to the role the template now
 * names (engagement specialist or advisor) and get an owner.
 *
 *  - Which new role a task takes comes from its template's default role today
 *    (ES or ADVISOR), never from the task title. A task with no template, or a
 *    template that isn't ES/ADVISOR, is left alone and counted as "skipped".
 *  - ES tasks go to the one active person holding the ES role in Identity.
 *    No ES (or more than one) → ES tasks are held back and reported.
 *  - Advisor tasks go to the project's advisor (project, then the pro's).
 *  - Only open tasks with no assignee, on records that aren't archived.
 *    Done, skipped and already-assigned tasks are never touched.
 *  - Re-running finds nothing: changed tasks no longer qualify.
 */

var BkReassign = (function () {
  var OPEN = ['NOT_STARTED', 'IN_PROGRESS', 'BLOCKED'];
  var OLD_ROLES = ['BK', 'BK_LEAD', 'BK_TEAM_LEAD'];
  var BATCH = 200; // tasks written per call, so one call stays well inside the script time limit

  function esPeople() {
    return Identity.roster().filter(function (m) { return m.active && m.roles.indexOf('ES') >= 0; });
  }

  function plan(opts) {
    opts = opts || {};
    var tasks = Db.list('Tasks');
    var pros = {}, projects = {}, templates = {};
    Db.list('Pros').forEach(function (p) { pros[p.org_id] = p; });
    Db.list('Projects').forEach(function (p) { projects[p.project_id] = p; });
    Db.list('TaskTemplates').forEach(function (t) { templates[t.template_id] = t; });
    var es = esPeople();
    var esEmail = es.length === 1 ? es[0].email : '';
    var out = { items: [], skipped: { no_template: 0, other_role: 0, no_owner: 0, archived: 0 }, held_es: 0, pros_to_set: {} };

    tasks.forEach(function (t) {
      if (OPEN.indexOf(t.status) < 0 || t.assignee_email || OLD_ROLES.indexOf(t.assignee_role) < 0) return;
      var pro, proj = null, advisor = '';
      if (t.entity_type === 'PRO') {
        pro = pros[t.entity_id];
        if (!pro || pro.archived) { out.skipped.archived++; return; }
        advisor = pro.assigned_advisor_email || '';
      } else {
        proj = projects[t.entity_id];
        pro = proj && pros[proj.org_id];
        if (!proj || !pro || proj.archived || pro.archived) { out.skipped.archived++; return; }
        advisor = proj.tax_advisor_email || pro.assigned_advisor_email || '';
      }
      var tp = templates[t.template_id];
      if (!tp) { out.skipped.no_template++; return; }
      var role = tp.default_role;
      if (role !== 'ES' && role !== 'ADVISOR') { out.skipped.other_role++; return; }
      var who = role === 'ES' ? esEmail : advisor;
      if (role === 'ES' && !esEmail) { out.held_es++; return; }
      if (!who) { out.skipped.no_owner++; return; }
      out.items.push({ task_id: t.task_id, entity_type: t.entity_type, entity_id: t.entity_id, title: t.title, from_role: t.assignee_role, role: role, assignee: who, org_id: pro.org_id });
      if (role === 'ES' && opts.setProFields && !pro.assigned_es_email) out.pros_to_set[pro.org_id] = true;
    });
    out.es_people = es.map(function (m) { return m.email; });
    return out;
  }

  function summary(p) {
    var by = {}, byRole = { ES: 0, ADVISOR: 0 };
    p.items.forEach(function (i) { by[i.assignee] = (by[i.assignee] || 0) + 1; byRole[i.role]++; });
    return {
      count: p.items.length, by_role: byRole,
      by_person: Object.keys(by).map(function (k) { return { email: k, count: by[k] }; }).sort(function (a, b) { return b.count - a.count; }),
      held_es: p.held_es, es_people: p.es_people, skipped: p.skipped,
      pros_to_set: Object.keys(p.pros_to_set).length,
      sample: p.items.slice(0, 8).map(function (i) { return { task_id: i.task_id, title: i.title, from_role: i.from_role, role: i.role, assignee: i.assignee }; }),
    };
  }

  function preview(opts) { return summary(plan(opts)); }

  /** Applies up to BATCH tasks; the client calls again while `remaining` > 0. */
  function run(opts) {
    opts = opts || {};
    var p = plan(opts);
    var now = nowIso_(), me = Identity.currentEmail();
    var todo = p.items.slice(0, BATCH);
    var audit = [];
    todo.forEach(function (i) {
      Db.update('Tasks', i.task_id, { assignee_role: i.role, assignee_email: i.assignee });
      audit.push({
        audit_id: uid_('A'), ts: now, actor_email: me, entity_type: i.entity_type, entity_id: i.entity_id,
        action: 'Reassigned bookkeeper task: ' + i.title, field: 'assignee',
        from_value: i.from_role + ' (unassigned)', to_value: i.role + ': ' + i.assignee,
      });
    });
    var prosSet = 0;
    if (opts.setProFields && todo.length) {
      var es = esPeople();
      if (es.length === 1) {
        var done = {};
        todo.forEach(function (i) {
          if (i.role !== 'ES' || done[i.org_id]) return;
          done[i.org_id] = true;
          var pro = Db.get('Pros', i.org_id);
          if (pro && !pro.assigned_es_email) {
            Db.update('Pros', i.org_id, { assigned_es_email: es[0].email });
            audit.push({
              audit_id: uid_('A'), ts: now, actor_email: me, entity_type: 'PRO', entity_id: i.org_id,
              action: 'Set engagement specialist', field: 'assigned_es_email', from_value: '', to_value: es[0].email,
            });
            prosSet++;
          }
        });
      }
    }
    if (audit.length) Db.append('AuditLog', audit);
    return { changed: todo.length, remaining: p.items.length - todo.length, pros_set: prosSet };
  }

  return { plan: plan, preview: preview, run: run };
})();

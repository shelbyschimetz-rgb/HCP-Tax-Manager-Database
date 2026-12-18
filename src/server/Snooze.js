/**
 * Snooze: hide a task for 1 to 5 days when the pro has not come through yet.
 *
 * Only a few tasks can be snoozed (the document check / follow-up, the client review call and
 * the signed 8879). Every snooze records what was done (message, text, email, call). A snoozed
 * task leaves My Tasks and the daily email and comes back on its date with no job needed.
 * Tasks that wait on it stay waiting (it is still open). There is no limit on repeats.
 */

var Snooze = (function () {
  var SNOOZABLE = /check doc request to see if complete|follow up on missing documents|host client review call|collect signed 8879/i;
  var ACTIONS = { MESSAGE: 'Left a message', TEXT: 'Sent a text', EMAIL: 'Sent an email', CALL: 'Called and spoke with the pro' };
  var OPEN_TASK = ['NOT_STARTED', 'IN_PROGRESS', 'BLOCKED'];

  function isSnoozed(t, today) {
    return !!t && !!t.snoozed_until && OPEN_TASK.indexOf(t.status) >= 0 && String(t.snoozed_until).slice(0, 10) > (today || todayIso_());
  }

  function canSnooze(t) { return t.entity_type === 'PROJECT' && SNOOZABLE.test(t.title || ''); }

  function load_(taskId, me) {
    var t = Db.get('Tasks', taskId);
    if (!t) throw new AppError('That task no longer exists.', 'NOT_FOUND');
    var proj = t.entity_type === 'PROJECT' ? Db.get('Projects', t.entity_id) : null;
    var ok = Identity.hasRole(me, ['EXEC', 'ADMIN']) || t.assignee_email === me.email || (proj && proj.tax_advisor_email === me.email);
    if (!ok) throw new AppError("Only the project's advisor, the person it's assigned to, or an admin can snooze it.", 'FORBIDDEN');
    return { task: t, project: proj };
  }

  function set(taskId, days, action, note, me) {
    var x = load_(taskId, me), t = x.task;
    if (!canSnooze(t)) throw new AppError('This task can\'t be snoozed.', 'VALIDATION');
    if (OPEN_TASK.indexOf(t.status) < 0) throw new AppError('Only an open task can be snoozed.', 'VALIDATION');
    var n = Number(days);
    if (!(n === Math.round(n)) || n < 1 || n > 5) throw new AppError('Snooze for 1 to 5 days.', 'VALIDATION');
    if (!ACTIONS[action]) throw new AppError('Say what you did: left a message, sent a text or email, or called.', 'VALIDATION');
    var until = addDays_(todayIso_(), n);
    var what = ACTIONS[action] + (note ? ': ' + String(note).slice(0, 200) : '');
    var next = Db.update('Tasks', t.task_id, { snoozed_until: until, snooze_action: what, snoozed_by: me.email });
    Audit.log('PROJECT', t.entity_id, 'Snoozed task', 'task', t.title, 'until ' + until + ' (' + what + ')');
    return { task: next };
  }

  function clear(taskId, me) {
    var x = load_(taskId, me), t = x.task;
    if (!t.snoozed_until) return { task: t };
    var next = Db.update('Tasks', t.task_id, { snoozed_until: '', snoozed_by: '' });
    Audit.log('PROJECT', t.entity_id, 'Snooze ended early', 'task', t.title, '');
    return { task: next };
  }

  /** Open snoozed tasks, with the project, stage, who snoozed, when it returns and the last logged action. */
  function report() {
    var pros = {}, projects = {};
    Db.list('Pros').forEach(function (p) { pros[p.org_id] = p; });
    Db.list('Projects').forEach(function (p) { projects[p.project_id] = p; });
    var today = todayIso_();
    var rows = Db.list('Tasks').filter(function (t) { return t.entity_type === 'PROJECT' && isSnoozed(t, today); }).map(function (t) {
      var p = projects[t.entity_id] || {};
      return { task_id: t.task_id, title: t.title, project_id: t.entity_id, org_id: p.org_id, business_name: pros[p.org_id] ? pros[p.org_id].business_name : (p.org_id || ''),
        tax_year: p.tax_year, stage: p.pipeline_status, snoozed_by: t.snoozed_by, returns: String(t.snoozed_until).slice(0, 10), last_action: t.snooze_action };
    }).filter(function (r) { return projects[r.project_id] && !projects[r.project_id].archived; })
      .sort(function (a, b) { return a.returns < b.returns ? -1 : 1; });
    var byStage = {};
    rows.forEach(function (r) { byStage[r.stage] = (byStage[r.stage] || 0) + 1; });
    return { rows: rows, by_stage: byStage, actions: ACTIONS };
  }

  return { isSnoozed: isSnoozed, canSnooze: canSnooze, set: set, clear: clear, report: report, ACTIONS: ACTIONS };
})();

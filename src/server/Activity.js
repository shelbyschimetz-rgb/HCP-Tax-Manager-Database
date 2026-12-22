/**
 * Last activity on a project, for the "idle" colours in the Projects list.
 *
 * `Projects.last_activity_at` is stamped whenever a person does something on a
 * project through the app (see target/record, called from api()). Bulk and
 * system actions (the Settings cards, imports, template publishing,
 * bookkeeper reassignment) never go through those actions, so they never
 * reset the clock. The stamp is a bookkeeping write: it does not bump
 * row_version, so it can't make anyone's open edit conflict.
 */
var Activity = (function () {
  var DEFAULT_DAYS = 45;
  // Audit rows written by bulk actions: not a person working on the project.
  var BULK_ACTION = /^(Later steps now wait|Reassigned|Materialized tasks|Deadline set to start)/;

  function days() {
    var n = Number(getProp_(PROP.STALE_DAYS));
    return n >= 1 ? Math.round(n) : DEFAULT_DAYS;
  }
  var DEFAULT_DEEP = 60;
  function deepDays() {
    var n = Number(getProp_(PROP.STALE_DEEP_DAYS));
    return n >= 1 ? Math.round(n) : DEFAULT_DEEP;
  }
  /** Amber at `amber` days (45), deeper brown at `deep` days (60). */
  function config() {
    var a = days(), d = deepDays();
    return { amber: a, deep: d > a ? d : a + 1 };
  }

  function setDays(amber, deep) {
    var a = amber == null || amber === '' ? days() : Number(amber);
    var d = deep == null || deep === '' ? deepDays() : Number(deep);
    if (!(a >= 7 && a <= 365)) throw new AppError('Days of quiet should be between 7 and 365.', 'VALIDATION');
    if (!(d > a && d <= 730)) throw new AppError('Brown has to come after amber: use more days than ' + a + '.', 'VALIDATION');
    setProp_(PROP.STALE_DAYS, String(Math.round(a)));
    setProp_(PROP.STALE_DEEP_DAYS, String(Math.round(d)));
    return config();
  }

  function projectsOfPro_(orgId) {
    return Db.where('Projects', function (p) { return p.org_id === orgId && !p.archived; }).map(function (p) { return p.project_id; });
  }

  /**
   * Which projects an API action is about, worked out before it runs (a delete
   * removes the row it points at). Returns null for actions that don't count.
   */
  function target(action, p) {
    p = p || {};
    function ofTask(id) {
      var t = id ? Db.get('Tasks', id) : null;
      return t && t.entity_type === 'PROJECT' ? [t.entity_id] : [];
    }
    switch (action) {
      case 'updateProject': case 'archiveProject': case 'restoreProject': case 'startTimer':
      case 'submitPeerReview': case 'addOutstanding':
        return { projects: p.project_id ? [p.project_id] : [] };
      case 'createProject': return { created: true };
      case 'setTaskStatus': case 'snoozeTask': case 'unsnoozeTask': case 'updateTask': case 'deleteTask': case 'toggleChecklist':
        return { projects: ofTask(p.task_id) };
      case 'createTask': return { projects: p.entity_type === 'PROJECT' ? [p.entity_id] : [] };
      case 'addNote':
        return p.entity_type === 'PROJECT' ? { projects: [p.entity_id] } : p.entity_type === 'PRO' ? { pro: p.entity_id } : null;
      case 'editNote': case 'deleteNote': {
        var n = Db.get('Notes', p.note_id);
        if (!n) return null;
        return n.entity_type === 'PROJECT' ? { projects: [n.entity_id] } : { pro: n.entity_id };
      }
      case 'resolveOutstanding': case 'deleteOutstanding': {
        var i = Db.get('OutstandingItems', p.item_id);
        return i ? { projects: [i.project_id] } : null;
      }
      case 'stopTimer': {
        var e = Db.get('TimeEntries', p.entry_id);
        return e && e.project_id ? { projects: [e.project_id] } : null;
      }
      case 'claimPeerReview': case 'releasePeerReview': case 'reworkPeerReview': case 'resubmitPeerReview':
      case 'completePeerReview': case 'cancelPeerReview': {
        var r = Db.get('PeerReviews', p.review_id);
        return r ? { projects: [r.project_id] } : null;
      }
    }
    return null;
  }

  /** Stamp the targets after the action succeeded. Never throws. */
  function record(tgt, data) {
    try {
      if (!tgt) return;
      var ids = (tgt.projects || []).slice();
      if (tgt.created && data && data.project && data.project.project_id) ids.push(data.project.project_id);
      if (tgt.pro) ids = ids.concat(projectsOfPro_(tgt.pro)); // a call logged on the pro touches all its open projects
      ids = ids.filter(function (id, k) { return id && ids.indexOf(id) === k && Db.get('Projects', id); });
      if (!ids.length) return;
      var now = nowIso_();
      if (ids.length === 1) { Db.update('Projects', ids[0], { last_activity_at: now }, null, { system: true }); return; }
      var patches = {};
      ids.forEach(function (id) { patches[id] = { last_activity_at: now }; });
      Db.updateMany('Projects', patches, { system: true });
    } catch (e) { console.error('Activity.record failed: ' + e); }
  }

  /** One-time fill from history: audit log (minus bulk rows), notes, and the created date. */
  function plan() {
    var latest = {};
    function see(id, ts) { if (id && ts && (!latest[id] || ts > latest[id])) latest[id] = ts; }
    var projects = Db.list('Projects');
    var byOrg = {};
    projects.forEach(function (p) {
      see(p.project_id, p.created_at);
      (byOrg[p.org_id] = byOrg[p.org_id] || []).push(p);
    });
    Db.where('AuditLog', function (r) { return r.entity_type === 'PROJECT' && !BULK_ACTION.test(String(r.action || '')); })
      .forEach(function (r) { see(r.entity_id, r.ts); });
    Db.where('Notes', function (n) { return !n.deleted; }).forEach(function (n) {
      var ts = n.edited_at && n.edited_at > n.created_at ? n.edited_at : n.created_at;
      if (n.entity_type === 'PROJECT') see(n.entity_id, ts);
      else if (n.entity_type === 'PRO') (byOrg[n.entity_id] || []).forEach(function (p) { if (!p.archived) see(p.project_id, ts); });
    });
    var patches = {};
    projects.forEach(function (p) {
      var v = latest[p.project_id];
      if (v && (!p.last_activity_at || v > p.last_activity_at)) patches[p.project_id] = { last_activity_at: v };
    });
    return patches;
  }

  function status() {
    var last = getProp_(PROP.ACTIVITY_BACKFILL);
    var c = config();
    var filled = Db.list('Projects').filter(function (p) { return p.last_activity_at; }).length;
    return { days: c.amber, deep_days: c.deep, backfill: last ? JSON.parse(last) : null, filled: filled };
  }

  function backfill() {
    if (getProp_(PROP.ACTIVITY_BACKFILL)) throw new AppError('Last activity was already filled in from history. It keeps itself up to date from here.', 'CONFLICT');
    var patches = plan();
    var n = Object.keys(patches).length;
    if (n) Db.updateMany('Projects', patches, { system: true });
    var info = { ran_at: nowIso_(), projects: n, by: Identity.currentEmail() };
    setProp_(PROP.ACTIVITY_BACKFILL, JSON.stringify(info));
    return info;
  }

  return { days: days, config: config, setDays: setDays, target: target, record: record, plan: plan, backfill: backfill, status: status };
})();

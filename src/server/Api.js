/**
 * Api — the single entry point the client calls via google.script.run.api().
 *
 *   google.script.run.withSuccessHandler(cb).api('setTaskStatus', { task_id, status })
 *
 * Every response is { ok: true, data } or { ok: false, error, code } so the
 * client can roll back optimistic updates with a readable message. Mutating
 * actions run under the script lock.
 */

function api(action, payload) {
  var started = Date.now();
  try {
    var def = API_ACTIONS[action];
    if (!def) throw new AppError('Unknown action "' + action + '".');
    var me = Identity.current();
    if (def.admin) Identity.requireAdmin(me);
    payload = payload || {};
    var data = def.mutate
      ? Locks.withLock(function () {
        var tgt = def.admin ? null : Activity.target(action, payload); // which project this touches, before a delete removes it
        var out = def.fn(payload, me);
        Activity.record(tgt, out);
        return out;
      })
      : def.fn(payload, me);
    return { ok: true, data: data, ms: Date.now() - started };
  } catch (e) {
    var code = e && e.code ? e.code : 'ERROR';
    if (code === 'ERROR') console.error(action + ' failed: ' + (e && e.stack ? e.stack : e));
    return { ok: false, error: (e && e.message) || String(e), code: code };
  }
}

function R(fn) { return { fn: fn }; }
function M(fn) { return { fn: fn, mutate: true }; }
function ADMIN_M(fn) { return { fn: fn, mutate: true, admin: true }; }
function ADMIN_R(fn) { return { fn: fn, admin: true }; }

var API_ACTIONS = {
  /* ---- reads ---- */
  bootstrap: R(function (p, me) { return Boot.payload(me); }),
  refresh: R(function (p, me) { return Boot.payload(me); }),
  getProDetail: R(function (p) { return Boot.proDetail(p.org_id); }),
  getProjectDetail: R(function (p) { return Boot.projectDetail(p.project_id); }),
  getTemplates: R(function (p) {
    return { templates: Templates.all(p.scope), versions: Templates.versions(p.scope), counts: { PRO: Templates.all('PRO').length, PROJECT: Templates.all('PROJECT').length } };
  }),
  getVersion: R(function (p) { return Db.get('TemplateVersions', p.version_id); }),
  previewTemplates: R(function (p) { return Templates.preview(p.scope, p.filing_type); }),
  getReports: R(function () { return Reports.all(); }),
  getIntake: R(function (p) { return Boot.intake(p.org_id); }),
  recentlyClaimed: R(function () { return Sfdc.recentlyClaimed(); }),
  getSettings: ADMIN_R(function () { return Boot.settings(); }),
  importPreview: ADMIN_R(function (p) { return Migration.preview(p.kind, p.csv); }),
  getPeerReviews: R(function (p) { return p.closed ? PeerReviews.closed(p.limit) : PeerReviews.open(); }),
  sfdcCleanupPreview: ADMIN_R(function () { return Sfdc.cleanupPlan(); }),

  /* ---- pros ---- */
  createPro: M(function (p) { return Pros.create(p.fields || {}); }),
  updatePro: M(function (p) { return Pros.update(p.org_id, p.patch || {}, p.row_version); }),
  // Archiving a pro also archives its open (not Complete) returns unless the caller opts out; Complete returns stay.
  archivePro: M(function (p) {
    var pro = Pros.archive(p.org_id, p.reason);
    var returns = []; // archiving a pro always archives its open returns (completed ones stay)
    Db.where('Projects', function (x) { return x.org_id === p.org_id && !x.archived && x.pipeline_status !== 'COMPLETE'; })
      .forEach(function (x) { returns.push(Projects.archive(x.project_id, p.reason)); });
    PlanFlags.clearOrg_(p.org_id, 'Pro archived');
    return { pro: pro, projects: returns };
  }),
  restorePro: M(function (p) { return Pros.restore(p.org_id); }),
  provisionDrive: M(function (p) { return Folders.provisionFolder(p.org_id); }),

  /* ---- projects ---- */
  createProject: M(function (p) { return Projects.create(p.fields || {}); }),
  updateProject: M(function (p) { return Projects.update(p.project_id, p.patch || {}, p.row_version); }),
  archiveProject: M(function (p) { return Projects.archive(p.project_id, p.reason); }),
  restoreProject: M(function (p) { return Projects.restore(p.project_id); }),

  /* ---- tasks ---- */
  setTaskStatus: M(function (p) {
    if (p.status === 'SKIPPED' && !String(p.reason || '').trim()) throw new AppError('Add a short reason for marking this task not needed.', 'VALIDATION');
    return { tasks: Tasks.setStatus(p.task_id, p.status, p.row_version, p.reason) }; }),
  snoozeTask: M(function (p, me) { return Snooze.set(p.task_id, p.days, p.action, p.note, me); }),
  unsnoozeTask: M(function (p, me) { return Snooze.clear(p.task_id, me); }),
  snoozedReport: R(function () { return Snooze.report(); }),
  createTask: M(function (p) { return Tasks.create(p); }),
  updateTask: M(function (p) { return Tasks.update(p.task_id, p.patch || {}, p.row_version); }),
  deleteTask: M(function (p) { return Tasks.remove(p.task_id); }),
  toggleChecklist: M(function (p) { return Tasks.toggleChecklist(p.task_id, p.item_id, p.checked); }),

  /* ---- notes / outstanding / timer ---- */
  addNote: M(function (p) { return Notes.add(p.entity_type, p.entity_id, p.body); }),
  editNote: M(function (p) { return Notes.edit(p.note_id, p.body); }),
  deleteNote: M(function (p) { return Notes.remove(p.note_id); }),
  addOutstanding: M(function (p) { return Outstanding.add(p); }),
  resolveOutstanding: M(function (p) { return Outstanding.setResolved(p.item_id, p.resolved); }),
  deleteOutstanding: M(function (p) { return Outstanding.remove(p.item_id); }),
  startTimer: M(function (p) { return Timer.start(p.project_id, p.force); }),
  stopTimer: M(function (p) { return Timer.stop(p.entry_id, p.at); }),
  getTimer: R(function (p, me) { return Timer.current(me.email); }),

  /* ---- contest ---- */
  getGame: R(function () { return Game.scores(); }),

  /* ---- feedback + morning digest ---- */
  submitFeedback: M(function (p) { return Feedback.submit(p); }),
  feedbackStatus: ADMIN_R(function () { return Feedback.status(); }),
  sendFeedbackNow: ADMIN_M(function () { return Feedback.sendWeekly(true); }),
  digestPreview: R(function (p, me) { return Digest.preview(p.email && Identity.hasRole(me, ['EXEC', 'ADMIN']) ? p.email : me.email); }),
  digestTest: R(function (p, me) { return Digest.test(me.email); }),
  digestSendNow: ADMIN_R(function () { return Digest.sendAll(); }),

  /* ---- peer review ---- */
  submitPeerReview: M(function (p) { return PeerReviews.submit(p); }),
  claimPeerReview: M(function (p) { return PeerReviews.claim(p.review_id); }),
  releasePeerReview: M(function (p) { return PeerReviews.release(p.review_id); }),
  reworkPeerReview: M(function (p) { return PeerReviews.rework(p.review_id, p.notes); }),
  resubmitPeerReview: M(function (p) { return PeerReviews.resubmit(p.review_id, p); }),
  completePeerReview: M(function (p) { return PeerReviews.complete(p.review_id, p); }),
  cancelPeerReview: M(function (p) { return PeerReviews.cancel(p.review_id, p.reason); }),

  /* ---- inbox + intake ---- */
  claimInbox: M(function (p) { return Sfdc.claim(p.id); }),
  dismissInbox: M(function (p) { return Sfdc.dismiss(p.id); }),
  confirmCancellation: M(function (p, me) { return Churn.confirm(p.id, me); }),
  keepPro: M(function (p, me) { return Churn.keep(p.id, me); }),
  dismissNotice: M(function (p) { return Notices.dismiss(p.id); }),
  uploadWorkbook: M(function (p) { return Intake.upload(p.org_id, p.filename, p.base64, p.entity_tab); }),
  reextractWorkbook: R(function (p) {
    var pro = Db.get('Pros', p.org_id);
    return Intake.extract(p.tabs, { roster: Identity.roster(), entityType: pro && pro.entity_type, entityTab: p.entity_tab });
  }),
  applyWorkbook: M(function (p) { return Intake.apply(p.org_id, p.rows || [], { filename: p.filename }); }),
  saveAnswer: M(function (p) { return Intake.saveAnswer(p.org_id, p.branch, p.question, p.answer, p.notes, 'WIZARD'); }),
  saveIntakeProgress: M(function (p) { return Intake.saveProgress(p.org_id, p.state || {}); }),

  /* ---- templates (admin) ---- */
  saveTemplate: ADMIN_M(function (p) { return Templates.save(p.template || {}); }),
  deleteTemplate: ADMIN_M(function (p) { return Templates.remove(p.template_id); }),
  reorderTemplates: ADMIN_M(function (p) { return Templates.reorder(p.scope, p.ids || []); }),
  publishTemplates: ADMIN_M(function (p) { return { version: Templates.publish(p.scope, p.note), versions: Templates.versions(p.scope) }; }),

  /* ---- preferences ---- */
  savePrefs: R(function (p, me) { return Prefs.save(me.email, p.prefs || {}); }),

  /* ---- admin ---- */
  saveSettings: ADMIN_M(function (p) { return Boot.saveSettings(p.settings || {}); }),
  runSfdcSync: ADMIN_R(function () { return Sfdc.sync(); }), // locks itself in small batches
  sfdcCleanup: ADMIN_M(function () { return Sfdc.cleanupOld(); }),
  taskCleanupPreview: ADMIN_R(function (p) { var r = TaskCleanup.plan(p.scope); delete r.ids; return r; }),
  taskCleanup: ADMIN_M(function (p) { return TaskCleanup.run(p.scope); }),
  bkReassignPreview: ADMIN_R(function (p) { return BkReassign.preview({ setProFields: !!p.setProFields }); }),
  bkReassign: ADMIN_M(function (p) { return BkReassign.run({ setProFields: !!p.setProFields }); }),
  releasePreview: ADMIN_R(function () { return Release.plan(); }),
  releaseApply: ADMIN_M(function () { return Release.run(); }),
  releaseUndo: ADMIN_M(function () { return Release.undo(); }),
  startFixPreview: ADMIN_R(function (p) { return StartFix.plan(p.mode); }),
  startFixApply: ADMIN_M(function (p) { return StartFix.run(p.mode); }),
  startFixUndo: ADMIN_M(function () { return StartFix.undo(); }),
  holdPreview: ADMIN_R(function (p) { return Release.holdPreview(String(p.years || '').split(/[,\s]+/).filter(function (y) { return /^\d{4}$/.test(y); })); }),
  filingDatesPreview: ADMIN_R(function () { return FilingDates.plan(); }),
  filingDatesApply: ADMIN_M(function () { return FilingDates.run(); }),
  filingDatesUndo: ADMIN_M(function () { return FilingDates.undo(); }),
  activityPreview: ADMIN_R(function () { return { projects: Object.keys(Activity.plan()).length }; }),
  activityBackfill: ADMIN_M(function () { return Activity.backfill(); }),
  restorePreview: ADMIN_R(function (p) { return Restore.plan(p.mode, p.year); }),
  restoreApply: ADMIN_M(function (p) { return Restore.run(p.mode, p.year); }),
  restoreUndo: ADMIN_M(function () { return Restore.undo(); }),
  churnPreview: ADMIN_R(function () { var r = Churn.plan(); r.actions = r.actions.filter(function (a) { return a.action === 'ASK' || a.action === 'NOTIFY' || a.action === 'WITHDRAW'; }).slice(0, 400); return r; }),
  // Runs now and turns the daily run on. Locks itself in small batches.
  churnRun: ADMIN_R(function () { setProp_(PROP.CHURN_ENABLED, 'true'); Setup.installTriggers(); return Churn.run(); }),
  // Possible detach: preview writes nothing; run turns the daily check on and runs it now.
  planFlagPreview: ADMIN_R(function () { var r = PlanFlags.plan(); r.to_flag = r.to_flag.slice(0, 400); return r; }),
  planFlagRun: ADMIN_R(function () { setProp_(PROP.PLAN_FLAG_ENABLED, 'true'); Setup.installTriggers(); return PlanFlags.run(); }),
  orphanReturnsPreview: ADMIN_R(function () { return { returns: PlanFlags.orphans().slice(0, 400) }; }),
  archiveOrphanReturns: ADMIN_M(function () { return PlanFlags.archiveOrphans(); }),
  runExport: ADMIN_R(function () { Setup.installTriggers(); return Exports.run(); }),
  importApply: ADMIN_M(function (p) { return Migration.apply(p.kind, p.csv, p.options || {}); }),
};

/* ---------------- per-user preferences ----------------
 * The web app runs as the deployer, so UserProperties would be shared by
 * everyone. Prefs are stored in script properties keyed by email instead.
 */
var Prefs = {
  DEFAULTS: {
    sidebar_collapsed: false, accent: 'blue', density: 'cozy', dark: false, pill: 'filled', nav: 'sidebar',
    detail_layout: 'drawer', feedback: 'inline', skin: '', saved_views: { pros: [], projects: [] },
    recently_visited: { pros: [], projects: [] }, starred: { pros: [], projects: [] },
  },
  get: function (email) {
    var raw = PropertiesService.getScriptProperties().getProperty('prefs:' + email);
    var p = {};
    try { p = raw ? JSON.parse(raw) : {}; } catch (e) { p = {}; }
    var out = {};
    Object.keys(Prefs.DEFAULTS).forEach(function (k) { out[k] = k in p ? p[k] : Prefs.DEFAULTS[k]; });
    return out;
  },
  save: function (email, patch) {
    var cur = Prefs.get(email);
    Object.keys(patch).forEach(function (k) { if (k in Prefs.DEFAULTS) cur[k] = patch[k]; });
    var s = JSON.stringify(cur);
    if (s.length > 8000) throw new AppError('Preferences are too large — remove some saved views.');
    PropertiesService.getScriptProperties().setProperty('prefs:' + email, s);
    return cur;
  },
};

/* ---------------- payload builders ---------------- */

var Boot = {
  payload: function (me) {
    var today = todayIso_();
    var pros = Db.list('Pros');
    var projects = Db.list('Projects');
    var tasks = Db.list('Tasks');
    var proBy = {};
    pros.forEach(function (p) { proBy[p.org_id] = p; });
    var projBy = {};
    projects.forEach(function (p) { projBy[p.project_id] = p; });
    var taskBy = {};
    tasks.forEach(function (t) { taskBy[t.task_id] = t; });

    var prog = {};
    var projCount = {};
    var secProg = {}; // project → section → { d, n }, same counting as `prog`
    tasks.forEach(function (t) {
      if (t.entity_type !== 'PROJECT' || t.status === 'SKIPPED') return;
      var a = prog[t.entity_id] || (prog[t.entity_id] = { d: 0, n: 0 });
      a.n++;
      if (t.status === 'DONE') a.d++;
      var sp = secProg[t.entity_id] || (secProg[t.entity_id] = {});
      var b = sp[t.section] || (sp[t.section] = { d: 0, n: 0 });
      b.n++;
      if (t.status === 'DONE') b.d++;
    });
    projects.forEach(function (p) {
      var a = prog[p.project_id];
      p.progress = p.pipeline_status === 'COMPLETE' ? 100 : a && a.n ? Math.round((a.d / a.n) * 100) : 0;
      var pro = proBy[p.org_id];
      p.business_name = pro ? pro.business_name : p.org_id;
      if (!p.archived) projCount[p.org_id] = (projCount[p.org_id] || 0) + 1;
    });
    pros.forEach(function (p) {
      p.projects = projCount[p.org_id] || 0;
      delete p.intake_state;
    });

    var cutoff = addDays_(today, -14);
    var holdYears = Release.holdYears();
    var waitingOnPrior = Release.priorYearWaiting(projects);
    var myTasks = tasks.filter(function (t) {
      if (t.assignee_email !== me.email) return false;
      if (Release.held(t, taskBy)) return false; // waiting on the step before it
      if (holdYears.length && Release.heldByYear(t, projBy[t.entity_id], holdYears)) return false; // later steps of a held tax year
      if (Release.heldByPriorYear(t, projBy[t.entity_id], waitingOnPrior)) return false; // return waits on an earlier year's return
      if (Release.notYet(t, projBy[t.entity_id])) return false; // later step, project hasn't reached it and it isn't near its date
      if (Snooze.isSnoozed(t)) return false; // snoozed until its date
      if (t.status === 'DONE') return String(t.completed_at || '').slice(0, 10) >= cutoff;
      if (t.status === 'SKIPPED') return false;
      var rec = t.entity_type === 'PRO' ? proBy[t.entity_id] : projBy[t.entity_id];
      return rec && !rec.archived;
    }).map(function (t) { return Boot.decorateTask(t, proBy, projBy, taskBy, prog, secProg); });

    var timer = Timer.running(me.email);
    if (timer) {
      var tp = projBy[timer.project_id];
      timer.label = tp ? (proBy[tp.org_id] ? proBy[tp.org_id].business_name : tp.org_id) + ' · TY' + tp.tax_year : timer.project_id;
    }

    return {
      user: { email: me.email, name: me.name, initials: me.initials, color: me.color, roles: me.roles, admin: Identity.hasRole(me, ['EXEC', 'ADMIN']) },
      prefs: Prefs.get(me.email),
      team: Identity.roster(),
      pros: pros,
      projects: projects,
      stale: Activity.config(),
      myTasks: myTasks,
      snoozed_mine: tasks.filter(function (t) {
        return t.assignee_email === me.email && Snooze.isSnoozed(t) && projBy[t.entity_id] && !projBy[t.entity_id].archived;
      }).map(function (t) { return Boot.decorateTask(t, proBy, projBy, taskBy, prog, secProg); }),
      inbox: Sfdc.inbox(),
      notices: Notices.forMe(me.email),
      cancel_reviews: Churn.pendingFor(me),
      reviews: PeerReviews.open(),
      timer: timer,
      config: {
        today: today,
        labels: LABELS,
        enums: ENUMS,
        timer_max_hours: Number(getProp_(PROP.TIMER_MAX_HOURS, DEFAULTS.TIMER_MAX_HOURS)),
        sfdc_last_sync: getProp_(PROP.LAST_SFDC_SYNC),
        sfdc_first_year: Sfdc.firstYear(),
        game_enabled: Game.settings().enabled,
        url: Boot.url(),
      },
      server_time: nowIso_(),
    };
  },

  url: function () {
    try { return ScriptApp.getService().getUrl(); } catch (e) { return ''; }
  },

  decorateTask: function (t, proBy, projBy, taskBy, prog, secProg) {
    var out = {};
    for (var k in t) out[k] = t[k];
    if (t.entity_type === 'PROJECT') {
      var p = projBy[t.entity_id];
      out.project_id = t.entity_id;
      out.org_id = p ? p.org_id : '';
      out.biz = p && proBy[p.org_id] ? proBy[p.org_id].business_name : t.entity_id;
      out.context = p ? (LABELS.FILING_TYPE[p.filing_type] || p.filing_type) + ' · TY' + p.tax_year : '';
      if (p) {
        // project context for the My Tasks row: stage, time in stage, docs, progress
        out.stage = p.pipeline_status;
        out.stage_since = String(p.stage_changed_at || '').slice(0, 10);
        out.docs = proBy[p.org_id] ? proBy[p.org_id].doc_collection_status || '' : '';
        var pp = prog && prog[t.entity_id], sp = secProg && secProg[t.entity_id] && secProg[t.entity_id][t.section];
        out.proj_done = pp ? pp.d : 0; out.proj_total = pp ? pp.n : 0;
        out.sec_done = sp ? sp.d : 0; out.sec_total = sp ? sp.n : 0;
        // the task's section is earlier than the stage the project is already in (extension work is date-driven, so never flagged)
        var seq = ENUMS.PIPELINE_SEQUENCE, secStage = SECTION_STAGE[t.section];
        var si = secStage ? seq.indexOf(secStage) : -1, pi = seq.indexOf(p.pipeline_status);
        out.past_stage = t.section !== 'EXTENSION' && si >= 0 && pi >= 0 && si < pi ? p.pipeline_status : '';
      }
    } else {
      out.org_id = t.entity_id;
      out.biz = proBy[t.entity_id] ? proBy[t.entity_id].business_name : t.entity_id;
      out.context = 'Pro';
    }
    out.blocked_count = String(t.blocked_by || '').split(',').filter(function (id) {
      return id && taskBy[id] && taskBy[id].status !== 'DONE' && taskBy[id].status !== 'SKIPPED';
    }).length;
    return out;
  },

  proDetail: function (orgId) {
    var pro = Db.get('Pros', orgId);
    if (!pro) throw new AppError('Pro ' + orgId + ' not found.', 'NOT_FOUND');
    var projects = Db.where('Projects', function (p) { return p.org_id === orgId; });
    projects.forEach(function (p) { p.business_name = pro.business_name; });
    return {
      pro: pro,
      projects: projects,
      tasks: Tasks.forEntity('PRO', orgId),
      notes: Notes.forEntity('PRO', orgId),
      audit: Audit.forEntity('PRO', orgId, 100),
      answers: Intake.answers(orgId),
      queue: Db.where('SfdcIntakeQueue', function (q) { return q.org_id === orgId; })[0] || null,
    };
  },

  projectDetail: function (projectId) {
    var project = Db.get('Projects', projectId);
    if (!project) throw new AppError('Project ' + projectId + ' not found.', 'NOT_FOUND');
    var pro = Db.get('Pros', project.org_id);
    project.business_name = pro ? pro.business_name : project.org_id;
    return {
      project: project,
      pro: pro,
      tasks: Tasks.forEntity('PROJECT', projectId),
      notes: Notes.forEntity('PROJECT', projectId),
      audit: Audit.forEntity('PROJECT', projectId, 100),
      history: Stages.forProject(projectId),
      time: Timer.forProject(projectId),
      outstanding: Outstanding.forProject(projectId),
      reviews: PeerReviews.forProject(projectId),
    };
  },

  intake: function (orgId) {
    var d = Boot.proDetail(orgId);
    var loads = Assign.loads();
    // The balanced pick ignores this pro's own current assignment, so the
    // advisor it was auto-assigned to isn't penalized for holding it.
    var cur = d.pro.assigned_advisor_email;
    var without = loads.map(function (l) {
      return l.email === cur && !d.pro.archived ? { email: l.email, name: l.name, count: l.count - 1, accepting: l.accepting, lastAssigned: l.lastAssigned } : l;
    });
    return {
      pro: d.pro,
      projects: d.projects,
      tasks: d.tasks,
      answers: d.answers,
      queue: d.queue,
      loads: loads,
      suggested_advisor: Assign.nextAdvisor(without),
      questions: INTAKE_QUESTIONS,
      drive_configured: !!getProp_(PROP.DRIVE_PARENT),
      drive_parent_name: Boot.driveParentName(),
    };
  },

  driveParentName: function () {
    var id = getProp_(PROP.DRIVE_PARENT);
    if (!id) return '';
    try { return DriveApp.getFolderById(id).getName(); } catch (e) { return '(folder not accessible)'; }
  },

  settings: function () {
    var last = getProp_(PROP.LAST_SFDC_RESULT);
    return {
      db_url: Db.spreadsheet().getUrl(),
      sfdc_sheet_id: getProp_(PROP.SFDC_SHEET_ID),
      sfdc_tab: getProp_(PROP.SFDC_TAB),
      drive_parent_id: getProp_(PROP.DRIVE_PARENT),
      drive_parent_name: Boot.driveParentName(),
      email_domain: getProp_(PROP.EMAIL_DOMAIN, DEFAULTS.EMAIL_DOMAIN),
      timer_max_hours: Number(getProp_(PROP.TIMER_MAX_HOURS, DEFAULTS.TIMER_MAX_HOURS)),
      sfdc_last_sync: getProp_(PROP.LAST_SFDC_SYNC),
      sfdc_last_result: last ? JSON.parse(last) : null,
      sfdc_first_year: Sfdc.firstYear(),
      triggers: ScriptApp.getProjectTriggers().map(function (t) { return t.getHandlerFunction(); }),
      export: Exports.status(),
      feedback_email: Feedback.recipient(),
      game: Game.settings(),
      release: Release.status(),
      start_fix: StartFix.status(),
      hold_years: Release.holdYears().join(', '),
      filing_dates: FilingDates.status(),
      activity: Activity.status(),
      restore: Restore.status(),
      digest: Digest.status(),
      churn: (function () {
        var c = Churn.config();
        var last = getProp_(PROP.LAST_CHURN);
        return { sheet_id: c.sheet_id, tab: c.tab, enabled: c.enabled, tbc: c.tbc, notice_admin: c.notice_admin, last: last ? JSON.parse(last) : null };
      })(),
      plan_flag: (function () {
        var c = PlanFlags.config();
        var last = getProp_(PROP.LAST_PLAN_FLAG);
        return { sheet_id: c.sheet_id, enabled: c.enabled, return_cards: c.return_cards, last: last ? JSON.parse(last) : null };
      })(),
      url: Boot.url(),
    };
  },

  saveSettings: function (s) {
    function idFrom(v) {
      var m = String(v || '').match(/[-\w]{25,}/);
      return m ? m[0] : String(v || '').trim();
    }
    if ('sfdc_tab' in s) setProp_(PROP.SFDC_TAB, String(s.sfdc_tab || '').trim());
    if ('sfdc_sheet_id' in s) {
      var sid = idFrom(s.sfdc_sheet_id);
      var linkTab = tabFromLink_(s.sfdc_sheet_id, sid); // a pasted link with #gid= picks its tab
      setProp_(PROP.SFDC_SHEET_ID, sid);
      if (linkTab) setProp_(PROP.SFDC_TAB, linkTab);
    }
    if ('drive_parent_id' in s) setProp_(PROP.DRIVE_PARENT, idFrom(s.drive_parent_id));
    if ('export_sheet_id' in s) {
      var eid = idFrom(s.export_sheet_id);
      if (eid) SpreadsheetApp.openById(eid); // fails loudly if not accessible
      setProp_(PROP.EXPORT_SHEET_ID, eid);
    }
    if ('churn_sheet_id' in s) {
      var cid = idFrom(s.churn_sheet_id);
      if (cid) {
        var cTab = tabFromLink_(s.churn_sheet_id, cid);
        setProp_(PROP.CHURN_SHEET_ID, cid);
        if (cTab) setProp_(PROP.CHURN_TAB, cTab);
      }
    }
    if ('billing_sheet_id' in s) {
      var bid = idFrom(s.billing_sheet_id);
      if (bid) { SpreadsheetApp.openById(bid); setProp_(PROP.BILLING_SHEET_ID, bid); } // fails loudly if not accessible
    }
    if ('plan_flag_enabled' in s) setProp_(PROP.PLAN_FLAG_ENABLED, s.plan_flag_enabled ? 'true' : 'false');
    if ('return_cards_enabled' in s) setProp_(PROP.RETURN_CARDS_ENABLED, s.return_cards_enabled ? 'true' : 'false');
    if ('daily_hold_years' in s) {
      var yrs = String(s.daily_hold_years || '').split(/[,\s]+/).filter(Boolean);
      if (yrs.some(function (y) { return !/^\d{4}$/.test(y); })) throw new AppError('Tax years look like 2026, separated by commas.', 'VALIDATION');
      setProp_(PROP.DAILY_HOLD_YEARS, yrs.join(','));
    }
    if ('stale_days' in s || 'stale_deep_days' in s) Activity.setDays(s.stale_days, s.stale_deep_days);
    if ('game_enabled' in s) setProp_(PROP.GAME_ENABLED, s.game_enabled ? 'true' : 'false');
    ['game_start', 'game_end'].forEach(function (k) {
      if (!(k in s)) return;
      var v = String(s[k] || '').trim();
      if (v && !/^\d{4}-\d{2}-\d{2}$/.test(v)) throw new AppError('Contest dates look like 2026-10-31.', 'VALIDATION');
      setProp_(k === 'game_start' ? PROP.GAME_START : PROP.GAME_END, v);
    });
    if ('game_goal' in s) {
      var g = Number(s.game_goal);
      if (!(g > 0)) throw new AppError('The team goal must be a number of points above 0.', 'VALIDATION');
      setProp_(PROP.GAME_GOAL, Math.round(g));
    }
    if ('game_prize' in s) setProp_(PROP.GAME_PRIZE, String(s.game_prize || '').trim().slice(0, 200));
    if ('feedback_email' in s) setProp_(PROP.FEEDBACK_EMAIL, String(s.feedback_email || '').trim());
    if ('digest_channel' in s) setProp_(PROP.DIGEST_CHANNEL, ['slack', 'email'].indexOf(s.digest_channel) >= 0 ? s.digest_channel : 'off');
    if (s.slack_token) {
      var tok = String(s.slack_token).trim();
      if (tok === 'clear') setProp_(PROP.SLACK_TOKEN, '');
      else if (!/^xoxb-/.test(tok)) throw new AppError('That isn\'t a Slack bot token. It starts with xoxb-.', 'VALIDATION');
      else { setProp_(PROP.SLACK_TOKEN, tok); setProp_(PROP.SLACK_IDS, '{}'); }
    }
    if ('churn_tbc' in s) setProp_(PROP.CHURN_TBC, s.churn_tbc ? 'true' : 'false');
    if ('churn_notice_admin' in s) {
      var na = String(s.churn_notice_admin || '').trim().toLowerCase();
      if (na) {
        var adm = Identity.find(na);
        if (!adm || !adm.active || !Identity.hasRole(adm, ['EXEC', 'ADMIN'])) throw new AppError('Pick an active admin from the list.', 'VALIDATION');
      }
      setProp_(PROP.CHURN_NOTICE_ADMIN, na);
    }
    if ('churn_enabled' in s) setProp_(PROP.CHURN_ENABLED, s.churn_enabled ? 'true' : 'false');
    if ('email_domain' in s) setProp_(PROP.EMAIL_DOMAIN, String(s.email_domain || '').replace(/^@/, '').trim());
    if ('timer_max_hours' in s) {
      var h = Number(s.timer_max_hours);
      if (!(h > 0 && h <= 24)) throw new AppError('Timer max must be between 1 and 24 hours.');
      setProp_(PROP.TIMER_MAX_HOURS, h);
    }
    Setup.installTriggers();
    return Boot.settings();
  },
};

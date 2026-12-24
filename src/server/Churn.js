/**
 * Churn — find pros that canceled, from the Salesforce retention / detach report,
 * and ask their advisor to confirm. Nothing is archived automatically.
 *
 * Source: the Tax Detach tab (or the legacy "Bizsol Retention Data" Tax tab).
 * One row per retention case, read per org:
 *   - "Closed - Canceled" (legacy sheets: Status Closed + Sub-Status Lost) = canceled.
 *     A newer "Closed - Saved" means the pro was saved since, so no cancellation.
 *   - "New" / "In Progress" = an active retention case (information only).
 *   - "To Be Churned" = information only, shown differently (can be switched off).
 *
 * Each day the job (once an admin turns it on in Settings):
 *   - raises a "Confirm cancellation" card (CancelReviews) for the pro's advisor and
 *     admins for each canceled pro. Confirming archives the pro and every return that
 *     isn't Complete (completed returns stay as history); "keep" dismisses it.
 *   - sends one-time Inbox notices for active retention cases and To Be Churned, to the
 *     pro's advisor and one visibility admin chosen in Settings (not every admin). They clear
 *     on their own when the case is resolved.
 *   - withdraws pending cards whose cancellation no longer applies (e.g. saved since).
 * The ChurnLog tab remembers how many canceled cases each pro had when it was decided,
 * so a decision sticks until a NEW canceled case appears.
 */

function churnTrigger() {
  var out = null;
  if (Churn.config().enabled) out = Churn.run();
  if (PlanFlags.config().enabled) {
    try { PlanFlags.run(); } catch (e) {
      setProp_(PROP.LAST_PLAN_FLAG, JSON.stringify({ at: nowIso_(), error: String(e && e.message || e) }));
    }
  }
  return out;
}

var Churn = {
  REASON: 'Churned: Salesforce retention case Closed - Canceled (confirmed in Tax Manager)',

  config: function () {
    return {
      sheet_id: getProp_(PROP.CHURN_SHEET_ID, DEFAULTS.CHURN_SHEET_ID),
      tab: getProp_(PROP.CHURN_TAB, DEFAULTS.CHURN_TAB),
      enabled: getProp_(PROP.CHURN_ENABLED) === 'true',
      tbc: getProp_(PROP.CHURN_TBC, 'true') !== 'false', // To Be Churned notices
      // Heads-up notices go to the pro's advisor plus this one admin (for visibility).
      notice_admin: String(getProp_(PROP.CHURN_NOTICE_ADMIN, '') || '').trim().toLowerCase(),
    };
  },

  /** Every org in the report with its latest cancel / save / open / to-be-churned case times. */
  scan: function () {
    var cfg = Churn.config();
    var ss;
    try { ss = SpreadsheetApp.openById(cfg.sheet_id); } catch (e) {
      throw new AppError('Can\'t open the churn report. Share it with the account Tax Manager runs as, or fix the link in Settings.', 'NOT_CONFIGURED');
    }
    var sh = ss.getSheetByName(cfg.tab);
    if (!sh) throw new AppError('The churn report has no "' + cfg.tab + '" tab.', 'NOT_CONFIGURED');
    var values = sh.getDataRange().getValues();
    var norm = (values[0] || []).map(function (h) { return String(h).trim().toLowerCase().replace(/[_-]/g, ' ').replace(/\s+/g, ' '); });
    var col = function (names) { for (var i = 0; i < names.length; i++) { var at = norm.indexOf(names[i]); if (at >= 0) return at; } return -1; };
    var cStatus = col(['status']), cSub = col(['sub status', 'substatus']), cOrg = col(['org id', 'orgid', 'organization id']), cName = col(['account name', 'account']);
    // Date opened lets us order cases by time (the Tax Detach tab is newest-first).
    var cDate = col(['date time opened', 'date opened', 'created date']);
    var cCase = col(['case number', 'case #', 'case']);
    if (cStatus < 0 || cOrg < 0) {
      throw new AppError('The churn report\'s "' + cfg.tab + '" tab needs Status and Org ID columns.', 'NOT_CONFIGURED');
    }
    // No Sub-Status column (Tax Detach tab): the kind comes from the Status text.
    // Legacy Sub-Status sheets (no reliable dates) and sheets without a date column: row order is time (oldest first).
    var when = function (v, r) {
      var t = v instanceof Date ? v.getTime() : Date.parse(String(v || ''));
      return isNaN(t) ? -r : t; // unparsable: assume a newest-first sheet
    };
    var by = {};
    for (var r = 1; r < values.length; r++) {
      var row = values[r];
      var org = String(row[cOrg] == null ? '' : row[cOrg]).trim().replace(/\.0+$/, '');
      if (!/^\d+$/.test(org)) continue;
      var status = String(row[cStatus] || '').trim().toLowerCase();
      var t = cSub < 0 && cDate >= 0 ? when(row[cDate], r) : r;
      var kind = '';
      if (cSub >= 0) {
        var sub = String(row[cSub] || '').trim().toLowerCase();
        if (status === 'closed' && sub === 'lost') kind = 'lost';
        else if (status === 'closed' && sub === 'saved') kind = 'saved';
      } else if (status === 'closed - canceled') kind = 'lost';
      else if (status === 'closed - saved') kind = 'saved';
      else if (status === 'new' || status === 'in progress') kind = 'open';
      else if (status === 'to be churned') kind = 'tbc';
      var a = by[org] || (by[org] = { org_id: org, business_name: '', lost_cases: 0, lastLost: -Infinity, lastSaved: -Infinity, lastOpen: -Infinity, lastTbc: -Infinity, openCase: '', tbcCase: '' });
      if (cName >= 0 && row[cName]) a.business_name = String(row[cName]).trim();
      var caseNo = cCase >= 0 ? String(row[cCase] == null ? '' : row[cCase]).trim().replace(/\.0+$/, '') : '';
      if (kind === 'lost') { a.lost_cases++; if (t > a.lastLost) a.lastLost = t; }
      else if (kind === 'saved') { if (t > a.lastSaved) a.lastSaved = t; }
      else if (kind === 'open') { if (t > a.lastOpen) { a.lastOpen = t; a.openCase = caseNo || String(t); } }
      else if (kind === 'tbc') { if (t > a.lastTbc) { a.lastTbc = t; a.tbcCase = caseNo || String(t); } }
    }
    return Object.keys(by).map(function (k) { return by[k]; });
  },

  /** Canceled pros: a canceled case, no newer save, and no newer open retention case. */
  isCanceled: function (a) {
    return a.lost_cases > 0 && a.lastSaved < a.lastLost && a.lastOpen < a.lastLost;
  },

  /** What the report says about each org: canceled (confirm), retention (open case) or tbc, else none. */
  readAll: function () {
    var out = { confirm: [], retention: [], tbc: [] };
    Churn.scan().forEach(function (a) {
      if (Churn.isCanceled(a)) { out.confirm.push({ org_id: a.org_id, business_name: a.business_name, lost_cases: a.lost_cases }); return; }
      if (a.lastLost >= Math.max(a.lastOpen, a.lastTbc) || a.lastSaved >= Math.max(a.lastOpen, a.lastTbc)) return; // closed since
      if (a.lastTbc > -Infinity && a.lastTbc >= a.lastOpen) out.tbc.push({ org_id: a.org_id, business_name: a.business_name, case_key: a.tbcCase });
      else if (a.lastOpen > -Infinity) out.retention.push({ org_id: a.org_id, business_name: a.business_name, case_key: a.openCase });
    });
    return out;
  },

  /** Canceled orgs from the report: [{ org_id, business_name, lost_cases }]. */
  read: function () { return Churn.readAll().confirm; },

  /**
   * Who gets a heads-up notice about a pro: its advisor, plus the one admin chosen in Settings
   * for visibility (if any). Other admins are NOT included; they still see every Confirm
   * cancellation card.
   */
  recipients: function (pro) {
    var to = [];
    if (pro && pro.assigned_advisor_email) to.push(String(pro.assigned_advisor_email).toLowerCase());
    var admin = Churn.config().notice_admin;
    if (admin && to.indexOf(admin) < 0) to.push(admin);
    return to;
  },

  /**
   * Heads-ups clear on their own when the case behind them is resolved: the pro is archived
   * or kept, the case is no longer open / To Be Churned in the report (saved, or canceled and
   * now a Confirm card), or the person is no longer meant to get it (e.g. the first send that
   * went to every admin).
   */
  tidyNotices_: function (all) {
    var open = {}, tbc = {};
    all.retention.forEach(function (c) { open[c.org_id] = true; });
    all.tbc.forEach(function (c) { tbc[c.org_id] = true; });
    var cfg = Churn.config();
    var cleared = 0;
    Db.where('Notices', function (n) { return !n.dismissed_at; }).forEach(function (n) {
      var pro = Db.get('Pros', n.org_id);
      var live = pro && !pro.archived && Churn.recipients(pro).indexOf(String(n.recipient_email).toLowerCase()) >= 0 &&
        (n.kind === 'RETENTION_OPEN' ? open[n.org_id] : n.kind === 'TBC' ? (cfg.tbc && tbc[n.org_id]) : true);
      if (live) return;
      Db.update('Notices', n.notice_id, { dismissed_at: nowIso_() });
      cleared++;
    });
    return cleared;
  },

  /** What a run would do now. No writes. */
  plan: function () {
    var all = Churn.readAll();
    var cfg = Churn.config();
    var log = {};
    Db.list('ChurnLog').forEach(function (l) { log[l.org_id] = l; });
    var reviews = {};
    Db.list('CancelReviews').forEach(function (rv) { reviews[rv.review_id] = rv; });
    var projectsBy = {};
    Db.list('Projects').forEach(function (p) { (projectsBy[p.org_id] = projectsBy[p.org_id] || []).push(p); });
    var actions = [];
    var confirmBy = {};
    all.confirm.forEach(function (c) { confirmBy[c.org_id] = c; });
    all.confirm.forEach(function (c) {
      var l = log[c.org_id];
      if (l && Number(l.lost_cases || 0) >= c.lost_cases) return; // this cancellation was already decided
      var pro = Db.get('Pros', c.org_id);
      var rid = 'CANCEL-' + c.org_id + '-' + c.lost_cases;
      var a = { kind: 'CONFIRM', org_id: c.org_id, business_name: pro ? pro.business_name : c.business_name, lost_cases: c.lost_cases, review_id: rid };
      if (!pro) a.action = 'NO_PRO';
      else if (pro.archived) a.action = 'ALREADY_ARCHIVED';
      else if (reviews[rid]) a.action = 'ALREADY_RAISED';
      else {
        var mine = (projectsBy[c.org_id] || []).filter(function (p) { return !p.archived; });
        a.action = 'ASK';
        a.projects = mine.filter(function (p) { return p.pipeline_status !== 'COMPLETE'; }).map(function (p) { return p.project_id; });
        a.kept_complete = mine.length - a.projects.length;
      }
      actions.push(a);
    });
    // Pending cards that no longer apply (saved since, or a newer cancellation replaced them).
    Object.keys(reviews).forEach(function (k) {
      var rv = reviews[k];
      var c = confirmBy[rv.org_id];
      if (rv.source !== 'PLAN' && rv.source !== 'RETURNS' && rv.status === 'PENDING' && !(c && c.lost_cases === Number(rv.lost_cases))) {
        actions.push({ kind: 'CONFIRM', action: 'WITHDRAW', org_id: rv.org_id, business_name: rv.business_name, review_id: rv.review_id });
      }
    });
    var notify = function (list, kind, prefix) {
      list.forEach(function (c) {
        var pro = Db.get('Pros', c.org_id);
        if (!pro || pro.archived) return;
        var id = prefix + c.org_id + '-' + c.case_key;
        var to = Churn.recipients(pro).filter(function (email) { return !Db.get('Notices', id + '-' + email); });
        if (!to.length) return;
        actions.push({ kind: kind, action: 'NOTIFY', org_id: c.org_id, business_name: pro.business_name, notice_id: id, recipients: to });
      });
    };
    notify(all.retention, 'RETENTION', 'RETAIN-');
    if (cfg.tbc) notify(all.tbc, 'TBC', 'TBC-');
    var ask = actions.filter(function (a) { return a.action === 'ASK'; });
    var count = function (kind) { return actions.filter(function (a) { return a.kind === kind && a.action === 'NOTIFY'; }).length; };
    return {
      tab: cfg.tab, canceled_in_report: all.confirm.length,
      to_ask: ask.length, returns_to_archive: ask.reduce(function (n, a) { return n + a.projects.length; }, 0),
      complete_returns_kept: ask.reduce(function (n, a) { return n + a.kept_complete; }, 0),
      retention_notices: count('RETENTION'), tbc_notices: count('TBC'), tbc_enabled: cfg.tbc,
      to_withdraw: actions.filter(function (a) { return a.action === 'WITHDRAW'; }).length,
      already_raised: actions.filter(function (a) { return a.action === 'ALREADY_RAISED'; }).length,
      not_in_tax_manager: actions.filter(function (a) { return a.action === 'NO_PRO'; }).length,
      actions: actions,
    };
  },

  /** Raise confirmation cards and send notices. Locks in small batches. Archives nothing. */
  run: function () {
    Db.clearCache();
    var p = Churn.plan();
    var todo = p.actions.filter(function (a) { return a.action === 'ASK' || a.action === 'WITHDRAW' || a.action === 'NOTIFY'; });
    var t0 = Date.now();
    var done = { asked: 0, withdrawn: 0, retention: 0, tbc: 0, deferred: 0, cleared: 0 };
    var CHUNK = 10;
    for (var i = 0; i < todo.length; i += CHUNK) {
      if (Date.now() - t0 > 240000) { done.deferred += todo.length - i; break; }
      var batch = todo.slice(i, i + CHUNK);
      Locks.withLock(function () {
        batch.forEach(function (a) {
          if (a.action === 'ASK') {
            if (Db.get('CancelReviews', a.review_id)) return;
            Db.insert('CancelReviews', {
              review_id: a.review_id, org_id: a.org_id, business_name: a.business_name, lost_cases: a.lost_cases,
              status: 'PENDING', created_at: nowIso_(), decided_by: '', decided_at: '', note: '',
            });
            Churn.markDetach_(a.review_id);
            done.asked++;
          } else if (a.action === 'WITHDRAW') {
            var rv = Db.get('CancelReviews', a.review_id);
            if (rv && rv.status === 'PENDING') {
              Db.update('CancelReviews', a.review_id, { status: 'WITHDRAWN', decided_at: nowIso_(), note: 'No longer canceled in the report' });
              Churn.restoreLifecycle_(rv);
              done.withdrawn++;
            }
          } else {
            var msg = a.kind === 'TBC'
              ? 'Salesforce marked this pro "To Be Churned". Nothing to confirm yet. Watch for a confirmation card if the case closes as canceled.'
              : 'This pro has an active retention case in Salesforce. You can reach out to try to save them, or see what is in motion for them. Nothing to confirm.';
            a.recipients.forEach(function (email) {
              Notices.add({
                notice_id: a.notice_id + '-' + email, recipient_email: email, kind: a.kind === 'TBC' ? 'TBC' : 'RETENTION_OPEN',
                org_id: a.org_id, business_name: a.business_name, message: msg,
              });
            });
            if (a.kind === 'TBC') done.tbc++; else done.retention++;
          }
        });
      });
    }
    // pros with a card waiting show as Detach in the lists (also catches cards raised before this existed)
    Locks.withLock(function () {
      Db.where('CancelReviews', function (r) { return r.status === 'PENDING' && !r.prev_lifecycle && r.source !== 'PLAN' && r.source !== 'RETURNS'; })
        .forEach(function (r) { Churn.markDetach_(r.review_id); });
    });
    if (!done.deferred) {
      Locks.withLock(function () { done.cleared = Churn.tidyNotices_(Churn.readAll()); });
    }
    var result = {
      at: nowIso_(), notices_cleared: done.cleared, canceled_in_report: p.canceled_in_report, asked: done.asked, withdrawn: done.withdrawn,
      retention_notices: done.retention, tbc_notices: done.tbc, not_in_tax_manager: p.not_in_tax_manager, deferred: done.deferred,
    };
    setProp_(PROP.LAST_CHURN, JSON.stringify(result));
    return result;
  },

  /** Show the pro as Detach while its cancellation card waits. Remembers the old status for "keep". */
  markDetach_: function (reviewId) {
    var r = Db.get('CancelReviews', reviewId);
    var pro = r && Db.get('Pros', r.org_id);
    if (!pro || pro.archived || pro.lifecycle_status === 'DETACH' || pro.lifecycle_status === 'PENDING_DETACH') return;
    Db.update('CancelReviews', reviewId, { prev_lifecycle: pro.lifecycle_status || 'ACTIVE_PROJECT' });
    Db.update('Pros', pro.org_id, { lifecycle_status: 'PENDING_DETACH' });
    Audit.log('PRO', pro.org_id, 'Flagged as pending detach (cancellation waiting for the advisor)', 'lifecycle_status', pro.lifecycle_status, 'PENDING_DETACH');
  },

  /** The cancellation was not confirmed or no longer applies: put the pro's status back. */
  restoreLifecycle_: function (r) {
    var pro = Db.get('Pros', r.org_id);
    if (!pro || pro.lifecycle_status !== 'PENDING_DETACH') return;
    var back = r.prev_lifecycle || 'ACTIVE_PROJECT';
    Db.update('Pros', pro.org_id, { lifecycle_status: back });
    Audit.log('PRO', pro.org_id, 'Pending detach cleared', 'lifecycle_status', 'PENDING_DETACH', back);
  },

  /** Cards waiting on this person: an admin sees all, an advisor sees their own pros'. */
  pendingFor: function (me) {
    var admin = Identity.hasRole(me, ['EXEC', 'ADMIN']);
    return Db.where('CancelReviews', function (r) {
      if (r.status !== 'PENDING') return false;
      if (admin) return true;
      var pro = Db.get('Pros', r.org_id);
      return !!pro && String(pro.assigned_advisor_email || '').toLowerCase() === me.email;
    }).sort(function (a, b) { return (a.created_at || '') < (b.created_at || '') ? -1 : 1; });
  },

  /** Load a pending card and check this person may decide it (the pro's advisor, or an admin). */
  openReview_: function (id, me) {
    var r = Db.get('CancelReviews', id);
    if (!r) throw new AppError('That cancellation card no longer exists.', 'NOT_FOUND');
    var pro = Db.get('Pros', r.org_id);
    var ok = Identity.hasRole(me, ['EXEC', 'ADMIN']) || (!!pro && String(pro.assigned_advisor_email || '').toLowerCase() === me.email);
    if (!ok) throw new AppError('Only this pro\'s advisor or an admin can decide this.', 'FORBIDDEN');
    if (r.status !== 'PENDING') {
      throw new AppError('Already decided (' + r.status.toLowerCase() + (r.decided_by ? ' by ' + r.decided_by : '') + '). Refresh to see the latest.', 'CONFLICT');
    }
    return r;
  },

  logDecision_: function (r, action, returnsArchived, note) {
    var row = {
      org_id: r.org_id, business_name: r.business_name, lost_cases: Number(r.lost_cases), action: action,
      projects_archived: returnsArchived, processed_at: nowIso_(), note: note || '',
    };
    if (Db.get('ChurnLog', r.org_id)) Db.update('ChurnLog', r.org_id, row); else Db.insert('ChurnLog', row);
  },

  /** The advisor (or an admin) confirms the cancellation: archive the pro and its open returns. */
  confirm: function (id, me) {
    var r = Churn.openReview_(id, me);
    var pro = Db.get('Pros', r.org_id);
    var archivedReturns = [];
    var action = 'ALREADY_ARCHIVED';
    var ret = r.source === 'RETURNS';
    var plan = r.source === 'PLAN' || ret;
    var reason = ret ? 'Pro was already archived (returns confirmed in Tax Manager)' : plan ? PlanFlags.REASON : Churn.REASON;
    if (ret) {
      Db.where('Projects', function (x) { return x.org_id === r.org_id && !x.archived && x.pipeline_status !== 'COMPLETE'; })
        .forEach(function (x) { archivedReturns.push(Projects.archive(x.project_id, reason)); });
      action = 'ARCHIVE_RETURNS';
    }
    if (pro && !pro.archived) {
      Pros.archive(r.org_id, reason);
      Db.where('Projects', function (x) { return x.org_id === r.org_id && !x.archived && x.pipeline_status !== 'COMPLETE'; })
        .forEach(function (x) { archivedReturns.push(Projects.archive(x.project_id, reason)); });
      action = 'ARCHIVE';
    }
    if (pro && pro.lifecycle_status !== 'DETACH') {
      Db.update('Pros', r.org_id, { lifecycle_status: 'DETACH' });
      Audit.log('PRO', r.org_id, 'Detach confirmed', 'lifecycle_status', pro.lifecycle_status, 'DETACH');
    }
    Notices.resolveOrg(r.org_id);
    // A plan card has no Salesforce case count, so it must not overwrite the ChurnLog row the report dedupes on.
    if (!plan) Churn.logDecision_(r, action, archivedReturns.length, action === 'ARCHIVE' ? Churn.REASON : '');
    var review = Db.update('CancelReviews', id, { status: 'ARCHIVED', decided_by: me.email, decided_at: nowIso_() });
    if (r.source === 'PLAN') PlanFlags.clearOrg_(r.org_id, '');
    return { review: review, pro: Db.get('Pros', r.org_id), projects: archivedReturns };
  },

  /** The advisor (or an admin) says the pro is NOT canceled: leave everything as is. */
  keep: function (id, me) {
    var r = Churn.openReview_(id, me);
    Notices.resolveOrg(r.org_id);
    Churn.restoreLifecycle_(r);
    var plan = r.source === 'PLAN' || r.source === 'RETURNS';
    if (!plan) Churn.logDecision_(r, 'KEPT', 0, 'Kept by ' + me.email);
    Audit.log('PRO', r.org_id, r.source === 'RETURNS' ? 'Returns under an archived pro reviewed, left open' : plan ? 'Possible detach reviewed, pro kept' : 'Cancellation not confirmed, pro kept', 'churn', 'PENDING', 'KEPT');
    var kept = Db.update('CancelReviews', id, { status: 'KEPT', decided_by: me.email, decided_at: nowIso_() });
    if (r.source === 'PLAN') PlanFlags.clearOrg_(r.org_id, '');
    return { review: kept };
  },
};

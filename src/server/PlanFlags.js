/**
 * PlanFlags — "Possible detach" for pros whose tax plan has ended.
 *
 * Not every cancellation has a Tax Detach case: a pro who cancels Accounting loses Tax too and
 * the retention case lives on Accounting, and a tax-only drop can have no case at all. So the
 * daily job also reads the billing feed ("[Source] Billing Plan Details - Accounting & Tax",
 * tabs "Tax - Data Feed" and "Accounting - Data Feed") and flags active pros whose tax plan has
 * ended (no Current tax row).
 *
 * A flag is a TAG only: it sets Pros.possible_detach (text with the end date) and raises one
 * review card (CancelReviews, source PLAN) for the pro's advisor and admins. It never changes
 * the pro's status. Confirm detach uses the same path as a cancellation card (archives the pro
 * and its open returns, sets Detach). Keep dismisses it until the tax end date changes.
 * Preview (plan) writes nothing. A stale feed flags nothing.
 */

var PlanFlags = {
  STALE_DAYS: 4,
  REASON: 'Churned: tax plan ended in billing (confirmed in Tax Manager)',

  config: function () {
    return {
      sheet_id: getProp_(PROP.BILLING_SHEET_ID, DEFAULTS.BILLING_SHEET_ID),
      enabled: getProp_(PROP.PLAN_FLAG_ENABLED) === 'true',
    };
  },

  iso_: function (v) {
    if (v instanceof Date) {
      if (isNaN(v.getTime())) return '';
      var m = v.getMonth() + 1, d = v.getDate();
      return v.getFullYear() + '-' + (m < 10 ? '0' : '') + m + '-' + (d < 10 ? '0' : '') + d;
    }
    var s = String(v == null ? '' : v).trim();
    var a = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (a) return a[1] + '-' + a[2] + '-' + a[3];
    var b = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/);
    if (b) return b[3] + '-' + ('0' + b[1]).slice(-2) + '-' + ('0' + b[2]).slice(-2);
    return '';
  },

  /** One billing tab -> { org: { rows, current, lastEnd } } plus the newest Current end date (the feed's snapshot day). */
  readTab_: function (ss, name, required) {
    var sh = ss.getSheetByName(name);
    if (!sh) {
      if (required) throw new AppError('The billing sheet has no "' + name + '" tab.', 'NOT_CONFIGURED');
      return { by: {}, newest: '', missing: true };
    }
    var values = sh.getDataRange().getValues();
    var norm = (values[0] || []).map(function (h) { return String(h).trim().toLowerCase().replace(/[_-]/g, ' ').replace(/\s+/g, ' '); });
    var col = function (names) { for (var i = 0; i < names.length; i++) { var at = norm.indexOf(names[i]); if (at >= 0) return at; } return -1; };
    var cOrg = col(['organization id', 'org id', 'orgid']), cEnd = col(['plan end date', 'plan end']), cStatus = col(['status']);
    if (cOrg < 0 || cEnd < 0 || cStatus < 0) throw new AppError('The billing sheet\'s "' + name + '" tab needs Organization ID, Plan End Date and Status columns.', 'NOT_CONFIGURED');
    var by = {}, newest = '';
    for (var r = 1; r < values.length; r++) {
      var row = values[r];
      var org = String(row[cOrg] == null ? '' : row[cOrg]).trim().replace(/\.0+$/, '');
      if (!/^\d+$/.test(org)) continue;
      var end = PlanFlags.iso_(row[cEnd]);
      var current = String(row[cStatus] || '').trim().toLowerCase() === 'current';
      var a = by[org] || (by[org] = { rows: 0, current: false, lastEnd: '' });
      a.rows++;
      if (current) { a.current = true; if (end > newest) newest = end; }
      if (end > a.lastEnd) a.lastEnd = end;
    }
    return { by: by, newest: newest };
  },

  read: function () {
    var cfg = PlanFlags.config();
    var ss;
    try { ss = SpreadsheetApp.openById(cfg.sheet_id); } catch (e) {
      throw new AppError('Can\'t open the billing sheet. Share it with the account Tax Manager runs as, or fix the link in Settings.', 'NOT_CONFIGURED');
    }
    var tax = PlanFlags.readTab_(ss, 'Tax - Data Feed', true);
    var acct = PlanFlags.readTab_(ss, 'Accounting - Data Feed', false);
    return { tax: tax.by, acct: acct.by, snapshot: tax.newest };
  },

  daysBetween_: function (a, b) {
    return Math.floor((new Date(b + 'T12:00:00Z') - new Date(a + 'T12:00:00Z')) / 86400000);
  },

  /** What Salesforce says, as a short note (never blocks the check). */
  caseNotes_: function () {
    var out = {};
    try {
      Churn.scan().forEach(function (a) { out[a.org_id] = a; });
    } catch (e) { /* the retention report is optional here */ }
    return out;
  },

  detail_: function (taxEnd, acct, caseRow, snapshot) {
    var s = 'Tax plan ended ' + taxEnd + '. ';
    s += !acct || !acct.rows ? 'No accounting plan on record.' : acct.current ? 'Accounting is still active.' : 'Accounting ended ' + (acct.lastEnd || '(date unknown)') + '.';
    if (caseRow && caseRow.lastSaved > 0 && taxEnd && caseRow.lastSaved < Date.parse(taxEnd + 'T23:59:59Z')) {
      s += ' A Salesforce retention case was saved before the plan ended.';
    }
    if (snapshot) s += ' (Billing data as of ' + snapshot + '.)';
    return s;
  },

  /** Active pros whose tax plan has no Current row in the billing feed. */
  candidates_: function (feed) {
    var notes = PlanFlags.caseNotes_();
    var out = {};
    Db.list('Pros').forEach(function (pro) {
      if (pro.archived) return;
      if (pro.lifecycle_status === 'DETACH' || pro.lifecycle_status === 'PENDING_DETACH') return;
      var t = feed.tax[pro.org_id];
      if (!t || !t.rows || t.current) return; // never had tax (onboarding) or still active
      out[pro.org_id] = { org_id: pro.org_id, business_name: pro.business_name, tax_end: t.lastEnd, detail: PlanFlags.detail_(t.lastEnd, feed.acct[pro.org_id], notes[pro.org_id], feed.snapshot) };
    });
    return out;
  },

  /** What a run would do now. No writes. */
  plan: function () {
    var feed = PlanFlags.read();
    var res = { snapshot: feed.snapshot, stale: false, warning: '', to_flag: [], to_clear: [], already_flagged: 0, decided: 0, returns_open: 0 };
    if (!feed.snapshot || PlanFlags.daysBetween_(feed.snapshot, todayIso_()) > PlanFlags.STALE_DAYS) {
      res.stale = true;
      res.warning = 'The billing feed looks stale (newest active plan date: ' + (feed.snapshot || 'none') + '). Nothing will be flagged or cleared until it refreshes.';
      return res;
    }
    var cands = PlanFlags.candidates_(feed);
    var reviews = {};
    Db.list('CancelReviews').forEach(function (r) { reviews[r.review_id] = r; });
    var open = {};
    Db.list('Projects').forEach(function (p) { if (!p.archived && p.pipeline_status !== 'COMPLETE') open[p.org_id] = (open[p.org_id] || 0) + 1; });
    Object.keys(cands).forEach(function (o) {
      var c = cands[o];
      var id = 'PLAN-' + o + '-' + c.tax_end;
      c.review_id = id;
      c.open_returns = open[o] || 0;
      var rv = reviews[id];
      if (!rv) { res.to_flag.push(c); res.returns_open += c.open_returns; }
      else if (rv.status === 'PENDING') res.already_flagged++;
      else res.decided++;
    });
    Db.list('Pros').forEach(function (pro) {
      if (!pro.possible_detach) return;
      var c = cands[pro.org_id];
      if (pro.archived || !c || c.tax_end !== pro.possible_detach_end) res.to_clear.push({ org_id: pro.org_id, business_name: pro.business_name });
    });
    return res;
  },

  /** Tag the pros and raise the review cards. Archives nothing. */
  run: function () {
    Db.clearCache();
    var p = PlanFlags.plan();
    var result = { at: nowIso_(), snapshot: p.snapshot, stale: p.stale, flagged: 0, cleared: 0, already_flagged: p.already_flagged, warning: p.warning };
    if (p.stale) { setProp_(PROP.LAST_PLAN_FLAG, JSON.stringify(result)); return result; }
    var CHUNK = 10, t0 = Date.now();
    for (var i = 0; i < p.to_flag.length; i += CHUNK) {
      if (Date.now() - t0 > 240000) { result.deferred = p.to_flag.length - i; break; }
      var batch = p.to_flag.slice(i, i + CHUNK);
      Locks.withLock(function () {
        batch.forEach(function (c) {
          if (Db.get('CancelReviews', c.review_id)) return;
          Db.insert('CancelReviews', {
            review_id: c.review_id, org_id: c.org_id, business_name: c.business_name, lost_cases: 0, status: 'PENDING',
            created_at: nowIso_(), decided_by: '', decided_at: '', note: '', source: 'PLAN', detail: c.detail,
          });
          Db.update('Pros', c.org_id, { possible_detach: c.detail, possible_detach_end: c.tax_end });
          Audit.log('PRO', c.org_id, 'Flagged as possible detach: ' + c.detail, 'possible_detach', '', c.tax_end);
          result.flagged++;
        });
      });
    }
    Locks.withLock(function () {
      p.to_clear.forEach(function (c) { PlanFlags.clearOrg_(c.org_id, 'Tax plan is active again or the pro is no longer active'); result.cleared++; });
    });
    setProp_(PROP.LAST_PLAN_FLAG, JSON.stringify(result));
    return result;
  },

  /** Remove the tag and withdraw any waiting plan card for this pro. */
  clearOrg_: function (orgId, note) {
    var pro = Db.get('Pros', orgId);
    if (pro && (pro.possible_detach || pro.possible_detach_end)) {
      Db.update('Pros', orgId, { possible_detach: '', possible_detach_end: '' });
      Audit.log('PRO', orgId, 'Possible detach cleared', 'possible_detach', pro.possible_detach_end || 'TRUE', '');
    }
    Db.where('CancelReviews', function (r) { return r.org_id === orgId && r.source === 'PLAN' && r.status === 'PENDING'; })
      .forEach(function (r) { Db.update('CancelReviews', r.review_id, { status: 'WITHDRAWN', decided_at: nowIso_(), note: note || '' }); });
  },

  /** Open returns still sitting under a pro that is already archived (archiving a pro used to leave them behind). */
  orphans: function () {
    var archived = {};
    Db.list('Pros').forEach(function (p) { if (p.archived) archived[p.org_id] = p; });
    return Db.where('Projects', function (x) { return !x.archived && x.pipeline_status !== 'COMPLETE' && archived[x.org_id]; })
      .map(function (x) { return { project_id: x.project_id, org_id: x.org_id, business_name: archived[x.org_id].business_name, tax_year: x.tax_year, pipeline_status: x.pipeline_status }; });
  },

  /** One-time cleanup: archive those returns. Admin runs it after seeing the preview. */
  archiveOrphans: function () {
    var list = PlanFlags.orphans();
    var done = [];
    for (var i = 0; i < list.length; i += 10) {
      var batch = list.slice(i, i + 10);
      Locks.withLock(function () { batch.forEach(function (o) { done.push(Projects.archive(o.project_id, 'Pro was already archived')); }); });
    }
    return { archived: done.length, projects: done };
  },
};

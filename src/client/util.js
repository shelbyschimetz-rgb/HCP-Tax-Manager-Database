/* Shared client helpers: labels, dates, CSV, text. */

export let LABELS = {};
export let ENUMS = {};
let TODAY = new Date().toISOString().slice(0, 10);

export function initConfig(config) {
  LABELS = config.labels || {};
  ENUMS = config.enums || {};
  if (config.today) TODAY = config.today;
}

export function today() { return TODAY; }
/**
 * The tax year a new project is most likely for. Returns for last year are worked all year (filing, then
 * extensions through Oct 15), so Jan 1 to Oct 31 defaults to last year. From Nov 1 new projects are for this year.
 */
export function defaultTaxYear(iso) {
  const d = iso || TODAY;
  const y = Number(d.slice(0, 4));
  return d.slice(5) >= '11-01' ? y : y - 1;
}

/**
 * How long a project has been quiet. Returns null when it isn't expected to move
 * (Complete, archived, or the pro is Pending detach or Detach). Blocked projects count:
 * they need chasing. Tax years that haven't ended count from Jan 1 after them. level 1 = at `cfg.amber` days, level 2 = at `cfg.deep` days.
 */
export function idleInfo(project, lifecycle, cfg, now, prior) {
  if (!project || project.archived || project.pipeline_status === 'COMPLETE') return null;
  if (lifecycle === 'PENDING_DETACH' || lifecycle === 'DETACH') return null;
  // Waiting on an earlier year's return: not idle. Once that return is done, the clock starts from the day it finished.
  if (prior && prior.blockers && prior.blockers.length) return null;
  const c = cfg || { amber: 45, deep: 60 };
  let last = String(project.last_activity_at || project.stage_changed_at || project.created_at || '').slice(0, 10);
  if (!last) return null;
  // A return for a tax year that hasn't ended can't be prepared yet, so it isn't idle until the year is over:
  // count from Jan 1 of the following year if that is later than the last activity.
  if (prior && prior.doneAt && prior.doneAt > last) last = prior.doneAt;
  const ty = Number(project.tax_year);
  if (ty) {
    const start = (ty + 1) + '-01-01';
    if (start > last) last = start;
  }
  const days = Math.floor((new Date((now || TODAY) + 'T12:00:00Z') - new Date(last + 'T12:00:00Z')) / 86400000);
  return { days, level: days >= c.deep ? 2 : days >= c.amber ? 1 : 0 };
}

/** Filing types that are a return for a year. Amendments, elections, formations and dissolutions never hold up a later year. */
const RETURN_TYPES = ['F1040_SCHC', 'F1040', 'S_CORP', 'PARTNERSHIP', 'C_CORP', 'UNKNOWN'];
const isReturn = (p) => !p.filing_type || RETURN_TYPES.includes(p.filing_type);
const isOpen = (p) => !p.archived && p.pipeline_status !== 'COMPLETE';

/**
 * Which earlier-year returns for the same pro are still open, for each project. Returns a function
 * (project) => { blockers: [earlier open projects, oldest year first], doneAt: 'YYYY-MM-DD' | '' } or null.
 * A project is held only if it is itself an open return; an earlier return that is complete, archived,
 * or not a return (amendment, election, formation, dissolution) does not hold anything up.
 * doneAt is the latest day an earlier return finished, so the idle clock of a freed project starts there.
 */
export function priorYearIndex(projects) {
  const byOrg = {};
  (projects || []).forEach((p) => { if (p && p.org_id) (byOrg[p.org_id] || (byOrg[p.org_id] = [])).push(p); });
  return (project) => {
    const ty = Number(project && project.tax_year);
    if (!project || !ty || !isOpen(project) || !isReturn(project)) return null;
    const earlier = (byOrg[project.org_id] || []).filter((x) => x.project_id !== project.project_id && isReturn(x) && Number(x.tax_year) && Number(x.tax_year) < ty);
    if (!earlier.length) return null;
    const blockers = earlier.filter(isOpen).sort((a, b) => Number(a.tax_year) - Number(b.tax_year) || String(a.project_id).localeCompare(String(b.project_id)));
    let doneAt = '';
    earlier.forEach((x) => {
      if (x.pipeline_status !== 'COMPLETE' || x.archived) return;
      const d = String(x.stage_changed_at || '').slice(0, 10);
      if (d > doneAt) doneAt = d;
    });
    return { blockers, doneAt };
  };
}

export function label(kind, value) {
  if (value == null || value === '') return '';
  return (LABELS[kind] && LABELS[kind][value]) || String(value);
}

export const ROLE_LABELS = {
  ADVISOR: 'Advisor', PREPARER: 'Preparer', PEER_REVIEWER: 'Peer Reviewer', OS: 'OS', ES: 'ES', BK: 'BK', BK_LEAD: 'BK Lead',
  BK_TEAM_LEAD: 'BK Team Lead', EXEC: 'Exec', ADMIN: 'Admin',
};

export const ANCHOR_LABELS = {
  CLAIMED_AT: 'Onboarding claimed', PROJECT_START: 'Project start', RELEASED: 'When the step before is done', FILING_DEADLINE: 'Filing deadline', EFILE_DATE: 'E-file date', NONE: 'No due date',
};

export function sectionLabel(s) {
  return label('TASK_SECTION', s) || (s ? s.replace(/_/g, ' ').toLowerCase().replace(/^./, (c) => c.toUpperCase()) : 'General');
}

function dayDiff(iso) {
  const d = new Date(String(iso).slice(0, 10) + 'T12:00:00');
  const t = new Date(TODAY + 'T12:00:00');
  return Math.round((d - t) / 86400000);
}

export function dueClass(iso) {
  if (!iso) return '';
  const diff = dayDiff(iso);
  if (diff < 0) return 'overdue';
  if (diff === 0) return 'today';
  return '';
}

export function fmtDue(iso, withYear) {
  if (!iso) return '';
  const d = new Date(String(iso).slice(0, 10) + 'T12:00:00');
  if (isNaN(d)) return String(iso);
  const diff = dayDiff(iso);
  if (!withYear) {
    if (diff === 0) return 'Today';
    if (diff === -1) return 'Yesterday';
    if (diff === 1) return 'Tomorrow';
    if (diff > 1 && diff < 7) return d.toLocaleDateString('en-US', { weekday: 'long' });
  }
  if (withYear || diff < -30 || diff > 300) return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}

export function daysFromToday(iso) { return iso ? dayDiff(iso) : null; }

export function fmtTs(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (isNaN(d)) return String(iso);
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' }) + ' · ' +
    d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
}

export function fmtTsShort(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (isNaN(d)) return String(iso);
  const y = d.getFullYear(), m = String(d.getMonth() + 1).padStart(2, '0'), day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

export function relTime(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  const sec = Math.floor((Date.now() - d.getTime()) / 1000);
  if (sec < 60) return 'just now';
  const min = Math.floor(sec / 60);
  if (min < 60) return min + 'm ago';
  const hr = Math.floor(min / 60);
  if (hr < 24) return hr + 'h ago';
  const days = Math.floor(hr / 24);
  if (days === 1) return 'Yesterday · ' + d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
  if (days < 7) return d.toLocaleDateString('en-US', { weekday: 'short' }) + ' · ' + d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
  return fmtTs(iso);
}

export function timeAgo(ts) {
  const sec = Math.floor((Date.now() - ts) / 1000);
  if (sec < 5) return 'just now';
  if (sec < 60) return sec + 's ago';
  const min = Math.floor(sec / 60);
  if (min < 60) return min + 'm ago';
  return Math.floor(min / 60) + 'h ago';
}

export function fmtMinutes(min) {
  min = Math.round(min || 0);
  return Math.floor(min / 60) + 'h ' + (min % 60) + 'm';
}

export function fmtElapsed(sec) {
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  return (h > 0 ? h + ':' : '') + String(m).padStart(h > 0 ? 2 : 1, '0') + ':' + String(s).padStart(2, '0');
}

export function initialsOf(name) {
  return String(name || '?').split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0]).join('').toUpperCase();
}

export function greeting() {
  const h = new Date().getHours();
  return h < 12 ? 'Good morning' : h < 17 ? 'Good afternoon' : 'Good evening';
}

export function toCSV(rows, columns) {
  const esc = (v) => {
    if (v == null) return '';
    let s = String(v);
    // Neutralize spreadsheet formula injection (=, +, -, @ at the start of a text cell).
    if (/^[=+\-@\t\r]/.test(s) && !/^-?\d+(\.\d+)?$/.test(s)) s = "'" + s;
    return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  };
  const head = columns.map((c) => esc(c.label)).join(',');
  const body = rows.map((r) => columns.map((c) => esc(typeof c.value === 'function' ? c.value(r) : r[c.key])).join(',')).join('\n');
  return head + '\n' + body;
}

/** CSV of a churn Preview: org id, business name, kind, action and return counts only (no contact details). */
const CHURN_KIND = { CONFIRM: 'Canceled (needs confirmation)', RETENTION: 'Active retention case', TBC: 'To Be Churned' };
export function churnPlanCSV(plan) {
  return toCSV(plan.actions || [], [
    { label: 'Org ID', key: 'org_id' },
    { label: 'Business', key: 'business_name' },
    { label: 'Type', value: (a) => CHURN_KIND[a.kind] || a.kind },
    { label: 'Action', key: 'action' },
    { label: 'Open returns', value: (a) => (a.projects || []).length },
    { label: 'Complete returns kept', value: (a) => a.kept_complete || 0 },
  ]);
}

export function downloadCSV(filename, csv) {
  const blob = new Blob(['﻿' + csv], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = filename;
  document.body.appendChild(a); a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function readFileBase64(file) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).split(',')[1] || '');
    r.onerror = () => reject(r.error);
    r.readAsDataURL(file);
  });
}

export function readFileText(file) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result));
    r.onerror = () => reject(r.error);
    r.readAsText(file);
  });
}

export function safeUrl(u) {
  return /^https:\/\//i.test(String(u || '')) ? u : '';
}

export function cx(...parts) { return parts.filter(Boolean).join(' '); }

/** True for a task on the release order whose earlier step is still open. Same rule as the server's Release.held. */
export function isWaiting(task, all) {
  if (!task || task.due_anchor !== 'RELEASED' || !task.blocked_by) return false;
  if (task.status === 'DONE' || task.status === 'SKIPPED') return false;
  return String(task.blocked_by).split(',').some((id) => {
    const b = id && all.find((t) => t.task_id === id);
    return b && b.status !== 'DONE' && b.status !== 'SKIPPED';
  });
}

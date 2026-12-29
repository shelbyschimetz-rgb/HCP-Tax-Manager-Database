/* Reports (CSV export) + admin Settings. */
import React from 'react';
import { Icon, Avatar, Person, Pill, confirmDialog } from './ui.jsx';
import { useStore, api, mutate, toast, refreshAll, setState } from './store.js';
import { openRecord } from './nav.js';
import { label, toCSV, downloadCSV, churnPlanCSV, fmtTsShort, fmtMinutes, relTime, today, sectionLabel } from './util.js';
import { PeerReviewReport } from './review.jsx';
import { PipelineReport, CycleReport } from './report-views.jsx';

const REPORTS = [
  { id: 'pipeline', label: 'Pipeline snapshot', icon: 'briefcase' },
  { id: 'cycle', label: 'Stage cycle time', icon: 'timer' },
  { id: 'advisor', label: 'Per-advisor summary', icon: 'users' },
  { id: 'balance', label: 'Advisor load balance', icon: 'users' },
  { id: 'time', label: 'Logged time', icon: 'clock' },
  { id: 'risk', label: 'At-risk pros', icon: 'alert' },
  { id: 'peer', label: 'Peer review', icon: 'eye' },
];

function Bar({ value, max, width = 260 }) {
  return <span className="rep-bar-track" style={{ display: 'inline-block', width }}><span className="rep-bar" style={{ display: 'block', width: (max ? (value / max) * 100 : 0) + '%' }} /></span>;
}

function ExportBtn({ onClick, disabled }) {
  return <button className="btn sm" onClick={onClick} disabled={disabled}><Icon name="download" size={12} /> Export CSV</button>;
}

export function Reports() {
  const teamBy = useStore((s) => s.teamBy);
  const [report, setReport] = React.useState('pipeline');
  const [data, setData] = React.useState(null);
  const [err, setErr] = React.useState('');
  const load = React.useCallback(async () => {
    setErr('');
    try { setData(await api('getReports')); } catch (e) { setErr(e.message); }
  }, []);
  React.useEffect(() => { load(); }, [load]);
  const name = (e) => (teamBy[e] ? teamBy[e].name : e || '—');
  const stamp = today();

  return (
    <div data-screen-label="Reports">
      <div className="ph">
        <div>
          <div className="ph-title"><Icon name="chart" size={22} /> Reports</div>
          <div className="ph-meta">Management views across the whole book, computed live. Every report exports to CSV.{data && ' Generated ' + relTime(data.generated_at) + '.'}</div>
        </div>
        <div className="ph-actions"><button className="btn" onClick={load}><Icon name="refresh" size={14} /> Recalculate</button></div>
      </div>
      <div className="rep-tabs">
        {REPORTS.map((r) => (
          <button key={r.id} className={'saved-view' + (report === r.id ? ' active' : '')} onClick={() => setReport(r.id)}><Icon name={r.icon} size={13} /> {r.label}</button>
        ))}
      </div>
      {err && <div className="flash error"><Icon name="alert" size={14} /> {err}</div>}
      {!data && !err && <div className="det-card"><div className="muted" style={{ padding: 24 }}>Crunching numbers…</div></div>}

      {data && report === 'pipeline' && <PipelineReport intervals={data.intervals} />}
      {data && report === 'cycle' && <CycleReport intervals={data.intervals} />}

      {data && report === 'advisor' && (
        <div className="det-card">
          <div className="det-card-head">
            <div className="title">Per-advisor summary — YTD</div>
            <ExportBtn onClick={() => downloadCSV(`advisor-summary-${stamp}.csv`, toCSV(data.advisor, [
              { key: 'advisor_email', label: 'Advisor', value: (r) => name(r.advisor_email) }, { key: 'advisor_email', label: 'Email' },
              { key: 'open_projects', label: 'Open projects' }, { key: 'completed_ytd', label: 'Completed YTD' },
              { key: 'avg_cycle_days', label: 'Avg cycle days' }, { key: 'on_time_pct', label: 'On-time %' }, { key: 'actual_hrs', label: 'Hrs logged on their projects' },
            ]))} />
          </div>
          <table className="tmpl-tbl">
            <thead><tr><th>Advisor</th><th style={{ width: 110 }}>Open</th><th style={{ width: 130 }}>Completed YTD</th><th style={{ width: 130 }}>Avg cycle</th><th style={{ width: 110 }}>On-time</th><th style={{ width: 130 }}>Hrs logged</th></tr></thead>
            <tbody>
              {data.advisor.map((r) => (
                <tr key={r.advisor_email}>
                  <td><Person email={r.advisor_email} /></td>
                  <td className="mono">{r.open_projects}</td>
                  <td className="mono">{r.completed_ytd}</td>
                  <td className="mono">{r.avg_cycle_days != null ? r.avg_cycle_days + ' days' : <span className="muted">—</span>}</td>
                  <td>{r.on_time_pct != null ? <span className={r.on_time_pct >= 90 ? 'pill pp-COMPLETE' : 'pill pp-WFP'}>{r.on_time_pct}%</span> : <span className="muted">—</span>}</td>
                  <td className="mono">{r.actual_hrs}h</td>
                </tr>
              ))}
            </tbody>
          </table>
          <div style={{ padding: '10px 16px' }} className="muted small">On-time = e-filed by the deadline (+6 months when an extension was filed). Hours are all work-timer entries on the advisor's projects (TimeEntries).</div>
        </div>
      )}

      {data && report === 'balance' && (() => {
        const loads = data.balance.loads.slice().sort((a, b) => a.count - b.count);
        const max = Math.max(1, ...loads.map((l) => l.count));
        const total = loads.reduce((s, l) => s + l.count, 0);
        return (
          <div className="det-card">
            <div className="det-card-head">
              <div className="title">Active pros per advisor — next assignment highlighted</div>
              <ExportBtn onClick={() => downloadCSV(`advisor-load-balance-${stamp}.csv`, toCSV(loads, [
                { key: 'name', label: 'Advisor' }, { key: 'email', label: 'Email' }, { key: 'count', label: 'Active pros' },
                { key: 'accepting', label: 'Accepting new', value: (r) => (r.accepting ? 'Yes' : 'No') }, { key: 'lastAssigned', label: 'Last assigned' },
              ]))} />
            </div>
            <table className="tmpl-tbl">
              <thead><tr><th>Advisor</th><th style={{ width: 340 }}>Load</th><th style={{ width: 110 }}>Active pros</th><th style={{ width: 130 }}>Status</th></tr></thead>
              <tbody>
                {loads.map((l) => (
                  <tr key={l.email} style={l.email === data.balance.next ? { background: 'var(--primary-50)' } : null}>
                    <td><span style={{ display: 'inline-flex', gap: 6, alignItems: 'center' }}><Avatar email={l.email} /> {l.name}{l.email === data.balance.next && <span className="lb-tag">next up</span>}</span></td>
                    <td><Bar value={l.count} max={max} width={280} /></td>
                    <td className="mono" style={{ fontWeight: 600 }}>{l.count}</td>
                    <td>{l.accepting ? <span className="pill pp-COMPLETE">Accepting</span> : <span className="pill">Paused</span>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <div style={{ padding: '10px 16px' }} className="muted small">
              {total} active pros across {loads.length} advisors{loads.length ? ` (avg ${(total / loads.length).toFixed(1)})` : ''}. New pros auto-assign to the least-loaded accepting advisor; ties go to whoever was assigned least recently. The OS can override in the intake wizard. Toggle "accepting_new" in the Identity tab to pause someone.
            </div>
          </div>
        );
      })()}

      {data && report === 'time' && (
        <div className="det-card">
          <div className="det-card-head">
            <div className="title">Logged time — all projects ({fmtMinutes(data.time.reduce((s, t) => s + t.duration_min, 0))})</div>
            <ExportBtn disabled={!data.time.length} onClick={() => downloadCSV(`time-entries-${stamp}.csv`, toCSV(data.time, [
              { key: 'project_id', label: 'Project' }, { key: 'business_name', label: 'Business' },
              { key: 'filing_type', label: 'Return type', value: (r) => label('FILING_TYPE', r.filing_type) }, { key: 'tax_year', label: 'Tax year' },
              { key: 'user_email', label: 'User' }, { key: 'advisor_email', label: 'Advisor' }, { key: 'started_at', label: 'Started' },
              { key: 'stopped_at', label: 'Stopped' }, { key: 'duration_min', label: 'Minutes' }, { key: 'auto_stopped', label: 'Auto-stopped', value: (r) => (r.auto_stopped ? 'Yes' : '') },
            ]))} />
          </div>
          {data.time_by_type.length > 0 && (
            <div style={{ padding: '10px 16px', display: 'flex', gap: 16, flexWrap: 'wrap', borderBottom: '1px solid var(--grey-100)' }}>
              {data.time_by_type.map((t) => <span key={t.filing_type} className="small"><strong>{label('FILING_TYPE', t.filing_type)}</strong> <span className="mono muted">{fmtMinutes(t.minutes)}</span></span>)}
            </div>
          )}
          <table className="tmpl-tbl">
            <thead><tr><th>Project</th><th>Who</th><th>Started</th><th>Stopped</th><th style={{ width: 100 }}>Duration</th></tr></thead>
            <tbody>
              {data.time.slice(0, 500).map((e) => (
                <tr key={e.entry_id} style={{ cursor: 'pointer' }} onClick={() => openRecord('project', e.project_id)}>
                  <td>{e.business_name || e.project_id} <span className="muted small">· {label('FILING_TYPE', e.filing_type)} TY{e.tax_year}</span></td>
                  <td><Person email={e.user_email} /></td>
                  <td className="mono small">{fmtTsShort(e.started_at)}</td>
                  <td className="mono small">{fmtTsShort(e.stopped_at)}{e.auto_stopped && <span className="pill pp-WFP" style={{ marginLeft: 6 }}>auto</span>}</td>
                  <td className="mono">{fmtMinutes(e.duration_min)}</td>
                </tr>
              ))}
              {!data.time.length && <tr><td colSpan="5" className="muted" style={{ textAlign: 'center', padding: 24 }}>No time logged yet — the work timer on each project fills this in.</td></tr>}
            </tbody>
          </table>
        </div>
      )}

      {data && report === 'peer' && data.peer && <PeerReviewReport data={data.peer} name={name} />}

      {data && report === 'risk' && (
        <div className="det-card">
          <div className="det-card-head">
            <div className="title">At-risk pros ({data.risk.length})</div>
            <ExportBtn disabled={!data.risk.length} onClick={() => downloadCSV(`at-risk-pros-${stamp}.csv`, toCSV(data.risk, [
              { key: 'org_id', label: 'Org ID' }, { key: 'business_name', label: 'Business' }, { key: 'at_risk_reason', label: 'Reason' },
              { key: 'assigned_advisor_email', label: 'Advisor', value: (r) => name(r.assigned_advisor_email) }, { key: 'last_advisor_touchpoint', label: 'Last touch' },
            ]))} />
          </div>
          <table className="tmpl-tbl">
            <thead><tr><th style={{ width: 90 }}>Org ID</th><th>Business</th><th>Reason</th><th style={{ width: 170 }}>Advisor</th><th style={{ width: 120 }}>Last touch</th></tr></thead>
            <tbody>
              {data.risk.map((p) => (
                <tr key={p.org_id} style={{ cursor: 'pointer' }} onClick={() => openRecord('pro', p.org_id)}>
                  <td className="cell-id">{p.org_id}</td>
                  <td>{p.business_name}</td>
                  <td style={{ color: 'var(--warning-dark)' }}><Icon name="alert" size={12} /> {p.at_risk_reason || '—'}</td>
                  <td><Person email={p.assigned_advisor_email} /></td>
                  <td className="mono small">{p.last_advisor_touchpoint || '—'}</td>
                </tr>
              ))}
              {!data.risk.length && <tr><td colSpan="5" className="muted" style={{ textAlign: 'center', padding: 24 }}>No pros flagged at risk.</td></tr>}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

/* ---------------- Settings (EXEC / ADMIN) ---------------- */

export function Settings() {
  const [s, setS] = React.useState(null);
  const [f, setF] = React.useState({});
  const [err, setErr] = React.useState('');
  const [busy, setBusy] = React.useState('');
  const [syncResult, setSyncResult] = React.useState(null);
  const [cleanup, setCleanup] = React.useState(null);
  React.useEffect(() => {
    api('getSettings').then((d) => { setS(d); setF({ sfdc_sheet_id: d.sfdc_sheet_id, sfdc_tab: d.sfdc_tab, drive_parent_id: d.drive_parent_id, email_domain: d.email_domain, timer_max_hours: d.timer_max_hours, export_sheet_id: (d.export && d.export.sheet_id) || '', churn_sheet_id: (d.churn && d.churn.sheet_id) || '', billing_sheet_id: (d.plan_flag && d.plan_flag.sheet_id) || '', churn_notice_admin: (d.churn && d.churn.notice_admin) || '', feedback_email: d.feedback_email || '', digest_channel: (d.digest && d.digest.channel) || 'off', slack_token: '', ...gameForm(d.game) }); })
      .catch((e) => setErr(e.message));
  }, []);
  const set = (k) => (e) => setF({ ...f, [k]: e.target.value });
  async function save() {
    setBusy('save');
    try {
      const d = await mutate({ label: 'settings', what: 'settings', action: 'saveSettings', payload: { settings: f } });
      setS(d); setF((cur) => ({ ...cur, sfdc_sheet_id: d.sfdc_sheet_id, sfdc_tab: d.sfdc_tab, churn_sheet_id: d.churn ? d.churn.sheet_id : cur.churn_sheet_id, slack_token: '' }));
      toast('success', 'Settings saved');
    } catch (e) { /* toast */ }
    setBusy('');
  }
  async function exportNow() {
    setBusy('export');
    try {
      const r = await mutate({ label: 'reports export', what: 'reports export', action: 'runExport', payload: {} });
      setS((cur) => ({ ...cur, export: { sheet_id: r.url.split('/d/')[1], url: r.url, last: r }, triggers: [...new Set([...cur.triggers, 'dailyExportTrigger'])] }));
      setF((cur) => ({ ...cur, export_sheet_id: r.url }));
      toast('success', 'Exported to the Tax Manager Reports sheet');
    } catch (e) { /* toast */ }
    setBusy('');
  }
  async function syncNow() {
    setBusy('sync');
    try {
      const r = await mutate({ label: 'Salesforce sync', what: 'Salesforce sync', action: 'runSfdcSync', payload: {} });
      setSyncResult(r);
      refreshAll();
    } catch (e) { /* toast */ }
    setBusy('');
  }
  async function findOld() {
    setBusy('find');
    try { setCleanup({ plan: await api('sfdcCleanupPreview') }); } catch (e) { toast('error', e.message); }
    setBusy('');
  }
  async function removeOld() {
    setBusy('clean');
    try {
      const r = await mutate({ label: 'Inbox cleanup', what: 'Inbox cleanup', action: 'sfdcCleanup', payload: {} });
      setCleanup({ done: r });
      refreshAll();
    } catch (e) { /* toast */ }
    setBusy('');
  }
  if (err) return <div className="flash error"><Icon name="alert" size={14} /> {err}</div>;
  if (!s) return <div className="muted" style={{ padding: 24 }}>Loading settings…</div>;
  const last = syncResult || s.sfdc_last_result;
  return (
    <div data-screen-label="Settings">
      <div className="ph">
        <div>
          <div className="ph-title"><Icon name="settings" size={22} /> Settings</div>
          <div className="ph-meta">Integrations and the database. Team members and roles live in the <strong>Identity</strong> tab of the database sheet.</div>
        </div>
        <div className="ph-actions">
          <a className="btn" href={/^https:/.test(s.db_url) ? s.db_url : undefined} target="_blank" rel="noreferrer"><Icon name="table" size={14} /> Open database sheet</a>
        </div>
      </div>
      <div className="tm-settings-grid">
        <div className="det-card" style={{ padding: 20 }}>
          <h3 className="tm-h3">Salesforce onboarding feed</h3>
          <p className="muted small">The "New Tax Onboarding Cases" sheet. Every 4 hours, rows with Case Record Type = Tax Onboarding, a Created Date in {s.sfdc_first_year || 'this year'} or later, no closed date yet, and a new Org ID create a pro + Inbox item. Older and already-closed cases are skipped.</p>
          <div className="wiz-field"><label className="lbl">Source sheet link</label><input className="tm-input" value={f.sfdc_sheet_id || ''} onChange={set('sfdc_sheet_id')} placeholder="https://docs.google.com/spreadsheets/d/…/edit#gid=…" />
            <span className="hint">Paste the link while the right tab is open: the tab is picked from the link's #gid. Then click Save settings.</span></div>
          <div className="wiz-field"><label className="lbl">Tab name (blank = first tab)</label><input className="tm-input" value={f.sfdc_tab || ''} onChange={set('sfdc_tab')} /></div>
          <div className="wiz-field"><label className="lbl">Email domain for the Case Owner resolver</label><input className="tm-input" value={f.email_domain || ''} onChange={set('email_domain')} /><span className="hint">"Angel Julia Marcos" → angel.marcos@{f.email_domain || 'housecallpro.com'} — must be on the Identity roster, else the pro is flagged for manual OS assignment.</span></div>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
            <button className="btn" disabled={!!busy || !s.sfdc_sheet_id} onClick={syncNow}><Icon name="refresh" size={13} /> {busy === 'sync' ? 'Syncing…' : 'Sync now'}</button>
            <span className="muted small">{s.sfdc_last_sync ? 'Last sync ' + relTime(s.sfdc_last_sync) : 'Never synced'}</span>
          </div>
          {last && <div className="wb-note" style={{ marginTop: 10 }}>Last run: {last.scanned} rows · {last.created} new pros · {last.existing} already existed{last.skipped_old != null ? ' · ' + last.skipped_old + ' created before ' + String(last.cutoff || '').slice(0, 4) : ''}{last.skipped_closed ? ' · ' + last.skipped_closed + ' already closed' : ''} · {last.skipped_type} other record types · {last.flagged_os} need an OS.</div>}
          <div style={{ borderTop: '1px solid var(--border-light)', marginTop: 14, paddingTop: 12 }}>
            <div style={{ fontWeight: 600, fontSize: 13 }}>Clear out old cases</div>
            <p className="muted small" style={{ margin: '4px 0 8px' }}>Removes unclaimed Inbox cases created before {s.sfdc_first_year || 'this year'} or already closed in Salesforce. Pros nobody has worked on are deleted along with their empty Drive folder; pros with any work stay and just leave the Inbox.</p>
            {!cleanup && <button className="btn" disabled={!!busy} onClick={findOld}><Icon name="search" size={13} /> {busy === 'find' ? 'Checking…' : 'Find old cases'}</button>}
            {cleanup && cleanup.plan && (
              <div className="wb-note" style={{ flexDirection: 'column', alignItems: 'stretch', gap: 8 }}>
                <div><strong>{cleanup.plan.remove.length}</strong> untouched pro{cleanup.plan.remove.length === 1 ? '' : 's'} to remove · <strong>{cleanup.plan.keep.length}</strong> with work to keep (they only leave the Inbox).</div>
                {cleanup.plan.remove.length > 0 && <div className="small muted">Removing: {cleanup.plan.remove.slice(0, 30).map((k) => k.business_name + ' (' + k.org_id + (k.date_closed ? ', closed' : ', ' + k.created_date) + ')').join(', ')}{cleanup.plan.remove.length > 30 ? ', …' : ''}</div>}
                {cleanup.plan.keep.length > 0 && <div className="small muted">Keeping: {cleanup.plan.keep.slice(0, 8).map((k) => k.business_name + ' (' + k.reason + ')').join(', ')}{cleanup.plan.keep.length > 8 ? ', …' : ''}</div>}
                {cleanup.plan.remove.length + cleanup.plan.keep.length > 0 ? (
                  <div style={{ display: 'flex', gap: 8 }}>
                    <button className="btn danger" disabled={!!busy} onClick={removeOld}>{busy === 'clean' ? 'Cleaning up…' : 'Clean up ' + (cleanup.plan.remove.length + cleanup.plan.keep.length) + ' cases'}</button>
                    <button className="btn" disabled={!!busy} onClick={() => setCleanup(null)}>Cancel</button>
                  </div>
                ) : <div className="small">Nothing to clean up. <a style={{ cursor: 'pointer' }} onClick={() => setCleanup(null)}>Close</a></div>}
              </div>
            )}
            {cleanup && cleanup.done && (
              <div className="wb-note">Removed {cleanup.done.pros_removed} pros and {cleanup.done.folders_trashed} empty Drive folders (in Drive's trash for 30 days). {cleanup.done.dismissed} pros with work left the Inbox.{cleanup.done.deferred ? ' ' + cleanup.done.deferred + ' more still to do: click Find old cases again.' : ''}</div>
            )}
          </div>
        </div>
        <div className="det-card" style={{ padding: 20 }}>
          <h3 className="tm-h3">Drive</h3>
          <p className="muted small">Parent folder for per-pro folders ("Business (Org)-TAX"), e.g. HCP Tax Shared Drive / client data. The deploying account needs edit access.</p>
          <div className="wiz-field"><label className="lbl">Parent folder URL or ID</label><input className="tm-input" value={f.drive_parent_id || ''} onChange={set('drive_parent_id')} placeholder="https://drive.google.com/drive/folders/…" />
            {s.drive_parent_name && <span className="hint">Current: {s.drive_parent_name}</span>}</div>
          <h3 className="tm-h3" style={{ marginTop: 18 }}>Work timer</h3>
          <div className="wiz-field"><label className="lbl">Auto-stop after (hours)</label><input className="tm-input mono" type="number" min="1" max="24" style={{ width: 110 }} value={f.timer_max_hours || ''} onChange={set('timer_max_hours')} /><span className="hint">Forgotten timers stop at this length and are flagged "auto-stopped".</span></div>
          <h3 className="tm-h3" style={{ marginTop: 18 }}>Background jobs</h3>
          <div className="small">{['sfdcSyncTrigger', 'timerAutoStopTrigger', 'dailyExportTrigger', 'churnTrigger', 'digestTrigger', 'feedbackEmailTrigger'].map((t) => (
            <div key={t} style={{ display: 'flex', gap: 6, alignItems: 'center', margin: '4px 0' }}>
              {s.triggers.includes(t) ? <Icon name="check-circle" size={14} style={{ color: 'var(--success-main)' }} /> : <Icon name="alert" size={14} style={{ color: 'var(--warning-main)' }} />}
              <span className="mono">{t}</span><span className="muted">{t === 'sfdcSyncTrigger' ? 'every 4h' : t === 'dailyExportTrigger' ? 'daily ~6am' : t === 'churnTrigger' ? 'daily ~5am' + (s.churn && s.churn.enabled ? '' : ' (off)') : t === 'digestTrigger' ? 'weekdays ~7am' + (s.digest && s.digest.channel !== 'off' ? '' : ' (off)') : t === 'feedbackEmailTrigger' ? 'Mondays ~8am' : 'hourly'}</span>
            </div>
          ))}</div>
        </div>
      </div>
      <div className="det-card" style={{ padding: 20, marginTop: 16 }}>
        <h3 className="tm-h3">Daily reports sheet</h3>
        <p className="muted small">
          Every morning (~6am) Tax Manager refreshes a Google Sheet with every pro, every tax return, every peer review, and all the reports, plus a
          <strong> Pipeline history</strong> tab that adds one row per stage per day for trend charts. Share it like any sheet; edits there are overwritten on the next refresh.
        </p>
        {s.export && s.export.url
          ? <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap', marginBottom: 10 }}>
            <a className="btn" href={/^https:/.test(s.export.url) ? s.export.url : undefined} target="_blank" rel="noreferrer"><Icon name="table" size={14} /> Open Tax Manager Reports</a>
            <span className="muted small">{s.export.last ? 'Last refreshed ' + relTime(s.export.last.at) + ' · ' + Object.entries(s.export.last.counts || {}).filter(([k]) => k === 'Pros' || k === 'Tax Returns').map(([k, v]) => v + ' ' + k.toLowerCase()).join(' · ') : 'Not refreshed yet'}</span>
          </div>
          : <p className="small" style={{ marginTop: 0 }}>No reports sheet yet — <strong>Export now</strong> creates "Tax Manager Reports" in your Drive.</p>}
        <div className="wiz-field"><label className="lbl">Use an existing sheet instead (optional)</label><input className="tm-input" value={f.export_sheet_id || ''} onChange={set('export_sheet_id')} placeholder="https://docs.google.com/spreadsheets/d/…" /><span className="hint">Tabs named Pros, Tax Returns, the report names, About and Pipeline history are replaced; other tabs are left alone. Save settings after changing this.</span></div>
        <button className="btn" disabled={!!busy} onClick={exportNow}><Icon name="download" size={13} /> {busy === 'export' ? 'Exporting…' : 'Export now'}</button>
      </div>
      <div style={{ marginTop: 16, display: 'flex', gap: 8 }}>
        <button className="btn primary" disabled={!!busy} onClick={save}>{busy === 'save' ? 'Saving…' : 'Save settings'}</button>
      </div>
      <div className="tm-settings-grid" style={{ marginTop: 16 }}>
        <ChurnCard s={s} f={f} set={set} onSaved={(d) => setS(d)} />
        <PlanFlagCard s={s} f={f} set={set} onSaved={(d) => setS(d)} />
        <ReleaseCard s={s} />
        <StartFixCard s={s} />
        <IdleCard s={s} onSaved={() => api('getSettings', {}).then((d) => setS(d)).catch(() => {})} />
        <HoldYearsCard s={s} onSaved={() => api('getSettings', {}).then((d) => setS(d)).catch(() => {})} />
        <RestoreCard s={s} />
        <FilingDatesCard s={s} />
        <TaskCleanupCard />
        <BkReassignCard />
        <DigestCard s={s} f={f} set={set} save={save} />
        <FeedbackCard f={f} set={set} save={save} />
        <GameCard f={f} setF={setF} save={save} />
      </div>
      <div className="det-card" style={{ padding: 20, marginTop: 16 }}>
        <h3 className="tm-h3">Team roster</h3>
        <p className="muted small" style={{ marginBottom: 0 }}>
          Add people in the <strong>Identity</strong> tab of the database sheet: Name · Email · Active (TRUE/FALSE) · Roles (comma-separated: ADVISOR, PREPARER, PEER_REVIEWER, OS, ES, BK, BK_LEAD, BK_TEAM_LEAD, EXEC, ADMIN) · Accepting new (advisors) · Color (optional hex). Changes apply on the next page load.
        </p>
        <p className="muted small">App URL: <span className="mono">{s.url}</span></p>
      </div>
    </div>
  );
}

/* ---------------- Churned pros (daily auto-archive) ---------------- */

function ChurnCard({ s, f, set, onSaved }) {
  const [plan, setPlan] = React.useState(null);
  const [result, setResult] = React.useState(null);
  const [busy, setBusy] = React.useState('');
  const pending = useStore((st) => st.cancelReviews);
  const team = useStore((st) => st.team);
  const c = s.churn || {};
  async function preview() {
    setBusy('preview'); setResult(null);
    try {
      if ((f.churn_sheet_id || '') !== (c.sheet_id || '')) onSaved(await api('saveSettings', { settings: { churn_sheet_id: f.churn_sheet_id } }));
      setPlan(await api('churnPreview', {}));
    } catch (e) { toast('error', e.message); }
    setBusy('');
  }
  async function run() {
    setBusy('run');
    try {
      const r = await mutate({ label: 'churn check', what: 'churn check', action: 'churnRun', payload: {} });
      setResult(r); setPlan(null);
      onSaved(await api('getSettings', {}));
      refreshAll();
    } catch (e) { /* toast */ }
    setBusy('');
  }
  async function turnOff() {
    setBusy('off');
    try { onSaved(await mutate({ label: 'settings', what: 'settings', action: 'saveSettings', payload: { settings: { churn_enabled: false } } })); toast('success', 'Daily churn check turned off'); } catch (e) { /* toast */ }
    setBusy('');
  }
  async function setTbc(on) {
    try { onSaved(await mutate({ label: 'settings', what: 'settings', action: 'saveSettings', payload: { settings: { churn_tbc: on } } })); } catch (e) { /* toast */ }
  }
  async function saveNoticeAdmin(e) {
    const v = e.target.value;
    set('churn_notice_admin')(e);
    try { onSaved(await mutate({ label: 'settings', what: 'settings', action: 'saveSettings', payload: { settings: { churn_notice_admin: v } } })); toast('success', 'Saved'); } catch (err) { /* toast */ }
  }
  const KIND = { CONFIRM: 'Canceled', RETENTION: 'Active retention', TBC: 'To Be Churned' };
  const sendable = plan ? plan.to_ask + plan.retention_notices + plan.tbc_notices + plan.to_withdraw : 0;
  const waiting = (pending || []).map((r) => ({ ...r, days: Math.floor((Date.now() - new Date(r.created_at).getTime()) / 86400000) }));
  return (
    <div className="det-card" style={{ padding: 20 }}>
      <h3 className="tm-h3">Churned pros</h3>
      <p className="muted small">Every morning (~5am) the check reads the retention report. <strong>Nothing is archived automatically.</strong> A pro whose latest case is <strong>Closed - Canceled</strong> (and not saved since) gets a <em>Confirm cancellation</em> card in the Inbox of their advisor and every admin (so admins can see cards that haven't been actioned); confirming archives the pro and their open returns, and "Not canceled, keep" dismisses it. Pros with an active retention case (New / In Progress) and pros marked To Be Churned get an information-only notice with no confirm button. These notices go only to the pro's advisor and one admin you pick below, and they clear on their own when the case is closed. Each cancellation is raised once, so a decision sticks until a new canceled case appears.</p>
      <div className="wiz-field"><label className="lbl">Retention report link</label><input className="tm-input" value={f.churn_sheet_id || ''} onChange={set('churn_sheet_id')} placeholder="https://docs.google.com/spreadsheets/d/…/edit#gid=…" />
        <span className="hint">Tab: {c.tab || 'Tax'}. Paste a link with #gid to pick a different tab.</span></div>
      <div className="wiz-field"><label className="lbl">Admin who also sees heads-ups</label>
        <select className="tm-input" value={f.churn_notice_admin || ''} onChange={saveNoticeAdmin}>
          <option value="">None (advisors only)</option>
          {team.filter((m) => m.active && m.roles.some((r) => r === 'ADMIN' || r === 'EXEC')).map((m) => <option key={m.email} value={m.email}>{m.name}</option>)}
        </select>
        <span className="hint">Heads-ups go to each pro's advisor and this one admin so you can see what's in motion. Other admins still see the Confirm cancellation cards.</span></div>
      <label className="small" style={{ display: 'flex', gap: 8, alignItems: 'center', margin: '4px 0 10px' }}>
        <input type="checkbox" checked={c.tbc !== false} onChange={(e) => setTbc(e.target.checked)} /> Send an information notice for pros marked <strong>To Be Churned</strong>
      </label>
      <label className="small" style={{ display: 'flex', gap: 8, alignItems: 'center', margin: '4px 0 10px' }}>
        <input type="checkbox" checked={!!c.return_cards} onChange={(e) => setReturnCards(e.target.checked)} /> Also send a review card for <strong>open returns left under archived pros</strong> (off by default)
      </label>
      <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
        <span className={'pill ' + (c.enabled ? 'pp-COMPLETE' : '')}>{c.enabled ? 'On: runs daily' : 'Off'}</span>
        <button className="btn" disabled={!!busy} onClick={preview}><Icon name="search" size={13} /> {busy === 'preview' ? 'Checking…' : 'Preview'}</button>
        {c.enabled && <button className="btn subtle" disabled={!!busy} onClick={turnOff}>Turn off</button>}
        {c.last && c.last.snapshot && <span className="pill" style={c.last.stale ? { background: '#FEE2E2', color: '#991B1B' } : undefined} title="Newest active plan date in the billing report">Billing data as of {c.last.snapshot}{c.last.stale ? ' (out of date)' : ''}</span>}
        {c.last && <span className="muted small">Last run {relTime(c.last.at)}: {c.last.asked || 0} confirmation cards, {(c.last.retention_notices || 0) + (c.last.tbc_notices || 0)} notices</span>}
      </div>
      {plan && (
        <div className="wb-note" style={{ flexDirection: 'column', alignItems: 'stretch', gap: 8, marginTop: 12 }}>
          <div>
            <strong>{plan.to_ask}</strong> canceled pros would be sent to their advisors to confirm ({plan.returns_to_archive} open returns would be archived if all are confirmed; {plan.complete_returns_kept} complete returns stay).{' '}
            <strong>{plan.retention_notices}</strong> active retention notices{plan.tbc_enabled ? <>, <strong>{plan.tbc_notices}</strong> To Be Churned notices</> : ', To Be Churned notices are off'}.
            {plan.to_withdraw ? <> {plan.to_withdraw} waiting cards would be withdrawn.</> : null} {plan.already_raised} already raised. {plan.not_in_tax_manager} canceled pros aren't in Tax Manager. <strong>Nothing is archived by this.</strong>
          </div>
          {plan.actions.length > 0 && <div className="small" style={{ maxHeight: 160, overflow: 'auto' }}>{plan.actions.map((a) => <div key={a.kind + a.action + a.org_id}><span className="mono">{a.org_id}</span> {a.business_name} · {KIND[a.kind] || a.kind}{a.action === 'WITHDRAW' ? ' (withdraw)' : ''}{a.projects && a.projects.length ? ' · ' + a.projects.length + ' return' + (a.projects.length === 1 ? '' : 's') : ''}</div>)}</div>}
          <div style={{ display: 'flex', gap: 8 }}>
            <button className="btn primary" disabled={!!busy} onClick={run}>{busy === 'run' ? 'Sending…' : sendable ? 'Send ' + sendable + ' to the Inbox and turn on daily' : 'Turn on daily check'}</button>
            <button className="btn" disabled={!plan.actions.length} onClick={() => downloadCSV('churn-preview-' + today() + '.csv', churnPlanCSV(plan))}><Icon name="download" size={12} /> Download CSV</button>
            <button className="btn" disabled={!!busy} onClick={() => setPlan(null)}>Cancel</button>
          </div>
        </div>
      )}
      {result && <div className="wb-note" style={{ marginTop: 12 }}>Raised {result.asked} confirmation cards and sent {result.retention_notices + result.tbc_notices} notices.{result.withdrawn ? ' Withdrew ' + result.withdrawn + '.' : ''}{result.deferred ? ' ' + result.deferred + ' more will finish on the next run.' : ''} The daily check is on. Nothing was archived: advisors confirm in their Inbox.</div>}
      <div style={{ marginTop: 14 }}>
        <div className="lbl">Waiting for confirmation ({waiting.length})</div>
        {waiting.length === 0 ? <div className="muted small">Nothing is waiting.</div> : (
          <div className="small" style={{ maxHeight: 200, overflow: 'auto' }}>
            {waiting.map((r) => <div key={r.review_id}><span className="mono">{r.org_id}</span> {r.business_name} · waiting {r.days} day{r.days === 1 ? '' : 's'}{r.days >= 3 ? ' (reminder)' : ''}</div>)}
          </div>
        )}
      </div>
    </div>
  );
}


/* ---------------- Possible detach (tax plan ended in billing) ---------------- */

function PlanFlagCard({ s, f, set, onSaved }) {
  const [plan, setPlan] = React.useState(null);
  const [orph, setOrph] = React.useState(null);
  const [result, setResult] = React.useState(null);
  const [busy, setBusy] = React.useState('');
  const c = s.plan_flag || {};
  async function preview() {
    setBusy('preview'); setResult(null);
    try {
      if ((f.billing_sheet_id || '') !== (c.sheet_id || '')) onSaved(await api('saveSettings', { settings: { billing_sheet_id: f.billing_sheet_id } }));
      setPlan(await api('planFlagPreview', {}));
    } catch (e) { toast('error', e.message); }
    setBusy('');
  }
  async function run() {
    setBusy('run');
    try {
      const r = await mutate({ label: 'possible detach check', what: 'possible detach check', action: 'planFlagRun', payload: {} });
      setResult(r); setPlan(null);
      onSaved(await api('getSettings', {}));
      refreshAll();
    } catch (e) { /* toast */ }
    setBusy('');
  }
  async function turnOff() {
    setBusy('off');
    try { onSaved(await mutate({ label: 'settings', what: 'settings', action: 'saveSettings', payload: { settings: { plan_flag_enabled: false } } })); toast('success', 'Daily possible-detach check turned off'); } catch (e) { /* toast */ }
    setBusy('');
  }
  async function setReturnCards(on) {
    try { onSaved(await mutate({ label: 'settings', what: 'settings', action: 'saveSettings', payload: { settings: { return_cards_enabled: on } } })); } catch (e) { /* toast */ }
  }
  async function previewOrphans() {
    setBusy('orph');
    try { setOrph(await api('orphanReturnsPreview', {})); } catch (e) { toast('error', e.message); }
    setBusy('');
  }
  async function archiveOrphans() {
    setBusy('orphrun');
    try {
      const r = await mutate({ label: 'archive leftover returns', what: 'archive leftover returns', action: 'archiveOrphanReturns', payload: {} });
      toast('success', 'Archived ' + r.archived + ' returns'); setOrph(null); refreshAll();
    } catch (e) { /* toast */ }
    setBusy('');
  }
  return (
    <div className="det-card" style={{ padding: 20 }}>
      <h3 className="tm-h3">Possible detach</h3>
      <p className="muted small">Each day the billing plan report is compared with your active pros. A pro whose tax plan has ended gets a <strong>Possible detach</strong> tag, and a review card goes to their advisor and the admins. <strong>The tag changes nothing else:</strong> the pro is not marked Pending detach and nothing is archived until someone presses Confirm. If the report hasn't refreshed in a few days, nothing is flagged or cleared.</p>
      <div className="wiz-field"><label className="lbl">Billing plan report link</label><input className="tm-input" value={f.billing_sheet_id || ''} onChange={set('billing_sheet_id')} placeholder="https://docs.google.com/spreadsheets/d/…" />
        <span className="hint">Needs the tabs "Tax - Data Feed" and optionally "Accounting - Data Feed".</span></div>
      <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
        <span className={'pill ' + (c.enabled ? 'pp-COMPLETE' : '')}>{c.enabled ? 'On: runs daily' : 'Off'}</span>
        <button className="btn" disabled={!!busy} onClick={preview}><Icon name="search" size={13} /> {busy === 'preview' ? 'Checking…' : 'Preview'}</button>
        {c.enabled && <button className="btn subtle" disabled={!!busy} onClick={turnOff}>Turn off</button>}
        {c.last && <span className="muted small">Last run {relTime(c.last.at)}: {c.last.flagged || 0} flagged, {c.last.cleared || 0} cleared{c.last.stale ? ' (report was out of date, nothing changed)' : ''}{c.last.returns_raised ? ', ' + c.last.returns_raised + ' return cards' : ''}</span>}
        {c.last && c.last.snowflake && c.last.snowflake.present && <span className="pill" style={c.last.snowflake.stale ? { background: '#FEE2E2', color: '#991B1B' } : undefined} title="Weekly Snowflake export, used as a cross-check">Snowflake as of {c.last.snowflake.as_of}{c.last.snowflake.stale ? ' (out of date)' : ''}</span>}
      </div>
      {plan && (
        <div className="wb-note" style={{ flexDirection: 'column', alignItems: 'stretch', gap: 8, marginTop: 12 }}>
          <div>
            Report snapshot {plan.snapshot || 'unknown'}. {plan.warning ? <strong>{plan.warning} </strong> : null}
            <strong>{plan.to_flag.length}</strong> pros would get the tag and a review card, {plan.to_clear.length} tags would be cleared, {plan.already_flagged} are already flagged. <strong>Nothing is archived or detached by this.</strong>
          </div>
          {plan.snowflake && (plan.snowflake.present
            ? <div className="small">Snowflake export as of {plan.snowflake.as_of || 'unknown'}{plan.snowflake.stale ? ' (out of date, so it is ignored as a cross-check)' : ''}: {plan.snowflake.disagree} of the pros to flag still show active there{plan.snowflake.snowflake_only.length ? ', and ' + plan.snowflake.snowflake_only.length + ' show ended there but are still current in billing (not flagged: ' + plan.snowflake.snowflake_only.slice(0, 8).map((x) => x.org_id).join(', ') + (plan.snowflake.snowflake_only.length > 8 ? '…' : '') + ')' : ''}.</div>
            : <div className="small muted">No Snowflake export yet: paste it into the SnowflakeTaxFeed tab to add a cross-check.</div>)}
          {plan.return_cards && plan.return_cards.to_raise.length > 0 && <div className="small muted">{plan.return_cards.to_raise.length} archived pros still have open returns ({plan.return_cards_enabled ? 'cards will be raised for them' : 'no cards, because that option is off'}).</div>}
          {plan.to_flag.length > 0 && <div className="small" style={{ maxHeight: 160, overflow: 'auto' }}>{plan.to_flag.map((x) => <div key={x.org_id}><span className="mono">{x.org_id}</span> {x.business_name} · tax ended {x.tax_end}</div>)}</div>}
          <div style={{ display: 'flex', gap: 8 }}>
            <button className="btn primary" disabled={!!busy || plan.stale} onClick={run}>{busy === 'run' ? 'Flagging…' : plan.to_flag.length ? 'Flag ' + plan.to_flag.length + ' and turn on daily' : 'Turn on daily check'}</button>
            <button className="btn" disabled={!!busy} onClick={() => setPlan(null)}>Cancel</button>
          </div>
        </div>
      )}
      {result && <div className="wb-note" style={{ marginTop: 12 }}>Flagged {result.flagged}, cleared {result.cleared}. The daily check is on. Nothing was archived.</div>}
      <div style={{ marginTop: 14 }}>
        <div className="lbl">Returns left open under archived pros</div>
        <p className="muted small" style={{ marginTop: 0 }}>Archiving a pro used to leave their open returns behind, where they go brown in the Projects list. Preview them, then archive them in one step.</p>
        <button className="btn" disabled={!!busy} onClick={previewOrphans}>{busy === 'orph' ? 'Checking…' : 'Preview'}</button>
        {orph && (
          <div className="wb-note" style={{ flexDirection: 'column', alignItems: 'stretch', gap: 8, marginTop: 12 }}>
            <div><strong>{orph.returns.length}</strong> open returns sit under archived pros.</div>
            {orph.returns.length > 0 && <div className="small" style={{ maxHeight: 160, overflow: 'auto' }}>{orph.returns.map((x) => <div key={x.project_id}><span className="mono">{x.org_id}</span> {x.business_name} · {x.tax_year}</div>)}</div>}
            <div style={{ display: 'flex', gap: 8 }}>
              <button className="btn primary" disabled={!!busy || !orph.returns.length} onClick={archiveOrphans}>{busy === 'orphrun' ? 'Archiving…' : 'Archive these ' + orph.returns.length + ' returns'}</button>
              <button className="btn" disabled={!!busy} onClick={() => setOrph(null)}>Cancel</button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

/* ---------------- Fresh start for tasks ---------------- */

/* ---------------- Later steps wait for the step before ---------------- */

function ReleaseCard({ s }) {
  const g = s.release || { last: null };
  const [plan, setPlan] = React.useState(null);
  const [done, setDone] = React.useState(null);
  const [busy, setBusy] = React.useState('');
  async function preview() {
    setBusy('preview'); setDone(null);
    try { setPlan(await api('releasePreview', {})); } catch (e) { toast('error', e.message); }
    setBusy('');
  }
  async function apply() {
    setBusy('run');
    try {
      const r = await mutate({ label: 'release order', what: 'release order', action: 'releaseApply', payload: {} });
      setDone({ kind: 'run', ...r }); setPlan(null); refreshAll();
    } catch (e) { /* toast */ }
    setBusy('');
  }
  async function undo() {
    if (!window.confirm('Put the templates and the waiting tasks back on project start?')) return;
    setBusy('undo');
    try {
      const r = await mutate({ label: 'release order undo', what: 'release order undo', action: 'releaseUndo', payload: {} });
      setDone({ kind: 'undo', ...r }); setPlan(null); refreshAll();
    } catch (e) { /* toast */ }
    setBusy('');
  }
  const t = plan && plan.totals;
  return (
    <div className="det-card" style={{ padding: 20 }}>
      <h3 className="tm-h3">Later steps wait for the step before</h3>
      <p className="muted small">Document gathering and the extension decision start with the project. Tax return preparation appears when "Review documents for quality and completeness" is done. Peer review appears when the self-review is submitted, and client review when the peer-review changes are applied. Filing and delivery stay on the e-file date. Waiting tasks stay out of My Tasks and the daily email, and get a due date the day they are released. Marking a step "Not needed" releases what waits on it. New projects follow this once you apply it here. Nothing changes until you apply.</p>
      <div style={{ display: 'flex', gap: 8 }}>
        <button className="btn" disabled={!!busy} onClick={preview}><Icon name="search" size={13} /> {busy === 'preview' ? 'Counting…' : 'Preview'}</button>
        {g.last && <button className="btn" disabled={!!busy} onClick={undo}>{busy === 'undo' ? 'Working…' : 'Undo: back to project start'}</button>}
      </div>
      {plan && (
        <div className="wb-note" style={{ flexDirection: 'column', alignItems: 'stretch', gap: 8, marginTop: 12 }}>
          <div><strong>{t.tasks}</strong> open tasks on <strong>{t.projects}</strong> projects would wait for the step before them. <strong>{t.templates}</strong> templates change for new projects. Tasks whose earlier step is already done are left alone, and so are tasks already started.</div>
          {plan.missing.length > 0 && <div className="small muted">Not found in the templates (renamed or removed): {plan.missing.join('; ')}. Those steps are skipped.</div>}
          {plan.rows.length > 0 && (
            <div style={{ maxHeight: 260, overflow: 'auto' }}>
              <table className="tm-table small"><thead><tr><th>Pro</th><th>Year</th><th>Stage</th><th>Advisor</th><th>Tasks that will wait</th></tr></thead>
                <tbody>{plan.rows.map((r) => (
                  <tr key={r.project_id}><td>{r.business_name}</td><td>{r.tax_year}</td><td>{label('PIPELINE_STATUS', r.stage)}</td><td>{r.advisor || '—'}</td><td>{r.tasks}</td></tr>
                ))}</tbody></table>
            </div>
          )}
          {t.tasks + t.templates > 0 ? (
            <div style={{ display: 'flex', gap: 8 }}>
              <button className="btn primary" disabled={!!busy} onClick={() => { if (window.confirm('Change ' + t.tasks + ' tasks and ' + t.templates + ' templates? Make a copy of the database sheet first. Undo is on this card.')) apply(); }}>{busy === 'run' ? 'Working…' : 'Apply'}</button>
              <button className="btn" disabled={!!busy} onClick={() => setPlan(null)}>Cancel</button>
            </div>
          ) : <div className="small">Nothing to change.</div>}
        </div>
      )}
      {done && <div className="wb-note" style={{ marginTop: 12 }}>{done.kind === 'undo' ? 'Put back ' : 'Changed '}{done.tasks} tasks on {done.projects} projects and {done.templates} templates.</div>}
      {!done && g.last && <p className="small muted" style={{ marginBottom: 0 }}>Last applied {relTime(g.last.ran_at)}: {g.last.tasks} tasks on {g.last.projects} projects, {g.last.templates} templates.</p>}
    </div>
  );
}

/* ---------------- Bring back document gathering tasks ---------------- */

function RestoreCard({ s }) {
  const g = s.restore || { last: null };
  const [plan, setPlan] = React.useState(null);
  const [done, setDone] = React.useState(null);
  const [busy, setBusy] = React.useState('');
  const [mode, setMode] = React.useState('TODAY');
  const [year, setYear] = React.useState('');
  async function preview(m) {
    setBusy('preview'); setDone(null);
    try { setPlan(await api('restorePreview', { mode: m || mode, year: year.trim() })); } catch (e) { toast('error', e.message); }
    setBusy('');
  }
  async function apply() {
    setBusy('run');
    try {
      const r = await mutate({ label: 'restore tasks', what: 'restore tasks', action: 'restoreApply', payload: { mode, year: year.trim() } });
      setDone({ kind: 'run', ...r }); setPlan(null); refreshAll();
    } catch (e) { /* toast */ }
    setBusy('');
  }
  async function undo() {
    if (!window.confirm('Remove the tasks the last restore added? Tasks that have been started stay.')) return;
    setBusy('undo');
    try {
      const r = await mutate({ label: 'restore undo', what: 'restore undo', action: 'restoreUndo', payload: {} });
      setDone({ kind: 'undo', ...r }); setPlan(null); refreshAll();
    } catch (e) { /* toast */ }
    setBusy('');
  }
  const t = plan && plan.totals;
  return (
    <div className="det-card" style={{ padding: 20 }}>
      <h3 className="tm-h3">Bring back document gathering tasks</h3>
      <p className="muted small">Finds projects in Doc gathering or In queue that have no open document gathering task and adds the tasks they are missing from the current templates. Steps a project already has are left alone. Later steps come back waiting on the step before, so you see them in the project but not in My Tasks, the daily email or overdue counts. Type a tax year to limit it to that year. Nothing changes until you apply.</p>
      <div className="small" style={{ marginBottom: 8 }}>
        <strong>Date the restored tasks from:</strong>{' '}
        <label style={{ marginRight: 12 }}><input type="radio" checked={mode === 'TODAY'} onChange={() => { setMode('TODAY'); setPlan(null); }} /> the day I apply (recommended)</label>
        <label><input type="radio" checked={mode === 'PROJECT_START'} onChange={() => { setMode('PROJECT_START'); setPlan(null); }} /> the project start date</label>
        <div className="muted">Deadline and e-file tasks keep their real dates either way.</div>
      </div>
      <div className="small" style={{ marginBottom: 8 }}>
        <strong>Only this tax year:</strong>{' '}
        <input className="tm-input mono" style={{ maxWidth: 100 }} value={year} onChange={(e) => { setYear(e.target.value); setPlan(null); }} placeholder="2026" />
        <span className="muted"> Leave empty for every year.</span>
      </div>
      <div style={{ display: 'flex', gap: 8 }}>
        <button className="btn" disabled={!!busy} onClick={() => preview()}><Icon name="search" size={13} /> {busy === 'preview' ? 'Counting…' : 'Preview'}</button>
        {g.last && <button className="btn" disabled={!!busy} onClick={undo}>{busy === 'undo' ? 'Working…' : 'Undo the last restore'}</button>}
      </div>
      {plan && (
        <div className="wb-note" style={{ flexDirection: 'column', alignItems: 'stretch', gap: 8, marginTop: 12 }}>
          <div><strong>{t.tasks}</strong> tasks would be added to <strong>{t.projects}</strong> projects ({t.empty_projects} have no tasks at all). {t.waiting} of them come back waiting on an earlier step. {t.overdue} would be overdue.</div>
          {plan.rows.length > 0 && (
            <div style={{ maxHeight: 260, overflow: 'auto' }}>
              <table className="tm-table small"><thead><tr><th>Pro</th><th>Year</th><th>Stage</th><th>Advisor</th><th>Tasks now</th><th>Add</th></tr></thead>
                <tbody>{plan.rows.map((r) => (
                  <tr key={r.project_id}><td>{r.business_name}</td><td>{r.tax_year}</td><td>{label('PIPELINE_STATUS', r.stage)}</td><td>{r.advisor || '—'}</td><td>{r.has_tasks}</td><td>{r.add}</td></tr>
                ))}</tbody></table>
            </div>
          )}
          {t.tasks > 0 ? (
            <div style={{ display: 'flex', gap: 8 }}>
              <button className="btn primary" disabled={!!busy} onClick={() => { if (window.confirm('Add ' + t.tasks + ' tasks to ' + t.projects + ' projects? Make a copy of the database sheet first. Undo is on this card.')) apply(); }}>{busy === 'run' ? 'Working…' : 'Apply'}</button>
              <button className="btn" disabled={!!busy} onClick={() => setPlan(null)}>Cancel</button>
            </div>
          ) : <div className="small">Nothing to add.</div>}
        </div>
      )}
      {done && <div className="wb-note" style={{ marginTop: 12 }}>{done.kind === 'undo' ? 'Removed ' + done.removed + ' tasks from ' + done.projects + ' projects' + (done.kept ? ' (' + done.kept + ' already started, kept).' : '.') : 'Added ' + done.tasks + ' tasks to ' + done.projects + ' projects.'}</div>}
      {!done && g.last && <p className="small muted" style={{ marginBottom: 0 }}>Last restore {relTime(g.last.ran_at)}: {g.last.tasks} tasks on {g.last.projects} projects.</p>}
    </div>
  );
}

/* ---------------- Date the filing tasks that have no due date ---------------- */

function FilingDatesCard({ s }) {
  const g = s.filing_dates || { last: null };
  const [plan, setPlan] = React.useState(null);
  const [done, setDone] = React.useState(null);
  const [busy, setBusy] = React.useState('');
  async function preview() {
    setBusy('preview'); setDone(null);
    try { setPlan(await api('filingDatesPreview', {})); } catch (e) { toast('error', e.message); }
    setBusy('');
  }
  async function apply() {
    setBusy('run');
    try {
      const r = await mutate({ label: 'filing task dates', what: 'filing task dates', action: 'filingDatesApply', payload: {} });
      setDone({ kind: 'run', ...r }); setPlan(null); refreshAll();
    } catch (e) { /* toast */ }
    setBusy('');
  }
  async function undo() {
    if (!window.confirm('Clear the dates this card gave the filing tasks?')) return;
    setBusy('undo');
    try {
      const r = await mutate({ label: 'filing dates undo', what: 'filing dates undo', action: 'filingDatesUndo', payload: {} });
      setDone({ kind: 'undo', ...r }); setPlan(null); refreshAll();
    } catch (e) { /* toast */ }
    setBusy('');
  }
  const t = plan && plan.totals;
  return (
    <div className="det-card" style={{ padding: 20 }}>
      <h3 className="tm-h3">Date the filing tasks that have no due date</h3>
      <p className="muted small">E-file return, Confirm IRS acceptance and Deliver signed copies now date themselves: 7, 6 and 5 days before the filing deadline. This card leaves any project already past that point undated. Typing an e-file date or a date on the task itself still wins. New projects do this on their own. This card dates the open ones that are still blank, for tax year 2026 through this year. Earlier years are listed for you to handle by hand and are never changed.</p>
      <div style={{ display: 'flex', gap: 8 }}>
        <button className="btn" disabled={!!busy} onClick={preview}><Icon name="search" size={13} /> {busy === 'preview' ? 'Counting…' : 'Preview'}</button>
        {g.last && <button className="btn" disabled={!!busy} onClick={undo}>{busy === 'undo' ? 'Working…' : 'Undo: clear those dates'}</button>}
      </div>
      {plan && (
        <div className="wb-note" style={{ flexDirection: 'column', alignItems: 'stretch', gap: 8, marginTop: 12 }}>
          <div><strong>{t.projects}</strong> projects, <strong>{t.tasks}</strong> tasks would get a date.</div>
          <div><strong>{t.manual_projects}</strong> projects ({t.manual_tasks} tasks) are left for you: tax year 2025 or earlier{t.late_projects ? ', or ' + t.late_projects + ' with a deadline that is too close or past' : ''}.{t.future_projects ? ' ' + t.future_projects + ' projects are for a later tax year and are skipped.' : ''}</div>
          {plan.rows.length > 0 && (
            <div style={{ maxHeight: 220, overflow: 'auto' }}>
              <table className="tm-table small"><thead><tr><th>Pro</th><th>Year</th><th>Deadline</th><th>Based on</th><th>E-file task due</th><th>Tasks</th></tr></thead>
                <tbody>{plan.rows.map((r) => (
                  <tr key={r.project_id}><td>{r.business_name}</td><td>{r.tax_year}</td><td className="mono">{r.deadline || '—'}</td><td>{r.basis}</td><td className="mono">{r.first}</td><td>{r.tasks}</td></tr>
                ))}</tbody></table>
            </div>
          )}
          {plan.manual.length > 0 && (
            <details><summary className="small">Left for you to date by hand ({plan.manual.length})</summary>
              <table className="tm-table small"><thead><tr><th>Pro</th><th>Project</th><th>Year</th><th>Deadline</th><th>Why</th><th>Tasks</th></tr></thead>
                <tbody>{plan.manual.map((r) => (
                  <tr key={r.project_id}><td>{r.business_name}</td><td className="mono">{r.project_id}</td><td>{r.tax_year}</td><td className="mono">{r.deadline || '—'}</td><td>{r.why}</td><td>{r.tasks}</td></tr>
                ))}</tbody></table>
            </details>
          )}
          {t.projects > 0 ? (
            <div style={{ display: 'flex', gap: 8 }}>
              <button className="btn primary" disabled={!!busy} onClick={() => { if (window.confirm('Date ' + t.tasks + ' filing tasks on ' + t.projects + ' projects? Make a copy of the database sheet first. Undo is on this card.')) apply(); }}>{busy === 'run' ? 'Working…' : 'Apply'}</button>
              <button className="btn" disabled={!!busy} onClick={() => setPlan(null)}>Cancel</button>
            </div>
          ) : <div className="small">Nothing to date.</div>}
        </div>
      )}
      {done && <div className="wb-note" style={{ marginTop: 12 }}>{done.kind === 'undo' ? 'Cleared ' + done.tasks + ' dates.' : 'Dated ' + done.tasks + ' tasks on ' + done.projects + ' projects.'}</div>}
      {!done && g.last && <p className="small muted" style={{ marginBottom: 0 }}>Last applied {relTime(g.last.ran_at)}: {g.last.projects} projects, {g.last.tasks} tasks.</p>}
    </div>
  );
}

/* ---------------- Fix project start dates that look wrong ---------------- */

function StartFixCard({ s }) {
  const g = s.start_fix || { last: null };
  const [mode, setMode] = React.useState('CREATED');
  const [plan, setPlan] = React.useState(null);
  const [done, setDone] = React.useState(null);
  const [busy, setBusy] = React.useState('');
  async function preview(m) {
    setBusy('preview'); setDone(null);
    try { setPlan(await api('startFixPreview', { mode: m || mode })); } catch (e) { toast('error', e.message); }
    setBusy('');
  }
  async function apply() {
    setBusy('run');
    try {
      const r = await mutate({ label: 'project start dates', what: 'project start dates', action: 'startFixApply', payload: { mode } });
      setDone({ kind: 'run', ...r }); setPlan(null); refreshAll();
    } catch (e) { /* toast */ }
    setBusy('');
  }
  async function undo() {
    if (!window.confirm('Put the project start dates back as they were?')) return;
    setBusy('undo');
    try {
      const r = await mutate({ label: 'start date undo', what: 'start date undo', action: 'startFixUndo', payload: {} });
      setDone({ kind: 'undo', ...r }); setPlan(null); refreshAll();
    } catch (e) { /* toast */ }
    setBusy('');
  }
  const t = plan && plan.totals;
  return (
    <div className="det-card" style={{ padding: 20 }}>
      <h3 className="tm-h3">Fix project start dates that look wrong</h3>
      <p className="muted small">Finds open projects whose Project start is in an earlier year than the tax year, or is January 1 of the tax year or earlier. Only the current tax year is checked; older returns are left alone. It moves the start to the day the project was created (or today) and re-dates that project's open start-based tasks: document gathering and the extension decision. Done tasks, tasks waiting on an earlier step, and extension and filing dates are left alone. Nothing changes until you apply.</p>
      <div className="small" style={{ marginBottom: 8 }}>
        <strong>Move the start to:</strong>{' '}
        <label style={{ marginRight: 12 }}><input type="radio" checked={mode === 'CREATED'} onChange={() => { setMode('CREATED'); setPlan(null); }} /> the day the project was created (recommended; early tasks will show as overdue)</label>
        <label><input type="radio" checked={mode === 'TODAY'} onChange={() => { setMode('TODAY'); setPlan(null); }} /> today (nothing overdue)</label>
      </div>
      <div style={{ display: 'flex', gap: 8 }}>
        <button className="btn" disabled={!!busy} onClick={() => preview()}><Icon name="search" size={13} /> {busy === 'preview' ? 'Counting…' : 'Preview'}</button>
        {g.last && <button className="btn" disabled={!!busy} onClick={undo}>{busy === 'undo' ? 'Working…' : 'Undo: put the start dates back'}</button>}
      </div>
      {plan && (
        <div className="wb-note" style={{ flexDirection: 'column', alignItems: 'stretch', gap: 8, marginTop: 12 }}>
          <div><strong>{t.projects}</strong> projects would change start date, re-dating <strong>{t.tasks}</strong> open tasks.</div>
          {plan.rows.length > 0 && (
            <div style={{ maxHeight: 260, overflow: 'auto' }}>
              <table className="tm-table small"><thead><tr><th>Pro</th><th>Year</th><th>Stage</th><th>Start now</th><th>New start</th><th>Tasks</th><th>First task</th></tr></thead>
                <tbody>{plan.rows.map((r) => (
                  <tr key={r.project_id}><td>{r.business_name}</td><td>{r.tax_year}</td><td>{label('PIPELINE_STATUS', r.stage)}</td><td className="mono">{r.from}</td><td className="mono">{r.to}</td><td>{r.tasks}</td><td className="mono">{r.first_from ? r.first_from + ' → ' + r.first_to : '—'}</td></tr>
                ))}</tbody></table>
            </div>
          )}
          {t.projects > 0 ? (
            <div style={{ display: 'flex', gap: 8 }}>
              <button className="btn primary" disabled={!!busy} onClick={() => { if (window.confirm('Change ' + t.projects + ' start dates and re-date ' + t.tasks + ' tasks? Make a copy of the database sheet first. Undo is on this card.')) apply(); }}>{busy === 'run' ? 'Working…' : 'Apply'}</button>
              <button className="btn" disabled={!!busy} onClick={() => setPlan(null)}>Cancel</button>
            </div>
          ) : <div className="small">Nothing to change.</div>}
        </div>
      )}
      {done && <div className="wb-note" style={{ marginTop: 12 }}>{done.kind === 'undo' ? 'Put back ' + done.projects + ' start dates' + (done.skipped ? ' (' + done.skipped + ' were changed since, left alone).' : '.') : 'Changed ' + done.projects + ' start dates and re-dated ' + done.tasks + ' tasks.'}</div>}
      {!done && g.last && <p className="small muted" style={{ marginBottom: 0 }}>Last applied {relTime(g.last.ran_at)}: {g.last.projects} projects, {g.last.tasks} tasks.</p>}
    </div>
  );
}

/* ---------------- Idle (stale) projects: threshold and one-time fill ---------------- */

function IdleCard({ s, onSaved }) {
  const a = s.activity || { days: 45, deep_days: 90, backfill: null, filled: 0 };
  const [days, setDays] = React.useState(String(a.days));
  const [deep, setDeep] = React.useState(String(a.deep_days));
  const [plan, setPlan] = React.useState(null);
  const [busy, setBusy] = React.useState('');
  async function save() {
    setBusy('save');
    try {
      await mutate({ label: 'idle days', what: 'idle days', action: 'saveSettings', payload: { settings: { stale_days: Number(days), stale_deep_days: Number(deep) } } });
      toast('success', 'Saved. Amber at ' + Number(days) + ' days, brown at ' + Number(deep) + '.');
      onSaved(); refreshAll();
    } catch (e) { /* toast */ }
    setBusy('');
  }
  async function preview() {
    setBusy('preview');
    try { setPlan(await api('activityPreview', {})); } catch (e) { toast('error', e.message); }
    setBusy('');
  }
  async function fill() {
    const ok = await confirmDialog('Fill in last activity from history?', { body: 'This reads the history once and records when each project last had activity (notes count, bulk changes do not). It changes nothing a person would see except the idle colours. It can only be done once.', ok: 'Fill it in' });
    if (!ok) return;
    setBusy('fill');
    try {
      const r = await mutate({ label: 'last activity', what: 'last activity', action: 'activityBackfill', payload: {} });
      toast('success', 'Filled in last activity on ' + ((r && r.projects) || 0) + ' projects.');
      setPlan(null); onSaved(); refreshAll();
    } catch (e) { /* toast */ }
    setBusy('');
  }
  return (
    <div className="det-card" style={{ padding: 20 }}>
      <h3 className="tm-h3">Idle projects</h3>
      <p className="muted small">In the Projects list a project turns amber, and later a deeper brown, after the number of days with no activity set here. Adding a note, logging a call, completing a task, changing the stage or editing a field all restart the count. Opening a project, the bulk cards on this page, imports and template changes do not. Complete, archived and detached pros are left out; Blocked projects are not.</p>
      <div style={{ display: 'flex', gap: 8, alignItems: 'flex-end' }}>
        <div><label className="lbl">Amber after (days)</label><input className="tm-input mono" style={{ maxWidth: 120 }} type="number" min="7" max="365" value={days} onChange={(e) => setDays(e.target.value)} /></div>
        <div><label className="lbl">Brown after (days)</label><input className="tm-input mono" style={{ maxWidth: 120 }} type="number" min="8" max="730" value={deep} onChange={(e) => setDeep(e.target.value)} /></div>
        <button className="btn primary" disabled={!!busy || (Number(days) === a.days && Number(deep) === a.deep_days)} onClick={save}>{busy === 'save' ? 'Saving…' : 'Save'}</button>
      </div>
      <p className="small muted">Now: amber at {a.days} days, brown at {a.deep_days}.</p>
      {a.backfill
        ? <p className="small muted" style={{ marginBottom: 0 }}>History was filled in {relTime(a.backfill.ran_at)} ({a.backfill.projects} projects). It keeps itself up to date from here.</p>
        : (
          <div>
            <p className="small">History has not been filled in yet, so idle time is counted from each project's last stage change or its created date until people work in it.</p>
            <div style={{ display: 'flex', gap: 8 }}>
              <button className="btn" disabled={!!busy} onClick={preview}><Icon name="search" size={13} /> {busy === 'preview' ? 'Counting…' : 'Preview'}</button>
              <button className="btn primary" disabled={!!busy} onClick={fill}>{busy === 'fill' ? 'Filling…' : 'Fill in from history'}</button>
            </div>
            {plan && <div className="wb-note" style={{ marginTop: 12 }}>Would record last activity on <strong>{plan.projects}</strong> projects.</div>}
          </div>
        )}
    </div>
  );
}

/* ---------------- Keep later steps of a tax year off the daily lists ---------------- */

function HoldYearsCard({ s, onSaved }) {
  const [years, setYears] = React.useState(s.hold_years || '');
  const [plan, setPlan] = React.useState(null);
  const [busy, setBusy] = React.useState('');
  const teamBy = useStore((st) => st.teamBy);
  async function preview() {
    setBusy('preview');
    try { setPlan(await api('holdPreview', { years })); } catch (e) { toast('error', e.message); }
    setBusy('');
  }
  async function save() {
    setBusy('save');
    try {
      await mutate({ label: 'daily lists', what: 'daily lists', action: 'saveSettings', payload: { settings: { daily_hold_years: years } } });
      toast('success', years.trim() ? 'Saved. Later steps of ' + years + ' returns are out of My Tasks and the daily email.' : 'Saved. Nothing is held back.');
      setPlan(null); onSaved(); refreshAll();
    } catch (e) { /* toast */ }
    setBusy('');
  }
  const saved = (s.hold_years || '') === years.trim();
  return (
    <div className="det-card" style={{ padding: 20 }}>
      <h3 className="tm-h3">Keep later steps of a tax year off the daily lists</h3>
      <p className="muted small">For the tax years listed here, document gathering and the extension decision stay in My Tasks and the morning email. Everything after that (preparation, review, filing) stays in its project but is left out of My Tasks, the morning email and overdue counts. Clear the box to bring them back. Nothing in the projects changes.</p>
      <label className="lbl">Tax years (for example 2026, or 2026, 2025)</label>
      <div style={{ display: 'flex', gap: 8 }}>
        <input className="tm-input mono" style={{ maxWidth: 220 }} value={years} onChange={(e) => { setYears(e.target.value); setPlan(null); }} placeholder="2026" />
        <button className="btn" disabled={!!busy} onClick={preview}><Icon name="search" size={13} /> {busy === 'preview' ? 'Counting…' : 'Preview'}</button>
        <button className="btn primary" disabled={!!busy || saved} onClick={save}>{busy === 'save' ? 'Saving…' : 'Save'}</button>
      </div>
      {plan && (
        <div className="wb-note" style={{ flexDirection: 'column', alignItems: 'stretch', gap: 8, marginTop: 12 }}>
          <div><strong>{plan.tasks}</strong> assigned tasks on <strong>{plan.projects}</strong> projects would leave My Tasks and the morning email.</div>
          {plan.by_section.length > 0 && <div className="small">{plan.by_section.map((x) => sectionLabel(x.section) + ' ' + x.count).join(' · ')}</div>}
          {plan.by_person.length > 0 && <div className="small muted">{plan.by_person.slice(0, 12).map((x) => ((teamBy && teamBy[x.email] && teamBy[x.email].name) || x.email) + ' ' + x.count).join(' · ')}</div>}
        </div>
      )}
      {s.hold_years && <p className="small muted" style={{ marginBottom: 0 }}>On now for: {s.hold_years}.</p>}
    </div>
  );
}

function TaskCleanupCard() {
  const teamBy = useStore((st) => st.teamBy);
  const [scope, setScope] = React.useState('ADVISOR');
  const [plan, setPlan] = React.useState(null);
  const [done, setDone] = React.useState(null);
  const [busy, setBusy] = React.useState('');
  async function preview(sc) {
    setBusy('preview'); setDone(null);
    try { setPlan(await api('taskCleanupPreview', { scope: sc || scope })); } catch (e) { toast('error', e.message); }
    setBusy('');
  }
  async function run() {
    setBusy('run');
    try {
      const r = await mutate({ label: 'task cleanup', what: 'task cleanup', action: 'taskCleanup', payload: { scope } });
      setDone(r); setPlan(null); refreshAll();
    } catch (e) { /* toast */ }
    setBusy('');
  }
  const name = (e) => (e ? (teamBy[e] ? teamBy[e].name : e) : 'Unassigned');
  return (
    <div className="det-card" style={{ padding: 20 }}>
      <h3 className="tm-h3">Fresh start for tasks</h3>
      <p className="muted small">Clears open tasks created before this week (Monday) from every list and My Tasks. Done tasks and anything an open peer review needs stay. Cleared tasks move to the <strong>TasksArchive</strong> tab of the database sheet, so nothing is lost.</p>
      <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
        <select className="tm-input" style={{ width: 'auto' }} value={scope} onChange={(e) => { setScope(e.target.value); setPlan(null); }}>
          <option value="ADVISOR">Advisors' tasks</option>
          <option value="ALL">Everyone's tasks</option>
        </select>
        <button className="btn" disabled={!!busy} onClick={() => preview()}><Icon name="search" size={13} /> {busy === 'preview' ? 'Counting…' : 'Preview'}</button>
      </div>
      {plan && (
        <div className="wb-note" style={{ flexDirection: 'column', alignItems: 'stretch', gap: 8, marginTop: 12 }}>
          <div><strong>{plan.count}</strong> open tasks created before {plan.before}.</div>
          {plan.by_person.length > 0 && <div className="small">{plan.by_person.slice(0, 12).map((p) => name(p.email) + ' ' + p.count).join(' · ')}</div>}
          {plan.count > 0 ? (
            <div style={{ display: 'flex', gap: 8 }}>
              <button className="btn danger" disabled={!!busy} onClick={run}>{busy === 'run' ? 'Clearing…' : 'Clear ' + plan.count + ' tasks'}</button>
              <button className="btn" disabled={!!busy} onClick={() => setPlan(null)}>Cancel</button>
            </div>
          ) : <div className="small">Nothing to clear.</div>}
        </div>
      )}
      {done && <div className="wb-note" style={{ marginTop: 12 }}>Cleared {done.cleared} tasks. They're in the TasksArchive tab.</div>}
    </div>
  );
}


/* ---------------- One-time: reassign bookkeeper tasks ---------------- */

function BkReassignCard() {
  const teamBy = useStore((st) => st.teamBy);
  const [plan, setPlan] = React.useState(null);
  const [done, setDone] = React.useState(null);
  const [setPros, setSetPros] = React.useState(false);
  const [busy, setBusy] = React.useState('');
  const name = (e) => (e ? (teamBy[e] ? teamBy[e].name : e) : 'Unassigned');
  async function preview() {
    setBusy('preview'); setDone(null);
    try { setPlan(await api('bkReassignPreview', { setProFields: setPros })); } catch (e) { toast('error', e.message); }
    setBusy('');
  }
  async function apply() {
    setBusy('run');
    let changed = 0, prosSet = 0;
    try {
      for (let i = 0; i < 20; i++) {
        const r = await mutate({ label: 'reassign bookkeeper tasks', what: 'reassign bookkeeper tasks', action: 'bkReassign', payload: { setProFields: setPros } });
        changed += r.changed; prosSet += r.pros_set || 0;
        if (!r.remaining) break;
      }
      setDone({ changed, prosSet }); setPlan(null); refreshAll();
    } catch (e) { /* toast */ }
    setBusy('');
  }
  return (
    <div className="det-card" style={{ padding: 20 }}>
      <h3 className="tm-h3">Reassign bookkeeper tasks (one time)</h3>
      <p className="muted small">The BK Lead role is retired. This takes open bookkeeper tasks that have no owner and moves them to the role their template now names: the engagement specialist, or the project's advisor. Done and already-assigned tasks are never touched, and every change is written to the audit log. Safe to run twice.</p>
      <label className="small" style={{ display: 'flex', gap: 6, alignItems: 'center', marginBottom: 8 }}>
        <input type="checkbox" checked={setPros} onChange={(e) => { setSetPros(e.target.checked); setPlan(null); }} />
        Also set the engagement specialist on each pro that has one of these tasks and none set yet
      </label>
      <button className="btn" disabled={!!busy} onClick={preview}><Icon name="search" size={13} /> {busy === 'preview' ? 'Counting…' : 'Preview'}</button>
      {plan && (
        <div className="wb-note" style={{ flexDirection: 'column', alignItems: 'stretch', gap: 8, marginTop: 12 }}>
          <div><strong>{plan.count}</strong> tasks: {plan.by_role.ES} to the engagement specialist, {plan.by_role.ADVISOR} to advisors.</div>
          {plan.by_person.length > 0 && <div className="small">{plan.by_person.slice(0, 12).map((p) => name(p.email) + ' ' + p.count).join(' · ')}</div>}
          {plan.held_es > 0 && <div className="small">{plan.held_es} engagement-specialist tasks are held back because {plan.es_people.length === 0 ? 'nobody has the ES role in the roster' : 'more than one person has the ES role'}. Give exactly one active person the ES role in the Identity tab, then preview again.</div>}
          {setPros && plan.pros_to_set > 0 && <div className="small">Will set the engagement specialist on {plan.pros_to_set} pros.</div>}
          {(plan.skipped.no_template + plan.skipped.other_role + plan.skipped.no_owner) > 0 && <div className="small muted">Left alone: {plan.skipped.no_template} with no template, {plan.skipped.other_role} whose template isn't ES or Advisor, {plan.skipped.no_owner} with no advisor on the record.</div>}
          {plan.sample.length > 0 && <div className="small muted">e.g. {plan.sample.slice(0, 4).map((x) => x.title + ' → ' + name(x.assignee)).join(' · ')}</div>}
          {plan.count > 0 ? (
            <div style={{ display: 'flex', gap: 8 }}>
              <button className="btn primary" disabled={!!busy} onClick={() => { if (window.confirm('Reassign ' + plan.count + ' tasks? This cannot be undone from the app.')) apply(); }}>{busy === 'run' ? 'Working…' : 'Reassign ' + plan.count + ' tasks'}</button>
              <button className="btn" disabled={!!busy} onClick={() => setPlan(null)}>Cancel</button>
            </div>
          ) : <div className="small">Nothing to reassign.</div>}
        </div>
      )}
      {done && <div className="wb-note" style={{ marginTop: 12 }}>Reassigned {done.changed} tasks{done.prosSet ? ' and set the engagement specialist on ' + done.prosSet + ' pros' : ''}.</div>}
    </div>
  );
}

/* ---------------- Morning digest ---------------- */

function DigestCard({ s, f, set, save }) {
  const d = s.digest || {};
  const [busy, setBusy] = React.useState('');
  const [preview, setPreview] = React.useState(null);
  const [result, setResult] = React.useState(null);
  const dirty = (f.digest_channel || 'off') !== (d.channel || 'off') || !!f.slack_token;
  async function run(action, label, after) {
    setBusy(action);
    try { const r = await mutate({ label, what: label, action, payload: {} }); after && after(r); } catch (e) { /* toast */ }
    setBusy('');
  }
  return (
    <div className="det-card" style={{ padding: 20 }}>
      <h3 className="tm-h3">Morning digest</h3>
      <p className="muted small">Weekdays around 7am, everyone on the roster gets a personal summary: overdue and due-today tasks, return deadlines in the next 2 weeks, and peer reviews waiting on them. People with nothing open get nothing.</p>
      <div className="wiz-field"><label className="lbl">Send by</label>
        <select className="tm-input" value={f.digest_channel || 'off'} onChange={set('digest_channel')}>
          <option value="off">Off</option>
          <option value="slack">Slack direct message</option>
          <option value="email">Email</option>
        </select></div>
      {(f.digest_channel === 'slack' || d.channel === 'slack') && (
        <div className="wiz-field"><label className="lbl">Slack bot token</label>
          <input className="tm-input mono" type="password" autoComplete="off" value={f.slack_token || ''} onChange={set('slack_token')} placeholder={d.slack_token_set ? 'Saved (' + d.slack_token_hint + '). Paste a new one to replace it' : 'xoxb-…'} />
          <span className="hint">From a Slack app your Slack admin creates: Bot Token Scopes <span className="mono">chat:write</span>, <span className="mono">users:read</span>, <span className="mono">users:read.email</span> → Install to workspace → copy the Bot User OAuth Token.</span></div>
      )}
      {dirty && <button className="btn primary" disabled={!!busy} onClick={save} style={{ marginBottom: 10 }}>Save digest settings</button>}
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
        <button className="btn" disabled={!!busy} onClick={async () => { setBusy('p'); try { setPreview((await api('digestPreview', {})).text || 'Nothing open for you today. You wouldn\'t get a message.'); } catch (e) { toast('error', e.message); } setBusy(''); }}><Icon name="eye" size={13} /> Preview mine</button>
        <button className="btn" disabled={!!busy || dirty || d.channel === 'off'} onClick={() => run('digestTest', 'test digest', () => toast('success', 'Sent you a test by ' + (d.channel === 'slack' ? 'Slack' : 'email')))}>Send me a test</button>
        <button className="btn" disabled={!!busy || dirty || d.channel === 'off'} onClick={() => run('digestSendNow', 'digest', setResult)}>{busy === 'digestSendNow' ? 'Sending…' : 'Send to everyone now'}</button>
      </div>
      {d.last && <div className="muted small" style={{ marginTop: 8 }}>Last sent {relTime(d.last.at)}: {d.last.sent} people{d.last.failed ? ', ' + d.last.failed + ' failed' : ''}.</div>}
      {result && <div className="wb-note" style={{ marginTop: 10, flexDirection: 'column', alignItems: 'stretch' }}>Sent {result.sent}; {result.nothing} had nothing open.{result.failed.length > 0 && <div className="small">Couldn't reach: {result.failed.join('; ')}</div>}</div>}
      {preview && <pre className="digest-preview">{preview}</pre>}
    </div>
  );
}

/* ---------------- Feedback inbox ---------------- */

function gameForm(g) {
  g = g || {};
  return { game_enabled: g.enabled !== false, game_start: g.start || '', game_end: g.end || '', game_goal: g.goal || 10000, game_prize: g.prize || '' };
}

function GameCard({ f, setF, save }) {
  const set = (k) => (e) => setF((cur) => ({ ...cur, [k]: e.target.value }));
  async function toggle(on) {
    setF((cur) => ({ ...cur, game_enabled: on }));
    try {
      await mutate({ label: 'contest', what: 'contest', action: 'saveSettings', payload: { settings: { game_enabled: on } } });
      setState((st) => ({ config: { ...st.config, game_enabled: on } }));
      toast('success', on ? 'Contest skins are on. Everyone can pick one from the top bar.' : 'Contest is off. Everyone is back to the classic look.');
    } catch (e) { setF((cur) => ({ ...cur, game_enabled: !on })); }
  }
  return (
    <div className="det-card" style={{ padding: 20 }}>
      <h3 className="tm-h3">Contest &amp; skins</h3>
      <p className="muted small">Everyone picks a skin from the dropdown in the top bar (it only changes their own view). A skin adds a Game tab with live points, a leaderboard and badges, all counted from real work inside the dates below.</p>
      <div className="tm-pref-row"><span>Contest</span>
        <div className="tm-seg">
          <button className={f.game_enabled !== false ? 'on' : ''} onClick={() => toggle(true)}>On</button>
          <button className={f.game_enabled === false ? 'on' : ''} onClick={() => toggle(false)}>Off</button>
        </div>
      </div>
      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
        <div className="wiz-field"><label className="lbl">Starts</label><input className="tm-input" type="date" value={f.game_start || ''} onChange={set('game_start')} /></div>
        <div className="wiz-field"><label className="lbl">Ends (blank = open)</label><input className="tm-input" type="date" value={f.game_end || ''} onChange={set('game_end')} /></div>
        <div className="wiz-field"><label className="lbl">Team goal (points)</label><input className="tm-input mono" type="number" min="1" style={{ width: 120 }} value={f.game_goal || ''} onChange={set('game_goal')} /></div>
      </div>
      <div className="wiz-field"><label className="lbl">Prize (optional)</label><input className="tm-input" value={f.game_prize || ''} onChange={set('game_prize')} placeholder="Team lunch" /></div>
      <p className="muted small" style={{ margin: 0 }}>Aliens vs. Auditors splits people into two teams: put A or B in the <span className="mono">team</span> column of the Identity tab. Blank: advisors are Aliens, everyone else Auditors.</p>
      <div><button className="btn" onClick={save}>Save</button></div>
    </div>
  );
}

function FeedbackCard({ f, set, save }) {
  const teamBy = useStore((st) => st.teamBy);
  const [st, setSt] = React.useState(null);
  const [busy, setBusy] = React.useState(false);
  const load = React.useCallback(() => api('feedbackStatus', {}).then(setSt).catch((e) => toast('error', e.message)), []);
  React.useEffect(() => { load(); }, [load]);
  async function sendNow() {
    setBusy(true);
    try { const r = await mutate({ label: 'feedback email', what: 'feedback email', action: 'sendFeedbackNow', payload: {} }); toast('success', 'Emailed ' + r.items + ' item' + (r.items === 1 ? '' : 's') + ' to ' + r.to); load(); } catch (e) { /* toast */ }
    setBusy(false);
  }
  const KIND = { BUG: 'Bug', IDEA: 'Idea', QUESTION: 'Question' };
  return (
    <div className="det-card" style={{ padding: 20 }}>
      <h3 className="tm-h3">Feedback inbox</h3>
      <p className="muted small">Everyone has a <strong>Feedback</strong> button in the top bar. New items are emailed to you every Monday (~8am) and saved in the Feedback tab of the database sheet.</p>
      <div className="wiz-field"><label className="lbl">Weekly email goes to</label>
        <div style={{ display: 'flex', gap: 8 }}><input className="tm-input" value={f.feedback_email || ''} onChange={set('feedback_email')} placeholder="you@housecallpro.com" />
          <button className="btn" onClick={save}>Save</button></div></div>
      {st && (
        <>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
            <span className="muted small">{st.unsent} new since the last email{st.last ? ' (' + relTime(st.last.at) + ')' : ''}</span>
            <button className="btn sm" disabled={busy} onClick={sendNow}>{busy ? 'Sending…' : st.unsent ? 'Email them now' : 'Send a test email'}</button>
          </div>
          <div className="fb-list">
            {st.recent.map((x) => (
              <div key={x.feedback_id} className="fb-item">
                <div className="muted small"><span className={'pill ' + (x.kind === 'BUG' ? 'pp-BLOCKED' : 'pp-DOC_GATHERING')}>{KIND[x.kind] || x.kind}</span> {teamBy[x.created_by] ? teamBy[x.created_by].name : x.created_by} · {relTime(x.created_at)}{x.emailed_at ? '' : ' · new'}</div>
                <div className="fb-msg">{x.message}</div>
                {x.screenshot_url && <a className="small" href={x.screenshot_url} target="_blank" rel="noreferrer">Screenshot</a>}
              </div>
            ))}
            {!st.recent.length && <div className="muted small">No feedback yet.</div>}
          </div>
        </>
      )}
    </div>
  );
}

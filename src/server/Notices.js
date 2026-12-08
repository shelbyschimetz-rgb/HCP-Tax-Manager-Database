/**
 * Notices — short heads-up items that show in a person's Inbox (e.g. "this pro
 * canceled"). One row per notice, addressed to one person. The notice id is
 * built by the caller, so adding the same notice twice does nothing.
 */

var Notices = {
  add: function (notice) {
    if (!notice.recipient_email || Db.get('Notices', notice.notice_id)) return null;
    return Db.insert('Notices', {
      notice_id: notice.notice_id, recipient_email: notice.recipient_email, kind: notice.kind || '',
      org_id: notice.org_id || '', business_name: notice.business_name || '', message: notice.message || '',
      created_at: nowIso_(), dismissed_at: '',
    });
  },

  /** Notices this person hasn't dismissed, newest first. */
  forMe: function (email) {
    return Db.where('Notices', function (n) { return n.recipient_email === email && !n.dismissed_at; })
      .sort(function (a, b) { return (a.created_at || '') < (b.created_at || '') ? 1 : -1; });
  },

  /** Only the person a notice is addressed to can dismiss it. */
  dismiss: function (id) {
    var n = Db.get('Notices', id);
    if (!n || n.recipient_email !== Identity.currentEmail()) return null;
    if (n.dismissed_at) return n;
    return Db.update('Notices', id, { dismissed_at: nowIso_() });
  },
};

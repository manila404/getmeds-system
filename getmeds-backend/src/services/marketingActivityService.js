'use strict';

/**
 * Marketing Activities (MA). Dec 3, 2026.
 *
 * ── The flow ────────────────────────────────────────────────────────────────
 *
 *   MedRep (CHC) files the MKTG form                      → MKTG-0001 is taken (never reused)
 *     → approval by EMAIL, one step at a time              (DSM / Team Lead → Head → Mhalou or Naresh;
 *                                                           the steps are set per department by Admin)
 *     → Finance posts the advance to Zoho Books            → Manual Journal, Zoho's own CA#### number,
 *                                                             Reference# MKTG-0001, Notes = Description
 *     → reminders before and after the end date            (until the liquidation is filed)
 *     → the requester files ONE liquidation with receipts  → straight to Finance, no approval chain
 *     → Finance posts it to Zoho Books                     → Manual Journal, Reference# LIQ-0001,
 *                                                             receipts attached (Zoho takes 5, 10 MB each)
 *
 * The MKTG form itself lives only here; Zoho gets the journals. Getmeds records each journal's
 * CA number, so MKTG-0001's page shows both, and searching "MKTG-0001" / "LIQ-0001" in Zoho finds them.
 *
 * ── Email approval ──────────────────────────────────────────────────────────
 *
 * The approver does not need a Getmeds account. Each step gets a one-time link
 * (32 random bytes; only its sha256 is stored) that expires after MA_APPROVAL_LINK_DAYS (7).
 * Opening the link only SHOWS the form — mail scanners open links on their own, so
 * nothing is decided on a GET. Approve / Reject is a POST from that page, and the
 * update is one conditional statement, so a link can decide exactly once.
 *
 * ── Zoho safety ─────────────────────────────────────────────────────────────
 *
 * ZOHO_DRY_RUN=true: nothing is sent to Zoho; the journal is recorded as "DRY-RUN".
 * The two journal writes are on the Zoho write lock's approved list (zohoWriteLock.js).
 * A post is claimed first (posting_claim_at), so two clicks cannot create two journals.
 *
 * Off unless GETMEDS_MARKETING_ACTIVITIES=true.
 */

const crypto = require('crypto');
const db = require('../db/database');
const C = require('../constants/marketingActivities');
const { getBooks } = require('../integrations/zoho/booksClient');
const { isDryRunMode } = require('./zohoTestFlags');
const notifications = require('./notificationService');
const romi = require('./romi');
const chain = require('./maApprovalChain');
const targetsSvc = require('./maClientTargets');
const sendMail = (m) => notifications.sendMail(m); // through the module, so tests can watch it

const isEnabled = () => String(process.env.GETMEDS_MARKETING_ACTIVITIES || '').toLowerCase() === 'true';

class MaError extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}
const fail = (status, code, message) => { throw new MaError(status, code, message); };

const pad = (n) => String(n).padStart(4, '0');
const mktgNo = (n) => `MKTG-${pad(n)}`;
const liqNo = (n) => `LIQ-${pad(n)}`;

const nowIso = () => new Date().toISOString();
const manilaDate = (d = new Date()) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Manila' }).format(d);
const addDays = (ymd, n) => {
  const d = new Date(`${ymd}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
const round2 = (n) => Math.round(Number(n) * 100) / 100;
const peso = (n) => `₱${Number(n || 0).toLocaleString('en-PH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const str = (v, max) => {
  if (v === null || v === undefined) return '';
  const s = String(v).trim();
  return max ? s.slice(0, max) : s;
};
const isYmd = (s) => /^\d{4}-\d{2}-\d{2}$/.test(String(s || '')) && !Number.isNaN(Date.parse(`${s}T00:00:00Z`));
const emailOk = (s) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(s || ''));
const lower = (s) => String(s || '').trim().toLowerCase();
const json = (v, fallback) => { try { return v ? JSON.parse(v) : fallback; } catch { return fallback; } };
const hashToken = (t) => crypto.createHash('sha256').update(String(t)).digest('hex');
const role = (user) => lower(user && user.role);
const appBase = () => (process.env.APP_BASE_URL || 'http://localhost:5173').replace(/\/+$/, '');
const linkDays = () => Math.max(1, Number(process.env.MA_APPROVAL_LINK_DAYS) || 7);
const escapeHtml = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const FILERS = ['medrep', 'team_lead', 'management', 'admin'];
const SEE_ALL = ['admin', 'management', 'finance'];
const FINANCE = ['finance', 'admin'];

// ─── Zoho option lists (cached) ─────────────────────────────────────────────

let _fieldsCache = null; // { at, value }
let _accountsCache = null;
const CACHE_MS = 10 * 60 * 1000;

/** Department / Company / PIC values and their Zoho field ids: from Zoho when it can be read, else the constants. */
async function journalFields() {
  if (_fieldsCache && Date.now() - _fieldsCache.at < CACHE_MS) return _fieldsCache.value;
  const value = {
    departments: C.DEPARTMENTS, companies: C.COMPANIES, pics: C.PICS, ids: { ...C.JOURNAL_FIELD_IDS }, source: 'saved list'
  };
  try {
    const live = await getBooks().getJournalFields();
    if (live) {
      if (live.cf_department && live.cf_department.length) value.departments = live.cf_department;
      if (live.cf_company && live.cf_company.length) value.companies = live.cf_company;
      if (live.cf_pic && live.cf_pic.length) value.pics = live.cf_pic;
      for (const k of Object.keys(C.JOURNAL_FIELD_IDS)) if (live.ids && live.ids[k]) value.ids[k] = live.ids[k];
      value.source = 'Zoho';
    }
  } catch (err) {
    console.warn(`[MA] Could not read the journal fields from Zoho Books, using the saved list: ${err.message}`);
  }
  _fieldsCache = { at: Date.now(), value };
  return value;
}

async function accounts({ fresh = false } = {}) {
  if (!fresh && _accountsCache && Date.now() - _accountsCache.at < CACHE_MS) return _accountsCache.value;
  const value = await getBooks().listAccounts();
  _accountsCache = { at: Date.now(), value };
  return value;
}

function _clearCaches() { _fieldsCache = null; _accountsCache = null; }

async function formOptions(user) {
  const f = await journalFields();
  // Dec 4, 2026: the department matched to the requester's own sub-division, to start the form with.
  let suggested = null;
  try { if (user) suggested = await chain.suggestedDepartment(user.id, f.departments); } catch (err) {
    console.warn(`[MA] Could not suggest a department: ${err.message}`);
  }
  // Dec 6, 2026: the requester's team has its Department set: the form shows it locked (Admin excepted).
  let locked = null;
  try { if (user && role(user) !== 'admin') locked = await chain.lockedDepartmentFor(user.id); } catch (err) {
    console.warn(`[MA] Could not read the team's department: ${err.message}`);
  }
  return {
    departments: f.departments, activity_types: C.ACTIVITY_TYPES, notes_max: C.NOTES_MAX, source: f.source,
    request_types: C.REQUEST_TYPES, bank_names: C.BANK_NAMES,
    suggested_department: locked ? locked.department : suggested,
    locked_department: locked ? { department: locked.department, team: locked.team } : null
  };
}

async function financeOptions() {
  const f = await journalFields();
  let accts = [];
  let accountsError = null;
  try { accts = await accounts(); } catch (err) { accountsError = err.message; }
  // Dec 4, 2026: the lines of the last posted advance / liquidation, to pre-fill the next journal.
  const lastAdv = await db.prepare('SELECT advance_lines FROM ma_requests WHERE advance_lines IS NOT NULL ORDER BY advance_posted_at DESC LIMIT 1').get();
  const lastLiq = await db.prepare('SELECT journal_lines FROM ma_liquidations WHERE journal_lines IS NOT NULL ORDER BY posted_at DESC LIMIT 1').get();
  return {
    last_lines: { advance: json(lastAdv && lastAdv.advance_lines, []), liquidation: json(lastLiq && lastLiq.journal_lines, []) },
    departments: f.departments, companies: f.companies, pics: f.pics, accounts: accts, accounts_error: accountsError,
    source: f.source, dry_run: isDryRunMode(), zoho_mode: getBooks().mode
  };
}

// ─── In-app notices and emails ──────────────────────────────────────────────

async function inApp(userIds, message, maId, eventType) {
  const ids = [...new Set((userIds || []).filter(Boolean))];
  if (!ids.length) return;
  const payload = JSON.stringify({ ma_id: maId, link: `/marketing/${maId}`, event_type: eventType });
  const ins = db.prepare(
    "INSERT INTO notifications (order_id, recipient_id, channel, message, payload, sent_at) VALUES (NULL, ?, 'in_app', ?, ?, ?)"
  );
  for (const id of ids) await ins.run(id, message, payload, nowIso());
}

function emailHtml(heading, lines, button) {
  const body = lines.filter(Boolean).map((l) => `<p style="margin:0 0 10px">${l}</p>`).join('');
  const btn = button
    ? `<p style="margin:18px 0"><a href="${escapeHtml(button.href)}" style="background:#1d4ed8;color:#fff;padding:10px 18px;border-radius:6px;text-decoration:none;font-weight:600">${escapeHtml(button.label)}</a></p>`
    : '';
  return `<div style="font-family:Arial,sans-serif;font-size:14px;color:#1f2937;max-width:560px">
    <h2 style="font-size:17px;margin:0 0 12px">${escapeHtml(heading)}</h2>${body}${btn}
    <p style="font-size:12px;color:#6b7280;margin-top:20px">Getmeds · Marketing Activities</p></div>`;
}

/** Email + in-app notice to the requester. Never throws: a notice must not undo the step it reports. */
async function tellRequester(ma, subject, text) {
  try {
    const u = await db.prepare('SELECT id, name, email, role FROM users WHERE id = ?').get(ma.requester_id);
    await inApp([ma.requester_id], text, ma.id, 'MA_UPDATE');
    if (u && u.email) {
      await sendMail({
        to: u.email, subject, text: `${text}\n\nOpen it: ${appBase()}/marketing/${ma.id}`,
        html: emailHtml(subject, [escapeHtml(text)], { href: `${appBase()}/marketing/${ma.id}`, label: `Open ${mktgNo(ma.ma_number)}` })
      });
    }
  } catch (err) {
    console.error(`[MA] Could not notify the requester of ${mktgNo(ma.ma_number)}: ${err.message}`);
  }
}

async function tellFinance(ma, subject, text) {
  try {
    const rows = await db.prepare("SELECT id, email FROM users WHERE role = 'finance' AND is_active = 1").all();
    await inApp(rows.map((r) => r.id), text, ma.id, 'MA_FINANCE');
    for (const r of rows) {
      if (r.email) {
        await sendMail({
          to: r.email, subject, text: `${text}\n\nOpen it: ${appBase()}/marketing/${ma.id}`,
          html: emailHtml(subject, [escapeHtml(text)], { href: `${appBase()}/marketing/${ma.id}`, label: `Open ${mktgNo(ma.ma_number)}` })
        });
      }
    }
  } catch (err) {
    console.error(`[MA] Could not notify Finance about ${mktgNo(ma.ma_number)}: ${err.message}`);
  }
}

async function emailApprover(ma, step, token) {
  const link = `${appBase()}/ma-approval/${token}`;
  const requester = await db.prepare('SELECT name FROM users WHERE id = ?').get(ma.requester_id);
  const subject = `Approval needed: ${mktgNo(ma.ma_number)} · ${ma.title} (${peso(ma.total_requested)})`;
  const lines = [
    `Hi ${escapeHtml(step.approver_name || '')},`,
    `${escapeHtml(requester ? requester.name : 'A requester')} is asking for a Marketing Activity, and you approve it as <b>${escapeHtml(step.label)}</b>.`,
    `<b>${escapeHtml(ma.title)}</b><br>${escapeHtml(ma.department)} · ${escapeHtml(ma.start_date)} to ${escapeHtml(ma.end_date)} · ${escapeHtml(ma.target_location)}<br>Amount requested: <b>${peso(ma.total_requested)}</b>`,
    `Purpose: ${escapeHtml(ma.purpose)}`,
    `This link works once and expires on ${escapeHtml(manilaDate(new Date(step.token_expires_at)))}. Do not forward it: whoever opens it can decide.`
  ];
  const account = await approverAccount(step);
  if (account) {
    lines.push(`You can also decide in Getmeds: sign in and open <a href="${escapeHtml(`${appBase()}/marketing/${ma.id}`)}">${mktgNo(ma.ma_number)}</a> (it is under Marketing Activities → Waiting for my approval).`);
  }
  const text =
    `${requester ? requester.name : 'A requester'} is asking for a Marketing Activity (${mktgNo(ma.ma_number)}): ${ma.title}, ` +
    `${peso(ma.total_requested)}, ${ma.start_date} to ${ma.end_date}. You approve it as ${step.label}.\n\n` +
    `Approve or reject: ${link}\n(One-time link; expires in ${linkDays()} days. Do not forward it.)` +
    (account ? `\n\nOr sign in to Getmeds and open it there: ${appBase()}/marketing/${ma.id}` : '');
  const sent = await sendMail({ to: step.approver_email, subject, text, html: emailHtml(subject, lines, { href: link, label: 'Review and decide' }) });
  if (!sent) console.log(`[MA] Approval link for ${mktgNo(ma.ma_number)} step ${step.step_order} (${step.approver_email}) — SMTP is not configured, so it was only logged: ${link}`);
  return sent;
}

/**
 * The approver's Getmeds account, when they have one: by the user the step was made with, else by
 * email (they may have been added after the MA was filed; the step then remembers them).
 */
async function approverAccount(step) {
  if (step.approver_user_id) {
    const u = await db.prepare('SELECT id FROM users WHERE id = ? AND is_active = 1').get(step.approver_user_id);
    if (u) return u;
  }
  if (!step.approver_email) return null;
  const u = await db.prepare('SELECT id FROM users WHERE lower(email) = ? AND is_active = 1').get(lower(step.approver_email));
  if (u && u.id !== step.approver_user_id) {
    await db.prepare('UPDATE ma_approval_steps SET approver_user_id = ? WHERE id = ?').run(u.id, step.id);
  }
  return u || null;
}

/**
 * Dec 3, 2026: the approval also shows on the approver's own screen when they have a Getmeds
 * account (bell notice + Marketing Activities → Waiting for my approval). Never throws.
 */
async function tellApprover(ma, step) {
  try {
    const account = await approverAccount(step);
    if (!account) return false;
    const requester = await db.prepare('SELECT name FROM users WHERE id = ?').get(ma.requester_id);
    // Dec 7, 2026: the Head's assistants see it too (they can decide it for the Head).
    const helpers = (await require('./headAssistantService').assistantsOf(account.id)).map((a) => a.id);
    await inApp([account.id, ...helpers],
      `Approval needed (${step.label}): ${mktgNo(ma.ma_number)} · ${ma.title} · ${peso(ma.total_requested)}, from ${requester ? requester.name : 'a requester'}.`,
      ma.id, 'MA_APPROVAL');
    return true;
  } catch (err) {
    console.error(`[MA] Could not show ${mktgNo(ma.ma_number)} to its approver: ${err.message}`);
    return false;
  }
}

/**
 * Dec 7, 2026: who this user approves as: themselves, and every Head they assist (Kate for Javed,
 * services/headAssistantService.js). { ids, emails, heads }.
 */
async function approverIdentity(user) {
  const heads = await require('./headAssistantService').headsOf(user.id);
  return {
    ids: [user.id, ...heads.map((h) => h.id)],
    emails: [lower(user.email), ...heads.map((h) => lower(h.email))].filter(Boolean),
    heads
  };
}
const stepIsFor = (s, who) => (s.approver_user_id && who.ids.includes(s.approver_user_id)) || (s.approver_email && who.emails.includes(lower(s.approver_email)));
/** The Head a step is for, when the user decides it as their assistant; null when it is their own. */
const headOfStep = (s, user, who) => {
  if ((s.approver_user_id && s.approver_user_id === user.id) || (s.approver_email && lower(s.approver_email) === lower(user.email))) return null;
  return who.heads.find((h) => h.id === s.approver_user_id || (s.approver_email && lower(h.email) === lower(s.approver_email))) || null;
};
/** SQL: a step (alias s) waiting on this identity. */
const STEP_FOR = '(s.approver_user_id = ANY(?) OR lower(s.approver_email) = ANY(?))';

/** The step waiting on this signed-in user now, if any (by account, or by the email the step names). */
function myPendingStep(user, steps, ma, who = null) {
  if (!user || ma.status !== 'pending_approval') return null;
  const id = who || { ids: [user.id], emails: [lower(user.email)], heads: [] };
  return steps.find((s) => s.status === 'pending' && stepIsFor(s, id)) || null;
}

// ─── Loading and shaping ────────────────────────────────────────────────────

async function loadMa(id) {
  const ma = await db.prepare('SELECT * FROM ma_requests WHERE id = ?').get(Number(id));
  if (!ma) fail(404, 'NOT_FOUND', 'Marketing Activity not found.');
  return ma;
}

/**
 * The approval steps of one round (Dec 4, 2026: a returned-and-resubmitted MA starts a new round; the
 * earlier rounds stay in the table as the record). Without `round`, the MA's current round.
 */
async function stepsOf(maId, round) {
  return db.prepare(
    `SELECT id, round, step_order, label, approver_name, approver_email, approver_user_id,
            (SELECT u.role FROM users u WHERE u.id = approver_user_id) AS approver_role, status, skip_reason,
            token_expires_at, sent_at, decided_at, decided_via, decision_note
       FROM ma_approval_steps
      WHERE ma_id = ? AND round = COALESCE(?, (SELECT m.round FROM ma_requests m WHERE m.id = ?))
      ORDER BY step_order`
  ).all(maId, round ?? null, maId);
}

/**
 * Dec 4, 2026: one line in the MA's history (ma_events). Called inside the same transaction as the
 * change it records, so the record and the change are saved together or not at all.
 *   actor: { id, name } of a signed-in user, or { name } for someone deciding by emailed link.
 */
async function logEvent(maId, action, { actor = {}, label = null, via = 'app', note = null } = {}) {
  await db.prepare(
    `INSERT INTO ma_events (ma_id, round, action, actor_user_id, actor_name, actor_label, via, note, created_at)
     VALUES (?, (SELECT round FROM ma_requests WHERE id = ?), ?, ?, ?, ?, ?, ?, ?)`
  ).run(maId, maId, action, actor.id || null, actor.name || null, label, via, note ? String(note).slice(0, 2000) : null, nowIso());
}

async function historyOf(maId) {
  return db.prepare(
    `SELECT e.id, e.round, e.action, e.actor_name, e.actor_label, e.via, e.note, e.created_at, u.role AS actor_role
       FROM ma_events e LEFT JOIN users u ON u.id = e.actor_user_id WHERE e.ma_id = ? ORDER BY e.id`
  ).all(maId);
}

/** Who is acting, as the history should name them. */
const actorOf = (user) => ({ id: user.id, name: user.name || user.email });
const roleLabel = (user) => ({ finance: 'Finance', admin: 'Admin', management: 'Management', team_lead: 'Team Lead', medrep: 'MedRep' }[role(user)] || role(user));

async function isApproverOf(user, maId) {
  const who = await approverIdentity(user);
  const r = await db.prepare(
    `SELECT 1 AS ok FROM ma_approval_steps s WHERE s.ma_id = ? AND ${STEP_FOR} LIMIT 1`
  ).get(maId, who.ids, who.emails);
  return Boolean(r);
}

async function assertCanView(user, ma) {
  if (SEE_ALL.includes(role(user)) || ma.requester_id === user.id) return;
  if (await isApproverOf(user, ma.id)) return;
  fail(404, 'NOT_FOUND', 'Marketing Activity not found.');
}

const canActAsRequester = (user, ma) => ma.requester_id === user.id || role(user) === 'admin';

/**
 * Dec 7, 2026: who may change the tagged clients (amounts and commitment dates) on the MKTG page.
 * The approvers approve them with the form, so only the requester (or Admin / Management), and only
 * while nobody has approved it yet; after that they change by returning the form to the requester.
 * Clients tagged before Dec 7 without an amount or date can be completed until the MKTG is closed.
 */
/**
 * Dec 11, 2026: who may set the invoice dates counted for a tagged client: Admin, Management, and the
 * MKTG's Head (and the Head's assistants), as approved on any round of it.
 */
async function canSetTargetRange(user, ma) {
  if (['admin', 'management'].includes(role(user))) return true;
  if (['rejected', 'withdrawn'].includes(ma.status)) return false;
  const who = await approverIdentity(user);
  const steps = await db.prepare(
    `SELECT label, approver_user_id, approver_email FROM ma_approval_steps s WHERE s.ma_id = ? AND ${STEP_FOR}`
  ).all(ma.id, who.ids, who.emails);
  return steps.some((s) => isHeadLabel(s.label));
}

/**
 * Dec 11, 2026: set the invoice dates counted for one tagged client ("count_from" / "count_until"),
 * e.g. to give a missed client more time before a later MKTG takes its invoices, or to count from
 * before the fund's release. Blank = back to the default (the release; the commitment date + grace).
 * A reason is required; it goes in the history and the requester is told.
 */
async function setTargetRange(user, id, customerId, body = {}) {
  const ma = await loadMa(id);
  if (!(await canSetTargetRange(user, ma))) fail(403, 'FORBIDDEN', 'Only the Head (or their assistant), Management or Admin can set the counting dates.');
  const tags = json(ma.target_customers, []);
  const i = tags.findIndex((x) => Number(x.customer_id) === Number(customerId));
  if (i < 0) fail(404, 'NOT_FOUND', 'That client is not tagged on this MKTG.');
  const why = str(body.note, 500);
  if (!why) fail(400, 'VALIDATION_ERROR', 'Say why the counting dates change; the requester reads this.');
  const date = (v, what) => {
    if (v === undefined || v === null || v === '') return null;
    if (!isYmd(v)) fail(400, 'VALIDATION_ERROR', `${what} must be a date.`);
    return String(v);
  };
  const from = date(body.count_from, 'Count from');
  const until = date(body.count_until, 'Count until');
  if (from && until && until < from) fail(400, 'VALIDATION_ERROR', 'Count until is before count from.');
  const lowest = targetsSvc.addDays(ma.start_date, -180);
  if (from && from < lowest) fail(400, 'VALIDATION_ERROR', 'Count from is more than six months before the activity.');
  if (until && tags[i].commitment_date && until > targetsSvc.addDays(tags[i].commitment_date, 731)) fail(400, 'VALIDATION_ERROR', 'Count until is more than two years after the commitment date.');
  const before = tags[i];
  const label = (x) => `${x.count_from || 'the release'} to ${x.count_until || 'the commitment date + grace'}`;
  const actor = actorOf(user);
  const next = { ...before, count_from: from, count_until: until, range_note: why, range_by: `${actor.name} (${roleLabel(user)})`, range_at: nowIso() };
  if (!from && !until) { delete next.count_from; delete next.count_until; }
  tags[i] = next;
  await db.transaction(async () => {
    await db.prepare('UPDATE ma_requests SET target_customers = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(tags), nowIso(), ma.id);
    await logEvent(ma.id, 'target_range_changed', {
      actor, label: roleLabel(user),
      note: `Invoices counted for ${before.name}: ${label(next)} (was ${label(before)}). Why: ${why}`
    });
    db.afterCommit(() => tellRequester(ma, `${mktgNo(ma.ma_number)}: counting dates changed for ${before.name}`,
      `${actor.name} set the invoices counted for ${before.name} on ${mktgNo(ma.ma_number)} to ${label(next)}. Why: ${why}`));
  })();
  targetsSvc.invalidate();
  return detail(user, ma.id);
}

async function canTagTargets(user, ma) {
  if (!(ma.requester_id === user.id || ['admin', 'management'].includes(role(user)))) return false;
  if (['closed', 'rejected', 'withdrawn'].includes(ma.status)) return false;
  const legacy = json(ma.target_customers, []).some((t) => !t.target_amount || !t.commitment_date);
  if (legacy) return true;
  if (ma.status !== 'pending_approval') return false;
  const r = await db.prepare("SELECT COUNT(*) AS n FROM ma_approval_steps WHERE ma_id = ? AND round = ? AND status = 'approved'").get(ma.id, ma.round);
  return Number(r.n) === 0;
}

async function detail(user, id) {
  const ma = await loadMa(id);
  await assertCanView(user, ma);
  const [steps, files, liq, requester, poster, history] = await Promise.all([
    stepsOf(ma.id, ma.round),
    db.prepare(
      `SELECT f.id, f.kind, f.file_name, f.content_type, f.file_size, f.created_at, f.zoho_journal_id, f.zoho_error, u.name AS uploaded_by_name, f.uploaded_by
         FROM ma_files f LEFT JOIN users u ON u.id = f.uploaded_by WHERE f.ma_id = ? ORDER BY f.id`
    ).all(ma.id),
    db.prepare(
      `SELECT l.*, s.name AS submitted_by_name, p.name AS posted_by_name, r.name AS returned_by_name
         FROM ma_liquidations l LEFT JOIN users s ON s.id = l.submitted_by LEFT JOIN users p ON p.id = l.posted_by
         LEFT JOIN users r ON r.id = l.returned_by WHERE l.ma_id = ?`
    ).get(ma.id),
    db.prepare('SELECT id, name, email, role FROM users WHERE id = ?').get(ma.requester_id),
    ma.advance_posted_by ? db.prepare('SELECT name FROM users WHERE id = ?').get(ma.advance_posted_by) : null,
    historyOf(ma.id)
  ]);
  const r = role(user);
  const level = await romiLevel(user, ma);
  const mine = canActAsRequester(user, ma);
  const who = await approverIdentity(user);
  const myStep = myPendingStep(user, steps, ma, who);
  const actingFor = myStep ? headOfStep(myStep, user, who) : null;
  const liqOpen = ma.status === 'advance_posted' && (!liq || liq.status === 'returned');
  const today = manilaDate();
  return {
    ma: {
      ...shape(ma),
      roi_items: roiItemsFor(json(ma.roi_items, []), level),
      // Dec 4, 2026: the full account number only for the requester and Finance / Admin.
      ...(mine || FINANCE.includes(r) ? {} : {
        bank_account_number: ma.bank_account_number ? `•••• ${String(ma.bank_account_number).replace(/[\s-]/g, '').slice(-4)}` : null,
        bank_details: [ma.bank_account_name, ma.bank_name].filter(Boolean).join(' · ') || null
      }),
      receipts: files.filter((f) => f.kind === 'receipt').length,
      acknowledgements: files.filter((f) => f.kind === 'acknowledgement').length,
      no_liquidation: noLiquidation(ma),
      requester: requester || null,
      advance_posted_by_name: poster ? poster.name : null,
      liquidation_due: ma.status === 'advance_posted' && ma.end_date <= today
    },
    steps,
    files,
    liquidation: liq ? { ...liq, number: liqNo(ma.ma_number) } : null,
    history,
    // Dec 4, 2026: the same shape as an order's trail, drawn by the order page's OrderPipeline.
    timeline: timelineOf(ma, steps, history, liq, requester),
    // The step this viewer decides now, on screen (the same decision as the emailed link).
    my_step: myStep ? {
      step_order: myStep.step_order, label: myStep.label, for_head: actingFor ? actingFor.name : null,
      can_adjust_fund: await canAdjustFund({ ...myStep, ma_id: ma.id, round: ma.round })
    } : null,
    can: {
      decide: Boolean(myStep),
      // Dec 4, 2026: returned for revision → the requester edits and resubmits (or withdraws).
      // Dec 11, 2026: a rejected MKTG is not final either: the requester can edit and resubmit it.
      edit_and_resubmit: mine && ['returned', 'rejected'].includes(ma.status),
      return_to_requester: FINANCE.includes(r) && ma.status === 'for_finance' && !ma.posting_claim_at,
      withdraw: mine && ['pending_approval', 'returned'].includes(ma.status),
      resend: (mine || r === 'management') && ma.status === 'pending_approval',
      add_request_files: (mine && ['pending_approval', 'returned', 'for_finance'].includes(ma.status)) || (FINANCE.includes(r) && ma.status === 'for_finance'),
      add_receipt: (mine && ['pending_approval', 'returned', 'for_finance', 'awaiting_receipt'].includes(ma.status))
        || (FINANCE.includes(r) && ['for_finance', 'awaiting_receipt'].includes(ma.status)),
      add_liquidation_files: mine && liqOpen,
      submit_liquidation: mine && liqOpen,
      post_advance: FINANCE.includes(r) && ma.status === 'for_finance',
      post_liquidation: FINANCE.includes(r) && ma.status === 'liquidation_submitted',
      return_liquidation: FINANCE.includes(r) && ma.status === 'liquidation_submitted',
      record_actuals: FINANCE.includes(r) && ['liquidation_submitted', 'closed', 'awaiting_receipt'].includes(ma.status),
      // Dec 7, 2026: see canTagTargets.
      tag_targets: await canTagTargets(user, ma),
      // Dec 11, 2026: set which invoice dates count for a tagged client (see setTargetRange).
      set_target_range: await canSetTargetRange(user, ma)
    },
    romi: await romiFor(ma, liq, level),
    // Dec 11, 2026: the PIC Finance's journal form starts on (the requester's Zoho salesperson).
    suggested_pic: FINANCE.includes(r) ? (ma.pic || await suggestedPic(ma)) : null,
    journal_notes: FINANCE.includes(r) ? journalNotes(ma) : null,
    // Dec 7, 2026: each tagged client against its own target and commitment date, and the earlier
    // cycles of these clients still not reached (a warning for the approvers, never a block).
    client_targets: await targetsSvc.progress(ma),
    target_warnings: await targetsSvc.openCycles(json(ma.target_customers, []).map((t) => t.customer_id), { excludeMaId: ma.id, beforeMaId: ma.id })
  };
}

// ─── The trail (Dec 4, 2026) ────────────────────────────────────────────────

const ACTION_LABEL = {
  submitted: 'Submitted', resubmitted: 'Edited and resubmitted', approved: 'Approved', returned: 'Returned for revision',
  rejected: 'Rejected', withdrawn: 'Withdrawn', link_resent: 'Approval email sent again',
  returned_by_finance: 'Returned for revision by Finance', advance_posted: 'Advance released',
  liquidation_filed: 'Liquidation filed', liquidation_returned: 'Liquidation returned by Finance',
  liquidation_posted: 'Liquidation posted', actuals_recorded: 'Actual sales recorded', receipt_received: 'Receipt received'
};

/**
 * The MA's trail in the SAME shape services/orderTimelineService.js gives an order, so the page draws
 * it with the order page's own OrderPipeline component and it reads the same:
 *   stages  Submitted → each approval step of the current round → Released by Finance (Zoho) →
 *           Liquidation filed → Liquidation posted · closed   (+ Withdrawn when it was)
 *   state   done | pending | not_applicable (skipped) | returned (sent back to fix) | terminal (rejected / withdrawn)
 *   updates everything else (earlier rounds, resent emails, a returned liquidation …), folded under the
 *           stage it followed, behind "N updates" — exactly like an order's Zoho chatter.
 */
function timelineOf(ma, steps, history, liq, requester) {
  const used = new Set();
  const take = (pred) => {
    for (let i = history.length - 1; i >= 0; i -= 1) {
      const e = history[i];
      if (!used.has(e.id) && pred(e)) { used.add(e.id); return e; }
    }
    return null;
  };
  const round = ma.round || 1;
  const stages = [];

  const sub = take((e) => e.round === round && (e.action === 'submitted' || e.action === 'resubmitted'));
  stages.push({
    key: 'submitted',
    label: round > 1 ? `Resubmitted · round ${round}` : 'Submitted',
    state: 'done',
    at: sub ? sub.created_at : ma.created_at,
    by: sub ? sub.actor_name : (requester && requester.name),
    by_role: sub ? sub.actor_role : (requester && requester.role),
    note: `${mktgNo(ma.ma_number)} · ${peso(ma.total_requested)}${sub && sub.note ? ` · “${sub.note}”` : ''}`
  });

  for (const s of steps) {
    const who = s.approver_name ? `${s.label} · ${s.approver_name}` : s.label;
    const how = s.decided_via === 'email' ? 'by email link' : s.decided_via === 'app' ? 'in Getmeds' : '';
    const ev = ['approved', 'returned', 'rejected'].includes(s.status)
      ? take((e) => e.round === round && e.action === s.status && e.actor_label === s.label)
      : null;
    const base = { key: `step-${s.step_order}`, label: who, at: s.decided_at || null, by: s.decided_at ? s.approver_name : null, by_role: s.approver_role || null };
    if (s.status === 'approved') {
      stages.push({ ...base, state: 'done', note: [`Approved ${how}`.trim(), s.decision_note && `“${s.decision_note}”`].filter(Boolean).join(' · ') });
    } else if (s.status === 'returned') {
      stages.push({ ...base, state: 'returned', note: `Returned for revision ${how}: “${s.decision_note || ''}”` });
    } else if (s.status === 'rejected') {
      stages.push({ ...base, state: 'terminal', note: `Rejected ${how}: “${s.decision_note || ''}”` });
    } else if (s.status === 'skipped') {
      stages.push({ ...base, state: 'not_applicable', note: s.skip_reason || 'Skipped' });
    } else {
      stages.push({ ...base, state: 'pending', note: s.status === 'pending' ? 'Waiting for their decision' : null });
    }
    void ev; // taken so the same decision is not listed again under "updates"
  }

  // Finance releases the advance (journal #1 in Zoho Books).
  const posted = take((e) => e.action === 'advance_posted');
  const finReturn = ma.status === 'returned' ? take((e) => e.round === round && e.action === 'returned_by_finance') : null;
  stages.push(finReturn ? {
    key: 'finance', label: 'Released by Finance', state: 'returned', at: finReturn.created_at,
    by: finReturn.actor_name, by_role: finReturn.actor_role || 'finance', note: `Returned for revision before release: “${finReturn.note || ''}”`
  } : {
    key: 'finance',
    label: ma.request_type === 'reimbursement' ? 'Reimbursed by Finance · closed' : paidDirect(ma) ? 'Paid to the sponsored party by Finance' : 'Released by Finance',
    source: ma.advance_journal_number ? 'zoho' : undefined,
    state: ma.advance_posted_at ? 'done' : 'pending', at: ma.advance_posted_at || null,
    by: posted ? posted.actor_name : null, by_role: posted ? (posted.actor_role || 'finance') : null,
    note: ma.advance_journal_number
      ? `${peso(ma.advance_amount)} · Zoho journal ${ma.advance_journal_number} · Reference# ${mktgNo(ma.ma_number)}${ma.company ? ` · ${ma.company}` : ''}`
      : null
  });

  // Dec 4, 2026: a sponsorship paid directly ends when the sponsored party's receipt is uploaded.
  if (paidDirect(ma)) {
    const got = take((e) => e.action === 'receipt_received');
    stages.push({
      key: 'closed', label: 'Receipt received · closed', state: got ? 'done' : 'pending', at: got ? got.created_at : null,
      by: got ? got.actor_name : null, by_role: got ? got.actor_role : null,
      note: got ? got.note : (ma.status === 'awaiting_receipt' ? 'Waiting for the sponsored party\'s receipt' : null)
    });
  }
  // The liquidation (journal #2). Dec 4, 2026: none for a reimbursement (paid against its receipt) or a
  // sponsorship paid directly.
  if (!noLiquidation(ma)) {
  const filed = liq && liq.status !== 'returned' ? take((e) => e.action === 'liquidation_filed') : null;
  const liqReturned = liq && liq.status === 'returned';
  stages.push({
    key: 'liquidation_filed', label: `Liquidation filed · ${liqNo(ma.ma_number)}`,
    state: liqReturned ? 'returned' : filed ? 'done' : 'pending',
    at: liqReturned ? liq.returned_at : filed ? filed.created_at : null,
    by: liqReturned ? liq.returned_by_name : filed ? filed.actor_name : null,
    by_role: liqReturned ? 'finance' : filed ? filed.actor_role : null,
    note: liqReturned ? `Returned by Finance: “${liq.returned_note || ''}”` : filed ? filed.note : null
  });
  const closed = take((e) => e.action === 'liquidation_posted');
  stages.push({
    key: 'closed', label: 'Liquidation posted · closed', source: liq && liq.journal_number ? 'zoho' : undefined,
    state: liq && liq.status === 'posted' ? 'done' : 'pending', at: liq && liq.posted_at ? liq.posted_at : null,
    by: closed ? closed.actor_name : null, by_role: closed ? (closed.actor_role || 'finance') : null,
    note: liq && liq.journal_number ? `Zoho journal ${liq.journal_number} · Reference# ${liqNo(ma.ma_number)} · ${peso(liq.journal_amount)}` : null
  });
  }

  if (ma.status === 'withdrawn') {
    const w = take((e) => e.action === 'withdrawn');
    stages.push({ key: 'withdrawn', label: 'Withdrawn', state: 'terminal', at: w ? w.created_at : ma.updated_at, by: w ? w.actor_name : null, by_role: w ? w.actor_role : null, note: ma.closed_note });
  }

  // Everything not drawn as a stage goes under the stage it followed.
  const dated = (st) => st.at && ['done', 'returned', 'terminal', 'not_applicable'].includes(st.state);
  let updates = 0;
  for (const e of history) {
    if (used.has(e.id)) continue;
    let host = stages[0];
    for (const st of stages) if (dated(st) && st.at <= e.created_at) host = st;
    (host.updates = host.updates || []).push({
      id: e.id,
      event_type: `${ACTION_LABEL[e.action] || e.action}${e.actor_label ? ` · ${e.actor_label}` : ''}${e.round && e.round !== round ? ` (round ${e.round})` : ''}`,
      at: e.created_at, note: e.note ? `${e.via === 'email' ? 'By email link · ' : ''}“${e.note}”` : (e.via === 'email' ? 'By email link' : null),
      by: e.actor_name, by_role: e.actor_role || null
    });
    updates += 1;
  }

  return {
    stages,
    counts: { reached: stages.filter((st) => st.state === 'done').length, of: stages.length, updates }
  };
}

function shape(ma) {
  return {
    ...ma,
    number: mktgNo(ma.ma_number),
    liquidation_number: liqNo(ma.ma_number),
    activity_types: json(ma.activity_types, []),
    particulars: json(ma.particulars, []),
    roi_items: json(ma.roi_items, []),
    advance_lines: json(ma.advance_lines, []),
    target_customers: json(ma.target_customers, []),
    actual_results: undefined // Dec 4, 2026: only through romiFor(), filtered by role
  };
}

// ─── ROMI (Dec 4, 2026, services/romi.js does the arithmetic) ───────────────

const PRODUCT_COLS = 'id, name, sku, unit_price, unit_cost, unit_cost_synced_at, last_synced_at, tax_percentage';
const SNAPSHOT_KEYS = ['list_price', 'vat_pct', 'unit_cost', 'cost_source', 'cost_as_of', 'snapshot_at'];

async function productsById(ids) {
  const list = [...new Set(ids.filter((x) => Number.isInteger(x) && x > 0))];
  if (!list.length) return new Map();
  const rows = await db.prepare(`SELECT ${PRODUCT_COLS} FROM products WHERE id = ANY(?)`).all([list]);
  return new Map(rows.map((p) => [p.id, p]));
}

/** The product's figures as of now, for a snapshot. A missing cost or VAT stays null (never 0). */
function snapshotOf(p) {
  return {
    list_price: p.unit_price ?? null,
    vat_pct: p.tax_percentage ?? null,
    unit_cost: p.unit_cost ?? null,
    cost_source: p.unit_cost != null ? 'Zoho item cost (purchase rate)' : null,
    cost_as_of: p.unit_cost != null ? (p.unit_cost_synced_at || p.last_synced_at || null) : null,
    snapshot_at: nowIso()
  };
}

/**
 * The ROI rows with their figures: each row's own snapshot where it has one; otherwise today's product
 * data (marked "not frozen") so a cost that arrives later fills the ROMI in. `freeze` writes those in.
 */
async function withFigures(items) {
  const byId = await productsById(items.map((it) => Number(it.product_id)));
  return items.map((it) => {
    const p = byId.get(Number(it.product_id));
    if (!p) return it;
    const now = snapshotOf(p);
    const out = { ...it };
    if (out.vat_pct == null && now.vat_pct != null) out.vat_pct = now.vat_pct;
    if (out.unit_cost == null && now.unit_cost != null) {
      out.unit_cost = now.unit_cost;
      out.cost_source = `${now.cost_source}, current (not frozen yet)`;
      out.cost_as_of = now.cost_as_of;
      out._unfrozen = true;
    }
    return out;
  });
}

/** Who may see what (constants COST_ROLES): full, approver or basic. */
async function romiLevel(user, ma) {
  if (C.COST_ROLES.includes(role(user))) return 'full';
  const who = await approverIdentity(user);
  const isApprover = await db.prepare(
    `SELECT 1 FROM ma_approval_steps s WHERE s.ma_id = ? AND ${STEP_FOR} LIMIT 1`
  ).get(ma.id, who.ids, who.emails);
  return isApprover ? 'approver' : 'basic';
}

/** The ROI rows a viewer may see: no cost snapshot unless they may see cost. */
function roiItemsFor(items, level) {
  if (level === 'full') return items;
  return items.map((it) => {
    const out = { ...it };
    for (const k of SNAPSHOT_KEYS) delete out[k];
    return out;
  });
}

/** Projected and actual ROMI of an MA, cut to what `level` may see. */
async function romiFor(ma, liq, level) {
  const items = await withFigures(json(ma.roi_items, []));
  const projected = romi.projected({ items, fund: ma.total_requested, returnsPct: ma.roi_returns_pct ?? 0 });
  const recorded = json(ma.actual_results, null);
  // A reimbursement has no liquidation: what was spent is what Finance paid back.
  const spent = noLiquidation(ma)
    ? (ma.advance_posted_at ? ma.advance_amount : null)
    : (liq && liq.status !== 'returned' ? liq.amount_spent : null);
  let actual = null;
  if (recorded || spent != null) {
    actual = romi.actual({ lines: recorded ? recorded.lines : [], spent });
    actual.recorded_by = recorded ? recorded.recorded_by_name : null;
    actual.recorded_at = recorded ? recorded.recorded_at : null;
    actual.note = recorded ? recorded.note : null;
  }
  // Dec 5, 2026: the planning target (fund × 10, and per target attendee), seen by everyone.
  projected.target = romi.target({ fund: ma.total_requested, attendees: ma.target_attendees, multiplier: C.ROI_TARGET_MULTIPLIER });
  return {
    projected: romi.forViewer(projected, level),
    actual: actual && level !== 'basic' ? romi.forViewer(actual, level) : null,
    // Finance's defaults for recording the actual sales: the product rows with their frozen cost.
    actual_defaults: level === 'full' ? items.map((it) => ({ product: it.product, product_id: it.product_id || null, sku: it.sku || null, unit_cost: it.unit_cost ?? null })) : undefined
  };
}

/** Live preview for the form: the same arithmetic on what is typed, with today's product data. */
async function romiPreview(user, body) {
  const b = body || {};
  const rows = Array.isArray(b.roi_items) ? b.roi_items.slice(0, 20) : [];
  const parts = Array.isArray(b.particulars) ? b.particulars.slice(0, 50) : [];
  let fund = b.total_requested;
  if (parts.some((p) => p && (p.qty || p.price))) {
    // Σ qty × price, exactly (romi.projected only takes the total, so add it up here the same way).
    fund = parts.reduce((t, p) => {
      const q = romi._dec(p && p.qty); const pr = romi._dec(p && p.price);
      return q !== null && pr !== null ? t + (q * pr) / 1000000n : t;
    }, 0n);
    fund = romi._fmt(fund);
  }
  const items = await withFigures(rows.map((r) => ({
    product: str(r && r.product, 200), product_id: Number(r && r.product_id) || null, price: r && r.price, qty: r && r.qty,
    discount_pct: r && r.discount_pct
  })).filter((r) => r.product || r.price || r.qty));
  const level = C.COST_ROLES.includes(role(user)) ? 'full' : 'basic';
  const out = romi.projected({ items, fund, returnsPct: b.roi_returns_pct || 0 });
  out.target = romi.target({ fund, attendees: b.target_attendees, multiplier: C.ROI_TARGET_MULTIPLIER });
  return romi.forViewer(out, level);
}

const pct100 = (v, label) => {
  if (v === '' || v === undefined || v === null) return 0;
  const d = romi._dec(v);
  if (d === null || d < 0n || d > 100000000n) fail(400, 'VALIDATION_ERROR', `${label} must be between 0 and 100.`);
  return Number(romi._fmt(d));
};
const decimalOrNull = (v, label) => {
  if (v === '' || v === undefined || v === null) return null;
  const d = romi._dec(v);
  if (d === null || d < 0n) fail(400, 'VALIDATION_ERROR', `${label} must be a number, 0 or more.`);
  return v;
};

/**
 * Finance records the actual sales attributable to the activity, once the liquidation is filed:
 * per product the quantity sold, the net revenue (VAT out, after discounts and returns) and the unit
 * cost (the frozen cost by default). Recording again replaces it; each time is in the history.
 */
async function recordActuals(user, id, body) {
  if (!FINANCE.includes(role(user))) fail(403, 'FORBIDDEN', 'Finance only.');
  const ma = await loadMa(id);
  if (!['liquidation_submitted', 'closed', 'awaiting_receipt'].includes(ma.status)) {
    fail(409, 'NOT_NOW', 'Actual sales are recorded once the liquidation is filed.');
  }
  const b = body || {};
  const rows = Array.isArray(b.lines) ? b.lines : [];
  if (!rows.length || rows.length > 20) fail(400, 'VALIDATION_ERROR', 'Enter the actual sales for each product (up to 20).');
  const lines = rows.map((l, i) => {
    const product = str(l && l.product, 200);
    if (!product) fail(400, 'VALIDATION_ERROR', `Row ${i + 1}: the product is required.`);
    return {
      product, product_id: Number(l.product_id) || null, sku: str(l.sku, 100) || null,
      qty: decimalOrNull(l.qty, `Row ${i + 1}: quantity sold`),
      net_revenue: decimalOrNull(l.net_revenue, `Row ${i + 1}: net revenue`),
      unit_cost: decimalOrNull(l.unit_cost, `Row ${i + 1}: unit cost`),
      cost_source: str(l.cost_source, 200) || null
    };
  });
  const record = { lines, note: str(b.note, 1000) || null, recorded_by: user.id, recorded_by_name: user.name || null, recorded_at: nowIso() };
  await db.prepare('UPDATE ma_requests SET actual_results = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(record), nowIso(), ma.id);
  // The history says that it was recorded, not the figures (they are confidential).
  await logEvent(ma.id, 'actuals_recorded', { actor: actorOf(user), label: 'Finance', note: record.note });
  return detail(user, ma.id);
}

const LIST_COLS = `
  m.id, m.ma_number, m.status, m.title, m.department, m.total_requested, m.start_date, m.end_date, m.created_at,
  m.advance_journal_number, m.advance_amount, m.requester_id, u.name AS requester_name,
  l.status AS liquidation_status, l.journal_number AS liquidation_journal_number,
  (SELECT s.label || ': ' || COALESCE(s.approver_name, '') FROM ma_approval_steps s
     WHERE s.ma_id = m.id AND s.status = 'pending' ORDER BY s.step_order LIMIT 1) AS waiting_on`;

const WAITING_ON_ME = `EXISTS (SELECT 1 FROM ma_approval_steps s WHERE s.ma_id = m.id AND s.status = 'pending'
  AND (s.approver_user_id = ANY(?) OR lower(s.approver_email) = ANY(?)))`;

/** How many Marketing Activities wait on this user's decision now (the menu's badge). */
/**
 * Dec 4, 2026: a fingerprint of everything Marketing Activities shows (requests, approval decisions,
 * history, files). Screens poll it every few seconds and reload only when it changes, so a decision or
 * a posting by someone else appears without a refresh. It is a hash: it says nothing about the data.
 */
async function liveStamp() {
  const r = await db.prepare(
    `SELECT (SELECT COALESCE(MAX(updated_at), '') FROM ma_requests) AS a,
            (SELECT COUNT(*) FROM ma_requests) AS b,
            (SELECT COALESCE(MAX(id), 0) FROM ma_events) AS c,
            (SELECT COALESCE(MAX(decided_at), '') FROM ma_approval_steps) AS d,
            (SELECT COUNT(*) FROM ma_files) AS e,
            (SELECT COALESCE(MAX(id), 0) FROM ma_files) AS f`
  ).get();
  const raw = [r.a, r.b, r.c, r.d, r.e, r.f].join('|');
  return { stamp: crypto.createHash('sha1').update(raw).digest('hex').slice(0, 16) };
}

async function waitingCount(user) {
  const r = await db.prepare(
    `SELECT COUNT(*) AS n FROM ma_requests m WHERE m.status = 'pending_approval' AND ${WAITING_ON_ME}`
  ).get(...(await whoParams(user)));
  return { count: Number(r ? r.n : 0) };
}

/** [ids, emails] of approverIdentity, as query parameters. */
async function whoParams(user) {
  const who = await approverIdentity(user);
  return [who.ids, who.emails];
}

async function list(user, { scope = 'mine', status } = {}) {
  const r = role(user);
  const where = [];
  const params = [];
  if (scope === 'mine') { where.push('m.requester_id = ?'); params.push(user.id); }
  else if (scope === 'approvals') {
    where.push(`EXISTS (SELECT 1 FROM ma_approval_steps s WHERE s.ma_id = m.id AND ${STEP_FOR})`);
    params.push(...(await whoParams(user)));
  } else if (scope === 'waiting') {
    // Dec 3, 2026: what waits on me now (the on-screen side of the approval email).
    where.push(`m.status = 'pending_approval' AND ${WAITING_ON_ME}`);
    params.push(...(await whoParams(user)));
  } else if (scope === 'finance') {
    if (!FINANCE.includes(r) && r !== 'management') fail(403, 'FORBIDDEN', 'Finance only.');
    if (!status) where.push("m.status IN ('for_finance', 'liquidation_submitted')");
  } else if (scope === 'all') {
    // Dec 4, 2026: everyone opens on "All". Finance / Admin / Management see every MA; anyone else sees
    // everything they may open: what they filed plus what they are (or were) an approver on.
    if (!SEE_ALL.includes(r)) {
      where.push(`(m.requester_id = ? OR EXISTS (SELECT 1 FROM ma_approval_steps s WHERE s.ma_id = m.id AND ${STEP_FOR}))`);
      params.push(user.id, ...(await whoParams(user)));
    }
  } else fail(400, 'VALIDATION_ERROR', 'Unknown list.');
  if (status) {
    const wanted = String(status).split(',').map((s) => s.trim()).filter(Boolean);
    where.push(`m.status IN (${wanted.map(() => '?').join(',')})`);
    params.push(...wanted);
  }
  const rows = await db.prepare(
    `SELECT ${LIST_COLS} FROM ma_requests m JOIN users u ON u.id = m.requester_id
       LEFT JOIN ma_liquidations l ON l.ma_id = m.id
      ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY m.id DESC LIMIT 500`
  ).all(...params);
  const today = manilaDate();
  return rows.map((m) => ({
    ...m,
    number: mktgNo(m.ma_number),
    liquidation_number: liqNo(m.ma_number),
    liquidation_due: m.status === 'advance_posted' && m.end_date <= today
  }));
}

// ─── The requester's team (for "Personnel included") ───────────────────────

const ROLE_LABEL = { medrep: 'MedRep', team_lead: 'Team Lead', management: 'Management', admin: 'Admin', finance: 'Finance', dispatch: 'Operation' };

/**
 * Dec 4, 2026: who can be picked as "Personnel included": the requester's team, from the head down.
 *   - Team Lead links: my Team Lead, everyone under that Team Lead, and everyone under me;
 *   - the sales structure (Admin → Sales structure): every channel I am in (as head, manager or
 *     territory holder) gives its head, its managers and the people holding its territories.
 * Names without an account (a manager in the sheet with no login) are included too.
 */
async function teamOptions(user) {
  const me = await db.prepare('SELECT id, name, team_lead_id FROM users WHERE id = ?').get(user.id);
  const people = new Map();
  const add = (name, roleLabel, sortRank) => {
    const n = String(name || '').trim();
    if (!n || lower(n) === lower(me && me.name)) return;
    const k = lower(n);
    const cur = people.get(k);
    if (!cur || sortRank < cur.rank) people.set(k, { name: n, role: roleLabel || null, rank: sortRank });
  };
  const rank = (r) => ({ management: 0, team_lead: 1, medrep: 2 }[r] ?? 3);

  const lead = me && me.team_lead_id;
  const linked = await db.prepare(
    `SELECT id, name, role FROM users
      WHERE is_active = 1 AND (id = ? OR team_lead_id = ? OR team_lead_id = ?)`
  ).all(lead || 0, lead || 0, user.id);
  for (const u of linked) add(u.name, ROLE_LABEL[u.role] || u.role, rank(u.role));

  try {
    const structure = await require('./salesStructureService').getStructure();
    for (const head of structure.heads || []) {
      for (const ch of head.channels || []) {
        const accounts = ch.managers.flatMap((m) => m.territories.flatMap((t) => t.accounts));
        const mine = head.head_user_id === user.id
          || ch.managers.some((m) => m.user && m.user.id === user.id)
          || accounts.some((a) => a.id === user.id);
        if (!mine) continue;
        add(head.user ? head.user.name : head.name, 'Head', 0);
        for (const m of ch.managers) add(m.user ? m.user.name : m.name, m.acts_as_head ? 'Head' : 'Team Lead', m.acts_as_head ? 0 : 1);
        for (const a of accounts) add(a.name, ROLE_LABEL[a.role] || a.role, rank(a.role));
      }
    }
  } catch (err) {
    console.warn(`[MA] Could not read the sales structure for the team list: ${err.message}`);
  }
  return {
    in_charge: me ? me.name : null,
    people: [...people.values()].sort((a, b) => a.rank - b.rank || a.name.localeCompare(b.name)).map(({ name, role: r }) => ({ name, role: r }))
  };
}

// ─── Approval routes (Admin) ────────────────────────────────────────────────

async function getRoutes() {
  const rows = await db.prepare('SELECT department, step_order, label, kind, approver_name, approver_email, applies_to FROM ma_route_steps ORDER BY department, step_order').all();
  const routes = {};
  for (const r of rows) {
    (routes[r.department] = routes[r.department] || []).push({ ...r, applies_to: r.applies_to ? r.applies_to.split(',') : [] });
  }
  const f = await journalFields();
  // Dec 4, 2026: the team structure, for the department → sub-division match and the Head step.
  const chans = await chain.channels();
  // Dec 6, 2026: the org tree for the mapping settings: divisions, their teams, each team's Department.
  const teamDept = await chain.teamDepartments();
  const teams = chans.map((c) => ({
    id: c.id, key: `team:${c.id}`, label: c.team, channel: c.label, division: c.division,
    head_name: c.head ? c.head.name : c.head_name, head_has_account: Boolean(c.head),
    department: teamDept.get(c.id) || null
  }));
  const divisions = [...new Set(teams.map((t) => t.division))].map((d) => ({ key: `div:${d}`, code: d, name: chain.DIVISION_NAME[d] || d }));
  return {
    routes, departments: f.departments, default_key: C.DEFAULT_ROUTE, teams, divisions,
    sub_divisions: chans.map((c) => ({ id: c.id, label: c.label, head_name: c.head ? c.head.name : c.head_name, head_has_account: Boolean(c.head) })),
    department_map: await chain.departmentMap(f.departments, chans)
  };
}

/** Dec 6, 2026: Admin sets (or clears) a team's locked Department. */
async function setTeamDepartment(user, channelId, department) {
  const id = Number(channelId);
  if (!Number.isInteger(id) || !(await db.prepare('SELECT id FROM sales_channels WHERE id = ?').get(id))) {
    fail(400, 'VALIDATION_ERROR', 'That team is not in User Management.');
  }
  if (department === null || department === '' || department === undefined) {
    await db.prepare('DELETE FROM ma_team_departments WHERE channel_id = ?').run(id);
  } else {
    const f = await journalFields();
    const dept = str(department, 100);
    if (!f.departments.includes(dept)) fail(400, 'VALIDATION_ERROR', 'Choose a department from the Zoho list.');
    await db.prepare(
      `INSERT INTO ma_team_departments (channel_id, department, updated_by, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT (channel_id) DO UPDATE SET department = EXCLUDED.department, updated_by = EXCLUDED.updated_by, updated_at = EXCLUDED.updated_at`
    ).run(id, dept, user.id, nowIso());
  }
  return getRoutes();
}

/** Admin: which sub-division a department belongs to ('auto' = match by name, null = none). */
async function setDepartmentMap(user, department, channelId) {
  const f = await journalFields();
  const dept = str(department, 100);
  if (!f.departments.includes(dept)) fail(400, 'VALIDATION_ERROR', 'Choose a department from the list.');
  const problem = await chain.setDepartmentChannel(dept, channelId === undefined ? 'auto' : channelId, user.id);
  if (problem && problem.error) fail(400, 'VALIDATION_ERROR', problem.error);
  return getRoutes();
}

/** Admin: who would approve a request from this person for this department, with the reasons. */
async function previewRoute(department, userId) {
  const f = await journalFields();
  const u = await db.prepare('SELECT id, name, email, role FROM users WHERE id = ?').get(Number(userId));
  if (!u) fail(404, 'NOT_FOUND', 'That person was not found.');
  // Dec 6, 2026: a department only when a real one is asked for; else the person's team's, else the first.
  const asked = department && f.departments.includes(department) ? department : null;
  const dept = await lockedDepartment(u, asked || (await chain.suggestedDepartment(u.id, f.departments)) || f.departments[0]);
  const chans = await chain.channels();
  const place = await chain.placement(u.id, chans);
  let steps = [];
  let problem = null;
  try { steps = await buildSteps(u, dept); } catch (err) {
    if (err instanceof MaError) problem = err.message; else throw err;
  }
  return {
    requester: { id: u.id, name: u.name, role: u.role },
    department: dept,
    placed_in: place ? { sub_division: place.channel.label, as: place.as } : null,
    level: chain.levelOf(u, place),
    route_key: steps.route_key || null,
    steps: steps.map((s) => ({ label: s.label, name: s.name, email: s.email, skip: s.skip, source: s.source || null })),
    problem
  };
}

/** Admin: people to preview with (active accounts that can file). */
async function routePeople() {
  return db.prepare(
    "SELECT id, name, role FROM users WHERE is_active = 1 AND role IN ('medrep', 'team_lead', 'management', 'admin') ORDER BY name"
  ).all();
}

async function setRoute(user, department, steps) {
  const dept = str(department, 100);
  if (!dept) fail(400, 'VALIDATION_ERROR', 'Department is required.');
  if (!Array.isArray(steps)) fail(400, 'VALIDATION_ERROR', 'Steps must be a list.');
  // Dec 6, 2026: steps for a team ('team:<id>') or a division ('div:<code>'); none = use the level above.
  const team = dept.match(/^team:(\d+)$/);
  if (team && !(await db.prepare('SELECT id FROM sales_channels WHERE id = ?').get(Number(team[1])))) {
    fail(400, 'VALIDATION_ERROR', 'That team is not in User Management.');
  }
  if (dept === C.DEFAULT_ROUTE && !steps.length) fail(400, 'VALIDATION_ERROR', 'All teams needs at least one approval step.');
  if (steps.length > 8) fail(400, 'VALIDATION_ERROR', 'At most 8 approval steps.');
  const clean = steps.map((s, i) => {
    const kind = ['team_lead', 'head', 'division_approver'].includes(s.kind) ? s.kind : 'fixed';
    const label = str(s.label, 80) || (kind === 'team_lead' ? 'DSM / Team Lead' : kind === 'head' ? 'Head'
      : kind === 'division_approver' ? 'Division approver' : `Approver ${i + 1}`);
    // Who the step is for; all four (or none) = everyone, stored as NULL.
    const levels = Array.isArray(s.applies_to) ? [...new Set(s.applies_to.filter((l) => chain.LEVELS.includes(l)))] : [];
    if (Array.isArray(s.applies_to) && s.applies_to.length && !levels.length) fail(400, 'VALIDATION_ERROR', `Step ${i + 1}: choose who it is for.`);
    const appliesTo = levels.length && levels.length < chain.LEVELS.length ? chain.LEVELS.filter((l) => levels.includes(l)).join(',') : null;
    const name = kind === 'fixed' ? str(s.approver_name, 120) : null;
    const email = kind === 'fixed' ? lower(s.approver_email) : null;
    if (kind === 'fixed' && !name) fail(400, 'VALIDATION_ERROR', `Step ${i + 1}: the approver's name is required.`);
    if (kind === 'fixed' && !emailOk(email)) fail(400, 'VALIDATION_ERROR', `Step ${i + 1}: "${s.approver_email || ''}" is not a valid email.`);
    return { order: i + 1, label, kind, name, email, appliesTo };
  });
  await db.transaction(async () => {
    await db.prepare('DELETE FROM ma_route_steps WHERE department = ?').run(dept);
    const ins = db.prepare(
      'INSERT INTO ma_route_steps (department, step_order, label, kind, approver_name, approver_email, applies_to, updated_by, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
    );
    for (const s of clean) await ins.run(dept, s.order, s.label, s.kind, s.name, s.email, s.appliesTo, user.id, nowIso());
  })();
  return getRoutes();
}

/** The concrete steps for this requester and department: who, and which are skipped and why. */
/**
 * Dec 6, 2026: which approval steps a requester's MKTG uses, by the org tree: their team's own,
 * else their division's, else the department's own (the older per-department setup), else All teams.
 * Returns { key, steps }.
 */
async function routeFor(place, department) {
  const keys = [];
  if (place) keys.push(`team:${place.channel.id}`, `div:${place.channel.division}`);
  keys.push(department, C.DEFAULT_ROUTE);
  for (const key of keys) {
    const steps = await db.prepare('SELECT * FROM ma_route_steps WHERE department = ? ORDER BY step_order').all(key);
    if (steps.length) return { key, steps };
  }
  return { key: null, steps: [] };
}

/**
 * Dec 6, 2026: the Department an MKTG is filed under. A team with a Department set in Admin's mapping
 * settings files under it, whatever was picked (the form shows it locked); Admin may file under another.
 */
async function lockedDepartment(requester, picked) {
  if (role(requester) === 'admin') return picked;
  let locked = null;
  try { locked = await chain.lockedDepartmentFor(requester.id); } catch (err) {
    console.warn(`[MA] Could not read the team's department, using the one picked: ${err.message}`);
  }
  return locked ? locked.department : picked;
}

async function buildSteps(requester, department) {
  const seen = new Set([lower(requester.email)]);
  const out = [];
  // Dec 4, 2026: Team Lead and Head come from the team structure (services/maApprovalChain.js).
  let chans = null;
  let place;
  const structure = async () => {
    if (chans === null) {
      try { chans = await chain.channels(); place = await chain.placement(requester.id, chans); } catch (err) {
        console.warn(`[MA] Team structure unreadable, auto steps fall back: ${err.message}`);
        chans = []; place = null;
      }
    }
  };
  // Dec 4, 2026: a step limited to some requesters is left out for the others.
  await structure();
  const level = chain.levelOf(requester, place);
  const picked = await routeFor(place, department);
  const route = picked.steps;
  if (!route.length) {
    fail(400, 'NO_ROUTE', `No approvers are set for ${department}. Ask Admin to set them up under Marketing approvers.`);
  }
  for (const r of route) {
    if (r.applies_to && !r.applies_to.split(',').includes(level)) continue;
    let name = r.approver_name;
    let email = r.approver_email;
    let skip = null;
    let source = null;
    if (r.kind === 'team_lead') {
      await structure();
      const tl = await chain.teamLeadFor(requester, place);
      if (tl) { name = tl.name; email = tl.email; source = tl.source; } else skip = 'The requester has no Team Lead in Getmeds.';
    } else if (r.kind === 'head') {
      await structure();
      const h = await chain.headFor(requester, department, place, chans);
      if (h.missing) skip = h.missing; else { name = h.name; email = h.email; source = h.source; }
    } else if (r.kind === 'division_approver') {
      const a = await chain.divisionApproverFor(requester, department, place, chans);
      if (a.missing) skip = a.missing; else { name = a.name; email = a.email; source = a.source; }
    }
    if (!skip && lower(email) === lower(requester.email)) skip = "The requester's own step.";
    else if (!skip && seen.has(lower(email))) skip = 'Same approver as an earlier step.';
    if (!skip) seen.add(lower(email));
    const user = email ? await db.prepare('SELECT id FROM users WHERE lower(email) = ? AND is_active = 1').get(lower(email)) : null;
    out.push({ label: r.label, name: name || null, email: email ? lower(email) : null, user_id: user ? user.id : null, skip, source });
  }
  if (!out.length) {
    fail(400, 'NO_ROUTE', `No approval step is set for a ${LEVEL_LABEL[level] || level}'s request in ${department}. Ask Admin to check Marketing approvers.`);
  }
  out.level = level;
  out.route_key = picked.key;
  return out;
}
const LEVEL_LABEL = { salesperson: 'MedRep', team_lead: 'Team Lead', head: 'Head', other: 'staff' };

// ─── Filing ─────────────────────────────────────────────────────────────────

function parseRows(v, max, mapRow, what) {
  if (v === undefined || v === null || v === '') return [];
  if (!Array.isArray(v)) fail(400, 'VALIDATION_ERROR', `${what} must be a list.`);
  if (v.length > max) fail(400, 'VALIDATION_ERROR', `${what}: at most ${max} rows.`);
  return v.map(mapRow).filter(Boolean);
}

/**
 * Dec 5, 2026: the tagged target clients from Customers. Dec 7, 2026: each with the amount and the
 * commitment date the requester commits it to, adding up to the expected return
 * (services/maClientTargets.js).
 */
async function parseTargets(v, ctx) {
  try {
    return await targetsSvc.parse(v, ctx);
  } catch (err) {
    if (err instanceof targetsSvc.TargetError) fail(err.status, err.code, err.message);
    throw err;
  }
}

async function validateForm(body) {
  const b = body || {};
  const opts = await journalFields();
  const department = str(b.department, 100);
  if (!opts.departments.includes(department)) fail(400, 'VALIDATION_ERROR', 'Choose a department from the list.');
  const types = Array.isArray(b.activity_types) ? b.activity_types.map((t) => str(t, 100)).filter(Boolean) : [];
  if (!types.length) fail(400, 'VALIDATION_ERROR', 'Choose at least one type of activity.');
  if (types.length > 20) fail(400, 'VALIDATION_ERROR', 'Too many activity types.');
  // Dec 9, 2026: "Target client / group" is no longer typed on the form: the tagged clients are the
  // target clients, and it is filled in from their names below. Typed text is still taken (older
  // screens, the API); one of the two is required.
  const required = { title: 150, purpose: 2000, target_location: 300 };
  const out = { department, activity_types: types };
  for (const [k, max] of Object.entries(required)) {
    out[k] = str(b[k], max);
    if (!out[k]) fail(400, 'VALIDATION_ERROR', `${k.replace(/_/g, ' ')} is required.`);
  }
  out.target_client = str(b.target_client, 300);
  out.description = str(b.description);
  if (!out.description) fail(400, 'VALIDATION_ERROR', 'Description of the Marketing Activity is required.');
  if (out.description.length > C.NOTES_MAX) {
    fail(400, 'VALIDATION_ERROR', `The description is ${out.description.length} characters; Zoho's journal Notes holds ${C.NOTES_MAX}. Please shorten it.`);
  }
  for (const k of ['start_date', 'end_date']) if (!isYmd(b[k])) fail(400, 'VALIDATION_ERROR', `${k.replace('_', ' ')} must be a date.`);
  if (b.end_date < b.start_date) fail(400, 'VALIDATION_ERROR', 'The end date is before the start date.');
  out.start_date = b.start_date;
  out.end_date = b.end_date;
  out.date_needed = b.date_needed ? (isYmd(b.date_needed) ? b.date_needed : fail(400, 'VALIDATION_ERROR', 'Date needed must be a date.')) : null;
  const att = Number(b.target_attendees);
  if (!Number.isInteger(att) || att < 0 || att > 1000000) fail(400, 'VALIDATION_ERROR', 'Target number of attendees must be a whole number.');
  out.target_attendees = att;
  out.area = str(b.area, 200) || null;
  out.personnel_in_charge = str(b.personnel_in_charge, 300) || null;
  // Dec 4, 2026: picked as chips on the form (a list of names); stored as one "A, B, C" line as before.
  const included = Array.isArray(b.personnel_included)
    ? [...new Set(b.personnel_included.map((n) => str(n, 120)).filter(Boolean))].join(', ')
    : b.personnel_included;
  out.personnel_included = str(included, 1000) || null;
  // Dec 4, 2026: what the fund is for, and the bank details as three fields.
  out.request_type = b.request_type === undefined || b.request_type === null || b.request_type === '' ? 'cash_advance' : String(b.request_type);
  if (!C.REQUEST_TYPES[out.request_type]) fail(400, 'VALIDATION_ERROR', 'Choose what the fund is for: cash advance, reimbursement or sponsorship.');
  out.bank_account_name = str(b.bank_account_name, 150) || null;
  out.bank_name = str(b.bank_name, 100) || null;
  out.bank_account_number = str(b.bank_account_number, 40) || null;
  if (out.bank_account_number) {
    const digits = out.bank_account_number.replace(/[\s-]/g, '');
    if (!/^[0-9]{6,20}$/.test(digits)) fail(400, 'VALIDATION_ERROR', 'The bank account number should be 6 to 20 digits (spaces and dashes are fine).');
  }
  // A sponsorship may leave the bank blank (released like a cash advance); if any of it is filled in,
  // Finance pays the sponsored party directly, so all three are needed.
  const anyBank = Boolean(out.bank_account_name || out.bank_account_number || out.bank_name);
  if (C.BANK_REQUIRED_FOR.includes(out.request_type) || (out.request_type === 'sponsorship' && anyBank)) {
    const who = out.request_type === 'reimbursement' ? 'reimbursement' : 'sponsorship';
    if (!out.bank_account_name) fail(400, 'VALIDATION_ERROR', `The account name is required for a ${who}.`);
    if (!out.bank_account_number) fail(400, 'VALIDATION_ERROR', `The bank account number is required for a ${who}.`);
    if (!out.bank_name) fail(400, 'VALIDATION_ERROR', `The bank name is required for a ${who}.`);
  }
  // One line for older screens and the printout; older MKTGs only ever had this.
  out.bank_details = [out.bank_account_name, out.bank_name, out.bank_account_number].filter(Boolean).join(' · ')
    || str(b.bank_details, 1000) || null;
  out.roi_remarks = str(b.roi_remarks, 2000);
  if (!out.roi_remarks) fail(400, 'VALIDATION_ERROR', 'Expected Return on Investment remarks are required.');

  const particulars = parseRows(b.particulars, 50, (p, i) => {
    const description = str(p && p.description, 300);
    const qty = Number(p && p.qty);
    const price = Number(p && p.price);
    if (!description && !qty && !price) return null; // a blank row
    if (!description) fail(400, 'VALIDATION_ERROR', `Particulars row ${i + 1}: the item description is required.`);
    if (!(qty > 0)) fail(400, 'VALIDATION_ERROR', `Particulars row ${i + 1}: quantity must be more than 0.`);
    if (!(price >= 0)) fail(400, 'VALIDATION_ERROR', `Particulars row ${i + 1}: price cannot be negative.`);
    return { description, qty, price: round2(price) };
  }, 'Particulars');
  const roi = parseRows(b.roi_items, 20, (p, i) => {
    const product = str(p && p.product, 200);
    const price = p && p.price !== '' && p.price !== undefined && p.price !== null ? Number(p.price) : null;
    const qty = p && p.qty !== '' && p.qty !== undefined && p.qty !== null ? Number(p.qty) : null;
    if (!product && price === null && qty === null) return null;
    if (!product) fail(400, 'VALIDATION_ERROR', `Return on investment row ${i + 1}: the product is required.`);
    if (price !== null && !(price >= 0)) fail(400, 'VALIDATION_ERROR', `Return on investment row ${i + 1}: price cannot be negative.`);
    if (qty !== null && !(qty >= 0)) fail(400, 'VALIDATION_ERROR', `Return on investment row ${i + 1}: quantity cannot be negative.`);
    // Dec 4, 2026: ROMI. The product picked from the list (for its cost and VAT) and any discount.
    const productId = p && p.product_id ? Number(p.product_id) : null;
    if (productId !== null && !(Number.isInteger(productId) && productId > 0)) fail(400, 'VALIDATION_ERROR', `Return on investment row ${i + 1}: choose the product from the list.`);
    const discount = pct100(p && p.discount_pct, `Return on investment row ${i + 1}: discount`);
    return { product, product_id: productId, sku: str(p && p.sku, 100) || null, price: price === null ? null : round2(price), qty, discount_pct: discount };
  }, 'Return on investment');
  // Dec 4, 2026: products under Expected Return are optional (the ROMI then shows as incomplete).
  // Snapshot each product's list price, VAT and cost as of filing (kept with the MKTG for the record).
  const byId = await productsById(roi.map((r) => r.product_id));
  for (const [i, r] of roi.entries()) {
    if (r.product_id === null) continue;
    const prod = byId.get(r.product_id);
    if (!prod) fail(400, 'VALIDATION_ERROR', `Return on investment row ${i + 1}: that product is not in the product list.`);
    Object.assign(r, { product: prod.name, sku: prod.sku }, snapshotOf(prod));
  }
  out.roi_returns_pct = pct100(b.roi_returns_pct, 'Expected returns');

  // The total is the particulars' sum when there are particulars; otherwise the amount typed in.
  const total = particulars.length
    ? round2(particulars.reduce((s, p) => s + p.qty * p.price, 0))
    : round2(b.total_requested);
  if (!(total > 0)) fail(400, 'VALIDATION_ERROR', 'The total fund requested must be more than ₱0.');
  out.particulars = particulars;
  out.roi_items = roi;
  out.total_requested = total;
  out.target_customers = await parseTargets(b.target_customers, { fund: total, start_date: out.start_date, end_date: out.end_date, department: out.department });
  if (out.target_customers.length) {
    const names = out.target_customers.map((t) => t.name).join(', ');
    out.target_client = names.length > 300 ? `${names.slice(0, 297)}…` : names;
  }
  if (!out.target_client) fail(400, 'VALIDATION_ERROR', 'Tag at least one target client.');
  return out;
}

/** Make the step at `stepId` the current one: a fresh one-time link. Returns the token (emailed after commit). */
async function activateStep(stepId) {
  const token = crypto.randomBytes(32).toString('base64url');
  const expires = new Date(Date.now() + linkDays() * 86400000).toISOString();
  await db.prepare("UPDATE ma_approval_steps SET status = 'pending', token_hash = ?, token_expires_at = ?, sent_at = ? WHERE id = ?")
    .run(hashToken(token), expires, nowIso(), stepId);
  return token;
}

/**
 * Move to the next waiting step, or to Finance when none is left. Runs inside the caller's
 * transaction; the emails go out after it commits.
 */
async function advance(maId, by = null) {
  const next = await db.prepare(
    `SELECT * FROM ma_approval_steps WHERE ma_id = ? AND status = 'waiting'
        AND round = (SELECT m.round FROM ma_requests m WHERE m.id = ?) ORDER BY step_order LIMIT 1`
  ).get(maId, maId);
  if (next) {
    const token = await activateStep(next.id);
    db.afterCommit(async () => {
      const ma = await loadMa(maId);
      const step = await db.prepare('SELECT * FROM ma_approval_steps WHERE id = ?').get(next.id);
      await emailApprover(ma, step, token).catch((err) => console.error(`[MA] Approval email failed: ${err.message}`));
      await tellApprover(ma, step);
    });
    return 'pending_approval';
  }
  await db.prepare("UPDATE ma_requests SET status = 'for_finance', updated_at = ? WHERE id = ?").run(nowIso(), maId);
  db.afterCommit(async () => {
    const ma = await loadMa(maId);
    await tellRequester(ma, `${mktgNo(ma.ma_number)} is fully approved`,
      `${mktgNo(ma.ma_number)} (${ma.title}) is fully approved${by ? ` (last: ${by})` : ''} and is now with Finance for release of ${peso(ma.total_requested)}.`);
    await tellFinance(ma, `To release: ${mktgNo(ma.ma_number)} · ${peso(ma.total_requested)}`,
      `${mktgNo(ma.ma_number)} (${ma.title}, ${ma.department}) is approved. Release ${peso(ma.total_requested)} and post the advance journal.`);
  });
  return 'for_finance';
}

/** Write one round's approval steps (skipped ones marked with why). Inside the caller's transaction. */
async function insertSteps(maId, round, steps) {
  const ins = db.prepare(
    `INSERT INTO ma_approval_steps (ma_id, round, step_order, label, approver_name, approver_email, approver_user_id, status, skip_reason)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  let order = 0;
  for (const s of steps) {
    order += 1;
    await ins.run(maId, round, order, s.label, s.name, s.email, s.user_id, s.skip ? 'skipped' : 'waiting', s.skip);
  }
}

async function create(user, body) {
  if (!FILERS.includes(role(user))) fail(403, 'FORBIDDEN', 'Your role cannot file a Marketing Activity.');
  const f = await validateForm(body);
  const requester = await db.prepare('SELECT id, name, email, role FROM users WHERE id = ?').get(user.id);
  f.personnel_in_charge = requester.name; // Dec 4, 2026: the person in charge is the requester
  f.department = await lockedDepartment(requester, f.department);
  const steps = await buildSteps(requester, f.department);

  const id = await db.transaction(async () => {
    const n = Number((await db.prepare("SELECT nextval('ma_number_seq') AS n").get()).n);
    const res = await db.prepare(
      `INSERT INTO ma_requests (ma_number, status, requester_id, department, area, date_needed, activity_types, title, purpose,
         description, personnel_in_charge, personnel_included, target_client, target_location, target_attendees, start_date,
         end_date, particulars, total_requested, roi_items, roi_remarks, bank_details, roi_returns_pct,
         request_type, bank_account_name, bank_account_number, bank_name, target_customers, created_at, updated_at)
       VALUES (?, 'pending_approval', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      n, user.id, f.department, f.area, f.date_needed, JSON.stringify(f.activity_types), f.title, f.purpose, f.description,
      f.personnel_in_charge, f.personnel_included, f.target_client, f.target_location, f.target_attendees, f.start_date,
      f.end_date, JSON.stringify(f.particulars), f.total_requested, JSON.stringify(f.roi_items), f.roi_remarks, f.bank_details,
      f.roi_returns_pct, f.request_type, f.bank_account_name, f.bank_account_number, f.bank_name,
      JSON.stringify(f.target_customers), nowIso(), nowIso()
    );
    const maId = res.lastInsertRowid;
    await insertSteps(maId, 1, steps);
    await logEvent(maId, 'submitted', { actor: { id: requester.id, name: requester.name }, label: 'Requester' });
    await advance(maId);
    db.afterCommit(async () => {
      const ma = await loadMa(maId);
      if (ma.status === 'pending_approval') {
        await tellRequester(ma, `${mktgNo(n)} submitted`, `${mktgNo(n)} (${ma.title}) was submitted and sent for approval.`);
      }
    });
    return maId;
  })();
  return detail(user, id);
}

async function withdraw(user, id, note) {
  const ma = await loadMa(id);
  if (!canActAsRequester(user, ma)) fail(403, 'FORBIDDEN', 'Only the requester can withdraw it.');
  await db.transaction(async () => {
    const r = await db.prepare(
      "UPDATE ma_requests SET status = 'withdrawn', closed_note = ?, updated_at = ? WHERE id = ? AND status IN ('pending_approval', 'returned')"
    ).run(str(note, 500) || 'Withdrawn by the requester.', nowIso(), ma.id);
    if (r.changes !== 1) fail(409, 'NOT_PENDING', 'It can only be withdrawn while it is waiting for approval or returned to you.');
    await db.prepare("UPDATE ma_approval_steps SET status = 'cancelled' WHERE ma_id = ? AND status IN ('waiting', 'pending')").run(ma.id);
    await logEvent(ma.id, 'withdrawn', { actor: actorOf(user), label: 'Requester', note: str(note, 500) || null });
  })();
  return detail(user, ma.id);
}

/**
 * Dec 4, 2026: the requester fixes a RETURNED MA and sends it again. The form is checked like a new
 * one, and approvals start again from the first step as a new round (same MKTG number); everyone
 * sees the changed version. The approvers are worked out afresh, so a changed department or Team
 * Lead is followed.
 */
async function resubmit(user, id, body) {
  const ma = await loadMa(id);
  if (!canActAsRequester(user, ma)) fail(403, 'FORBIDDEN', 'Only the requester can resubmit it.');
  if (!['returned', 'rejected'].includes(ma.status)) fail(409, 'NOT_RETURNED', 'Only a Marketing Activity returned for revision or rejected can be edited and resubmitted.');
  const wasRejected = ma.status === 'rejected';
  // Dec 11, 2026: after a rejection it goes back to whoever rejected it: the steps approved before
  // that one stay approved (carried into the new round), so the Team Lead is not asked again when the
  // Head rejected. A return for revision still starts again from the first step.
  const before = wasRejected ? await stepsOf(ma.id, ma.round) : [];
  const rejectedAt = before.find((x) => x.status === 'rejected') || null;
  const keep = rejectedAt ? before.filter((x) => x.status === 'approved' && x.step_order < rejectedAt.step_order) : [];
  const f = await validateForm(body);
  const requester = await db.prepare('SELECT id, name, email, role FROM users WHERE id = ?').get(ma.requester_id);
  f.personnel_in_charge = requester.name;
  f.department = await lockedDepartment(requester, f.department);
  const steps = await buildSteps(requester, f.department);
  const note = str((body || {}).resubmit_note, 1000) || null;

  await db.transaction(async () => {
    const r = await db.prepare(
      `UPDATE ma_requests SET status = 'pending_approval', round = round + 1, department = ?, area = ?, date_needed = ?,
              activity_types = ?, title = ?, purpose = ?, description = ?, personnel_in_charge = ?, personnel_included = ?,
              target_client = ?, target_location = ?, target_attendees = ?, start_date = ?, end_date = ?, particulars = ?,
              total_requested = ?, roi_items = ?, roi_remarks = ?, bank_details = ?, roi_returns_pct = ?,
              request_type = ?, bank_account_name = ?, bank_account_number = ?, bank_name = ?, target_customers = ?,
              return_note = NULL, closed_note = NULL, updated_at = ?
        WHERE id = ? AND status IN ('returned', 'rejected')`
    ).run(
      f.department, f.area, f.date_needed, JSON.stringify(f.activity_types), f.title, f.purpose, f.description,
      f.personnel_in_charge, f.personnel_included, f.target_client, f.target_location, f.target_attendees, f.start_date,
      f.end_date, JSON.stringify(f.particulars), f.total_requested, JSON.stringify(f.roi_items), f.roi_remarks, f.bank_details,
      f.roi_returns_pct, f.request_type, f.bank_account_name, f.bank_account_number, f.bank_name,
      JSON.stringify(f.target_customers), nowIso(), ma.id
    );
    if (r.changes !== 1) fail(409, 'NOT_RETURNED', 'It was already resubmitted or withdrawn.');
    const round = Number((await db.prepare('SELECT round FROM ma_requests WHERE id = ?').get(ma.id)).round);
    await insertSteps(ma.id, round, steps);
    // Carry the earlier approvals (matched by step name, only those before the one that rejected).
    const kept = [];
    if (keep.length) {
      const fresh = await db.prepare('SELECT id, label, step_order FROM ma_approval_steps WHERE ma_id = ? AND round = ? ORDER BY step_order').all(ma.id, round);
      const stopAt = fresh.find((x) => String(x.label).toLowerCase() === String(rejectedAt.label).toLowerCase());
      for (const k of keep) {
        const n = fresh.find((x) => String(x.label).toLowerCase() === String(k.label).toLowerCase() && (!stopAt || x.step_order < stopAt.step_order));
        if (!n) continue;
        await db.prepare(
          `UPDATE ma_approval_steps SET status = 'approved', approver_name = ?, approver_email = ?, approver_user_id = ?,
                  decided_at = ?, decided_via = ?, decision_note = ?, skip_reason = NULL
            WHERE id = ? AND status IN ('waiting', 'skipped')`
        ).run(k.approver_name, k.approver_email, k.approver_user_id, k.decided_at, k.decided_via,
          `Approved in round ${ma.round}; kept when it was resubmitted after the rejection by ${rejectedAt.label}.`, n.id);
        kept.push(`${k.label} (${k.approver_name || k.approver_email})`);
      }
    }
    const back = rejectedAt ? `${rejectedAt.label} (${rejectedAt.approver_name || rejectedAt.approver_email})` : null;
    await logEvent(ma.id, 'resubmitted', {
      actor: actorOf(user), label: 'Requester',
      note: [
        wasRejected ? `Reopened after it was rejected${back ? `; back to ${back}` : ''}${kept.length ? `. Kept: ${kept.join(', ')}` : ''}` : null,
        note
      ].filter(Boolean).join(': ') || null
    });
    await advance(ma.id);
    db.afterCommit(async () => {
      const now = await loadMa(ma.id);
      if (now.status === 'pending_approval') {
        await tellRequester(now, `${mktgNo(now.ma_number)} resubmitted`, kept.length
          ? `${mktgNo(now.ma_number)} (${now.title}) was resubmitted and goes back to ${back}; ${kept.join(', ')} already approved it.`
          : `${mktgNo(now.ma_number)} (${now.title}) was resubmitted and sent for approval again, from the first step.`);
      }
    });
  })();
  return detail(user, ma.id);
}

/**
 * Dec 4, 2026: Finance sends a fully approved MA back to the requester before releasing anything
 * (wrong amount, missing bank details …). The requester edits and resubmits; approvals start again.
 */
async function financeReturn(user, id, note) {
  if (!FINANCE.includes(role(user))) fail(403, 'FORBIDDEN', 'Finance only.');
  const ma = await loadMa(id);
  const text = str(note, 1000);
  if (!text) fail(400, 'VALIDATION_ERROR', 'Say what needs fixing; the requester reads this.');
  const label = `Finance (${user.name || user.email})`;
  await db.transaction(async () => {
    const r = await db.prepare(
      `UPDATE ma_requests SET status = 'returned', return_note = ?, returned_by_label = ?, returned_at = ?, updated_at = ?
        WHERE id = ? AND status = 'for_finance' AND posting_claim_at IS NULL`
    ).run(text, label, nowIso(), nowIso(), ma.id);
    if (r.changes !== 1) fail(409, 'NOT_NOW', 'Only an approved Marketing Activity that Finance has not released can be returned.');
    await logEvent(ma.id, 'returned_by_finance', { actor: actorOf(user), label: 'Finance', note: text });
    db.afterCommit(() => tellRequester(ma, `${mktgNo(ma.ma_number)} returned by Finance`,
      `Finance returned ${mktgNo(ma.ma_number)} (${ma.title}) for revision: ${text} Edit it and resubmit; it goes through approval again.`));
  })();
  return detail(user, ma.id);
}

/** A fresh link for the step waiting now (the old one stops working). For a lost or expired email. */
async function resend(user, id) {
  const ma = await loadMa(id);
  if (!(canActAsRequester(user, ma) || role(user) === 'management')) fail(403, 'FORBIDDEN', 'Not allowed.');
  if (ma.status !== 'pending_approval') fail(409, 'NOT_PENDING', 'Nothing is waiting for approval.');
  const step = await db.prepare("SELECT * FROM ma_approval_steps WHERE ma_id = ? AND status = 'pending' ORDER BY step_order LIMIT 1").get(ma.id);
  if (!step) fail(409, 'NOT_PENDING', 'Nothing is waiting for approval.');
  const token = await activateStep(step.id);
  await logEvent(ma.id, 'link_resent', { actor: actorOf(user), label: roleLabel(user), note: `New link for ${step.label} (${step.approver_email})` });
  const fresh = await db.prepare('SELECT * FROM ma_approval_steps WHERE id = ?').get(step.id);
  const sent = await emailApprover(ma, fresh, token);
  const on_screen = await tellApprover(ma, fresh);
  return { sent_to: fresh.approver_email, delivered: sent, on_screen };
}

// ─── The emailed link (no login) ────────────────────────────────────────────

async function stepByToken(token) {
  if (!token || String(token).length < 20) return null;
  return db.prepare('SELECT * FROM ma_approval_steps WHERE token_hash = ?').get(hashToken(token));
}

async function approvalView(token) {
  const step = await stepByToken(token);
  if (!step) return { state: 'invalid' };
  const ma = await loadMa(step.ma_id);
  let state = 'open';
  if (DECIDED.includes(step.status)) state = 'decided';
  else if (step.status !== 'pending' || ma.status !== 'pending_approval') state = 'closed';
  else if (step.token_expires_at <= nowIso()) state = 'expired';
  const requester = await db.prepare('SELECT name FROM users WHERE id = ?').get(ma.requester_id);
  // The round this link belongs to (an old round's link shows that round, marked closed above).
  const trail = (await stepsOf(ma.id, step.round)).map((s) => ({
    step_order: s.step_order, label: s.label, approver_name: s.approver_name, status: s.status,
    decided_at: s.decided_at, decision_note: s.decision_note, skip_reason: s.skip_reason
  }));
  const m = shape(ma);
  return {
    state,
    step: {
      label: step.label, approver_name: step.approver_name, status: step.status, decided_at: step.decided_at, expires_at: step.token_expires_at,
      can_adjust_fund: state === 'open' && await canAdjustFund(step)
    },
    ma: {
      number: m.number, status: m.status, title: m.title, department: m.department, area: m.area, requester_name: requester ? requester.name : null,
      activity_types: m.activity_types, purpose: m.purpose, description: m.description, target_client: m.target_client,
      target_location: m.target_location, target_attendees: m.target_attendees, start_date: m.start_date, end_date: m.end_date,
      date_needed: m.date_needed, personnel_in_charge: m.personnel_in_charge, personnel_included: m.personnel_included,
      particulars: m.particulars, total_requested: m.total_requested, original_requested: m.original_requested, fund_change_note: m.fund_change_note,
      fund_changed_by: m.fund_changed_by, roi_items: roiItemsFor(m.roi_items, 'approver'), roi_remarks: m.roi_remarks,
      roi_returns_pct: m.roi_returns_pct, created_at: m.created_at,
      // Dec 4, 2026: what it is for and where it is paid; the account number is masked on this page.
      request_type: m.request_type, bank_account_name: m.bank_account_name, bank_name: m.bank_name,
      bank_account_number: m.bank_account_number ? `•••• ${String(m.bank_account_number).replace(/[\s-]/g, '').slice(-4)}` : null,
      receipts: await receiptCount(ma.id),
      acknowledgements: await ackCount(ma.id)
    },
    trail,
    // Dec 4, 2026: the approver decides on the ROMI, without seeing product costs.
    romi: (await romiFor(ma, null, 'approver')).projected,
    // Dec 7, 2026: the clients the requester commits to (amount and date each), and their earlier
    // cycles still not reached: a warning for the approver, the decision stays theirs.
    target_customers: m.target_customers,
    target_warnings: await targetsSvc.openCycles(m.target_customers.map((x) => x.customer_id), { excludeMaId: ma.id, beforeMaId: ma.id })
  };
}

/**
 * The three decisions (Dec 4, 2026: 'return' added):
 *   approve   next step, or Finance after the last
 *   return    back to the requester to fix and resubmit (approvals then start again) — a note is required
 *   reject    stops it, with the reason; the requester can still edit and resubmit it (Dec 11, 2026) — note required
 */
const DECISIONS = { approve: 'approved', return: 'returned', reject: 'rejected' };
const DECIDED = Object.values(DECISIONS);

function checkDecision(decision, note) {
  if (!DECISIONS[decision]) fail(400, 'VALIDATION_ERROR', 'Choose Approve, Return for revision or Reject.');
  const text = str(note, 1000);
  if (decision === 'reject' && !text) fail(400, 'VALIDATION_ERROR', 'Say why it is rejected; the requester reads this.');
  if (decision === 'return' && !text) fail(400, 'VALIDATION_ERROR', 'Say what needs fixing; the requester reads this.');
  return text;
}

/**
 * Dec 7, 2026 (Van): the Head finalizes the fund. The Head's step (or, when the route has no Head
 * step, the last approver) may approve a different amount than requested, saying why. The requested
 * amount is kept (original_requested); the fund and each target client's amount follow the new one.
 */
const isHeadLabel = (label) => /\bhead\b/i.test(String(label || ''));
async function canAdjustFund(step) {
  if (isHeadLabel(step.label)) return true;
  const steps = await db.prepare(
    "SELECT label, step_order, status FROM ma_approval_steps WHERE ma_id = ? AND round = ? AND status NOT IN ('skipped', 'cancelled') ORDER BY step_order"
  ).all(step.ma_id, step.round);
  if (steps.some((s) => isHeadLabel(s.label))) return false;
  const last = steps[steps.length - 1];
  return Boolean(last && last.step_order === step.step_order);
}

/** The amount the approver approves, or null to keep the requested one. */
function checkAmount(decision, amount, text, ma) {
  if (amount === undefined || amount === null || amount === '') return null;
  const n = round2(Number(amount));
  if (!(n > 0)) fail(400, 'VALIDATION_ERROR', 'The approved fund must be more than ₱0.');
  if (decision !== 'approve') fail(400, 'VALIDATION_ERROR', 'Change the fund only when approving.');
  if (Math.abs(n - Number(ma.total_requested)) < 0.005) return null;
  if (!text) fail(400, 'VALIDATION_ERROR', 'Say why the fund is changed; the requester and Finance read this.');
  return n;
}

async function adjustFund(maId, step, amount, text, actor) {
  const ma = await loadMa(maId);
  const from = Number(ma.total_requested);
  const tags = targetsSvc.rescale(json(ma.target_customers, []), amount);
  await db.prepare(
    `UPDATE ma_requests SET original_requested = COALESCE(original_requested, total_requested), total_requested = ?,
            fund_change_note = ?, fund_changed_by = ?, target_customers = ?, updated_at = ? WHERE id = ?`
  ).run(amount, text, `${actor.name} (${step.label})`, ma.target_customers ? JSON.stringify(tags) : null, nowIso(), ma.id);
  await logEvent(ma.id, 'fund_changed', { actor, label: step.label, note: `Fund changed from ${peso(from)} to ${peso(amount)}: ${text}` });
  db.afterCommit(() => tellRequester(ma, `${mktgNo(ma.ma_number)}: fund approved at ${peso(amount)}`,
    `${step.approver_name || step.label} approved ${mktgNo(ma.ma_number)} at ${peso(amount)} instead of the ${peso(from)} requested: ${text}${ma.target_customers ? ' Your target clients\' amounts were adjusted to match.' : ''}`));
}

/**
 * Dec 7, 2026 (Van): the Head edits the request itself while it waits on them (in Getmeds), saying
 * why. Everything on the form except the Department and the payment details (the requester's).
 * The change is in the history field by field, the requester is told, and the Head then approves
 * (or returns) as usual. A changed fund keeps the amount first requested, as on approval.
 */
const EDIT_FIELDS = [
  ['title', 'Title'], ['purpose', 'Purpose'], ['description', 'Description'], ['area', 'Area'], ['date_needed', 'Date needed'],
  ['activity_types', 'Type of activity', true], ['personnel_included', 'Personnel included'], ['target_client', 'Target client / group'],
  ['target_location', 'Target location'], ['target_attendees', 'Target attendees'], ['start_date', 'Start date'], ['end_date', 'End date'],
  ['total_requested', 'Fund'], ['roi_items', 'Expected return products', true], ['roi_returns_pct', 'Expected returns %'],
  ['roi_remarks', 'ROI remarks'], ['target_customers', 'Target clients', true]
];
const same = (a, b) => String(a ?? '') === String(b ?? '');
// ROI rows carry a price/cost snapshot taken at filing: compare what was typed, not the snapshot.
const roiKey = (rows) => (rows || []).map((r) => [r.product, r.product_id || null, Number(r.price ?? NaN), Number(r.qty ?? NaN), Number(r.discount_pct || 0)]);
const sameJson = (k, a, b) => (k === 'roi_items'
  ? JSON.stringify(roiKey(json(a, []))) === JSON.stringify(roiKey(b))
  : JSON.stringify(json(a, [])) === JSON.stringify(b ?? []));

async function headEdit(user, id, body) {
  const ma = await loadMa(id);
  await assertCanView(user, ma);
  const who = await approverIdentity(user);
  const step = myPendingStep(user, await stepsOf(ma.id, ma.round), ma, who);
  if (!step || !(await canAdjustFund({ ...step, ma_id: ma.id, round: ma.round }))) {
    fail(403, 'FORBIDDEN', 'Only the Head edits the request, while it waits on their approval.');
  }
  const why = str((body || {}).edit_note, 1000);
  if (!why) fail(400, 'VALIDATION_ERROR', 'Say why you changed it; the requester reads this.');
  const f = await validateForm({
    ...body, department: ma.department, request_type: ma.request_type, bank_account_name: ma.bank_account_name,
    bank_account_number: ma.bank_account_number, bank_name: ma.bank_name, bank_details: ma.bank_details
  });
  f.target_customers = targetsSvc.keepRanges(f.target_customers, json(ma.target_customers, [])); // Dec 11, 2026
  const changed = [];
  for (const [k, label, isJson] of EDIT_FIELDS) {
    const before = ma[k];
    const after = f[k];
    if (isJson ? sameJson(k, before, after) : (k === 'total_requested' || k === 'roi_returns_pct' ? Number(before) === Number(after) : same(before, after))) continue;
    changed.push(k === 'total_requested' ? `Fund (${peso(before)} → ${peso(after)})` : label);
  }
  if (!changed.length) fail(400, 'NOTHING_CHANGED', 'Nothing was changed.');
  const forHead = headOfStep(step, user, who);
  const actor = forHead ? { id: user.id, name: `${user.name} for ${forHead.name}` } : actorOf(user);
  const fundChanged = Number(ma.total_requested) !== Number(f.total_requested);
  await db.transaction(async () => {
    const r = await db.prepare(
      `UPDATE ma_requests SET area = ?, date_needed = ?, activity_types = ?, title = ?, purpose = ?, description = ?, personnel_included = ?,
              target_client = ?, target_location = ?, target_attendees = ?, start_date = ?, end_date = ?, roi_items = ?, roi_remarks = ?,
              roi_returns_pct = ?, target_customers = ?,
              original_requested = CASE WHEN ? THEN COALESCE(original_requested, total_requested) ELSE original_requested END,
              fund_change_note = CASE WHEN ? THEN ? ELSE fund_change_note END,
              fund_changed_by = CASE WHEN ? THEN ? ELSE fund_changed_by END,
              total_requested = ?, updated_at = ?
        WHERE id = ? AND status = 'pending_approval' AND round = ?`
    ).run(
      f.area, f.date_needed, JSON.stringify(f.activity_types), f.title, f.purpose, f.description, f.personnel_included,
      f.target_client, f.target_location, f.target_attendees, f.start_date, f.end_date,
      sameJson('roi_items', ma.roi_items, f.roi_items) ? ma.roi_items : JSON.stringify(f.roi_items), f.roi_remarks, // unchanged rows keep their snapshot
      f.roi_returns_pct, JSON.stringify(f.target_customers),
      fundChanged, fundChanged, why, fundChanged, `${actor.name} (${step.label})`,
      f.total_requested, nowIso(), ma.id, ma.round
    );
    if (r.changes !== 1) fail(409, 'CLOSED', 'It is no longer waiting for approval.');
    await logEvent(ma.id, 'edited_by_approver', { actor, label: step.label, note: `Changed: ${changed.join(', ')}. Why: ${why}` });
    db.afterCommit(() => tellRequester(ma, `${mktgNo(ma.ma_number)} was edited by ${step.label}`,
      `${actor.name} (${step.label}) edited ${mktgNo(ma.ma_number)} (${f.title}). Changed: ${changed.join(', ')}. Why: ${why}`));
  })();
  return detail(user, ma.id);
}

async function decide(token, { decision, note, ip, approved_amount: approvedAmount }) {
  const text = checkDecision(decision, note);
  const step = await stepByToken(token);
  if (!step) fail(404, 'INVALID_LINK', 'This link is not valid, or a newer one replaced it.');
  const amount = checkAmount(decision, approvedAmount, text, await loadMa(step.ma_id));
  if (amount !== null && !(await canAdjustFund(step))) fail(403, 'FORBIDDEN', 'Only the Head changes the fund when approving.');

  await db.transaction(async () => {
    const r = await db.prepare(
      `UPDATE ma_approval_steps SET status = ?, decided_at = ?, decided_via = 'email', decision_note = ?, decided_ip = ?
        WHERE id = ? AND status = 'pending' AND token_expires_at > ?
          AND EXISTS (SELECT 1 FROM ma_requests m WHERE m.id = ma_id AND m.status = 'pending_approval')`
    ).run(DECISIONS[decision], nowIso(), text || null, str(ip, 100) || null, step.id, nowIso());
    if (r.changes !== 1) {
      const now = await db.prepare('SELECT status, token_expires_at FROM ma_approval_steps WHERE id = ?').get(step.id);
      if (DECIDED.includes(now.status)) fail(409, 'ALREADY_DECIDED', 'This step was already decided.');
      if (now.status === 'pending' && now.token_expires_at <= nowIso()) fail(410, 'EXPIRED', 'This link has expired. Ask the requester to send a new one.');
      fail(409, 'CLOSED', 'This Marketing Activity is no longer waiting for approval.');
    }
    if (amount !== null) await adjustFund(step.ma_id, step, amount, text, { name: step.approver_name || step.approver_email });
    await afterDecision(step, decision, text, { actor: { name: step.approver_name || step.approver_email }, via: 'email' });
  })();
  return approvalView(token);
}

/**
 * Dec 3, 2026: the same decision on screen, by the signed-in approver of the step waiting now.
 * No link and no expiry (they are signed in); the emailed link for that step then shows it as decided.
 */
async function decideInApp(user, id, { decision, note, ip, approved_amount: approvedAmount } = {}) {
  const text = checkDecision(decision, note);
  const ma = await loadMa(id);
  const who = await approverIdentity(user);
  const step = myPendingStep(user, await stepsOf(ma.id, ma.round), ma, who);
  if (!step) {
    await assertCanView(user, ma);
    fail(409, 'NOT_YOUR_TURN', 'Nothing here is waiting for your approval.');
  }
  // Dec 7, 2026: decided by the Head's assistant: recorded in the Head's step, named "Kate for Javed".
  const forHead = headOfStep(step, user, who);
  const amount = checkAmount(decision, approvedAmount, text, ma);
  if (amount !== null && !(await canAdjustFund({ ...step, ma_id: ma.id, round: ma.round }))) fail(403, 'FORBIDDEN', 'Only the Head changes the fund when approving.');
  await db.transaction(async () => {
    const r = await db.prepare(
      `UPDATE ma_approval_steps SET status = ?, decided_at = ?, decided_via = 'app', decision_note = ?, decided_ip = ?,
              approver_user_id = COALESCE(approver_user_id, ?)
        WHERE id = ? AND status = 'pending'
          AND EXISTS (SELECT 1 FROM ma_requests m WHERE m.id = ma_id AND m.status = 'pending_approval')`
    ).run(DECISIONS[decision], nowIso(), text || null, str(ip, 100) || null, forHead ? forHead.id : user.id, step.id);
    if (r.changes !== 1) fail(409, 'ALREADY_DECIDED', 'This step was already decided, or the Marketing Activity is no longer waiting.');
    const actor = forHead ? { id: user.id, name: `${user.name} for ${forHead.name}` } : actorOf(user);
    if (amount !== null) await adjustFund(ma.id, { ...step, ma_id: ma.id }, amount, text, actor);
    await afterDecision({ ...step, ma_id: ma.id }, decision, text, { actor, via: 'app' });
    if (forHead) {
      const word = { approve: 'approved', return: 'returned for revision', reject: 'rejected' }[decision];
      await inApp([forHead.id], `${user.name} ${word} ${mktgNo(ma.ma_number)} (${step.label}) for you, as your assistant.`, ma.id, 'MA_APPROVAL');
    }
  })();
  return detail(user, ma.id);
}

/**
 * After a step is decided (by link or on screen), inside the same transaction: record it, then
 * reject the MA, return it to the requester, or move on.
 */
async function afterDecision(step, decision, text, { actor, via }) {
  await logEvent(step.ma_id, DECISIONS[decision], { actor, label: step.label, via, note: text || null });
  if (decision === 'return') {
    const who = `${step.label} (${step.approver_name || step.approver_email})`;
    await db.prepare(
      "UPDATE ma_requests SET status = 'returned', return_note = ?, returned_by_label = ?, returned_at = ?, updated_at = ? WHERE id = ?"
    ).run(text, who, nowIso(), nowIso(), step.ma_id);
    await db.prepare("UPDATE ma_approval_steps SET status = 'cancelled' WHERE ma_id = ? AND status = 'waiting'").run(step.ma_id);
    db.afterCommit(async () => {
      const ma = await loadMa(step.ma_id);
      await tellRequester(ma, `${mktgNo(ma.ma_number)} returned for revision`,
        `${mktgNo(ma.ma_number)} (${ma.title}) was returned by ${who}: ${text} Edit it and resubmit; it goes through approval again from the first step.`);
    });
    return;
  }
  if (decision === 'reject') {
    await db.prepare("UPDATE ma_requests SET status = 'rejected', closed_note = ?, updated_at = ? WHERE id = ?")
      .run(`${step.label} (${step.approver_name || step.approver_email}): ${text}`, nowIso(), step.ma_id);
    await db.prepare("UPDATE ma_approval_steps SET status = 'cancelled' WHERE ma_id = ? AND status = 'waiting'").run(step.ma_id);
    db.afterCommit(async () => {
      const ma = await loadMa(step.ma_id);
      await tellRequester(ma, `${mktgNo(ma.ma_number)} was rejected`,
        `${mktgNo(ma.ma_number)} (${ma.title}) was rejected by ${step.approver_name || step.approver_email} (${step.label}): ${text} You can edit it and resubmit it; it goes through approval again from the first step.`);
    });
  } else {
    const status = await advance(step.ma_id, `${actor.name || step.approver_name || step.label}, ${step.label}${text ? `: "${text}"` : ''}`);
    if (status === 'pending_approval') {
      db.afterCommit(async () => {
        const ma = await loadMa(step.ma_id);
        const next = await db.prepare("SELECT label, approver_name FROM ma_approval_steps WHERE ma_id = ? AND status = 'pending' ORDER BY step_order LIMIT 1").get(ma.id);
        await tellRequester(ma, `${mktgNo(ma.ma_number)}: approved by ${step.approver_name || step.label}`,
          `${mktgNo(ma.ma_number)} was approved by ${actor.name || step.approver_name || step.approver_email} (${step.label})${text ? `: "${text}"` : ''}. Next: ${next ? `${next.label}, ${next.approver_name || ''}` : 'Finance'}.`);
      });
    }
  }
}

// ─── Files ──────────────────────────────────────────────────────────────────

const storage = () => require('./paymentProofStorage');
const filePrefix = (maId) => `marketing/${maId}/`;
const safeName = (n) => String(n || 'file').replace(/[^A-Za-z0-9._-]+/g, '_').slice(-120);

async function assertCanAddFile(user, ma, kind) {
  const d = await detail(user, ma.id);
  if ((kind === 'request' || kind === 'acknowledgement') && !d.can.add_request_files) fail(409, 'NOT_NOW', 'Files can be added to the request only before Finance releases it.');
  if (kind === 'receipt' && !d.can.add_receipt) fail(409, 'NOT_NOW', 'A receipt can be added before Finance releases it, or after a sponsorship is paid.');
  if (kind === 'liquidation' && !d.can.add_liquidation_files) fail(409, 'NOT_NOW', 'Receipts can be added by the requester once the advance is released, until the liquidation is filed.');
  if (!['request', 'liquidation', 'receipt', 'acknowledgement'].includes(kind)) fail(400, 'VALIDATION_ERROR', 'Unknown file kind.');
}

function checkFile(b) {
  const problem = storage().validateUpload({ contentType: b.content_type, fileSize: b.file_size });
  if (problem) fail(400, 'VALIDATION_ERROR', problem);
  if (!str(b.file_name)) fail(400, 'VALIDATION_ERROR', 'File name is required.');
}

async function uploadUrl(user, id, b) {
  const ma = await loadMa(id);
  await assertCanAddFile(user, ma, b.kind);
  checkFile(b);
  const storagePath = `${filePrefix(ma.id)}${b.kind}/${Date.now()}-${safeName(b.file_name)}`;
  let signedUrl;
  try {
    ({ signedUrl } = await storage().createUploadUrl(storagePath));
  } catch (err) {
    // Dec 4, 2026: the person uploading is not technical — say it plainly; the cause goes to the log.
    console.error(`[MA] File storage unavailable for ${mktgNo(ma.ma_number)}: ${err.message}`);
    fail(503, 'UPLOAD_UNAVAILABLE', "Uploading files isn't available right now. Please try again later, or tell your Admin.");
  }
  return { signedUrl, storagePath };
}

async function attachFile(user, id, b) {
  const ma = await loadMa(id);
  await assertCanAddFile(user, ma, b.kind);
  checkFile(b);
  const path = String(b.storage_path || '');
  if (!path.startsWith(`${filePrefix(ma.id)}${b.kind}/`) || path.includes('..')) fail(400, 'VALIDATION_ERROR', 'That upload does not belong to this Marketing Activity.');
  const count = Number((await db.prepare('SELECT COUNT(*) AS n FROM ma_files WHERE ma_id = ?').get(ma.id)).n);
  if (count >= 40) fail(409, 'FILE_LIMIT', 'This Marketing Activity already has 40 files.');
  await db.prepare(
    'INSERT INTO ma_files (ma_id, kind, storage_path, file_name, content_type, file_size, uploaded_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
  ).run(ma.id, b.kind, path, str(b.file_name, 200), b.content_type, Math.round(Number(b.file_size)) || null, user.id, nowIso());
  await storage().moveToSanityQuietly(path, { contentType: b.content_type, fileName: b.file_name });
  // Dec 4, 2026: the sponsored party's receipt arrives after payment; with it the sponsorship is done.
  if (b.kind === 'receipt' && ma.status === 'awaiting_receipt') {
    const done = await db.prepare("UPDATE ma_requests SET status = 'closed', updated_at = ? WHERE id = ? AND status = 'awaiting_receipt'").run(nowIso(), ma.id);
    if (done.changes === 1) {
      await logEvent(ma.id, 'receipt_received', { actor: actorOf(user), label: mine(user, ma) ? 'Requester' : 'Finance', note: str(b.file_name, 200) });
      await attachToJournal(ma.id, ['receipt'], ma.advance_journal_id);
    }
  }
  return detail(user, ma.id);
}
const mine = (user, ma) => canActAsRequester(user, ma);

async function fileUrl(user, id, fileId, { download } = {}) {
  const ma = await loadMa(id);
  await assertCanView(user, ma);
  const f = await db.prepare('SELECT * FROM ma_files WHERE id = ? AND ma_id = ?').get(Number(fileId), ma.id);
  if (!f) fail(404, 'NOT_FOUND', 'File not found.');
  let url;
  try {
    url = download ? await storage().createDownloadUrl(f.storage_path, f.file_name) : await storage().createViewUrl(f.storage_path);
  } catch (err) {
    console.error(`[MA] Could not open file ${f.id} of ${mktgNo(ma.ma_number)}: ${err.message}`);
    fail(503, 'FILE_UNAVAILABLE', "This file can't be opened right now. Please try again later, or tell your Admin.");
  }
  return { url };
}

async function deleteFile(user, id, fileId) {
  const ma = await loadMa(id);
  const f = await db.prepare('SELECT * FROM ma_files WHERE id = ? AND ma_id = ?').get(Number(fileId), ma.id);
  if (!f) fail(404, 'NOT_FOUND', 'File not found.');
  if (f.zoho_journal_id) fail(409, 'IN_ZOHO', 'This file is already on the Zoho journal.');
  if (f.uploaded_by !== user.id && role(user) !== 'admin') fail(403, 'FORBIDDEN', 'Only the person who added it can remove it.');
  await assertCanAddFile(user, ma, f.kind); // the same window as adding
  await db.prepare('DELETE FROM ma_files WHERE id = ?').run(f.id);
  await storage().removeQuietly(f.storage_path);
  return detail(user, ma.id);
}

// ─── Liquidation (requester) ────────────────────────────────────────────────

async function submitLiquidation(user, id, b) {
  const ma = await loadMa(id);
  if (!canActAsRequester(user, ma)) fail(403, 'FORBIDDEN', 'Only the requester files the liquidation.');
  if (noLiquidation(ma)) {
    fail(409, 'NO_LIQUIDATION', ma.request_type === 'reimbursement'
      ? 'A reimbursement is paid against its receipt, so it has no liquidation.'
      : 'This sponsorship was paid straight to the sponsored party, so it has no liquidation. Upload their receipt instead.');
  }
  const amount = round2((b || {}).amount_spent);
  if (!(amount >= 0) || Number.isNaN(amount)) fail(400, 'VALIDATION_ERROR', 'Enter the amount actually spent.');
  const remarks = str((b || {}).remarks, 2000) || null;
  const receipts = Number((await db.prepare("SELECT COUNT(*) AS n FROM ma_files WHERE ma_id = ? AND kind = 'liquidation'").get(ma.id)).n);
  if (!receipts) fail(400, 'NO_RECEIPTS', 'Upload the receipts / proof of billing first.');
  await db.transaction(async () => {
    const r = await db.prepare("UPDATE ma_requests SET status = 'liquidation_submitted', updated_at = ? WHERE id = ? AND status = 'advance_posted'").run(nowIso(), ma.id);
    if (r.changes !== 1) fail(409, 'NOT_NOW', 'The liquidation can be filed once the advance is released, and only once.');
    const existing = await db.prepare('SELECT id, status FROM ma_liquidations WHERE ma_id = ?').get(ma.id);
    if (existing && existing.status !== 'returned') fail(409, 'NOT_NOW', 'The liquidation was already filed.');
    if (existing) {
      await db.prepare("UPDATE ma_liquidations SET status = 'submitted', amount_spent = ?, remarks = ?, submitted_by = ?, submitted_at = ? WHERE id = ?")
        .run(amount, remarks, user.id, nowIso(), existing.id);
    } else {
      await db.prepare("INSERT INTO ma_liquidations (ma_id, status, amount_spent, remarks, submitted_by, submitted_at) VALUES (?, 'submitted', ?, ?, ?, ?)")
        .run(ma.id, amount, remarks, user.id, nowIso());
    }
    await logEvent(ma.id, 'liquidation_filed', {
      actor: actorOf(user), label: 'Requester',
      note: `${peso(amount)} spent of ${peso(ma.advance_amount)} released, ${receipts} file(s)${remarks ? `. ${remarks}` : ''}`
    });
    db.afterCommit(() => tellFinance(ma, `Liquidation filed: ${liqNo(ma.ma_number)} · ${peso(amount)}`,
      `${liqNo(ma.ma_number)} for ${mktgNo(ma.ma_number)} (${ma.title}) was filed: ${peso(amount)} spent of ${peso(ma.advance_amount)} released, ${receipts} file(s). Post the liquidation journal.`));
  })();
  return detail(user, ma.id);
}

async function returnLiquidation(user, id, note) {
  if (!FINANCE.includes(role(user))) fail(403, 'FORBIDDEN', 'Finance only.');
  const ma = await loadMa(id);
  const text = str(note, 1000);
  if (!text) fail(400, 'VALIDATION_ERROR', 'Say what needs fixing; the requester reads this.');
  await db.transaction(async () => {
    const r = await db.prepare("UPDATE ma_requests SET status = 'advance_posted', updated_at = ? WHERE id = ? AND status = 'liquidation_submitted' AND posting_claim_at IS NULL").run(nowIso(), ma.id);
    if (r.changes !== 1) fail(409, 'NOT_NOW', 'There is no filed liquidation waiting for Finance.');
    await db.prepare("UPDATE ma_liquidations SET status = 'returned', returned_note = ?, returned_by = ?, returned_at = ? WHERE ma_id = ?")
      .run(text, user.id, nowIso(), ma.id);
    await logEvent(ma.id, 'liquidation_returned', { actor: actorOf(user), label: 'Finance', note: text });
    db.afterCommit(() => tellRequester(ma, `${liqNo(ma.ma_number)} needs fixing`, `Finance returned ${liqNo(ma.ma_number)} (${ma.title}): ${text}`));
  })();
  return detail(user, ma.id);
}

// ─── Finance posts journals to Zoho Books ───────────────────────────────────

/** Validate Finance's journal input and build the Zoho payload. */
/**
 * Dec 11, 2026: the journal's PIC, filled in for Finance: the requester's Zoho salesperson name
 * (their primary one first, as on the order form), when it is one of the PIC choices in Zoho.
 * Finance can pick another. Null when none matches.
 */
async function suggestedPic(ma) {
  const norm = (s) => String(s || '').trim().replace(/\s+/g, ' ').toLowerCase();
  let pics = [];
  try { pics = (await journalFields()).pics || []; } catch { return null; }
  const byName = new Map(pics.map((p) => [norm(p), p]));
  const u = await db.prepare('SELECT salesperson FROM users WHERE id = ?').get(ma.requester_id);
  const names = [u && u.salesperson, ...(await db.prepare('SELECT salesperson FROM user_salespersons WHERE user_id = ? ORDER BY is_primary DESC, id').all(ma.requester_id)).map((r) => r.salesperson)];
  for (const n of names) {
    const hit = byName.get(norm(n));
    if (hit) return hit;
  }
  return null;
}

/**
 * Dec 11, 2026: the Zoho journal's Notes: the MKTG's description, then " - " and the person in
 * charge, automatically. Zoho holds NOTES_MAX characters: the description is shortened (…) if the
 * two together would not fit, so the person in charge is never cut off.
 */
function journalNotes(ma) {
  // Dec 11, 2026: "{Title}\n{Description} - {Person in charge}". The title and the name are kept
  // whole; only the description is shortened (…) to fit Zoho's NOTES_MAX.
  const title = String(ma.title || '').trim();
  const desc = String(ma.description || '').trim();
  const who = String(ma.personnel_in_charge || '').trim();
  const head = title ? `${title}\n` : '';
  const tail = who ? ` - ${who}` : '';
  const room = C.NOTES_MAX - head.length - tail.length;
  if (room <= 0) return `${head}${who}`.slice(0, C.NOTES_MAX);
  const body = desc.length > room ? `${desc.slice(0, Math.max(0, room - 1)).trimEnd()}…` : desc;
  if (!body) return `${head}${who}`.trim().slice(0, C.NOTES_MAX);
  return `${head}${body}${tail}`;
}

async function buildJournal(b, { reference, notes, defaults }) {
  const f = await journalFields();
  const journalDate = b.journal_date || manilaDate();
  if (!isYmd(journalDate)) fail(400, 'VALIDATION_ERROR', 'Journal date must be a date.');
  const company = str(b.company || defaults.company);
  if (!f.companies.includes(company)) fail(400, 'VALIDATION_ERROR', 'Choose the company (Getmeds or 2MG).');
  const department = str(b.department || defaults.department);
  if (!f.departments.includes(department)) fail(400, 'VALIDATION_ERROR', 'Choose the department.');
  const pic = str(b.pic || defaults.pic || '');
  if (pic && !f.pics.includes(pic)) fail(400, 'VALIDATION_ERROR', 'Choose the PIC from the list, or leave it empty.');

  const lines = Array.isArray(b.lines) ? b.lines : [];
  if (lines.length < 2 || lines.length > 20) fail(400, 'VALIDATION_ERROR', 'A journal needs at least one debit and one credit line.');
  let known = null;
  try { known = new Set((await accounts()).map((a) => a.account_id)); } catch { known = null; }
  let debit = 0;
  let credit = 0;
  const lineItems = lines.map((l, i) => {
    const account = str(l && l.account_id);
    const side = l && l.debit_or_credit;
    const amount = round2(l && l.amount);
    if (!account) fail(400, 'VALIDATION_ERROR', `Line ${i + 1}: choose an account.`);
    if (known && !known.has(account)) fail(400, 'VALIDATION_ERROR', `Line ${i + 1}: that account is not in Zoho's chart of accounts.`);
    if (!['debit', 'credit'].includes(side)) fail(400, 'VALIDATION_ERROR', `Line ${i + 1}: debit or credit?`);
    if (!(amount > 0)) fail(400, 'VALIDATION_ERROR', `Line ${i + 1}: the amount must be more than 0.`);
    if (side === 'debit') debit += amount; else credit += amount;
    const item = { account_id: account, debit_or_credit: side, amount };
    const d = str(l.description, 500);
    if (d) item.description = d;
    return item;
  });
  debit = round2(debit);
  credit = round2(credit);
  if (!debit || !credit) fail(400, 'VALIDATION_ERROR', 'A journal needs at least one debit and one credit line.');
  if (debit !== credit) fail(400, 'NOT_BALANCED', `Debits (${peso(debit)}) and credits (${peso(credit)}) must be equal.`);

  const customFields = [
    { customfield_id: f.ids.cf_department, value: department },
    { customfield_id: f.ids.cf_company, value: company }
  ];
  if (pic) customFields.push({ customfield_id: f.ids.cf_pic, value: pic });
  return {
    payload: { journal_date: journalDate, reference_number: reference, notes, line_items: lineItems, custom_fields: customFields },
    company, department, pic: pic || null, amount: debit, journalDate
  };
}

const ackCount = async (maId) => Number((await db.prepare("SELECT COUNT(*) AS n FROM ma_files WHERE ma_id = ? AND kind = 'acknowledgement'").get(maId)).n);
/** Dec 4, 2026: a sponsorship with the sponsored party's bank details is paid to them directly: no liquidation. */
const paidDirect = (ma) => ma.request_type === 'sponsorship' && Boolean(ma.bank_account_number);
/** No liquidation: a reimbursement (paid against its receipt) or a sponsorship paid directly. */
const noLiquidation = (ma) => ma.request_type === 'reimbursement' || paidDirect(ma);

const receiptCount = async (maId) => Number((await db.prepare("SELECT COUNT(*) AS n FROM ma_files WHERE ma_id = ? AND kind = 'receipt'").get(maId)).n);

/** Put this MA's files of `kind` on the journal, best effort, within Zoho's 5 × 10 MB. */
async function attachToJournal(maId, kind, journalId) {
  if (!journalId || String(journalId).startsWith('DRYRUN')) return;
  // Dec 4, 2026: several kinds share Zoho's 5 files, in the order given (receipts first on the advance).
  const kinds = Array.isArray(kind) ? kind : [kind];
  const files = [];
  for (const k of kinds) {
    files.push(...await db.prepare('SELECT * FROM ma_files WHERE ma_id = ? AND kind = ? AND zoho_journal_id IS NULL ORDER BY id').all(maId, k));
  }
  let used = 0;
  for (const f of files) {
    if (used >= C.ZOHO_MAX_ATTACHMENTS) {
      await db.prepare('UPDATE ma_files SET zoho_error = ? WHERE id = ?').run('Not sent: Zoho takes 5 files per journal. Kept in Getmeds.', f.id);
      continue;
    }
    if (f.file_size && f.file_size > C.ZOHO_MAX_ATTACHMENT_BYTES) {
      await db.prepare('UPDATE ma_files SET zoho_error = ? WHERE id = ?').run('Not sent: over Zoho\'s 10 MB limit. Kept in Getmeds.', f.id);
      continue;
    }
    try {
      const buffer = await storage().downloadFile(f.storage_path);
      await getBooks().addJournalAttachment(journalId, { buffer, filename: f.file_name, contentType: f.content_type });
      await db.prepare('UPDATE ma_files SET zoho_journal_id = ?, zoho_error = NULL WHERE id = ?').run(String(journalId), f.id);
      used += 1;
    } catch (err) {
      await db.prepare('UPDATE ma_files SET zoho_error = ? WHERE id = ?').run(`Not attached: ${String(err.message).slice(0, 300)}`, f.id);
    }
  }
}

async function sendJournal(payload) {
  if (isDryRunMode()) {
    console.log('[MA] ZOHO_DRY_RUN — journal NOT sent to Zoho Books:', JSON.stringify(payload));
    return { journal_id: `DRYRUN-${Date.now()}`, journal_number: 'DRY-RUN', journal_date: payload.journal_date, dry_run: true };
  }
  return getBooks().createJournal(payload);
}

const CLAIM_MS = 2 * 60 * 1000;
const claimBefore = () => new Date(Date.now() - CLAIM_MS).toISOString();

async function postAdvance(user, id, b) {
  if (!FINANCE.includes(role(user))) fail(403, 'FORBIDDEN', 'Finance only.');
  const ma = await loadMa(id);
  if (ma.status !== 'for_finance') fail(409, 'NOT_NOW', 'Only a fully approved Marketing Activity can be released.');
  // Dec 4, 2026: a reimbursement is paid against its receipt.
  if (ma.request_type === 'reimbursement' && !(await receiptCount(ma.id))) {
    fail(409, 'RECEIPT_REQUIRED', 'This is a reimbursement and no receipt is attached yet. Ask the requester to add it, or return it for revision.');
  }
  if (ma.request_type === 'sponsorship' && !(await ackCount(ma.id))) {
    fail(409, 'ACK_REQUIRED', 'This is a sponsorship and the acknowledgement letter is not attached yet. Ask the requester to add it, or return it for revision.');
  }
  const j = await buildJournal(b || {}, {
    reference: mktgNo(ma.ma_number), notes: journalNotes(ma), defaults: { department: ma.department, company: null, pic: null }
  });
  const claim = await db.prepare(
    "UPDATE ma_requests SET posting_claim_at = ? WHERE id = ? AND status = 'for_finance' AND (posting_claim_at IS NULL OR posting_claim_at < ?)"
  ).run(nowIso(), ma.id, claimBefore());
  if (claim.changes !== 1) fail(409, 'BUSY', 'Someone is posting this right now. Refresh in a moment.');

  let journal;
  try {
    journal = await sendJournal(j.payload);
  } catch (err) {
    await db.prepare('UPDATE ma_requests SET posting_claim_at = NULL WHERE id = ?').run(ma.id);
    fail(502, err.missingScope ? 'ZOHO_SCOPE_MISSING' : 'ZOHO_FAILED', err.message);
  }
  // Dec 4, 2026: a reimbursement is paid against its receipt, so there is nothing to liquidate: it closes here.
  const reimbursement = ma.request_type === 'reimbursement';
  const direct = paidDirect(ma); // sponsorship paid to the sponsored party: waits for their receipt
  const nextStatus = reimbursement ? 'closed' : direct ? 'awaiting_receipt' : 'advance_posted';
  const r = await db.prepare(
    `UPDATE ma_requests SET status = '${nextStatus}', company = ?, pic = ?, advance_amount = ?, advance_journal_id = ?,
            advance_journal_number = ?, advance_journal_date = ?, advance_posted_by = ?, advance_posted_at = ?, posting_claim_at = NULL,
            department = ?, advance_lines = ?, updated_at = ?
      WHERE id = ? AND status = 'for_finance'`
  ).run(j.company, j.pic, j.amount, journal.journal_id, journal.journal_number, journal.journal_date || j.journalDate, user.id, nowIso(),
    j.department, JSON.stringify(j.payload.line_items), nowIso(), ma.id);
  if (r.changes !== 1) {
    console.error(`[MA] ${mktgNo(ma.ma_number)}: Zoho journal ${journal.journal_number} (${journal.journal_id}) was created but could not be recorded here.`);
    fail(500, 'NOT_RECORDED', `The journal ${journal.journal_number} was created in Zoho but could not be recorded here. Tell Admin before posting again.`);
  }
  // Dec 4, 2026: freeze the ROMI figures at release. A product whose cost was missing at filing and has
  // arrived since gets it written in now, so the record no longer moves with later price changes.
  const frozen = (await withFigures(json(ma.roi_items, []))).map(({ _unfrozen, ...it }) => (
    _unfrozen ? { ...it, cost_source: 'Zoho item cost (purchase rate), frozen at release' } : it));
  await db.prepare('UPDATE ma_requests SET roi_items = ? WHERE id = ?').run(JSON.stringify(frozen), ma.id);
  await logEvent(ma.id, 'advance_posted', {
    actor: actorOf(user), label: 'Finance',
    note: `${peso(j.amount)} ${reimbursement ? 'reimbursed (no liquidation needed)' : direct ? `paid to ${ma.bank_account_name} (no liquidation; receipt to follow)` : 'released'} · Zoho journal ${journal.journal_number} · Reference# ${mktgNo(ma.ma_number)} · ${j.company}`
  });
  await attachToJournal(ma.id, ['receipt', 'acknowledgement', 'request'], journal.journal_id);
  const after = await loadMa(ma.id);
  if (direct) {
    await tellRequester(after, `${mktgNo(ma.ma_number)}: ${peso(j.amount)} paid to ${ma.bank_account_name}`,
      `Finance paid ${peso(j.amount)} for ${mktgNo(ma.ma_number)} (${ma.title}) to ${ma.bank_account_name} (${ma.bank_name}). ` +
      `Zoho journal ${journal.journal_number}. No liquidation is needed: upload their receipt on ${mktgNo(ma.ma_number)} when it arrives, and it closes.`);
  } else if (reimbursement) {
    await tellRequester(after, `${mktgNo(ma.ma_number)}: ${peso(j.amount)} reimbursed`,
      `Finance reimbursed ${peso(j.amount)} for ${mktgNo(ma.ma_number)} (${ma.title}) to ${[ma.bank_account_name, ma.bank_name].filter(Boolean).join(', ') || 'your account'}. ` +
      `Zoho journal ${journal.journal_number}. ${mktgNo(ma.ma_number)} is closed; no liquidation is needed.`);
  } else {
    await tellRequester(after, `${mktgNo(ma.ma_number)}: ${peso(j.amount)} released`,
      `Finance released ${peso(j.amount)} for ${mktgNo(ma.ma_number)} (${ma.title}). Zoho journal ${journal.journal_number}. ` +
      `File the liquidation (${liqNo(ma.ma_number)}) with your receipts once the activity ends on ${ma.end_date}.`);
  }
  return { ...(await detail(user, ma.id)), dry_run: Boolean(journal.dry_run) };
}

async function postLiquidation(user, id, b) {
  if (!FINANCE.includes(role(user))) fail(403, 'FORBIDDEN', 'Finance only.');
  const ma = await loadMa(id);
  if (ma.status !== 'liquidation_submitted') fail(409, 'NOT_NOW', 'There is no filed liquidation to post.');
  const j = await buildJournal(b || {}, {
    reference: liqNo(ma.ma_number), notes: journalNotes(ma), defaults: { department: ma.department, company: ma.company, pic: ma.pic }
  });
  const claim = await db.prepare(
    "UPDATE ma_requests SET posting_claim_at = ? WHERE id = ? AND status = 'liquidation_submitted' AND (posting_claim_at IS NULL OR posting_claim_at < ?)"
  ).run(nowIso(), ma.id, claimBefore());
  if (claim.changes !== 1) fail(409, 'BUSY', 'Someone is posting this right now. Refresh in a moment.');

  let journal;
  try {
    journal = await sendJournal(j.payload);
  } catch (err) {
    await db.prepare('UPDATE ma_requests SET posting_claim_at = NULL WHERE id = ?').run(ma.id);
    fail(502, err.missingScope ? 'ZOHO_SCOPE_MISSING' : 'ZOHO_FAILED', err.message);
  }
  let recorded = false;
  await db.transaction(async () => {
    const r = await db.prepare("UPDATE ma_requests SET status = 'closed', posting_claim_at = NULL, updated_at = ? WHERE id = ? AND status = 'liquidation_submitted'")
      .run(nowIso(), ma.id);
    if (r.changes !== 1) return;
    await db.prepare(
      `UPDATE ma_liquidations SET status = 'posted', company = ?, journal_id = ?, journal_number = ?, journal_date = ?, journal_amount = ?,
              posted_by = ?, posted_at = ?, journal_lines = ? WHERE ma_id = ?`
    ).run(j.company, journal.journal_id, journal.journal_number, journal.journal_date || j.journalDate, j.amount, user.id, nowIso(),
      JSON.stringify(j.payload.line_items), ma.id);
    await logEvent(ma.id, 'liquidation_posted', {
      actor: actorOf(user), label: 'Finance',
      note: `Zoho journal ${journal.journal_number} · Reference# ${liqNo(ma.ma_number)} · ${peso(j.amount)} · ${j.company}`
    });
    recorded = true;
  })();
  if (!recorded) {
    console.error(`[MA] ${liqNo(ma.ma_number)}: Zoho journal ${journal.journal_number} (${journal.journal_id}) was created but could not be recorded here.`);
    fail(500, 'NOT_RECORDED', `The journal ${journal.journal_number} was created in Zoho but could not be recorded here. Tell Admin before posting again.`);
  }
  await attachToJournal(ma.id, 'liquidation', journal.journal_id);
  await tellRequester(ma, `${liqNo(ma.ma_number)} posted: ${mktgNo(ma.ma_number)} is closed`,
    `Finance posted your liquidation ${liqNo(ma.ma_number)} (Zoho journal ${journal.journal_number}). ${mktgNo(ma.ma_number)} is closed.`);
  return { ...(await detail(user, ma.id)), dry_run: Boolean(journal.dry_run) };
}

// ─── Reminders (scheduled) ──────────────────────────────────────────────────

// Dec 11, 2026: the requester is reminded on the day the liquidation is due (the activity's end
// date), then every REMIND_EVERY_DAYS days after (e.g. Dec 9, 11, 13 …) until it is filed.
const REMIND_EVERY_DAYS = 2;

/**
 * Liquidation reminders for released MAs that have no filed liquidation (or a returned one): on the
 * due date (the end date), then every REMIND_EVERY_DAYS days, counted from the due date. One a day at
 * most however often the cron runs; a fund released after the due date gets its first reminder at
 * once, then keeps the same days (9, 11, 13 …).
 */
async function runReminders(now = new Date()) {
  const today = manilaDate(now);
  const rows = await db.prepare(
    `SELECT m.* FROM ma_requests m LEFT JOIN ma_liquidations l ON l.ma_id = m.id
      WHERE m.status = 'advance_posted' AND (l.id IS NULL OR l.status = 'returned') AND m.end_date <= ?`
  ).all(today);
  let sent = 0;
  const dayDiff = (a, b) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000);
  for (const ma of rows) {
    const days = dayDiff(ma.end_date, today); // days since it was due
    const last = ma.liq_last_reminded_at ? manilaDate(new Date(ma.liq_last_reminded_at)) : null;
    if (last && last >= today) continue; // already today
    const onSchedule = days % REMIND_EVERY_DAYS === 0;
    const overdueGap = last && dayDiff(last, today) >= REMIND_EVERY_DAYS; // a missed run: catch up
    if (last && !onSchedule && !overdueGap) continue;
    await db.prepare('UPDATE ma_requests SET liq_last_reminded_at = ? WHERE id = ?').run(now.toISOString(), ma.id);
    const next = addDays(today, REMIND_EVERY_DAYS - (days % REMIND_EVERY_DAYS || 0) || REMIND_EVERY_DAYS);
    await tellRequester(ma, `Liquidation due: ${liqNo(ma.ma_number)}`,
      `${mktgNo(ma.ma_number)} (${ma.title}) ${days === 0 ? 'ends today, so its liquidation is due today' : `ended ${days} day(s) ago; its liquidation was due on ${ma.end_date}`}. File the liquidation ${liqNo(ma.ma_number)} with your receipts (${peso(ma.advance_amount)} released). Next reminder: ${next}, unless it is filed.`);
    sent += 1;
  }
  // Dec 4, 2026: a sponsorship paid directly waits for the sponsored party's receipt: a weekly nudge.
  const waiting = await db.prepare("SELECT * FROM ma_requests WHERE status = 'awaiting_receipt'").all();
  for (const ma of waiting) {
    const since = Date.parse(ma.liq_last_reminded_at || ma.advance_posted_at || 0);
    if (now.getTime() - since < 7 * 24 * 3600 * 1000) continue;
    await db.prepare('UPDATE ma_requests SET liq_last_reminded_at = ? WHERE id = ?').run(now.toISOString(), ma.id);
    await tellRequester(ma, `${mktgNo(ma.ma_number)}: receipt still to follow`,
      `${mktgNo(ma.ma_number)} (${ma.title}) was paid to ${ma.bank_account_name || 'the sponsored party'}. Upload their receipt on ${mktgNo(ma.ma_number)} when you have it; it closes then.`);
    sent += 1;
  }
  // Dec 7, 2026: target clients whose commitment date passed unreached, or that reached their target.
  let targetAlerts = 0;
  try {
    targetAlerts = (await targetsSvc.runAlerts(tellUsers, now)).sent;
  } catch (err) {
    console.error(`[MA] Target client alerts failed: ${err.message}`);
  }
  return { checked: rows.length + waiting.length, sent: sent + targetAlerts };
}

/** Email + in-app notice to these accounts about `ma`. Never throws. */
async function tellUsers(ma, userIds, subject, text) {
  try {
    const ids = [...new Set((userIds || []).filter(Boolean))];
    if (!ids.length) return;
    await inApp(ids, text, ma.id, 'MA_TARGET');
    const rows = await db.prepare('SELECT email FROM users WHERE id = ANY(?) AND is_active = 1').all([ids]);
    for (const r of rows) {
      if (!r.email) continue;
      await sendMail({
        to: r.email, subject, text: `${text}\n\nOpen it: ${appBase()}/marketing/${ma.id}`,
        html: emailHtml(subject, [escapeHtml(text)], { href: `${appBase()}/marketing/${ma.id}`, label: `Open ${mktgNo(ma.ma_number)}` })
      });
    }
  } catch (err) {
    console.error(`[MA] Could not send a target notice for ${mktgNo(ma.ma_number)}: ${err.message}`);
  }
}

/**
 * Dec 7, 2026: earlier cycles of these clients still not reached, for the form while tagging
 * (`exclude`: the MKTG being edited). A warning only.
 */
/**
 * Dec 11, 2026: the basis behind one client's figure on an MKTG (Client targets side panel): the
 * client's Zoho invoices and Getmeds (GM) orders around the activity, each with its date, amount and
 * status, and for each invoice whether it counted here, for another MKTG, or why not.
 * From 30 days before the activity to the end of counting (or today); up to 100 of each.
 */
async function clientActivity(user, maId, customerId) {
  const ma = await loadMa(maId);
  await assertCanView(user, ma);
  const tag = json(ma.target_customers, []).find((x) => Number(x.customer_id) === Number(customerId));
  if (!tag) fail(404, 'NOT_FOUND', 'That client is not tagged on this MKTG.');
  const cust = await db.prepare('SELECT id, name, zoho_contact_id FROM customers WHERE id = ?').get(customerId);
  const [row] = (await targetsSvc.progress(ma, { only: [Number(customerId)] })).rows;
  const today = manilaDate();
  const from = targetsSvc.addDays(ma.start_date, -30) < (row && row.window_from ? row.window_from : '9999') ? targetsSvc.addDays(ma.start_date, -30) : row.window_from;
  const until = row && row.window_end && row.window_end > today ? row.window_end : today;
  const counting = row && row.window_from && row.window_end ? { from: row.window_from, to: row.window_end } : null;

  const orders = await db.prepare(
    `SELECT id, getmeds_order_id, status, total_amount, created_at, zoho_so_number, zoho_invoice_number
       FROM orders WHERE customer_id = ? AND substr(created_at, 1, 10) >= ? AND substr(created_at, 1, 10) <= ?
      ORDER BY created_at DESC LIMIT 100`
  ).all(customerId, from, until);

  let invoices = [];
  if (cust && cust.zoho_contact_id) {
    const inv = await db.prepare(
      `SELECT invoice_id, invoice_number, reference_number, date, status, total, balance, salesperson_name, deleted_at
         FROM zoho_invoices WHERE customer_id = ? AND date >= ? AND date <= ? ORDER BY date DESC, invoice_number DESC LIMIT 100`
    ).all(cust.zoho_contact_id, from, until);
    const ids = inv.map((i) => i.invoice_id);
    const parts = ids.length ? await db.prepare(
      `SELECT a.doc_id, a.ma_id, a.amount, a.carried, m.ma_number FROM ma_target_allocations a JOIN ma_requests m ON m.id = a.ma_id
        WHERE a.doc_type = 'invoice' AND a.doc_id = ANY(?)`
    ).all([ids]) : [];
    const orderOf = new Map();
    for (const o of await db.prepare(
      `SELECT id, getmeds_order_id, zoho_so_number, zoho_invoice_number FROM orders WHERE customer_id = ? AND (zoho_invoice_number IS NOT NULL OR zoho_so_number IS NOT NULL)`
    ).all(customerId)) {
      if (o.zoho_invoice_number) orderOf.set(`i:${o.zoho_invoice_number}`, o);
      if (o.zoho_so_number) orderOf.set(`s:${o.zoho_so_number}`, o);
      orderOf.set(`g:${o.getmeds_order_id}`, o);
    }
    invoices = inv.map((i) => {
      const mine = parts.filter((p) => p.doc_id === i.invoice_id);
      const here = mine.find((p) => p.ma_id === ma.id);
      const elsewhere = mine.filter((p) => p.ma_id !== ma.id).map((p) => ({ number: mktgNo(p.ma_number), ma_id: p.ma_id, amount: Number(p.amount).toFixed(2) }));
      const st = String(i.status || '').toLowerCase();
      let why = null;
      if (!here) {
        if (i.deleted_at || ['draft', 'void'].includes(st)) why = st === 'draft' ? 'Draft in Zoho: not counted' : 'Void or deleted in Zoho: not counted';
        else if (!counting) why = 'Counting starts when the fund is released';
        else if (i.date < counting.from) why = `Before counting started (${counting.from})`;
        else if (i.date > counting.to) why = `After counting ended (${counting.to})`;
        else if (elsewhere.length) why = 'Counted for another MKTG of this client';
        else if (row && row.status === 'reached') why = 'This MKTG was already full';
        else why = 'Not counted';
      }
      const o = orderOf.get(`i:${i.invoice_number}`) || orderOf.get(`s:${i.reference_number}`) || orderOf.get(`g:${i.reference_number}`) || null;
      return {
        invoice_number: i.invoice_number, date: i.date, status: i.status, total: Number(i.total).toFixed(2), balance: Number(i.balance).toFixed(2),
        reference: i.reference_number, salesperson: i.salesperson_name, order: o ? { id: o.id, getmeds_order_id: o.getmeds_order_id } : null,
        counted_here: here ? Number(here.amount).toFixed(2) : null, carried: here ? Boolean(here.carried) : false, elsewhere, why
      };
    });
  }
  return {
    range: { from, until }, counting, zoho_linked: Boolean(cust && cust.zoho_contact_id),
    invoices,
    orders: orders.map((o) => ({
      id: o.id, getmeds_order_id: o.getmeds_order_id, status: o.status, total: Number(o.total_amount || 0).toFixed(2),
      date: String(o.created_at || '').slice(0, 10), so_number: o.zoho_so_number, invoice_number: o.zoho_invoice_number
    }))
  };
}

async function targetCheck(user, customerIds, exclude) {
  const ex = Number(exclude) || null;
  return targetsSvc.openCycles(customerIds, { excludeMaId: ex, beforeMaId: ex });
}

/** Dec 7, 2026: the commitment period (months after the activity) per Department; Admin sets it. */
const commitmentSettings = () => targetsSvc.commitmentSettings();
async function setCommitmentMonths(user, body) {
  if (role(user) !== 'admin') fail(403, 'FORBIDDEN', 'Admin only.');
  try {
    return await targetsSvc.setCommitmentMonths(user, body || {});
  } catch (err) {
    if (err instanceof targetsSvc.TargetError) fail(err.status, err.code, err.message);
    throw err;
  }
}

/** Dec 7, 2026: every tagged client's cycle on the MKTGs this person can see (the tracker page). */
async function clientTargets(user) {
  const visible = await list(user, { scope: 'all' });
  if (!visible.length) return { rows: [] };
  const mas = await db.prepare(
    `SELECT m.*, u.name AS requester_name, l.status AS liq_status, l.amount_spent AS liq_amount_spent, l.journal_number AS liq_journal_number
       FROM ma_requests m JOIN users u ON u.id = m.requester_id LEFT JOIN ma_liquidations l ON l.ma_id = m.id
      WHERE m.id = ANY(?) AND m.target_customers IS NOT NULL ORDER BY m.id DESC`
  ).all([visible.map((m) => m.id)]);
  // Dec 11, 2026: the MKTG's own details for the row's side panel (LIQ, dates, fund).
  const rows = await targetsSvc.tracker(mas);
  const byId = new Map(mas.map((m) => [m.id, m]));
  return {
    rows: rows.map((r) => {
      const m = byId.get(r.ma_id);
      return {
        ...r,
        ma: {
          start_date: m.start_date, end_date: m.end_date, fund: m.total_requested, original_requested: m.original_requested ?? null,
          released_at: m.advance_posted_at || null, advance_amount: m.advance_amount ?? null, advance_journal_number: m.advance_journal_number || null,
          liquidation_number: liqNo(m.ma_number), liquidation_status: m.liq_status || null,
          liquidation_amount: m.liq_amount_spent ?? null, liquidation_journal_number: m.liq_journal_number || null,
          request_type: m.request_type, filed_at: m.created_at
        }
      };
    })
  };
}

/** Dec 5, 2026: change the tagged target clients of an MKTG (see can.tag_targets). */
async function setTargets(user, id, body) {
  const ma = await loadMa(id);
  if (!(await canTagTargets(user, ma))) {
    fail(403, 'FORBIDDEN', 'The target clients are approved with the form. To change them, the approver returns it to the requester.');
  }
  const targets = targetsSvc.keepRanges(
    await parseTargets((body || {}).target_customers, { fund: ma.total_requested, start_date: ma.start_date, end_date: ma.end_date, department: ma.department }),
    json(ma.target_customers, [])
  );
  const before = json(ma.target_customers, []);
  const names = (list) => list.map((t) => (t.target_amount ? `${t.name} ${peso(t.target_amount)} by ${t.commitment_date}` : t.name)).join(', ') || 'none';
  await db.transaction(async () => {
    await db.prepare('UPDATE ma_requests SET target_customers = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(targets), nowIso(), ma.id);
    await logEvent(ma.id, 'targets_tagged', { actor: actorOf(user), label: roleLabel(user), note: `Target clients: ${names(targets)} (was: ${names(before)})` });
    if (user.id !== ma.requester_id) {
      db.afterCommit(() => tellRequester(ma, `${mktgNo(ma.ma_number)}: target clients changed`, `${user.name} changed the target clients of ${mktgNo(ma.ma_number)}: ${names(targets)}.`));
    }
  })();
  return detail(user, ma.id);
}

// ─── Re-routing open approvals after a team change (Dec 5, 2026) ───────────
//
// The approvers are worked out from the team structure when an MA is filed (buildSteps). When
// Admin then changes the structure (a Team Lead, a head, a role, a territory, Marketing approvers),
// an MA still waiting for approval would keep going to the old people. This brings every MA that
// is still pending_approval back in line:
//   - steps already APPROVED stay as they are (that decision was made; a new step with the same
//     label is not asked again);
//   - every undecided step (waiting, pending, skipped) is worked out again with buildSteps;
//   - when the result differs, the undecided steps are replaced: the old emailed link stops
//     working, the first new step is sent (email + on-screen), and the history says what changed.
// Nothing happens to an MA whose approvers are unchanged.

const describeStep = (s) => (s.skip ? `${s.label}: skipped` : `${s.label}: ${s.name || s.email || '—'}`);

async function rerouteOne(ma) {
  const requester = await db.prepare('SELECT id, name, email, role FROM users WHERE id = ?').get(ma.requester_id);
  if (!requester) return null;
  let fresh;
  try { fresh = await buildSteps(requester, ma.department); } catch (err) {
    if (err instanceof MaError) return null; // no route any more: leave it as it is
    throw err;
  }
  const current = await db.prepare(
    'SELECT * FROM ma_approval_steps WHERE ma_id = ? AND round = ? ORDER BY step_order'
  ).all(ma.id, ma.round);
  const approved = current.filter((s) => s.status === 'approved');
  const undecided = current.filter((s) => ['waiting', 'pending', 'skipped'].includes(s.status));
  if (current.some((s) => ['rejected', 'returned'].includes(s.status))) return null;
  const approvedLabels = new Set(approved.map((s) => lower(s.label)));
  const approvedBy = new Set(approved.map((s) => lower(s.approver_email)).filter(Boolean));
  const wanted = fresh
    .filter((s) => !approvedLabels.has(lower(s.label)))
    .map((s) => (!s.skip && approvedBy.has(lower(s.email)) ? { ...s, skip: 'Same approver as an earlier step.' } : s));

  const key = (s) => `${lower(s.label)}|${s.skip ? 'skip' : lower(s.email)}`;
  const before = undecided.map((s) => key({ label: s.label, email: s.approver_email, skip: s.status === 'skipped' ? s.skip_reason : null }));
  const after = wanted.map(key);
  if (before.length === after.length && before.every((k, i) => k === after[i])) return null;

  const was = undecided.map((s) => describeStep({ label: s.label, name: s.approver_name, email: s.approver_email, skip: s.status === 'skipped' })).join('; ') || 'none';
  const now = wanted.map(describeStep).join('; ') || 'none';
  await db.transaction(async () => {
    // Re-read inside the transaction: someone may have decided meanwhile.
    const still = await db.prepare("SELECT status, round FROM ma_requests WHERE id = ?").get(ma.id);
    if (!still || still.status !== 'pending_approval' || Number(still.round) !== Number(ma.round)) return;
    const decidedNow = await db.prepare(
      "SELECT COUNT(*) AS n FROM ma_approval_steps WHERE ma_id = ? AND round = ? AND status IN ('approved','rejected','returned')"
    ).get(ma.id, ma.round);
    if (Number(decidedNow.n) !== approved.length) return;
    await db.prepare("DELETE FROM ma_approval_steps WHERE ma_id = ? AND round = ? AND status IN ('waiting','pending','skipped')")
      .run(ma.id, ma.round);
    const ins = db.prepare(
      `INSERT INTO ma_approval_steps (ma_id, round, step_order, label, approver_name, approver_email, approver_user_id, status, skip_reason)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    let order = approved.reduce((m, s) => Math.max(m, Number(s.step_order)), 0);
    for (const s of wanted) {
      order += 1;
      await ins.run(ma.id, ma.round, order, s.label, s.name, s.email, s.user_id, s.skip ? 'skipped' : 'waiting', s.skip);
    }
    await logEvent(ma.id, 'rerouted', {
      actor: { name: 'Getmeds' }, label: 'Team structure changed', via: 'system',
      note: `Approvers updated to match User Management. Was: ${was}. Now: ${now}.`
    });
    await advance(ma.id);
  })();
  await tellRequester(ma, `${mktgNo(ma.ma_number)}: approvers updated`,
    `The approvers of ${mktgNo(ma.ma_number)} (${ma.title}) changed after a team change. Now: ${now}.`);
  console.log(`[MA] ${mktgNo(ma.ma_number)} re-routed after a team change. Was: ${was}. Now: ${now}.`);
  return { id: ma.id, number: mktgNo(ma.ma_number), was, now };
}

/** Every MA still waiting for approval, re-checked against the current team structure. */
async function rerouteOpen() {
  if (!isEnabled()) return { checked: 0, changed: [] };
  const open = await db.prepare("SELECT * FROM ma_requests WHERE status = 'pending_approval' ORDER BY id").all();
  const changed = [];
  for (const ma of open) {
    try {
      const r = await rerouteOne(ma);
      if (r) changed.push(r);
    } catch (err) {
      console.error(`[MA] Could not re-check the approvers of ${mktgNo(ma.ma_number)}: ${err.message}`);
    }
  }
  return { checked: open.length, changed };
}

/**
 * Called after Admin changes something the approvers depend on. Waits a few seconds so a burst of
 * edits (several Moves in a row) is checked once, and runs under a lock so two servers do not
 * re-route the same MA twice.
 */
let _rerouteTimer = null;
function scheduleReroute(delayMs = Number(process.env.MA_REROUTE_DELAY_MS ?? 5000)) {
  if (!isEnabled()) return;
  // Tests call rerouteOpen() directly; a timer firing in the middle of another test would not help.
  if (process.env.NODE_ENV === 'test') return;
  clearTimeout(_rerouteTimer);
  _rerouteTimer = setTimeout(() => {
    _rerouteTimer = null;
    const { withLock } = require('./cronLock');
    withLock('ma_reroute', 2 * 60 * 1000, () => rerouteOpen())
      .catch((err) => console.error('[MA] Re-routing open approvals failed:', err.message));
  }, delayMs);
  if (_rerouteTimer.unref) _rerouteTimer.unref();
}

/**
 * Dec 22, 2026: build the per-client groups for the Excel export.
 * Takes the list() result (lightweight rows) and loads full records + client target progress.
 */
async function exportGroups(user, listRows) {
  const targets = require('./maClientTargets');
  const groups = [];
  for (const row of listRows) {
    const ma = await db.prepare('SELECT * FROM ma_requests WHERE id = ?').get(row.id);
    if (!ma || !ma.target_customers) {
      groups.push({ ma: { ...row, activity_types: ma ? ma.activity_types : '[]', roi_remarks: ma ? ma.roi_remarks : '' }, clients: [] });
      continue;
    }
    const { rows: clients } = await targets.progress(ma);
    groups.push({ ma: { ...row, activity_types: ma.activity_types, roi_remarks: ma.roi_remarks }, clients });
  }
  return groups;
}

module.exports = {
  isEnabled, MaError,
  formOptions, financeOptions, teamOptions, getRoutes, setRoute, setDepartmentMap, previewRoute, routePeople,
  create, list, detail, withdraw, resend, resubmit, financeReturn,
  approvalView, decide, decideInApp, waitingCount,
  uploadUrl, attachFile, fileUrl, deleteFile,
  submitLiquidation, returnLiquidation, postAdvance, postLiquidation,
  romiPreview, recordActuals, liveStamp,
  runReminders, rerouteOpen, scheduleReroute, setTargets, setTargetRange, headEdit, setTeamDepartment, targetCheck, clientTargets, clientActivity, commitmentSettings, setCommitmentMonths,
  mktgNo, liqNo, journalNotes, suggestedPic, exportGroups, _hashToken: hashToken, _clearCaches, _manilaDate: manilaDate
};

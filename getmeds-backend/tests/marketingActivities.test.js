/**
 * Marketing Activities (Dec 3, 2026).
 *
 *   MedRep files MKTG-#### → email approval step by step (Team Lead → Head → Final) → Finance posts
 *   the advance to Zoho Books (Reference# MKTG-####) → reminders → the requester files ONE liquidation
 *   with receipts → Finance posts it (Reference# LIQ-####) → closed.
 *
 * Zoho Books is the in-memory mock (ZOHO_MODE=mock). Approval emails are captured from sendMail.
 */
const request = require('supertest');
const app = require('../src/app');
const db = require('../src/db/database');
const notifications = require('../src/services/notificationService');
const svc = require('../src/services/marketingActivityService');
const { getBooks } = require('../src/integrations/zoho/booksClient');
const { assertZohoCallAllowed } = require('../src/integrations/zoho/zohoWriteLock');

async function loginAs(email) {
  const res = await request(app).post('/api/auth/login').send({ email, password: 'demo123' });
  if (res.status !== 200) throw new Error(`Login failed for ${email}`);
  return res.body.data.token;
}
const auth = (t) => ({ Authorization: `Bearer ${t}` });

const FORM = {
  department: 'MD TELESALES',
  activity_types: ['Breakfast', 'Product Presentation'],
  title: 'Breakfast Activity in Perpetual Succour Cebu',
  purpose: 'Introduce SugamaGet to the cardiology department.',
  description: 'Counterpain General and Christmas Sponsorship',
  target_client: 'Counterpain-affiliated doctors',
  target_location: 'Cebu',
  target_attendees: 90,
  start_date: '2026-12-10',
  end_date: '2026-12-12',
  particulars: [{ description: 'Breakfast for 90', qty: 1, price: 18000 }],
  roi_items: [{ product: 'SugamaGet', price: 90, qty: 2000 }],
  roi_remarks: '80 vials by January',
  bank_details: 'BDO 0000-0000-00 Juan dela Cruz'
};

describe('Marketing Activities', () => {
  let medrep, medrep2, finance, admin;
  let medrepId, tlId;
  let mails = [];
  const tokenFor = (email) => {
    const m = [...mails].reverse().find((x) => x.to === email && /ma-approval\//.test(x.text));
    if (!m) throw new Error(`No approval email to ${email}`);
    return m.text.match(/ma-approval\/([A-Za-z0-9_-]+)/)[1];
  };

  beforeAll(async () => {
    process.env.GETMEDS_MARKETING_ACTIVITIES = 'true';
    [medrep, medrep2, finance, admin] = await Promise.all([
      loginAs('medrep@getmeds.ph'), loginAs('medrep2@getmeds.ph'), loginAs('finance@getmeds.ph'), loginAs('admin@getmeds.ph')
    ]);
    medrepId = (await db.prepare("SELECT id FROM users WHERE email = 'medrep@getmeds.ph'").get()).id;
    const tl = await db.prepare(
      "INSERT INTO users (name, email, password_hash, role, approval_status) VALUES ('Julius Abucay', 'tl.ma@getmeds.ph', 'x', 'team_lead', 'approved')"
    ).run();
    tlId = tl.lastInsertRowid;
    await db.prepare('UPDATE users SET team_lead_id = ? WHERE id = ?').run(tlId, medrepId);
  });

  beforeEach(() => {
    mails = [];
    jest.spyOn(notifications, 'sendMail').mockImplementation(async (m) => { mails.push(m); return true; });
  });
  afterEach(() => { jest.restoreAllMocks(); delete process.env.ZOHO_DRY_RUN; });

  afterAll(async () => {
    await db.prepare("DELETE FROM notifications WHERE payload LIKE '%\"ma_id\"%'").run();
    await db.prepare('DELETE FROM ma_requests').run();
    await db.prepare('DELETE FROM ma_route_steps').run();
    await db.prepare('UPDATE users SET team_lead_id = NULL WHERE id = ?').run(medrepId);
    await db.prepare('DELETE FROM users WHERE id = ?').run(tlId);
    delete process.env.GETMEDS_MARKETING_ACTIVITIES;
  });

  const setDefaultRoute = () => request(app).put('/api/marketing/routes').set(auth(admin)).send({
    department: '*',
    steps: [
      { kind: 'team_lead', label: 'DSM / Team Lead' },
      { kind: 'fixed', label: 'Head', approver_name: 'Vanessa Escalderon', approver_email: 'vanessa@example.com' },
      { kind: 'fixed', label: 'Final approval', approver_name: 'Naresh', approver_email: 'Naresh@Example.com' }
    ]
  });

  const file = (body = FORM, who = medrep) => request(app).post('/api/marketing').set(auth(who)).send(body);
  const approve = (token, note) => request(app).post(`/api/ma-approvals/${token}`).send({ decision: 'approve', note });

  /** File and approve all the way to Finance. */
  async function approvedMa(form = FORM) {
    const res = await file(form);
    expect(res.status).toBe(200);
    const id = res.body.data.ma.id;
    for (const email of ['tl.ma@getmeds.ph', 'vanessa@example.com', 'naresh@example.com']) {
      expect((await approve(tokenFor(email))).status).toBe(200);
    }
    return id;
  }

  const LINES = (amount = 18000) => [
    { account_id: 'MOCK-ACC-ADV', debit_or_credit: 'debit', amount },
    { account_id: 'MOCK-ACC-BANK', debit_or_credit: 'credit', amount }
  ];

  it('is off unless switched on', async () => {
    process.env.GETMEDS_MARKETING_ACTIVITIES = 'false';
    const res = await request(app).get('/api/marketing').set(auth(medrep));
    process.env.GETMEDS_MARKETING_ACTIVITIES = 'true';
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('FEATURE_OFF');
  });

  it('refuses to file when no approvers are set, and only Admin sets them', async () => {
    const res = await file();
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('NO_ROUTE');
    const nope = await request(app).put('/api/marketing/routes').set(auth(medrep)).send({ department: '*', steps: [] });
    expect(nope.status).toBe(403);
    const bad = await request(app).put('/api/marketing/routes').set(auth(admin)).send({ department: '*', steps: [{ kind: 'fixed', label: 'Head', approver_name: 'V', approver_email: 'not-an-email' }] });
    expect(bad.status).toBe(400);
    expect((await setDefaultRoute()).status).toBe(200);
  });

  it('checks the form: Zoho department, description within Notes, dates, ROI', async () => {
    expect((await file({ ...FORM, department: 'Nope' })).status).toBe(400);
    const long = await file({ ...FORM, description: 'x'.repeat(501) });
    expect(long.status).toBe(400);
    expect(long.body.error.message).toMatch(/500/);
    expect((await file({ ...FORM, end_date: '2026-12-01' })).status).toBe(400);
    // Dec 4, 2026: products under Expected Return are optional; the ROMI just has nothing to work on.
    const noProducts = await file({ ...FORM, roi_items: [] });
    expect(noProducts.status).toBe(200);
    expect(noProducts.body.data.ma.roi_items).toEqual([]);
    expect((await file({ ...FORM, activity_types: [] })).status).toBe(400);
  });

  it('files MKTG-#### and walks the email approval chain; links decide once and only by POST', async () => {
    const res = await file();
    expect(res.status).toBe(200);
    const { ma, steps } = res.body.data;
    expect(ma.number).toMatch(/^MKTG-\d{4,}$/);
    expect(ma.liquidation_number).toBe(ma.number.replace('MKTG', 'LIQ'));
    expect(ma.total_requested).toBe(18000); // from the particulars
    expect(steps.map((s) => [s.label, s.approver_email, s.status])).toEqual([
      ['DSM / Team Lead', 'tl.ma@getmeds.ph', 'pending'],
      ['Head', 'vanessa@example.com', 'waiting'],
      ['Final approval', 'naresh@example.com', 'waiting']
    ]);
    expect(steps[0].token_hash).toBeUndefined(); // never leaves the server

    const t1 = tokenFor('tl.ma@getmeds.ph');
    // Opening the link (GET) only shows it — a mail scanner opening it decides nothing.
    const view = await request(app).get(`/api/ma-approvals/${t1}`);
    expect(view.status).toBe(200);
    expect(view.body.data.state).toBe('open');
    expect(view.body.data.ma.number).toBe(ma.number);
    expect(view.body.data.ma.bank_details).toBeUndefined();
    expect((await request(app).get(`/api/ma-approvals/${t1}`)).body.data.state).toBe('open');

    expect((await approve(t1)).status).toBe(200);
    const again = await approve(t1);
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe('ALREADY_DECIDED');
    expect((await request(app).get(`/api/ma-approvals/${t1}`)).body.data.state).toBe('decided');

    const t2 = tokenFor('vanessa@example.com');
    const noNote = await request(app).post(`/api/ma-approvals/${t2}`).send({ decision: 'reject' });
    expect(noNote.status).toBe(400);
    expect((await approve(t2)).status).toBe(200);
    expect((await approve(tokenFor('naresh@example.com'))).status).toBe(200);

    const d = await request(app).get(`/api/marketing/${ma.id}`).set(auth(medrep));
    expect(d.body.data.ma.status).toBe('for_finance');
    expect(d.body.data.steps.every((s) => s.status === 'approved' && s.decided_via === 'email')).toBe(true);
    expect(mails.some((m) => m.to === 'finance@getmeds.ph' && /To release/.test(m.subject))).toBe(true);
  });

  it('a rejection stops it and tells the requester why; the requester can edit and resubmit it', async () => {
    const res = await file();
    const id = res.body.data.ma.id;
    const r = await request(app).post(`/api/ma-approvals/${tokenFor('tl.ma@getmeds.ph')}`).send({ decision: 'reject', note: 'Budget too high' });
    expect(r.status).toBe(200);
    const d = await request(app).get(`/api/marketing/${id}`).set(auth(medrep));
    expect(d.body.data.ma.status).toBe('rejected');
    expect(d.body.data.ma.closed_note).toMatch(/Budget too high/);
    expect(d.body.data.steps.map((s) => s.status)).toEqual(['rejected', 'cancelled', 'cancelled']);
    expect(mails.some((m) => m.to === 'medrep@getmeds.ph' && /rejected/.test(m.subject))).toBe(true);
    // Dec 11, 2026: not final: the requester edits and resubmits it; approval starts again.
    expect(d.body.data.can.edit_and_resubmit).toBe(true);
    expect((await request(app).put(`/api/marketing/${id}/resubmit`).set(auth(medrep2)).send(FORM)).status).toBe(403);
    const again = await request(app).put(`/api/marketing/${id}/resubmit`).set(auth(medrep)).send({ ...FORM, title: 'Breakfast, smaller budget', resubmit_note: 'Halved it' });
    expect(again.status).toBe(200);
    expect(again.body.data.ma).toMatchObject({ status: 'pending_approval', round: 2, title: 'Breakfast, smaller budget', closed_note: null });
    expect(again.body.data.steps[0]).toMatchObject({ status: 'pending' });
    const ev = await db.prepare("SELECT note FROM ma_events WHERE ma_id = ? AND action = 'resubmitted'").get(id);
    expect(ev.note).toBe('Reopened after it was rejected; back to DSM / Team Lead (Julius Abucay): Halved it');
  });

  // Dec 11, 2026: after a rejection it goes back to whoever rejected it; earlier approvals stay.
  it('a resubmission after the Head rejected it goes back to the Head; the Team Lead\u2019s approval is kept', async () => {
    const res = await file();
    const id = res.body.data.ma.id;
    expect((await approve(tokenFor('tl.ma@getmeds.ph'))).status).toBe(200);
    expect((await request(app).post(`/api/ma-approvals/${tokenFor('vanessa@example.com')}`).send({ decision: 'reject', note: 'Use it for a product presentation' })).status).toBe(200);
    mails.length = 0;
    const again = await request(app).put(`/api/marketing/${id}/resubmit`).set(auth(medrep)).send({ ...FORM, title: 'Product presentation' });
    expect(again.status).toBe(200);
    expect(again.body.data.ma).toMatchObject({ status: 'pending_approval', round: 2 });
    expect(again.body.data.steps.map((s) => [s.label, s.status])).toEqual([['DSM / Team Lead', 'approved'], ['Head', 'pending'], ['Final approval', 'waiting']]);
    expect(again.body.data.steps[0].decision_note).toMatch(/kept when it was resubmitted after the rejection by Head/);
    // The Head gets the new link; the Team Lead is not asked again.
    expect(mails.some((m) => m.to === 'vanessa@example.com' && /ma-approval\//.test(m.text))).toBe(true);
    expect(mails.some((m) => m.to === 'tl.ma@getmeds.ph' && /ma-approval\//.test(m.text))).toBe(false);
    const ev = await db.prepare("SELECT note FROM ma_events WHERE ma_id = ? AND action = 'resubmitted'").get(id);
    expect(ev.note).toMatch(/back to Head \(Vanessa Escalderon\)\. Kept: DSM \/ Team Lead/);
  });

  it('expired, replaced and withdrawn links stop working', async () => {
    const res = await file();
    const id = res.body.data.ma.id;
    const old = tokenFor('tl.ma@getmeds.ph');
    const rs = await request(app).post(`/api/marketing/${id}/resend-approval`).set(auth(medrep));
    expect(rs.status).toBe(200);
    expect((await approve(old)).status).toBe(404); // replaced by the resent one
    const fresh = tokenFor('tl.ma@getmeds.ph');
    await db.prepare("UPDATE ma_approval_steps SET token_expires_at = '2000-01-01T00:00:00.000Z' WHERE ma_id = ? AND status = 'pending'").run(id);
    expect((await approve(fresh)).status).toBe(410);

    await request(app).post(`/api/marketing/${id}/resend-approval`).set(auth(medrep));
    const last = tokenFor('tl.ma@getmeds.ph');
    expect((await request(app).post(`/api/marketing/${id}/withdraw`).set(auth(medrep))).status).toBe(200);
    expect((await approve(last)).status).toBe(409);
    expect((await request(app).get(`/api/ma-approvals/${last}`)).body.data.state).toBe('closed');
    expect((await request(app).get('/api/ma-approvals/not-a-real-token-at-all-xxxxx')).body.data.state).toBe('invalid');
  });

  it("skips the requester's own step and steps with no Team Lead", async () => {
    await request(app).put('/api/marketing/routes').set(auth(admin)).send({
      department: 'STC',
      steps: [
        { kind: 'team_lead', label: 'DSM / Team Lead' },
        { kind: 'fixed', label: 'Head', approver_name: 'Maria', approver_email: 'medrep2@getmeds.ph' },
        { kind: 'fixed', label: 'Final approval', approver_name: 'Mhalou', approver_email: 'mhalou@example.com' }
      ]
    });
    const res = await file({ ...FORM, department: 'STC' }, medrep2); // medrep2 has no Team Lead and is the Head
    expect(res.status).toBe(200);
    expect(res.body.data.steps.map((s) => s.status)).toEqual(['skipped', 'skipped', 'pending']);
    expect(res.body.data.steps[0].skip_reason).toMatch(/no Team Lead/);
    expect(res.body.data.steps[1].skip_reason).toMatch(/own step/);
    // The department's own route is used, not the default.
    expect(res.body.data.steps[2].approver_email).toBe('mhalou@example.com');
  });

  it('only the requester, its approvers and Finance / Management / Admin can see it', async () => {
    const id = (await file()).body.data.ma.id;
    expect((await request(app).get(`/api/marketing/${id}`).set(auth(medrep2))).status).toBe(404);
    expect((await request(app).get(`/api/marketing/${id}`).set(auth(finance))).status).toBe(200);
    const mine = await request(app).get('/api/marketing?scope=mine').set(auth(medrep2));
    expect(mine.body.data.find((m) => m.id === id)).toBeUndefined();
    expect((await request(app).get('/api/marketing?scope=finance').set(auth(medrep))).status).toBe(403);
    // Dec 4, 2026: "All" is open to everyone but shows a MedRep only what they filed or approve.
    const allOther = await request(app).get('/api/marketing?scope=all').set(auth(medrep2));
    expect(allOther.status).toBe(200);
    expect(allOther.body.data.find((m) => m.id === id)).toBeUndefined();
    const allMine = await request(app).get('/api/marketing?scope=all').set(auth(medrep));
    expect(allMine.body.data.find((m) => m.id === id)).toBeDefined();
    const allFinance = await request(app).get('/api/marketing?scope=all').set(auth(finance));
    expect(allFinance.body.data.find((m) => m.id === id)).toBeDefined();
  });

  it('the person in charge is the requester; personnel included is picked from their team', async () => {
    await setDefaultRoute();
    // Juan's Team Lead is Julius (beforeAll); Maria is put under Julius too, so they are teammates.
    const mariaId = (await db.prepare("SELECT id FROM users WHERE email = 'medrep2@getmeds.ph'").get()).id;
    await db.prepare('UPDATE users SET team_lead_id = ? WHERE id = ?').run(tlId, mariaId);
    try {
      const team = await request(app).get('/api/marketing/team').set(auth(medrep));
      expect(team.status).toBe(200);
      expect(team.body.data.in_charge).toBe('Juan dela Cruz');
      const names = team.body.data.people.map((x) => x.name);
      expect(names).toEqual(expect.arrayContaining(['Julius Abucay', 'Maria Santos']));
      expect(names).not.toContain('Juan dela Cruz');
      expect(team.body.data.people[0]).toEqual({ name: 'Julius Abucay', role: 'Team Lead' }); // heads first

      const res = await file({ ...FORM, personnel_in_charge: 'Someone Else', personnel_included: ['Maria Santos', 'Dr. Guest', 'Maria Santos', ''] });
      expect(res.status).toBe(200);
      expect(res.body.data.ma.personnel_in_charge).toBe('Juan dela Cruz');
      expect(res.body.data.ma.personnel_included).toBe('Maria Santos, Dr. Guest');
    } finally {
      await db.prepare('UPDATE users SET team_lead_id = NULL WHERE id = ?').run(mariaId);
    }
  });

  it('an approver with a Getmeds account sees it on screen as well as by email, and can decide there', async () => {
    await request(app).put('/api/marketing/routes').set(auth(admin)).send({
      department: 'B2C',
      steps: [
        { kind: 'team_lead', label: 'DSM / Team Lead' },
        { kind: 'fixed', label: 'Head', approver_name: 'Maria', approver_email: 'MEDREP2@getmeds.ph' },
        { kind: 'fixed', label: 'Final approval', approver_name: 'Naresh', approver_email: 'naresh@example.com' }
      ]
    });
    const id = (await file({ ...FORM, department: 'B2C' })).body.data.ma.id;
    expect((await approve(tokenFor('tl.ma@getmeds.ph'))).status).toBe(200);

    // Head (medrep2) has an account: the email says so, and the bell has the notice.
    const mail = [...mails].reverse().find((m) => m.to === 'medrep2@getmeds.ph');
    expect(mail.text).toMatch(new RegExp(`/marketing/${id}`));
    const medrep2Id = (await db.prepare("SELECT id FROM users WHERE email = 'medrep2@getmeds.ph'").get()).id;
    const notice = await db.prepare("SELECT message, payload FROM notifications WHERE recipient_id = ? AND payload LIKE '%MA_APPROVAL%' ORDER BY id DESC LIMIT 1").get(medrep2Id);
    expect(JSON.parse(notice.payload)).toMatchObject({ ma_id: id, link: `/marketing/${id}` });
    expect(notice.message).toMatch(/Approval needed \(Head\)/);

    // It waits on them: count, list and the page's Approve / Reject.
    expect((await request(app).get('/api/marketing/waiting-count').set(auth(medrep2))).body.data.count).toBe(1);
    const waiting = await request(app).get('/api/marketing?scope=waiting').set(auth(medrep2));
    expect(waiting.body.data.map((m) => m.id)).toEqual([id]);
    const page = await request(app).get(`/api/marketing/${id}`).set(auth(medrep2));
    expect(page.body.data.can.decide).toBe(true);
    expect(page.body.data.my_step.label).toBe('Head');

    // Nobody else decides it: not the requester, not Finance.
    expect((await request(app).get(`/api/marketing/${id}`).set(auth(medrep))).body.data.can.decide).toBe(false);
    expect((await request(app).post(`/api/marketing/${id}/decide`).set(auth(medrep)).send({ decision: 'approve' })).status).toBe(409);
    expect((await request(app).post(`/api/marketing/${id}/decide`).set(auth(finance)).send({ decision: 'approve' })).status).toBe(409);
    expect((await request(app).post(`/api/marketing/${id}/decide`).set(auth(medrep2)).send({ decision: 'reject' })).status).toBe(400);

    const linkBefore = tokenFor('medrep2@getmeds.ph');
    const done = await request(app).post(`/api/marketing/${id}/decide`).set(auth(medrep2)).send({ decision: 'approve', note: 'Go' });
    expect(done.status).toBe(200);
    expect(done.body.data.can.decide).toBe(false);
    const head = done.body.data.steps.find((s) => s.label === 'Head');
    expect([head.status, head.decided_via, head.decision_note]).toEqual(['approved', 'app', 'Go']);
    // The emailed link for that step now says it is decided; it cannot decide again.
    expect((await approve(linkBefore)).status).toBe(409);
    expect((await request(app).get(`/api/ma-approvals/${linkBefore}`)).body.data.state).toBe('decided');
    expect((await request(app).get('/api/marketing/waiting-count').set(auth(medrep2))).body.data.count).toBe(0);
    // The next approver has no account: email only, as before.
    expect(mails.some((m) => m.to === 'naresh@example.com' && /ma-approval\//.test(m.text))).toBe(true);
    expect((await request(app).post(`/api/marketing/${id}/decide`).set(auth(medrep2)).send({ decision: 'approve' })).status).toBe(409);
  });

  it('Finance posts the advance to Zoho Books: balanced lines, MKTG reference, Notes = description', async () => {
    const id = await approvedMa();
    expect((await request(app).post(`/api/marketing/${id}/post-advance`).set(auth(medrep)).send({})).status).toBe(403);
    const unbalanced = await request(app).post(`/api/marketing/${id}/post-advance`).set(auth(finance)).send({
      company: 'Getmeds', lines: [{ account_id: 'MOCK-ACC-ADV', debit_or_credit: 'debit', amount: 18000 }, { account_id: 'MOCK-ACC-BANK', debit_or_credit: 'credit', amount: 17000 }]
    });
    expect(unbalanced.status).toBe(400);
    expect(unbalanced.body.error.code).toBe('NOT_BALANCED');
    expect((await request(app).post(`/api/marketing/${id}/post-advance`).set(auth(finance)).send({ lines: LINES() })).status).toBe(400); // no company
    const unknownAcct = await request(app).post(`/api/marketing/${id}/post-advance`).set(auth(finance)).send({
      company: '2MG', lines: [{ account_id: 'NOPE', debit_or_credit: 'debit', amount: 5 }, { account_id: 'MOCK-ACC-BANK', debit_or_credit: 'credit', amount: 5 }]
    });
    expect(unknownAcct.status).toBe(400);

    const ok = await request(app).post(`/api/marketing/${id}/post-advance`).set(auth(finance)).send({
      company: '2MG', pic: 'HOS | CAVITE', journal_date: '2026-12-03', lines: LINES()
    });
    expect(ok.status).toBe(200);
    const ma = ok.body.data.ma;
    expect(ma.status).toBe('advance_posted');
    expect(ma.advance_journal_number).toMatch(/^CA\d+$/); // Zoho's own numbering, not ours
    expect(ma.advance_amount).toBe(18000);
    expect(ma.company).toBe('2MG');
    const j = getBooks()._get(ma.advance_journal_id);
    expect(j.reference_number).toBe(ma.number);
    expect(j.notes).toBe(`${FORM.title}\n${FORM.description} - Juan dela Cruz`); // Dec 11, 2026
    expect(j.journal_date).toBe('2026-12-03');
    expect(j.custom_fields.map((c) => c.value)).toEqual(['MD TELESALES', '2MG', 'HOS | CAVITE']);
    expect(j.journal_number).toBeDefined();
    expect(j.line_items).toHaveLength(2);
    // Dec 4, 2026: the lines are kept, so the liquidation (and the next advance) start from these accounts.
    expect(ma.advance_lines.map((l) => [l.account_id, l.debit_or_credit])).toEqual(j.line_items.map((l) => [l.account_id, l.debit_or_credit]));
    const fo = await request(app).get('/api/marketing/finance-options').set(auth(finance));
    expect(fo.body.data.last_lines.advance.length).toBe(2);

    const twice = await request(app).post(`/api/marketing/${id}/post-advance`).set(auth(finance)).send({ company: '2MG', lines: LINES() });
    expect(twice.status).toBe(409);
    expect(mails.some((m) => m.to === 'medrep@getmeds.ph' && /released/.test(m.subject))).toBe(true);
  });

  it('a post in flight blocks a second one; a Zoho failure leaves it with Finance', async () => {
    const id = await approvedMa();
    await db.prepare('UPDATE ma_requests SET posting_claim_at = ? WHERE id = ?').run(new Date().toISOString(), id);
    const busy = await request(app).post(`/api/marketing/${id}/post-advance`).set(auth(finance)).send({ company: 'Getmeds', lines: LINES() });
    expect(busy.status).toBe(409);
    await db.prepare('UPDATE ma_requests SET posting_claim_at = NULL WHERE id = ?').run(id);

    const books = getBooks();
    jest.spyOn(books, 'createJournal').mockRejectedValueOnce(Object.assign(new Error('Zoho Books refused this app (no access).'), { missingScope: true }));
    const failed = await request(app).post(`/api/marketing/${id}/post-advance`).set(auth(finance)).send({ company: 'Getmeds', lines: LINES() });
    expect(failed.status).toBe(502);
    expect(failed.body.error.code).toBe('ZOHO_SCOPE_MISSING');
    const d = await db.prepare('SELECT status, posting_claim_at FROM ma_requests WHERE id = ?').get(id);
    expect(d).toEqual({ status: 'for_finance', posting_claim_at: null });
  });

  it('ZOHO_DRY_RUN records the journal without sending anything', async () => {
    const id = await approvedMa();
    process.env.ZOHO_DRY_RUN = 'true';
    const books = getBooks();
    const spy = jest.spyOn(books, 'createJournal');
    const res = await request(app).post(`/api/marketing/${id}/post-advance`).set(auth(finance)).send({ company: 'Getmeds', lines: LINES() });
    expect(res.status).toBe(200);
    expect(res.body.data.dry_run).toBe(true);
    expect(res.body.data.ma.advance_journal_number).toBe('DRY-RUN');
    expect(spy).not.toHaveBeenCalled();
  });

  it('liquidation: receipts first, filed once, Finance can return it, then posts LIQ-#### and closes', async () => {
    const id = await approvedMa();
    await request(app).post(`/api/marketing/${id}/post-advance`).set(auth(finance)).send({ company: 'Getmeds', lines: LINES() });

    expect((await request(app).post(`/api/marketing/${id}/liquidation`).set(auth(medrep2)).send({ amount_spent: 1 })).status).toBe(403);
    const noReceipts = await request(app).post(`/api/marketing/${id}/liquidation`).set(auth(medrep)).send({ amount_spent: 17500 });
    expect(noReceipts.status).toBe(400);
    expect(noReceipts.body.error.code).toBe('NO_RECEIPTS');
    // An uploaded receipt (storage itself is not under test here).
    await db.prepare("INSERT INTO ma_files (ma_id, kind, storage_path, file_name, content_type, file_size, uploaded_by) VALUES (?, 'liquidation', ?, 'receipt.pdf', 'application/pdf', 1000, ?)")
      .run(id, `marketing/${id}/liquidation/1-receipt.pdf`, medrepId);

    const filed = await request(app).post(`/api/marketing/${id}/liquidation`).set(auth(medrep)).send({ amount_spent: 17500, remarks: 'Fewer attendees' });
    expect(filed.status).toBe(200);
    expect(filed.body.data.ma.status).toBe('liquidation_submitted');
    expect(filed.body.data.liquidation.number).toMatch(/^LIQ-\d{4,}$/);
    expect((await request(app).post(`/api/marketing/${id}/liquidation`).set(auth(medrep)).send({ amount_spent: 1 })).status).toBe(409);

    const ret = await request(app).post(`/api/marketing/${id}/liquidation/return`).set(auth(finance)).send({ note: 'Receipt #3 is unreadable' });
    expect(ret.status).toBe(200);
    expect(ret.body.data.ma.status).toBe('advance_posted');
    expect(ret.body.data.liquidation.status).toBe('returned');
    expect(mails.some((m) => m.to === 'medrep@getmeds.ph' && /needs fixing/.test(m.subject))).toBe(true);

    expect((await request(app).post(`/api/marketing/${id}/liquidation`).set(auth(medrep)).send({ amount_spent: 17500 })).status).toBe(200);
    const posted = await request(app).post(`/api/marketing/${id}/post-liquidation`).set(auth(finance)).send({
      lines: [
        { account_id: 'MOCK-ACC-MKTG', debit_or_credit: 'debit', amount: 17500 },
        { account_id: 'MOCK-ACC-BANK', debit_or_credit: 'debit', amount: 500 },
        { account_id: 'MOCK-ACC-ADV', debit_or_credit: 'credit', amount: 18000 }
      ]
    });
    expect(posted.status).toBe(200);
    const { ma, liquidation } = posted.body.data;
    expect(ma.status).toBe('closed');
    expect(liquidation.status).toBe('posted');
    expect(liquidation.company).toBe('Getmeds'); // defaults to the advance's company
    const j = getBooks()._get(liquidation.journal_id);
    expect(j.reference_number).toBe(ma.liquidation_number);
    expect(j.notes).toBe(`${FORM.title}\n${FORM.description} - Juan dela Cruz`); // Dec 11, 2026
    expect(liquidation.journal_number).not.toBe(ma.advance_journal_number);
  });

  // Dec 11, 2026: on the due day (the end date), then every 2 days (9, 11, 13 …) until filed.
  it('reminds the requester on the due day, then every 2 days, until the liquidation is filed', async () => {
    const id = await approvedMa();
    await request(app).post(`/api/marketing/${id}/post-advance`).set(auth(finance)).send({ company: 'Getmeds', lines: LINES() });
    // Only this MKTG's mails: other MKTGs left in the test database get their own reminders.
    const no = (await db.prepare('SELECT ma_number FROM ma_requests WHERE id = ?').get(id)).ma_number;
    const mine = () => mails.filter((m) => /Liquidation due/.test(m.subject) && m.subject.includes(`-${String(no).padStart(4, '0')}`));
    const at = (ymd) => new Date(`${ymd}T02:00:00Z`); // 10 AM Manila
    await db.prepare('UPDATE ma_requests SET start_date = ?, end_date = ?, liq_last_reminded_at = NULL WHERE id = ?').run('2027-03-07', '2027-03-09', id);

    await svc.runReminders(at('2027-03-08'));
    expect(mine()).toHaveLength(0); // not due yet: nothing before the due day
    await svc.runReminders(at('2027-03-09'));
    await svc.runReminders(new Date('2027-03-09T08:00:00Z'));
    expect(mine()).toHaveLength(1); // the due day, once
    expect(mine()[0].text).toMatch(/Next reminder: 2027-03-11/);
    await svc.runReminders(at('2027-03-10'));
    expect(mine()).toHaveLength(1); // not the day after
    await svc.runReminders(at('2027-03-11'));
    expect(mine()).toHaveLength(2);
    await svc.runReminders(at('2027-03-12'));
    await svc.runReminders(at('2027-03-13'));
    expect(mine()).toHaveLength(3); // 9, 11, 13

    // Released after the due day: reminded at once, then back on the same days.
    await db.prepare('UPDATE ma_requests SET liq_last_reminded_at = NULL WHERE id = ?').run(id);
    await svc.runReminders(at('2027-03-14'));
    expect(mine()).toHaveLength(4);
    expect(mine()[3].text).toMatch(/Next reminder: 2027-03-15/);
    await svc.runReminders(at('2027-03-15'));
    expect(mine()).toHaveLength(5);

    const notice = await db.prepare("SELECT payload FROM notifications WHERE recipient_id = ? AND payload LIKE ? ORDER BY id DESC LIMIT 1").get(medrepId, `%"ma_id":${id}%`);
    expect(JSON.parse(notice.payload).link).toBe(`/marketing/${id}`);
  });

  // ── Dec 4, 2026: return for revision ────────────────────────────────────────

  const returnBy = (token, note) => request(app).post(`/api/ma-approvals/${token}`).send({ decision: 'return', note });
  const resubmit = (id, body = FORM, who = medrep) => request(app).put(`/api/marketing/${id}/resubmit`).set(auth(who)).send(body);
  const detailOf = async (id, who = medrep) => (await request(app).get(`/api/marketing/${id}`).set(auth(who))).body.data;

  it('an approver returns it with a note; the requester edits and resubmits; approvals start again from step 1', async () => {
    const id = (await file()).body.data.ma.id;
    expect((await approve(tokenFor('tl.ma@getmeds.ph'))).status).toBe(200);
    const headToken = tokenFor('vanessa@example.com');
    expect((await returnBy(headToken)).status).toBe(400); // a note is required

    const ret = await returnBy(headToken, 'Split the breakfast and the sponsorship');
    expect(ret.status).toBe(200);
    expect(ret.body.data.state).toBe('decided');
    expect(ret.body.data.step.status).toBe('returned');
    expect((await approve(headToken)).status).toBe(409); // that link has decided

    let d = await detailOf(id);
    expect(d.ma.status).toBe('returned');
    expect(d.ma.return_note).toBe('Split the breakfast and the sponsorship');
    expect(d.ma.returned_by_label).toMatch(/Head \(Vanessa/);
    expect(d.steps.map((s) => s.status)).toEqual(['approved', 'returned', 'cancelled']);
    expect(d.can.edit_and_resubmit).toBe(true);
    expect(d.can.withdraw).toBe(true);
    expect(mails.some((m) => m.to === 'medrep@getmeds.ph' && /returned for revision/.test(m.subject))).toBe(true);

    // Only the requester resubmits, and only a returned MA.
    expect((await resubmit(id, FORM, medrep2)).status).toBe(403);
    expect((await resubmit(id, { ...FORM, description: 'x'.repeat(501) })).status).toBe(400); // checked like a new form
    const again = await resubmit(id, { ...FORM, title: 'Breakfast only', particulars: [{ description: 'Breakfast for 90', qty: 1, price: 15000 }], resubmit_note: 'Split as asked' });
    expect(again.status).toBe(200);
    d = again.body.data;
    expect(d.ma.status).toBe('pending_approval');
    expect(d.ma.round).toBe(2);
    expect(d.ma.number).toBe((await detailOf(id)).ma.number); // same MKTG number
    expect(d.ma.title).toBe('Breakfast only');
    expect(d.ma.total_requested).toBe(15000);
    expect(d.ma.return_note).toBeNull();
    // A fresh round: the DSM, who approved in round 1, decides again.
    expect(d.steps.map((s) => [s.round, s.label, s.status])).toEqual([
      [2, 'DSM / Team Lead', 'pending'], [2, 'Head', 'waiting'], [2, 'Final approval', 'waiting']
    ]);
    expect((await resubmit(id)).status).toBe(409); // not returned any more

    // Round 1 is kept, not overwritten.
    const r1 = await db.prepare('SELECT status FROM ma_approval_steps WHERE ma_id = ? AND round = 1 ORDER BY step_order').all(id);
    expect(r1.map((s) => s.status)).toEqual(['approved', 'returned', 'cancelled']);

    for (const email of ['tl.ma@getmeds.ph', 'vanessa@example.com', 'naresh@example.com']) {
      expect((await approve(tokenFor(email))).status).toBe(200);
    }
    d = await detailOf(id);
    expect(d.ma.status).toBe('for_finance');
    // Everything is on the record, in order, with who / how / note.
    expect(d.history.map((e) => [e.round, e.action, e.actor_label, e.via])).toEqual([
      [1, 'submitted', 'Requester', 'app'],
      [1, 'approved', 'DSM / Team Lead', 'email'],
      [1, 'returned', 'Head', 'email'],
      [2, 'resubmitted', 'Requester', 'app'],
      [2, 'approved', 'DSM / Team Lead', 'email'],
      [2, 'approved', 'Head', 'email'],
      [2, 'approved', 'Final approval', 'email']
    ]);
    expect(d.history[2]).toEqual(expect.objectContaining({ actor_name: 'Vanessa Escalderon', note: 'Split the breakfast and the sponsorship' }));
    expect(d.history[3].note).toBe('Split as asked');
  });

  it('the trail has the same shape as an order trail: stages, states, and earlier rounds folded under "updates"', async () => {
    const id = (await file()).body.data.ma.id;
    await approve(tokenFor('tl.ma@getmeds.ph'));
    await returnBy(tokenFor('vanessa@example.com'), 'Lower the amount');
    let t = (await detailOf(id)).timeline;
    expect(t.stages.map((s) => [s.key, s.state])).toEqual([
      ['submitted', 'done'], ['step-1', 'done'], ['step-2', 'returned'], ['step-3', 'pending'],
      ['finance', 'pending'], ['liquidation_filed', 'pending'], ['closed', 'pending']
    ]);
    expect(t.stages[2].note).toMatch(/Lower the amount/);
    expect(t.stages[1]).toEqual(expect.objectContaining({ label: 'DSM / Team Lead · Julius Abucay', by: 'Julius Abucay', by_role: 'team_lead' }));
    expect(t.counts).toEqual(expect.objectContaining({ reached: 2, of: 7 }));

    await resubmit(id, { ...FORM, particulars: [{ description: 'Breakfast for 90', qty: 1, price: 12000 }] });
    t = (await detailOf(id)).timeline;
    expect(t.stages[0].label).toBe('Resubmitted · round 2');
    expect(t.stages.slice(1, 4).map((s) => s.state)).toEqual(['pending', 'pending', 'pending']);
    // Round 1 is not lost: it sits under the first stage as updates.
    const ups = t.stages[0].updates.map((u) => u.event_type);
    expect(ups).toEqual(expect.arrayContaining(['Submitted · Requester (round 1)', 'Approved · DSM / Team Lead (round 1)', 'Returned for revision · Head (round 1)']));
    expect(t.counts.updates).toBe(3);
  });

  it('Finance can return an approved MA before releasing it; it is recorded and goes through approval again', async () => {
    const id = await approvedMa();
    expect((await request(app).post(`/api/marketing/${id}/return`).set(auth(medrep)).send({ note: 'x' })).status).toBe(403);
    expect((await request(app).post(`/api/marketing/${id}/return`).set(auth(finance)).send({})).status).toBe(400);
    expect((await detailOf(id, finance)).can.return_to_requester).toBe(true);

    const r = await request(app).post(`/api/marketing/${id}/return`).set(auth(finance)).send({ note: 'Bank details are incomplete' });
    expect(r.status).toBe(200);
    expect(r.body.data.ma.status).toBe('returned');
    expect(r.body.data.ma.returned_by_label).toMatch(/^Finance \(/);
    expect(r.body.data.can.post_advance).toBe(false);
    const last = r.body.data.history[r.body.data.history.length - 1];
    expect(last).toEqual(expect.objectContaining({ action: 'returned_by_finance', actor_label: 'Finance', note: 'Bank details are incomplete' }));
    expect(mails.some((m) => m.to === 'medrep@getmeds.ph' && /returned by Finance/.test(m.subject))).toBe(true);
    // Nothing can be posted while it is back with the requester; and it cannot be returned twice.
    expect((await request(app).post(`/api/marketing/${id}/post-advance`).set(auth(finance)).send({ company: 'Getmeds', lines: LINES() })).status).toBe(409);
    expect((await request(app).post(`/api/marketing/${id}/return`).set(auth(finance)).send({ note: 'again' })).status).toBe(409);

    const again = await resubmit(id, { ...FORM, bank_details: 'BDO 1234-5678-90 Juan dela Cruz' });
    expect(again.body.data.ma.status).toBe('pending_approval');
    expect(again.body.data.steps[0].status).toBe('pending');
  });

  it('Finance cannot return once it has released the advance', async () => {
    const id = await approvedMa();
    await request(app).post(`/api/marketing/${id}/post-advance`).set(auth(finance)).send({ company: 'Getmeds', lines: LINES() });
    expect((await request(app).post(`/api/marketing/${id}/return`).set(auth(finance)).send({ note: 'too late' })).status).toBe(409);
    const d = await detailOf(id);
    expect(d.history.map((e) => e.action)).toContain('advance_posted');
  });

  it('a returned MA can be withdrawn instead, and that is recorded too', async () => {
    const id = (await file()).body.data.ma.id;
    await returnBy(tokenFor('tl.ma@getmeds.ph'), 'Wrong department');
    const w = await request(app).post(`/api/marketing/${id}/withdraw`).set(auth(medrep)).send({ note: 'Filing a new one' });
    expect(w.status).toBe(200);
    expect(w.body.data.ma.status).toBe('withdrawn');
    expect(w.body.data.history.map((e) => e.action)).toEqual(['submitted', 'returned', 'withdrawn']);
  });

  it('says problems plainly: no storage or database jargon reaches the screen', async () => {
    const id = (await file()).body.data.ma.id;
    const saved = { url: process.env.SUPABASE_URL, key: process.env.SUPABASE_SECRET_KEY };
    process.env.SUPABASE_URL = '';
    require('../src/services/paymentProofStorage')._resetClient();
    const up = await request(app).post(`/api/marketing/${id}/files/upload-url`).set(auth(medrep))
      .send({ kind: 'request', file_name: 'a.pdf', content_type: 'application/pdf', file_size: 100 });
    process.env.SUPABASE_URL = saved.url || '';
    require('../src/services/paymentProofStorage')._resetClient();
    expect(up.status).toBe(503);
    expect(up.body.error).toEqual({ code: 'UPLOAD_UNAVAILABLE', message: "Uploading files isn't available right now. Please try again later, or tell your Admin." });

    jest.spyOn(svc, 'detail').mockRejectedValueOnce(new Error('connect ECONNREFUSED 127.0.0.1:5432 SUPABASE_SECRET_KEY'));
    const boom = await request(app).get(`/api/marketing/${id}`).set(auth(medrep));
    expect(boom.status).toBe(500);
    expect(boom.body.error.code).toBe('INTERNAL_ERROR');
    expect(boom.body.error.message).toMatch(/^Something went wrong on our side\. .*reference: ERR-[A-Z0-9]{6}\.$/);
    expect(boom.body.error.message).not.toMatch(/ECONN|SUPABASE|5432/);
  });

  it('ROMI: cost snapshot at filing, costs only for Finance / Management / Admin, frozen at release, actual after liquidation', async () => {
    await setDefaultRoute();
    const sku = `ROMI-${Date.now()}`;
    const prod = await db.prepare(
      "INSERT INTO products (name, sku, unit_price, unit_cost, tax_percentage, is_active) VALUES ('RomiTest 500mg', ?, 800, 500, 0, 1)"
    ).run(sku);
    const noCost = await db.prepare(
      "INSERT INTO products (name, sku, unit_price, unit_cost, tax_percentage, is_active) VALUES ('RomiNoCost', ?, 100, NULL, 12, 1)"
    ).run(`${sku}-NC`);
    try {
      const form = {
        ...FORM,
        particulars: [{ description: 'Breakfast for 90', qty: 1, price: 22500 }],
        roi_items: [{ product: 'typed name is replaced', product_id: prod.lastInsertRowid, price: 800, qty: 500 }]
      };
      // The live preview is the same arithmetic, and a MedRep gets no cost figures from it.
      const prevRep = await request(app).post('/api/marketing/romi-preview').set(auth(medrep)).send(form);
      expect(prevRep.status).toBe(200);
      expect(prevRep.body.data.roas).toBe('17.78');
      expect(prevRep.body.data.romi_pct).toBeNull();
      expect(JSON.stringify(prevRep.body.data)).not.toMatch(/unit_cost|cogs/i);
      const prevFin = await request(app).post('/api/marketing/romi-preview').set(auth(finance)).send(form);
      expect(prevFin.body.data.romi_pct).toBe('566.67');

      expect((await file({ ...form, roi_items: [{ product: 'x', product_id: 99999999, price: 1, qty: 1 }] })).status).toBe(400);
      expect((await file({ ...form, roi_items: [{ ...form.roi_items[0], discount_pct: 120 }] })).status).toBe(400);

      const id = await approvedMa(form);
      // The cost changes after filing: the MKTG keeps the cost it was filed with.
      await db.prepare('UPDATE products SET unit_cost = 600 WHERE id = ?').run(prod.lastInsertRowid);

      const fin = (await request(app).get(`/api/marketing/${id}`).set(auth(finance))).body.data;
      expect(fin.ma.roi_items[0]).toMatchObject({ product: 'RomiTest 500mg', sku, unit_cost: 500, list_price: 800 });
      expect(fin.romi.projected).toMatchObject({ status: 'ok', romi_pct: '566.67', roas: '17.78', net_contribution: '127500.00', visibility: 'full' });

      const rep = (await request(app).get(`/api/marketing/${id}`).set(auth(medrep))).body.data;
      expect(rep.romi.projected).toMatchObject({ roas: '17.78', romi_pct: null, visibility: 'basic' });
      expect(JSON.stringify(rep)).not.toMatch(/"unit_cost"|expected_cogs|actual_results/);

      // The approver's emailed page shows the ROMI they decide on, without the cost.
      const id2 = (await file({ ...form, roi_items: [...form.roi_items, { product: 'x', product_id: noCost.lastInsertRowid, price: 100, qty: 10 }] })).body.data.ma.id;
      const view = (await request(app).get(`/api/ma-approvals/${tokenFor('tl.ma@getmeds.ph')}`)).body.data;
      expect(view.romi.status).toBe('incomplete'); // RomiNoCost has no cost: not taken as 0
      expect(view.romi.missing.join(' ')).toMatch(/RomiNoCost/);
      expect(JSON.stringify(view)).not.toMatch(/"unit_cost"|expected_cogs/);
      // The cost arrives later: it fills the ROMI in (not frozen yet), and is frozen at release.
      await db.prepare('UPDATE products SET unit_cost = 60 WHERE id = ?').run(noCost.lastInsertRowid);
      const now = (await request(app).get(`/api/marketing/${id2}`).set(auth(finance))).body.data.romi.projected;
      expect(now.status).toBe('ok');
      expect(now.lines[1].cost_source).toMatch(/not frozen/);
      await db.prepare('DELETE FROM ma_requests WHERE id = ?').run(id2);

      // Release: figures are frozen. Then the liquidation, then Finance records the actual sales.
      await request(app).post(`/api/marketing/${id}/post-advance`).set(auth(finance)).send({ company: 'Getmeds', lines: LINES(22500) });
      await db.prepare("INSERT INTO ma_files (ma_id, kind, storage_path, file_name, content_type, file_size, uploaded_by) VALUES (?, 'liquidation', ?, 'r.pdf', 'application/pdf', 10, ?)")
        .run(id, `marketing/${id}/liquidation/r.pdf`, medrepId);
      await request(app).post(`/api/marketing/${id}/liquidation`).set(auth(medrep)).send({ amount_spent: 20000 });
      const actualBody = { lines: [{ product: 'RomiTest 500mg', product_id: prod.lastInsertRowid, qty: 450, net_revenue: '360000', unit_cost: 500 }], note: 'From December sales' };
      expect((await request(app).put(`/api/marketing/${id}/actuals`).set(auth(medrep)).send(actualBody)).status).toBe(403);
      expect((await request(app).put(`/api/marketing/${id}/actuals`).set(auth(finance)).send({ lines: [{ product: 'x', qty: -1 }] })).status).toBe(400);
      const rec = await request(app).put(`/api/marketing/${id}/actuals`).set(auth(finance)).send(actualBody);
      expect(rec.status).toBe(200);
      expect(rec.body.data.romi.actual).toMatchObject({ status: 'ok', spent: '20000.00', gross_profit: '135000.00', romi_pct: '575.00' });
      expect(rec.body.data.romi.projected.romi_pct).toBe('566.67'); // projected stays as filed
      expect(rec.body.data.history.some((h) => h.action === 'actuals_recorded')).toBe(true);
      expect((await request(app).get(`/api/marketing/${id}`).set(auth(medrep))).body.data.romi.actual).toBeNull();
    } finally {
      await db.prepare('DELETE FROM ma_requests WHERE id IN (SELECT id FROM ma_requests WHERE roi_items LIKE ?)').run(`%${sku}%`);
      await db.prepare('DELETE FROM products WHERE id IN (?, ?)').run(prod.lastInsertRowid, noCost.lastInsertRowid);
    }
  });

  it('what the fund is for: a reimbursement needs bank details and a receipt before Finance can release it', async () => {
    await setDefaultRoute();
    const reimb = { ...FORM, request_type: 'reimbursement', bank_account_name: 'Juan dela Cruz', bank_name: 'BDO', bank_account_number: '0012-3456-7890' };
    expect((await file({ ...FORM, request_type: 'loan' })).status).toBe(400);
    const noBank = await file({ ...reimb, bank_account_number: '' });
    expect(noBank.status).toBe(400);
    expect(noBank.body.error.message).toMatch(/account number is required for a reimbursement/);
    expect((await file({ ...reimb, bank_account_number: '12ab' })).status).toBe(400);
    // A cash advance does not need bank details.
    const ca = await file({ ...FORM, request_type: 'cash_advance' });
    expect(ca.status).toBe(200);
    expect(ca.body.data.ma.request_type).toBe('cash_advance');

    const id = await approvedMa(reimb);
    const fin = (await request(app).get(`/api/marketing/${id}`).set(auth(finance))).body.data.ma;
    expect(fin).toMatchObject({ request_type: 'reimbursement', bank_account_name: 'Juan dela Cruz', bank_name: 'BDO', bank_account_number: '0012-3456-7890', receipts: 0 });
    expect(fin.bank_details).toBe('Juan dela Cruz · BDO · 0012-3456-7890');
    // Someone else who may see it (an approver) gets the number masked.
    const tlToken = await (async () => {
      await db.prepare("UPDATE users SET password_hash = (SELECT password_hash FROM users WHERE email = 'medrep@getmeds.ph') WHERE id = ?").run(tlId);
      return loginAs('tl.ma@getmeds.ph');
    })();
    const asApprover = (await request(app).get(`/api/marketing/${id}`).set(auth(tlToken))).body.data.ma;
    expect(asApprover.bank_account_number).toBe('•••• 7890');
    expect(JSON.stringify(asApprover)).not.toMatch(/0012-3456-7890/);

    // No receipt: Finance cannot release it.
    const blocked = await request(app).post(`/api/marketing/${id}/post-advance`).set(auth(finance)).send({ company: 'Getmeds', lines: LINES() });
    expect(blocked.status).toBe(409);
    expect(blocked.body.error.code).toBe('RECEIPT_REQUIRED');
    await db.prepare("INSERT INTO ma_files (ma_id, kind, storage_path, file_name, content_type, file_size, uploaded_by) VALUES (?, 'receipt', ?, 'or.pdf', 'application/pdf', 10, ?)")
      .run(id, `marketing/${id}/receipt/or.pdf`, medrepId);
    const ok = await request(app).post(`/api/marketing/${id}/post-advance`).set(auth(finance)).send({ company: 'Getmeds', lines: LINES() });
    expect(ok.status).toBe(200);
    // Dec 4, 2026: paid against its receipt, so it closes at once: no liquidation step, no reminders.
    expect(ok.body.data.ma.status).toBe('closed');
    expect(ok.body.data.can.submit_liquidation).toBe(false);
    const stages = ok.body.data.timeline.stages.map((st) => st.key);
    expect(stages).not.toContain('liquidation_filed');
    expect(ok.body.data.timeline.stages.find((st) => st.key === 'finance')).toMatchObject({ label: 'Reimbursed by Finance · closed', state: 'done' });
    expect((await request(app).post(`/api/marketing/${id}/liquidation`).set(auth(medrep)).send({ amount_spent: 1 })).status).toBe(409);
    expect(mails.some((m) => m.to === 'medrep@getmeds.ph' && /reimbursed/.test(m.subject) && /no liquidation is needed/.test(m.text))).toBe(true);
    // The actual ROMI counts what was reimbursed as the spend.
    const fin2 = (await request(app).get(`/api/marketing/${id}`).set(auth(finance))).body.data;
    expect(fin2.romi.actual.spent).toBe('18000.00');
    expect(fin2.can.record_actuals).toBe(true);
  });

  it('sponsorship: acknowledgement letter required; paid directly when bank is given (receipt follows, no liquidation), else liquidated', async () => {
    await setDefaultRoute();
    const ack = (id) => db.prepare("INSERT INTO ma_files (ma_id, kind, storage_path, file_name, content_type, file_size, uploaded_by) VALUES (?, 'acknowledgement', ?, 'ack.pdf', 'application/pdf', 10, ?)")
      .run(id, `marketing/${id}/acknowledgement/ack.pdf`, medrepId);
    const post = (id) => request(app).post(`/api/marketing/${id}/post-advance`).set(auth(finance)).send({ company: 'Getmeds', lines: LINES() });

    // Bank is optional, but all or nothing.
    expect((await file({ ...FORM, request_type: 'sponsorship', bank_name: 'BPI' })).status).toBe(400);

    // 1. No bank details: released like a cash advance, liquidated as usual.
    const a = await approvedMa({ ...FORM, request_type: 'sponsorship' });
    const noAck = await post(a);
    expect(noAck.status).toBe(409);
    expect(noAck.body.error.code).toBe('ACK_REQUIRED');
    await ack(a);
    const ra = await post(a);
    expect(ra.status).toBe(200);
    expect(ra.body.data.ma.status).toBe('advance_posted');
    expect(ra.body.data.ma.no_liquidation).toBe(false);

    // 2. With the sponsored party's bank: paid directly, waits for their receipt, no liquidation.
    const b = await approvedMa({ ...FORM, request_type: 'sponsorship', bank_account_name: 'Cebu Doctors Society', bank_name: 'BPI', bank_account_number: '1234567890' });
    await ack(b);
    const rb = await post(b);
    expect(rb.status).toBe(200);
    expect(rb.body.data.ma.status).toBe('awaiting_receipt');
    expect(rb.body.data.ma.no_liquidation).toBe(true);
    expect(rb.body.data.timeline.stages.map((st) => st.key)).not.toContain('liquidation_filed');
    expect(rb.body.data.timeline.stages.find((st) => st.key === 'finance').label).toBe('Paid to the sponsored party by Finance');
    expect(rb.body.data.timeline.stages.find((st) => st.key === 'closed')).toMatchObject({ label: 'Receipt received · closed', state: 'pending' });
    expect(mails.some((m) => /paid to Cebu Doctors Society/.test(m.subject) && /No liquidation is needed/.test(m.text))).toBe(true);
    expect((await request(app).post(`/api/marketing/${b}/liquidation`).set(auth(medrep)).send({ amount_spent: 1 })).status).toBe(409);
    expect(rb.body.data.can.add_receipt).toBe(true);
    // Weekly nudge while the receipt is outstanding.
    await db.prepare("UPDATE ma_requests SET advance_posted_at = ? WHERE id = ?").run(new Date(Date.now() - 8 * 86400e3).toISOString(), b);
    mails = [];
    await svc.runReminders(new Date());
    expect(mails.some((m) => /receipt still to follow/.test(m.subject))).toBe(true);
    // The receipt arrives: it closes.
    const up = await request(app).post(`/api/marketing/${b}/files`).set(auth(medrep))
      .send({ kind: 'receipt', storage_path: `marketing/${b}/receipt/or.pdf`, file_name: 'or.pdf', content_type: 'application/pdf', file_size: 1000 });
    expect(up.status).toBe(200);
    expect(up.body.data.ma.status).toBe('closed');
    expect(up.body.data.timeline.stages.find((st) => st.key === 'closed').state).toBe('done');
    expect(up.body.data.history.some((h) => h.action === 'receipt_received')).toBe(true);
  });

  it('approval chain from the team structure: Team Lead and Head filled in per requester, department mapping, preview', async () => {
    const mk = async (name, email, role) => (await db.prepare(
      "INSERT INTO users (name, email, password_hash, role, approval_status) VALUES (?, ?, 'x', ?, 'approved')").run(name, email, role)).lastInsertRowid;
    const headId = await mk('Javed Head', 'javed.ma@getmeds.ph', 'management');
    const leadId = await mk('Honey Lead', 'honey.ma@getmeds.ph', 'team_lead');
    const mariaId = (await db.prepare("SELECT id FROM users WHERE email = 'medrep2@getmeds.ph'").get()).id;
    const ch = (await db.prepare("INSERT INTO sales_channels (name, head_name, head_user_id, sort_order) VALUES ('RX · STC', 'Javed', ?, 900)").run(headId)).lastInsertRowid;
    const mg = (await db.prepare("INSERT INTO sales_managers (channel_id, name, user_id, sort_order) VALUES (?, 'Honey', ?, 1)").run(ch, leadId)).lastInsertRowid;
    await db.prepare("INSERT INTO sales_territories (manager_id, zoho_salesperson, sort_order) VALUES (?, 'STC | MARIA TEST', 1)").run(mg);
    await db.prepare("INSERT INTO user_salespersons (user_id, salesperson, is_primary) VALUES (?, 'STC | MARIA TEST', 1)").run(mariaId);
    // Routes of single departments from earlier tests would win over the default route used here.
    const ownRoutes = await db.prepare("SELECT department, step_order, label, kind, approver_name, approver_email FROM ma_route_steps WHERE department <> '*'").all();
    await db.prepare("DELETE FROM ma_route_steps WHERE department <> '*'").run();
    try {
      // The default route uses the two automatic steps, then a set final approver.
      const put = await request(app).put('/api/marketing/routes').set(auth(admin)).send({ department: '*', steps: [
        { kind: 'team_lead', label: 'DSM / Team Lead' }, { kind: 'head', label: 'Head' },
        { kind: 'fixed', label: 'Final approval', approver_name: 'Naresh', approver_email: 'naresh@example.com' }] });
      expect(put.status).toBe(200);
      expect(put.body.data.department_map.STC).toMatchObject({ label: 'STC', head_name: 'Javed Head', auto: true });
      expect(put.body.data.department_map['MODERN TRADE'].auto).toBe(true);

      // 1. A salesperson in the structure: their Team Lead (from the territory) → their Head → final.
      const maria = await file({ ...FORM, department: 'STC' }, medrep2);
      expect(maria.status).toBe(200);
      const ms = maria.body.data.steps.map((x) => [x.label, x.approver_name, x.status]);
      expect(ms).toEqual([['DSM / Team Lead', 'Honey Lead', 'pending'], ['Head', 'Javed Head', 'waiting'], ['Final approval', 'Naresh', 'waiting']]);
      // Her form starts on the department of her own sub-division.
      expect((await request(app).get('/api/marketing/options').set(auth(medrep2))).body.data.suggested_department).toBe('STC');

      // 2. Not in the structure: Team Lead from the account, Head from the department's sub-division.
      const juan = await file({ ...FORM, department: 'STC' });
      expect(juan.body.data.steps.map((x) => x.approver_name)).toEqual(['Julius Abucay', 'Javed Head', 'Naresh']);
      // A department with no sub-division and no placement: the Head step is skipped, with the reason.
      const other = await file({ ...FORM, department: 'Finance' });
      const headStep = other.body.data.steps.find((x) => x.label === 'Head');
      expect(headStep.status).toBe('skipped');
      expect(headStep.skip_reason).toMatch(/not matched to a sub-division/);

      // 3. Admin changes the match: Finance → RX · STC; then back to automatic.
      const map = await request(app).put('/api/marketing/routes/department-map').set(auth(admin)).send({ department: 'Finance', sub_division_id: ch });
      expect(map.status).toBe(200);
      expect(map.body.data.department_map.Finance).toMatchObject({ label: 'STC', auto: false });
      expect((await file({ ...FORM, department: 'Finance' })).body.data.steps.find((x) => x.label === 'Head').approver_name).toBe('Javed Head');
      expect((await request(app).put('/api/marketing/routes/department-map').set(auth(medrep)).send({ department: 'Finance', sub_division_id: ch })).status).toBe(403);
      await request(app).put('/api/marketing/routes/department-map').set(auth(admin)).send({ department: 'Finance', sub_division_id: 'auto' });

      // 4. Preview: the same chain, with where each name came from.
      const pv = await request(app).get(`/api/marketing/routes/preview?department=STC&user_id=${mariaId}`).set(auth(admin));
      expect(pv.status).toBe(200);
      expect(pv.body.data.placed_in).toEqual({ sub_division: 'STC', as: 'salesperson' });
      expect(pv.body.data.steps[0]).toMatchObject({ name: 'Honey Lead', source: 'Team Lead in STC' });
      expect(pv.body.data.steps[1]).toMatchObject({ name: 'Javed Head', source: 'Head of STC' });
      // The Team Lead filing: no Team Lead above them, so that step is skipped; the Head is theirs.
      const pvLead = await request(app).get(`/api/marketing/routes/preview?department=STC&user_id=${leadId}`).set(auth(admin));
      expect(pvLead.body.data.steps[0].skip).toBeTruthy();
      expect(pvLead.body.data.steps[1].name).toBe('Javed Head');
      // The Head filing: their own Head step is skipped.
      const pvHead = await request(app).get(`/api/marketing/routes/preview?department=STC&user_id=${headId}`).set(auth(admin));
      expect(pvHead.body.data.steps[1].skip).toBe("The requester's own step.");
      expect((await request(app).get('/api/marketing/routes/people').set(auth(admin))).body.data.length).toBeGreaterThan(0);

      // 5. Steps by who files, and the sub-division's approver (Management (Approval) in User Management).
      const veroId = await mk('Veronica Approver', 'veronica.ma@getmeds.ph', 'management');
      await db.prepare("INSERT INTO sales_channel_approvers (channel_id, name, user_id, sort_order) VALUES (?, 'Veronica', ?, 1)").run(ch, veroId);
      const lv = await request(app).put('/api/marketing/routes').set(auth(admin)).send({ department: '*', steps: [
        { kind: 'team_lead', label: 'Team Lead', applies_to: ['salesperson'] },
        { kind: 'head', label: 'Head', applies_to: ['salesperson', 'team_lead'] },
        { kind: 'division_approver', label: 'Division approver', applies_to: ['head'] },
        { kind: 'fixed', label: 'Final approval', approver_name: 'Naresh', approver_email: 'naresh@example.com', applies_to: ['salesperson', 'team_lead', 'head', 'other'] }] });
      expect(lv.status).toBe(200);
      expect(lv.body.data.routes['*'].map((x) => x.applies_to)).toEqual([['salesperson'], ['salesperson', 'team_lead'], ['head'], []]);
      const chainOf = async (uid) => (await request(app).get(`/api/marketing/routes/preview?department=STC&user_id=${uid}`).set(auth(admin))).body.data;
      const asRep = await chainOf(mariaId);
      expect(asRep.level).toBe('salesperson');
      expect(asRep.steps.map((x) => x.name)).toEqual(['Honey Lead', 'Javed Head', 'Naresh']);
      const asLead = await chainOf(leadId);
      expect(asLead.level).toBe('team_lead');
      expect(asLead.steps.map((x) => x.label)).toEqual(['Head', 'Final approval']); // no Team Lead step at all
      const asHead = await chainOf(headId);
      expect(asHead.level).toBe('head');
      expect(asHead.steps.map((x) => [x.label, x.name, x.source])).toEqual([
        ['Division approver', 'Veronica Approver', 'Approver of STC (Management)'], ['Final approval', 'Naresh', null]]);
      // Filing for real follows the same chain.
      const headTok = await (async () => {
        await db.prepare("UPDATE users SET password_hash = (SELECT password_hash FROM users WHERE email = 'medrep@getmeds.ph') WHERE id = ?").run(headId);
        return loginAs('javed.ma@getmeds.ph');
      })();
      const byHead = await file({ ...FORM, department: 'STC' }, headTok);
      expect(byHead.status).toBe(200);
      expect(byHead.body.data.steps.map((x) => x.approver_name)).toEqual(['Veronica Approver', 'Naresh']);
      // A level with no step at all is refused plainly.
      await request(app).put('/api/marketing/routes').set(auth(admin)).send({ department: '*', steps: [{ kind: 'team_lead', label: 'Team Lead', applies_to: ['salesperson'] }] });
      const none = await file({ ...FORM, department: 'STC' }, headTok);
      expect(none.status).toBe(400);
      expect(none.body.error.message).toMatch(/No approval step is set for a Head's request/);
      await db.prepare('DELETE FROM sales_channel_approvers WHERE channel_id = ?').run(ch);
      await db.prepare('DELETE FROM ma_requests').run();
      await db.prepare('DELETE FROM notifications WHERE recipient_id = ?').run(veroId);
      await db.prepare('DELETE FROM users WHERE id = ?').run(veroId);
    } finally {
      await db.prepare("DELETE FROM user_salespersons WHERE salesperson = 'STC | MARIA TEST'").run();
      await db.prepare('DELETE FROM sales_territories WHERE manager_id = ?').run(mg);
      await db.prepare('DELETE FROM sales_managers WHERE id = ?').run(mg);
      await db.prepare('DELETE FROM ma_department_channels').run();
      await db.prepare('DELETE FROM ma_requests').run();
      await db.prepare('DELETE FROM sales_channels WHERE id = ?').run(ch);
      await db.prepare('DELETE FROM notifications WHERE recipient_id IN (?, ?)').run(headId, leadId);
      for (const r of ownRoutes) {
        await db.prepare('INSERT INTO ma_route_steps (department, step_order, label, kind, approver_name, approver_email) VALUES (?, ?, ?, ?, ?, ?)')
          .run(r.department, r.step_order, r.label, r.kind, r.approver_name, r.approver_email);
      }
      await db.prepare('DELETE FROM users WHERE id IN (?, ?)').run(headId, leadId);
    }
  });

  it('live screens: the stamp changes when something happens, and only then', async () => {
    await setDefaultRoute();
    const stamp = async () => (await request(app).get('/api/marketing/stamp').set(auth(medrep))).body.data.stamp;
    const s0 = await stamp();
    expect(s0).toMatch(/^[0-9a-f]{16}$/);
    expect(await stamp()).toBe(s0); // nothing happened
    const id = (await file()).body.data.ma.id;
    const s1 = await stamp();
    expect(s1).not.toBe(s0); // filed
    await approve(tokenFor('tl.ma@getmeds.ph'));
    const s2 = await stamp();
    expect(s2).not.toBe(s1); // a decision by someone else
    await request(app).post(`/api/marketing/${id}/withdraw`).set(auth(medrep)).send({});
    expect(await stamp()).not.toBe(s2);
    expect((await request(app).get('/api/marketing/stamp')).status).toBe(401);
  });

  it('the Zoho write lock allows the two journal writes and nothing else new', () => {
    expect(() => assertZohoCallAllowed('POST', '/journals')).not.toThrow();
    expect(() => assertZohoCallAllowed('POST', '/journals/123/attachment')).not.toThrow();
    expect(() => assertZohoCallAllowed('PUT', '/journals/123')).toThrow();
    expect(() => assertZohoCallAllowed('DELETE', '/journals/123')).toThrow();
  });

  // Dec 5, 2026: an MA still waiting for approval follows a change in the team structure.
  it("re-routes an open MA when the requester's Team Lead changes; approved steps stay", async () => {
    const res = await file();
    expect(res.status).toBe(200);
    const id = res.body.data.ma.id;
    const oldToken = tokenFor('tl.ma@getmeds.ph');
    const tl2 = (await db.prepare(
      "INSERT INTO users (name, email, password_hash, role, approval_status) VALUES ('Claire Gallana', 'tl2.ma@getmeds.ph', 'x', 'team_lead', 'approved')"
    ).run()).lastInsertRowid;
    try {
      // Nothing changed yet: nothing to do.
      expect((await svc.rerouteOpen()).changed.find((c) => c.id === id)).toBeUndefined();

      await db.prepare('UPDATE users SET team_lead_id = ? WHERE id = ?').run(tl2, medrepId);
      mails = [];
      const out = await svc.rerouteOpen();
      const mine = out.changed.find((c) => c.id === id);
      expect(mine).toBeTruthy();
      expect(mine.was).toMatch(/Julius Abucay/);
      expect(mine.now).toMatch(/Claire Gallana/);

      const steps = await db.prepare('SELECT label, approver_email, status FROM ma_approval_steps WHERE ma_id = ? ORDER BY step_order').all(id);
      expect(steps[0]).toMatchObject({ approver_email: 'tl2.ma@getmeds.ph', status: 'pending' });
      expect(steps.map((x) => x.approver_email)).not.toContain('tl.ma@getmeds.ph');
      // The old link no longer decides; the new Team Lead got their own.
      expect((await approve(oldToken)).status).not.toBe(200);
      // The email goes out just after the change commits.
      for (let i = 0; i < 50 && !mails.some((m) => m.to === 'tl2.ma@getmeds.ph'); i += 1) await new Promise((r) => setTimeout(r, 20));
      expect((await approve(tokenFor('tl2.ma@getmeds.ph'))).status).toBe(200);
      const ev = await db.prepare("SELECT note FROM ma_events WHERE ma_id = ? AND action = 'rerouted'").get(id);
      expect(ev.note).toMatch(/Was: .*Julius Abucay.*Now: .*Claire Gallana/);

      // Team Lead approved; a later change of Team Lead does not undo that or ask again.
      await db.prepare('UPDATE users SET team_lead_id = ? WHERE id = ?').run(tlId, medrepId);
      await svc.rerouteOpen();
      const after = await db.prepare('SELECT label, approver_email, status FROM ma_approval_steps WHERE ma_id = ? ORDER BY step_order').all(id);
      expect(after.filter((x) => x.status === 'approved').map((x) => x.approver_email)).toEqual(['tl2.ma@getmeds.ph']);
      expect(after.map((x) => x.approver_email)).not.toContain('tl.ma@getmeds.ph');
      expect(after.find((x) => x.status === 'pending').approver_email).toBe('vanessa@example.com');
    } finally {
      await db.prepare('UPDATE users SET team_lead_id = ? WHERE id = ?').run(tlId, medrepId);
      await db.prepare('UPDATE ma_approval_steps SET approver_user_id = NULL WHERE approver_user_id = ?').run(tl2);
      await db.prepare('DELETE FROM notifications WHERE recipient_id = ?').run(tl2);
      await db.prepare('DELETE FROM users WHERE id = ?').run(tl2);
    }
  });

  // Dec 5, 2026: target clients tagged from Customers, on filing and afterwards.
  it('tags target clients from Customers, keeps their names, and lets the requester change them', async () => {
    const c1 = (await db.prepare("INSERT INTO customers (name, type, category) VALUES ('Tag Test Hospital', 'credit', 'hospital')").run()).lastInsertRowid;
    const c2 = (await db.prepare("INSERT INTO customers (name, type, category) VALUES ('Dr. Tag Test', 'credit', 'doctor')").run()).lastInsertRowid;
    try {
      // Dec 7, 2026: each client with its amount and commitment date; they add up to fund × 10 (₱180,000).
      // The commitment date is not typed: end date (Dec 12) + 3 months (the default) = Mar 12, 2027.
      const tag = (customer_id, target_amount, commitment_date) => ({ customer_id, target_amount, commitment_date });
      expect((await file({ ...FORM, target_customers: [tag(c1, '100000'), tag(c1, '80000')] })).status).toBe(400);
      // No amounts: the ₱180,000 expected return is split evenly.
      const split = await file({ ...FORM, target_customers: [c1, c2] });
      expect(split.body.data.ma.target_customers.map((t) => t.target_amount)).toEqual(['90000.00', '90000.00']);
      // Dec 9, 2026: the target client line comes from the tagged clients; one of the two is required.
      expect(split.body.data.ma.target_client).toBe('Tag Test Hospital, Dr. Tag Test');
      const noTarget = await file({ ...FORM, target_client: '', target_customers: [] });
      expect(noTarget.status).toBe(400);
      expect(noTarget.body.error.message).toBe('Tag at least one target client.');
      const short = await file({ ...FORM, target_customers: [tag(c1, '100000'), tag(c2, '50000')] });
      expect(short.status).toBe(400);
      expect(short.body.error.message).toMatch(/add up to ₱150,000\.00; the expected return is ₱180,000\.00/);
      const res = await file({ ...FORM, target_customers: [tag(c1, '100000'), tag(c2, '80000', '2027-02-28')] });
      expect(res.status).toBe(200);
      const ma = res.body.data.ma;
      expect(ma.target_customers).toEqual([
        { customer_id: c1, name: 'Tag Test Hospital', category: 'hospital', target_amount: '100000.00', commitment_date: '2027-03-12' },
        { customer_id: c2, name: 'Dr. Tag Test', category: 'doctor', target_amount: '80000.00', commitment_date: '2027-03-12' }
      ]);
      expect(res.body.data.can.tag_targets).toBe(true);
      expect(res.body.data.client_targets.rows.map((r) => r.status)).toEqual(['not_released', 'not_released']);

      expect((await file({ ...FORM, target_customers: [tag(999999999, '180000')] })).status).toBe(400);

      const put = (body, who = medrep) => request(app).put(`/api/marketing/${ma.id}/targets`).set(auth(who)).send(body);
      const only = await put({ target_customers: [tag(c2, '180000')] });
      expect(only.status).toBe(200);
      expect(only.body.data.ma.target_customers.map((t) => t.customer_id)).toEqual([c2]);
      expect((await put({ target_customers: [tag(c1, '180000')] }, medrep2)).status).toBe(403);
      const ev = await db.prepare("SELECT note FROM ma_events WHERE ma_id = ? AND action = 'targets_tagged'").get(ma.id);
      expect(ev.note).toMatch(/Dr\. Tag Test ₱180,000\.00 by 2027-03-12 .*was: Tag Test Hospital ₱100,000\.00 by 2027-03-12, Dr\. Tag Test/);
    } finally {
      await db.prepare('DELETE FROM customers WHERE id IN (?, ?)').run(c1, c2);
    }
  });

  // Dec 7, 2026: the Head finalizes the fund: approves a different amount, saying why.
  it('lets the Head approve a different fund with a reason; the targets follow it and the requested amount is kept', async () => {
    const c1 = (await db.prepare("INSERT INTO customers (name, type, category) VALUES ('Fund Test Hospital', 'credit', 'hospital')").run()).lastInsertRowid;
    const c2 = (await db.prepare("INSERT INTO customers (name, type, category) VALUES ('Dr. Fund Test', 'credit', 'doctor')").run()).lastInsertRowid;
    try {
      const res = await file({ ...FORM, target_customers: [{ customer_id: c1, target_amount: '100000' }, { customer_id: c2, target_amount: '80000' }] });
      expect(res.status).toBe(200);
      const id = res.body.data.ma.id;
      const t1 = tokenFor('tl.ma@getmeds.ph');
      expect((await request(app).get(`/api/ma-approvals/${t1}`)).body.data.step.can_adjust_fund).toBe(false);
      const tlTry = await request(app).post(`/api/ma-approvals/${t1}`).send({ decision: 'approve', note: 'less', approved_amount: 5000 });
      expect(tlTry.status).toBe(403);
      expect((await approve(t1)).status).toBe(200);

      const t2 = tokenFor('vanessa@example.com');
      expect((await request(app).get(`/api/ma-approvals/${t2}`)).body.data.step.can_adjust_fund).toBe(true);
      expect((await request(app).post(`/api/ma-approvals/${t2}`).send({ decision: 'approve', approved_amount: 5000 })).status).toBe(400);
      const ok = await request(app).post(`/api/ma-approvals/${t2}`).send({ decision: 'approve', note: 'Make it closed at 5,000 only.', approved_amount: 5000 });
      expect(ok.status).toBe(200);
      expect(ok.body.data.ma).toMatchObject({ total_requested: 5000, original_requested: 18000, fund_change_note: 'Make it closed at 5,000 only.' });

      // The last approver after a Head cannot change it again.
      expect((await request(app).get(`/api/ma-approvals/${tokenFor('naresh@example.com')}`)).body.data.step.can_adjust_fund).toBe(false);
      const d = (await request(app).get(`/api/marketing/${id}`).set(auth(medrep))).body.data;
      // 50,000 expected now, in the same shares as 100,000 : 80,000.
      expect(d.ma.target_customers.map((t) => t.target_amount)).toEqual(['27777.77', '22222.23']);
      expect(d.history.find((e) => e.action === 'fund_changed').note).toBe('Fund changed from ₱18,000.00 to ₱5,000.00: Make it closed at 5,000 only.');
      expect(mails.some((m) => /fund approved at ₱5,000\.00/.test(m.subject))).toBe(true);
    } finally {
      await db.prepare('DELETE FROM customers WHERE id IN (?, ?)').run(c1, c2);
    }
  });

  // Dec 7, 2026: the Head edits the request while it waits on them; the requester is told every step.
  it('lets the Head edit the request with a reason, field by field in the history, and tells the requester', async () => {
    const hash = (await db.prepare("SELECT password_hash FROM users WHERE email = 'medrep@getmeds.ph'").get()).password_hash;
    const vid = (await db.prepare("INSERT INTO users (name, email, password_hash, role, approval_status) VALUES ('Vanessa Escalderon', 'vanessa@example.com', ?, 'team_lead', 'approved')").run(hash)).lastInsertRowid;
    try {
      const head = await loginAs('vanessa@example.com');
      const res = await file();
      const id = res.body.data.ma.id;
      const body = { ...FORM, title: 'Breakfast, smaller', total_requested: 12000, particulars: [], edit_note: 'Smaller group.' };
      // Not their turn yet (the Team Lead decides first).
      expect((await request(app).put(`/api/marketing/${id}/head-edit`).set(auth(head)).send(body)).status).toBe(403);
      const tlToken = tokenFor('tl.ma@getmeds.ph');
      mails.length = 0;
      expect((await approve(tlToken, 'Fine by me')).status).toBe(200);
      expect(mails.some((m) => m.to === 'medrep@getmeds.ph' && /approved by .*: "Fine by me"/.test(m.text))).toBe(true);

      const view = (await request(app).get(`/api/marketing/${id}`).set(auth(head))).body.data;
      expect(view.my_step).toMatchObject({ label: 'Head', can_adjust_fund: true });
      expect((await request(app).put(`/api/marketing/${id}/head-edit`).set(auth(head)).send({ ...body, edit_note: '' })).status).toBe(400);
      // The Team Lead (not the Head) cannot.
      const ed = await request(app).put(`/api/marketing/${id}/head-edit`).set(auth(head)).send(body);
      expect(ed.status).toBe(200);
      expect(ed.body.data.ma).toMatchObject({ title: 'Breakfast, smaller', total_requested: 12000, original_requested: 18000, status: 'pending_approval' });
      const ev = ed.body.data.history.find((e) => e.action === 'edited_by_approver');
      expect(ev.note).toBe('Changed: Title, Fund (₱18,000.00 → ₱12,000.00). Why: Smaller group.');
      expect(mails.some((m) => m.to === 'medrep@getmeds.ph' && /edited by Head/.test(m.subject))).toBe(true);
      // Nothing changed → said so.
      expect((await request(app).put(`/api/marketing/${id}/head-edit`).set(auth(head)).send(body)).body.error.code).toBe('NOTHING_CHANGED');
    } finally {
      await db.prepare('UPDATE ma_approval_steps SET approver_user_id = NULL WHERE approver_user_id = ?').run(vid);
      await db.prepare('UPDATE ma_events SET actor_user_id = NULL WHERE actor_user_id = ?').run(vid);
      await db.prepare('DELETE FROM notifications WHERE recipient_id = ?').run(vid);
      await db.prepare('DELETE FROM users WHERE id = ?').run(vid);
    }
  });

  it('sets each client’s commitment date from the end date and the Department’s months (3 by default)', async () => {
    const c1 = (await db.prepare("INSERT INTO customers (name, type, category) VALUES ('Months Test', 'credit', 'hospital')").run()).lastInsertRowid;
    try {
      expect((await request(app).get('/api/marketing/settings/commitment').set(auth(medrep))).body.data.default_months).toBe(3);
      expect((await request(app).put('/api/marketing/settings/commitment').set(auth(medrep)).send({ department: '*', months: 6 })).status).toBe(403);
      const set = await request(app).put('/api/marketing/settings/commitment').set(auth(admin)).send({ department: FORM.department, months: 6 });
      expect(set.body.data.departments[FORM.department]).toBe(6);
      const res = await file({ ...FORM, target_customers: [{ customer_id: c1, target_amount: '180000', commitment_date: '2030-01-01' }] });
      expect(res.body.data.ma.target_customers[0].commitment_date).toBe('2027-06-12'); // Dec 12 + 6 months; a typed date is ignored
    } finally {
      await request(app).put('/api/marketing/settings/commitment').set(auth(admin)).send({ department: FORM.department, months: null });
      await db.prepare('DELETE FROM customers WHERE id = ?').run(c1);
    }
  });

  // Dec 6, 2026: mapping settings by the org tree: team steps, else division, else All teams; and the
  // team's Department is locked on filing (Admin excepted).
  it('uses the team\u2019s own approvers, else its division\u2019s, and files under the team\u2019s locked Department', async () => {
    const ch = (await db.prepare("INSERT INTO sales_channels (name, head_name, sort_order) VALUES ('RX · MAPTEST', 'Javed', 99)").run()).lastInsertRowid;
    const tlU = (await db.prepare(
      "INSERT INTO users (name, email, password_hash, role, approval_status) VALUES ('Map Test Lead', 'maptest.tl@getmeds.ph', 'x', 'team_lead', 'approved')"
    ).run()).lastInsertRowid;
    await db.prepare("INSERT INTO sales_managers (channel_id, name, user_id, acts_as_head, sort_order) VALUES (?, 'Map Test Lead', ?, false, 1)").run(ch, tlU);
    const lead = { id: tlU, role: 'team_lead', email: 'maptest.tl@getmeds.ph', name: 'Map Test Lead' };
    const adminUser = { id: (await db.prepare("SELECT id FROM users WHERE email = 'admin@getmeds.ph'").get()).id, role: 'admin', email: 'admin@getmeds.ph', name: 'Admin' };
    const stepsOfMa = async (id) => (await db.prepare('SELECT label, approver_email FROM ma_approval_steps WHERE ma_id = ? ORDER BY step_order').all(id));
    try {
      await svc.setRoute(adminUser, `team:${ch}`, [{ kind: 'fixed', label: 'Team final', approver_name: 'Team Boss', approver_email: 'teamboss@example.com' }]);
      await svc.setRoute(adminUser, 'div:RX', [{ kind: 'fixed', label: 'RX final', approver_name: 'RX Boss', approver_email: 'rxboss@example.com' }]);
      const a = await svc.create(lead, FORM);
      expect((await stepsOfMa(a.ma.id)).map((x) => x.label)).toEqual(['Team final']);

      await svc.setRoute(adminUser, `team:${ch}`, []); // the team uses its division's again
      const b = await svc.create(lead, FORM);
      expect((await stepsOfMa(b.ma.id)).map((x) => x.label)).toEqual(['RX final']);

      // Locked Department: the team's, whatever was picked; Admin may pick another.
      await svc.setTeamDepartment(adminUser, ch, 'MSA');
      expect((await svc.formOptions(lead)).locked_department).toEqual({ department: 'MSA', team: 'MAPTEST' });
      const c = await svc.create(lead, { ...FORM, department: 'MD TELESALES' });
      expect(c.ma.department).toBe('MSA');
      expect((await svc.formOptions(adminUser)).locked_department).toBeNull();
      await expect(svc.setTeamDepartment(adminUser, ch, 'Not a department')).rejects.toThrow(/department/i);
      const r = await svc.getRoutes();
      expect(r.teams.find((x) => x.id === ch)).toMatchObject({ division: 'RX', label: 'MAPTEST', department: 'MSA' });
    } finally {
      await db.prepare("DELETE FROM ma_route_steps WHERE department IN (?, 'div:RX')").run(`team:${ch}`);
      await db.prepare('DELETE FROM ma_requests WHERE requester_id = ?').run(tlU);
      await db.prepare('DELETE FROM sales_managers WHERE channel_id = ?').run(ch);
      await db.prepare('DELETE FROM sales_channels WHERE id = ?').run(ch);
      await db.prepare('DELETE FROM notifications WHERE recipient_id = ?').run(tlU);
      await db.prepare('DELETE FROM users WHERE id = ?').run(tlU);
    }
  });
});

// Dec 11, 2026: the person in charge always fits in the Zoho journal's Notes (500 characters).
test('journal notes: the description, then the person in charge; a long description is shortened', () => {
  const svc2 = require('../src/services/marketingActivityService');
  expect(svc2.journalNotes({ title: 'COMC Christmas Party', description: 'Breakfast for 90', personnel_in_charge: 'Paolo Paradero' }))
    .toBe('COMC Christmas Party\nBreakfast for 90 - Paolo Paradero');
  const long = svc2.journalNotes({ title: 'COMC Christmas Party', description: 'x'.repeat(500), personnel_in_charge: 'Paolo Paradero' });
  expect(long.length).toBe(500);
  expect(long.startsWith('COMC Christmas Party\nxxx')).toBe(true);
  expect(long.endsWith('… - Paolo Paradero')).toBe(true);
  expect(svc2.journalNotes({ title: 'T', description: 'Only text', personnel_in_charge: '' })).toBe('T\nOnly text');
});

// Dec 11, 2026: the journal's PIC starts on the requester's Zoho salesperson when it is a PIC choice.
test('suggested PIC: the requester’s Zoho salesperson when it is one of the PIC choices, else none', async () => {
  const svc2 = require('../src/services/marketingActivityService');
  const C = require('../src/constants/marketingActivities');
  const db2 = require('../src/db/database');
  const pick = C.PICS[0];
  const u = await db2.prepare("SELECT id, salesperson FROM users WHERE email = 'medrep2@getmeds.ph'").get();
  try {
    await db2.prepare('UPDATE users SET salesperson = ? WHERE id = ?').run(`  ${pick.toLowerCase()} `, u.id);
    expect(await svc2.suggestedPic({ requester_id: u.id })).toBe(pick);
    await db2.prepare('UPDATE users SET salesperson = ? WHERE id = ?').run('NOT | A PIC', u.id);
    expect(await svc2.suggestedPic({ requester_id: u.id })).toBeNull();
  } finally {
    await db2.prepare('UPDATE users SET salesperson = ? WHERE id = ?').run(u.salesperson, u.id);
  }
});

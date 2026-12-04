/**
 * Local file storage for development (Dec 4, 2026): with LOCAL_FILE_STORAGE=true, uploads go to a folder
 * on this computer through signed, expiring links — and the Marketing Activity liquidation can be tried
 * end to end on a laptop. Never on in production.
 */
const os = require('os');
const fs = require('fs');
const path = require('path');

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'getmeds-local-storage-'));
process.env.LOCAL_FILE_STORAGE = 'true';
process.env.LOCAL_FILE_STORAGE_DIR = DIR;
process.env.GETMEDS_MARKETING_ACTIVITIES = 'true';
process.env.ZOHO_DRY_RUN = 'false'; // a dry-run journal gets no attachments; this checks the receipt reaches the (mock) journal

const request = require('supertest');
const app = require('../src/app');
const db = require('../src/db/database');
const local = require('../src/services/localFileStorage');
const storage = require('../src/services/paymentProofStorage');

async function loginAs(email) {
  const res = await request(app).post('/api/auth/login').send({ email, password: 'demo123' });
  if (res.status !== 200) throw new Error(`Login failed for ${email}`);
  return res.body.data.token;
}
const auth = (t) => ({ Authorization: `Bearer ${t}` });
const pathOf = (url) => { const u = new URL(url); return u.pathname + u.search; };

describe('local file storage (development)', () => {
  let medrep, finance, admin;

  beforeAll(async () => {
    [medrep, finance, admin] = await Promise.all([loginAs('medrep@getmeds.ph'), loginAs('finance@getmeds.ph'), loginAs('admin@getmeds.ph')]);
  });
  afterAll(async () => {
    await db.prepare("DELETE FROM notifications WHERE payload LIKE '%\"ma_id\"%'").run();
    await db.prepare('DELETE FROM ma_requests').run();
    await db.prepare('DELETE FROM ma_route_steps').run();
    fs.rmSync(DIR, { recursive: true, force: true });
    delete process.env.LOCAL_FILE_STORAGE;
    delete process.env.LOCAL_FILE_STORAGE_DIR;
  });

  it('is never on in production, whatever the flag says', () => {
    const was = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    expect(local.isEnabled()).toBe(false);
    process.env.NODE_ENV = was;
    expect(local.isEnabled()).toBe(true);
  });

  it('upload → save → open: a signed link in, a signed link out, the same bytes back', async () => {
    const { signedUrl } = await storage.createUploadUrl('marketing/99/request/1-receipt.pdf');
    const put = await request(app).put(pathOf(signedUrl)).set('Content-Type', 'application/pdf').send(Buffer.from('%PDF-1.4 hello'));
    expect(put.status).toBe(200);
    expect(fs.readFileSync(path.join(DIR, 'marketing/99/request/1-receipt.pdf'), 'utf8')).toBe('%PDF-1.4 hello');

    const view = await request(app).get(pathOf(await storage.createViewUrl('marketing/99/request/1-receipt.pdf')));
    expect(view.status).toBe(200);
    expect(view.headers['content-type']).toMatch(/application\/pdf/);
    expect(Buffer.from(view.body).toString()).toBe('%PDF-1.4 hello');
    const dl = await request(app).get(pathOf(await storage.createDownloadUrl('marketing/99/request/1-receipt.pdf', 'Receipt.pdf')));
    expect(dl.headers['content-disposition']).toMatch(/attachment; filename="Receipt.pdf"/);
    expect((await storage.downloadFile('marketing/99/request/1-receipt.pdf')).toString()).toBe('%PDF-1.4 hello');

    expect(await storage.removeQuietly('marketing/99/request/1-receipt.pdf')).toBe(true);
    expect(fs.existsSync(path.join(DIR, 'marketing/99/request/1-receipt.pdf'))).toBe(false);
  });

  it('refuses a tampered, swapped or expired link, and paths outside the folder', async () => {
    const { signedUrl } = await storage.createUploadUrl('a/ok.pdf');
    const u = new URL(signedUrl);
    u.searchParams.set('path', 'a/other.pdf');
    expect((await request(app).put(u.pathname + u.search).send(Buffer.from('x'))).status).toBe(403);
    const t = new URL(signedUrl);
    t.searchParams.set('sig', 'nope');
    expect((await request(app).put(t.pathname + t.search).send(Buffer.from('x'))).status).toBe(403);
    const old = new URL(signedUrl);
    old.searchParams.set('exp', '1');
    expect((await request(app).put(old.pathname + old.search).send(Buffer.from('x'))).status).toBe(403);
    expect(() => local._fileFor('../escape.txt')).toThrow();
    expect(() => local._fileFor('a/../../escape.txt')).toThrow();
  });

  it('a Marketing Activity liquidation can now be done end to end on a laptop', async () => {
    // The only approver is the requester, whose own step is skipped — so it goes straight to Finance.
    await request(app).put('/api/marketing/routes').set(auth(admin)).send({
      department: '*', steps: [{ kind: 'fixed', label: 'Head', approver_name: 'Juan', approver_email: 'medrep@getmeds.ph' }]
    });
    const ma = (await request(app).post('/api/marketing').set(auth(medrep)).send({
      department: 'MD TELESALES', activity_types: ['Breakfast'], title: 'Local storage check', purpose: 'p', description: 'd',
      target_client: 'c', target_location: 'l', target_attendees: 5, start_date: '2026-12-01', end_date: '2026-12-02',
      particulars: [{ description: 'Food', qty: 1, price: 1000 }], roi_items: [{ product: 'X', price: 1, qty: 1 }], roi_remarks: 'r'
    })).body.data.ma;
    expect(ma.status).toBe('for_finance');
    await request(app).post(`/api/marketing/${ma.id}/post-advance`).set(auth(finance)).send({
      company: 'Getmeds', lines: [{ account_id: 'MOCK-ACC-ADV', debit_or_credit: 'debit', amount: 1000 }, { account_id: 'MOCK-ACC-BANK', debit_or_credit: 'credit', amount: 1000 }]
    });

    const meta = { kind: 'liquidation', file_name: 'OR-123.pdf', content_type: 'application/pdf', file_size: 12 };
    const step1 = await request(app).post(`/api/marketing/${ma.id}/files/upload-url`).set(auth(medrep)).send(meta);
    expect(step1.status).toBe(200);
    expect((await request(app).put(pathOf(step1.body.data.signedUrl)).set('Content-Type', 'application/pdf').send(Buffer.from('%PDF receipt'))).status).toBe(200);
    const attached = await request(app).post(`/api/marketing/${ma.id}/files`).set(auth(medrep)).send({ ...meta, storage_path: step1.body.data.storagePath });
    expect(attached.status).toBe(200);
    const fileId = attached.body.data.files[0].id;
    const view = await request(app).get(`/api/marketing/${ma.id}/files/${fileId}/url`).set(auth(finance));
    expect(Buffer.from((await request(app).get(pathOf(view.body.data.url))).body).toString()).toBe('%PDF receipt');

    const filed = await request(app).post(`/api/marketing/${ma.id}/liquidation`).set(auth(medrep)).send({ amount_spent: 950 });
    expect(filed.status).toBe(200);
    expect(filed.body.data.ma.status).toBe('liquidation_submitted');
    const posted = await request(app).post(`/api/marketing/${ma.id}/post-liquidation`).set(auth(finance)).send({
      lines: [{ account_id: 'MOCK-ACC-MKTG', debit_or_credit: 'debit', amount: 950 }, { account_id: 'MOCK-ACC-BANK', debit_or_credit: 'debit', amount: 50 }, { account_id: 'MOCK-ACC-ADV', debit_or_credit: 'credit', amount: 1000 }]
    });
    expect(posted.body.data.ma.status).toBe('closed');
    // The receipt went onto the (mock) Zoho journal from the local folder.
    expect(posted.body.data.files[0].zoho_journal_id).toBe(posted.body.data.liquidation.journal_id);
  });
});

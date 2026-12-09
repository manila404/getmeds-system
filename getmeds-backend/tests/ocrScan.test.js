/**
 * Dec 9, 2026 — scan to fill (services/ocrService.js), against a fake OCR service.
 *
 *   - off unless OCR_URL and OCR_KEY are set; the company key goes with every call
 *   - the fields come back with Getmeds' own matching (order lines → products, customers → duplicates)
 *   - a scan still being read is asked again by the person who sent it only, and the document is
 *     removed from the OCR service once read
 */
const http = require('http');
const request = require('supertest');
const app = require('../src/app');
const db = require('../src/db/database');
const ocr = require('../src/services/ocrService');

const stamp = Date.now();
let server, calls, jobs, users, tokens, prod, cust;
let seq = 0;

function fakeOcr() {
  calls = []; jobs = {};
  return http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      calls.push({ method: req.method, url: req.url, auth: req.headers.authorization, body });
      const send = (code, data) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(data)); };
      if (req.method === 'POST' && req.url.startsWith('/v1/jobs')) {
        const profile = (body.match(/name="profile"\r\n\r\n([a-z_]+)/) || [])[1];
        seq += 1;
        const id = `job-${seq}-${stamp}`;
        const slow = /SLOW/.test(body);
        const fields = profile === 'order'
          ? { items: { value: [{ qty: 10, description: `Ocrtestmed ${stamp} 500mg cap`, line: 'x' }, { qty: 2, description: 'Nothing like it', line: 'y' }], confidence: 0.4 } }
          : profile === 'customer' ? { name: { value: `OCR Test Pharmacy ${stamp}`, confidence: 0.85 }, tin: { value: `999-${String(stamp).slice(-3)}-111-000`, confidence: 0.85 } }
            : { total_amount: { value: '2700.00', confidence: 0.85, source: 'TOTAL 2,700.00' } };
        jobs[id] = { id, status: slow ? 'running' : 'done', fields: slow ? null : fields, later: fields };
        return send(slow ? 202 : 200, { success: true, data: jobs[id] });
      }
      const m = req.url.match(/^\/v1\/jobs\/([^/?]+)/);
      if (m && jobs[m[1]]) {
        if (req.method === 'DELETE') { delete jobs[m[1]]; return send(200, { success: true, data: { deleted: true } }); }
        const j = jobs[m[1]];
        return send(200, { success: true, data: { ...j, status: 'done', fields: j.later } });
      }
      return send(404, { success: false, error: { code: 'NOT_FOUND', message: 'no' } });
    });
  });
}

async function login(email) {
  const r = await request(app).post('/api/auth/login').send({ email, password: 'demo123' });
  return r.body.data.token;
}

beforeAll(async () => {
  server = fakeOcr();
  await new Promise((r) => server.listen(0, r));
  process.env.OCR_URL = `http://127.0.0.1:${server.address().port}`;
  process.env.OCR_KEY = 'getmeds-test-key';
  users = { a: 'medrep@getmeds.ph', b: 'medrep2@getmeds.ph' };
  tokens = { a: await login(users.a), b: await login(users.b) };
  prod = (await db.prepare("INSERT INTO products (name, sku, unit_price, stock, is_active) VALUES (?, ?, 12.5, 100, 1)").run(`Ocrtestmed ${stamp} 500mg Capsule`, `OCRT-${stamp}`)).lastInsertRowid;
  cust = (await db.prepare("INSERT INTO customers (name, type, category, tin) VALUES (?, 'credit', 'hospital', ?)").run(`OCR Test Pharmacy ${stamp}`, `999-${String(stamp).slice(-3)}-111-000`)).lastInsertRowid;
  ocr._resetCache();
});

afterAll(async () => {
  await db.prepare('DELETE FROM ocr_scans WHERE job_id LIKE ?').run(`%-${stamp}`);
  await db.prepare('DELETE FROM products WHERE id = ?').run(prod);
  await db.prepare('DELETE FROM customers WHERE id = ?').run(cust);
  delete process.env.OCR_URL; delete process.env.OCR_KEY;
  await new Promise((r) => server.close(r));
});

const scan = (who, profile, content = 'PNGDATA') => request(app).post(`/api/ocr/scan?profile=${profile}`)
  .set('Authorization', `Bearer ${tokens[who]}`).set('Content-Type', 'image/png').set('X-File-Name', 'receipt.png').send(Buffer.from(content));

test('off without OCR_URL / OCR_KEY; on with them, with Getmeds’ key on every call', async () => {
  const url = process.env.OCR_URL;
  delete process.env.OCR_URL;
  expect((await request(app).get('/api/ocr/status').set('Authorization', `Bearer ${tokens.a}`)).body.data.enabled).toBe(false);
  expect((await scan('a', 'receipt')).status).toBe(404);
  process.env.OCR_URL = url;
  expect((await request(app).get('/api/ocr/status').set('Authorization', `Bearer ${tokens.a}`)).body.data.enabled).toBe(true);
  expect((await request(app).get('/api/ocr/status')).status).toBe(401);

  const r = await scan('a', 'receipt');
  expect(r.status).toBe(200);
  expect(r.body.data).toMatchObject({ status: 'done', fields: { total_amount: { value: '2700.00' } } });
  const post = calls.find((c) => c.method === 'POST');
  expect(post.auth).toBe('Bearer getmeds-test-key');
  expect(post.url).toBe('/v1/jobs?wait=25');
  // Read once → removed from the OCR service.
  await new Promise((res) => setTimeout(res, 50));
  expect(calls.some((c) => c.method === 'DELETE' && c.url === `/v1/jobs/${r.body.data.id}`)).toBe(true);
  expect((await scan('a', 'passport')).status).toBe(400);
});

test('order lines come back matched to Getmeds products; customers with existing matches', async () => {
  const o = await scan('a', 'order');
  const items = o.body.data.fields.items.value;
  expect(items[0].product).toMatchObject({ product_id: prod, sku: `OCRT-${stamp}` });
  expect(items[1].product).toBeNull();

  const c = await scan('a', 'customer');
  expect(c.body.data.fields.existing_customers.value.map((x) => x.id)).toContain(cust);
});

test('a scan still being read: asked again by its sender only', async () => {
  const r = await scan('a', 'receipt', 'SLOW');
  expect(r.body.data).toMatchObject({ status: 'running', fields: null });
  const id = r.body.data.id;
  expect((await request(app).get(`/api/ocr/scan/${id}`).set('Authorization', `Bearer ${tokens.b}`)).status).toBe(404);
  const again = await request(app).get(`/api/ocr/scan/${id}`).set('Authorization', `Bearer ${tokens.a}`);
  expect(again.body.data).toMatchObject({ status: 'done', fields: { total_amount: { value: '2700.00' } } });
  expect((await request(app).get(`/api/ocr/scan/${id}`).set('Authorization', `Bearer ${tokens.a}`)).status).toBe(410);
});

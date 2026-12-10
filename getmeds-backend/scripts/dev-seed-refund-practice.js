'use strict';

/**
 * LOCALHOST ONLY (Dec 10, 2026): three practice orders for walking through refunds, one per path
 * (services/refundRequestService.js). Their Zoho ids start ZSO-DEV-, so the mock Zoho knows them and
 * the violet "Localhost only · pretend to be Zoho" buttons on Finance's Zoho steps work on them.
 *
 *   GM-DEV-0031  draft, never sent to Zoho                     → draft path
 *   GM-DEV-0032  Sales Order + invoice, goods not shipped      → payment path (invoice not paid yet in mock Zoho)
 *   GM-DEV-0033  delivered, invoiced and paid                  → return path (customer returns the goods)
 *
 * Each is ₱3,589.00, the amount the mock Zoho invoice carries. Running it again starts the three
 * over (their refund requests and refunds are cleared). Refuses to run unless the database is on
 * this computer and Zoho is in mock mode.
 *
 *   node scripts/dev-seed-refund-practice.js
 */
require('dotenv').config();

const url = String(process.env.DATABASE_URL || '');
const host = (url.match(/@([^:/]+)/) || url.match(/\/\/([^:/@]+)/) || [])[1] || '';
if (!['localhost', '127.0.0.1', '::1'].includes(host)) {
  console.error(`Refusing: DATABASE_URL points at "${host || 'unknown'}", not this computer.`);
  process.exit(1);
}
if (String(process.env.ZOHO_MODE || '').toLowerCase() !== 'mock') {
  console.error('Refusing: ZOHO_MODE is not "mock". Set ZOHO_MODE=mock in getmeds-backend/.env first.');
  process.exit(1);
}

const db = require('../src/db/database');

const TOTAL = 3589;
const ORDERS = [
  { ref: 'GM-DEV-0031', status: 'draft', so: false, invoiced: false, note: 'draft path' },
  { ref: 'GM-DEV-0032', status: 'ready_for_dispatch', so: true, invoiced: true, note: 'payment path (goods not shipped)' },
  { ref: 'GM-DEV-0033', status: 'completed', so: true, invoiced: true, note: 'return path (customer returns the goods)' }
];

(async () => {
  const rep = await db.prepare("SELECT id, name FROM users WHERE email = 'medrep@getmeds.ph'").get();
  if (!rep) throw new Error('The demo MedRep (medrep@getmeds.ph) is missing. Run: npm run seed');

  let cust = await db.prepare("SELECT id FROM customers WHERE name = 'Practice Hospital (local)'").get();
  if (!cust) {
    await db.prepare("INSERT INTO customers (name, type, category, address) VALUES ('Practice Hospital (local)', 'credit', 'hospital', '1 Practice St, Pasig')").run();
    cust = await db.prepare("SELECT id FROM customers WHERE name = 'Practice Hospital (local)'").get();
  }

  for (const o of ORDERS) {
    const old = await db.prepare('SELECT id FROM orders WHERE getmeds_order_id = ?').get(o.ref);
    if (old) {
      await db.prepare('DELETE FROM refund_requests WHERE order_id = ?').run(old.id);
      await db.prepare('DELETE FROM orders WHERE id = ?').run(old.id);
    }
    const suffix = o.ref.slice('GM-'.length); // DEV-0032 → mock ids ZSO-DEV-0032, ZINV-DEV-0032
    await db.prepare(
      `INSERT INTO orders (getmeds_order_id, customer_id, medrep_id, status, customer_type, total_amount, delivery_address,
                           zoho_so_id, zoho_so_number, zoho_invoice_id, zoho_invoice_number)
       VALUES (?, ?, ?, ?, 'credit', ?, '1 Practice St, Pasig', ?, ?, ?, ?)`
    ).run(o.ref, cust.id, rep.id, o.status, TOTAL,
      o.so ? `ZSO-${suffix}` : null, o.so ? `SO-${suffix}` : null,
      o.invoiced ? `ZINV-${suffix}` : null, o.invoiced ? `INV-${suffix}` : null);
    console.log(`  ${o.ref}  ${o.status.padEnd(20)} ₱3,589.00  ${o.note}`);
  }
  console.log('\nReady. Sign in as medrep@getmeds.ph (password demo123) and open one of these orders.');
  process.exit(0);
})().catch((err) => { console.error(err.message); process.exit(1); });

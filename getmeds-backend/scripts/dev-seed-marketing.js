'use strict';

/**
 * Sample accounts and approvers for trying Marketing Activities locally (Dec 3, 2026).
 *
 *   npm run seed:marketing-demo
 *
 * LOCAL DATABASES ONLY: refuses to run unless DATABASE_URL points at localhost / 127.0.0.1.
 * Safe to run again: accounts are matched by email and updated, never duplicated.
 *
 * Adds (password demo123, emails on the reserved .test domain so no email can reach anyone):
 *   Julius Abucay   teamlead@getmeds.test   Team Lead (DSM) of Juan and Maria (the seeded MedReps)
 *   Vanessa         vanessa@getmeds.test    Head
 *   Naresh          naresh@getmeds.test     Final approval (all departments)
 *   Mhalou          mhalou@getmeds.test     Final approval (MODERN TRADE)
 *
 * Approval routes:
 *   All departments   DSM / Team Lead → Head (Vanessa) → Final approval (Naresh)
 *   MODERN TRADE      DSM / Team Lead → Head (Vanessa) → Final approval (Mhalou)
 *
 * The Head and Final approvers decide through the emailed link (no login needed); they get accounts
 * anyway so approving inside Getmeds can be tried once that is built.
 */

require('dotenv').config();
const bcrypt = require('bcryptjs');

function assertLocal() {
  let host = '';
  try { host = new URL(process.env.DATABASE_URL || '').hostname; } catch { host = ''; }
  if (!['localhost', '127.0.0.1', '::1'].includes(host)) {
    console.error(`Refusing to run: DATABASE_URL points at "${host || 'nothing'}". This script is for a LOCAL database only.`);
    process.exit(1);
  }
}

const PEOPLE = [
  { key: 'tl', name: 'Julius Abucay', email: 'teamlead@getmeds.test', role: 'team_lead' },
  { key: 'head', name: 'Vanessa', email: 'vanessa@getmeds.test', role: 'management' },
  { key: 'naresh', name: 'Naresh', email: 'naresh@getmeds.test', role: 'management' },
  { key: 'mhalou', name: 'Mhalou', email: 'mhalou@getmeds.test', role: 'management' }
];

async function main() {
  assertLocal();
  const db = require('../src/db/database');
  const hash = bcrypt.hashSync('demo123', 10);
  const ids = {};

  await db.transaction(async () => {
    for (const p of PEOPLE) {
      const existing = await db.prepare('SELECT id FROM users WHERE lower(email) = ?').get(p.email);
      if (existing) {
        await db.prepare("UPDATE users SET name = ?, role = ?, display_name = ?, is_active = 1, approval_status = 'approved' WHERE id = ?")
          .run(p.name, p.role, p.name, existing.id);
        ids[p.key] = existing.id;
      } else {
        const r = await db.prepare(
          "INSERT INTO users (name, email, password_hash, role, display_name, division, salesperson, approval_status) VALUES (?, ?, ?, ?, ?, 'TEST', ?, 'approved')"
        ).run(p.name, p.email, hash, p.role, p.name, `TEST | ${p.name}`);
        ids[p.key] = r.lastInsertRowid;
      }
    }

    // Julius leads the two seeded MedReps.
    await db.prepare("UPDATE users SET team_lead_id = ? WHERE email IN ('medrep@getmeds.ph', 'medrep2@getmeds.ph')").run(ids.tl);

    const route = async (department, finalName, finalEmail) => {
      await db.prepare('DELETE FROM ma_route_steps WHERE department = ?').run(department);
      const ins = db.prepare('INSERT INTO ma_route_steps (department, step_order, label, kind, approver_name, approver_email) VALUES (?, ?, ?, ?, ?, ?)');
      await ins.run(department, 1, 'DSM / Team Lead', 'team_lead', null, null);
      await ins.run(department, 2, 'Head', 'fixed', 'Vanessa', 'vanessa@getmeds.test');
      await ins.run(department, 3, 'Final approval', 'fixed', finalName, finalEmail);
    };
    await route('*', 'Naresh', 'naresh@getmeds.test');
    await route('MODERN TRADE', 'Mhalou', 'mhalou@getmeds.test');
  })();

  console.log('✅ Marketing sample accounts and approvers are ready (password demo123):');
  for (const p of PEOPLE) console.log(`   ${p.name.padEnd(14)} ${p.email.padEnd(24)} ${p.role}`);
  console.log('   Juan dela Cruz and Maria Santos now have Julius Abucay as their Team Lead.');
  console.log('   Routes: All departments → DSM, Vanessa, Naresh · MODERN TRADE → DSM, Vanessa, Mhalou');
  process.exit(0);
}

main().catch((err) => { console.error('Failed:', err.message); process.exit(1); });

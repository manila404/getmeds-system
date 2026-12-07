const db = require('../db/database');
const zoho = require('../integrations/zoho');

/**
 * A live copy of Zoho's Salesperson list, keyed by Zoho's own id — and the
 * rename handling that copy makes possible.
 *
 * Sep 11, 2026. Everything else in this app holds a Salesperson by NAME
 * (user_salespersons, users.salesperson, orders.salesperson,
 * salesperson_mappings), because a name is what a Sales Order shows and what
 * Zoho's list is searched by. Zoho keys them by salesperson_id, and the name
 * under an id can change: "HOS | Aaron Manila" became "B2B | Aaron" today, and
 * every stored copy of the old name silently stopped resolving — the account
 * holding it could no longer place an order, and nothing said why.
 *
 * Keyed by id, this copy can tell a RENAME (same id, new name) from a REMOVAL
 * (id gone), and a rename is carried to every stored copy of the old name.
 * Every difference is recorded in zoho_salesperson_changes.
 *
 * Kept current by three callers, so it is never more than minutes behind:
 *   - zohoAutoSyncService.runOnce, every tick           -> refresh()
 *   - salespersonService.loadNames and the admin picker,
 *     whenever they read the list from Zoho anyway      -> syncFromList()
 *   - the Users page's "Refresh from Zoho" button, through the picker.
 *
 * Read-only towards Zoho, like every other Salesperson path here.
 */

const clean = (v) => (v == null ? '' : String(v).trim());

/**
 * Dec 7, 2026: a territory of the sales structure (Sales Performance, User Management) follows a
 * Zoho rename too. Its Zoho name becomes the new one and the old one is kept as its alias, so the
 * months invoiced under the old name still count. Returns 'renamed', 'clash' (another territory
 * already has the new name: left for Admin) or null (no territory had the old name).
 */
async function renameTerritory(oldName, newName) {
  const t = await db.prepare(
    `SELECT id, zoho_salesperson, zoho_alias FROM sales_territories
      WHERE LOWER(TRIM(zoho_salesperson)) = LOWER(TRIM(?)) OR LOWER(TRIM(zoho_alias)) = LOWER(TRIM(?)) ORDER BY id LIMIT 1`
  ).get(oldName, oldName);
  if (!t) return null;
  const clash = await db.prepare('SELECT id FROM sales_territories WHERE LOWER(zoho_salesperson) = LOWER(?) AND id <> ?').get(newName, t.id);
  if (clash) return 'clash';
  await db.prepare('UPDATE sales_territories SET zoho_salesperson = ?, zoho_alias = ?, updated_at = ? WHERE id = ?')
    .run(newName, oldName, new Date().toISOString(), t.id);
  return 'renamed';
}

/**
 * Dec 7, 2026: territories still named as Zoho USED to call them. Zoho renamed salespersons before
 * this copy of its list existed ("B&B | EAST AVE" is "RX | EAST AVE" now, same Zoho id), so no
 * rename was ever seen for them, and Sales Performance showed their sales as "not on the structure".
 * A territory whose name and alias are both missing from Zoho's list is found by Zoho's id on the
 * invoices carrying its name, and takes that id's name today (renameTerritory).
 *
 *   apply false: only what would change.
 */
async function syncTerritoryNames({ apply = true } = {}) {
  const stale = await db.prepare(
    `SELECT t.id, t.zoho_salesperson, t.zoho_alias FROM sales_territories t
      WHERE NOT EXISTS (SELECT 1 FROM zoho_salespersons z WHERE z.removed_at IS NULL
                          AND LOWER(TRIM(z.name)) IN (LOWER(TRIM(t.zoho_salesperson)), LOWER(TRIM(COALESCE(t.zoho_alias, '')))))
      ORDER BY t.id`
  ).all();
  const out = [];
  for (const t of stale) {
    const hit = await db.prepare(
      `SELECT i.salesperson_id AS id, z.name, COUNT(*) AS n FROM zoho_invoices i
         JOIN zoho_salespersons z ON z.zoho_salesperson_id = i.salesperson_id AND z.removed_at IS NULL
        WHERE LOWER(TRIM(i.salesperson_name)) IN (LOWER(TRIM(?)), LOWER(TRIM(COALESCE(?, ''))))
        GROUP BY 1, 2 ORDER BY 3 DESC LIMIT 1`
    ).get(t.zoho_salesperson, t.zoho_alias);
    if (!hit || !hit.name) continue;
    const item = { territory_id: t.id, from: t.zoho_salesperson, to: hit.name, zoho_salesperson_id: hit.id, invoices: Number(hit.n), dropped_alias: t.zoho_alias || null };
    if (apply) {
      item.status = (await renameTerritory(t.zoho_salesperson, hit.name)) || 'not_found';
      if (item.status === 'renamed') console.log(`[ZOHO_SALESPERSONS] territory #${t.id} "${t.zoho_salesperson}" -> "${hit.name}" (Zoho id ${hit.id})`);
    } else {
      const clash = await db.prepare('SELECT id FROM sales_territories WHERE LOWER(zoho_salesperson) = LOWER(?) AND id <> ?').get(hit.name, t.id);
      item.status = clash ? 'clash' : 'would_rename';
    }
    out.push(item);
  }
  return out;
}

// Serialises syncs across processes — Render and Vercel can both run one at
// the same moment. The second waits, then reads what the first wrote, so a
// rename is propagated and logged once rather than twice. The number is
// arbitrary; it only has to be unique to this purpose.
const LOCK_SQL = 'SELECT pg_advisory_xact_lock(7240911)';

/**
 * Rewrite every stored copy of a Salesperson name after Zoho renamed it.
 *
 * Matching ignores case and surrounding spaces, and nothing else. Two
 * DIFFERENT Salespersons can differ by one character in this org ("HOS |
 * MARIKINA" and "HOS| MARIKINA" both exist), so anything looser could move one
 * rep's history onto another.
 */
const renameEverywhere = db.transaction(async (oldName, newName) => {
  const counts = { accounts: 0, legacy_accounts: 0, orders: 0, mappings: 0, territories: 0, total: 0 };
  if (!oldName || !newName || oldName === newName) return counts;

  // An account that already holds BOTH names keeps the new one once, and keeps
  // it primary if the old one was.
  const both = await db
    .prepare(
      `SELECT o.id AS old_id, o.is_primary AS old_primary, n.id AS new_id
         FROM user_salespersons o
         JOIN user_salespersons n ON n.user_id = o.user_id
        WHERE LOWER(TRIM(o.salesperson)) = LOWER(TRIM(?))
          AND LOWER(TRIM(n.salesperson)) = LOWER(TRIM(?))`
    )
    .all(oldName, newName);
  for (const b of both) {
    await db.prepare('DELETE FROM user_salespersons WHERE id = ?').run(b.old_id);
    if (b.old_primary) await db.prepare('UPDATE user_salespersons SET is_primary = 1 WHERE id = ?').run(b.new_id);
  }

  // users.salesperson follows through the table's trigger.
  counts.accounts =
    both.length +
    (await db
      .prepare('UPDATE user_salespersons SET salesperson = ? WHERE LOWER(TRIM(salesperson)) = LOWER(TRIM(?))')
      .run(newName, oldName)).changes;

  // An account whose single Salesperson lives only in users.salesperson.
  counts.legacy_accounts = (await db
    .prepare(
      `UPDATE users SET salesperson = ?
        WHERE LOWER(TRIM(salesperson)) = LOWER(TRIM(?))
          AND NOT EXISTS (SELECT 1 FROM user_salespersons s WHERE s.user_id = users.id)`
    )
    .run(newName, oldName)).changes;

  // Orders: the Sales Order in Zoho already shows the new name — it points at
  // the id — so the local copy follows. Deliberately NOT logged per order:
  // nobody edited those Sales Orders, and renaming a busy Salesperson would
  // otherwise write thousands of identical trail lines. The rename is logged
  // once, in zoho_salesperson_changes, with this count.
  counts.orders = (await db
    .prepare('UPDATE orders SET salesperson = ? WHERE LOWER(TRIM(salesperson)) = LOWER(TRIM(?))')
    .run(newName, oldName)).changes;

  // The imported-order review keys on the verbatim string on those orders, so
  // its decision moves with them — unless the new name already has a row of
  // its own, in which case that row's decision stands.
  counts.mappings = (await db
    .prepare(
      `UPDATE salesperson_mappings SET zoho_salesperson = ?
        WHERE zoho_salesperson = ?
          AND NOT EXISTS (SELECT 1 FROM salesperson_mappings m WHERE m.zoho_salesperson = ?)`
    )
    .run(newName, oldName, newName)).changes;

  counts.territories = (await renameTerritory(oldName, newName)) === 'renamed' ? 1 : 0;

  counts.total = counts.accounts + counts.legacy_accounts + counts.orders + counts.mappings + counts.territories;
  return counts;
});

/**
 * Bring zoho_salespersons in line with a list Zoho just returned.
 *
 * `list` is Zoho's own shape: [{ salesperson_id, salesperson_name,
 * salesperson_email, is_active }]. Callers that already fetched it pass it in,
 * so this never costs an extra Zoho call.
 *
 * Returns what changed. The very first sync only SEEDS the table — it has no
 * earlier state to compare against, so it records no "added" entries for
 * the whole list.
 */
const syncFromList = db.transaction(async (list, { now = new Date().toISOString() } = {}) => {
  const incoming = new Map();
  for (const s of list || []) {
    const id = clean(s && s.salesperson_id);
    const name = clean(s && (s.salesperson_name || s.name));
    if (!id || !name) continue;
    incoming.set(id, {
      id,
      name,
      email: clean(s.salesperson_email) || null,
      is_active: s.is_active === false ? 0 : 1
    });
  }
  // An empty or id-less answer is a bad response, never "everybody left".
  if (!incoming.size) return { skipped: true };

  await db.prepare(LOCK_SQL).get();

  const existing = new Map(
    (await db.prepare('SELECT * FROM zoho_salespersons').all()).map((r) => [r.zoho_salesperson_id, r])
  );
  const firstRun = existing.size === 0;
  const summary = {
    first_run: firstRun, added: 0, renamed: 0, deactivated: 0, reactivated: 0, removed: 0, restored: 0, propagated: 0
  };
  const log = (id, change, oldValue, newValue, propagated = null) =>
    db
      .prepare(
        `INSERT INTO zoho_salesperson_changes (zoho_salesperson_id, change, old_value, new_value, propagated, detected_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(id, change, oldValue, newValue, propagated, now);

  const fresh = [];
  const seen = [];
  for (const s of incoming.values()) {
    const prev = existing.get(s.id);
    if (!prev) {
      fresh.push(s);
      continue;
    }
    seen.push(s.id);

    const wasActive = Number(prev.is_active) === 1;
    const differs =
      prev.name !== s.name || (prev.email || null) !== s.email || wasActive !== !!s.is_active || !!prev.removed_at;
    if (!differs) continue;

    if (prev.name !== s.name) {
      const moved = await renameEverywhere(prev.name, s.name);
      summary.renamed++;
      summary.propagated += moved.total;
      await log(s.id, 'renamed', prev.name, s.name, moved.total);
    }
    if (wasActive && !s.is_active) {
      summary.deactivated++;
      await log(s.id, 'deactivated', null, s.name);
    }
    if (!wasActive && s.is_active) {
      summary.reactivated++;
      await log(s.id, 'reactivated', null, s.name);
    }
    if (prev.removed_at) {
      summary.restored++;
      await log(s.id, 'restored', null, s.name);
    }
    await db
      .prepare('UPDATE zoho_salespersons SET name = ?, email = ?, is_active = ?, removed_at = NULL WHERE zoho_salesperson_id = ?')
      .run(s.name, s.email, s.is_active, s.id);
  }

  // One statement for "still there", not one per Salesperson — this runs on
  // every list read, and ~200 round trips to the database would be seconds.
  if (seen.length) {
    await db.prepare('UPDATE zoho_salespersons SET last_seen_at = ? WHERE zoho_salesperson_id = ANY(?)').run(now, seen);
  }

  for (let i = 0; i < fresh.length; i += 100) {
    const batch = fresh.slice(i, i + 100);
    const params = [];
    const tuples = batch.map((s) => {
      params.push(s.id, s.name, s.email, s.is_active, now, now);
      return '(?, ?, ?, ?, ?, ?)';
    });
    await db
      .prepare(
        `INSERT INTO zoho_salespersons (zoho_salesperson_id, name, email, is_active, first_seen_at, last_seen_at)
         VALUES ${tuples.join(', ')}
         ON CONFLICT (zoho_salesperson_id) DO NOTHING`
      )
      .run(...params);
  }
  summary.added = fresh.length;
  if (!firstRun) for (const s of fresh) await log(s.id, 'added', null, s.name);

  // Gone from Zoho's list. Stored copies of the name are left as they are —
  // there is no successor to rename them to — and an account still holding
  // one will fail its next order loudly (SALESPERSON_NOT_FOUND), not silently.
  for (const prev of existing.values()) {
    if (incoming.has(prev.zoho_salesperson_id) || prev.removed_at) continue;
    await db.prepare('UPDATE zoho_salespersons SET removed_at = ? WHERE zoho_salesperson_id = ?').run(now, prev.zoho_salesperson_id);
    summary.removed++;
    await log(prev.zoho_salesperson_id, 'removed', prev.name, null);
  }

  return summary;
});

// One Zoho read at a time per process, however many callers ask at once.
let inFlight = null;

/** Read Zoho's list and sync it. */
function refresh() {
  if (!inFlight) {
    inFlight = (async () => {
      const res = await zoho.listSalespersons();
      const summary = await syncFromList(res.salespersons || []);
      // Dec 7, 2026: territories still under a name Zoho no longer uses take the current one.
      try {
        const moved = await syncTerritoryNames({ apply: true });
        if (summary && moved.length) summary.territories_renamed = moved.filter((m) => m.status === 'renamed').length;
      } catch (err) {
        console.error(`[ZOHO_SALESPERSONS] territory names not synced: ${err.message}`);
      }
      return summary;
    })().finally(() => {
      inFlight = null;
    });
  }
  return inFlight;
}

/** When the copy was last synced, how many Salespersons it holds, and what changed lately. */
async function status({ limit = 20 } = {}) {
  const row = await db
    .prepare('SELECT MAX(last_seen_at) AS synced_at, COUNT(*) FILTER (WHERE removed_at IS NULL) AS present FROM zoho_salespersons')
    .get();
  const changes = await db
    .prepare(
      `SELECT zoho_salesperson_id, change, old_value, new_value, propagated, detected_at
         FROM zoho_salesperson_changes
        ORDER BY id DESC
        LIMIT ?`
    )
    .all(limit);
  return { synced_at: (row && row.synced_at) || null, count: Number((row && row.present) || 0), changes };
}

module.exports = { syncFromList, refresh, status, renameEverywhere, renameTerritory, syncTerritoryNames };

// Applies the schema automatically on first request, so the app can be deployed
// from the Cloudflare dashboard (Git integration) without running wrangler locally.
import schemaV1 from '../migrations/0001_init.sql';
import schemaV2 from '../migrations/0002_signup_branding_inventory.sql';
import schemaV3 from '../migrations/0003_subscriptions.sql';
import schemaV4 from '../migrations/0004_qr_slip.sql';
import schemaV5 from '../migrations/0005_theme.sql';
import schemaV6 from '../migrations/0006_inventory_v2.sql';
import schemaV7 from '../migrations/0007_notifications.sql';
import schemaV8 from '../migrations/0008_app_icon.sql';

const MIGRATIONS = [
  { version: 1, sql: schemaV1 },
  { version: 2, sql: schemaV2 },
  { version: 3, sql: schemaV3 },
  { version: 4, sql: schemaV4 },
  { version: 5, sql: schemaV5 },
  { version: 6, sql: schemaV6 },
  { version: 7, sql: schemaV7 },
  { version: 8, sql: schemaV8 },
];
let ready = null;

// Splits a SQL script into statements, dropping -- comments; respects quoted strings.
function splitStatements(sql) {
  const out = [];
  let cur = '';
  let inStr = false;
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    if (inStr) {
      cur += ch;
      if (ch === "'") inStr = false; // '' escapes are handled as close+open
    } else if (ch === "'") {
      inStr = true;
      cur += ch;
    } else if (ch === '-' && sql[i + 1] === '-') {
      while (i < sql.length && sql[i] !== '\n') i++;
      cur += '\n';
    } else if (ch === ';') {
      if (cur.trim()) out.push(cur.trim());
      cur = '';
    } else cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

async function currentVersion(db) {
  try {
    const row = await db.prepare("SELECT value FROM meta WHERE key='schema_version'").first();
    return row ? Number(row.value) : 0;
  } catch {
    return 0; // meta table does not exist yet
  }
}

export function ensureSchema(db) {
  if (!ready) {
    ready = (async () => {
      const v = await currentVersion(db);
      for (const m of MIGRATIONS) {
        if (m.version <= v) continue;
        // schema change + version bump in one atomic batch, so a failed upgrade leaves nothing half-done
        const stmts = splitStatements(m.sql).map((s) => db.prepare(s));
        stmts.push(
          db
            .prepare("INSERT INTO meta(key,value) VALUES('schema_version',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
            .bind(String(m.version))
        );
        try {
          await db.batch(stmts);
        } catch (e) {
          // another isolate may have upgraded at the same moment
          if ((await currentVersion(db)) >= m.version) continue;
          throw e;
        }
      }
    })().catch((e) => {
      ready = null;
      throw e;
    });
  }
  return ready;
}

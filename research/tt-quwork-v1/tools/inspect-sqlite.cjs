"use strict";
const { DatabaseSync } = require("node:sqlite");
const file = process.argv[2];
let db;
try { db = new DatabaseSync(file, { readOnly: true }); } catch (e) { console.log("OPEN_ERR", e.message); process.exit(0); }
const objs = db.prepare("select name, type, sql from sqlite_master where type in ('table','view') order by name").all();
for (const o of objs) {
  let rows = null;
  try { rows = db.prepare(`select count(*) as c from "${String(o.name).replace(/"/g, '""')}"`).get().c; } catch (e) {}
  console.log(JSON.stringify({ type: o.type, name: o.name, rows, sql: String(o.sql || "").replace(/\s+/g, " ").slice(0, 240) }));
}
db.close();
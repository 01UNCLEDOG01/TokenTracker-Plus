"use strict";

const fs = require("node:fs");

const REQUIRED_COLUMNS = ["key", "module", "page", "component", "slot", "text"];

function parseCsv(raw) {
  const rows = [];
  let row = [];
  let field = "";
  let inQuotes = false;

  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (inQuotes) {
      if (ch === "\"") {
        if (raw[i + 1] === "\"") {
          field += "\"";
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === "\"") {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\n") {
      row.push(field);
      field = "";
      if (!row.every((cell) => String(cell).trim() === "")) rows.push(row);
      row = [];
    } else if (ch !== "\r") {
      field += ch;
    }
  }

  row.push(field);
  if (!row.every((cell) => String(cell).trim() === "")) {
    rows.push(row);
  }

  return rows;
}

function readCopyRegistry(copyPath, { allowEmpty = false } = {}) {
  const raw = fs.readFileSync(copyPath, "utf8");
  const rows = parseCsv(raw || "");
  if (!rows.length) {
    throw new Error(`Copy registry is empty: ${copyPath}`);
  }

  const header = rows[0].map((cell) => String(cell).trim());
  const missing = REQUIRED_COLUMNS.filter((col) => !header.includes(col));
  if (missing.length) {
    throw new Error(`Copy registry missing columns: ${missing.join(", ")}`);
  }

  const idx = Object.fromEntries(header.map((col, index) => [col, index]));
  const records = rows.slice(1).flatMap((cells, rowIndex) => {
    const key = String(cells[idx.key] || "").trim();
    if (!key) return [];
    return [{
      key,
      module: String(cells[idx.module] || "").trim(),
      page: String(cells[idx.page] || "").trim(),
      component: String(cells[idx.component] || "").trim(),
      slot: String(cells[idx.slot] || "").trim(),
      text: String(cells[idx.text] ?? "").trim(),
      row: rowIndex + 2,
    }];
  });

  if (!allowEmpty && !records.length) {
    throw new Error(`Copy registry has no entries: ${copyPath}`);
  }
  return records;
}

module.exports = {
  REQUIRED_COLUMNS,
  parseCsv,
  readCopyRegistry,
};

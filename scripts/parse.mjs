// Разбор таблицы расписания FMI USM (экспорт CSV) для одной группы.
// Использование как модуль: import { parseCsv, parse } from "./parse.mjs"
// Из командной строки:      node scripts/parse.mjs orar.csv [2503] > schedule.json

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const TYPE_RE = /\((prel|pel|lab|sem|curs|c)\)/i;
const SUB_RE = /^\s*(I{1,2})\s*:\s*/;
const TIME_RE = /(\d{1,2})[:.](\d{2})\s*-\s*(\d{1,2})[:.](\d{2})/;
const TIME_AT_START = new RegExp("^" + TIME_RE.source);
const START_RE = /^\s*(\d{1,2})[.:](\d{2})\s+(?=\D)/;
const ROOM_RE = /[,\s]+(\d+[a-zA-Z]?\/\d*[a-zA-Z0-9]*)\s*$/;
const DATE_RE = /(\d{2})\.(\d{2})\.(\d{4})/;
const TYPES = { prel: "prelegere", pel: "prelegere", lab: "laborator", sem: "seminar", curs: "prelegere", c: "prelegere" };

// убрать пробелы и запятые по краям (как str.strip(" ,") в Python)
const strip = (s) => s.replace(/^[ ,]+|[ ,]+$/g, "");
const hm = (h, m) => `${String(Number(h)).padStart(2, "0")}:${m}`;

/** Простой CSV-парсер (RFC 4180): кавычки, переносы строк внутри ячеек. */
export function parseCsv(text) {
  const rows = [];
  let row = [], cell = "", q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"') {
        if (text[i + 1] === '"') { cell += '"'; i++; } else q = false;
      } else cell += c;
    } else if (c === '"') q = true;
    else if (c === ",") { row.push(cell); cell = ""; }
    else if (c === "\n") { row.push(cell); rows.push(row); row = []; cell = ""; }
    else if (c !== "\r") cell += c;
  }
  if (cell !== "" || row.length) { row.push(cell); rows.push(row); }
  return rows;
}

/** Одна ячейка → список занятий. */
export function parseCell(text, slotTime) {
  const lines = text.replace(/\r/g, "").split("\n").map(strip).filter(Boolean);
  if (!lines.length) return [];
  const isExam = lines.some((l) => l.toLowerCase().startsWith("examen"));
  const entries = [];
  let cur = null, timeOverride = null;

  for (let ln of lines) {
    const m = ln.match(TIME_AT_START);
    if (m && (ln === m[0] || isExam)) {
      timeOverride = `${hm(m[1], m[2])}-${hm(m[3], m[4])}`;
      ln = ln.slice(m[0].length).trim();
      if (!ln) continue;
    }
    if (isExam) {
      if (ln.toLowerCase().startsWith("examen")) {
        cur = { exam: true, subject: strip(ln.slice(6)), type: "examen", sub: "", details: [] };
        entries.push(cur);
      } else if (cur && !cur.subject) cur.subject = strip(ln);
      else if (cur) cur.details.push(ln);
      continue;
    }
    let sub = null;
    const sm = ln.match(SUB_RE);
    if (sm) { sub = sm[1]; ln = ln.slice(sm[0].length); }

    if (cur === null || sub || TYPE_RE.test(ln)) {
      let start = null;
      const m2 = ln.match(TIME_AT_START);
      if (m2) {
        start = `${hm(m2[1], m2[2])}-${hm(m2[3], m2[4])}`;
        ln = ln.slice(m2[0].length).trim();
      } else {
        const m3 = ln.match(START_RE);
        if (m3) { start = hm(m3[1], m3[2]); ln = ln.slice(m3[0].length); }
      }
      const tm = ln.match(TYPE_RE);
      const type = tm ? TYPES[tm[1].toLowerCase()] : "";
      const subject = strip(tm ? ln.slice(0, tm.index) : ln);
      const rest = tm ? strip(ln.slice(tm.index + tm[0].length)) : "";
      cur = { exam: false, subject, type, sub: sub || "", details: rest ? [rest] : [], start };
      entries.push(cur);
    } else {
      cur.details.push(ln);
    }
  }

  return entries.map((e) => {
    const det = strip(e.details.join(" "));
    let room = "", teacher = det;
    const rm = det.match(ROOM_RE);
    if (rm) { room = rm[1]; teacher = strip(det.slice(0, rm.index)); }
    let time = timeOverride || slotTime;
    if (e.start && e.start.includes("-")) time = e.start;
    else if (e.start) time = `${e.start}-${slotTime.split("-").pop()}`;
    return {
      time, slot_time: slotTime, sub: e.sub || "", subject: e.subject,
      type: e.type, exam: e.exam, teacher, room,
    };
  });
}

/** Строки CSV → { group, days: { "YYYY-MM-DD": { date, weekday, items } } } */
export function parse(rows, key = "2503") {
  let col = null, group = "";
  for (const r of rows.slice(0, 10)) {
    const i = r.findIndex((c) => c.includes(key));
    if (i >= 0) { col = i; group = r[i].trim(); break; }
  }
  if (col === null) throw new Error(`Группа ${key} не найдена в таблице`);

  const days = {};
  let date = null;
  for (const r of rows) {
    if (r.length <= col) continue;
    const dm = (r[1] || "").match(DATE_RE);
    if (dm) {
      date = `${dm[3]}-${dm[2]}-${dm[1]}`;
      days[date] ??= { date, weekday: r[1].split(",")[0].trim(), items: [] };
    }
    if (!date) continue;
    const tm = (r[2] || "").match(TIME_RE);
    if (!tm) continue;
    const slotTime = `${hm(tm[1], tm[2])}-${hm(tm[3], tm[4])}`;
    days[date].items.push(...parseCell(r[col], slotTime));
  }
  const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
  for (const d of Object.values(days)) d.items.sort((a, b) => cmp(a.time, b.time) || cmp(a.sub, b.sub));
  return { group, days };
}

// запуск из командной строки
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [file, key = "2503"] = process.argv.slice(2);
  if (!file) { console.error("Использование: node scripts/parse.mjs orar.csv [2503]"); process.exit(1); }
  const result = parse(parseCsv(readFileSync(file, "utf8")), key);
  process.stdout.write(JSON.stringify(result, null, 1) + "\n");
}

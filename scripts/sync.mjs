// Ежедневная синхронизация: скачать таблицу факультета, разобрать колонку группы,
// обновить site/data/*.json и записать изменения в журнал.
//
// Откуда брать расписание: config.json в корне репозитория
//   { "source": "<ссылка на Google-таблицу или CSV>", "group": "2503" }
//
// Переменные окружения (необязательные):
//   SOURCE_URL – новая ссылка на таблицу. Если синхронизация с ней прошла успешно,
//                она сохраняется в config.json и используется дальше каждый день.
//   GROUP      – новая группа (часть заголовка колонки), сохраняется так же
//   CSV_FILE   – взять локальный CSV вместо скачивания (для проверки)
//
// Прошедшие дни никогда не удаляются. Нужен Node.js 18+ (встроенный fetch), без npm-пакетов.

import { readFileSync, writeFileSync, existsSync, mkdirSync, appendFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseCsv, parse } from "./parse.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const DATA = join(ROOT, "site", "data");
const CONFIG = join(ROOT, "config.json");
const KEYS = ["time", "sub", "subject", "type", "exam", "teacher", "room"];
const TYPES = { prelegere: "лекция", laborator: "лаб.", seminar: "семинар", examen: "экзамен" };

const load = (name, fallback) => {
  const p = join(DATA, name);
  return existsSync(p) ? JSON.parse(readFileSync(p, "utf8")) : fallback;
};
const dump = (name, obj) => writeFileSync(join(DATA, name), JSON.stringify(obj, null, 1) + "\n", "utf8");

/**
 * Любая ссылка на таблицу → ссылка на скачивание CSV.
 * Понимает: обычную ссылку Google Sheets (…/d/<id>/edit?gid=…#gid=…),
 * опубликованную (…/d/e/<key>/pubhtml?gid=…) и прямую ссылку на .csv.
 */
export function csvUrl(source) {
  let u;
  try { u = new URL(source.trim()); } catch { throw new Error(`Это не ссылка: ${source}`); }
  if (!/^https?:$/.test(u.protocol)) throw new Error(`Нужна ссылка http(s): ${source}`);
  const gid = u.searchParams.get("gid") ?? (u.hash.match(/gid=(\d+)/) || [])[1] ?? "0";
  if (u.hostname === "docs.google.com") {
    const pub = u.pathname.match(/\/spreadsheets\/d\/e\/([\w-]+)/);
    if (pub) return `https://docs.google.com/spreadsheets/d/e/${pub[1]}/pub?output=csv&gid=${gid}`;
    const id = u.pathname.match(/\/spreadsheets\/d\/([\w-]+)/);
    if (id) return `https://docs.google.com/spreadsheets/d/${id[1]}/export?format=csv&gid=${gid}`;
    throw new Error("Это ссылка Google, но не на таблицу (нужна docs.google.com/spreadsheets/...)");
  }
  return u.href; // прямая ссылка на CSV
}

async function fetchCsv(source) {
  if (process.env.CSV_FILE) return readFileSync(process.env.CSV_FILE, "utf8");
  const url = csvUrl(source);
  const res = await fetch(url, { headers: { "User-Agent": "orar-sync/1.0" }, redirect: "follow" });
  if (!res.ok) throw new Error(`Google вернул HTTP ${res.status}`);
  const text = await res.text();
  if (text.trimStart().startsWith("<")) throw new Error("Вместо CSV пришла веб-страница — таблица, вероятно, закрыта. Откройте доступ «Все, у кого есть ссылка» (просмотр)");
  return text;
}

const itemKey = (it) => KEYS.map((k) => String(it[k] ?? "")).join("\u0001");

function describe(it) {
  const sub = it.sub ? ` [подгр. ${it.sub}]` : "";
  const type = it.type ? ` (${TYPES[it.type] || it.type})` : "";
  const room = it.room ? `, ауд. ${it.room}` : "";
  return `${it.time}${sub} ${it.subject}${type}, ${it.teacher || ""}${room}`.replace(/^[ ,]+|[ ,]+$/g, "");
}

function summarize(removed, added) {
  if (removed.length && !added.length) return "занятия убраны";
  if (added.length && !removed.length) return "добавлены занятия";
  const set = (xs) => new Set(xs.map((i) => `${i.subject}|${i.sub}`));
  const r = set(removed), a = set(added);
  if (r.size === a.size && [...r].every((x) => a.has(x))) {
    const tr = new Set(removed.map((i) => i.time)), ta = new Set(added.map((i) => i.time));
    const sameTimes = tr.size === ta.size && [...tr].every((x) => ta.has(x));
    return sameTimes ? "изменены аудитория или преподаватель" : "перенесено время";
  }
  return "расписание дня изменено";
}

// сегодняшняя дата по Кишинёву (с учётом летнего времени)
const todayChisinau = () => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Chisinau" }).format(new Date());
const byStr = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

async function main() {
  mkdirSync(DATA, { recursive: true });
  const config = existsSync(CONFIG) ? JSON.parse(readFileSync(CONFIG, "utf8")) : {};
  const SOURCE = (process.env.SOURCE_URL || "").trim() || config.source;
  const GROUP = (process.env.GROUP || "").trim() || config.group || "2503";
  if (!SOURCE) throw new Error("Не задана ссылка на таблицу: укажите source в config.json");
  console.log(`Источник: ${SOURCE}\nГруппа: ${GROUP}`);

  const fresh = parse(parseCsv(await fetchCsv(SOURCE)), GROUP);
  if (!Object.keys(fresh.days).length) throw new Error(`Группа ${GROUP} найдена, но дней нет — формат таблицы изменился?`);

  const old = load("schedule.json", { group: fresh.group, days: {} });
  const changes = load("changes.json", []);
  const today = todayChisinau();
  const now = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
  const firstRun = !Object.keys(old.days).length;
  const oldMeta = load("meta.json", {});
  // новая таблица (например, новый семестр): не засыпаем журнал сотней «добавленных дней»
  const sourceChanged = Boolean(oldMeta.source) && (oldMeta.source !== SOURCE || (oldMeta.groupKey && oldMeta.groupKey !== GROUP));

  const days = { ...old.days };
  const log = [];
  const allDates = [...new Set([...Object.keys(old.days), ...Object.keys(fresh.days)])].sort();

  for (const date of allDates) {
    const o = old.days[date], n = fresh.days[date];
    if (!n) {
      if (date < today) continue; // историю не трогаем
      delete days[date];
      log.push({ at: now, date, summary: "день убран из таблицы", removed: o.items.map(describe), added: [] });
      continue;
    }
    if (!o) {
      days[date] = n;
      if (!firstRun && !sourceChanged) log.push({ at: now, date, summary: "добавлен новый день", removed: [], added: n.items.map(describe) });
      continue;
    }
    const ok = new Map(o.items.map((i) => [itemKey(i), i]));
    const nk = new Map(n.items.map((i) => [itemKey(i), i]));
    const removed = [...ok.keys()].filter((k) => !nk.has(k)).map((k) => ok.get(k));
    const added = [...nk.keys()].filter((k) => !ok.has(k)).map((k) => nk.get(k));
    if (!removed.length && !added.length) continue;
    days[date] = n;
    log.push({
      at: now, date, summary: summarize(removed, added),
      removed: removed.map(describe).sort(byStr), added: added.map(describe).sort(byStr),
    });
  }

  if (sourceChanged) {
    const ds = Object.keys(fresh.days).sort();
    log.unshift({
      at: now, date: ds[0], summary: `подключена новая таблица (${fresh.group}, ${ds[0]} – ${ds[ds.length - 1]})`,
      removed: [], added: [],
    });
  }

  const sortedDays = Object.fromEntries(Object.entries(days).sort(([a], [b]) => byStr(a, b)));
  dump("schedule.json", { group: fresh.group, days: sortedDays });
  if (log.length) dump("changes.json", [...log, ...changes].slice(0, 200));
  else if (!existsSync(join(DATA, "changes.json"))) dump("changes.json", []);
  dump("meta.json", {
    synced_at: now, group: fresh.group, days: Object.keys(sortedDays).length,
    source: SOURCE, groupKey: GROUP,
  });

  // синхронизация прошла успешно — запоминаем источник и группу для следующих запусков
  if (config.source !== SOURCE || config.group !== GROUP) {
    writeFileSync(CONFIG, JSON.stringify({ ...config, source: SOURCE, group: GROUP }, null, 1) + "\n", "utf8");
    console.log("config.json обновлён: новый источник сохранён");
  }

  console.log(`${fresh.group}: ${Object.keys(sortedDays).length} дней, изменений: ${log.length}`);
  for (const c of log) console.log(`  ${c.date}: ${c.summary}`);

  // сводка на странице запуска в GitHub Actions
  if (process.env.GITHUB_STEP_SUMMARY && log.length) {
    let md = "### Изменения в расписании\n\n";
    for (const c of log) {
      md += `**${c.date}** — ${c.summary}\n\n`;
      md += c.removed.map((x) => `- ~~${x}~~\n`).join("") + c.added.map((x) => `- ${x}\n`).join("");
    }
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, md);
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error("Ошибка:", e.message); process.exit(1); });
}

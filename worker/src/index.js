// Telegram-бот расписания КФ МГУ: webhook + cron (раз в минуту). Cloudflare Workers + D1.
import ROOMS from "./rooms.json";
const TZ = 5 * 3600 * 1000; // Казахстан, UTC+5 без перехода на летнее время
const SUPPORT_URL = "https://t.me/aitufmstaff";
const supportKb = { inline_keyboard: [[{ text: "✉️ Написать в поддержку", url: SUPPORT_URL }]] };
const GREETINGS = [
  "Бодрого понедельника! ☕ Пусть зарядки хватит до самого вечера, лекции будут понятными, а задачи решаются с первого раза. Отличной недели!",
  "Доброе утро! ✨ Желаю лёгкого старта, интересных пар и побольше свободного времени после учёбы. Продуктивной недели!",
  "С началом новой недели! 📚 Пусть все дедлайны сдаются вовремя, преподаватели будут в хорошем настроении, а силы не кончаются. Успехов!",
  "Привет, понедельник! ⚡ Желаю ясной головы, полезных инсайтов и только приятных новостей на парах. Вперёд к новым знаниям!",
  "Доброе утро! 🌟 Пусть эта неделя принесёт крутые идеи, лёгкие задания и повод гордиться собой. Удачного дня!",
  "С понедельником! 🔥 Желаю неиссякаемой энергии, стабильного Wi-Fi и отличных результатов во всех проектах. Всё получится!",
  "Новая неделя — новый рывок! 🎯 Пусть расписание радует, сложные темы даются легко, а усталость обходит стороной. Хорошей недели!",
  "Бодрого утра! 💡 Желаю вдохновения на учёбу, дружной группы и побольше поводов для улыбки. Отличного старта!",
  "С добрым утром понедельника! 🍀 Пусть неделя пролетит продуктивно, нужные ответы находятся быстро, а сон будет крепким. Удачи на парах!",
  "Время покорять эту неделю! 🏆 Желаю свежего взгляда, лёгких практик и отличного настроения с самого утра. Поехали!",
];
// Карты кабинетов: PNG лежат в репозитории (maps/png), Telegram сам скачивает их по ссылке
const MAP_BASE = "https://raw.githubusercontent.com/milanastyopkina/msukzparser/main/maps/";
const MAP_LEAD = 20;                                            // за сколько минут до пары присылать карту
const roomNo = (l) => (!l.zid && l.mode !== "ДО" && /^(\d{3})(?!\d)/.exec(l.room || "")?.[1]) || null;
const mapUrl = (no) => (ROOMS[no] ? MAP_BASE + ROOMS[no].img.split("/").map(encodeURIComponent).join("/") : null);
const FEEDS = {
  ann: "📢 Объявления", news: "📰 Новости", conf: "🎓 Конференции и семинары",
  lect: "🎤 Гостевые лекции", olymp: "🏆 Олимпиады", school: "🏫 Школы юных МГУ",
};
const DEFAULT_FEEDS = ["ann"];   // что включается новому пользователю
const NEWS_MAX_AGE = 3 * 86400;  // старше 3 суток в рассылку не попадает
const nowSec = (env) => Math.floor((env.DEV === "1" && env.FAKE_NOW ? Date.parse(env.FAKE_NOW) : Date.now()) / 1000);
const DOW = ["Вс", "Пн", "Вт", "Ср", "Чт", "Пт", "Сб"];

const nowLocal = (env) => new Date((env.DEV === "1" && env.FAKE_NOW ? Date.parse(env.FAKE_NOW) : Date.now()) + TZ);
const iso = (d) => d.toISOString().slice(0, 10);
const addDays = (d, n) => new Date(d.getTime() + n * 86400000);
const hhmm = (m) => String(Math.floor(m / 60)).padStart(2, "0") + ":" + String(m % 60).padStart(2, "0");
const esc = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const fmtDate = (s) => { const d = new Date(s + "T00:00:00Z"); return `${DOW[d.getUTCDay()]} ${s.slice(8)}.${s.slice(5, 7)}`; };

async function tg(env, method, body) {
  try {
    const r = await fetch(`${env.TG_API || "https://api.telegram.org"}/bot${env.BOT_TOKEN}/${method}`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    return await r.json().catch(() => ({ ok: false, error_code: r.status }));
  } catch { return { ok: false, error_code: 0 }; } // сеть
}
// Telegram режет сообщения длиннее 4096 символов: делим по пустым строкам (HTML-теги внутри абзаца не рвутся)
const LIMIT = 3900;
function parts(text) {
  if (text.length <= LIMIT) return [text];
  const out = []; let cur = "";
  for (const p of text.split("\n\n")) {
    const piece = p.length > LIMIT ? p.slice(0, LIMIT) : p;
    if (cur && cur.length + piece.length + 2 > LIMIT) { out.push(cur); cur = ""; }
    cur = cur ? cur + "\n\n" + piece : piece;
  }
  if (cur) out.push(cur);
  return out;
}
async function send(env, chat_id, text, extra = {}) {
  const ps = parts(text); let r;
  for (let i = 0; i < ps.length; i++)
    r = await tg(env, "sendMessage", { chat_id, text: ps[i], parse_mode: "HTML", disable_web_page_preview: true,
      ...(i === ps.length - 1 ? extra : {}) });
  return r;
}
async function sendPhoto(env, chat_id, photo, caption, extra = {}) {
  return tg(env, "sendPhoto", { chat_id, photo, caption, parse_mode: "HTML", ...extra });
}
// постоянное сравнение строк (секреты не угадываются по времени ответа)
function safeEq(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length < 16 || a.length !== b.length) return false;
  let x = 0; for (let i = 0; i < a.length; i++) x |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return x === 0;
}
// защита от флуда: не больше 20 действий в минуту с одного чата (в памяти изолята, best-effort)
const hits = new Map();
function flood(chat) {
  const now = Date.now(), w = 60000;
  const h = (hits.get(chat) || []).filter((t) => now - t < w);
  h.push(now); hits.set(chat, h);
  if (hits.size > 5000) for (const [k, v] of hits) if (now - v[v.length - 1] > w) hits.delete(k);
  return h.length > 20 ? (h.length === 21 ? "warn" : "drop") : "";
}
const okUrl = (u) => /^https:\/\/(www\.)?msu\.kz\//.test(u || "");

function roomOf(l) {
  return l.room || (l.mode === "ДО" ? "онлайн" : "—");
}
// Прежний вид (настройка в /notify): «601 (Zoom 947 0912 0017, код 9350)» без ссылки
const roomOldZoom = (l) => { const r = roomOf(l); return l.zid ? `${r}${l.zcode ? ` (Zoom ${l.zid}, код ${l.zcode})` : ` (Zoom ${l.zid})`}` : r; };
// Zoom: вместо «ID + код» даём одну ссылку. Telegram открывает только https, поэтому ссылка ведёт на страницу бота /z/<ID>/<код>,
// а та сразу открывает приложение Zoom (zoommtg:// на компьютере, zoomus:// на телефоне) с уже подставленным кодом.
const zoomUrl = (l, origin) => {
  const id = String(l.zid).replace(/\D/g, ""), code = String(l.zcode || "").replace(/[^A-Za-z0-9]/g, "");
  return `${origin}/z/${id}${code ? "/" + code : ""}`;
};
function zoomPage(id, code) {
  const e = (x) => String(x).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const q = `confno=${encodeURIComponent(id)}${code ? "&pwd=" + encodeURIComponent(code) : ""}&zc=0`;
  const web = `https://zoom.us/wc/join/${encodeURIComponent(id)}${code ? "?pwd=" + encodeURIComponent(code) : ""}`;
  return `<!doctype html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Zoom</title>
<style>body{font:18px system-ui,sans-serif;max-width:420px;margin:12vh auto;padding:0 20px;text-align:center}a.b{display:block;margin:14px 0;padding:14px;border-radius:10px;background:#2d8cff;color:#fff;text-decoration:none}a.w{color:#555}code{font-size:22px;letter-spacing:.05em}</style></head><body>
<p>Открываем Zoom…</p>
<a class="b" id="app" href="zoommtg://zoom.us/join?${q}">Открыть в приложении Zoom</a>
<a class="w" href="${web}">Открыть в браузере</a>
<p>ID: <code>${e(id)}</code>${code ? `<br>Код: <code>${e(code)}</code>` : ""}</p>
<script>var m=/Android|iPhone|iPad|iPod/i.test(navigator.userAgent),u=(m?"zoomus":"zoommtg")+"://zoom.us/join?${q}";document.getElementById("app").href=u;setTimeout(function(){location.href=u},300)</script>
</body></html>`;
}
// Оформление расписания: разделители можно поменять одной строкой.
// Адрес Worker'а для ссылок на Zoom (запоминается при первом запросе, по умолчанию — боевой адрес)
let ZOOM_ORIGIN = "https://msu-schedule-bot.msukz-bot.workers.dev";
const DIV_DAY = "────୨ৎ────";               // под заголовком дня
const DIV_WEEK = "°❀⋆.ೃ࿔*:･°❀⋆";           // между днями в /week
const PAIR_EMOJI = ["", "1️⃣", "2️⃣", "3️⃣", "4️⃣", "5️⃣", "6️⃣", "7️⃣", "8️⃣"];
function lessonLine(l, zold = false) {
  const sub = l.sub ? ` [подгр. ${esc(l.sub)}]` : "";
  const kind = l.kind ? ` · <i>${esc(l.kind)}</i>` : "";
  const num = PAIR_EMOJI[l.pair] || "🕘";
  return `${num} ${hhmm(l.start_min)}–${hhmm(l.end_min)}\n<b>${esc(l.subject)}</b>${kind}${sub}\n` +
    `🚪 ${esc(zold ? roomOldZoom(l) : roomOf(l))}` + (l.zid && !zold ? ` · <a href="${zoomUrl(l, ZOOM_ORIGIN)}">📹 Zoom</a>` : "") +
    (l.teacher ? ` · 👤 ${esc(l.teacher)}` : "") +
    // Zoom: ID и пароль на отдельных строках в моноширинном виде — по нажатию копируются
    (l.zid && !zold ? `\nКод конференции: <code>${esc(l.zid)}</code>` + (l.zcode ? `\nПароль: <code>${esc(l.zcode)}</code>` : "") : "");
}
function dayFromRows(group, date, rows, title, zold = false) {
  const head = `${title ?? "📅"} <b>${fmtDate(date)}</b> · ${esc(group)}`;
  if (!rows.length) return `${head}\nЗанятий нет.`;
  return `${head}\n${DIV_DAY}\n\n` + rows.map((l) => lessonLine(l, zold)).join("\n\n");
}
function rangeFromRows(group, rows, title, zold = false) {
  if (!rows.length) return `${title} · ${esc(group)}\nРасписание на эту неделю пока не найдено на Moodle. Как только оно появится, оно будет здесь.`;
  const by = {};
  for (const l of rows) (by[l.date] ||= []).push(l);
  return `${title} · ${esc(group)}\n\n` + Object.keys(by).map((d) =>
    `<b>${fmtDate(d)}</b>\n${DIV_DAY}\n\n` + by[d].map((l) => lessonLine(l, zold)).join("\n\n")).join(`\n\n${DIV_WEEK}\n\n`);
}
const monOf = (s) => { const d = new Date(s + "T00:00:00Z"); return iso(addDays(d, -((d.getUTCDay() + 6) % 7))); };
const NO_WEEK = "Расписание на эту неделю не найдено на Moodle, поэтому бот не знает, есть ли пары. " +
  "Если у вас есть занятия — напишите в /support и пришлите фото или файл расписания.";
async function dayText(env, group, date, title, zold = false) {
  const { results } = await env.DB.prepare(
    "SELECT * FROM cur_lessons WHERE group_code=?1 AND date=?2 ORDER BY start_min, sub").bind(group, date).all();
  if (!results.length && !fmtDate(date).startsWith("Вс")) {
    const mon = monOf(date);
    const any = await env.DB.prepare("SELECT 1 FROM cur_lessons WHERE group_code=?1 AND date BETWEEN ?2 AND ?3 LIMIT 1")
      .bind(group, mon, iso(addDays(new Date(mon + "T00:00:00Z"), 5))).first();
    if (!any) return `${title} <b>${fmtDate(date)}</b> · ${esc(group)}\n${NO_WEEK}`;
  }
  return dayFromRows(group, date, results, title, zold);
}
async function rangeText(env, group, from, days, title, zold = false) {
  const to = iso(addDays(new Date(from + "T00:00:00Z"), days - 1));
  const { results } = await env.DB.prepare(
    "SELECT * FROM cur_lessons WHERE group_code=?1 AND date BETWEEN ?2 AND ?3 ORDER BY date, start_min, sub").bind(group, from, to).all();
  return rangeFromRows(group, results, title, zold);
}

// Парсер Moodle запускается один раз в день вечером (см. sync.yml, ~18:50–19:00 по Астане): по просьбе техотдела вуза
const UPDATE_HOUR = 19;
const JOKE_HOUR = 9;          // во сколько приходит анекдот дня
const MON_GEN = ["января", "февраля", "марта", "апреля", "мая", "июня", "июля", "августа", "сентября", "октября", "ноября", "декабря"];
const dayMonth = (s) => `${+s.slice(8)} ${MON_GEN[+s.slice(5, 7) - 1]}`;
async function freshness(env) {
  const r = await env.DB.prepare("SELECT v FROM meta WHERE k='checked'").first();
  if (!r?.v) return "";
  const c = new Date(Date.parse(r.v) + TZ), n = nowLocal(env);
  const nm = n.getUTCHours() * 60 + n.getUTCMinutes();
  // сегодняшнее обновление ещё впереди (или как раз идёт) -> «сегодня», иначе -> завтра
  const todayAhead = nm < UPDATE_HOUR * 60 || (iso(c) < iso(n) && nm < (UPDATE_HOUR + 1) * 60);
  const nextDay = todayAhead ? iso(n) : iso(addDays(n, 1));
  // «на 19:00» пишем, только если проверка была в вечернее окно; внеплановая (ручной запуск, задержка Actions) — просто дата
  const when = c.getUTCHours() >= UPDATE_HOUR - 1 ? `актуально на ${UPDATE_HOUR}:00, ${dayMonth(iso(c))}` : `обновлено ${dayMonth(iso(c))}`;
  return `\n\n🕒 <i>Расписание ${when}. Следующее обновление: ${dayMonth(nextDay)} в ${UPDATE_HOUR}:00.</i>`;
}
// ---------------------------------------------------------------- Неверное расписание в Moodle
// Парсер (parser/sync.py) кладёт в meta 'wrong' группы, для которых на Moodle лежит файл с чужим расписанием:
// {"ВМК-21": {"week": "2026-11-23", "title": "…"}}. Студентам этих групп один раз за неделю приходит предупреждение,
// и оно же добавляется к ответам /today, /week и т.п.
async function wrongGroups(env) {
  const r = await env.DB.prepare("SELECT v FROM meta WHERE k='wrong'").first();
  let w; try { w = r?.v ? JSON.parse(r.v) : {}; } catch { return {}; }
  const cutoff = iso(addDays(nowLocal(env), -6));                  // неделя (пн) закончилась в субботу
  for (const k of Object.keys(w)) if (!w[k]?.week || w[k].week < cutoff) delete w[k];
  return w;
}
const wrongText = (code) => `⚠️ <b>${esc(code)}</b>: у вас загружено неверное расписание в Moodle (в файле расписание другой группы). ` +
  `Прошу обратиться с правильным файлом расписания к @aitufmstaff.`;

async function reply(env, chat, text, extra = {}) { return send(env, chat, text + (await freshness(env)), extra); }

async function groupKeyboard(env, course) {
  const { results } = await env.DB.prepare("SELECT code, degree, course FROM groups ORDER BY degree DESC, code").all();
  if (!results.length) return null;
  const rows = []; let row = [];
  for (const g of results) {
    row.push({ text: /^ВМК-\d+$/.test(g.code) ? `${g.code} (ВМ-${g.code.slice(4)})` : g.code, callback_data: "g:" + g.code });
    if (row.length === 3) { rows.push(row); row = []; }
  }
  if (row.length) rows.push(row);
  return { inline_keyboard: rows };
}

async function subsKeyboard(env, chat) {
  const { results } = await env.DB.prepare("SELECT feed FROM subs WHERE chat_id=?1").bind(chat).all();
  const on = new Set(results.map((r) => r.feed));
  return { inline_keyboard: Object.entries(FEEDS).map(([k, name]) => [{ text: (on.has(k) ? "✅ " : "⬜ ") + name, callback_data: "s:" + k }]) };
}
// Статистика по направлениям: считаем только количество людей по префиксу кода группы (М-21 -> «М»)
const FACULTY_NAME = { mm: "Мехмат", vmk: "ВМК", pmim: "ПМиМ", eco: "Экология", econ: "Экономика", phil: "Филология", other: "Другие" };
const FACULTY_OF = { "М": "mm", "ВМ": "vmk", "ВМК": "vmk", "ПМИМ": "pmim", "Г": "eco", "ГМ": "eco", "Э": "econ", "ЭМ": "econ", "Ф": "phil", "ФМ": "phil" };
async function statsText(env) {
  const { results } = await env.DB.prepare(
    `SELECT u.group_code, g.degree, COUNT(*) c FROM users u LEFT JOIN groups g ON g.code=u.group_code
     WHERE u.group_code IS NOT NULL GROUP BY u.group_code, g.degree`).all();
  const lv = { bachelor: {}, master: {} }; const tot = { bachelor: 0, master: 0 };
  for (const r of results) {
    const pre = String(r.group_code).split("-")[0].toUpperCase();
    const deg = r.degree ? (r.degree === "master" ? "master" : "bachelor") : (MASTER_PREFIX.has(pre) ? "master" : "bachelor");
    const f = FACULTY_OF[pre] || "other";
    lv[deg][f] = (lv[deg][f] || 0) + r.c; tot[deg] += r.c;
  }
  const medals = ["🥇", "🥈", "🥉"];
  const block = (deg, title) => {
    const rows = Object.entries(lv[deg]).sort((a, b) => b[1] - a[1] || (a[0] === "other") - (b[0] === "other"))
      .slice(0, 3).map(([f, c], i) => `${medals[i]} ${FACULTY_NAME[f]} — ${c}`);   // только первые три места
    return rows.length ? `<b>${title}</b> (${tot[deg]})\n${rows.join("\n")}` : "";
  };
  return `📊 <b>Итоги недели</b>\nПользователей Мудлика: <b>${tot.bachelor + tot.master}</b>\n\n` +
    [block("bachelor", "🎓 Бакалавриат"), block("master", "🎓 Магистратура")].filter(Boolean).join("\n\n");
}
const SUBS_TEXT = "Выберите, о чём присылать короткие уведомления (заголовок + ссылка на сайт msu.kz). Нажатие включает/выключает раздел:";

const NOTIFY_TEXT = "Настройки уведомлений. Нажатие включает или выключает пункт.\n\nНапример, чтобы получать только расписание на неделю, оставьте включённым первый пункт и выключите расписание дня и напоминания перед парами.";
// Отдельные виды напоминаний: колонки *_off (пусто или 0 — включено, 1 — выключено), чтобы у всех старых пользователей
// всё оставалось включённым без переноса данных.
const NOTIFY_COLS = { "n:w": "week_off", "n:d": "day_off", "n:p": "pre_off", "n:z": "zoom_old" };
async function notifyKeyboard(env, chat) {
  const u = await env.DB.prepare("SELECT notify, map_pre, jokes, week_off, day_off, pre_off, zoom_old FROM users WHERE chat_id=?1").bind(chat).first();
  const on = (v) => (v ? "⬜ " : "✅ ");
  return { inline_keyboard: [
    [{ text: (u?.notify ? "🔔 Уведомления: вкл" : "🔕 Уведомления: выкл"), callback_data: "n:t" }],
    [{ text: on(u?.week_off) + "Расписание недели (вс вечером)", callback_data: "n:w" }],
    [{ text: on(u?.day_off) + "Расписание дня (за час до первой пары)", callback_data: "n:d" }],
    [{ text: on(u?.pre_off) + "Напоминание перед каждой парой", callback_data: "n:p" }],
    [{ text: (u?.map_pre ? "✅ " : "⬜ ") + `Карта кабинета за ${MAP_LEAD} мин до пары` + (u?.pre_off ? " (с напоминанием)" : ""), callback_data: "n:m" }],
    [{ text: u?.zoom_old === 1 ? "📹 Zoom: ID и код в скобках (как раньше)" : "📹 Zoom: ссылка, ID и пароль отдельно", callback_data: "n:z" }],
    [{ text: (u?.jokes === 1 ? "✅ " : "⬜ ") + `Анекдот дня в ${JOKE_HOUR}:00`, callback_data: "n:j" }] ] };
}

async function userGroup(env, chat) {
  const u = await env.DB.prepare("SELECT group_code, notify, zoom_old, base FROM users WHERE chat_id=?1").bind(chat).first();
  return u;
}

async function chooseGroup(env, chat) {
  const kb = await groupKeyboard(env, null);
  if (!kb) return send(env, chat, "Расписание ещё не загружено. Попробуйте позже.");
  return send(env, chat, "Выберите свою группу:", { reply_markup: kb });
}

const INFO_TEXT = `<b>Что умеет Мудлик</b>

Выберите группу через /start — и бот будет показывать расписание и напоминать о парах.

<b>Расписание</b>
/today — на сегодня
/tomorrow — на завтра
/week — на текущую неделю
/nextweek — на следующую неделю (доступно, как только оно появится на сайте)
/next — ближайшая пара
/group — сменить группу
/room 507 — карта кабинета (5–7 этажи)
/where — где сейчас (или следующая) моя пара, с картой кабинета
/freerooms — какие кабинеты сейчас свободны и до скольких; можно выбрать другой день и время (/freerooms 26.11 14:10). Список считается по расписанию, поэтому кабинет всё же может быть занят.

<b>Уведомления</b> (включены по умолчанию)
• в воскресенье в ${UPDATE_HOUR}:00 — расписание на всю следующую неделю с кабинетами
• за час до первой пары — расписание на день
• за 15 минут до каждой пары — какая пара и в каком кабинете
В /notify каждый вид уведомлений включается и выключается отдельно: например, можно оставить только расписание на неделю. Там же можно включить карту кабинета: за 20 минут до пары бот пришлёт карту этажа с отмеченным кабинетом.
Выключить и включить все уведомления: /notify off и /notify on

<b>Инструменты</b>
/calc — калькулятор баллов по БРС: введите максимумы по пунктам и свои баллы (неизвестные — прочерком), бот посчитает, сколько нужно на 5, 4 и 3 и возможно ли это. Предметы можно сохранить.
/deadlines — свои дедлайны и экзамены: бот покажет, сколько осталось, и напомнит, когда выберете: за неделю, за день или за час. Быстро добавить: /deadlines 15.12 10:00 КР по макро

<b>Новости и объявления</b>
/news — выберите, какие разделы сайта msu.kz вам интересны: объявления, новости, конференции и семинары, гостевые лекции, олимпиады, школы юных МГУ. По умолчанию включены только «Объявления». Приходит короткий заголовок и ссылка на сайт.

<b>Анекдот дня</b>
Каждое утро в ${JOKE_HOUR}:00 — один анекдот (включить и выключить: /notify). Последний можно открыть командой /joke.

<b>Итоги недели</b>
Каждое воскресенье около 13:00 бот присылает, сколько пользователей по направлениям отдельно в бакалавриате и магистратуре.

<b>Актуальность</b>
Расписание обновляется раз в день, вечером в ${UPDATE_HOUR}:00. Внизу каждого ответа указана дата последнего обновления и следующего. Если расписание изменилось в течение дня, напишите нам через /support, мы обновим вручную.

<b>Поддержка</b>
/support — написать нам, если нашли ошибку. Приложите фото или файл настоящего расписания, мы обновим его вручную.

Бот работает только в личных сообщениях.`;

// Разовая рассылка всем пользователям (по одному разу на id). Чтобы разослать новое — задайте
// const BROADCAST = { id: "upd2", text: `...` }; (новый id), задеплойте, а после рассылки верните null.
// until (необязательно) — последний день рассылки: после него новые пользователи её уже не получат
const BROADCAST = { id: "upd_dec21", until: "2026-12-22", text: `✨ <b>Мини-обновление Мудлика</b>

📋 <b>Базовое расписание.</b> Если в Moodle ещё нет расписания на неделю, бот предложит кнопками показывать прошлый числитель или знаменатель, пока не выложат новое. Откройте /week или /nextweek, кнопки будут там. Когда появится официальное расписание, оно само заменит базовое.

📝 <b>Зачёты.</b> Для части групп расписание этой недели пришлось загрузить вручную, с фото стенда и присланных файлов. Если у вас не отображались зачёты, загляните в /week ещё раз. Если что-то не совпадает с настоящим расписанием, напишите в /support.

🎅 <b>Тайный Санта.</b> Запись открыта до 22 декабря включительно: нажмите /santa и «Участвую». Ничего покупать не нужно, вы просто напишете тёплое поздравление случайному студенту КФ МГУ и сами получите поздравление 30–31 декабря.` };
const bcActive = (today) => !!BROADCAST && (!BROADCAST.until || today <= BROADCAST.until);

// ---------------------------------------------------------------- Анекдот дня
// Раз в сутки в 9:00 присылаем один случайный анекдот из категории «Бородатые анекдоты» (smeshnye-anekdoty.com, ~30 страниц по 30).
// Один запрос к сайту в день: случайная страница -> случайный ещё не присылавшийся анекдот. Мат заменяем звёздочками.
// Только тем, кто согласился (users.jokes=1).
// Всем остальным один раз приходит вопрос с кнопками «Да/Нет»; без ответа (jokes IS NULL) человек просто ничего не получает,
// а остальные уведомления идут как обычно. Рассылка использует только остаток лимита отправок и не мешает расписанию.
const JOKE_URL = "https://smeshnye-anekdoty.com/cat/4";
const JOKE_SRC = "smeshnye-anekdoty.com";
const jokePageUrl = (p) => (p > 1 ? `${JOKE_URL}?p_=${p}` : JOKE_URL);
const JOKE_ASK_FROM = 11 * 60, JOKE_ASK_TO = 20 * 60;           // когда задаём вопрос (после утренних рассылок)
const JOKE_ASK_TEXT = "😄 <b>Хотите получать анекдот дня?</b>\n\nКаждое утро в 9:00 — один анекдот. Передумать можно в любой момент в /notify.";
const JOKE_KB = { inline_keyboard: [
  [{ text: "✅ Да, хочу", callback_data: "j:1" }],
  [{ text: "🚫 Не хочу получать такого рода уведомления", callback_data: "j:x" }],
  [{ text: "❌ Нет, спасибо", callback_data: "j:0" }] ] };
// Темы, которые не присылаем совсем (берём другой анекдот). Мат сюда не входит: его закрываем звёздочками (censor).
const JOKE_BAD = /проститутк|шлюх|сиськ|трахат|трахн|секс|путин|путл/i;
// Мат: проверяем каждое слово целиком, чтобы не задеть обычные слова («небо», «психует», «мудрый», «сучок»).
const MAT_WORD = /^(?:(?:на|по|от|ни|за|до|при|о|вы|об|раз|рас)?х[уy][йеёяию]|.*пизд|бля(?:д|ть|$)|(?:за|по|на|вы|от|у|съ|разъ|до|при|про|пере|под|подъ|о|об|въ|вз|из|недо|долбо)?[её]б(?:[аеиоуыё]|л|н|ст|$)|муд(?:ак|ил|о[зх])|залуп|гандон|пид[оа]?р|су(?:ка|ки|ку|кой|чк))/i;
const censor = (t) => t.replace(/[А-Яа-яЁё]+/g, (w) => (MAT_WORD.test(w) ? w[0] + "*".repeat(Math.max(1, w.length - (w.length > 3 ? 2 : 1))) + (w.length > 3 ? w.at(-1) : "") : w));

function jokeText(text) { return `😄 <b>Анекдот дня</b>\n\n${esc(text)}\n\n<i>${JOKE_SRC}</i>`; }

// Страница «Лучшие анекдоты дня»: сверху лучший анекдот вчерашнего дня, ниже — лучшие за эту же дату прошлых лет.
// Каждый анекдот: <b>дата</b></font>:</div> <div class="anekdot"><p> …текст… </p></div>
const ENT = { nbsp: " ", quot: '"', amp: "&", lt: "<", gt: ">", laquo: "«", raquo: "»", mdash: "—", ndash: "–", hellip: "…", apos: "'" };
function htmlText(x) {
  return x.replace(/<br\s*\/?>/gi, "\n").replace(/<[^>]+>/g, "")
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
      if (e[0] === "#") { const n = e[1].toLowerCase() === "x" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10); return n > 0 && n < 0x110000 ? String.fromCodePoint(n) : ""; }
      return ENT[e.toLowerCase()] ?? m;
    })
    .replace(/[ \t\r\f\v\u00a0]+/g, " ").replace(/ *\n */g, "\n").trim();
}
function parseJokes(html) {
  const out = [];
  // smeshnye-anekdoty.com: <div class="item joke-123"> <p>…</p><p>…</p> <div class="footer">
  const re2 = /<div class="item joke-\d+">([\s\S]*?)<div class="footer">/gi;
  for (let m; (m = re2.exec(html)); ) { const t = htmlText(m[1].replace(/<\/p>\s*<p[^>]*>/gi, "\n")); if (t) out.push(censor(t)); }
  if (out.length) return out;
  // Разметка на сайте старая (HTML 3.2): кавычки и закрывающие теги могут отсутствовать, регистр любой — берём текст до </div>.
  const re = /<div[^>]*class\s*=\s*["']?anekdot(?=["'\s>])[^>]*>([\s\S]*?)<\/div>/gi;
  for (let m; (m = re.exec(html)); ) { const t = htmlText(m[1]); if (t) out.push(t); }
  return out;
}
// Подходящий анекдот: уже присылавшиеся (seen) и неподходящие пропускаем. shuffle — случайный, иначе первый по порядку.
function pickJoke(list, seen = new Set(), shuffle = false) {
  if (shuffle) { list = list.slice(); for (let i = list.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [list[i], list[j]] = [list[j], list[i]]; } }
  for (const t of list) {
    if (t.length >= 30 && t.length <= 900 && !JOKE_BAD.test(t) && !seen.has(t)) return t;
  }
  return null;
}
// Сайт может не пускать запросы с серверов Cloudflare (403 и т.п.). Тогда анекдоты подкладывает GitHub Actions
// (parser/jokes.py) в запас: строки jokes с day = 'p:…'. Запас берём только когда прямой запрос не удался.
async function fetchJoke(seen, url = null, pages = 30) {
  const page = 1 + Math.floor(Math.random() * Math.max(1, pages));
  const random = !url;
  url ||= jokePageUrl(page);
  try {
    const r = await fetch(url, { headers: {
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36",
      "Accept": "text/html,application/xhtml+xml", "Accept-Language": "ru-RU,ru;q=0.9" }, signal: AbortSignal.timeout(8000) });
    if (!r.ok) return { err: "HTTP " + r.status };
    const buf = await r.arrayBuffer();
    const ct = r.headers.get("content-type") || "";
    const head = new TextDecoder("latin1").decode(buf.slice(0, 2048));
    const cs = (ct.match(/charset=([\w-]+)/i) || head.match(/charset=["']?([\w-]+)/i) || [])[1] || "utf-8";
    let html; try { html = new TextDecoder(cs).decode(buf); } catch { html = new TextDecoder("utf-8").decode(buf); }
    const list = parseJokes(html);
    const last = Number((html.match(/p_=(\d+)"[^>]*class="last"/) || [])[1]) || 0;   // сколько всего страниц
    if (!list.length) return { err: `нет анекдотов в HTML (стр. ${page})`, last };
    const t = pickJoke(list, seen, random);
    return t ? { text: t, last } : { err: `стр. ${page}: все уже были или не прошли фильтр`, last };
  } catch (e) { return { err: String(e && e.message || e).slice(0, 60) }; }
}
// Берём анекдот на сегодня (один запрос к сайту в сутки; при неудаче повтор не чаще раза в 10 минут до 10:30).
async function ensureJoke(env, today, m) {
  if (m < JOKE_HOUR * 60 - 5 || m >= 10 * 60 + 30) return;
  const have = await env.DB.prepare("SELECT 1 FROM jokes WHERE day=?1").bind(today).first();
  if (have) return;
  const t = await env.DB.prepare("SELECT v FROM meta WHERE k='joke_try'").first();
  const [day, at] = (t?.v || "").split("|");
  if (day === today && m - Number(at) < 10) return;
  await env.DB.prepare("INSERT OR REPLACE INTO meta (k,v) VALUES ('joke_try', ?1)").bind(`${today}|${m}`).run();
  const { results: prev } = await env.DB.prepare("SELECT text FROM jokes WHERE day NOT LIKE 'p:%' ORDER BY day DESC LIMIT 1000").all();
  const seen = new Set(prev.map((r) => r.text));
  const pg = Number((await env.DB.prepare("SELECT v FROM meta WHERE k='joke_pages'").first())?.v) || 30;
  let { text, err, last } = await fetchJoke(seen, null, pg);
  if (last && last !== pg) await env.DB.prepare("INSERT OR REPLACE INTO meta (k,v) VALUES ('joke_pages', ?1)").bind(String(last)).run();
  let from = "сайт";
  if (!text) {   // запасной вариант: анекдот из пула, который пополняет GitHub Actions
    const { results: pool } = await env.DB.prepare("SELECT text FROM jokes WHERE day LIKE 'p:%' ORDER BY day DESC LIMIT 80").all();
    const raw = new Map(pool.map((r) => [censor(r.text), r.text]));
    text = pickJoke([...raw.keys()], seen, true);
    if (text) await env.DB.prepare("DELETE FROM jokes WHERE day LIKE 'p:%' AND text=?1").bind(raw.get(text)).run();
    from = "пул";
  }
  await env.DB.prepare("INSERT OR REPLACE INTO meta (k,v) VALUES ('joke_src', ?1)").bind(
    `${today}|${text ? "ок (" + from + ")" : "нет"}${err ? "; сайт: " + err : ""}`).run();
  if (!text) return;
  await env.DB.prepare("INSERT OR IGNORE INTO jokes (day, text) VALUES (?1, ?2)").bind(today, text).run();
  await env.DB.prepare("DELETE FROM jokes WHERE day LIKE 'p:%' AND text=?1").bind(text).run();
}

// Разовые «извинительные» анекдоты за пропущенные дни: берём из архива сайта (arc/ГГММДД.html), как только они доступны,
// и один раз отправляем всем, кто согласился на анекдоты. После рассылки верните SORRY = null.
const SORRY = null;   // пример: { id: "sorry_nov24", days: ["2026-11-19", "2026-11-20"] }
const RU_MONTH = ["января", "февраля", "марта", "апреля", "мая", "июня", "июля", "августа", "сентября", "октября", "ноября", "декабря"];
const ruDate = (d) => `${Number(d.slice(8))} ${RU_MONTH[Number(d.slice(5, 7)) - 1]}`;
async function ensureSorry(env, m) {
  const t = await env.DB.prepare("SELECT v FROM meta WHERE k='sorry_try'").first();
  const [day, at] = (t?.v || "").split("|");
  const out = [];
  let tried = false;
  for (const d of SORRY.days) {
    let row = await env.DB.prepare("SELECT text FROM jokes WHERE day=?1").bind(d).first();
    if (!row) {
      if (day === "x" + d && m - Number(at) < 10) return null;
      if (tried) return null;
      tried = true;
      await env.DB.prepare("INSERT OR REPLACE INTO meta (k,v) VALUES ('sorry_try', ?1)").bind(`x${d}|${m}`).run();
      const { results: prev } = await env.DB.prepare("SELECT text FROM jokes WHERE day NOT LIKE 'p:%'").all();
      const r = await fetchJoke(new Set(prev.map((x) => x.text)), `https://anekdotov.net/anekdot/arc/${d.slice(2, 4)}${d.slice(5, 7)}${d.slice(8)}.html`);
      await env.DB.prepare("INSERT OR REPLACE INTO meta (k,v) VALUES ('sorry_err', ?1)").bind(`${d}: ${r.text ? "ок" : r.err}`).run();
      if (!r.text) return null;
      await env.DB.prepare("INSERT OR IGNORE INTO jokes (day, text) VALUES (?1, ?2)").bind(d, r.text).run();
      row = { text: r.text };
    }
    out.push({ day: d, text: row.text });
  }
  return out;
}

// ---------------------------------------------------------------- Свободные кабинеты
// Считаем по расписанию всех групп из базы: кабинет занят, если в нём стоит пара (Zoom и ДО не считаются).
// Перерывы между парами короче FREE_MIN минут (обычные 10 минут и большой перерыв 20 минут) не считаем свободным временем.
const FREE_MIN = 30, FREE_PAGE = 15, DAY_END = 19 * 60;
const PAIR_START = [[1, 9 * 60], [2, 10 * 60 + 40], [3, 12 * 60 + 30], [4, 14 * 60 + 10], [5, 15 * 60 + 50], [6, 17 * 60 + 30]];
const PAIR_ROMAN = ["", "I", "II", "III", "IV", "V", "VI"];
const FREE_NOTE = "<i>Список основан на данных из расписания. Кабинеты могут быть заняты, но можете перепроверить.</i>";
// Показываем только учебные аудитории из rooms.json (5–7 этажи), кроме кафедр и администрации.
// Чужие аудитории (например, арендуемые 111 и 112) в список не попадают: они есть только в расписании групп.
const NOT_FREE = new Set(["703", "704", "705", "717", "719", "720", "721", "722", "723", "724", "725", "726", "727", "729"]);
// Порядок: сначала 7 этаж (наш), потом арендуемые 5 и 6 этажи
const floorRank = (no) => (no[0] === "7" ? 0 : 1);
const roomCmp = (a, b) => floorRank(a) - floorRank(b) || a.localeCompare(b);
const ROOM_LIST = Object.keys(ROOMS).filter((no) => !NOT_FREE.has(no)).sort(roomCmp);
const ROOM_SET = new Set(ROOM_LIST);
const dcode = (s) => s.replace(/-/g, "");                                  // 2026-11-25 -> 20261125 (для callback_data)
const dfrom = (c) => `${c.slice(0, 4)}-${c.slice(4, 6)}-${c.slice(6, 8)}`;

// Дни, на которые можно смотреть: от сегодня до субботы этой недели + следующая неделя, если её расписание уже загружено
async function freeDays(env) {
  const d = nowLocal(env), dow = (d.getUTCDay() + 6) % 7;                  // 0 = пн … 6 = вс
  const out = [];
  for (let i = dow; i <= 5; i++) out.push(iso(addDays(d, i - dow)));
  const nmon = addDays(d, 7 - dow);
  const has = await env.DB.prepare("SELECT 1 FROM cur_lessons WHERE date BETWEEN ?1 AND ?2 LIMIT 1").bind(iso(nmon), iso(addDays(nmon, 5))).first();
  if (has) for (let i = 0; i <= 5; i++) out.push(iso(addDays(nmon, i)));
  return out;
}

async function freeRooms(env, date, at) {
  const { results } = await env.DB.prepare(
    "SELECT room, start_min, end_min, mode, zid FROM cur_lessons WHERE date=?1 AND room IS NOT NULL").bind(date).all();
  const busy = {};
  let end = DAY_END;
  for (const l of results) {
    const no = roomNo(l);
    if (!no || !ROOM_SET.has(no)) continue;
    (busy[no] ||= []).push([l.start_min, l.end_min]);
    end = Math.max(end, l.end_min);
  }
  const free = [], soon = [];
  for (const no of ROOM_LIST) {
    // склеиваем пары, между которыми меньше FREE_MIN минут
    const iv = (busy[no] || []).sort((a, b) => a[0] - b[0]).reduce((acc, [a, b]) => {
      const last = acc[acc.length - 1];
      if (last && a - last[1] < FREE_MIN) last[1] = Math.max(last[1], b); else acc.push([a, b]);
      return acc;
    }, []);
    const cur = iv.find(([a, b]) => a <= at && at < b);
    if (!cur) {
      const next = iv.find(([a]) => a > at);
      free.push({ no, until: next ? next[0] : null });
    } else if (cur[1] < end) {
      const next = iv.find(([a]) => a > cur[1]);
      soon.push({ no, from: cur[1], until: next ? next[0] : null });
    }
  }
  soon.sort((a, b) => floorRank(a.no) - floorRank(b.no) || a.from - b.from || a.no.localeCompare(b.no));
  return { free, soon, lessons: results.length, end };
}

async function freeView(env, date, at, page, live) {
  const r = await freeRooms(env, date, at);
  const when = live ? `сейчас ${hhmm(at)}` : `на ${hhmm(at)}`;
  const head = `🚪 <b>Свободные кабинеты</b> · ${fmtDate(date)}, ${when}\n${FREE_NOTE}`;
  const pick = [{ text: "📅 Выбрать день и время", callback_data: "fd" }];
  const sunday = fmtDate(date).startsWith("Вс");
  if (sunday || !r.lessons) {
    const why = sunday ? "В воскресенье занятий нет — все кабинеты свободны."
      : "По расписанию в этот день занятий нет (или расписание на этот день ещё не загружено).";
    return { text: `${head}\n\n${why}`, kb: { inline_keyboard: [pick] } };
  }
  if (at >= r.end) return { text: `${head}\n\nВ это время занятий по расписанию уже нет — все кабинеты свободны.`, kb: { inline_keyboard: [pick] } };
  const till = (u) => (u == null ? "до конца дня" : `до ${hhmm(u)}`);
  const items = [
    ...r.free.map((x) => ({ s: 0, t: `<b>${x.no}</b> — ${till(x.until)}` })),
    ...r.soon.map((x) => ({ s: 1, t: `<b>${x.no}</b> — с ${hhmm(x.from)} ${till(x.until)}` })),
  ];
  const pages = Math.max(1, Math.ceil(items.length / FREE_PAGE));
  page = Math.min(Math.max(0, page), pages - 1);
  const slice = items.slice(page * FREE_PAGE, (page + 1) * FREE_PAGE);
  const titles = [`🟢 <b>Свободны ${live ? "сейчас" : "в " + hhmm(at)}</b> (${r.free.length})`, `⏳ <b>Освободятся позже</b> (${r.soon.length})`];
  let body = "";
  for (const sec of [0, 1]) {
    const part = slice.filter((x) => x.s === sec);
    if (part.length) body += `\n\n${titles[sec]}\n` + part.map((x) => x.t).join("\n");
  }
  if (!items.length) body = "\n\nПо расписанию все кабинеты заняты до конца дня.";
  const cb = (p) => `fr:${dcode(date)}:${at}:${p}:${live ? "n" : "t"}`;
  const nav = [];
  if (pages > 1) {
    nav.push(page > 0 ? { text: "◀️ Назад", callback_data: cb(page - 1) } : { text: "·", callback_data: "fr:-" });
    nav.push({ text: `${page + 1} / ${pages}`, callback_data: "fr:-" });
    nav.push(page < pages - 1 ? { text: "Вперёд ▶️", callback_data: cb(page + 1) } : { text: "·", callback_data: "fr:-" });
  }
  const rows = [];
  if (nav.length) rows.push(nav);
  rows.push(live ? [{ text: "🔄 Обновить", callback_data: "fr:now" }, ...pick] : [{ text: "🕒 Сейчас", callback_data: "fr:now" }, ...pick]);
  return { text: head + body + "\n\nКарта кабинета (5–7 этажи): /room 507", kb: { inline_keyboard: rows } };
}
async function freeNow(env, page = 0) {
  const d = nowLocal(env);
  return freeView(env, iso(d), d.getUTCHours() * 60 + d.getUTCMinutes(), page, true);
}
async function freeDaysKb(env) {
  const days = await freeDays(env), today = iso(nowLocal(env));
  const rows = []; let row = [];
  for (const x of days) {
    row.push({ text: (x === today ? "Сегодня, " : "") + fmtDate(x), callback_data: "fd:" + dcode(x) });
    if (row.length === 3) { rows.push(row); row = []; }
  }
  if (row.length) rows.push(row);
  rows.push([{ text: "🕒 Свободны сейчас", callback_data: "fr:now" }]);
  return { text: "📅 <b>Свободные кабинеты</b>\nВыберите день:" + (days.length ? "" : "\n\nНа этой неделе учебных дней больше нет, а расписание следующей ещё не загружено."), kb: { inline_keyboard: rows } };
}
function freeTimeKb(env, date) {
  const d = nowLocal(env), today = iso(d), m = d.getUTCHours() * 60 + d.getUTCMinutes();
  const rows = []; let row = [];
  if (date === today) rows.push([{ text: "🕒 Сейчас", callback_data: "fr:now" }]);
  for (const [p, st] of PAIR_START) {
    if (date === today && st + 90 <= m) continue;                       // пара уже закончилась
    row.push({ text: `${PAIR_ROMAN[p]} пара · ${hhmm(st)}`, callback_data: `fr:${dcode(date)}:${st}:0:t` });
    if (row.length === 2) { rows.push(row); row = []; }
  }
  if (row.length) rows.push(row);
  rows.push([{ text: "◀️ Другой день", callback_data: "fd" }]);
  return { text: `📅 <b>Свободные кабинеты</b> · ${fmtDate(date)}\nВыберите время (начало пары) или напишите, например: /freerooms ${date.slice(8)}.${date.slice(5, 7)} 13:00`, kb: { inline_keyboard: rows } };
}
// /freerooms, /freerooms 14:10, /freerooms 26.11 14:10
async function freeCommand(env, chat, text) {
  const arg = text.split(/\s+/).slice(1).join(" ");
  if (!arg) { const v = await freeNow(env); return send(env, chat, v.text, { reply_markup: v.kb }); }
  const tm = /(\d{1,2}):(\d{2})\s*$/.exec(arg);
  const dm = /(\d{1,2})\.(\d{1,2})(?:\.\d{2,4})?(?=\s|$)/.exec(tm ? arg.slice(0, tm.index) : arg);
  if (!tm && !dm) return send(env, chat, "Не понял. Примеры: /freerooms, /freerooms 14:10, /freerooms 26.11 14:10");
  const days = await freeDays(env);
  let date = iso(nowLocal(env));
  if (dm) {
    const want = `-${dm[2].padStart(2, "0")}-${dm[1].padStart(2, "0")}`;
    date = days.find((x) => x.endsWith(want));
    if (!date) return send(env, chat, "Можно выбрать только день текущей недели (или следующей, если её расписание уже загружено).", { reply_markup: (await freeDaysKb(env)).kb });
  }
  if (!tm) { const v = freeTimeKb(env, date); return send(env, chat, v.text, { reply_markup: v.kb }); }
  const at = Number(tm[1]) * 60 + Number(tm[2]);
  if (at >= 24 * 60 || Number(tm[2]) > 59) return send(env, chat, "Не понял время. Пример: /freerooms 14:10 или /freerooms 26.11 14:10");
  if (!dm && /\d/.test(arg.slice(0, tm.index))) return send(env, chat, "Не понял дату. Пример: /freerooms 26.11 14:10");
  const v = await freeView(env, date, at, 0, false);
  return send(env, chat, v.text, { reply_markup: v.kb });
}
async function freeCallback(env, cb, chat) {
  const edit = (v) => tg(env, "editMessageText", { chat_id: chat, message_id: cb.message.message_id, parse_mode: "HTML", text: v.text, reply_markup: v.kb });
  const data = cb.data;
  if (data === "fr:-") return tg(env, "answerCallbackQuery", { callback_query_id: cb.id });
  await tg(env, "answerCallbackQuery", { callback_query_id: cb.id });
  if (data === "fr:now") return edit(await freeNow(env));
  if (data === "fd") return edit(await freeDaysKb(env));
  let mm = /^fd:(\d{8})$/.exec(data);
  if (mm) return edit(freeTimeKb(env, dfrom(mm[1])));
  mm = /^fr:(\d{8}):(\d{1,4}):(\d{1,2}):([nt])$/.exec(data);
  if (!mm) return;
  const date = dfrom(mm[1]), at = Number(mm[2]), page = Number(mm[3]);
  if (at >= 24 * 60) return;
  return edit(await freeView(env, date, at, page, mm[4] === "n"));
}

// ================================================================ Инструменты студента: /calc, /deadlines, /where
// Состояние диалога («жду максимумы», «жду баллы»…) хранится в users.wait: "<вид>|<минута unix>|<данные>". Через 30 минут забывается.
const WAIT_TTL = 30 * 60;
async function setWait(env, chat, kind, data = "") {
  await env.DB.prepare("UPDATE users SET wait=?2 WHERE chat_id=?1").bind(chat, kind ? `${kind}|${nowSec(env)}|${data}` : null).run();
}
async function getWait(env, chat) {
  const r = await env.DB.prepare("SELECT wait FROM users WHERE chat_id=?1").bind(chat).first();
  if (!r?.wait) return null;
  const i = r.wait.indexOf("|"), j = r.wait.indexOf("|", i + 1);
  const kind = r.wait.slice(0, i), ts = Number(r.wait.slice(i + 1, j)), data = r.wait.slice(j + 1);
  return nowSec(env) - ts > WAIT_TTL ? null : { kind, data };
}
// без группы users-строки может не быть — создаём (notify=0, чтобы не было рассылок без группы)
async function ensureUser(env, chat) {
  await env.DB.prepare("INSERT OR IGNORE INTO users(chat_id, notify) VALUES(?1, 0)").bind(chat).run();
}
const fmtN = (x) => (Math.round(x * 10) / 10).toString().replace(".", ",");
const num = (s) => { const v = Number(String(s).trim().replace(",", ".")); return Number.isFinite(v) ? v : NaN; };

// ---------------------------------------------------------------- Калькулятор БРС
// Пороги по умолчанию — как в БРС КФ МГУ: 85% отлично, 65% хорошо, 40% удовлетворительно (от суммы максимумов).
const CALC_THR = [85, 65, 40];
const GRADES = [["🟢", "Отлично"], ["🟡", "Хорошо"], ["🟠", "Удовлетворительно"]];
const CALC_ASK_MAX = "🧮 <b>Калькулятор баллов</b>\n\nНапишите через запятую <b>максимум баллов</b> по каждому пункту БРС (можно с названиями):\n" +
  "<code>Семинары 30, Модели 30, КР1 40, КР2 40, Экзамен 60</code>\nили просто <code>30, 30, 40, 40, 60</code>\n\n" +
  "Пороги по умолчанию 85% / 65% / 40% от суммы. Если у вас другие, добавьте отдельной строкой: <code>пороги 85, 65, 40</code>";
function parseCalcMax(text) {
  let thr = CALC_THR;
  const lines = text.split("\n").filter((l) => {
    const m = /^\s*пороги?\s*:?\s*(.+)$/i.exec(l);
    if (!m) return true;
    const t = m[1].split(/[,;\s]+/).filter(Boolean).map(num);
    if (t.length === 3 && t.every((x) => x > 0 && x <= 100) && t[0] > t[1] && t[1] > t[2]) thr = t;
    else throw new Error("Пороги — три числа в процентах по убыванию, например: пороги 85, 65, 40");
    return false;
  });
  const parts = lines.join(",").split(/[,;]/).map((s) => s.trim()).filter(Boolean);
  if (!parts.length || parts.length > 20) throw new Error("Нужно от 1 до 20 пунктов через запятую.");
  const items = parts.map((p, i) => {
    const m = /^(.*?)\s*(\d+(?:[.,]\d+)?)\s*$/.exec(p);
    if (!m) throw new Error(`Не понял «${p.slice(0, 30)}»: в конце каждого пункта должно быть число.`);
    const max = num(m[2]);
    if (!(max > 0 && max <= 1000)) throw new Error(`Максимум «${p.slice(0, 30)}» должен быть от 1 до 1000.`);
    return { n: (m[1].replace(/[:—–-]+$/, "").trim() || `Пункт ${i + 1}`).slice(0, 30), max };
  });
  return { items, thr };
}
function calcAskScores(cfg) {
  return `Пункты: ${cfg.items.map((x) => `${esc(x.n)} (${fmtN(x.max)})`).join(", ")}\n\n` +
    `Теперь напишите <b>свои баллы</b> в том же порядке через запятую — ${cfg.items.length} шт. Если оценки ещё нет, ставьте прочерк:\n` +
    `<code>${cfg.items.map((_, i) => (i % 2 ? "-" : Math.round(cfg.items[i].max * 0.8))).join(", ")}</code>`;
}
function parseScores(text, cfg) {
  const parts = text.split(/[,;\n]/).map((s) => s.trim());
  if (parts.length !== cfg.items.length) throw new Error(`Нужно ${cfg.items.length} значений через запятую, а у вас ${parts.length}. Неизвестные — прочерком «-».`);
  return parts.map((p, i) => {
    if (p === "" || /^[-—–?]+$/.test(p)) return null;
    const v = num(p);
    if (!(v >= 0)) throw new Error(`Не понял «${p.slice(0, 20)}» (пункт ${i + 1}). Пишите число или прочерк.`);
    if (v > cfg.items[i].max) throw new Error(`${cfg.items[i].n}: ${fmtN(v)} больше максимума ${fmtN(cfg.items[i].max)}.`);
    return v;
  });
}
function calcResult(cfg, sc, title = "") {
  const T = cfg.items.reduce((a, x) => a + x.max, 0);
  const K = sc.reduce((a, v) => a + (v ?? 0), 0);
  const open = cfg.items.map((x, i) => ({ ...x, i })).filter((x) => sc[x.i] == null);
  const R = open.reduce((a, x) => a + x.max, 0);
  const pts = cfg.thr.map((p) => Math.ceil((T * p) / 100 - 1e-9));
  let out = `🧮 <b>${title ? esc(title) : "Расчёт баллов"}</b>\nНабрано <b>${fmtN(K)}</b> из ${fmtN(T)}`;
  if (!open.length) {
    const g = pts.findIndex((p) => K >= p);
    return out + ` (${fmtN((K / T) * 100)}%)\n\nИтог: ${g < 0 ? "🔴 <b>Неудовлетворительно</b>" : `${GRADES[g][0]} <b>${GRADES[g][1]}</b>`}` +
      `\n\nПороги: ${pts.map((p, i) => `${GRADES[i][1].toLowerCase()} ${p}+`).join(", ")}`;
  }
  out += `. Ещё не оценено: ${open.map((x) => esc(x.n)).join(", ")} (до ${fmtN(R)})`;
  for (let g = 0; g < 3; g++) {
    const need = pts[g] - K;
    out += `\n\n${GRADES[g][0]} <b>${GRADES[g][1]}</b> (${pts[g]}+): `;
    if (need <= 0) { out += "✅ уже набрано, даже если дальше будут нули"; continue; }
    if (need > R + 1e-9) { out += `❌ недостижимо — максимум ${fmtN(K + R)}`; continue; }
    const f = need / R;
    out += `нужно ещё <b>${fmtN(need)}</b> из ${fmtN(R)} — это ~${Math.ceil(f * 100)}% за каждый оставшийся пункт` +
      (open.length > 1 ? "\n   " + open.map((x) => `${esc(x.n)} ≥ ${fmtN(Math.ceil(x.max * f * 2 - 1e-9) / 2)}`).join(" · ") : "");
  }
  return out + "\n\n<i>Можно сразу прислать другие баллы — пересчитаю.</i>";
}
const calcKb = (saved) => ({ inline_keyboard: [[saved ? { text: "🗑 Удалить предмет", callback_data: "cl:del" } : { text: "💾 Сохранить предмет", callback_data: "cl:sv" }, { text: "➕ Новый расчёт", callback_data: "cl:n" }]] });

async function calcStart(env, chat) {
  await ensureUser(env, chat);
  const { results } = await env.DB.prepare("SELECT rowid id, name FROM calc WHERE chat_id=?1 ORDER BY name LIMIT 15").bind(chat).all();
  if (results.length) {
    await setWait(env, chat, "");
    const rows = results.map((r) => [{ text: "📘 " + r.name, callback_data: "cl:s:" + r.id }]);
    rows.push([{ text: "➕ Новый предмет", callback_data: "cl:n" }]);
    return send(env, chat, "🧮 <b>Калькулятор баллов</b>\nВыберите сохранённый предмет или посчитайте новый:", { reply_markup: { inline_keyboard: rows } });
  }
  await setWait(env, chat, "cm");
  return send(env, chat, CALC_ASK_MAX);
}
// Ответы текстом в диалоге калькулятора. cfg (пункты и пороги) едет в users.wait как JSON.
async function calcText(env, chat, w, text) {
  try {
    if (w.kind === "cm") {
      const cfg = parseCalcMax(text);
      await setWait(env, chat, "cs", JSON.stringify(cfg));
      return send(env, chat, calcAskScores(cfg));
    }
    const st = JSON.parse(w.data);
    if (w.kind === "cn") {             // название для сохранения
      const name = text.replace(/[<>]/g, "").trim().slice(0, 40);
      if (!name) return send(env, chat, "Напишите название предмета, например: Макроэкономика");
      const c = await env.DB.prepare("SELECT COUNT(*) c FROM calc WHERE chat_id=?1").bind(chat).first();
      if ((c?.c || 0) >= 15) return send(env, chat, "Можно сохранить до 15 предметов. Удалите ненужный в /calc.");
      await env.DB.prepare("INSERT OR REPLACE INTO calc(chat_id, name, cfg) VALUES(?1,?2,?3)").bind(chat, name, JSON.stringify({ items: st.items, thr: st.thr })).run();
      await setWait(env, chat, "cs", JSON.stringify({ items: st.items, thr: st.thr, name }));
      return send(env, chat, `💾 Сохранено: <b>${esc(name)}</b>. В следующий раз откройте /calc и выберите предмет — останется ввести только баллы.\n\nМожно прямо сейчас прислать другие баллы.`);
    }
    if (w.kind === "cs") {
      const sc = parseScores(text, st);
      await setWait(env, chat, "cs", w.data);
      return send(env, chat, calcResult(st, sc, st.name), { reply_markup: calcKb(!!st.name) });
    }
  } catch (e) {
    return send(env, chat, "⚠️ " + esc(e.message || String(e)) + "\n\nПопробуйте ещё раз или начните заново: /calc");
  }
}
async function calcCallback(env, cb, chat) {
  await tg(env, "answerCallbackQuery", { callback_query_id: cb.id });
  const d = cb.data;
  if (d === "cl:n") { await ensureUser(env, chat); await setWait(env, chat, "cm"); return send(env, chat, CALC_ASK_MAX); }
  const w = await getWait(env, chat);
  if (d === "cl:sv") {
    if (w?.kind !== "cs") return send(env, chat, "Расчёт устарел, начните заново: /calc");
    await setWait(env, chat, "cn", w.data);
    return send(env, chat, "Как назвать предмет? Например: <code>Макроэкономика</code>");
  }
  if (d === "cl:del") {
    const name = w?.kind === "cs" ? JSON.parse(w.data).name : null;
    if (!name) return send(env, chat, "Откройте предмет в /calc, чтобы удалить его.");
    await env.DB.prepare("DELETE FROM calc WHERE chat_id=?1 AND name=?2").bind(chat, name).run();
    await setWait(env, chat, "");
    return send(env, chat, `🗑 Предмет «${esc(name)}» удалён.`);
  }
  const m = /^cl:s:(\d+)$/.exec(d);
  if (m) {
    const r = await env.DB.prepare("SELECT name, cfg FROM calc WHERE rowid=?1 AND chat_id=?2").bind(Number(m[1]), chat).first();
    if (!r) return send(env, chat, "Такого предмета больше нет. /calc");
    const cfg = { ...JSON.parse(r.cfg), name: r.name };
    await setWait(env, chat, "cs", JSON.stringify(cfg));
    return send(env, chat, `📘 <b>${esc(r.name)}</b>\n` + calcAskScores(cfg), { reply_markup: { inline_keyboard: [[{ text: "🗑 Удалить предмет", callback_data: "cl:del" }]] } });
  }
}

// ---------------------------------------------------------------- Дедлайны и экзамены (сам студент ставит)
// Когда напоминать, студент выбирает кнопками (deadlines.rem, буквы через запятую; пусто/NULL = «d,h»):
//   w — за неделю (в 19:00), d — накануне (в 19:00), h — за час до времени (если время не указано — в сам день в 9:00).
// Отметки об отправке в sent: dlw:<id>, dl1:<id>, dl2:<id>.
// Приходят всегда, даже если общие уведомления выключены: студент сам их поставил.
const DL_MAX = 20;
const DL_ASK = "📌 <b>Новый дедлайн или экзамен</b>\n\nНапишите дату, время (если есть) и название:\n" +
  "<code>15.12 10:00 КР по макроэкономике</code>\n<code>25.12 Экзамен по алгебре</code>\n\nПосле этого выберете, когда напомнить: за неделю, за день, за час.";
const DL_REM_DEF = "d,h";
// Кнопки выбора напоминаний. Если момент напоминания уже прошёл, кнопка неактивна.
function dlRemKb(env, r) {
  const rem = new Set((r.rem ?? DL_REM_DEF).split(",").filter(Boolean));
  const now = nowLocal(env), day = r.at.slice(0, 10);
  const at19 = (shift) => new Date(Date.parse(day + "T19:00:00Z") - shift * 86400e3);
  // «за час»: если до срока меньше часа, напоминание уйдёт сразу — поэтому неактивна, только когда прошёл сам срок
  const atH = r.has_time ? new Date(Date.parse(r.at.replace(" ", "T") + ":00Z")) : new Date(Date.parse(day + "T23:59:00Z"));
  const opts = [["w", "За неделю (в 19:00)", at19(7)], ["d", "За день (в 19:00)", at19(1)], ["h", r.has_time ? "За час" : "В сам день в 9:00", atH]];
  const rows = opts.map(([k, t, when]) => [when <= now
    ? { text: `⌛ ${t} — уже прошло`, callback_data: "dl:-" }
    : { text: (rem.has(k) ? "✅ " : "⬜ ") + t, callback_data: `dl:r:${r.id}:${k}` }]);
  rows.push([{ text: "Готово", callback_data: "dl:ok" }]);
  return { inline_keyboard: rows };
}
function parseDeadline(env, text) {
  const m = /^\s*(\d{1,2})[./](\d{1,2})(?:[./](\d{2,4}))?\s+(?:(\d{1,2})[:.](\d{2})\s+)?(.+)$/s.exec(text);
  if (!m) throw new Error("Не понял. Пример: 15.12 10:00 КР по макроэкономике");
  const now = nowLocal(env);
  let y = m[3] ? Number(m[3].length === 2 ? "20" + m[3] : m[3]) : now.getUTCFullYear();
  const mo = Number(m[2]), dd = Number(m[1]);
  const hh = m[4] != null ? Number(m[4]) : null, mi = m[5] != null ? Number(m[5]) : 0;
  const mk = (yy) => new Date(Date.UTC(yy, mo - 1, dd, hh ?? 23, hh != null ? mi : 59));
  let dt = mk(y);
  if (dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== dd || (hh != null && (hh > 23 || mi > 59))) throw new Error("Такой даты или времени не бывает.");
  if (!m[3] && dt < now) dt = mk(++y);                // дата без года уже прошла — значит следующий год
  if (dt < now) throw new Error("Эта дата уже прошла.");
  if (dt - now > 400 * 86400e3) throw new Error("Слишком далеко: можно не больше чем на год вперёд.");
  const title = m[6].replace(/[<>]/g, "").replace(/\s+/g, " ").trim().slice(0, 100);
  return { at: `${iso(dt)} ${hh != null ? hhmm(hh * 60 + mi) : "23:59"}`, has_time: hh != null ? 1 : 0, title };
}
function untilText(env, at, hasTime = 1) {
  if (!hasTime) {                     // только дата: считаем в днях
    const days = Math.round((Date.parse(at.slice(0, 10)) - Date.parse(iso(nowLocal(env)))) / 86400e3);
    return days <= 0 ? "сегодня" : days === 1 ? "завтра" : `через ${days} дн.`;
  }
  const ms = new Date(at.replace(" ", "T") + ":00Z") - nowLocal(env);
  if (ms <= 0) return "уже наступило";
  const mins = Math.floor(ms / 60000), dd = Math.floor(mins / 1440), hh = Math.floor((mins % 1440) / 60), mm = mins % 60;
  return "через " + (dd ? `${dd} дн. ${hh} ч` : hh ? `${hh} ч ${mm} мин` : `${mm} мин`);
}
const remText = (r) => {
  const rem = (r.rem ?? DL_REM_DEF).split(",").filter(Boolean);
  const names = { w: "за неделю", d: "за день", h: r.has_time ? "за час" : "утром в сам день" };
  return rem.length ? rem.sort((a, b) => "wdh".indexOf(a) - "wdh".indexOf(b)).map((k) => names[k]).join(", ") : "без напоминаний";
};
const dlWhen = (r) => `${fmtDate(r.at.slice(0, 10))}${r.at.slice(0, 4) !== String(new Date().getUTCFullYear()) ? "." + r.at.slice(0, 4) : ""}${r.has_time ? " " + r.at.slice(11) : ""}`;
async function dlList(env, chat) {
  const { results } = await env.DB.prepare("SELECT id, title, at, has_time, rem FROM deadlines WHERE chat_id=?1 AND at >= ?2 ORDER BY at")
    .bind(chat, `${iso(nowLocal(env))} 00:00`).all();
  const rows = [[{ text: "➕ Добавить", callback_data: "dl:add" }]];
  if (!results.length) return { text: "📌 <b>Мои дедлайны и экзамены</b>\n\nПока пусто. Добавьте контрольную, экзамен или сдачу работы — бот напомнит накануне и в сам день, а здесь покажет, сколько осталось.", kb: { inline_keyboard: rows } };
  const text = "📌 <b>Мои дедлайны и экзамены</b>\n\n" + results.map((r, i) =>
    `${i + 1}. <b>${esc(r.title)}</b>\n    ${dlWhen(r)} · ⏳ ${untilText(env, r.at, r.has_time)}\n    🔔 ${remText(r)}`).join("\n\n");
  for (let i = 0; i < results.length; i += 4)
    rows.push(results.slice(i, i + 4).map((r, k) => ({ text: `🔔 ${i + k + 1}`, callback_data: "dl:e:" + r.id })),
              results.slice(i, i + 4).map((r, k) => ({ text: `🗑 ${i + k + 1}`, callback_data: "dl:x:" + r.id })));
  return { text: text + "\n\n<i>🔔 N — когда напоминать, 🗑 N — удалить</i>", kb: { inline_keyboard: rows } };
}
async function dlAdd(env, chat, text) {
  try {
    const d = parseDeadline(env, text);
    const c = await env.DB.prepare("SELECT COUNT(*) c FROM deadlines WHERE chat_id=?1").bind(chat).first();
    if ((c?.c || 0) >= DL_MAX) return send(env, chat, `Можно хранить до ${DL_MAX} дедлайнов. Удалите прошедшие или ненужные в /deadlines.`);
    const ins = await env.DB.prepare("INSERT INTO deadlines(chat_id, title, at, has_time, rem) VALUES(?1,?2,?3,?4,?5) RETURNING id")
      .bind(chat, d.title, d.at, d.has_time, DL_REM_DEF).first();
    await setWait(env, chat, "");
    return send(env, chat, `✅ Добавлено: <b>${esc(d.title)}</b> — ${dlWhen(d)} (${untilText(env, d.at, d.has_time)})\n\nКогда напомнить? Можно отметить несколько:`,
      { reply_markup: dlRemKb(env, { ...d, id: ins.id, rem: DL_REM_DEF }) });
  } catch (e) {
    return send(env, chat, "⚠️ " + esc(e.message) + "\n\nПопробуйте ещё раз или /deadlines");
  }
}
async function dlCallback(env, cb, chat) {
  await tg(env, "answerCallbackQuery", { callback_query_id: cb.id });
  if (cb.data === "dl:-") return;
  if (cb.data === "dl:ok") {
    const v = await dlList(env, chat);
    return tg(env, "editMessageText", { chat_id: chat, message_id: cb.message.message_id, parse_mode: "HTML", text: v.text, reply_markup: v.kb });
  }
  const mr = /^dl:r:(\d+):([wdh])$/.exec(cb.data);
  if (mr) {
    const r = await env.DB.prepare("SELECT id, at, has_time, rem FROM deadlines WHERE id=?1 AND chat_id=?2").bind(Number(mr[1]), chat).first();
    if (!r) return;
    const rem = new Set((r.rem ?? DL_REM_DEF).split(",").filter(Boolean));
    rem.has(mr[2]) ? rem.delete(mr[2]) : rem.add(mr[2]);
    r.rem = [...rem].sort().join(",");
    await env.DB.prepare("UPDATE deadlines SET rem=?2 WHERE id=?1").bind(r.id, r.rem).run();
    return tg(env, "editMessageReplyMarkup", { chat_id: chat, message_id: cb.message.message_id, reply_markup: dlRemKb(env, r) });
  }
  if (cb.data === "dl:add") { await ensureUser(env, chat); await setWait(env, chat, "dl"); return send(env, chat, DL_ASK); }
  const me = /^dl:e:(\d+)$/.exec(cb.data);
  if (me) {
    const r = await env.DB.prepare("SELECT id, title, at, has_time, rem FROM deadlines WHERE id=?1 AND chat_id=?2").bind(Number(me[1]), chat).first();
    if (!r) return;
    return tg(env, "editMessageText", { chat_id: chat, message_id: cb.message.message_id, parse_mode: "HTML",
      text: `🔔 <b>${esc(r.title)}</b> — ${dlWhen(r)}\nКогда напомнить?`, reply_markup: dlRemKb(env, r) });
  }
  const m = /^dl:x:(\d+)$/.exec(cb.data);
  if (m) {
    await env.DB.prepare("DELETE FROM deadlines WHERE id=?1 AND chat_id=?2").bind(Number(m[1]), chat).run();
    await env.DB.prepare("DELETE FROM sent WHERE chat_id=?1 AND k IN (?2, ?3, ?4)").bind(chat, "dl1:" + m[1], "dl2:" + m[1], "dlw:" + m[1]).run();
    const v = await dlList(env, chat);
    return tg(env, "editMessageText", { chat_id: chat, message_id: cb.message.message_id, parse_mode: "HTML", text: v.text, reply_markup: v.kb });
  }
}
// для cron: напоминания, которые пора отправить
async function dlDue(env, d, m, limit) {
  const today = iso(d), tomorrow = iso(addDays(d, 1)), week = iso(addDays(d, 7)), now = `${today} ${hhmm(m)}`, soon = m + 60 < 24 * 60 ? `${today} ${hhmm(m + 60)}` : `${tomorrow} 00:59`;
  const { results } = await env.DB.prepare(
    `SELECT x.* FROM (
       SELECT dl.*, 'dlw:'||dl.id k FROM deadlines dl WHERE ?5 >= 1140 AND dl.at >= ?7 AND dl.at < ?7||'~' AND ','||COALESCE(dl.rem,'d,h')||',' LIKE '%,w,%'
       UNION ALL
       SELECT dl.*, 'dl1:'||dl.id k FROM deadlines dl WHERE ?5 >= 1140 AND dl.at >= ?2 AND dl.at < ?2||'~' AND ','||COALESCE(dl.rem,'d,h')||',' LIKE '%,d,%'
       UNION ALL
       SELECT dl.*, 'dl2:'||dl.id k FROM deadlines dl WHERE ','||COALESCE(dl.rem,'d,h')||',' LIKE '%,h,%' AND (
         (dl.has_time=1 AND dl.at > ?3 AND dl.at <= ?4) OR (dl.has_time=0 AND ?5 >= 540 AND dl.at >= ?1 AND dl.at < ?1||'~'))
     ) x
     WHERE NOT EXISTS (SELECT 1 FROM sent s WHERE s.chat_id=x.chat_id AND s.k=x.k) LIMIT ?6`).bind(today, tomorrow, now, soon, m, limit, week).all();
  const head = { dlw: "Через неделю", dl1: "Завтра", dl2: "Сегодня" };
  return results.map((r) => ({ chat_id: r.chat_id, key: r.k,
    text: `📌 <b>${head[r.k.slice(0, 3)]}</b>: <b>${esc(r.title)}</b>\n${dlWhen(r)} · ⏳ ${untilText(env, r.at, r.has_time)}\n\nВсе дедлайны: /deadlines` }));
}

// ---------------------------------------------------------------- Где сейчас моя пара
async function whereNow(env, chat, g, zold) {
  const d = nowLocal(env), today = iso(d), m = d.getUTCHours() * 60 + d.getUTCMinutes();
  const { results } = await env.DB.prepare(
    "SELECT * FROM cur_lessons WHERE group_code=?1 AND date=?2 AND end_min > ?3 ORDER BY start_min, sub").bind(g, today, m).all();
  if (!results.length) {
    const n = await env.DB.prepare("SELECT * FROM cur_lessons WHERE group_code=?1 AND date>?2 ORDER BY date, start_min LIMIT 1").bind(g, today).first();
    return send(env, chat, "Сегодня пар больше нет 🎉" + (n ? `\n\n⏭ Следующая — <b>${fmtDate(n.date)}</b>\n\n${lessonLine(n, zold)}` : ""));
  }
  const st = results[0].start_min, rows = results.filter((l) => l.start_min === st);
  const head = st <= m ? `🟢 <b>Сейчас идёт</b> (до ${hhmm(rows[0].end_min)})` : `⏭ <b>Следующая пара</b> — через ${st - m} мин`;
  const text = head + "\n\n" + rows.map((l) => lessonLine(l, zold)).join("\n\n");
  const nos = [...new Set(rows.map(roomNo).filter(Boolean))];
  if (nos.length === 1 && ROOMS[nos[0]] && text.length <= 1000) {
    const ph = await sendPhoto(env, chat, mapUrl(nos[0]), text);
    if (ph?.ok) return ph;
  }
  return send(env, chat, text + (nos.length > 1 ? `\n\nКарты: ${nos.map((n) => "/room " + n).join(", ")}` : ""));
}

// ================================================================ Тайный Санта (новогодний ивент)
// Даты — по Астане. Все этапы идут сами по cron; управлять ничем не нужно, кроме проверки поздравлений (/santa_review).
//  invite  — приглашение всем (днём 11:00–20:00), запись до joinTo включительно
//  draw    — в 10:00 жеребьёвка: случайная цепочка, каждый дарит одному и получает от одного
//  draw…writeTo — пишут поздравления; напоминания тем, кто не написал: за 3, 2 и 1 день до рассылки (в 15:00)
//  deliver — с 12:00 рассылка одобренных поздравлений; кому Санта не написал или поздравление отклонено — поздравление от Мудлика
//  lastCall — до 12:00 ждём ещё не проверенные поздравления, потом вместо них тоже поздравление от Мудлика
// Проверка: админ (секрет ADMIN_ID = ваш chat_id, узнать — /myid) открывает /santa_review и одобряет или отклоняет.
const SANTA = { invite: "2026-12-16", joinTo: "2026-12-22", draw: "2026-12-23", writeTo: "2026-12-29", deliver: "2026-12-30", lastCall: "2026-12-31",
  remind: ["2026-12-27", "2026-12-28", "2026-12-29"] };
// Поздравления от Мудлика для тех, кому Санта не написал (одно случайное, отправляется как есть).
const SANTA_FALLBACK = [
  "Привет, это Мудлик ❄️ Заглянул в личку сказать, что ты молодец. Целый семестр тестов, заданий и дедлайнов позади, так что можно закрыть все вкладки, завернуться в плед и ничего не делать. С наступающим! Пусть новый год будет тёплым, с мандаринами и лёгкими победами 🍊🎄",
  "С наступающим! 🎄 Мудлик гордится тобой: семестр был непростой, и он позади. Пусть в 2027-м единственным дедлайном будет бой курантов, а желания сбываются так же легко, как появляются зелёные галочки в Мудле ❄️",
  "Привет-привет! 🎅 Это Мудлик. Пусть за окном идёт снег, в кружке будет горячее какао, а на душе спокойно. Хорошего тебе Нового года, здоровья и побольше поводов улыбаться ☕❄️",
  "Тук-тук! Это Мудлик с мешком новогоднего настроения 🎁 С наступающим! Пусть учёба в новом году идёт легко и интересно, сессия проходит без нервов, а каникулы тянутся подольше 🎄",
  "Привет! ❄️ Мудлик спешит поздравить тебя с Новым годом. Конспекты и заботы оставь в этом году, впереди каникулы, подарки и долгий сон. Пусть 2027-й будет удачным и добрым к тебе 🍊🎄",
  "С Новым годом! 🎄 Пусть оценки в новом году будут высокими, как сугробы в январе, а настроение лёгким, как первая снежинка. Отдохни на каникулах как следует, это заслуженно ❄️",
  "Привет! 🎅 Пусть под бой курантов сбудется то, что загадаешь, а 2027-й принесёт интересные открытия, классные идеи и большие победы. Счастливого Нового года и уютной зимы! Твой Мудлик 🎄",
  "С наступающим! ❄️ Обещаю не тревожить тебя уведомлениями в новогоднюю ночь. Ешь мандарины, загадывай желания и будь рядом с теми, кто дорог. Пусть новый год будет щедрым на хорошие события и хороших людей 🍊🎄",
  "Привет, это Мудлик ☃️ Хочу пожелать тебе в новом году вдохновения, спокойствия и уверенности в себе. Пусть всё лучшее будет впереди. С праздником! 🎄",
  "С Новым 2027 годом! ✨ Пусть ярких моментов будет больше, чем огоньков на гирлянде, а трудности тают, как снежинки на ладони. Спасибо, что ты со мной в этом году! Твой Мудлик ❄️",
  "Привет! 🎄 Мудлик поздравляет тебя с наступающим. Пусть каникулы пройдут как надо, батарейка зарядится на все 100%, а в новом году будет много поводов гордиться собой. Хорошей зимы! 🎁",
  "С наступающим! ❄️ Пусть эта зима станет началом чего-то хорошего. Желаю лёгких дорог, верных друзей, тепла и высоких баллов, причём не только в Мудле, но и в жизни. Обнимаю, твой Мудлик 🎄❤️",
];
const SANTA_INVITE = "🎅 <b>Тайный Санта в Мудлике!</b>\n\n" +
  "Это <b>не про подарки</b> — ничего покупать не нужно. Каждый участник просто <b>напишет поздравление словами</b> случайному студенту КФ МГУ, а сам получит поздравление от кого-то другого.\n\n" +
  "Как это будет:\n" +
  `• до ${"22.12"} — записываетесь и, если хотите, пишете пару слов о себе, чтобы Санте было легче придумать поздравление\n` +
  "• 23.12 — бот пришлёт номер вашего подопечного и то, что он написал о себе\n" +
  "• до 29.12 — пишете ему тёплое поздравление (можно с картинкой)\n" +
  "• 30–31.12 — все поздравления придут адресатам. Санта остаётся тайным!\n\n" +
  "Участвуете?";
const SANTA_LAST_CALL = "🎅 <b>Сегодня последний день записи на Тайного Санту!</b>\n\n" +
  "Напоминаем: это не про подарки. Вы просто напишете тёплое поздравление случайному студенту КФ МГУ и сами получите поздравление 30–31 декабря.\n\n" +
  "Завтра в 10:00 жеребьёвка, после неё записаться уже не получится. Участвуете?";
const SANTA_JOIN_KB = { inline_keyboard: [[{ text: "🎅 Участвую", callback_data: "sn:join" }, { text: "Нет, спасибо", callback_data: "sn:no" }]] };
const santaPhase = (today) => (today < SANTA.invite ? "pre" : today <= SANTA.joinTo ? "join" : today < SANTA.draw ? "wait"
  : today <= SANTA.writeTo ? "write" : today <= SANTA.lastCall ? "deliver" : "over");
const isAdmin = (env, chat) => env.ADMIN_ID && String(chat) === String(env.ADMIN_ID).trim();
const ddmm = (d) => `${d.slice(8)}.${d.slice(5, 7)}`;

async function santaStatus(env, chat) {
  const today = iso(nowLocal(env)), ph = santaPhase(today);
  if (ph === "pre") return { text: `🎅 Тайный Санта начнётся ${ddmm(SANTA.invite)}. Бот пришлёт приглашение.` };
  if (ph === "over") return { text: "🎅 Тайный Санта в этом году завершён. С Новым годом! 🎄" };
  const me = await env.DB.prepare("SELECT * FROM santa WHERE chat_id=?1").bind(chat).first();
  if (!me) {
    if (ph === "join") return { text: SANTA_INVITE, kb: SANTA_JOIN_KB };
    return { text: "🎅 Запись на Тайного Санту уже закрыта. В следующий раз обязательно!" };
  }
  if (ph === "join" || ph === "wait")
    return { text: `🎅 Вы участвуете в Тайном Санте!\n\nО себе: ${me.about ? "<i>" + esc(me.about) + "</i>" : "не написано"}\n\n${ddmm(SANTA.draw)} бот пришлёт номер вашего подопечного.`,
      kb: ph === "join" ? { inline_keyboard: [[{ text: "✏️ Написать о себе", callback_data: "sn:about" }], [{ text: "Выйти из игры", callback_data: "sn:leave" }]] } : undefined };
  const ward = me.ward ? await env.DB.prepare("SELECT num, about FROM santa WHERE chat_id=?1").bind(me.ward).first() : null;
  if (!ward && !(await env.DB.prepare("SELECT 1 FROM meta WHERE k='santa_drawn'").first()))
    return { text: `🎅 Вы участвуете! Жеребьёвка ${ddmm(SANTA.draw)} в 10:00 — бот пришлёт номер подопечного.` };
  if (!ward) return { text: "🎅 Вы записаны, но жеребьёвка вас не включила (участников оказалось слишком мало). С Новым годом! 🎄" };
  const st = { none: "ещё не написано", pending: "написано, ждёт проверки", ok: "✅ проверено, придёт адресату " + ddmm(SANTA.deliver), rejected: ph === "write" ? "❌ не прошло проверку — перепишите, пожалуйста" : "❌ не прошло проверку" }[me.status || "none"];
  const canWrite = ph === "write";
  return { text: `🎅 <b>Ваш подопечный — участник №${ward.num}</b>\nО себе: ${ward.about ? "<i>" + esc(ward.about) + "</i>" : "ничего не написал"}\n\n` +
      `Ваше поздравление: ${st}` + (me.text ? `\n\n<i>${esc(me.text)}</i>${me.photo ? "\n🖼 с картинкой" : ""}` : "") +
      (canWrite ? `\n\nНапишите поздравление словами до ${ddmm(SANTA.writeTo)} включительно. Подарки не нужны!` : ""),
    kb: canWrite ? { inline_keyboard: [[{ text: me.text ? "✏️ Переписать поздравление" : "✍️ Написать поздравление", callback_data: "sn:write" }]] } : undefined };
}
async function santaCommand(env, chat) {
  const v = await santaStatus(env, chat);
  return send(env, chat, v.text, v.kb ? { reply_markup: v.kb } : {});
}
// Ответы текстом/картинкой: «о себе» (sa) и поздравление (sg)
async function santaText(env, chat, w, msg) {
  const text = (msg.text || msg.caption || "").replace(/[<>]/g, "").trim();
  const ph = santaPhase(iso(nowLocal(env)));
  if (w.kind === "sa") {
    if (ph !== "join") { await setWait(env, chat, ""); return send(env, chat, "Запись уже закрыта, описание менять нельзя."); }
    if (!text) return send(env, chat, "Напишите пару слов текстом.");
    await env.DB.prepare("UPDATE santa SET about=?2 WHERE chat_id=?1").bind(chat, text.slice(0, 300)).run();
    await setWait(env, chat, "");
    return santaCommand(env, chat);
  }
  if (w.kind === "sg") {
    const me = await env.DB.prepare("SELECT ward, status FROM santa WHERE chat_id=?1").bind(chat).first();
    if (!me?.ward || ph !== "write") {
      await setWait(env, chat, ""); return send(env, chat, "Сейчас писать поздравление уже нельзя. /santa");
    }
    const photo = msg.photo?.length ? msg.photo[msg.photo.length - 1].file_id : null;
    const lim = photo ? 900 : 2000;
    if (!text && !photo) return send(env, chat, "Пришлите поздравление текстом (можно с картинкой — тогда текст подписью к ней).");
    if (text.length > lim) return send(env, chat, `Слишком длинно: ${text.length} символов, можно до ${lim}${photo ? " (подпись к картинке)" : ""}. Сократите, пожалуйста.`);
    await env.DB.prepare("UPDATE santa SET text=?2, photo=?3, status='pending' WHERE chat_id=?1").bind(chat, text, photo).run();
    await setWait(env, chat, "");
    return send(env, chat, `🎅 Поздравление сохранено! Его проверят и ${ddmm(SANTA.deliver)} отправят вашему подопечному. До ${ddmm(SANTA.writeTo)} можно переписать: /santa`);
  }
}
async function santaCallback(env, cb, chat) {
  await tg(env, "answerCallbackQuery", { callback_query_id: cb.id });
  const d = cb.data, today = iso(nowLocal(env)), ph = santaPhase(today);
  if (d === "sn:join") {
    if (ph !== "join") return send(env, chat, "Запись уже закрыта.");
    await ensureUser(env, chat);
    await env.DB.prepare("INSERT OR IGNORE INTO santa(chat_id, joined) VALUES(?1, ?2)").bind(chat, nowSec(env)).run();
    await setWait(env, chat, "sa");
    return send(env, chat, "🎉 Вы в игре!\n\nНапишите пару слов о себе, чтобы Санте было проще придумать поздравление: чем увлекаетесь, что любите. Имя и группу писать не обязательно.\n\n<i>Или пропустите — можно вернуться позже через /santa</i>",
      { reply_markup: { inline_keyboard: [[{ text: "Пропустить", callback_data: "sn:skip" }]] } });
  }
  if (d === "sn:no") return tg(env, "editMessageReplyMarkup", { chat_id: chat, message_id: cb.message.message_id, reply_markup: { inline_keyboard: [] } });
  if (d === "sn:skip") { await setWait(env, chat, ""); return santaCommand(env, chat); }
  if (d === "sn:about") { if (ph !== "join") return; await setWait(env, chat, "sa"); return send(env, chat, "Напишите пару слов о себе (до 300 символов):"); }
  if (d === "sn:leave") {
    if (ph !== "join") return send(env, chat, "Выйти уже нельзя: жеребьёвка прошла.");
    await env.DB.prepare("DELETE FROM santa WHERE chat_id=?1").bind(chat).run();
    return send(env, chat, "Вы вышли из Тайного Санты. Передумаете — /santa");
  }
  if (d === "sn:write") {
    await setWait(env, chat, "sg");
    return send(env, chat, "✍️ Напишите поздравление следующим сообщением. Можно прислать картинку с подписью.\n\n" +
      "Напоминаем: это <b>не подарок</b>, а тёплые слова. Пожелайте что-то от души — можно опираться на то, что подопечный написал о себе.");
  }
  if (d === "sn:ty") {                                   // получатель благодарит своего Санту
    const s = await env.DB.prepare("SELECT chat_id, thanked FROM santa WHERE ward=?1").bind(chat).first();
    await tg(env, "editMessageReplyMarkup", { chat_id: chat, message_id: cb.message.message_id, reply_markup: { inline_keyboard: [] } });
    if (!s || s.thanked) return;
    await env.DB.prepare("UPDATE santa SET thanked=1 WHERE chat_id=?1").bind(s.chat_id).run();
    await send(env, s.chat_id, "🎁 Ваш подопечный прочитал поздравление и говорит вам: <b>спасибо, Санта!</b> 🎄");
    return send(env, chat, "Санта получил ваше «спасибо» 💛");
  }
  // проверка админом
  const m = /^sn:(ok|rej):(-?\d+)$/.exec(d);
  if (m && isAdmin(env, chat)) {
    const st = m[1] === "ok" ? "ok" : "rejected";
    await env.DB.prepare("UPDATE santa SET status=?2 WHERE chat_id=?1 AND status='pending'").bind(Number(m[2]), st).run();
    if (st === "rejected" && ph === "write") await send(env, Number(m[2]), `🎅 Ваше поздравление не прошло проверку. Пожалуйста, перепишите его по-доброму до ${ddmm(SANTA.writeTo)}: /santa`);
    await tg(env, "editMessageReplyMarkup", { chat_id: chat, message_id: cb.message.message_id, reply_markup: { inline_keyboard: [] } });
    return santaReview(env, chat);
  }
}
async function santaReview(env, chat) {
  const c = await env.DB.prepare("SELECT COUNT(*) n FROM santa WHERE status='pending'").first();
  const r = await env.DB.prepare("SELECT s.chat_id, s.num, s.text, s.photo, w.num wnum FROM santa s LEFT JOIN santa w ON w.chat_id=s.ward WHERE s.status='pending' ORDER BY s.chat_id LIMIT 1").first();
  if (!r) return send(env, chat, "✅ Все поздравления проверены.");
  const cap = `На проверке: ${c.n}\n№${r.num} → №${r.wnum}\n\n${esc(r.text || "")}`;
  const kb = { inline_keyboard: [[{ text: "✅ Одобрить", callback_data: `sn:ok:${r.chat_id}` }, { text: "❌ Отклонить", callback_data: `sn:rej:${r.chat_id}` }]] };
  if (r.photo) { const p = await sendPhoto(env, chat, r.photo, cap, { reply_markup: kb }); if (p?.ok) return p; }
  return send(env, chat, cap, { reply_markup: kb });
}
async function santaStats(env, chat) {
  const r = await env.DB.prepare(`SELECT COUNT(*) всего, SUM(about IS NOT NULL) о_себе, SUM(status IS NOT NULL AND status<>'none') написали,
    SUM(status='pending') ждут, SUM(status='ok') одобрено, SUM(status='rejected') отклонено, SUM(thanked=1) спасибо FROM santa`).first();
  return send(env, chat, "🎅 Тайный Санта\n" + Object.entries(r).map(([k, v]) => `${k.replace("_", " ")}: ${v ?? 0}`).join("\n"));
}
// жеребьёвка: случайная цепочка; номера участников тоже случайные (не совпадают с порядком цепочки)
async function santaDraw(env) {
  const { results } = await env.DB.prepare("SELECT chat_id FROM santa").all();
  const ids = results.map((r) => r.chat_id);
  const shuf = (a) => { a = a.slice(); for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };
  if (ids.length >= 2) {
    const chain = shuf(ids), nums = shuf(ids);
    const numOf = new Map(nums.map((id, i) => [id, i + 1]));
    const st = chain.map((id, i) => env.DB.prepare("UPDATE santa SET ward=?2, num=?3 WHERE chat_id=?1").bind(id, chain[(i + 1) % chain.length], numOf.get(id)));
    for (let i = 0; i < st.length; i += 50) await env.DB.batch(st.slice(i, i + 50));
  }
  await env.DB.prepare("INSERT OR REPLACE INTO meta(k,v) VALUES('santa_drawn', ?1)").bind(String(ids.length)).run();
}
// шаг cron: возвращает задания на отправку
async function santaJobs(env, d, m, budget, bcKey = "") {
  const today = iso(d), ph = santaPhase(today), jobs = [];
  if (ph === "pre" || ph === "over" || budget <= 0) return jobs;
  const lim = Math.min(budget, 20);
  if (ph === "join" && m >= 11 * 60 && m < 20 * 60) {                         // приглашение
    const { results } = await env.DB.prepare(`SELECT u.chat_id FROM users u WHERE u.notify=1 AND COALESCE(u.fun_off,0)=0
      AND NOT EXISTS (SELECT 1 FROM santa s WHERE s.chat_id=u.chat_id)
      AND NOT EXISTS (SELECT 1 FROM sent x WHERE x.chat_id=u.chat_id AND x.k='sv:inv')
      AND (?2 = '' OR EXISTS (SELECT 1 FROM sent y WHERE y.chat_id=u.chat_id AND y.k=?2)) LIMIT ?1`).bind(lim, bcKey).all();
    for (const u of results) jobs.push({ chat_id: u.chat_id, key: "sv:inv", text: SANTA_INVITE, extra: { reply_markup: SANTA_JOIN_KB } });
    // в последний день записи — одно напоминание всем, кто ещё не записался
    if (today === SANTA.joinTo && jobs.length < lim) {
      const { results: rs } = await env.DB.prepare(`SELECT u.chat_id FROM users u WHERE u.notify=1 AND COALESCE(u.fun_off,0)=0
        AND NOT EXISTS (SELECT 1 FROM santa s WHERE s.chat_id=u.chat_id)
        AND EXISTS (SELECT 1 FROM sent x WHERE x.chat_id=u.chat_id AND x.k='sv:inv')
        AND NOT EXISTS (SELECT 1 FROM sent x WHERE x.chat_id=u.chat_id AND x.k='sv:inv2') LIMIT ?1`).bind(lim - jobs.length).all();
      for (const u of rs) jobs.push({ chat_id: u.chat_id, key: "sv:inv2", text: SANTA_LAST_CALL, extra: { reply_markup: SANTA_JOIN_KB } });
    }
    return jobs;
  }
  if (ph === "write" && m >= 10 * 60) {
    if (!(await env.DB.prepare("SELECT 1 FROM meta WHERE k='santa_drawn'").first())) { await santaDraw(env); return jobs; }
    // сообщение Санте о подопечном
    const { results } = await env.DB.prepare(`SELECT s.chat_id, w.num, w.about FROM santa s JOIN santa w ON w.chat_id=s.ward
      WHERE NOT EXISTS (SELECT 1 FROM sent x WHERE x.chat_id=s.chat_id AND x.k='sv:ward') LIMIT ?1`).bind(lim).all();
    for (const r of results) jobs.push({ chat_id: r.chat_id, key: "sv:ward",
      text: `🎅 <b>Жеребьёвка прошла!</b>\n\nВаш подопечный — <b>участник №${r.num}</b>\nО себе: ${r.about ? "<i>" + esc(r.about) + "</i>" : "ничего не написал — придётся проявить фантазию 🙂"}\n\n` +
        `Напишите ему поздравление словами (подарки не нужны!) до ${ddmm(SANTA.writeTo)} включительно. ${ddmm(SANTA.deliver)} бот отправит его адресату, а вы останетесь тайным.`,
      extra: { reply_markup: { inline_keyboard: [[{ text: "✍️ Написать поздравление", callback_data: "sn:write" }]] } } });
    if (jobs.length) return jobs;
    // напоминания тем, кто ещё не написал (или чьё отклонено)
    const ri = SANTA.remind.indexOf(today);
    if (ri >= 0 && m >= 15 * 60) {
      const left = SANTA.remind.length - ri;
      const { results: rs } = await env.DB.prepare(`SELECT chat_id FROM santa WHERE ward IS NOT NULL AND COALESCE(status,'none') IN ('none','rejected')
        AND NOT EXISTS (SELECT 1 FROM sent x WHERE x.chat_id=santa.chat_id AND x.k=?1) LIMIT ?2`).bind("sv:r" + today, lim).all();
      for (const r of rs) jobs.push({ chat_id: r.chat_id, key: "sv:r" + today,
        text: `🎅 Напоминание: ваш подопечный ждёт поздравления! ${left === 1 ? "Сегодня последний день" : `Осталось ${left} дн.`} — достаточно пары тёплых слов.`,
        extra: { reply_markup: { inline_keyboard: [[{ text: "✍️ Написать поздравление", callback_data: "sn:write" }]] } } });
    }
    return jobs;
  }
  if (ph === "deliver" && m >= 12 * 60) {
    // одобренные — сразу; остальные — поздравление от Мудлика (не написано/отклонено — сразу, на проверке — ждём до lastCall 12:00)
    const late = today >= SANTA.lastCall;
    const { results } = await env.DB.prepare(`SELECT s.ward rcp, s.text, s.photo, s.status FROM santa s WHERE s.ward IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM sent x WHERE x.chat_id=s.ward AND x.k='sv:dl')
      AND (s.status='ok' OR COALESCE(s.status,'none') IN ('none','rejected') OR ?1=1) LIMIT ?2`).bind(late ? 1 : 0, lim).all();
    const ty = { inline_keyboard: [[{ text: "🙏 Спасибо, Санта!", callback_data: "sn:ty" }]] };
    for (const r of results) {
      if (r.status === "ok") {
        const text = "🎅 <b>Вам поздравление от Тайного Санты!</b>\n\n" + esc(r.text || "");
        jobs.push(r.photo ? { chat_id: r.rcp, key: "sv:dl", photo: r.photo, text, extra: { reply_markup: ty } } : { chat_id: r.rcp, key: "sv:dl", text, extra: { reply_markup: ty } });
      } else jobs.push({ chat_id: r.rcp, key: "sv:dl", text: SANTA_FALLBACK[Math.floor(Math.random() * SANTA_FALLBACK.length)] });   // тексты уже с приветствием и подписью
    }
  }
  return jobs;
}

// ---------------------------------------------------------------- Счётчик команд (для итогов года)
// usage: сколько раз каждый пользователь вызывал каждую команду. Только известные команды, синонимы сводятся к одной.
const USAGE_CMDS = new Set(["/santa", "/start", "/group", "/today", "/tomorrow", "/week", "/nextweek", "/next", "/where", "/room", "/freerooms",
  "/notify", "/news", "/joke", "/calc", "/deadlines", "/info", "/support"]);
const USAGE_ALIAS = { "/help": "/info", "/anekdot": "/joke", "/free": "/freerooms", "/deadline": "/deadlines", "/dl": "/deadlines" };
async function countUsage(env, chat, cmd) {
  const c = USAGE_ALIAS[cmd] || cmd;
  if (!USAGE_CMDS.has(c)) return;
  try {
    await env.DB.prepare("INSERT INTO usage(chat_id, cmd, n) VALUES(?1, ?2, 1) ON CONFLICT(chat_id, cmd) DO UPDATE SET n = n + 1").bind(chat, c).run();
  } catch { /* таблицы ещё нет — не мешаем ответу */ }
}

// ---------------------------------------------------------------- Базовое расписание (числитель / знаменатель)
// Если расписания на неделю нет, студент может временно смотреть прошлую неделю того же типа (числитель или знаменатель).
// Выбор хранится в users.base: "2026-12-28:2026-12-14;…" (неделя без расписания : неделя-образец). Как только
// настоящее расписание появляется, выбор просто перестаёт действовать.
// Тип недели считаем от опорной недели; в новом семестре, если чередование сбилось, поменяйте опору.
const PARITY_ANCHOR = { mon: "2026-12-21", p: "ч" };
const parityOf = (mon) => {
  const k = Math.round((Date.parse(mon) - Date.parse(PARITY_ANCHOR.mon)) / (7 * 86400e3));
  return Math.abs(k) % 2 === 0 ? PARITY_ANCHOR.p : (PARITY_ANCHOR.p === "ч" ? "з" : "ч");
};
const PNAME = { ч: "числитель", з: "знаменатель" };
const shiftIso = (d, days) => iso(addDays(new Date(d + "T00:00:00Z"), days));
const weekSpan = (mon) => `${fmtDate(mon).slice(3, 8)}–${fmtDate(shiftIso(mon, 5)).slice(3, 8)}`;
const baseMap = (u) => Object.fromEntries((u?.base || "").split(";").filter(Boolean).map((x) => x.split(":")));
async function weekRowsRaw(env, g, mon) {
  const { results } = await env.DB.prepare(
    "SELECT * FROM cur_lessons WHERE group_code=?1 AND date BETWEEN ?2 AND ?3 ORDER BY date, start_min, sub").bind(g, mon, shiftIso(mon, 5)).all();
  return results;
}
// Строки базовой недели, перенесённые на нужную неделю (или null)
async function baseRows(env, u, g, mon) {
  const src = baseMap(u)[mon];
  if (!src) return null;
  const rows = await weekRowsRaw(env, g, src);
  if (!rows.length) return null;
  const shift = Math.round((Date.parse(mon) - Date.parse(src)) / 86400e3);
  return { src, rows: rows.map((l) => ({ ...l, date: shiftIso(l.date, shift) })) };
}
const baseNote = (src, mon) => `⚠️ <i>Официального расписания на эту неделю нет. Показано базовое: как в неделю ${weekSpan(src)} (${PNAME[parityOf(src)]}). Возможны изменения.</i>`;
// Кнопки выбора образца: последняя сохранённая неделя каждого типа
async function baseKb(env, g, mon) {
  const { results } = await env.DB.prepare(
    "SELECT DISTINCT date(date, 'weekday 0', '-6 days') w FROM cur_lessons WHERE group_code=?1 AND date < ?2 ORDER BY w DESC LIMIT 8").bind(g, mon).all();
  const pick = {};
  for (const r of results) { const p = parityOf(r.w); if (!pick[p]) pick[p] = r.w; }
  const btn = (p) => pick[p] ? [{ text: `📋 Как ${PNAME[p]} (${weekSpan(pick[p])})${p === parityOf(mon) ? " ✓" : ""}`, callback_data: `bs:${dcode(mon)}:${dcode(pick[p])}` }] : null;
  const rows = [btn(parityOf(mon)), btn(parityOf(mon) === "ч" ? "з" : "ч")].filter(Boolean);
  return rows.length ? { inline_keyboard: rows } : null;
}
const BASE_ASK = (mon) => `\n\nНа эту неделю по графику <b>${PNAME[parityOf(mon)]}</b>. Пока официального расписания нет, можно смотреть базовое — как в прошлую такую неделю:`;
// /week, /nextweek и т.п.: настоящее расписание, иначе базовое, иначе предложение выбрать базовое
async function weekView(env, u, g, mon, title, zold) {
  const rows = await weekRowsRaw(env, g, mon);
  if (rows.length) return { text: rangeFromRows(g, rows, title, zold) };
  const b = await baseRows(env, u, g, mon);
  if (b) return { text: `${baseNote(b.src, mon)}\n\n` + rangeFromRows(g, b.rows, title, zold),
    kb: { inline_keyboard: [[{ text: "Не показывать базовое", callback_data: `bs:${dcode(mon)}:0` }]] } };
  const kb = await baseKb(env, g, mon);
  return { text: rangeFromRows(g, [], title, zold) + (kb ? BASE_ASK(mon) : ""), kb };
}
async function dayView(env, u, g, date, title, zold) {
  const mon = monOf(date);
  if (fmtDate(date).startsWith("Вс") || (await weekRowsRaw(env, g, mon)).length) return { text: await dayText(env, g, date, title, zold) };
  const b = await baseRows(env, u, g, mon);
  if (b) return { text: `${baseNote(b.src, mon)}\n\n` + dayFromRows(g, date, b.rows.filter((l) => l.date === date), title, zold) };
  const kb = await baseKb(env, g, mon);
  return { text: (await dayText(env, g, date, title, zold)) + (kb ? BASE_ASK(mon) : ""), kb };
}
async function baseCallback(env, cb, chat) {
  await tg(env, "answerCallbackQuery", { callback_query_id: cb.id });
  const m = /^bs:(\d{8}):(\d{8}|0)$/.exec(cb.data);
  if (!m) return;
  const mon = dfrom(m[1]);
  const u = await userGroup(env, chat);
  if (!u?.group_code) return;
  const map = baseMap(u);
  for (const k of Object.keys(map)) if (k < iso(addDays(nowLocal(env), -7))) delete map[k];   // прошедшие недели забываем
  if (m[2] === "0") delete map[mon]; else map[mon] = dfrom(m[2]);
  u.base = Object.entries(map).map(([a, b]) => `${a}:${b}`).join(";") || null;
  await env.DB.prepare("UPDATE users SET base=?2 WHERE chat_id=?1").bind(chat, u.base).run();
  const v = await weekView(env, u, u.group_code, mon, `🗓 Неделя с ${fmtDate(mon).slice(3)}`, u.zoom_old === 1);
  return send(env, chat, v.text + (await freshness(env)), v.kb ? { reply_markup: v.kb } : {});
}

async function handleMessage(env, msg) {
  const chat = msg.chat.id;
  const fl = flood(chat);
  if (fl === "drop") return;
  if (fl === "warn") return send(env, chat, "Слишком много запросов. Подождите минуту.");
  const text = (msg.text || "").trim();
  if (msg.photo) {                                       // картинки принимаем только как поздравление Тайного Санты
    const w = await getWait(env, chat);
    return w?.kind === "sg" ? santaText(env, chat, w, msg) : send(env, chat, "Картинки бот принимает только для поздравления Тайного Санты: /santa");
  }
  const cmd = text.split(/[\s@]/)[0].toLowerCase();
  await countUsage(env, chat, cmd);
  if (cmd === "/info" || cmd === "/help") return send(env, chat, INFO_TEXT, { reply_markup: supportKb });
  if (cmd === "/stats" && (!env.ADMIN_ID || isAdmin(env, chat))) return send(env, chat, await statsText(env));
  if (cmd === "/joke" || cmd === "/anekdot") {
    const j = await env.DB.prepare("SELECT text FROM jokes WHERE day NOT LIKE 'p:%' ORDER BY day DESC LIMIT 1").first();
    return send(env, chat, j ? jokeText(j.text) : "Анекдотов пока нет. Загляните завтра после 9:00.");
  }
  if (cmd === "/freerooms" || cmd === "/free") return freeCommand(env, chat, text);
  if (cmd === "/calc") return calcStart(env, chat);
  if (cmd === "/santa") return santaCommand(env, chat);
  if (cmd === "/myid") return send(env, chat, `Ваш chat_id: <code>${chat}</code>`);
  if (cmd === "/santa_review" && isAdmin(env, chat)) return santaReview(env, chat);
  if (cmd === "/santa_stats" && isAdmin(env, chat)) return santaStats(env, chat);
  if (cmd === "/deadlines" || cmd === "/deadline" || cmd === "/dl") {
    await ensureUser(env, chat);
    if (text.split(/\s+/).length > 1) return dlAdd(env, chat, text.replace(/^\S+\s+/, ""));
    await setWait(env, chat, "");
    const v = await dlList(env, chat);
    return send(env, chat, v.text, { reply_markup: v.kb });
  }
  // обычный текст (не команда) — ответ в диалоге калькулятора или дедлайнов
  if (text && !text.startsWith("/")) {
    const w = await getWait(env, chat);
    if (w?.kind === "dl") return dlAdd(env, chat, text);
    if (w && ["cm", "cs", "cn"].includes(w.kind)) return calcText(env, chat, w, text);
    if (w && ["sa", "sg"].includes(w.kind)) return santaText(env, chat, w, msg);
  }
  if (cmd === "/support") return send(env, chat, "Возник вопрос или нашли ошибку в расписании? Напишите нам:", { reply_markup: supportKb });
  if (cmd === "/start" || cmd === "/group") return chooseGroup(env, chat);
  const u = await userGroup(env, chat);
  if (!u?.group_code) return chooseGroup(env, chat);
  const today = iso(nowLocal(env));
  const g = u.group_code, zold = u.zoom_old === 1;
  if (["/today", "/tomorrow", "/week", "/nextweek", "/next"].includes(cmd)) {
    if ((await wrongGroups(env))[g]) await send(env, chat, wrongText(g), { reply_markup: supportKb });
    const has = await env.DB.prepare("SELECT 1 FROM cur_lessons WHERE group_code=?1 LIMIT 1").bind(g).first();
    if (!has) return reply(env, chat, `Для группы <b>${esc(g)}</b> расписание пока не опубликовано на Moodle. Как только оно появится, оно будет здесь автоматически.`);
  }
  if (cmd === "/news") return send(env, chat, SUBS_TEXT, { reply_markup: await subsKeyboard(env, chat) });
  const out = (v) => reply(env, chat, v.text, v.kb ? { reply_markup: v.kb } : {});
  if (cmd === "/today") return out(await dayView(env, u, g, today, "📅 Сегодня", zold));
  if (cmd === "/tomorrow") return out(await dayView(env, u, g, iso(addDays(nowLocal(env), 1)), "📅 Завтра", zold));
  if (cmd === "/week") {
    const d = nowLocal(env);
    if (d.getUTCDay() === 0) {   // в воскресенье «эта неделя» уже прошла — показываем наступающую
      const mon = addDays(d, 1);
      return out(await weekView(env, u, g, iso(mon), `🗓 Неделя с ${fmtDate(iso(mon)).slice(3)}`, zold));
    }
    const mon = addDays(d, -((d.getUTCDay() + 6) % 7));
    return out(await weekView(env, u, g, iso(mon), "🗓 Эта неделя", zold));
  }
  if (cmd === "/nextweek") {
    const d = nowLocal(env); const mon = addDays(d, 7 - ((d.getUTCDay() + 6) % 7));
    return out(await weekView(env, u, g, iso(mon), "🗓 Следующая неделя", zold));
  }
  if (cmd === "/next") {
    const d = nowLocal(env); const m = d.getUTCHours() * 60 + d.getUTCMinutes();
    const l = await env.DB.prepare(
      "SELECT * FROM cur_lessons WHERE group_code=?1 AND (date>?2 OR (date=?2 AND end_min>?3)) ORDER BY date, start_min LIMIT 1")
      .bind(g, today, m).first();
    return reply(env, chat, l ? `⏭ Ближайшая пара — <b>${fmtDate(l.date)}</b>\n\n${lessonLine(l, zold)}` : "Ближайших занятий в расписании нет.");
  }
  if (cmd === "/where") return whereNow(env, chat, g, zold);
  if (cmd === "/room") {
    const no = (text.split(/\s+/)[1] || "").replace(/\D/g, "");
    if (!no) return send(env, chat, "Напишите номер кабинета, например: /room 507");
    const r = ROOMS[no];
    if (!r) return send(env, chat, `Карты для кабинета ${esc(no)} пока нет. Карты есть для кабинетов 5–7 этажей.`);
    const cap = r.hl ? `🗺 Кабинет <b>${no}</b> · ${r.floor} этаж` : `🗺 Кабинет <b>${no}</b> · ${r.floor} этаж (общая схема этажа)`;
    const ph = await sendPhoto(env, chat, mapUrl(no), cap);
    return ph?.ok ? ph : send(env, chat, `Кабинет <b>${no}</b> — ${r.floor} этаж.`);
  }
  if (cmd === "/notify") {
    if (/\b(off|on)\b|выкл|вкл/i.test(text.slice(8))) {
      const on = /off|выкл|0/i.test(text.slice(8)) ? 0 : 1;
      await env.DB.prepare("UPDATE users SET notify=?2 WHERE chat_id=?1").bind(chat, on).run();
      return send(env, chat, on ? "🔔 Уведомления включены." : "🔕 Уведомления выключены. Вернуть: /notify on");
    }
    return send(env, chat, NOTIFY_TEXT, { reply_markup: await notifyKeyboard(env, chat) });
  }
  return send(env, chat,
    `Ваша группа: <b>${esc(g)}</b>\n\n/today — сегодня\n/tomorrow — завтра\n/week — неделя\n/nextweek — следующая неделя\n/next — ближайшая пара\n/group — сменить группу\n/news — подписка на новости и объявления\n/notify — настройки уведомлений\n/room 507 — карта кабинета\n/freerooms — свободные кабинеты\n/where — где сейчас моя пара\n/calc — калькулятор баллов\n/deadlines — мои дедлайны\n/joke — анекдот дня\n/support — написать в поддержку`, { reply_markup: supportKb });
}

async function handleCallback(env, cb) {
  if (!cb.message?.chat || cb.message.chat.type !== "private" || typeof cb.data !== "string" || cb.data.length > 64) return;
  const chat = cb.message.chat.id;
  if (cb.from?.id !== chat) return;
  if (flood(chat)) return tg(env, "answerCallbackQuery", { callback_query_id: cb.id, text: "Слишком часто, подождите минуту" });
  if (/^f[rd](:|$)/.test(cb.data)) return freeCallback(env, cb, chat);
  if (cb.data.startsWith("cl:")) return calcCallback(env, cb, chat);
  if (cb.data.startsWith("dl:")) return dlCallback(env, cb, chat);
  if (cb.data.startsWith("sn:")) return santaCallback(env, cb, chat);
  if (cb.data.startsWith("bs:")) return baseCallback(env, cb, chat);
  if (cb.data?.startsWith("s:")) {
    const feed = cb.data.slice(2);
    await tg(env, "answerCallbackQuery", { callback_query_id: cb.id });
    if (!FEEDS[feed]) return;
    const had = await env.DB.prepare("SELECT 1 FROM subs WHERE chat_id=?1 AND feed=?2").bind(chat, feed).first();
    if (had) await env.DB.prepare("DELETE FROM subs WHERE chat_id=?1 AND feed=?2").bind(chat, feed).run();
    else await env.DB.prepare("INSERT INTO subs(chat_id,feed,since) VALUES(?1,?2,?3)").bind(chat, feed, nowSec(env)).run();
    return tg(env, "editMessageReplyMarkup", { chat_id: chat, message_id: cb.message.message_id, reply_markup: await subsKeyboard(env, chat) });
  }
  if (cb.data === "j:1" || cb.data === "j:0" || cb.data === "j:x") {
    const yes = cb.data === "j:1", never = cb.data === "j:x";
    await tg(env, "answerCallbackQuery", { callback_query_id: cb.id, text: yes ? "Договорились!" : "Хорошо, не будем" });
    // fun_off=1 — человек не хочет никаких развлекательных рассылок (анекдоты и всё подобное): больше такого не предлагаем
    await env.DB.prepare("UPDATE users SET jokes=?2, fun_off=?3 WHERE chat_id=?1").bind(chat, yes ? 1 : 0, never ? 1 : 0).run();
    return tg(env, "editMessageText", { chat_id: chat, message_id: cb.message.message_id, parse_mode: "HTML",
      text: yes ? `✅ Готово! Каждое утро в ${JOKE_HOUR}:00 будем присылать анекдот дня. Выключить можно в /notify.`
        : never ? "Хорошо, развлекательные уведомления присылать и предлагать не будем. Расписание и напоминания продолжат приходить как обычно. Передумаете — включите анекдоты в /notify."
        : "Хорошо, анекдоты присылать не будем. Передумаете — включите в /notify." });
  }
  if (NOTIFY_COLS[cb.data]) {
    await tg(env, "answerCallbackQuery", { callback_query_id: cb.id });
    const col = NOTIFY_COLS[cb.data];
    await env.DB.prepare(`UPDATE users SET ${col} = 1 - COALESCE(${col},0) WHERE chat_id=?1`).bind(chat).run();
    return tg(env, "editMessageReplyMarkup", { chat_id: chat, message_id: cb.message.message_id, reply_markup: await notifyKeyboard(env, chat) });
  }
  if (cb.data === "n:t" || cb.data === "n:m" || cb.data === "n:j") {
    await tg(env, "answerCallbackQuery", { callback_query_id: cb.id });
    const col = cb.data === "n:t" ? "notify" : cb.data === "n:m" ? "map_pre" : "jokes";
    await env.DB.prepare(`UPDATE users SET ${col} = 1 - COALESCE(${col},0)${col === "jokes" ? ", fun_off = 0" : ""} WHERE chat_id=?1`).bind(chat).run();
    return tg(env, "editMessageReplyMarkup", { chat_id: chat, message_id: cb.message.message_id, reply_markup: await notifyKeyboard(env, chat) });
  }
  if (cb.data?.startsWith("g:")) {
    const code = cb.data.slice(2);
    const ok = await env.DB.prepare("SELECT 1 FROM groups WHERE code=?1").bind(code).first();
    await tg(env, "answerCallbackQuery", { callback_query_id: cb.id });
    if (!ok) return send(env, chat, "Такой группы нет.");
    const existed = await env.DB.prepare("SELECT 1 FROM users WHERE chat_id=?1").bind(chat).first();
    await env.DB.prepare(
      "INSERT INTO users(chat_id, group_code, notify) VALUES(?1,?2,1) ON CONFLICT(chat_id) DO UPDATE SET group_code=?2").bind(chat, code).run();
    if (!existed) for (const f of DEFAULT_FEEDS) await env.DB.prepare("INSERT OR IGNORE INTO subs(chat_id,feed,since) VALUES(?1,?2,?3)").bind(chat, f, nowSec(env)).run();
    return send(env, chat, `✅ Группа <b>${esc(code)}</b> сохранена.\nУведомления включены: воскресенье — расписание недели, за час до первой пары, за 15 минут до каждой. Что из этого присылать, можно выбрать в /notify.\n\nНовости и объявления: /news\n/today /week /next /notify /support`, { reply_markup: supportKb });
  }
}

// ---------------------------------------------------------------- cron
// Лимит бесплатного плана — 50 подзапросов на запуск. Бюджет: ≤12 запросов к D1 (из них 2 дешёвые проверки) + 1 пакетная отметка + ≤35 отправок + 1 откат.
// Если получателей больше, чем помещается в минуту, «ранние» окна (за 16–22 мин до пары, за 61–75 до дня)
// разбирают очередь партиями; когда народу мало — ждём точного времени.
const MAX_SENDS = 35;   // 35 отправок + ≤12 запросов к D1 за запуск < 50 подзапросов
const pick = (cands, T, budget) => {
  const tt = (c) => c.T ?? T;
  const due = cands.filter((c) => c.lead <= tt(c)).sort((a, b) => a.lead - b.lead);
  let out = due.slice(0, budget);
  if (cands.length > budget) out = out.concat(cands.filter((c) => c.lead > tt(c)).sort((a, b) => a.lead - b.lead).slice(0, budget - out.length));
  return out;
};
const groupBy = (rows, f) => { const m = new Map(); for (const r of rows) { const k = f(r); (m.get(k) || m.set(k, []).get(k)).push(r); } return m; };

// Запуск вечернего обновления из Cloudflare. Расписание GitHub Actions опаздывает на 4–7 часов, а крон воркера точен.
// За 15 минут до часа обновления и ещё два часа, пока сегодня не было проверки в вечернее окно, просим GitHub запустить sync (повтор не чаще раза в 25 мин).
// Нужен секрет GH_TOKEN (fine-grained токен с правом Actions: write на этот репозиторий); без него функция молча выключена.
const GH_REPO = "milanastyopkina/msukzparser";
async function kickSync(env, m, today) {
  if (!env.GH_TOKEN || m < UPDATE_HOUR * 60 - 15 || m >= UPDATE_HOUR * 60 + 105) return;
  const { results } = await env.DB.prepare("SELECT k, v FROM meta WHERE k IN ('checked','sync_try')").all();
  const meta = Object.fromEntries(results.map((r) => [r.k, r.v]));
  const c = meta.checked ? new Date(Date.parse(meta.checked) + TZ) : null;
  if (c && iso(c) === today && c.getUTCHours() >= UPDATE_HOUR - 1) return;     // уже проверено сегодня вечером
  const [day, at] = (meta.sync_try || "").split("|");
  if (day === today && m - Number(at) < 25) return;                              // недавно уже просили
  await env.DB.prepare("INSERT OR REPLACE INTO meta (k, v) VALUES ('sync_try', ?1)").bind(`${today}|${m}`).run();
  try {
    const r = await fetch(`https://api.github.com/repos/${GH_REPO}/actions/workflows/sync.yml/dispatches`, {
      method: "POST",
      headers: { Authorization: `Bearer ${env.GH_TOKEN}`, Accept: "application/vnd.github+json", "User-Agent": "msu-schedule-bot",
        "X-GitHub-Api-Version": "2022-11-28", "Content-Type": "application/json" },
      body: JSON.stringify({ ref: "main" }),
    });
    if (r.status !== 204) console.log("kickSync: GitHub ответил", r.status, (await r.text()).slice(0, 200));
  } catch (e) { console.log("kickSync: ошибка", String(e)); }
}

async function tick(env) {
  const d = nowLocal(env), today = iso(d), m = d.getUTCHours() * 60 + d.getUTCMinutes();
  let budget = MAX_SENDS;
  const jobs = []; // {chat_id, key, text}
  await kickSync(env, m, today);

  // Дешёвая проверка, нужны ли тяжёлые запросы про пары: ночью (22:00–07:00) пар нет, а днём — только когда какая-то
  // пара начнётся через 5–27 мин (напоминание) или 30–75 мин (расписание дня). Читает 1–2 строки по индексу.
  let g1 = false, g2 = false;
  if (m >= 7 * 60 && m < 22 * 60) {
    const g = await env.DB.prepare(
      `SELECT EXISTS(SELECT 1 FROM cur_lessons WHERE date=?1 AND start_min BETWEEN ?2+5 AND ?2+27) a,
              EXISTS(SELECT 1 FROM cur_lessons WHERE date=?1 AND start_min BETWEEN ?2+30 AND ?2+75) b`).bind(today, m).first();
    g1 = !!g?.a; g2 = !!g?.b;
  }

  // 1) за 15 минут до пары (рассылка допускается с 22-й минуты, если очередь большая)
  if (g1) {
    const { results } = await env.DB.prepare(
      `SELECT u.chat_id, u.map_pre, u.zoom_old, l.* FROM users u JOIN cur_lessons l ON l.group_code=u.group_code
       WHERE u.notify=1 AND COALESCE(u.pre_off,0)=0 AND l.date=?1 AND l.start_min-?2 BETWEEN 5 AND CASE WHEN u.map_pre=1 THEN 27 ELSE 22 END
         AND NOT EXISTS (SELECT 1 FROM sent s WHERE s.chat_id=u.chat_id AND s.k='pre:'||l.date||':'||l.start_min)
       ORDER BY l.start_min, u.chat_id, l.sub`).bind(today, m).all();
    const cands = [...groupBy(results, (r) => r.chat_id + "|" + r.start_min).values()].map((rows) => {
      const withMap = rows[0].map_pre === 1;
      const nos = [...new Set(rows.map(roomNo).filter(Boolean))];
      const photo = withMap && nos.length === 1 && rows.every((r) => roomNo(r) === nos[0]) ? mapUrl(nos[0]) : null;
      const target = withMap ? MAP_LEAD : 15;
      const text = `⏰ Через ${rows[0].start_min - m} мин:\n\n` + rows.map((l) => lessonLine(l, rows[0].zoom_old === 1)).join("\n\n");
      return { chat_id: rows[0].chat_id, key: `pre:${today}:${rows[0].start_min}`, lead: rows[0].start_min - m - target,
        T: 0, text, photo: photo && text.length <= 1000 ? photo : null };
    });
    for (const c of pick(cands, 0, budget)) { jobs.push(c); budget--; }
  }

  // 2) за час до первой пары — расписание на сегодня
  if (budget > 0 && g2) {
    const { results: us } = await env.DB.prepare(
      `SELECT u.chat_id, u.group_code, u.zoom_old, x.f FROM users u
       JOIN (SELECT group_code, MIN(start_min) f FROM cur_lessons WHERE date=?1 GROUP BY group_code) x ON x.group_code=u.group_code
       WHERE u.notify=1 AND COALESCE(u.day_off,0)=0 AND x.f-?2 BETWEEN 30 AND 75
         AND NOT EXISTS (SELECT 1 FROM sent s WHERE s.chat_id=u.chat_id AND s.k='day:'||?1)`).bind(today, m).all();
    const cands = us.map((u) => ({ ...u, key: "day:" + today, lead: u.f - m - 60 })); // lead<=0 <=> до первой пары ≤60 мин
    const chosen = pick(cands, 0, budget);
    if (chosen.length) {
      const gs = [...new Set(chosen.map((c) => c.group_code))];
      const { results } = await env.DB.prepare(
        `SELECT * FROM cur_lessons WHERE date=?1 AND group_code IN (${gs.map((_, i) => "?" + (i + 2)).join(",")}) ORDER BY start_min, sub`)
        .bind(today, ...gs).all();
      const byG = groupBy(results, (r) => r.group_code);
      for (const c of chosen) { jobs.push({ chat_id: c.chat_id, key: c.key, text: dayFromRows(c.group_code, today, byG.get(c.group_code) || [], "☀️ Сегодня", c.zoom_old === 1) }); budget--; }
    }
  }

  // 2b) новости и объявления с msu.kz: заголовок + ссылка.
  // Парсер новостей при появлении свежих записей пишет meta.news_ver; когда всё разослано, бот ставит news_done = news_ver
  // и больше не трогает таблицы новостей, пока news_ver не изменится. Если news_ver нет (старый парсер) — работаем как раньше.
  if (budget > 0) {
    const nm = await env.DB.prepare(
      "SELECT (SELECT v FROM meta WHERE k='news_ver') nv, (SELECT v FROM meta WHERE k='news_done') nd").first();
    if (!nm?.nv || nm.nv !== nm.nd) {
      const { results } = await env.DB.prepare(
        `SELECT DISTINCT s.chat_id, n.id, n.feed, n.title, n.url FROM subs s
           JOIN users u ON u.chat_id=s.chat_id AND u.notify=1
           JOIN news n ON instr(n.feeds, ','||s.feed||',')>0
         WHERE n.seen >= s.since AND n.seen >= ?1
           AND NOT EXISTS (SELECT 1 FROM sent x WHERE x.chat_id=s.chat_id AND x.k='n:'||n.id)
         ORDER BY n.id LIMIT ?2`).bind(nowSec(env) - NEWS_MAX_AGE, budget).all();
      for (const r of results) {
        if (!okUrl(r.url)) continue; // ссылки только на msu.kz
        jobs.push({ chat_id: r.chat_id, key: "n:" + r.id,
          text: `${FEEDS[r.feed] || "📰"}\n<b>${esc(r.title)}</b>\n<a href="${esc(r.url)}">Читать на сайте</a>` });
        budget--;
      }
      if (!results.length && nm?.nv) await env.DB.prepare("INSERT OR REPLACE INTO meta(k,v) VALUES('news_done',?1)").bind(nm.nv).run();
    }
  }

  // 3) воскресенье с часа вечернего обновления (19:00) до 22:30 — расписание следующей недели. Ждём, пока вечернее обновление реально пройдёт
  // (GitHub Actions опаздывает на 5–40 мин); если к 22:00 его так и нет — шлём то, что есть.
  let sunOk = false;
  if (budget > 0 && d.getUTCDay() === 0 && m >= UPDATE_HOUR * 60 && m < 22 * 60 + 30) {
    const ck = await env.DB.prepare("SELECT v FROM meta WHERE k='checked'").first();
    const c = ck?.v ? new Date(Date.parse(ck.v) + TZ) : null;
    sunOk = m >= 22 * 60 || (c && iso(c) === today && c.getUTCHours() >= UPDATE_HOUR - 1);
  }
  if (sunOk) {
    const { results: us } = await env.DB.prepare(
      `SELECT u.chat_id, u.group_code, u.zoom_old FROM users u WHERE u.notify=1 AND COALESCE(u.week_off,0)=0 AND u.group_code IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM sent s WHERE s.chat_id=u.chat_id AND s.k='sun:'||?1) LIMIT ?2`).bind(today, budget).all();
    if (us.length) {
      const mon = iso(addDays(d, 1)), sat = iso(addDays(d, 6));
      const gs = [...new Set(us.map((c) => c.group_code))];
      const { results } = await env.DB.prepare(
        `SELECT * FROM cur_lessons WHERE date BETWEEN ?1 AND ?2 AND group_code IN (${gs.map((_, i) => "?" + (i + 3)).join(",")}) ORDER BY date, start_min, sub`)
        .bind(mon, sat, ...gs).all();
      const byG = groupBy(results, (r) => r.group_code);
      for (const u of us) { jobs.push({ chat_id: u.chat_id, key: "sun:" + today, text: rangeFromRows(u.group_code, byG.get(u.group_code) || [], "🗓 Расписание на неделю", u.zoom_old === 1) }); budget--; }
    }
  }
  // 3b) воскресенье 13:00–14:00 — итоги недели (статистика по направлениям)
  if (budget > 0 && d.getUTCDay() === 0 && m >= 13 * 60 && m < 14 * 60) {
    const { results: us } = await env.DB.prepare(
      `SELECT u.chat_id FROM users u WHERE u.notify=1 AND u.group_code IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM sent s WHERE s.chat_id=u.chat_id AND s.k='stat:'||?1) LIMIT ?2`).bind(today, Math.min(budget, 20)).all();
    if (us.length) {
      const text = await statsText(env);
      for (const u of us) { jobs.push({ chat_id: u.chat_id, key: "stat:" + today, text }); budget--; }
    }
  }
  // 4) понедельник 08:00–08:30 — пожелание удачной недели
  if (budget > 0 && d.getUTCDay() === 1 && m >= 8 * 60 && m < 8 * 60 + 30) {
    const { results: us } = await env.DB.prepare(
      `SELECT u.chat_id FROM users u WHERE u.notify=1 AND u.group_code IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM sent s WHERE s.chat_id=u.chat_id AND s.k='mon:'||?1) LIMIT ?2`).bind(today, budget).all();
    const text = GREETINGS[Math.floor(Date.parse(today) / 604800000) % GREETINGS.length];
    for (const u of us) { jobs.push({ chat_id: u.chat_id, key: "mon:" + today, text }); budget--; }
  }
  // 4а) личные дедлайны и экзамены: накануне в 19:00 и в сам день
  if (budget > 0) {
    for (const j of await dlDue(env, d, m, Math.min(budget, 20))) { jobs.push(j); budget--; }
  }
  // 4в) Тайный Санта
  if (budget > 0) for (const j of await santaJobs(env, d, m, budget, bcActive(today) ? "bc:" + BROADCAST.id : "")) { jobs.push(j); budget--; }
  // 4б) предупреждение «в Moodle чужое расписание» — днём, один раз на группу и неделю
  if (budget > 0 && m >= 9 * 60 && m < 21 * 60) {
    const wr = await wrongGroups(env);
    const codes = Object.keys(wr).slice(0, 40);
    if (codes.length) {
      const { results: us } = await env.DB.prepare(
        `SELECT u.chat_id, u.group_code FROM users u WHERE u.notify=1 AND u.group_code IN (${codes.map((_, i) => "?" + (i + 2)).join(",")})
           AND NOT EXISTS (SELECT 1 FROM sent s WHERE s.chat_id=u.chat_id
             AND s.k = 'wr:' || u.group_code || ':' || json_extract(?1, '$."' || u.group_code || '".week')) LIMIT ${Math.min(budget, 20)}`)
        .bind(JSON.stringify(wr), ...codes).all();
      for (const u of us) {
        jobs.push({ chat_id: u.chat_id, key: `wr:${u.group_code}:${wr[u.group_code].week}`, text: wrongText(u.group_code), extra: { reply_markup: supportKb } });
        budget--;
      }
    }
  }
  // 5) разовая рассылка (ниже по приоритету, чем всё остальное)
  if (budget > 0 && bcActive(today)) {   // ночью (22:00–08:00) уходит без звука
    const { results: us } = await env.DB.prepare(
      `SELECT u.chat_id FROM users u WHERE u.notify=1
         AND NOT EXISTS (SELECT 1 FROM sent s WHERE s.chat_id=u.chat_id AND s.k=?1) LIMIT ?2`).bind("bc:" + BROADCAST.id, Math.min(budget, 20)).all();
    for (const u of us) { jobs.push({ chat_id: u.chat_id, key: "bc:" + BROADCAST.id, text: BROADCAST.text, extra: (m < 8 * 60 || m >= 22 * 60) ? { disable_notification: true } : {} }); budget--; }
  }
  // 6) анекдот дня (самый низкий приоритет: только остаток лимита отправок)
  if (m >= JOKE_HOUR * 60 - 5 && m < 11 * 60) await ensureJoke(env, today, m);
  if (budget > 0 && m >= JOKE_HOUR * 60 && m < 11 * 60) {
    const done = await env.DB.prepare("SELECT v FROM meta WHERE k='jk_done'").first();
    if (done?.v !== today) {
      const j = await env.DB.prepare("SELECT text FROM jokes WHERE day=?1").bind(today).first();
      if (j) {
        const { results: us } = await env.DB.prepare(
          `SELECT u.chat_id FROM users u WHERE u.notify=1 AND u.jokes=1
             AND NOT EXISTS (SELECT 1 FROM sent s WHERE s.chat_id=u.chat_id AND s.k='jk:'||?1) LIMIT ?2`).bind(today, Math.min(budget, 20)).all();
        for (const u of us) { jobs.push({ chat_id: u.chat_id, key: "jk:" + today, text: jokeText(j.text) }); budget--; }
        if (!us.length) await env.DB.prepare("INSERT OR REPLACE INTO meta (k,v) VALUES ('jk_done', ?1)").bind(today).run();
      }
    }
  }
  // 6б) разовые извинительные анекдоты за пропущенные дни (после ежедневного анекдота, днём и вечером)
  if (SORRY && budget > 0 && m >= 9 * 60 && m < 22 * 60) {
    const js = await ensureSorry(env, m);
    if (js) {
      const text = "😅 <b>Извините за пропущенные анекдоты!</b>\nУ нас были неполадки, зато вот два за те дни:\n\n" +
        js.map((j) => `<b>${ruDate(j.day)}</b>\n${esc(j.text)}`).join("\n\n") + `\n\n<i>${JOKE_SRC}</i>`;
      const { results: us } = await env.DB.prepare(
        `SELECT u.chat_id FROM users u WHERE u.notify=1 AND u.jokes=1
           AND NOT EXISTS (SELECT 1 FROM sent s WHERE s.chat_id=u.chat_id AND s.k=?1) LIMIT ?2`).bind("bc:" + SORRY.id, Math.min(budget, 20)).all();
      for (const u of us) { jobs.push({ chat_id: u.chat_id, key: "bc:" + SORRY.id, text }); budget--; }
    }
  }
  // 7) один раз спросить всех, хотят ли они анекдоты (днём, после утренних рассылок; без ответа ничего не блокируется)
  if (budget > 0 && m >= JOKE_ASK_FROM && m < JOKE_ASK_TO) {
    const done = await env.DB.prepare("SELECT v FROM meta WHERE k='jq_done'").first();
    if (done?.v !== today) {
      const { results: us } = await env.DB.prepare(
        `SELECT u.chat_id FROM users u WHERE u.notify=1 AND u.jokes IS NULL AND COALESCE(u.fun_off,0)=0
           AND NOT EXISTS (SELECT 1 FROM sent s WHERE s.chat_id=u.chat_id AND s.k='jq') LIMIT ?1`).bind(Math.min(budget, 20)).all();
      for (const u of us) { jobs.push({ chat_id: u.chat_id, key: "jq", text: JOKE_ASK_TEXT, extra: { reply_markup: JOKE_KB } }); budget--; }
      if (!us.length) await env.DB.prepare("INSERT OR REPLACE INTO meta (k,v) VALUES ('jq_done', ?1)").bind(today).run();
    }
  }
  // ночная очистка (раньше стояла после отправок и срабатывала, только если в 04:00 что-то отправлялось)
  if (m === 4 * 60) {
    await env.DB.prepare("DELETE FROM sent WHERE k NOT LIKE 'n:%' AND k NOT LIKE 'bc:%' AND k NOT LIKE 'wr:%' AND k NOT LIKE 'dl%' AND k NOT LIKE 'sv:%' AND k <> 'jq' AND k NOT LIKE '%'||?1||'%'").bind(today).run();
    await env.DB.prepare("DELETE FROM sent WHERE k LIKE 'n:%' AND CAST(substr(k,3) AS INTEGER) IN (SELECT id FROM news WHERE seen < ?1)").bind(nowSec(env) - 7 * 86400).run();
    // прошедшие дедлайны (старше 3 дней) и их отметки
    const old = iso(addDays(d, -3));
    await env.DB.prepare("DELETE FROM sent WHERE k LIKE 'dl%' AND CAST(substr(k,5) AS INTEGER) IN (SELECT id FROM deadlines WHERE at < ?1)").bind(old).run();
    await env.DB.prepare("DELETE FROM deadlines WHERE at < ?1").bind(old).run();
  }
  if (!jobs.length) return;
  // длинные сообщения (неделя) уходят несколькими частями: не выходим за лимит подзапросов
  let used = 0; const fit = [];
  for (const j of jobs) { const n = j.photo ? 2 : parts(j.text).length; if (used + n > MAX_SENDS) break; used += n; fit.push(j); }
  jobs.length = 0; jobs.push(...fit);

  // сначала отметка (один пакетный запрос), потом отправка: при сбое лучше пропуск, чем дубль
  await env.DB.batch(jobs.map((j) => env.DB.prepare("INSERT OR IGNORE INTO sent(chat_id,k) VALUES(?1,?2)").bind(j.chat_id, j.key)));
  const undo = [];
  for (let i = 0; i < jobs.length; i += 10) {           // по 10 параллельно, Telegram терпит ~30 сообщений/сек
    await Promise.all(jobs.slice(i, i + 10).map(async (j) => {
      let r;
      if (j.photo) {
        r = await sendPhoto(env, j.chat_id, j.photo, j.text, j.extra || {});
        if (!r?.ok && r?.error_code === 400) r = await send(env, j.chat_id, j.text, j.extra || {});   // картинка недоступна — шлём обычный текст
      } else r = await send(env, j.chat_id, j.text, j.extra || {});
      const c = r?.error_code ?? 0;
      if (r?.ok) return;
      if (c === 403) undo.push(env.DB.prepare("UPDATE users SET notify=0 WHERE chat_id=?1").bind(j.chat_id)); // бот заблокирован
      else if (c === 0 || c === 429 || c >= 500)                                                                  // временный сбой — повторим
        undo.push(env.DB.prepare("DELETE FROM sent WHERE chat_id=?1 AND k=?2").bind(j.chat_id, j.key));
      // 400 и прочие постоянные ошибки не повторяем, чтобы одно «битое» сообщение не съедало лимит каждую минуту
    }));
  }
  if (undo.length) await env.DB.batch(undo);
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const zm = /^\/z\/(\d{8,12})(?:\/([A-Za-z0-9]{1,16}))?$/.exec(url.pathname);
    if (zm && req.method === "GET") {
      const known = await env.DB.prepare("SELECT 1 FROM lessons WHERE REPLACE(zid,' ','')=?1 LIMIT 1").bind(zm[1]).first();
      if (!known) return new Response("not found", { status: 404 });
    }
    if (zm && req.method === "GET") return new Response(zoomPage(zm[1], zm[2] || ""), { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer" } });
    if (url.pathname === "/setup") {
      if (!safeEq(url.searchParams.get("key") || "", env.SETUP_KEY)) return new Response("not found", { status: 404 });
      if (!/^[A-Za-z0-9_-]{16,256}$/.test(env.WEBHOOK_SECRET || ""))
        return new Response("WEBHOOK_SECRET: 16–256 символов, только A-Z a-z 0-9 _ -", { status: 500 });
      const a = await tg(env, "setWebhook", { url: `${url.origin}/webhook`, secret_token: env.WEBHOOK_SECRET,
        allowed_updates: ["message", "callback_query"], drop_pending_updates: true, max_connections: 20 });
      const b = await tg(env, "setMyCommands", { commands: [
        { command: "today", description: "Расписание на сегодня" }, { command: "tomorrow", description: "На завтра" },
        { command: "week", description: "На неделю" }, { command: "nextweek", description: "Следующая неделя" },
        { command: "next", description: "Ближайшая пара" }, { command: "group", description: "Сменить группу" },
        { command: "news", description: "Подписка на новости и объявления" }, { command: "notify", description: "Настройки уведомлений" }, { command: "room", description: "Карта кабинета: /room 507" }, { command: "freerooms", description: "Свободные кабинеты" }, { command: "where", description: "Где сейчас моя пара (с картой)" }, { command: "calc", description: "Калькулятор баллов БРС" }, { command: "deadlines", description: "Мои дедлайны и экзамены" }, { command: "santa", description: "Тайный Санта 🎅" }, { command: "joke", description: "Анекдот дня" }, { command: "info", description: "Что умеет бот" }, { command: "support", description: "Написать в поддержку" }] });
      return Response.json({ setWebhook: a, setMyCommands: b });
    }
    if (req.method === "POST" && url.pathname === "/webhook") {
      // Telegram присылает секрет в заголовке; без него — 404, тело даже не читаем
      if (!safeEq(req.headers.get("x-telegram-bot-api-secret-token") || "", env.WEBHOOK_SECRET)) return new Response("not found", { status: 404 });
      if (Number(req.headers.get("content-length") || 0) > 100000) return new Response("ok");
      try {
        const up = await req.json();
        const msg = up?.message;
        if (msg?.chat && msg.chat.type !== "private") {
          // бот работает только в личке: из групп и каналов выходим, чтобы его не использовали для спама
          if (msg.chat.type === "group" || msg.chat.type === "supergroup") await tg(env, "leaveChat", { chat_id: msg.chat.id });
        } else if ((typeof msg?.text === "string" && msg.text.length <= 2200) || (msg?.photo && (msg.caption || "").length <= 1024)) await handleMessage(env, msg);
        else if (up?.callback_query) await handleCallback(env, up.callback_query);
      } catch (e) { console.log("update error", e?.message); } // всегда 200, иначе Telegram будет слать то же обновление снова
      return new Response("ok");
    }
    if (url.pathname === "/tick" && env.DEV === "1" && safeEq(url.searchParams.get("key") || "", env.SETUP_KEY)) { // только локальные тесты
      await tick({ ...env, FAKE_NOW: url.searchParams.get("now") || env.FAKE_NOW }); return new Response("ticked");
    }
    return new Response("not found", { status: 404 });
  },
  async scheduled(_e, env, ctx) { ctx.waitUntil(tick(env)); },
};

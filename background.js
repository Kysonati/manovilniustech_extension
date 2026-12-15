/* mano.vilniustech pažymių skaičiuoklė — background worker
 *
 * Every hour (and when the "Atsiskaitymai" tab asks) it reads the student's Moodle calendar:
 *  - uses the Moodle session if there is one;
 *  - otherwise repeats the VILNIUS TECH single sign-on step (Moodle -> fs.vilniustech.lt -> Moodle),
 *    which works without a password while the student is signed in to VILNIUS TECH;
 *  - if that fails too, shows a notification asking to sign in to Moodle.
 * Result is kept in chrome.storage.local under "vtp:moodle" for the content script.
 */
const MOODLE = "https://moodle.vilniustech.lt";
const KEY = "vtp:moodle";
const ALARM = "vtp-moodle";
const NOTE_ID = "vtp-moodle-login";
const GROUP_KEY = "vtp:group"; // the student's group, e.g. "ABCf-24/2", saved by the content script
// ---------- update check: is there a newer version on GitHub? ----------
const REPO = "Kysonati/manovilniustech_extension"; // GitHub "owner/name" of this extension's repository
const UPDATE_KEY = "vtp:update";
const UPDATE_ALARM = "vtp-update";
const newerThan = (a, b) => { const x = String(a).split(".").map(Number), y = String(b).split(".").map(Number); for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0); return false; };
async function checkUpdate() {
  if (/^OWNER\//.test(REPO)) return;
  try {
    const r = await fetch(`https://raw.githubusercontent.com/${REPO}/main/manifest.json`, { cache: "no-store" });
    if (!r.ok) return;
    const latest = (await r.json()).version;
    const current = chrome.runtime.getManifest().version;
    await chrome.storage.local.set({ [UPDATE_KEY]: { latest, current, newer: newerThan(latest, current), url: `https://github.com/${REPO}#atnaujinimas`, checkedAt: Date.now() } });
  } catch (e) { /* offline: try again tomorrow */ }
}
const RENOTIFY_MS = 12 * 60 * 60 * 1000; // ask again at most twice a day

// ---------- tiny HTML helpers (no DOMParser in a service worker) ----------
function decodeEntities(s) {
  return String(s || "")
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&nbsp;/g, "\u00a0").replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
}
const attr = (tag, name) => {
  const m = tag.match(new RegExp(`\\b${name}\\s*=\\s*("([^"]*)"|'([^']*)'|([^\\s>]+))`, "i"));
  return m ? decodeEntities(m[2] ?? m[3] ?? m[4]) : null;
};

// A page that posts itself onward (SAML hand-over), as {action, fields}
function autoPostForm(html, baseUrl) {
  if (!/name\s*=\s*["']?(SAMLResponse|SAMLRequest|wresult)/i.test(html)) return null;
  const form = html.match(/<form\b[^>]*>/i);
  if (!form) return null;
  const action = new URL(attr(form[0], "action") || baseUrl, baseUrl).href;
  const fields = new URLSearchParams();
  for (const tag of html.match(/<input\b[^>]*>/gi) || []) {
    const name = attr(tag, "name");
    if (name && !/^(submit|button)$/i.test(attr(tag, "type") || "")) fields.append(name, attr(tag, "value") ?? "");
  }
  return { action, fields };
}

function stripTags(h) {
  return decodeEntities(String(h || "").replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, "").replace(/<br\s*\/?>/gi, "\n").replace(/<\/(p|div|li)>/gi, "\n").replace(/<[^>]+>/g, ""))
    .replace(/[ \t ]+/g, " ").replace(/\s*\n\s*/g, "\n").replace(/\n{2,}/g, "\n").trim();
}
const tdOf = (row, colName) => (row.match(new RegExp(`<t[dh]\\b[^>]*class="[^"]*\\bcolumn-${colName}\\b[^"]*"[^>]*>([\\s\\S]*?)<\\/t[dh]>`, "i")) || [])[1] ?? null;
// /grade/report/user/index.php?id=… -> works of a course that have a grade column
function parseGradeReport(html) {
  const out = [];
  for (const row of html.split(/<tr[\s>]/i).slice(1)) {
    const name = tdOf(row, "itemname");
    if (!name) continue;
    const a = name.match(/<a\b[^>]*href="([^"]*\/mod\/(\w+)\/view\.php\?id=(\d+))"[^>]*>([\s\S]*?)<\/a>/i);
    if (!a || a[2] === "attendance") continue;
    const gradeTxt = stripTags((tdOf(row, "grade") || "").split(/<div\b[^>]*class="[^"]*(?:dropdown|action-menu)/i)[0]);
    const g = gradeTxt.match(/^(\d+(?:[.,]\d+)?)/);
    const range = stripTags(tdOf(row, "range") || "");
    const max = Number((range.match(/(\d+(?:[.,]\d+)?)\s*$/) || [])[1]?.replace(",", ".")) || null;
    const feedback = stripTags(tdOf(row, "feedback") || "");
    out.push({ cmid: Number(a[3]), module: a[2], title: stripTags(a[4]), grade: g ? Number(g[1].replace(",", ".")) : null, max, feedback });
  }
  return out;
}
// /mod/assign/view.php?id=… -> submitted? late by how much?
function parseAssignPage(html) {
  const cell = (cls) => { const m = html.match(new RegExp(`<td\\b[^>]*class="[^"]*\\b${cls}\\b[^"]*"[^>]*>([\\s\\S]*?)<\\/td>`, "i")); return m ? stripTags(m[1]) : null; };
  const submitted = /\bsubmissionstatussubmitted\b/.test(html);
  const graded = /\bsubmissiongraded\b/.test(html);
  const late = cell("latesubmission");
  // "Atidaroma: …" / "Pateikti iki: …" at the top, "Paskutinį kartą keista" in the status table
  const dateAfter = (label) => { const m = html.match(new RegExp(`${label}\\s*:?\\s*</(?:span|th)>\\s*(?:<td\\b[^>]*>)?([^<]+)`, "i")); return m ? parseLtDate(stripTags(m[1])) : null; };
  return { submitted, graded, late: late ? durationLabel(late) : "", onTime: !!cell("earlysubmission"),
    opens: dateAfter("Atidaroma"), due: dateAfter("Pateikti iki"), modified: dateAfter("Paskutinį kartą keista"),
    gradedAt: graded ? dateAfter("Įvertinta") : null };
}
// "antradienis, 2026 gruodžio 15, 17:31" -> epoch seconds (local time)
const LT_MONTHS = ["sausio", "vasario", "kovo", "balandžio", "gegužės", "birželio", "liepos", "rugpjūčio", "rugsėjo", "spalio", "lapkričio", "gruodžio"];
function parseLtDate(t) {
  const m = String(t || "").match(/(\d{4})\s+([a-ząčęėįšųūž]+)\s+(\d{1,2}),?\s+(\d{1,2}):(\d{2})/i);
  if (!m) return null;
  const mon = LT_MONTHS.indexOf(m[2].toLocaleLowerCase("lt-LT"));
  return mon < 0 ? null : Math.floor(new Date(+m[1], mon, +m[3], +m[4], +m[5]) / 1000);
}
// "Užduotis buvo įkelta vėluojant 34 dienos 2 valandos" -> "34 d. 2 val."
function durationLabel(t) {
  const n = (re) => Number((t.match(re) || [])[1] || 0);
  const d = n(/(\d+)\s*dien/i), h = n(/(\d+)\s*val/i), m = n(/(\d+)\s*min/i);
  return [d ? `${d} d.` : "", h ? `${h} val.` : "", !d && m ? `${m} min.` : ""].filter(Boolean).join(" ") || "mažiau nei minutę";
}

const sesskeyOf = (html) => (html.match(/"sesskey"\s*:\s*"([^"]+)"/) || [])[1] || null;
const isLoginPage = (url, html) => /\/login\/index\.php/.test(url) || /id="login"|class="login-form"/.test(html);

async function get(url) {
  const r = await fetch(url, { credentials: "include" });
  return { url: r.url, html: await r.text() };
}

// ---------- Moodle session ----------
async function moodleSession() {
  let page = await get(`${MOODLE}/my/`);
  let key = page.url.startsWith(MOODLE) && !isLoginPage(page.url, page.html) ? sesskeyOf(page.html) : null;
  if (key) return key;

  // Sign in through VILNIUS TECH SSO: find the identity-provider link on the login page
  const login = await get(`${MOODLE}/login/index.php?noredirect=1`);
  const href = (login.html.match(/href="([^"]*\/auth\/saml2\/login\.php[^"]*)"/) || [])[1];
  if (!href) return null;
  page = await get(new URL(decodeEntities(href), MOODLE).href);
  // fs.vilniustech.lt answers with a form that posts the sign-in back to Moodle (sometimes more than one hop)
  for (let hop = 0; hop < 4; hop++) {
    const form = autoPostForm(page.html, page.url);
    if (!form) break;
    const r = await fetch(form.action, { method: "POST", credentials: "include", body: form.fields });
    page = { url: r.url, html: await r.text() };
  }
  if (!page.url.startsWith(MOODLE) || isLoginPage(page.url, page.html)) return null; // VILNIUS TECH sign-in needed
  key = sesskeyOf(page.html);
  if (!key) { page = await get(`${MOODLE}/my/`); key = isLoginPage(page.url, page.html) ? null : sesskeyOf(page.html); }
  return key;
}

async function ajax(sesskey, methodname, args) {
  const r = await fetch(`${MOODLE}/lib/ajax/service.php?sesskey=${encodeURIComponent(sesskey)}&info=${methodname}`, {
    method: "POST", credentials: "include",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify([{ index: 0, methodname, args }])
  });
  const [res] = await r.json();
  if (!res || res.error) throw new Error(res?.exception?.errorcode || "moodle-error");
  return res.data;
}

// Months of the current semester: autumn = Sep..Feb, spring = Feb..Jul
function semesterMonths(now = new Date()) {
  const y = now.getFullYear(), m = now.getMonth() + 1;
  const start = m >= 8 ? [y, 9] : m <= 1 ? [y - 1, 9] : [y, 2];
  const out = [];
  for (let i = 0; i < 6; i++) {
    const mm = start[1] + i;
    out.push([start[0] + Math.floor((mm - 1) / 12), ((mm - 1) % 12) + 1]);
  }
  return out;
}

// "Laboratorinio darbo nr. 4 įkėlimas (ABCf-24/1,2,3)" -> "Laboratorinio darbo nr. 4 įkėlimas"
const cmidOf = (url) => Number((String(url || "").match(/[?&]id=(\d+)/) || [])[1]) || null;
const codeOf = (shortname) => (String(shortname || "").match(/[A-ZĄČĘĖĮŠŲŪŽ]{3,}\d{3,}/) || [])[0] || "";
const GROUP_TAG = /\s*\((?:[A-ZĄČĘĖĮŠŲŪŽ]{2,}[a-z]*-\d{2}[^()]*)\)\s*$/; // "(ABCf-24/1,2,3)"
const baseName = (s) => String(s || "").replace(/\s*\([^()]*\)\s*$/, "").trim().toLocaleLowerCase("lt-LT");
const groupTagOf = (s) => (String(s || "").match(GROUP_TAG) || [""])[0].replace(/^\s*\(|\)\s*$/g, "").trim();
// Does a group tag such as "ABCf-24/1,2,3" include the student's group "ABCf-24/2"? null = can't tell
function groupMatches(tag, mine) {
  if (!tag || !mine) return null;
  const [myBase, mySub] = mine.split("/");
  const parts = [...tag.matchAll(/([A-ZĄČĘĖĮŠŲŪŽ]{2,}[a-z]*-\d{2})(?:\s*\/\s*([\d,\s]+))?/g)];
  if (!parts.length) return null;
  return parts.some((p) => p[1] === myBase && (!p[2] || !mySub || p[2].split(/[,\s]+/).includes(mySub)));
}

function buildItems(events, incompleteIds, myGroup) {
  const useful = events.filter((e) => e && e.id && e.modulename !== "attendance" && e.timestart);
  const quizOpen = new Map();
  for (const e of useful) if (e.modulename === "quiz" && e.eventtype === "open") quizOpen.set(e.instance, e.timestart);
  const items = [];
  for (const e of useful) {
    if (e.modulename === "quiz" && e.eventtype === "open" && useful.some((x) => x.modulename === "quiz" && x.eventtype === "close" && x.instance === e.instance)) continue;
    const code = codeOf(e.course?.shortname);
    items.push({
      id: e.id,
      module: e.modulename,
      type: e.eventtype,
      title: String(e.activityname || e.name).replace(GROUP_TAG, ""),
      group: groupTagOf(e.activityname || e.name),
      course: e.course?.fullname || "",
      courseId: e.course?.id || null,
      code,
      start: e.modulename === "quiz" && e.eventtype === "close" ? quizOpen.get(e.instance) || null : null,
      time: e.timestart, // epoch seconds
      url: e.url || e.viewurl || "",
      cmid: cmidOf(e.url || e.viewurl),
      action: !!e.isactionevent,
      done: !!e.isactionevent && !incompleteIds.has(e.id)
    });
  }
  // The same task is often listed once per student group ("(ABCfs-24)", "(ABCf-24/1,2,3)"), sometimes
  // with different deadlines. Keep the student's own group's copy (group read from mano.vilniustech);
  // if that can't be told, the copy already submitted, else the earliest deadline.
  const groups = new Map();
  for (const it of items) {
    const k = `${it.courseId}|${it.module}|${it.type}|${baseName(it.title)}`;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(it);
  }
  // courses whose tags name the student's group: there, a task tagged only for other groups is not theirs
  const courseHasMine = new Set(items.filter((it) => groupMatches(it.group, myGroup) === true).map((it) => it.courseId));
  const out = [];
  const others = []; // other groups' copies: not shown, but can still be linked by hand
  for (const list of groups.values()) {
    const mine = list.filter((it) => groupMatches(it.group, myGroup) === true);
    if (mine.length) {
      const pick = mine.find((it) => it.done) || mine.slice().sort((a, b) => a.time - b.time)[0];
      out.push(pick); others.push(...list.filter((it) => it !== pick && groupMatches(it.group, myGroup) === false));
      continue;
    }
    const notOthers = list.filter((it) => groupMatches(it.group, myGroup) !== false);
    if (!notOthers.length && courseHasMine.has(list[0].courseId)) { others.push(...list); continue; }
    const pool = notOthers.length ? notOthers : list;
    const pick = pool.find((it) => it.done) || pool.slice().sort((a, b) => a.time - b.time)[0];
    // group unknown: submitted in any copy counts as submitted
    out.push(list.some((it) => it.done) && !pick.done ? { ...pick, done: true } : pick);
  }
  return { items: out.sort((a, b) => a.time - b.time), others };
}

let running = null;
async function syncMoodle({ notify = true } = {}) {
  if (running) return running;
  running = (async () => {
    const prev = (await chrome.storage.local.get(KEY))[KEY] || {};
    try {
      const sesskey = await moodleSession();
      if (!sesskey) {
        const next = { ...prev, status: "login", checkedAt: Date.now() };
        if (notify && (!prev.notifiedAt || Date.now() - prev.notifiedAt > RENOTIFY_MS || prev.status !== "login")) {
          chrome.notifications.create(NOTE_ID, {
            type: "basic", iconUrl: "icon128.png", priority: 1,
            title: "Prisijunk prie Moodle",
            message: "Nepavyko paimti atsiskaitymų iš Moodle. Paspausk ir prisijunk, tada jie atsinaujins patys."
          });
          next.notifiedAt = Date.now();
        }
        await chrome.storage.local.set({ [KEY]: next });
        return next;
      }
      const all = [];
      for (const [year, month] of semesterMonths()) {
        const view = await ajax(sesskey, "core_calendar_get_calendar_monthly_view",
          { year, month, courseid: 1, categoryid: 0, includenavigation: false, mini: false, day: 1 });
        for (const w of view.weeks || []) for (const d of w.days || []) all.push(...(d.events || []));
      }
      const from = Math.floor(new Date(semesterMonths()[0][0], semesterMonths()[0][1] - 1, 1) / 1000);
      let incomplete = new Set();
      try {
        const act = await ajax(sesskey, "core_calendar_get_action_events_by_timesort", { timesortfrom: from, limitnum: 50 });
        incomplete = new Set((act.events || []).map((e) => e.id));
      } catch (e) { /* without it nothing is marked done */ }
      const byId = new Map(all.filter((e) => e && e.id).map((e) => [e.id, e]));
      const myGroup = ((await chrome.storage.local.get(GROUP_KEY))[GROUP_KEY] || {}).group || "";
      const { items, others } = buildItems([...byId.values()], incomplete, myGroup);

      // grades and teacher comments: the "Įvertinimai" report of every course (one page each)
      let courses = [];
      try {
        courses = (await ajax(sesskey, "core_course_get_enrolled_courses_by_timeline_classification",
          { classification: "inprogress", limit: 0, offset: 0, sort: "fullname" })).courses || [];
      } catch (e) { /* fall back to the courses seen in the calendar */ }
      if (!courses.length) {
        const seen = new Map();
        for (const e of byId.values()) if (e.course?.id) seen.set(e.course.id, e.course);
        courses = [...seen.values()];
      }
      const works = [];
      for (const c of courses) {
        try {
          const page = await get(`${MOODLE}/grade/report/user/index.php?id=${c.id}`);
          for (const w of parseGradeReport(page.html)) {
            works.push({ ...w, title: w.title.replace(GROUP_TAG, ""), fullTitle: w.title, courseId: c.id, course: c.fullname || "", code: codeOf(c.shortname) });
          }
        } catch (e) { /* skip this course */ }
      }

      // submitted late or on time: from the assignment's own page; kept once it is graded
      const subs = { ...(prev.subs || {}) };
      for (const it of items) {
        if (it.module !== "assign" || !it.done || !it.cmid) continue;
        const c = subs[it.cmid];
        if (c && c.graded) continue;
        try { subs[it.cmid] = { ...parseAssignPage((await get(`${MOODLE}/mod/assign/view.php?id=${it.cmid}`)).html), at: Date.now() }; }
        catch (e) { /* keep what we had */ }
      }
      for (const it of items) { const c = it.cmid && subs[it.cmid]; if (c) it.late = c.late || ""; }

      // Some teachers set no deadline, so the task never reaches the calendar (e.g. Algoritmai labs).
      // Take those from the grade report and place them by their submission date, else by when they opened.
      const inCalendar = new Set(items.map((it) => it.cmid).filter(Boolean));
      const seenBase = new Set(items.map((it) => `${it.courseId}|${baseName(it.title)}`));
      for (const w of works) {
        if (w.module !== "assign" || !w.cmid || inCalendar.has(w.cmid)) continue;
        if (seenBase.has(`${w.courseId}|${baseName(w.title)}`)) continue; // another group's copy of a task we have
        let c = subs[w.cmid];
        if (!c || !c.graded || c.opens === undefined || c.gradedAt === undefined) {
          try { c = subs[w.cmid] = { ...parseAssignPage((await get(`${MOODLE}/mod/assign/view.php?id=${w.cmid}`)).html), at: Date.now() }; }
          catch (e) { if (!c) continue; }
        }
        const time = c.due || (c.submitted && c.modified) || c.opens;
        if (!time) continue;
        items.push({ id: `w${w.cmid}`, module: "assign", type: "due", title: w.title, group: groupTagOf(w.fullTitle), course: w.course, courseId: w.courseId, code: w.code,
          start: null, time, url: `${MOODLE}/mod/assign/view.php?id=${w.cmid}`, cmid: w.cmid, action: true, done: !!c.submitted,
          noDue: !c.due, gradedAt: c.gradedAt || null, late: c.late || "" });
        inCalendar.add(w.cmid);
      }
      items.sort((a, b) => a.time - b.time);

      const next = { status: "ok", items, others, works, subs, fetchedAt: Date.now(), checkedAt: Date.now() };
      await chrome.storage.local.set({ [KEY]: next });
      chrome.notifications.clear(NOTE_ID);
      return next;
    } catch (e) {
      const next = { ...prev, status: "error", error: String(e?.message || e), checkedAt: Date.now() };
      await chrome.storage.local.set({ [KEY]: next });
      return next;
    }
  })();
  try { return await running; } finally { running = null; }
}

// ---------- schedule ----------
function ensureAlarm() {
  chrome.alarms.create(ALARM, { delayInMinutes: 1, periodInMinutes: 60 });
  chrome.alarms.create(UPDATE_ALARM, { delayInMinutes: 2, periodInMinutes: 24 * 60 });
}
chrome.runtime.onInstalled.addListener(() => { ensureAlarm(); syncMoodle(); checkUpdate(); });
chrome.runtime.onStartup.addListener(() => { ensureAlarm(); syncMoodle(); checkUpdate(); });
chrome.alarms.onAlarm.addListener((a) => { if (a.name === ALARM) syncMoodle(); if (a.name === UPDATE_ALARM) checkUpdate(); });

// clicking the notification opens Moodle; once its page has loaded, sync again
let loginTabId = null;
function openMoodle() {
  chrome.tabs.create({ url: `${MOODLE}/my/` }, (tab) => { loginTabId = tab?.id ?? null; });
}
chrome.notifications.onClicked.addListener((id) => { if (id === NOTE_ID) { chrome.notifications.clear(id); openMoodle(); } });
chrome.tabs.onUpdated.addListener((tabId, info, tab) => {
  if (tabId !== loginTabId || info.status !== "complete") return;
  const url = tab.url || "";
  if (url.startsWith(MOODLE) && !/\/login\//.test(url)) { loginTabId = null; syncMoodle({ notify: false }); }
});

// the "Atsiskaitymai" tab asks for a sync / to open Moodle
chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  if (msg?.type === "moodle-sync") { syncMoodle({ notify: !!msg.notify }).then(reply); return true; }
  if (msg?.type === "moodle-open") { openMoodle(); reply({ ok: true }); }
  return false;
});

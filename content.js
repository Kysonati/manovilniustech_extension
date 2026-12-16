/* mano.vilniustech pažymių skaičiuoklė — content script for mano.vilniustech.lt
 *
 * How it works:
 *  - Adds a "Skaičiuoklė" tab next to the tabs on /results/site.
 *  - Opening it loads, with the student's own session (same requests the site makes):
 *      /results/site/mediate-results  -> subjects of the semester, TA/GA split, mod ids
 *      /results/site/get-mediate      -> intermediate assessments of each subject (POST + CSRF)
 *      /program/site/modules          -> credits of every subject in the programme
 *  - The student types predicted grades; final grades and credit-weighted averages are computed.
 *  - Predictions are kept in chrome.storage.local.
 */
(() => {
  "use strict";

  const STORE_KEY = "vtp:data";
  const TAB_LABEL = "Skaičiuoklė"; // the site shows tab names in capitals via CSS

  // ---------- helpers ----------
  const norm = (s) => (s || "").replace(/\s+/g, " ").trim();
  const upper = (s) => norm(s).toLocaleUpperCase("lt-LT");

  function parseNum(s) {
    const t = norm(String(s ?? "")).replace("%", "").replace(",", ".");
    if (t === "" || t === "-" || t === "—") return null;
    const n = Number(t);
    return Number.isFinite(n) ? n : null;
  }

  function fmt(n, digits = 2) {
    if (n === null || n === undefined || !Number.isFinite(n)) return "—";
    return n.toLocaleString("lt-LT", { minimumFractionDigits: digits, maximumFractionDigits: digits });
  }

  function subjectCode(name) {
    const m = norm(name).match(/\(([A-ZĄČĘĖĮŠŲŪŽ]{3,}\d{3,})\)\s*$/);
    return m ? m[1] : norm(name);
  }

  function roundGrade(x, mode) {
    if (x === null) return null;
    switch (mode) {
      case "ceil": return Math.ceil(x - 1e-9);
      case "floor": return Math.floor(x + 1e-9);
      case "none": return x;
      default: return Math.floor(x + 0.5 + 1e-9); // standard: .5 goes up
    }
  }

  const uid = () => Math.random().toString(36).slice(2, 10);

  // ---------- storage ----------
  const defaults = () => ({
    settings: {},
    subjects: {},   // code -> { name, ta, ga, kaup, assessments: [], exam, remainderGrade, credits, creditsManual }
    credits: {},    // code -> credits scraped from results pages
    past: {},       // code -> { name, credits, grade, semester }
    resultsUrl: null,
    updatedAt: null
  });

  let data = defaults();
  let saveTimer = null;

  async function load() {
    const got = await chrome.storage.local.get(STORE_KEY);
    data = Object.assign(defaults(), got[STORE_KEY] || {});
    data.settings = Object.assign(defaults().settings, data.settings || {});
  }

  function save() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      data.updatedAt = new Date().toISOString();
      chrome.storage.local.set({ [STORE_KEY]: data });
    }, 150);
  }

  // ---------- table reading ----------
  // Returns [{ table, headers: [upper text], rows: [[cell text]], rowEls: [tr] }]
  function readTables(root) {
    const out = [];
    root.querySelectorAll("table").forEach((table) => {
      if (table.closest && table.closest("#vtp-pane")) return;
      const headerRow = table.querySelector("thead tr") || table.querySelector("tr");
      if (!headerRow) return;
      // header cells contain info tooltips (<i> with long text): read only direct text
      const headers = [...headerRow.children].map((c) => upper([...c.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent).join(" ") || c.textContent));
      const rowEls = [...table.querySelectorAll("tbody tr")].filter((tr) => tr !== headerRow && tr.querySelector("td"));
      const rows = rowEls.map((tr) => [...tr.children].map((c) => norm(c.textContent)));
      out.push({ table, headers, rows, rowEls });
    });
    return out;
  }

  const col = (headers, re) => headers.findIndex((h) => re.test(h));

  // The site answers its AJAX calls with a JSON string of HTML, or {html_code}.
  async function getHtml(url, opts = {}) {
    const res = await fetch(url, { credentials: "include", ...opts, headers: { "X-Requested-With": "XMLHttpRequest", ...(opts.headers || {}) } });
    if (!res.ok) throw new Error(`${url}: ${res.status}`);
    let t = await res.text();
    try { const j = JSON.parse(t); t = typeof j === "string" ? j : (j.html_code ?? j.html ?? t); } catch (e) { /* plain HTML */ }
    return new DOMParser().parseFromString(t, "text/html");
  }

  function csrf() {
    return {
      param: document.querySelector('meta[name="csrf-param"]')?.content || "_csrf",
      token: document.querySelector('meta[name="csrf-token"]')?.content || ""
    };
  }

  // 1) Subjects of the selected semester: "Tarpiniai įvertinimai" list
  function parseSubjects(doc) {
    const list = [];
    for (const t of readTables(doc)) {
      const iName = col(t.headers, /^PAVADINIMAS/);
      const iSplit = col(t.headers, /TA\s*\/\s*GA/);
      if (iName < 0 || iSplit < 0) continue;
      const iKaup = col(t.headers, /^KAUPIAMASIS/);
      const iGa = col(t.headers, /^GA ĮVERTINIMAS/);
      t.rows.forEach((r, idx) => {
        const m = (r[iSplit] || "").match(/(\d+(?:[.,]\d+)?)\s*\/\s*(\d+(?:[.,]\d+)?)/);
        if (!r[iName] || !m) return;
        const tr = t.rowEls[idx];
        const modId = tr.querySelector("[data-mod]")?.getAttribute("data-mod");
        const ga = tr.querySelector("[data-years]");
        const examTxt = iGa >= 0 ? r[iGa] : "";
        // "GA įvertinimas (GA balas)" looks like "8 (3,20)" or "7 (2,10+1)" (the +1 is a bonus point)
        const examNum = examTxt.match(/^\s*(\d+(?:[.,]\d+)?)/);
        const bonusNum = examTxt.match(/\+\s*(\d+(?:[.,]\d+)?)\s*\)/);
        list.push({
          code: subjectCode(r[iName]), name: r[iName], modId,
          years: ga?.getAttribute("data-years"), sem: ga?.getAttribute("data-sem"),
          ta: parseNum(m[1]), ga: parseNum(m[2]),
          kaup: iKaup >= 0 ? parseNum(r[iKaup]) : null,
          examActual: examNum ? parseNum(examNum[1]) : null,
          bonus: bonusNum ? parseNum(bonusNum[1]) : 0
        });
      });
    }
    return list;
  }

  // 2) Assessments of one subject (same request the eye icon makes)
  async function fetchAssessments(subj) {
    const { param, token } = csrf();
    const body = new URLSearchParams({ years: subj.years, sem: subj.sem, mod: subj.modId, [param]: token });
    const doc = await getHtml("/results/site/get-mediate", { method: "POST", body, headers: { "X-CSRF-Token": token } });
    for (const t of readTables(doc)) {
      const iName = col(t.headers, /^PAVADINIMAS/);
      const iWeight = col(t.headers, /GALUTINIO BALO DALIS/);
      const iGrade = col(t.headers, /^ĮVERTINIMAS/);
      if (iName < 0 || iWeight < 0 || iGrade < 0) continue;
      const iTeacher = col(t.headers, /DĖSTYTOJAS/), iDone = col(t.headers, /ATSISKAITYTA/), iDate = col(t.headers, /^DATA/);
      const list = t.rows.map((r, idx) => ({
        name: r[iName], teacher: iTeacher >= 0 ? r[iTeacher] : "", done: iDone >= 0 ? r[iDone] : "",
        weight: parseNum(r[iWeight]), actual: parseNum(r[iGrade]), date: iDate >= 0 ? r[iDate] : "",
        span: t.rowEls[idx].querySelector("span[data-kmd-id]")
      })).filter((a) => a.name && a.weight !== null);
      // An assessment like "Laboratoriniai darbai 1/3" is made of several works: load them too
      await Promise.all(list.map(async (a) => {
        const total = Number((a.done.match(/\/\s*(\d+)/) || [])[1] || 1);
        // the works of a multi-part assessment, graded or not (needed to show and link each one)
        if (total > 1 && a.span) {
          try { a.parts = await fetchParts(a.span); } catch (e) { a.parts = null; }
        }
        delete a.span;
      }));
      return list;
    }
    return [];
  }

  // Sub-grades of one assessment (same request the eye icon in the assessments table makes)
  async function fetchParts(span) {
    const { param, token } = csrf();
    const d = span.dataset;
    const body = new URLSearchParams({ [param]: token });
    const rd = { sem_id: d.sem, mod_id: d.modId, kmd_id: d.kmdId, mod_name: d.name, years: d.years, type: d.type, "dest-vart": d.destVart };
    for (const [k, v] of Object.entries(rd)) body.set(`result_data[${k}]`, v ?? "");
    const doc = await getHtml("/results/site/get-mediate-details", { method: "POST", body, headers: { "X-CSRF-Token": token } });
    for (const t of readTables(doc)) {
      const iName = col(t.headers, /PAVADINIMAS/), iGrade = col(t.headers, /^ĮVERTINIMAS/), iDate = col(t.headers, /^DATA/);
      if (iName < 0 || iGrade < 0) continue;
      return t.rows.map((r) => {
        const d = iDate >= 0 ? (String(r[iDate]).match(/\d{4}-\d{2}-\d{2}/) || [])[0] : "";
        return { name: r[iName], actual: parseNum(r[iGrade]), date: d || "" };
      }).filter((p) => p.name);
    }
    return null;
  }

  // Grade of one assessment: the site's grade, else the average of its works (GUESS: equal
  // weights; matches the site, e.g. labs 10, 8, 9, 7, 9 -> 8,6), else the typed prediction.
  function assessmentGrade(a, code) {
    if (a.actual !== null && a.actual !== undefined) return a.actual;
    if (a.parts && a.parts.length) {
      const vals = a.parts.map((p) => p.actual ?? moodleGradeOf(code, a, p) ?? p.predicted);
      if (vals.some((v) => v === null || v === undefined)) return null;
      return vals.reduce((x, y) => x + y, 0) / vals.length;
    }
    return moodleGradeOf(code, a, null) ?? a.predicted ?? null;
  }

  // 3) Credits of every subject in the study programme
  function parseCredits(doc) {
    const credits = {};
    for (const t of readTables(doc)) {
      const iCode = col(t.headers, /^KODAS/), iName = col(t.headers, /^PAVADINIMAS/), iCred = col(t.headers, /^KREDITAI/);
      if (iCred < 0 || (iCode < 0 && iName < 0)) continue;
      for (const r of t.rows) {
        const c = parseNum(r[iCred]);
        const code = iCode >= 0 ? r[iCode] : subjectCode(r[iName]);
        if (c !== null && code) credits[code] = c;
      }
    }
    return credits;
  }

  // 4) Past results ("Mano rezultatai")
  function parsePast(doc) {
    const past = {};
    for (const t of readTables(doc)) {
      const iName = col(t.headers, /^PAVADINIMAS/), iCred = col(t.headers, /^KREDITAI/), iGrade = col(t.headers, /^BALAS/);
      if (iName < 0 || iCred < 0 || iGrade < 0) continue;
      const semester = findHeadingBefore(t.table);
      for (const r of t.rows) {
        const credits = parseNum(r[iCred]), grade = parseNum(r[iGrade]);
        if (!r[iName] || credits === null || grade === null) continue;
        past[subjectCode(r[iName])] = { name: r[iName], credits, grade, semester };
      }
    }
    return past;
  }

  function findHeadingBefore(el) {
    let n = el;
    for (let i = 0; i < 8 && n; i++) {
      let p = n.previousElementSibling;
      while (p) {
        const t = norm(p.textContent);
        if (/semestras|sesija/i.test(t) && t.length < 200) return t;
        p = p.previousElementSibling;
      }
      n = n.parentElement;
    }
    return "";
  }

  let refreshing = null;
  let lastError = "";

  const semKey = (x) => `${x.years}|${x.sem}`;

  // Reads the year/semester list the site embeds in the "Tarpiniai įvertinimai" tab
  function readSemesters(doc) {
    const html = doc.documentElement.innerHTML;
    const m = html.match(/allYearsAndSemesters\s*=\s*(\[[^\]]*\])/);
    if (m) {
      try { data.semesters = JSON.parse(m[1]).map((x) => ({ years: x.MMETAI, sem: String(x.SEM_NR), name: x.SEM_PAV })); } catch (e) { /* keep old list */ }
    }
    const y = doc.querySelector("#id-sel-years option[selected]")?.value;
    const sm = doc.querySelector("#id-sel-semester option[selected]")?.value;
    // the site's semester box can offer more than allYearsAndSemesters (e.g. the coming spring)
    if (y) {
      data.semesters = data.semesters || [];
      doc.querySelectorAll("#id-sel-semester option").forEach((o) => {
        if (!data.semesters.some((x) => x.years === y && x.sem === o.value)) data.semesters.push({ years: y, sem: o.value, name: norm(o.textContent) });
      });
      data.semesters.sort((a, b) => (a.years + a.sem).localeCompare(b.years + b.sem));
    }
    if (y && sm) data.defaultSem = { years: y, sem: sm };
    else if (data.semesters?.length) data.defaultSem = data.semesters[data.semesters.length - 1];
  }

  function getSemester(sel) {
    // same request the site makes when you change year/semester
    const { param, token } = csrf();
    const body = new URLSearchParams({ years: sel.years, sem: sel.sem, [param]: token });
    return getHtml("/results/site/get-result-part", { method: "POST", body, headers: { "X-CSRF-Token": token } });
  }

  // re-draw while loading, but never while the student is typing
  function softRender() {
    const f = document.activeElement;
    if (pane && f && pane.contains(f) && /INPUT|TEXTAREA|SELECT/.test(f.tagName)) return;
    render();
  }

  let refreshingKey = null;
  let listLoading = false;          // true until the subject list of the chosen semester is in
  const loadingCodes = new Set();   // subjects whose assessments are still loading
  // keep the student's predictions and notes when the site's list comes again
  function mergeAssessments(s, fresh) {
    const old = s.assessments || [];
    const merged = fresh.map((a) => {
      const prev = old.find((o) => !o.manual && o.name === a.name && o.teacher === a.teacher);
      const parts = a.parts ? a.parts.map((p) => {
        const q = prev?.parts?.find((x) => x.name === p.name);
        return { ...p, predicted: q?.predicted ?? null, note: q?.note ?? "" };
      }) : null;
      return { id: prev?.id || uid(), ...a, parts, predicted: prev?.predicted ?? null, note: prev?.note ?? "", manual: false };
    });
    old.filter((o) => o.manual).forEach((o) => merged.push(o));
    s.assessments = merged;
  }

  async function refreshAll({ force = false } = {}) {
    const wantKey = semKey(data.selected || data.defaultSem || {});
    if (refreshing && refreshingKey === wantKey && !force) return refreshing;
    refreshingKey = wantKey;
    const me = (async () => {
      lastError = "";
      try {
        // credits change rarely: load the big programme page only when some are missing
        const needCredits = (codes) => codes.some((c) => data.credits?.[c] === undefined);
        let creditsP = null;
        const loadCredits = () => (creditsP ||= getHtml("/program/site/modules")
          .then((doc) => { data.credits = Object.assign(data.credits || {}, parseCredits(doc)); })
          .catch(() => { lastError += " Nepavyko užkrauti kreditų."; }));

        // The site answers one request at a time, so every request counts:
        //  - the big "Tarpiniai įvertinimai" page (~2 s) only for the semester list, i.e. the first
        //    time or when "Atnaujinti" is pressed;
        //  - otherwise the semester's subject list (~1,8 s), then each subject (~0,6 s).
        listLoading = !(data.semLists?.[wantKey]);
        softRender();
        let sel = data.selected || data.defaultSem;
        let subjects;
        if (force || !data.semesters?.length || !sel) {
          const medDoc = await getHtml("/results/site/mediate-results");
          readSemesters(medDoc);
          sel = data.selected || data.defaultSem;
          const isDefault = !sel || (data.defaultSem && sel.years === data.defaultSem.years && sel.sem === data.defaultSem.sem);
          subjects = parseSubjects(isDefault ? medDoc : await getSemester(sel));
        } else {
          subjects = parseSubjects(await getSemester(sel));
        }
        if (needCredits(subjects.map((x) => x.code))) loadCredits();

        // the list is in: show the cards now, fill in each subject's assessments as they arrive
        data.semLists = data.semLists || {};
        if (sel) data.semLists[semKey(sel)] = subjects.map((x) => x.code);
        subjects.forEach((subj) => {
          const s = data.subjects[subj.code] || { assessments: [], exam: null, remainderGrade: null, credits: null, creditsManual: false };
          Object.assign(s, subj);
          data.subjects[subj.code] = s;
          loadingCodes.add(subj.code);
        });
        listLoading = false;
        softRender();
        await Promise.all(subjects.map(async (subj) => {
          const s = data.subjects[subj.code];
          try {
            mergeAssessments(s, await fetchAssessments(subj));
          } catch (e) { lastError = "Nepavyko užkrauti kai kurių užduočių."; }
          loadingCodes.delete(subj.code);
          softRender();
        }));
        if (creditsP) await creditsP;
        data.refreshedAt = new Date().toISOString();
        data.semFetchedAt = data.semFetchedAt || {};
        if (sel) data.semFetchedAt[semKey(sel)] = Date.now();
        save();
      } catch (e) {
        lastError = "Nepavyko užkrauti duomenų iš svetainės (gal reikia prisijungti iš naujo?).";
      } finally {
        if (refreshing === me) { refreshing = null; refreshingKey = null; listLoading = false; loadingCodes.clear(); }
      }
    })();
    refreshing = me;
    return me;
  }

  // ---------- calculation ----------
  function computeSubject(code, s) {
    const missing = [];
    let kaup = 0;
    let usedWeight = 0;
    for (const a of s.assessments || []) {
      const g = assessmentGrade(a, code);
      usedWeight += a.weight || 0;
      if (g === null || g === undefined) { missing.push(a.name.toLocaleLowerCase("lt-LT")); continue; }
      kaup += (g * (a.weight || 0)) / 100;
    }
    const remWeight = Math.max(0, (s.ta || 0) - usedWeight);
    if (remWeight > 0.001) {
      if (s.remainderGrade === null || s.remainderGrade === undefined) missing.push("likusi TA dalis");
      else kaup += (s.remainderGrade * remWeight) / 100;
    }
    const exam = s.examActual ?? s.exam;
    if (s.ga > 0 && (exam === null || exam === undefined)) missing.push("egzaminas");
    const raw = missing.length ? null : Math.min(10, kaup + ((exam || 0) * (s.ga || 0)) / 100 + (s.bonus || 0));
    let final = roundGrade(raw, "round");
    let failNote = "";
    if (raw !== null && s.ga > 0 && exam < 5) {
      final = Math.min(final, 4);
      failNote = "Egzaminas žemiau 5, todėl dalykas neišlaikytas.";
    }
    const credits = data.credits[code] ?? null;
    return { kaup, usedWeight, remWeight, raw, final, missing, credits, failNote };
  }

  function computeAverages(results) {
    let sum = 0, cred = 0, sumRaw = 0, included = 0;
    for (const r of results) {
      if (r.final === null || !r.credits) continue;
      sum += r.final * r.credits; sumRaw += r.raw * r.credits; cred += r.credits; included++;
    }
    const sem = cred ? sum / cred : null;
    const semRaw = cred ? sumRaw / cred : null;
    // overall, together with past semesters (skip codes that are current subjects)
    let pSum = 0, pCred = 0;
    for (const [code, p] of Object.entries(data.past)) {
      if (data.subjects[code] || !p.credits || p.grade === null) continue;
      pSum += p.grade * p.credits; pCred += p.credits;
    }
    const overall = cred + pCred ? (sum + pSum) / (cred + pCred) : null;
    const pastOnly = pCred ? pSum / pCred : null;
    return { sem, semRaw, cred, included, overall, pastOnly, pCred };
  }

  // ---------- tab injection ----------
  function findTabEl(label) {
    const want = upper(label);
    // only real tab links inside a list (the page also has hidden accordion copies)
    const els = [...document.querySelectorAll("li > a")].filter((el) => upper(el.textContent) === want);
    return els.find((el) => el.offsetParent !== null) || els[0] || null;
  }

  // Two extra tabs share one pane: the grade calculator and the deadlines timeline
  const VIEWS = { calc: { label: TAB_LABEL, hash: "#vtp" }, deadlines: { label: "Atsiskaitymai", hash: "#vtp-atsiskaitymai" } };
  let view = "calc";
  const ourItems = {};
  let pane = null, hidden = [], tabBar = null;

  function makeTabItem(item, v) {
    const it = item.cloneNode(true);
    it.id = "vtp-tab-" + v;
    it.classList.remove("active", "show", "loaded", "resp-tab-item");
    ["role", "aria-controls", "data-semester"].forEach((a) => it.removeAttribute(a));
    it.querySelectorAll("*").forEach((n) => { n.removeAttribute("id"); n.classList.remove("active", "show"); n.removeAttribute("data-toggle"); n.removeAttribute("data-bs-toggle"); n.removeAttribute("data-url"); n.removeAttribute("aria-expanded"); });
    it.removeAttribute("data-toggle"); it.removeAttribute("data-bs-toggle");
    const link = it.matches("a") ? it : it.querySelector("a") || it;
    link.setAttribute("href", VIEWS[v].hash);
    // replace the visible text but keep wrappers
    const textHolder = [...link.querySelectorAll("*")].reverse().find((n) => upper(n.textContent) && n.children.length === 0) || link;
    textHolder.textContent = VIEWS[v].label;
    it.classList.add("vtp-tab");
    it.querySelectorAll(".vtp-pin-add").forEach((n) => n.remove());
    it.addEventListener("click", (e) => { if (e.target.closest(".vtp-pin-add")) return; e.preventDefault(); e.stopPropagation(); showPane(tabBar, v); }, true);
    return it;
  }

  function injectTab() {
    if (document.getElementById("vtp-tab-calc")) return true;
    const ref = findTabEl("REZULTATŲ PALYGINIMAS") || findTabEl("TARPINIAI ĮVERTINIMAI") || findTabEl("MANO REZULTATAI");
    if (!ref) return false;
    const item = ref.closest("li") || ref;
    tabBar = item.parentElement;
    const siteItems = [...tabBar.children];
    for (const v of Object.keys(VIEWS)) { ourItems[v] = makeTabItem(item, v); tabBar.appendChild(ourItems[v]); }
    // clicking any of the site's own tabs hides our pane again
    siteItems.forEach((c) => c.addEventListener("click", (e) => { if (!e.target.closest(".vtp-pin-add")) hidePane(); }, true));
    const fromHash = Object.keys(VIEWS).find((v) => location.hash === VIEWS[v].hash);
    if (fromHash) showPane(tabBar, fromHash);
    return true;
  }

  function showPane(bar, v = "calc") {
    view = v;
    [...bar.querySelectorAll(".active")].forEach((n) => n.classList.remove("active"));
    [...bar.children].forEach((c) => c.classList.remove("active", "vtp-active"));
    ourItems[v].classList.add("active", "vtp-active");
    (ourItems[v].querySelector("a") || ourItems[v]).classList.add("active");

    if (!pane) {
      pane = document.createElement("div");
      pane.id = "vtp-pane";
    }
    // only hide the site's content when our pane is not already showing
    if (pane.style.display === "none" || !pane.isConnected) {
      const host = bar.closest("ul, nav, div")?.parentElement || bar.parentElement;
      const tabContent = host.querySelector(":scope > .tab-content") || host.querySelector(".tab-content");
      hidden = [];
      if (tabContent) {
        [...tabContent.children].forEach((c) => { if (c !== pane) { hidden.push([c, c.style.display]); c.style.display = "none"; } });
        tabContent.appendChild(pane);
      } else {
        let sib = bar.nextElementSibling;
        while (sib) { if (sib !== pane) { hidden.push([sib, sib.style.display]); sib.style.display = "none"; } sib = sib.nextElementSibling; }
        bar.after(pane);
      }
    }
    pane.style.display = "";
    history.replaceState(null, "", VIEWS[v].hash);
    render();
    // the site answers one request at a time (~0,6 s each), so don't reload on every open
    if (v === "calc") autoRefresh(); else autoRefreshDeadlines();
  }

  // Show what is saved right away; ask the site again only when needed:
  //  never loaded -> load; the current semester -> reload if older than 10 min;
  //  past semesters are final, so only the "Atnaujinti" button reloads them.
  function autoRefresh() {
    const sel = data.selected || data.defaultSem;
    const key = sel && semKey(sel);
    const cached = key && data.semLists?.[key];
    const isCurrent = !sel || !data.defaultSem || key === semKey(data.defaultSem);
    const at = key && data.semFetchedAt?.[key];
    const stale = !at || Date.now() - at > 10 * 60 * 1000;
    if (!cached || (isCurrent && stale)) { refreshAll().then(render); }
    render();
  }

  function hidePane() {
    if (!pane || pane.style.display === "none") return;
    pane.style.display = "none";
    hidden.forEach(([el, d]) => (el.style.display = d));
    hidden = [];
    for (const it of Object.values(ourItems)) {
      it.classList.remove("active", "vtp-active");
      (it.querySelector("a") || it).classList.remove("active");
    }
    if (Object.values(VIEWS).some((x) => x.hash === location.hash)) history.replaceState(null, "", location.pathname + location.search);
  }

  // ---------- rendering ----------
  function el(tag, attrs = {}, ...kids) {
    const n = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (k === "class") n.className = v;
      else if (k.startsWith("on")) n.addEventListener(k.slice(2), v);
      else if (v !== undefined && v !== null && v !== false) n.setAttribute(k, v);
    }
    kids.flat().forEach((k) => k !== null && k !== undefined && n.append(k.nodeType ? k : String(k)));
    return n;
  }

  // any grade below 5 is a fail and is shown in red
  const isBad = (v) => v !== null && v !== undefined && Number.isFinite(v) && v < 5;
  const gradeText = (v, digits = 2) => el("strong", { class: isBad(v) ? "vtp-bad" : "", title: isBad(v) ? "Neišlaikyta" : null }, fmt(v, digits));

  function gradeInput(value, onChange, placeholder = "?") {
    return el("input", {
      class: "vtp-input" + (isBad(value) ? " vtp-bad-input" : ""), title: isBad(value) ? "Neišlaikyta" : null, type: "text", inputmode: "decimal", placeholder,
      value: value ?? "",
      onchange: (e) => { onChange(parseNum(e.target.value)); save(); render(); }
    });
  }

  function render() {
    if (!pane || pane.style.display === "none") return;
    if (view === "deadlines") return renderDeadlines();
    const sel = data.selected || data.defaultSem;
    const list = sel && data.semLists && data.semLists[semKey(sel)];
    const codes = (list || Object.keys(data.subjects)).filter((c) => data.subjects[c]).sort((a, b) => (data.subjects[a].name || a).localeCompare(data.subjects[b].name || b, "lt"));
    const results = codes.map((c) => ({ code: c, ...computeSubject(c, data.subjects[c]) }));
    const avg = computeAverages(results);

    // replaceChildren() turns null into the text "null", so drop empty entries first
    closeDropdown();
    const body = el("div", { class: "vtp-body" + (listLoading ? " vtp-loading" : "") }, ...[
      el("div", { class: "vtp-summary" },
        el("div", { class: "vtp-stat" }, el("div", { class: "vtp-stat-label" }, "Semestro svertinis vidurkis"),
          el("div", { class: "vtp-stat-value" + (isBad(avg.sem) ? " vtp-bad" : "") }, fmt(avg.sem, 1)),
          el("div", { class: "vtp-stat-sub" }, `${avg.included} iš ${codes.length} dalykų, ${avg.cred} kreditų`)))
      ,
      lastError ? el("div", { class: "vtp-warn" }, lastError) : null,
      codes.length || listLoading ? null : el("div", { class: "vtp-empty" }, "Šiame semestre dalykų nerasta."),
      ...results.map((r) => renderSubject(r.code, data.subjects[r.code], r)),
      el("div", { class: "vtp-help" },
        "Pažymiai ir užduotys imami iš „Tarpiniai įvertinimai“, kreditai iš „Visa studijų programa“. ",
        data.refreshedAt ? `Atnaujinta ${new Date(data.refreshedAt).toLocaleString("lt-LT")}.` : ""),
      // the site's own loading overlay (white veil + spinning icon)
      listLoading ? el("div", { class: "tabs-overlay vtp-overlay" }, el("i", { class: "fa fa-refresh fa-spin" })) : null
    ].filter(Boolean));
    pane.replaceChildren(...updateBanner(), renderSettings(), body);
  }

  // ---------- "a newer version is on GitHub" (checked daily by background.js) ----------
  const UPDATE_KEY = "vtp:update";
  let update = null;
  chrome.storage.local.get(UPDATE_KEY).then((x) => { update = x[UPDATE_KEY] || null; softRender(); }).catch(() => {});
  chrome.storage.onChanged?.addListener((ch, area) => { if (area === "local" && ch[UPDATE_KEY]) { update = ch[UPDATE_KEY].newValue || null; softRender(); } });
  function updateBanner() {
    if (!update?.newer || data.updateDismissed === update.latest) return [];
    const current = chrome.runtime?.getManifest?.().version;
    if (update.latest === current) return [];
    return [el("div", { class: "vtp-update" },
      el("i", { class: "fa fa-arrow-circle-up" }),
      el("span", {}, `Yra nauja plėtinio versija ${update.latest} (dabar ${current}). `),
      el("a", { href: update.url, target: "_blank", rel: "noopener" }, "Kaip atnaujinti"),
      el("button", { class: "vtp-update-x", title: "Slėpti iki kitos versijos", onclick: () => { data.updateDismissed = update.latest; save(); render(); } }, "×"))];
  }

  // ---------- dropdown that looks like the site's own (select2, krajee theme) ----------
  let openDrop = null;
  function closeDropdown() {
    if (!openDrop) return;
    openDrop.menu.remove();
    openDrop.box.classList.remove("select2-container--open", "select2-container--below");
    document.removeEventListener("mousedown", openDrop.outside, true);
    document.removeEventListener("keydown", openDrop.key, true);
    openDrop = null;
  }
  // The site loads select2's styles only with its "Tarpiniai įvertinimai" tab. When our tab is
  // opened first (e.g. straight from #vtp) they are missing, so add the same stylesheets ourselves.
  const S2_CSS_DEFAULT = ["/assets/1ac002af/css/select2.min.css", "/assets/1ac002af/css/select2-addl.min.css", "/assets/1ac002af/css/select2-krajee.min.css"];
  function ensureSelect2Css() {
    const have = [...document.querySelectorAll('link[rel="stylesheet"]')].map((l) => l.getAttribute("href") || "").filter((h) => /select2/.test(h));
    if (have.some((h) => /select2-krajee/.test(h))) {
      const paths = have.map((h) => new URL(h, location.href).pathname);
      if (JSON.stringify(paths) !== JSON.stringify(data.s2css)) { data.s2css = paths; save(); }
      return;
    }
    if (document.getElementById("vtp-s2css-0")) return;
    (data.s2css?.length ? data.s2css : S2_CSS_DEFAULT).forEach((href, i) => {
      const l = document.createElement("link");
      l.rel = "stylesheet"; l.href = href; l.id = `vtp-s2css-${i}`;
      document.head.appendChild(l);
    });
  }

  function nativeSelect(options, value, onPick) {
    ensureSelect2Css();
    const current = options.find((o) => o.value === value) || options[0] || { label: "" };
    const box = el("span", { class: "select2 select2-container select2-container--krajee vtp-s2", dir: "ltr", style: "width: 100%;" },
      el("span", { class: "selection" },
        el("span", { class: "select2-selection select2-selection--single", role: "combobox", tabindex: "0" },
          el("span", { class: "select2-selection__rendered", title: current.label }, current.label),
          el("span", { class: "select2-selection__arrow", role: "presentation" }, el("b", { role: "presentation" })))));
    const open = () => {
      if (openDrop?.box === box) return closeDropdown();
      closeDropdown();
      const r = box.getBoundingClientRect();
      const menu = el("span", { class: "select2-container select2-container--krajee select2-container--open vtp-s2-menu",
        style: `position:absolute; top:${r.bottom + window.scrollY}px; left:${r.left + window.scrollX}px; z-index:1051;` },
        el("span", { class: "select2-dropdown select2-dropdown--below", dir: "ltr", style: `width:${r.width}px;` },
          el("span", { class: "select2-results" },
            el("ul", { class: "select2-results__options", role: "listbox" },
              ...options.map((o) => el("li", {
                class: "select2-results__option" + (o.value === value ? " select2-results__option--highlighted" : ""),
                role: "option", "aria-selected": String(o.value === value),
                onmouseenter: (e) => { menu.querySelectorAll(".select2-results__option--highlighted").forEach((n) => n.classList.remove("select2-results__option--highlighted")); e.currentTarget.classList.add("select2-results__option--highlighted"); },
                onmousedown: (e) => { e.preventDefault(); closeDropdown(); if (o.value !== value) onPick(o.value); }
              }, o.label))))));
      document.body.appendChild(menu);
      box.classList.add("select2-container--open", "select2-container--below");
      const outside = (e) => { if (!menu.contains(e.target) && !box.contains(e.target)) closeDropdown(); };
      const key = (e) => { if (e.key === "Escape") closeDropdown(); };
      document.addEventListener("mousedown", outside, true);
      document.addEventListener("keydown", key, true);
      openDrop = { box, menu, outside, key };
    };
    box.addEventListener("click", open);
    box.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); open(); } });
    return box;
  }

  // year + semester boxes, shared by both tabs (the choice is the same in both)
  function semesterPickers() {
    const cur = data.selected || data.defaultSem || {};
    const sems = data.semesters || [];
    const years = [...new Set(sems.map((x) => x.years))].sort().reverse();
    const choose = (years, sem) => {
      const opts = sems.filter((x) => x.years === years);
      if (!opts.some((x) => x.sem === sem)) sem = opts[opts.length - 1]?.sem;
      data.selected = { years, sem };
      save();
      if (view === "deadlines") { autoRefreshDeadlines(); render(); } else autoRefresh();
    };
    if (!years.length) return [];
    return [
      el("div", { class: "vtp-tb-sel" }, nativeSelect(years.map((y) => ({ value: y, label: y })), cur.years, (y) => choose(y, cur.sem))),
      el("div", { class: "vtp-tb-sel" }, nativeSelect(sems.filter((x) => x.years === cur.years).map((x) => ({ value: x.sem, label: x.name })), cur.sem, (v) => choose(cur.years, v)))
    ];
  }

  function renderSettings() {
    return el("div", { class: "vtp-toolbar" },
      ...semesterPickers(),
      el("button", { class: "vtp-btn", onclick: () => { const p = refreshAll({ force: true }); render(); p.then(render); } }, "Atnaujinti"),
      el("button", { class: "vtp-btn vtp-btn-ghost", onclick: () => {
        if (!confirm("Ištrinti visus įrašytus spėjimus?")) return;
        for (const s of Object.values(data.subjects)) { s.exam = null; s.remainderGrade = null; s.assessments = (s.assessments || []).filter((a) => !a.manual).map((a) => ({ ...a, predicted: null, parts: a.parts ? a.parts.map((p) => ({ ...p, predicted: null })) : a.parts })); }
        save(); render();
      } }, "Išvalyti spėjimus")
    );
  }

  // Official name (not editable) + the student's own description, opened with the pencil
  const openNotes = new Set();
  const rowKeys = new WeakMap(); // not stored, so it stays out of chrome.storage
  const keyOf = (item) => { if (!rowKeys.has(item)) rowKeys.set(item, uid()); return rowKeys.get(item); };
  function nameCell(item) {
    const showNote = item.note || openNotes.has(item);
    return el("div", { class: "vtp-name-cell" },
      el("span", {}, item.name),
      showNote ? el("textarea", {
        class: "vtp-note", rows: 1, placeholder: "Aprašymas, pvz., kokia tai užduotis",
        oninput: (e) => autoGrow(e.target),
        onchange: (e) => { item.note = e.target.value.trim(); save(); },
        // an empty description field closes again when you click elsewhere or press Esc
        onblur: (e) => { if (!e.target.value.trim()) { item.note = ""; openNotes.delete(item); save(); render(); } },
        onkeydown: (e) => { if (e.key === "Escape" && !e.target.value.trim()) e.target.blur(); }
      }, item.note || "") : null
    );
  }
  function autoGrow(t) { t.style.height = "auto"; t.style.height = t.scrollHeight + "px"; }
  function pencil(item) {
    return el("button", {
      class: "vtp-pencil" + (item.note ? " vtp-pencil-on" : ""), title: item.note ? "Redaguoti aprašymą" : "Pridėti aprašymą",
      onclick: () => {
        // pencil toggles an empty field closed again
        if (openNotes.has(item) && !item.note) { openNotes.delete(item); render(); return; }
        openNotes.add(item); render();
        const ta = [...pane.querySelectorAll("textarea.vtp-note")].find((t) => t.closest("tr") && t.closest("tr").dataset.key === keyOf(item));
        if (ta) { ta.focus(); autoGrow(ta); }
      }
    }, "✎");
  }

  // ---------- Moodle in the calculator ----------
  const openLinks = new Set();
  // a grade that only Moodle has is used instead of a prediction, marked "Moodle"
  function gradeOrMoodle(code, a, p, predicted, set) {
    const link = moodleLinkOf(code, a, p);
    const g = moodleGrade10(link?.work);
    if (g !== null) return el("span", { class: "vtp-mval" }, gradeText(g, Number.isInteger(g) ? 0 : 2), moodleBadge());
    return el("span", { class: "vtp-mval" }, gradeInput(predicted, set), link ? moodleState(moodleItemOf(link.work)) : null);
  }
  function moodleButtons(code, a, p) {
    if (!mo()?.works?.length || !subjectWorks(code).length) return [];
    const key = workKey(code, a, p);
    const link = moodleLinkOf(code, a, p);
    const btns = [el("button", {
      class: "vtp-link-btn" + (link ? " vtp-link-on" : "") + (openLinks.has(key) ? " vtp-fb-on" : ""),
      title: link ? `Susieta su Moodle: ${link.work.title}${link.manual ? "" : " (automatiškai)"}. Spausk, jei nori pakeisti.` : "Nesusieta su Moodle. Spausk, jei nori susieti.",
      onclick: () => { openLinks.has(key) ? openLinks.delete(key) : openLinks.add(key); render(); }
    }, el("i", { class: "fa fa-link" }))];
    if (link && hasText(link.work.feedback)) btns.unshift(feedbackButton(link.work));
    return btns;
  }
  function moodleExtraRows(code, a, p) {
    const key = workKey(code, a, p);
    const link = moodleLinkOf(code, a, p);
    const out = [];
    if (link && hasText(link.work.feedback) && openFeedback.has(link.work.cmid))
      out.push(el("tr", { class: "vtp-sub-row" }, el("td", { colspan: 5 }, feedbackBox(link.work))));
    if (openLinks.has(key) && mo()?.works) {
      const manual = data.moodleLinks?.[key];
      const auto = (() => { const keep = manual; if (data.moodleLinks) delete data.moodleLinks[key]; const l = moodleLinkOf(code, a, p); if (keep !== undefined) data.moodleLinks[key] = keep; return l; })();
      const opt = (value, label, selected) => el("option", { value, selected: selected || null }, label);
      const sel = el("select", { class: "vtp-select vtp-link-sel", onchange: (e) => {
        data.moodleLinks = data.moodleLinks || {};
        const v = e.target.value;
        if (v === "auto") delete data.moodleLinks[key]; else data.moodleLinks[key] = v === "none" ? "none" : Number(v);
        openLinks.delete(key); save(); render();
      } },
        opt("auto", `Automatiškai${auto ? `: ${auto.work.title}` : " (nerasta)"}`, manual === undefined),
        opt("none", "Nesieti su Moodle", manual === "none"),
        ...subjectWorks(code).map((w) => opt(String(w.cmid), `${w.title}${w.grade !== null ? ` (${fmt(moodleGrade10(w), Number.isInteger(moodleGrade10(w)) ? 0 : 2)})` : ""}`, manual === w.cmid)));
      out.push(el("tr", { class: "vtp-sub-row" }, el("td", { colspan: 5 }, el("div", { class: "vtp-link-edit" }, el("span", {}, "Moodle darbas:"), sel))));
    }
    return out;
  }

  // "Ko reikia egzamine?": the lowest whole exam grade that gives each final grade (5..10).
  // final = round(kaupiamasis + egzaminas × GA%), .5 goes up; an exam below 5 fails the subject.
  function examNeed(s, r, target) {
    const base = Math.min(10, r.kaup + (s.bonus || 0));
    const e = (target - 0.5 - base) / ((s.ga || 0) / 100);
    const need = Math.max(5, Math.ceil(e - 1e-9));
    return need > 10 ? null : need;
  }
  function examNeedRow(s, r) {
    const others = r.missing.filter((m) => m !== "egzaminas");
    const cells = [5, 6, 7, 8, 9, 10].map((t) => {
      const n = examNeed(s, r, t);
      return el("button", {
        class: "vtp-need" + (n === null ? " vtp-need-no" : "") + (n !== null && (s.exam ?? null) === n ? " vtp-need-on" : ""), type: "button",
        title: n === null ? `Galutinio ${t} gauti nebeįmanoma` : `Galutiniam ${t} reikia egzamino ${n}. Spausk, kad įrašytum.`,
        disabled: n === null || null,
        onclick: () => { s.exam = n; save(); render(); }
      }, el("span", { class: "vtp-need-t" }, String(t)), el("span", { class: "vtp-need-e" }, n === null ? "✕" : String(n)));
    });
    return el("tr", { class: "vtp-sub-row vtp-need-row" }, el("td", { colspan: 5 },
      el("div", { class: "vtp-need-wrap" },
        el("span", { class: "vtp-need-label" }, "Ko reikia egzamine?", el("small", {}, " (norimas galutinis → kiek reikia egzamine)")),
        ...cells),
      others.length ? el("div", { class: "vtp-need-hint" }, `Skaičiuota be: ${others.join(", ")}. Įrašius ir juos (ar spėjimus), skaičiai pasikeis.`) : null));
  }

  function renderSubject(code, s, r) {
    const hasParts = (a) => !!(a.parts && a.parts.length);
    const rows = (s.assessments || []).flatMap((a) => [el("tr", { class: a.actual !== null && a.actual !== undefined ? "" : "vtp-pred-row", "data-key": keyOf(a) },
      el("td", {}, a.manual
        ? el("input", { class: "vtp-input vtp-input-wide", value: a.name, onchange: (e) => { a.name = e.target.value; save(); } })
        : nameCell(a)),
      el("td", {}, a.manual
        ? el("input", { class: "vtp-input", value: a.weight ?? "", onchange: (e) => { a.weight = parseNum(e.target.value); save(); render(); } })
        : `${fmt(a.weight, 0)}%`),
      el("td", {}, a.actual !== null && a.actual !== undefined
        ? gradeText(a.actual)
        : a.parts && a.parts.length
          ? el("span", { class: "vtp-avg" + (isBad(assessmentGrade(a, code)) ? " vtp-bad" : ""), title: "Darbų vidurkis" }, fmt(assessmentGrade(a, code), 2), el("small", {}, " vid."))
          : gradeOrMoodle(code, a, null, a.predicted, (v) => (a.predicted = v))),
      el("td", {}, (() => { const g = assessmentGrade(a, code); return g === null || g === undefined ? "—" : fmt((g * (a.weight || 0)) / 100, 2); })()),
      el("td", { class: "vtp-actions" }, a.manual
        ? el("button", { class: "vtp-x", title: "Pašalinti", onclick: () => { s.assessments = s.assessments.filter((x) => x !== a); save(); render(); } }, "×")
        : hasParts(a) ? "" : el("div", { class: "vtp-acts" }, ...moodleButtons(code, a, null), pencil(a)))
    ),
    ...(a.manual || hasParts(a) ? [] : moodleExtraRows(code, a, null)),
    // sub-rows for the individual works (only while the site has no grade for the whole assessment)
    ...(a.parts || []).map((p) => el("tr", { class: "vtp-part-row" + (p.actual === null || p.actual === undefined ? " vtp-pred-row" : ""), "data-key": keyOf(p) },
      el("td", {}, el("div", { class: "vtp-part-name" }, el("span", { class: "vtp-arrow" }, "↳"), nameCell(p))),
      el("td", {}, `${fmt((a.weight || 0) / a.parts.length, 1)}%`),
      el("td", {}, p.actual !== null && p.actual !== undefined ? gradeText(p.actual, Number.isInteger(p.actual) ? 0 : 2) : gradeOrMoodle(code, a, p, p.predicted, (v) => (p.predicted = v))),
      el("td", {}, ""),
      el("td", { class: "vtp-actions" }, el("div", { class: "vtp-acts" }, ...moodleButtons(code, a, p), pencil(p)))
    )).flatMap((row, i) => [row, ...moodleExtraRows(code, a, a.parts[i])])]);

    if (r.remWeight > 0.001) {
      rows.push(el("tr", { class: "vtp-pred-row" },
        el("td", {}, (s.assessments || []).length ? "Likusi TA dalis (nenuskaitytos užduotys)" : "TA dalis (užduotys dar nenuskaitytos)"),
        el("td", {}, `${fmt(r.remWeight, 0)}%`),
        el("td", {}, gradeInput(s.remainderGrade, (v) => (s.remainderGrade = v))),
        el("td", {}, s.remainderGrade === null || s.remainderGrade === undefined ? "—" : fmt((s.remainderGrade * r.remWeight) / 100, 2)),
        el("td", {}, "")
      ));
    }
    if (s.ga > 0) {
      rows.push(el("tr", { class: "vtp-exam-row" + (s.examActual !== null && s.examActual !== undefined ? " vtp-exam-done" : " vtp-pred-row") },
        el("td", {}, "Egzaminas (GA)"),
        el("td", {}, `${fmt(s.ga, 0)}%`),
        el("td", {}, s.examActual !== null && s.examActual !== undefined ? gradeText(s.examActual) : gradeInput(s.exam, (v) => (s.exam = v))),
        el("td", {}, (() => { const e = s.examActual ?? s.exam; return e === null || e === undefined ? "—" : fmt((e * s.ga) / 100, 2); })()),
        el("td", {}, "")
      ));
    }

    if (s.ga > 0 && (s.examActual === null || s.examActual === undefined)) rows.push(examNeedRow(s, r));

    const weightWarn = r.usedWeight > (s.ta || 0) + 0.01
      ? el("div", { class: "vtp-warn" }, `Užduočių svoriai (${fmt(r.usedWeight, 0)}%) viršija TA dalį (${fmt(s.ta, 0)}%).`) : null;

    return el("div", { class: "vtp-card" },
      el("div", { class: "vtp-card-head" },
        el("div", {}, el("div", { class: "vtp-card-title" }, s.name || code,
            loadingCodes.has(code) ? el("i", { class: "fa fa-refresh fa-spin vtp-card-spin", title: "Kraunama" }) : null),
          el("div", { class: "vtp-card-meta" }, `TA/GA ${fmt(s.ta, 0)}/${fmt(s.ga, 0)}`,
            s.kaup !== null && s.kaup !== undefined ? ` · svetainės kaupiamasis balas ${fmt(s.kaup, 2)}` : "",
            ` · ${r.credits ?? "?"} kr.`)),
        el("div", { class: "vtp-final" },
          el("div", { class: "vtp-final-label" }, "Galutinis"),
          el("div", { class: "vtp-final-value" + (r.final !== null && r.final < 5 ? " vtp-bad" : "") }, r.final === null ? "—" : fmt(r.final, 0)),
          el("div", { class: "vtp-final-raw" }, r.raw === null ? `trūksta: ${r.missing.join(", ")}` : `nesuapvalintas ${fmt(r.raw, 2)}`))
      ),
      el("table", { class: "vtp-table" },
        el("thead", {}, el("tr", {}, el("th", {}, "Užduotis"), el("th", {}, "Dalis"), el("th", {}, "Pažymys"), el("th", {}, "Kaupiamasis"), el("th", {}, ""))),
        el("tbody", {}, rows)),
      weightWarn,
      r.failNote ? el("div", { class: "vtp-warn" }, r.failNote) : null,
      el("button", { class: "vtp-btn vtp-btn-ghost vtp-btn-small", onclick: () => {
        s.assessments = s.assessments || [];
        s.assessments.push({ id: uid(), name: "Nauja užduotis", weight: null, actual: null, predicted: null, manual: true });
        save(); render();
      } }, "+ Pridėti užduotį ranka")
    );
  }

  // =====================================================================
  // ---------- deadlines timeline + calendar export ----------
  // Site sources (checked on the live site):
  //   /thissemester/site/tab-timetable?MOD_ID=…  -> "Atsiskaitymai, darbai, egzaminai" (exam date + time)
  //   /timetable/site/my-timetable               -> this semester's lectures, one table per weekday,
  //                                                 semester range in h3 "2026.09.01 - 2026.12.20"
  //   page header "2026-12-15 - 2 savaitė"       -> which week is "1" and which is "2"
  // Other works (labs, homework) have no due dates on the site, so the student can add their own.
  // =====================================================================
  const WEEKDAYS = ["Pirmadienis", "Antradienis", "Trečiadienis", "Ketvirtadienis", "Penktadienis", "Šeštadienis", "Sekmadienis"];
  const MONTHS_GEN = ["sausio", "vasario", "kovo", "balandžio", "gegužės", "birželio", "liepos", "rugpjūčio", "rugsėjo", "spalio", "lapkričio", "gruodžio"];
  let dlLoading = false;
  let showAddForm = false;
  // Moodle deadlines, read by the background worker (background.js) into storage
  const MOODLE_KEY = "vtp:moodle";
  let moodle = null;
  let moodleLoading = false;
  // Moodle empties its course list every school year, so a semester's tasks and grades can be read
  // only while it lasts. Each sync is also kept per semester, to show it when that semester is over.
  const ARCHIVE_KEY = "vtp:moodleArchive";
  let moodleArchive = {};
  async function loadMoodleCache() {
    const got = await chrome.storage.local.get([MOODLE_KEY, ARCHIVE_KEY]);
    moodle = got[MOODLE_KEY] || null;
    moodleArchive = got[ARCHIVE_KEY] || {};
    archiveMoodle();
  }
  function archiveMoodle() {
    if (!moodle || moodle.status !== "ok" || !moodle.items || !data.defaultSem) return;
    const key = semKey(data.defaultSem);
    if (moodleArchive[key]?.fetchedAt === moodle.fetchedAt) return;
    moodleArchive[key] = { items: moodle.items, works: moodle.works || [], fetchedAt: moodle.fetchedAt };
    chrome.storage.local.set({ [ARCHIVE_KEY]: moodleArchive });
  }
  chrome.storage.onChanged?.addListener((ch, area) => {
    if (area === "local" && ch[MOODLE_KEY]) { moodle = ch[MOODLE_KEY].newValue || null; archiveMoodle(); if (view === "deadlines") softRender(); }
  });
  const selSem = () => data.selected || data.defaultSem || null;
  const isCurrentSel = () => { const s = selSem(); return !s || !data.defaultSem || semKey(s) === semKey(data.defaultSem); };
  // Moodle data of the chosen semester: live for the current one, the kept copy for a past one
  const mo = () => isCurrentSel() ? moodle : (moodleArchive[semKey(selSem())] || null);
  // first and last day of a semester: autumn = Sep..Jan (exams in January), spring = Feb..Aug
  function semRange(s) {
    const [y1, y2] = String(s.years).split("-").map(Number);
    return String(s.sem) === "1" ? [`${y1}-09-01`, `${y2}-01-31`] : [`${y2}-02-01`, `${y2}-08-31`];
  }
  function syncMoodle(force) {
    if (moodleLoading) return;
    // data saved by an older version has no grades/links yet ("works"): refresh it right away
    if (!force && moodle?.status === "ok" && moodle.works && Date.now() - (moodle.fetchedAt || 0) < 30 * 60 * 1000) return;
    moodleLoading = true; if (view === "deadlines") softRender();
    const done = (res) => { moodleLoading = false; if (res) { moodle = res; archiveMoodle(); } if (view === "deadlines") softRender(); };
    try { chrome.runtime.sendMessage({ type: "moodle-sync", notify: false }, (res) => { void chrome.runtime.lastError; done(res); }); }
    catch (e) { done(null); }
  }
  // Moodle course -> the portal's subject name (course short name holds the subject code, e.g. "ABCDB12345, …")
  function moodleSubject(it) {
    const subs = currentSemSubjects();
    if (it.code) { const s = data.subjects[it.code]; if (s) return s.name; }
    const clean = String(it.course || "").replace(/\s*\([^()]*\)\s*/g, " ").replace(/\b20\d\dR?\b/g, "").replace(/\s+/g, " ").trim();
    const hit = subs.find((s) => upper(s.name).startsWith(upper(clean)) || upper(clean).startsWith(upper(s.name.replace(/\s*\([^()]*\)\s*$/, ""))));
    return hit ? hit.name : clean;
  }
  function moodleCode(it) {
    if (it.code && data.subjects[it.code]) return it.code;
    const name = moodleSubject(it);
    const s = Object.values(data.subjects).find((x) => x.name === name);
    return s ? subjectCode(s.name) : it.code || "";
  }

  // ---------- Moodle works <-> the site's works ----------
  // GUESS: names say what kind of work it is and its number ("2LAB UŽDUOTIS" = "Laboratoriniai darbai Nr. 2").
  // Wrong or missing links can be fixed by hand (stored in data.moodleLinks).
  const ORDINALS = [["pirm", 1], ["antr", 2], ["treč", 3], ["trec", 3], ["ketvirt", 4], ["penkt", 5], ["šešt", 6], ["sest", 6], ["septint", 7], ["aštunt", 8], ["devint", 9], ["dešimt", 10]];
  function workKind(t) {
    const x = String(t || "").toLocaleLowerCase("lt-LT");
    if (/egzamin/.test(x)) return "egz";
    if (/kursin/.test(x)) return "kursinis";
    if (/koliokv/.test(x)) return "koliokviumas";
    if (/kontrolin/.test(x)) return "kontrolinis";
    if (/lab/.test(x)) return "lab";
    if (/(^|[^a-ząčęėįšųūž])n\.?\s?d([^a-ząčęėįšųūž]|$)|nam[uų]\s+darb/.test(x)) return "nd";
    return null;
  }
  function workNum(t) {
    const x = String(t || "").toLocaleLowerCase("lt-LT");
    const m = x.match(/nr\.?\s*(\d{1,2})(?!\d)/) || x.match(/(?:^|[^\d])(\d{1,2})\s*-?\s*(?:lab|nd)(?![a-ząčęėįšųūž])/) || x.match(/(?:^|[^a-z])(?:lab|nd)\s*\.?\s*(\d{1,2})(?!\d)/);
    if (m) return Number(m[1]);
    for (const [w, n] of ORDINALS) if (new RegExp(`(^|\\s)${w}[a-ząčęėįšųūž]*\\s`).test(x + " ")) return n;
    return null;
  }
  const workKey = (code, a, p) => `${code}|${a.name}|${p ? p.name : ""}`;
  const moodleBase = (t) => String(t || "").replace(/\s*\([^()]*\)\s*$/, "").trim().toLocaleLowerCase("lt-LT");
  function subjectWorks(code) {
    return (mo()?.works || []).filter((w) => w.cmid && (w.module === "assign" || w.module === "quiz") && moodleCode(w) === code);
  }
  function moodleLinkOf(code, a, p) {
    if (!mo()?.works || !code) return null;
    const key = workKey(code, a, p);
    const manual = data.moodleLinks?.[key];
    if (manual === "none") return null;
    const works = subjectWorks(code);
    if (manual) {
      // a task without a grade line in Moodle is linked through its calendar entry
      const it = (mo().items || []).find((x) => x.cmid === manual) || (mo().others || []).find((x) => x.cmid === manual);
      const w = (mo().works || []).find((x) => x.cmid === manual) || (it && { cmid: it.cmid, module: it.module, title: it.title, grade: null, max: null, feedback: "", course: it.course, code: it.code });
      return w ? { work: w, manual: true } : null;
    }
    // a multi-part assessment ("Laboratoriniai darbai 5/5") is linked through its works, never as a whole
    if (!p && Number((String(a.done || "").match(/\/\s*(\d+)/) || [])[1] || 1) > 1) return null;
    const name = p ? p.name : a.name;
    const kind = workKind(name);
    if (!kind || kind === "egz") return null;
    const num = workNum(name) ?? (p ? null : 1);
    const sameKind = works.filter((w) => workKind(w.title) === kind);
    const cands = sameKind.filter((w) => (workNum(w.title) ?? (sameKind.length === 1 ? 1 : null)) === num);
    if (!cands.length) return null;
    // the same task listed for several groups counts once; anything else is ambiguous
    if (new Set(cands.map((w) => moodleBase(w.title))).size > 1) return null;
    const best = cands.find((w) => w.grade !== null) || cands.find((w) => moodleItemOf(w)?.done) || cands.find((w) => moodleItemOf(w)) || cands[0];
    return { work: best, manual: false };
  }
  // a task linked by hand may be another group's copy (kept aside by background.js)
  const moodleItemOf = (w) => w && ((mo()?.items || []).find((it) => it.cmid === w.cmid) || (manualCmids().has(w.cmid) && (mo()?.others || []).find((it) => it.cmid === w.cmid))) || null;
  const manualCmids = () => new Set(Object.values(data.moodleLinks || {}).filter((v) => typeof v === "number"));
  function moodleGrade10(w) {
    if (!w || w.grade === null || w.grade === undefined) return null;
    const max = w.max || 10;
    return Math.round((w.grade / max) * 10 * 100) / 100;
  }
  function moodleGradeOf(code, a, p) { return moodleGrade10(moodleLinkOf(code, a, p)?.work); }
  const hasText = (t) => String(t || "").replace(/\u00a0/g, " ").trim().length > 0;
  // "vėluoja 3 d. 4 val." from a due time (epoch s)
  function lateBy(sec) {
    const ms = Date.now() - sec * 1000;
    const d = Math.floor(ms / 86400000), h = Math.floor((ms % 86400000) / 3600000);
    return d ? `${d} d.${h ? ` ${h} val.` : ""}` : h ? `${h} val.` : `${Math.max(1, Math.floor(ms / 60000))} min.`;
  }
  function moodleState(it) {
    if (!it || it.module !== "assign" || !it.action) return null;
    if (it.done) return it.late ? el("span", { class: "vtp-pill vtp-pill-late", title: "Moodle: pateikta po termino" }, `pateikta ${it.late} pavėluotai`) : el("span", { class: "vtp-pill vtp-pill-ok" }, el("i", { class: "fa fa-check" }), " pateikta");
    if (it.noDue) return el("span", { class: "vtp-pill vtp-pill-none", title: "Dėstytojas termino nenustatė" }, "nepateikta");
    if (it.time * 1000 < Date.now()) return el("span", { class: "vtp-pill vtp-pill-bad" }, `vėluoja ${lateBy(it.time)}`);
    return null;
  }

  const pad = (n) => String(n).padStart(2, "0");
  const ymd = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  const parseYmd = (s) => { const m = String(s || "").match(/(\d{4})[-.](\d{2})[-.](\d{2})/); return m ? new Date(+m[1], +m[2] - 1, +m[3]) : null; };
  const startOfDay = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate());
  const daysBetween = (a, b) => Math.round((startOfDay(b) - startOfDay(a)) / 86400000);

  // "2026-12-15 - 2 savaitė" in the site's header tells us the week parity
  function readWeekAnchor() {
    const m = norm(document.body.textContent).match(/(\d{4}-\d{2}-\d{2})\s*-\s*(\d)\s*savaitė/);
    if (m) { data.weekAnchor = { date: m[1], week: Number(m[2]) }; save(); }
    return data.weekAnchor || null;
  }
  // week number (1 or 2) of any date, from the anchor
  function weekOf(date) {
    const a = data.weekAnchor;
    if (!a) return null;
    const monday = (d) => { const x = startOfDay(d); x.setDate(x.getDate() - ((x.getDay() + 6) % 7)); return x; };
    const diff = Math.round((monday(date) - monday(parseYmd(a.date))) / (7 * 86400000));
    return (((a.week - 1 + diff) % 2) + 2) % 2 + 1;
  }

  function currentSemSubjects() {
    const key = selSem() && semKey(selSem());
    const codes = (key && data.semLists?.[key]) || (key ? [] : Object.keys(data.subjects));
    return codes.map((c) => data.subjects[c]).filter((s) => s && s.modId);
  }

  // a subject whose multi-part works (each lab separately, with its date) are not loaded yet
  const needsParts = (s) => !(s.assessments || []).length || (s.assessments || []).some((a) => !a.manual &&
    Number((String(a.done || "").match(/\/\s*(\d+)/) || [])[1] || 1) > 1 && (!a.parts || a.parts.some((p) => p.date === undefined)));

  // the student's group ("ABCf-24/2") is pre-selected in the site's timetable search form; Moodle lists
  // some tasks once per group, and the background worker keeps only this group's copy
  const GROUP_KEY = "vtp:group";
  async function readMyGroup() {
    try {
      const got = (await chrome.storage.local.get(GROUP_KEY))[GROUP_KEY];
      if (got?.group && Date.now() - got.at < 7 * 86400000) return;
      const html = await (await fetch("/timetable/site/search-form", { credentials: "include" })).text();
      const doc = new DOMParser().parseFromString(html, "text/html");
      const group = norm(doc.querySelector("#timetable-gr_kodas option[selected]")?.textContent || "");
      if (!group) return;
      await chrome.storage.local.set({ [GROUP_KEY]: { group, at: Date.now() } });
      if (group !== got?.group) syncMoodle(true);
    } catch (e) { /* the earliest copy is kept then */ }
  }

  async function loadDeadlines() {
    if (dlLoading) return;
    readMyGroup();
    dlLoading = true; render();
    const cur = isCurrentSel();
    const key = selSem() && semKey(selSem());
    try {
      readWeekAnchor();
      // a past semester: its subjects and their works come the same way as in the calculator
      if (!cur && !data.semLists?.[key]) await refreshAll();
      // need this semester's subjects (with their ids) first
      if (cur && !currentSemSubjects().length) {
        const medDoc = await getHtml("/results/site/mediate-results");
        readSemesters(medDoc);
        const subjects = parseSubjects(medDoc);
        data.semLists = data.semLists || {};
        if (data.defaultSem) data.semLists[semKey(data.defaultSem)] = subjects.map((x) => x.code);
        for (const subj of subjects) data.subjects[subj.code] = Object.assign(data.subjects[subj.code] || { assessments: [], exam: null, remainderGrade: null }, subj);
      }
      // works of multi-part assessments (each lab separately, with its date) are needed for the timeline
      await Promise.all(currentSemSubjects().filter(needsParts).map(async (s) => {
        try { mergeAssessments(s, await fetchAssessments(s)); } catch (e) { /* keep what we had */ }
      }));
      // exam dates are on the site only for the current semester
      if (!cur) { save(); return; }
      const exams = [];
      await Promise.all(currentSemSubjects().map(async (s) => {
        try {
          const doc = await getHtml(`/thissemester/site/tab-timetable?MOD_ID=${encodeURIComponent(s.modId)}`);
          const t = readTables(doc).find((x) => col(x.headers, /^LAIKAS/) >= 0 && col(x.headers, /^PAVADINIMAS/) >= 0 && col(x.headers, /^ĮVERTINIMAS/) >= 0);
          if (!t) return;
          const iWhen = col(t.headers, /^LAIKAS/), iName = col(t.headers, /^PAVADINIMAS/), iGrade = col(t.headers, /^ĮVERTINIMAS/), iInfo = col(t.headers, /^INFORMACIJA/);
          for (const r of t.rows) {
            if (!parseYmd(r[iWhen])) continue;
            exams.push({ code: s.code, subject: s.name, title: r[iName], when: r[iWhen], grade: parseNum(r[iGrade]), info: iInfo >= 0 && r[iInfo] !== "-" ? r[iInfo] : "" });
          }
        } catch (e) { /* skip this subject */ }
      }));
      data.deadlines = { exams, fetchedAt: Date.now() };
      save();
    } catch (e) {
      lastError = "Nepavyko užkrauti atsiskaitymų iš svetainės.";
    } finally {
      dlLoading = false;
      softRender();
    }
  }

  function autoRefreshDeadlines() {
    if (!isCurrentSel()) {
      // past semesters are final: load once, then only with "Atnaujinti"
      if (!data.semLists?.[semKey(selSem())] || currentSemSubjects().some(needsParts)) loadDeadlines();
      return;
    }
    const at = data.deadlines?.fetchedAt;
    if (!at || Date.now() - at > 30 * 60 * 1000 || currentSemSubjects().some(needsParts)) loadDeadlines();
    syncMoodle(false);
  }

  // Everything with a date, as one list: site exams, works the site already graded, the student's own
  function timelineItems() {
    const items = [];
    const officialGrades = new Map(); // Moodle cmid -> the site's grade of the same work
    const linkedNames = new Map();    // Moodle cmid -> name of the same work on the site
    const linkedKeys = new Map();     // Moodle cmid -> the site's work key (for the editor)
    const officialDates = new Map();  // Moodle cmid -> date the site's grade was written
    for (const x of isCurrentSel() ? data.deadlines?.exams || [] : []) {
      const [d, tm] = x.when.split(/\s+/);
      items.push({ kind: "exam", date: d, time: tm && tm !== "00:00" ? tm : "", subject: x.subject, title: x.title, grade: x.grade, info: x.info });
    }
    for (const s of currentSemSubjects()) {
      for (const a of s.assessments || []) {
        const list = a.parts && a.parts.length ? a.parts.map((p) => ({ ...p, parentName: a.name })) : [a];
        for (const w of list) {
          const d = parseYmd(w.date);
          const graded = w.actual !== null && w.actual !== undefined;
          const link = moodleLinkOf(s.code || subjectCode(s.name), a, w === a ? null : a.parts.find((x) => x.name === w.name));
          if (link) { linkedNames.set(link.work.cmid, w.name); linkedKeys.set(link.work.cmid, workKey(s.code || subjectCode(s.name), a, w === a ? null : w)); }
          if (link && graded && moodleItemOf(link.work)) { officialGrades.set(link.work.cmid, w.actual); if (d) officialDates.set(link.work.cmid, ymd(d)); continue; }
          if (!graded && isCurrentSel() && !a.manual && !(link && moodleItemOf(link.work))) {
            // a work the site lists but nobody gave a deadline for (exams have their own date)
            const multi = w === a && Number((String(a.done || "").match(/\/\s*(\d+)/) || [])[1] || 1) > 1 && !(a.parts && a.parts.length);
            if (!multi && workKind(w.name) !== "egz") {
              const code = s.code || subjectCode(s.name);
              const key = workKey(code, a, w === a ? null : w);
              const own = data.dueOverrides?.[`p:${key}`];
              items.push({ kind: "pending", date: own?.date || "", time: own?.time || "", subject: s.name, title: w.name, grade: null, ownDue: !!own,
                portal: { code, key } });
            }
            continue;
          }
          if (!d || !graded) continue;
          items.push({ kind: "graded", date: ymd(d), time: "", subject: s.name, title: w.name, grade: w.actual,
            portal: { code: s.code || subjectCode(s.name), key: workKey(s.code || subjectCode(s.name), a, w === a ? null : w) } });
        }
      }
    }
    const md0 = mo();
    const md = md0 && { ...md0, items: [...(md0.items || []), ...(md0.others || []).filter((m) => manualCmids().has(m.cmid))] };
    if (md?.items) {
      const hm = (d) => `${pad(d.getHours())}:${pad(d.getMinutes())}`;
      for (const m0 of md.items) {
        // Moodle-only tasks the student removed from the list (kept hidden across syncs)
        const hid = isHiddenMoodle(m0);
        if (hid && !showHidden) continue;
        // a deadline the student set themselves wins over Moodle's (or fills in a missing one)
        const own = data.dueOverrides?.[`m:${m0.cmid || m0.id}`];
        const m = own ? { ...m0, noDue: false, time: Math.floor(new Date(`${own.date}T${own.time || "23:59"}`) / 1000) } : m0;
        const d = new Date(m.time * 1000);
        const subject = moodleSubject(m);
        // a Moodle exam quiz on the same day as the site's exam is the same exam
        if (m.module === "quiz" && /egzamin/i.test(m.title) && items.some((x) => x.kind === "exam" && x.date === ymd(d) && x.subject === subject)) continue;
        const st = m.start ? new Date(m.start * 1000) : null;
        items.push({ kind: "moodle", module: m.module, date: ymd(d), time: m.noDue ? "" : st && ymd(st) === ymd(d) ? `${hm(st)}–${hm(d)}` : hm(d),
          startHm: st && ymd(st) === ymd(d) ? hm(st) : "", endHm: hm(d), subject, title: m.title, url: m.url, done: m.done, action: m.action,
          src: m, work: (md.works || []).find((w) => w.cmid === m.cmid) || null });
        const last = items[items.length - 1];
        if (linkedNames.has(m.cmid)) { last.linked = linkedNames.get(m.cmid); last.linkKey = linkedKeys.get(m.cmid); }
        if (officialGrades.has(m.cmid)) last.grade = officialGrades.get(m.cmid);
        else if (moodleGrade10(last.work) !== null) { last.grade = moodleGrade10(last.work); last.fromMoodle = true; }
        if (own) { last.ownDue = true; if (!own.time) { last.time = ""; } }
        if (hid) last.hidden = true;
        if (m.noDue) {
          // no deadline: placed on the day the grade was written (site first, then Moodle), else "Be termino"
          const gd = officialDates.get(m.cmid) || (m.gradedAt && last.grade !== null && last.grade !== undefined ? ymd(new Date(m.gradedAt * 1000)) : "");
          last.date = gd; last.time = ""; last.byGrade = !!gd;
        }
      }
    }
    const sel = selSem();
    const [from, to] = sel ? semRange(sel) : ["", "9999"];
    // the student's own entries: by the semester they were added in, or (older ones) by date
    const mine = (c) => !sel ? true : c.sem ? c.sem === semKey(sel) : (c.date >= from && c.date <= to) || (isCurrentSel() && c.date > to);
    for (const c of (data.custom || []).filter(mine)) items.push({ kind: "custom", ref: c, date: c.date, time: c.time || "", subject: c.subject || "", title: c.title, done: !!c.done });
    // newest on top, oldest at the bottom
    return items.sort((a, b) => (b.date + (b.time || "99:99")).localeCompare(a.date + (a.time || "99:99")));
  }

  function whenLabel(dateStr) {
    const d = parseYmd(dateStr);
    const n = daysBetween(new Date(), d);
    const wd = WEEKDAYS[(d.getDay() + 6) % 7].toLocaleLowerCase("lt-LT");
    const head = `${MONTHS_GEN[d.getMonth()].replace(/^./, (c) => c.toUpperCase())} ${d.getDate()} d., ${wd}`;
    const rel = n === 0 ? "šiandien" : n === 1 ? "rytoj" : n > 1 ? `po ${n} d.` : `prieš ${-n} d.`;
    return { head, rel, n };
  }

  // ---------- hidden Moodle-only tasks ----------
  let showHidden = false;
  const hiddenKey = (m) => `${m.cmid || m.id}`;
  const isHiddenMoodle = (m) => (data.hiddenMoodle || []).includes(hiddenKey(m));
  function setHiddenMoodle(m, on) {
    const set = new Set(data.hiddenMoodle || []);
    on ? set.add(hiddenKey(m)) : set.delete(hiddenKey(m));
    data.hiddenMoodle = [...set];
  }

  // ---------- filters (kept in data.tlFilter) ----------
  const FILTER_DEFAULT = { subject: "", status: "", type: "", source: "", range: "", grade: "", q: "" };
  const flt = () => ({ ...FILTER_DEFAULT, ...(data.tlFilter || {}) });
  let showFilters = false; // the filter panel opens with the "Filtras" button
  const activeFilterCount = () => Object.entries(flt()).filter(([k, v]) => v && FILTER_DEFAULT[k] !== v).length;
  const filterActive = () => Object.entries(flt()).some(([k, v]) => v && FILTER_DEFAULT[k] !== v);
  function typeOf(it) {
    if (it.kind === "exam") return "egz";
    if (it.kind === "moodle" && it.module === "quiz") return /egzamin/i.test(it.title) ? "egz" : "test";
    const k = workKind(it.linked || it.title) || workKind(it.title);
    return k === "koliokviumas" || k === "kontrolinis" ? "test" : k || "other";
  }
  // submitted / done, from whatever the card knows
  function doneOf(it) {
    const st = itemState(it);
    if (st === "ok" || st === "late") return true;
    if (it.kind === "graded" || it.kind === "exam") return it.grade !== null && it.grade !== undefined;
    return false;
  }
  const isTask = (it) => it.kind === "custom" || it.kind === "pending" || (it.kind === "moodle" && it.module === "assign" && it.action);
  function passesFilter(it) {
    const f = flt();
    if (f.subject && plainSubject(it.subject) !== f.subject) return false;
    if (f.status) {
      const st = itemState(it);
      if (f.status === "todo" && !(isTask(it) && !doneOf(it))) return false;
      if (f.status === "missing" && st !== "missing") return false;
      if (f.status === "done" && !doneOf(it)) return false;
      if (f.status === "late" && st !== "late") return false;
    }
    if (f.type && typeOf(it) !== f.type) return false;
    if (f.source) {
      const src = it.kind === "moodle" ? "moodle" : it.kind === "custom" ? "mine" : "site";
      if (f.source !== src) return false;
    }
    if (f.range) {
      if (!it.date) return false;
      const n = daysBetween(new Date(), parseYmd(it.date));
      const dow = (new Date().getDay() + 6) % 7; // 0 = Monday
      if (f.range === "week" && (n < -dow || n > 6 - dow)) return false;
      if (f.range === "2w" && (n < 0 || n > 14)) return false;
      if (f.range === "future" && n < 0) return false;
      if (f.range === "past" && n >= 0) return false;
    }
    if (f.grade) {
      const has = it.grade !== null && it.grade !== undefined;
      if (f.grade === "with" && !has) return false;
      if (f.grade === "without" && has) return false;
      if (f.grade === "failed" && !(has && isBad(it.grade))) return false;
    }
    if (f.q) {
      const norm_ = (t) => upper(t).replace(/\s+/g, " ").trim();
      const hay = norm_([it.title, it.linked, plainSubject(it.subject), getNote(it)].filter(Boolean).join(" | "));
      if (!hay.includes(norm_(f.q))) return false;
    }
    return true;
  }
  const QUICK = [
    ["Visi", {}],
    ["Nepateikti", { status: "todo" }],
    ["Ši savaitė", { range: "week" }],
    ["Egzaminai", { type: "egz" }]
  ];
  function setFilter(patch) { data.tlFilter = { ...flt(), ...patch }; save(); render(); }
  let searchTimer = null;
  function filterBar(everything, shown) {
    const f = flt();
    const same = (preset) => Object.keys(FILTER_DEFAULT).every((k) => (preset[k] || "") === (f[k] || ""));
    const subjects = [...new Set(everything.map((it) => plainSubject(it.subject)).filter(Boolean))].sort((a, b) => a.localeCompare(b, "lt"));
    const sel = (key, allLabel, opts) => el("div", { class: "vtp-flt-sel" + (f[key] ? " vtp-flt-on" : "") },
      nativeSelect([{ value: "", label: allLabel }, ...opts.map(([value, label]) => ({ value, label }))], f[key], (v) => setFilter({ [key]: v })));
    const search = el("input", { class: "vtp-flt-search", type: "search", placeholder: "Ieškoti pagal pavadinimą", value: f.q,
      oninput: (e) => {
        const v = e.target.value;
        clearTimeout(searchTimer);
        searchTimer = setTimeout(() => {
          data.tlFilter = { ...flt(), q: v }; save(); render();
          const n = pane.querySelector(".vtp-flt-search");
          if (n) { n.focus(); n.setSelectionRange(v.length, v.length); }
        }, 250);
      } });
    return el("div", { class: "vtp-filters" },
      el("div", { class: "vtp-flt-row" },
        el("div", { class: "vtp-quick" }, ...QUICK.map(([label, preset]) => el("button", {
          class: "vtp-quick-btn" + (same(preset) ? " vtp-quick-on" : ""), type: "button",
          onclick: () => { data.tlFilter = { ...FILTER_DEFAULT, q: f.q, ...preset }; save(); render(); }
        }, label))),
        search),
      el("div", { class: "vtp-flt-row vtp-flt-selects" },
        sel("subject", "Visi dalykai", subjects.map((x) => [x, x])),
        sel("status", "Visos būsenos", [["todo", "Nepateikti"], ["missing", "Vėluojantys"], ["done", "Pateikti"], ["late", "Pateikti pavėluotai"]]),
        sel("type", "Visi tipai", [["lab", "Laboratoriniai"], ["nd", "Namų darbai"], ["test", "Testai ir kontroliniai"], ["egz", "Egzaminai"], ["kursinis", "Kursiniai"], ["other", "Kiti"]]),
        sel("source", "Visi šaltiniai", [["moodle", "Moodle"], ["site", "mano.vilniustech"], ["mine", "Mano įrašai"]]),
        sel("range", "Visas laikas", [["week", "Ši savaitė"], ["2w", "Kitos 2 savaitės"], ["future", "Tik ateitis"], ["past", "Tik praeitis"]]),
        sel("grade", "Bet koks pažymys", [["with", "Su pažymiu"], ["without", "Be pažymio"], ["failed", "Neišlaikyti (< 5)"]])),
      filterActive() ? el("div", { class: "vtp-flt-info" }, `Rodoma ${shown} iš ${everything.length}. `,
        el("button", { class: "vtp-flt-clear", type: "button", onclick: () => { data.tlFilter = { ...FILTER_DEFAULT }; save(); render(); } }, "Išvalyti filtrus")) : null);
  }

  function renderDeadlines() {
    closeDropdown();
    const cur = isCurrentSel();
    const everything = timelineItems();
    const all = everything.filter(passesFilter);
    // works without a deadline get their own list above the timeline
    const undatedOf = (x) => !x.date;
    const undated = all.filter(undatedOf).sort((a, b) => (itemState(a) === "ok") - (itemState(b) === "ok") || plainSubject(a.subject).localeCompare(plainSubject(b.subject), "lt"));
    const items = all.filter((x) => !undatedOf(x));
    const today = ymd(new Date());
    // one chronological line: past items dimmed, a "today" marker where the future starts
    const isPast = (x) => x.date < today;
    const line = [];
    let last = null, markerDone = false;
    const marker = () => el("div", { class: "vtp-today" }, el("span", {}, "Šiandien"));
    for (const it of items) {
      const past = isPast(it);
      if (past && !markerDone && cur) { line.push(marker()); markerDone = true; }
      if (it.date !== last) {
        const w = whenLabel(it.date);
        const ds = dayState(items.filter((x) => x.date === it.date));
        line.push(el("div", { class: "vtp-day" + (past ? " vtp-past" : "") + (ds ? ` vtp-dot-${ds}` : "") + (!past && w.n >= 0 && w.n <= 3 ? " vtp-day-soon" : "") },
          el("span", { class: "vtp-day-head" }, w.head), el("span", { class: "vtp-day-rel" }, w.rel)));
        last = it.date;
      }
      const node = renderItem(it);
      const missing = it.kind === "moodle" && it.src?.module === "assign" && it.src.action && !it.src.done && !it.src.noDue;
      if (past && !missing) node.classList.add("vtp-past");
      line.push(node);
    }
    if (!markerDone && items.length && cur) line.push(marker());
    // keep the scroll position while re-drawing the same semester, start again on another one
    const shownKey = selSem() ? semKey(selSem()) : "";
    const prevScroll = pane.dataset.vtpSem === shownKey ? pane.querySelector(".vtp-timeline")?.scrollTop : undefined;
    pane.dataset.vtpSem = shownKey;
    const firstLoad = dlLoading && (cur ? !data.deadlines : !currentSemSubjects().length);

    const body = el("div", { class: "vtp-body" + (firstLoad ? " vtp-loading" : "") }, ...[
      showAddForm ? renderAddForm() : null,
      lastError ? el("div", { class: "vtp-warn" }, lastError) : null,
      cur ? moodleStatus() : null,
      !showFilters && filterActive() ? el("div", { class: "vtp-flt-info vtp-flt-info-closed" }, `Įjungti filtrai: rodoma ${all.length} iš ${everything.length}. `,
        el("button", { class: "vtp-flt-clear", type: "button", onclick: () => { data.tlFilter = { ...FILTER_DEFAULT }; save(); render(); } }, "Išvalyti filtrus")) : null,
      el("h4", { class: "vtp-section" }, "Laiko juosta", dlLoading || (cur && moodleLoading) ? el("i", { class: "fa fa-refresh fa-spin vtp-card-spin" }) : null),
      items.length ? el("div", { class: "vtp-timeline" }, ...line) : el("div", { class: "vtp-empty" }, dlLoading ? "" : filterActive() ? "Pagal pasirinktus filtrus nieko nerasta." : "Atsiskaitymų nėra."),
      undated.length ? el("h4", { class: "vtp-section vtp-section-undated" }, "Be termino", el("span", { class: "vtp-section-count" }, String(undated.length))) : null,
      undated.length ? el("div", { class: "vtp-undated" }, ...undated.map(renderItem)) : null,
      (data.hiddenMoodle || []).length && cur ? el("div", { class: "vtp-hidden-info" },
        `Pašalintų Moodle užduočių: ${(data.hiddenMoodle || []).length}. `,
        el("button", { class: "vtp-flt-clear", type: "button", onclick: () => { showHidden = !showHidden; render(); } }, showHidden ? "Slėpti jas" : "Rodyti jas")) : null,
      el("div", { class: "vtp-help" }, cur
        ? "Egzaminų datos imamos iš svetainės, užduotys ir testai iš Moodle (atnaujinama fone kas valandą). Ko trūksta, gali pridėti pats."
        : mo()
          ? "Praėjęs semestras: įvertinti darbai iš svetainės ir Moodle užduotys, išsaugotos kol semestras vyko. Egzaminų datų svetainė seniems semestrams nebeduoda."
          : "Praėjęs semestras: įvertinti darbai iš svetainės. Moodle kasmet išvalo senus kursus, todėl šio semestro Moodle užduočių nebėra. Nuo šiol kiekvieno semestro Moodle užduotys išsaugomos, kol jis vyksta. Egzaminų datų svetainė seniems semestrams nebeduoda."),
      firstLoad ? el("div", { class: "tabs-overlay vtp-overlay" }, el("i", { class: "fa fa-refresh fa-spin" })) : null
    ].filter(Boolean));

    pane.replaceChildren(...updateBanner(), 
      el("div", { class: "vtp-toolbar" },
        ...semesterPickers(),
        el("button", { class: "vtp-btn vtp-btn-ghost", onclick: () => {
          if (cur) { loadDeadlines(); syncMoodle(true); }
          else { const p = refreshAll({ force: true }); render(); p.then(() => loadDeadlines()); }
        } }, "Atnaujinti")
      ),
      el("div", { class: "vtp-toolbar vtp-toolbar-actions" },
        el("button", { class: "vtp-btn", onclick: () => { showAddForm = !showAddForm; render(); } }, "+ Pridėti atsiskaitymą"),
        // the lecture timetable exists only for the current semester
        el("button", { class: "vtp-btn vtp-btn-ghost" + (showFilters || filterActive() ? " vtp-btn-on" : ""), onclick: () => { showFilters = !showFilters; render(); } },
          el("i", { class: "fa fa-filter" }), " Filtras", activeFilterCount() ? el("span", { class: "vtp-btn-count" }, String(activeFilterCount())) : null),
        cur ? el("button", { class: "vtp-btn vtp-btn-ghost", title: "Atsisiunčia .ics failą: atidaryk jį ir paskaitos atsiras Apple, Google ar kitame kalendoriuje", onclick: () => exportTimetableIcs() },
          el("i", { class: "fa fa-calendar" }), " Įkelti paskaitas į savo kalendorių") : null,
        el("button", { class: "vtp-btn vtp-btn-ghost", title: "Atsisiunčia .ics failą su būsimais atsiskaitymais ir terminais", onclick: () => exportDeadlinesIcs() },
          el("i", { class: "fa fa-calendar" }), " Įkelti atsiskaitymus į savo kalendorių")
      ),
      ...(showFilters ? [filterBar(everything, all.length)] : []),
      body
    );
    const tl = pane.querySelector(".vtp-timeline");
    if (tl) {
      if (prevScroll !== undefined) tl.scrollTop = prevScroll;
      else {
        // start with "today" near the top, a couple of past items still visible above it
        const m = tl.querySelector(".vtp-today");
        // newest on top: show the next few upcoming items above "today"
        if (m) tl.scrollTop = Math.max(0, m.offsetTop - Math.min(320, tl.clientHeight * 0.5));
      }
    }
  }

  // grade written only in Moodle, not (yet) on mano.vilniustech.lt
  const moodleBadge = () => el("span", { class: "vtp-mbadge", title: "Pažymys įrašytas tik Moodle, svetainėje jo dar nėra" }, "Moodle");
  const openFeedback = new Set();
  function feedbackButton(w) {
    const on = openFeedback.has(w.cmid);
    return el("button", { class: "vtp-fb-btn" + (on ? " vtp-fb-on" : ""), title: on ? "Slėpti dėstytojo komentarą" : "Dėstytojo komentaras Moodle",
      onclick: () => { on ? openFeedback.delete(w.cmid) : openFeedback.add(w.cmid); render(); } }, el("i", { class: "fa fa-comment-o" }));
  }
  const feedbackBox = (w) => el("div", { class: "vtp-feedback" }, String(w.feedback).replace(/\u00a0/g, " ").trim());

  function moodleStatus() {
    if (!moodle || moodleLoading) return null;
    if (moodle.status === "login") return el("div", { class: "vtp-warn vtp-moodle-warn" },
      "Nepavyko prisijungti prie Moodle, todėl jo užduočių terminai gali būti pasenę. ",
      el("button", { class: "vtp-btn vtp-btn-small", onclick: () => { try { chrome.runtime.sendMessage({ type: "moodle-open" }, () => void chrome.runtime.lastError); } catch (e) { window.open("https://moodle.vilniustech.lt/my/", "_blank"); } } }, "Prisijungti prie Moodle"));
    if (moodle.status === "error") return el("div", { class: "vtp-warn" }, "Nepavyko atnaujinti atsiskaitymų iš Moodle. Bandysiu vėl po valandos.");
    return null;
  }

  // ---------- one card of the timeline ----------
  // time | big grade (orange = only in Moodle, grey = on the site) | name, source, subject | state + buttons
  const fbOpenTl = new Set();   // teacher comments are closed until opened
  const noteKey = (it) => it.kind === "custom" ? null : it.kind === "moodle" ? `m:${it.src.cmid || it.src.id}` : `${it.kind}:${it.date}|${it.subject}|${it.title}`;
  function getNote(it) { return it.kind === "custom" ? it.ref.note || "" : data.tlNotes?.[noteKey(it)] || ""; }
  function setNote(it, v) {
    if (it.kind === "custom") it.ref.note = v;
    else { data.tlNotes = data.tlNotes || {}; if (v) data.tlNotes[noteKey(it)] = v; else delete data.tlNotes[noteKey(it)]; }
    save();
  }
  const plainSubject = (n) => String(n || "").replace(/\s*\([A-ZĄČĘĖĮŠŲŪŽ]{3,}\d{3,}\)\s*$/, "");
  const iconBtn = (icon, title, on, onclick) => el("button", { class: "vtp-ibtn" + (on ? " vtp-ibtn-on" : ""), title, "aria-label": title, onclick }, el("i", { class: `fa ${icon}` }));

  function itemState(it) {
    const m = it.kind === "moodle" && it.src?.module === "assign" && it.src.action ? it.src : null;
    return m ? (m.done ? (m.late ? "late" : "ok") : !m.noDue && m.time * 1000 < Date.now() ? "missing" : "")
      : it.kind === "custom" ? (it.done ? "ok" : parseYmd(it.date) < startOfDay(new Date()) ? "missing" : "")
      : it.kind === "graded" ? "ok" : "";
  }
  // a day's dot takes the most urgent state of its cards: red > orange > (none) > green
  function dayState(list) {
    const st = list.map(itemState);
    return st.includes("missing") ? "missing" : st.includes("late") ? "late" : st.some((x) => !x) ? "" : st.length ? "ok" : "";
  }

  function renderItem(it) {
    const kindLabel = { exam: "Egzaminas", graded: "Įvertinta", pending: "mano.vilniustech", custom: "Mano įrašas", moodle: it.module === "quiz" ? "Moodle testas" : "Moodle" }[it.kind];
    const badge = el("span", { class: `vtp-badge vtp-badge-${it.kind}` }, kindLabel);
    const hasGrade = it.grade !== null && it.grade !== undefined;
    // works that get a grade show a dash until they have one; the student's own entries don't
    const gradable = it.kind === "exam" || it.kind === "graded" || it.kind === "pending" || (it.kind === "moodle" && (it.module === "assign" || it.module === "quiz"));
    const note = getNote(it);
    const fb = it.work && hasText(it.work.feedback) ? it.work : null;
    const fbOpen = fb && fbOpenTl.has(fb.cmid);
    const shortTitle = (t) => String(t || "").split(/\s+\/\s+/)[0]; // "ND3 - X / Non-Destructive Editing" -> Lithuanian part
    const titleText = it.linked || shortTitle(it.title);
    const titleEl = it.url && !it.linked ? el("a", { class: "vtp-title-link", href: it.url, target: "_blank", rel: "noopener", title: `${it.title}\nAtidaryti Moodle` }, titleText, el("i", { class: "fa fa-external-link" })) : titleText;

    // second line: where it comes from (+ the Moodle name when linked to the site's work) and the student's note
    const srcLine = el("div", { class: "vtp-item-src" },
      // the whole "🔗 Moodle  <its name>" line is one link to the task in Moodle
      it.linked ? el("a", { class: "vtp-src-anchor", href: it.url || null, target: "_blank", rel: "noopener", title: `${it.title}\nAtidaryti Moodle` },
        el("span", { class: "vtp-badge vtp-badge-moodle vtp-src-link" }, el("i", { class: "fa fa-link" }), " Moodle"),
        el("span", { class: "vtp-src-name" }, shortTitle(it.title)),
        el("i", { class: "fa fa-external-link vtp-src-ext" })) : null,
      it.kind === "custom" ? badge : null,
      note ? el("span", { class: "vtp-item-note" }, note) : null
    );
    const showSrc = it.linked || it.kind === "custom" || note;

    const row = el("div", { class: "vtp-item-row" },
      el("div", { class: "vtp-item-time" }, it.time || ""),
      hasGrade ? el("div", { class: "vtp-big-grade " + (it.fromMoodle ? "vtp-grade-moodle" : "vtp-grade-site") + (isBad(it.grade) ? " vtp-bad" : ""),
        title: it.fromMoodle ? "Pažymys įrašytas tik Moodle" : "Pažymys iš mano.vilniustech" }, fmt(it.grade, Number.isInteger(it.grade) ? 0 : 1)) : el("div", { class: "vtp-big-grade vtp-grade-none", title: gradable ? "Pažymio dar nėra" : null }, gradable ? "–" : ""),
      el("div", { class: "vtp-item-main" },
        el("div", { class: "vtp-item-title" }, titleEl, it.linked || it.kind === "custom" || upper(it.title) === upper(kindLabel) ? null : badge),
        showSrc ? srcLine : null,
        el("div", { class: "vtp-item-sub" }, plainSubject(it.subject), it.info ? ` · ${it.info}` : "")),
      el("div", { class: "vtp-item-side" },
        // status sits in its own column, right-aligned, so all statuses line up whatever buttons a card has
        el("div", { class: "vtp-status-col" },
          it.kind === "moodle" ? moodleState(it.src) : null,
          it.kind === "custom" ? el("label", { class: "vtp-done", title: "Atlikta" },
            el("input", { type: "checkbox", checked: it.done, onchange: (e) => { it.ref.done = e.target.checked; save(); render(); } }), " atlikta") : null),
        el("div", { class: "vtp-btn-group" }, fb ? iconBtn("fa-comment-o", fbOpen ? "Slėpti dėstytojo komentarą" : "Rodyti dėstytojo komentarą", fbOpen, () => { fbOpen ? fbOpenTl.delete(fb.cmid) : fbOpenTl.add(fb.cmid); render(); }) : null,
        iconBtn("fa-pencil", "Redaguoti", !!note, () => openEditor(it))))
    );
    // outline by state: green = submitted/done, orange = submitted late, red = overdue and not submitted
    const state = itemState(it);
    return el("div", { class: `vtp-item vtp-item-${it.kind}` + (it.hidden ? " vtp-item-hidden" : "") + (state ? ` vtp-state-${state}` : "") + (it.done && it.kind === "custom" ? " vtp-item-done" : "") },
      row,
      fbOpen ? el("div", { class: "vtp-feedback vtp-feedback-tl" }, el("strong", {}, "Dėstytojo komentaras:"), el("br"), String(fb.feedback).replace(/ /g, " ").trim()) : null);
  }

  // ---------- card editor (looks like the site's own pop-up) ----------
  // The site's works that can be linked to a Moodle task: each part of a multi-part assessment, or the
  // assessment itself when it is one piece.
  function portalWorks(s) {
    const code = s.code || subjectCode(s.name);
    const out = [];
    for (const a of s.assessments || []) {
      if (a.manual) continue;
      if (a.parts && a.parts.length) { for (const p of a.parts) out.push({ code, a, p, key: workKey(code, a, p), name: p.name, grade: p.actual, date: p.date }); continue; }
      if (Number((String(a.done || "").match(/\/\s*(\d+)/) || [])[1] || 1) > 1) continue;
      out.push({ code, a, p: null, key: workKey(code, a, null), name: a.name, grade: a.actual, date: a.date });
    }
    return out;
  }
  const allPortalWorks = () => currentSemSubjects().flatMap((s) => portalWorks(s).map((w) => ({ ...w, subject: s.name })));
  const linkedCmid = (w) => moodleLinkOf(w.code, w.a, w.p)?.work.cmid ?? null;
  // link one of the site's works to a Moodle task (cmid), or unlink it (cmid = null); each task links to one work
  function setPortalLink(key, cmid) {
    data.moodleLinks = data.moodleLinks || {};
    const works = allPortalWorks();
    if (cmid === null) { data.moodleLinks[key] = "none"; return; }
    data.moodleLinks[key] = cmid;
    for (const w of works) if (w.key !== key && linkedCmid(w) === cmid) data.moodleLinks[w.key] = "none";
  }
  function unlinkMoodle(cmid) {
    for (const w of allPortalWorks()) if (linkedCmid(w) === cmid) { data.moodleLinks = data.moodleLinks || {}; data.moodleLinks[w.key] = "none"; }
  }
  const shortDate = (d) => { const x = parseYmd(d); return x ? `${pad(x.getMonth() + 1)}-${pad(x.getDate())}` : ""; };

  let editorEl = null;
  function closeEditor() {
    if (!editorEl) return;
    editorEl.remove(); editorEl = null;
    document.body.classList.remove("vtp-modal-open");
    document.removeEventListener("keydown", editorKey, true);
  }
  function editorKey(e) { if (e.key === "Escape") { e.stopPropagation(); closeEditor(); } }

  function openEditor(it) {
    closeEditor();
    const field = (label, control, hint) => el("div", { class: "vtp-mfield" }, el("label", { class: "vtp-mlabel" }, label), control, hint ? el("div", { class: "vtp-mhint" }, hint) : null);
    const opt = (value, label, selected) => el("option", { value, selected: selected || null }, label);
    const fields = [];
    let apply = () => {};
    const md = mo();

    // --- linking
    if (it.kind === "moodle" && md && it.src.cmid) {
      const cmid = it.src.cmid;
      const code = moodleCode(it.src);
      const works = allPortalWorks();
      const current = it.linkKey || "";
      const subjects = [...new Set(works.map((w) => w.subject))].sort((a, b) => (a === it.subject ? -1 : b === it.subject ? 1 : a.localeCompare(b, "lt")));
      const sel = el("select", { class: "vtp-minput" },
        opt("", "Nesieti", !current),
        ...subjects.map((subj) => el("optgroup", { label: plainSubject(subj) },
          ...works.filter((w) => w.subject === subj).map((w) => {
            const other = linkedCmid(w);
            const extra = [w.grade !== null && w.grade !== undefined ? fmt(w.grade, Number.isInteger(w.grade) ? 0 : 1) : "", shortDate(w.date), other && other !== cmid ? "jau susieta" : ""].filter(Boolean).join(", ");
            return opt(w.key, `${w.name}${extra ? ` (${extra})` : ""}`, w.key === current);
          }))));
      fields.push(el("div", { class: "vtp-mlink" },
        el("div", { class: "vtp-mlink-side" }, el("div", { class: "vtp-mlink-head" }, el("span", { class: "vtp-badge vtp-badge-moodle" }, "Moodle")),
          el("div", { class: "vtp-mlink-name" }, it.title), el("div", { class: "vtp-mhint" }, plainSubject(it.subject))),
        el("div", { class: "vtp-mlink-mid" }, el("i", { class: "fa fa-link" })),
        el("div", { class: "vtp-mlink-side" }, el("div", { class: "vtp-mlink-head" }, el("span", { class: "vtp-badge vtp-badge-graded" }, "mano.vilniustech.lt")), sel)));
      fields.push(el("div", { class: "vtp-mhint vtp-mhint-wide" }, current && !data.moodleLinks?.[current] ? "Susieta automatiškai pagal pavadinimą. " : "", "Susieti įrašai laiko juostoje rodomi kaip viena kortelė, su svetainės pavadinimu ir pažymiu."));
      void code;
      apply = ((prev) => () => {
        prev();
        const v = sel.value;
        if (v === current) return;
        if (!v) unlinkMoodle(cmid);
        else {
          // the site's own note (if any) moves to the merged card
          const w = works.find((x) => x.key === v);
          const gk = w && `graded:${ymd(parseYmd(w.date) || new Date(0))}|${w.subject}|${w.name}`;
          if (gk && data.tlNotes?.[gk] && !data.tlNotes[`m:${cmid}`]) { data.tlNotes[`m:${cmid}`] = data.tlNotes[gk]; delete data.tlNotes[gk]; }
          setPortalLink(v, cmid);
        }
      })(apply);
    }
    if ((it.kind === "graded" || it.kind === "pending") && md?.items?.length && it.portal) {
      const key = it.portal.key;
      const tasks = [...md.items, ...(md.others || [])].filter((m) => (m.module === "assign" || m.module === "quiz") && m.cmid);
      const curCmid = moodleLinkOf(it.portal.code, ...(() => { const w = allPortalWorks().find((x) => x.key === key); return w ? [w.a, w.p] : [{ name: "" }, null]; })())?.work.cmid;
      const courses = [...new Set(tasks.map((m) => moodleSubject(m)))].sort((a, b) => (a === it.subject ? -1 : b === it.subject ? 1 : a.localeCompare(b, "lt")));
      const sel = el("select", { class: "vtp-minput" },
        opt("", "Nesieti", !curCmid),
        ...courses.map((c) => el("optgroup", { label: plainSubject(c) },
          ...tasks.filter((m) => moodleSubject(m) === c).map((m) => opt(String(m.cmid),
            `${m.title}${(md.others || []).includes(m) && m.group ? ` [kita grupė: ${m.group}]` : ""} (${shortDate(ymd(new Date(m.time * 1000)))})`, m.cmid === curCmid)))));
      fields.push(el("div", { class: "vtp-mlink" },
        el("div", { class: "vtp-mlink-side" }, el("div", { class: "vtp-mlink-head" }, el("span", { class: "vtp-badge vtp-badge-graded" }, "mano.vilniustech.lt")),
          el("div", { class: "vtp-mlink-name" }, it.title), el("div", { class: "vtp-mhint" }, plainSubject(it.subject))),
        el("div", { class: "vtp-mlink-mid" }, el("i", { class: "fa fa-link" })),
        el("div", { class: "vtp-mlink-side" }, el("div", { class: "vtp-mlink-head" }, el("span", { class: "vtp-badge vtp-badge-moodle" }, "Moodle")), sel)));
      fields.push(el("div", { class: "vtp-mhint vtp-mhint-wide" }, "Susieti įrašai laiko juostoje rodomi kaip viena kortelė, su svetainės pavadinimu ir pažymiu."));
      apply = ((prev) => () => {
        prev();
        if (!sel.value) { if (curCmid) setPortalLink(key, null); return; }
        const cmid = Number(sel.value);
        if (cmid === curCmid) return;
        const nk = noteKey(it);
        if (data.tlNotes?.[nk] && !data.tlNotes[`m:${cmid}`]) { data.tlNotes[`m:${cmid}`] = data.tlNotes[nk]; delete data.tlNotes[nk]; }
        setPortalLink(key, cmid);
      })(apply);
    }

    // --- the student's own entry: everything is editable
    let custom = null;
    if (it.kind === "custom") {
      const c = it.ref;
      const subs = currentSemSubjects();
      custom = {
        title: el("input", { class: "vtp-minput", value: c.title }),
        subject: el("select", { class: "vtp-minput" }, ...subs.map((s) => opt(s.name, plainSubject(s.name), s.name === c.subject)), opt("", "Be dalyko", !c.subject)),
        date: el("input", { class: "vtp-minput", type: "date", value: c.date }),
        time: el("input", { class: "vtp-minput", type: "time", value: c.time || "" }),
        done: el("input", { type: "checkbox", checked: !!c.done })
      };
      fields.push(field("Pavadinimas", custom.title), field("Dalykas", custom.subject),
        el("div", { class: "vtp-mrow" }, field("Data", custom.date), field("Laikas", custom.time),
          el("label", { class: "vtp-mcheck" }, custom.done, " Atlikta")));
      apply = ((prev) => () => {
        prev();
        if (norm(custom.title.value)) c.title = norm(custom.title.value);
        c.subject = custom.subject.value;
        if (custom.date.value) c.date = custom.date.value;
        c.time = custom.time.value;
        c.done = custom.done.checked;
      })(apply);
    }

    // --- deadline: the student can set or change it (Moodle tasks and the site's works)
    const dueKey = it.kind === "moodle" ? `m:${it.src.cmid || it.src.id}` : it.kind === "pending" ? `p:${it.portal.key}` : null;
    if (dueKey) {
      const own = data.dueOverrides?.[dueKey];
      const orig = it.kind === "moodle" ? (md?.items || []).find((x) => (x.cmid || x.id) === (it.src.cmid || it.src.id)) : null;
      const origDue = orig && !orig.noDue ? new Date(orig.time * 1000) : null;
      const dIn = el("input", { class: "vtp-minput", type: "date", value: own?.date || (origDue ? ymd(origDue) : "") });
      const tIn = el("input", { class: "vtp-minput", type: "time", value: own ? own.time || "" : origDue ? `${pad(origDue.getHours())}:${pad(origDue.getMinutes())}` : "" });
      const hint = origDue ? `Moodle terminas: ${ymd(origDue)} ${pad(origDue.getHours())}:${pad(origDue.getMinutes())}.${own ? " Dabar rodomas tavo." : ""} Ištrynus datą, grįš Moodle terminas.`
        : "Dėstytojas termino nenustatė. Įrašius datą, darbas atsiras laiko juostoje.";
      fields.push(el("div", { class: "vtp-mrow" }, field("Terminas", dIn), field("Laikas", tIn)), el("div", { class: "vtp-mhint vtp-mhint-wide" }, hint));
      apply = ((prev) => () => {
        prev();
        data.dueOverrides = data.dueOverrides || {};
        const same = origDue && dIn.value === ymd(origDue) && tIn.value === `${pad(origDue.getHours())}:${pad(origDue.getMinutes())}`;
        if (!dIn.value || same) delete data.dueOverrides[dueKey];
        else data.dueOverrides[dueKey] = { date: dIn.value, time: tIn.value };
      })(apply);
    }

    // --- note, for every card
    const note = el("textarea", { class: "vtp-minput vtp-mnote", rows: 3, placeholder: "Pvz., ką reikia padaryti, ką atsinešti" }, getNote(it));
    fields.push(field("Aprašymas", note));
    const target = it;
    apply = ((prev) => () => { prev(); setNote(target, note.value.trim()); })(apply);

    const kindLabel = { exam: "Egzaminas", graded: "Įvertintas darbas", pending: "Svetainės darbas", custom: "Mano įrašas", moodle: it.module === "quiz" ? "Moodle testas" : "Moodle užduotis" }[it.kind];
    const save_ = () => { apply(); save(); closeEditor(); render(); };
    editorEl = el("div", { class: "vtp-modal-wrap" },
      el("div", { class: "vtp-modal-backdrop", onclick: closeEditor }),
      el("div", { class: "vtp-modal", role: "dialog", "aria-modal": "true" },
        el("div", { class: "vtp-modal-header" },
          el("button", { class: "vtp-modal-close", type: "button", "aria-label": "Uždaryti", onclick: closeEditor }, "×"),
          el("span", {}, `${kindLabel}: ${it.linked || String(it.title).split(/\s+\/\s+/)[0]}`)),
        el("div", { class: "vtp-modal-body" }, ...fields),
        el("div", { class: "vtp-modal-footer" },
          it.kind === "moodle" && !it.linked ? el("button", { class: "vtp-modal-del", type: "button", onclick: () => {
            setHiddenMoodle(it.src, !it.hidden); save(); closeEditor(); render();
          } }, it.hidden ? "Grąžinti į sąrašą" : "Pašalinti iš sąrašo") : null,
          it.kind === "custom" ? el("button", { class: "vtp-modal-del", type: "button", onclick: () => {
            if (!confirm("Ištrinti šį įrašą?")) return;
            data.custom = (data.custom || []).filter((x) => x !== it.ref); save(); closeEditor(); render();
          } }, "Ištrinti įrašą") : null,
          el("button", { class: "vtp-modal-btn", type: "button", onclick: save_ }, "Išsaugoti"),
          el("button", { class: "vtp-modal-btn vtp-modal-btn-ghost", type: "button", onclick: closeEditor }, "Atšaukti"))));
    document.body.appendChild(editorEl);
    document.body.classList.add("vtp-modal-open");
    document.addEventListener("keydown", editorKey, true);
    editorEl.querySelectorAll("input:not([type=checkbox]), select").forEach((n) => n.addEventListener("keydown", (e) => { if (e.key === "Enter") save_(); }));
    (editorEl.querySelector(".vtp-modal-body select, .vtp-modal-body input") || note).focus();
  }

  function renderAddForm() {
    const subs = currentSemSubjects();
    const f = { subject: subs[0]?.name || "", title: "", date: ymd(new Date(Date.now() + 7 * 86400000)), time: "" };
    const subjSel = el("select", { class: "vtp-select vtp-add-subj", onchange: (e) => (f.subject = e.target.value) },
      ...subs.map((s) => el("option", { value: s.name }, s.name)), el("option", { value: "" }, "Be dalyko"));
    const title = el("input", { class: "vtp-add-input", placeholder: "Pavadinimas, pvz., Lab. darbas Nr. 2", oninput: (e) => (f.title = e.target.value) });
    const date = el("input", { class: "vtp-add-input", type: "date", value: f.date, oninput: (e) => (f.date = e.target.value) });
    const time = el("input", { class: "vtp-add-input", type: "time", oninput: (e) => (f.time = e.target.value) });
    const add = () => {
      if (!norm(f.title) || !f.date) { title.focus(); return; }
      data.custom = data.custom || [];
      data.custom.push({ id: uid(), sem: selSem() ? semKey(selSem()) : undefined, subject: f.subject, title: norm(f.title), date: f.date, time: f.time, done: false });
      save(); showAddForm = false; render();
    };
    title.addEventListener("keydown", (e) => { if (e.key === "Enter") add(); });
    setTimeout(() => title.focus(), 0);
    return el("div", { class: "vtp-add" }, subjSel, title, date, time,
      el("button", { class: "vtp-btn", onclick: add }, "Pridėti"),
      el("button", { class: "vtp-btn vtp-btn-ghost", onclick: () => { showAddForm = false; render(); } }, "Atšaukti"));
  }

  // ---------- .ics (works with Apple Calendar and Google Calendar import) ----------
  const ICS_TZ = [
    "BEGIN:VTIMEZONE", "TZID:Europe/Vilnius",
    "BEGIN:DAYLIGHT", "TZOFFSETFROM:+0200", "TZOFFSETTO:+0300", "TZNAME:EEST", "DTSTART:19700329T030000", "RRULE:FREQ=YEARLY;BYMONTH=3;BYDAY=-1SU", "END:DAYLIGHT",
    "BEGIN:STANDARD", "TZOFFSETFROM:+0300", "TZOFFSETTO:+0200", "TZNAME:EET", "DTSTART:19701025T040000", "RRULE:FREQ=YEARLY;BYMONTH=10;BYDAY=-1SU", "END:STANDARD",
    "END:VTIMEZONE"];
  const icsText = (s) => String(s ?? "").replace(/\\/g, "\\\\").replace(/;/g, "\;").replace(/,/g, "\\,").replace(/\r?\n/g, "\\n");
  const icsLocal = (d, hm) => `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}T${hm.replace(":", "")}00`;
  const icsDate = (d) => `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}`;
  const icsStamp = () => new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  function icsFold(line) {
    // the format allows 75 bytes per line; Lithuanian letters take 2 bytes, so count bytes
    const out = [];
    let cur = "", bytes = 0;
    for (const ch of line) {
      const c = ch.codePointAt(0), b = c < 0x80 ? 1 : c < 0x800 ? 2 : c < 0x10000 ? 3 : 4;
      if (bytes + b > 73) { out.push(cur); cur = " "; bytes = 1; }
      cur += ch; bytes += b;
    }
    out.push(cur);
    return out.join("\r\n");
  }
  function hashId(s) { let h = 0; for (const ch of s) h = (h * 31 + ch.charCodeAt(0)) | 0; return (h >>> 0).toString(36); }
  function buildIcs(name, events) {
    const lines = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//mano.vilniustech skaiciuokle//LT", "CALSCALE:GREGORIAN", "METHOD:PUBLISH", `X-WR-CALNAME:${icsText(name)}`, "X-WR-TIMEZONE:Europe/Vilnius", ...ICS_TZ];
    for (const ev of events) lines.push("BEGIN:VEVENT", ...ev.filter(Boolean), "END:VEVENT");
    lines.push("END:VCALENDAR");
    return lines.map(icsFold).join("\r\n") + "\r\n";
  }
  function download(filename, text) {
    const url = URL.createObjectURL(new Blob([text], { type: "text/calendar;charset=utf-8" }));
    const a = el("a", { href: url, download: filename });
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  }

  // Weekly lectures of this semester -> repeating events (every week, or every 2nd week for "1"/"2")
  // /timetable/site/my-timetable -> this semester's weekly lectures
  async function fetchTimetable() {
    readWeekAnchor();
    const doc = await getHtml("/timetable/site/my-timetable");
    const range = norm(doc.querySelector("h3.table-header")?.textContent || doc.body.textContent).match(/(\d{4}\.\d{2}\.\d{2})\s*-\s*(\d{4}\.\d{2}\.\d{2})/);
    if (!range) throw new Error("no-range");
    const title = norm(doc.body.textContent).match(/\d{4}-\d{4} m\.m\. \S+ semestro/)?.[0] || "Paskaitos";
    const lectures = [];
    for (const t of readTables(doc)) {
      const iTime = col(t.headers, /^LAIKAS/), iWeek = col(t.headers, /^SAVAITĖ/), iSub = col(t.headers, /^POGRUPIS/),
        iSubj = col(t.headers, /^DALYKAS/), iRoom = col(t.headers, /^AUDITORIJA/), iLect = col(t.headers, /^DĖSTYTOJAS/), iType = col(t.headers, /^TIPAS/);
      if (iTime < 0 || iSubj < 0) continue;
      // weekday comes from the heading just before the table ("Pirmadienis" …)
      let dayName = "", n = t.table;
      for (let i = 0; i < 6 && n && !dayName; i++) {
        let p = n.previousElementSibling;
        while (p && !dayName) { const tx = norm(p.textContent); if (WEEKDAYS.includes(tx)) dayName = tx; p = p.previousElementSibling; }
        n = n.parentElement;
      }
      const dow = WEEKDAYS.indexOf(dayName);
      if (dow < 0) continue;
      t.rowEls.forEach((tr, idx) => {
        const r = t.rows[idx];
        const tm = (r[iTime] || "").match(/(\d{1,2}:\d{2})\s*-\s*(\d{1,2}:\d{2})/);
        if (!tm) return;
        const roomCell = tr.children[iRoom];
        // the room cell is "S4(SRA-II) A08" + a hidden hint with the full address
        const firstText = roomCell && [...roomCell.querySelectorAll("*"), roomCell].flatMap((n) => [...n.childNodes]).find((x) => x.nodeType === 3 && norm(x.textContent));
        lectures.push({
          dow, dayName, start: tm[1].padStart(5, "0"), end: tm[2].padStart(5, "0"),
          week: iWeek >= 0 ? parseNum(r[iWeek]) : null, // 1, 2 or every week
          subj: r[iSubj].replace(/\s*\([A-ZĄČĘĖĮŠŲŪŽ]{3,}\d{3,}\)\s*$/, ""),
          type: iType >= 0 ? r[iType] : "",
          room: firstText ? norm(firstText.textContent) : (roomCell ? norm(roomCell.textContent) : ""),
          roomLong: roomCell?.querySelector(".details") ? norm(roomCell.querySelector(".details").textContent).replace(/^Auditorija [^:]+:\s*/, "") : "",
          lecturer: iLect >= 0 ? r[iLect] : "",
          subgroup: iSub >= 0 && r[iSub] && r[iSub] !== "0" ? r[iSub] : "",
          key: hashId(dayName + r.join("|"))
        });
      });
    }
    return { semStart: range[1], semEnd: range[2], title, lectures };
  }

  async function exportTimetableIcs() {
    const btnNote = (msg) => { lastError = msg; render(); };
    try {
      const tt = await fetchTimetable();
      const semStart = parseYmd(tt.semStart), semEnd = parseYmd(tt.semEnd);
      const events = [];
      for (const l of tt.lectures) {
        // first matching date on/after the semester start
        const first = new Date(semStart);
        first.setDate(first.getDate() + ((l.dow - ((first.getDay() + 6) % 7) + 7) % 7));
        if (l.week && data.weekAnchor && weekOf(first) !== l.week) first.setDate(first.getDate() + 7);
        if (first > semEnd) continue;
        events.push([
          `UID:vtp-${l.key}@mano.vilniustech`,
          `DTSTAMP:${icsStamp()}`,
          `DTSTART;TZID=Europe/Vilnius:${icsLocal(first, l.start)}`,
          `DTEND;TZID=Europe/Vilnius:${icsLocal(first, l.end)}`,
          `RRULE:FREQ=WEEKLY;INTERVAL=${l.week && data.weekAnchor ? 2 : 1};UNTIL=${icsDate(semEnd)}T215959Z`,
          `SUMMARY:${icsText(`${l.subj}${l.type ? " · " + l.type : ""}`)}`,
          `LOCATION:${icsText(l.roomLong ? `${l.room} (${l.roomLong})` : l.room)}`,
          `DESCRIPTION:${icsText([l.lecturer, l.week ? `${l.week} savaitė` : "", l.subgroup ? `${l.subgroup} pogrupis` : ""].filter(Boolean).join("\n"))}`
        ]);
      }
      if (!events.length) return btnNote("Tvarkaraštyje paskaitų nerasta.");
      download(`tvarkarastis-${ymd(semStart)}.ics`, buildIcs(`VILNIUS TECH ${tt.title}`, events));
      lastError = ""; render();
    } catch (e) {
      btnNote("Nepavyko užkrauti tvarkaraščio iš svetainės.");
    }
  }


  // Exams and the student's own deadlines -> one-off events (exams without a time become all-day)
  function exportDeadlinesIcs() {
    const today = ymd(new Date());
    const events = timelineItems().filter((x) => x.date && x.kind !== "graded" && !(x.kind === "moodle" && x.src?.noDue) && x.date >= today && !x.done).map((x) => {
      const d = parseYmd(x.date);
      const timed = /^\d{1,2}:\d{2}$/.test(x.time);
      const end = new Date(d); end.setDate(end.getDate() + 1);
      const [h, m] = timed ? x.time.split(":").map(Number) : [0, 0];
      const endHm = `${pad(Math.min(23, h + 2))}:${pad(m)}`; // GUESS: exams shown as 2 h long
      return [
        `UID:vtp-${hashId(x.kind + x.date + x.subject + x.title)}@mano.vilniustech`,
        `DTSTAMP:${icsStamp()}`,
        timed ? `DTSTART;TZID=Europe/Vilnius:${icsLocal(d, x.time.padStart(5, "0"))}`
          : x.startHm ? `DTSTART;TZID=Europe/Vilnius:${icsLocal(d, x.startHm)}` : `DTSTART;VALUE=DATE:${icsDate(d)}`,
        timed ? `DTEND;TZID=Europe/Vilnius:${icsLocal(d, x.kind === "exam" ? endHm : x.time.padStart(5, "0"))}`
          : x.startHm ? `DTEND;TZID=Europe/Vilnius:${icsLocal(d, x.endHm)}` : `DTEND;VALUE=DATE:${icsDate(end)}`,
        `SUMMARY:${icsText(`${x.title}${x.subject ? " – " + x.subject.replace(/\s*\([A-ZĄČĘĖĮŠŲŪŽ]{3,}\d{3,}\)\s*$/, "") : ""}`)}`,
        x.info ? `DESCRIPTION:${icsText(x.info)}` : null,
        x.url ? `URL:${x.url}` : null,
        // reminder a day before
        "BEGIN:VALARM", "ACTION:DISPLAY", `DESCRIPTION:${icsText(x.title)}`, "TRIGGER:-P1D", "END:VALARM"
      ];
    });
    if (!events.length) { lastError = "Nėra artėjančių atsiskaitymų eksportui."; render(); return; }
    lastError = "";
    download(`atsiskaitymai-${today}.ics`, buildIcs("VILNIUS TECH atsiskaitymai", events));
  }

  // On the site's own timetable page: an export button next to its PDF link
  function injectTimetableButton() {
    const pdf = document.querySelector('a[href*="my-timetable-pdf"]');
    if (!pdf || document.getElementById("vtp-ics-btn")) return;
    const b = el("a", { id: "vtp-ics-btn", href: "#", class: "btn btn-default vtp-ics-btn", title: "Atsisiųsti .ics failą Apple ar Google kalendoriui" },
      el("i", { class: "fa fa-calendar" }), " Į kalendorių");
    b.addEventListener("click", (e) => { e.preventDefault(); exportTimetableIcs(); });
    pdf.after(b);
  }


  // ---------- pinned pages / tabs in the site's left menu ----------
  // data.pins = [{ id, title, url, tab }]: url = page, tab = text of a tab on that page to open
  const PIN_OPEN = "vtp:openTab";
  const pinIcon = () => el("i", { class: "fa fa-thumb-tack" });
  function pinMenu() { return document.querySelector("ul.sidebar-menu"); }
  function renderPins() {
    const ul = pinMenu();
    if (!ul) return;
    ul.querySelectorAll(":scope > li.vtp-pin").forEach((n) => n.remove());
    const first = ul.querySelector(":scope > li");
    let after = first;
    for (const p of data.pins || []) {
      const li = el("li", { class: "vtp-pin" },
        el("a", { href: p.url, title: p.tab ? `${p.title} (${p.url})` : p.url, onclick: (e) => openPin(e, p) },
          pinIcon(), el("span", {}, p.title),
          el("span", { class: "vtp-pin-x", title: "Atsegti", onclick: (e) => { e.preventDefault(); e.stopPropagation(); data.pins = data.pins.filter((x) => x.id !== p.id); save(); renderPins(); decoratePinnables(true); } }, "×")));
      if (after) after.after(li); else ul.prepend(li);
      after = li;
    }
  }
  function openPin(e, p) {
    if (!p.tab) return;
    const [path] = p.url.split("#");
    if (path === location.pathname + location.search) { e.preventDefault(); clickTab(p.tab); return; }
    try { sessionStorage.setItem(PIN_OPEN, p.tab); } catch (err) { /* ignore */ }
  }
  function clickTab(text) {
    const want = upper(text);
    const all = [...document.querySelectorAll("ul.nav-tabs > li > a, #results_global_tabs > li > a")].filter((x) => upper(x.textContent) === want);
    const a = all.find((x) => x.offsetParent !== null) || all[0];
    if (a) { a.click(); return true; }
    return false;
  }
  const isPinned = (url, tab) => (data.pins || []).some((p) => p.url === url && (p.tab || "") === (tab || ""));
  function togglePin(title, url, tab) {
    data.pins = data.pins || [];
    if (isPinned(url, tab)) data.pins = data.pins.filter((p) => !(p.url === url && (p.tab || "") === (tab || "")));
    else data.pins.push({ id: uid(), title: norm(title).slice(0, 40), url, tab: tab || "" });
    save(); renderPins(); decoratePinnables(true);
  }
  function pinButton(getPin) {
    const { url, tab } = getPin();
    const on = isPinned(url, tab);
    const b = el("span", { class: "vtp-pin-add" + (on ? " vtp-pin-on" : ""), title: on ? "Atsegti iš šoninio meniu" : "Prisegti šoniniame meniu", role: "button" }, pinIcon());
    b.addEventListener("click", (e) => { e.preventDefault(); e.stopPropagation(); const x = getPin(); togglePin(x.title, x.url, x.tab); });
    return b;
  }
  // a pin icon on the menu's sub-pages and on every tab of the page (shown on hover)
  function decoratePinnables(refresh) {
    if (refresh) document.querySelectorAll(".vtp-pin-add").forEach((n) => n.remove());
    const ul = pinMenu();
    if (ul) ul.querySelectorAll(".treeview-menu a[href]").forEach((a) => {
      const href = a.getAttribute("href");
      if (!href || href === "#" || href.startsWith("javascript") || a.querySelector(".vtp-pin-add")) return;
      const url = new URL(href, location.href);
      if (url.origin !== location.origin) return;
      a.classList.add("vtp-pinnable");
      a.appendChild(pinButton(() => ({ title: a.textContent, url: url.pathname + url.search, tab: "" })));
    });
    document.querySelectorAll("ul.nav-tabs > li > a, #results_global_tabs > li > a").forEach((a) => {
      if (a.querySelector(".vtp-pin-add") || !norm(a.textContent)) return;
      const li = a.closest("li");
      a.classList.add("vtp-pinnable");
      a.appendChild(pinButton(() => {
        const title = norm(a.textContent);
        // our own tabs have their own address (#vtp…)
        const v = li?.id?.startsWith("vtp-tab-") ? li.id.slice(8) : null;
        return v ? { title, url: location.pathname + VIEWS[v].hash, tab: title } : { title, url: location.pathname + location.search, tab: title };
      }));
    });
  }
  function setupPins() {
    renderPins();
    decoratePinnables();
    let t = null;
    new MutationObserver(() => { clearTimeout(t); t = setTimeout(() => { if (pinMenu() && !pinMenu().querySelector(":scope > li.vtp-pin") && (data.pins || []).length) renderPins(); decoratePinnables(); }, 300); })
      .observe(document.body, { childList: true, subtree: true });
    // came from a pinned tab on another page: open that tab once the page has drawn it
    let want = null;
    try { want = sessionStorage.getItem(PIN_OPEN); sessionStorage.removeItem(PIN_OPEN); } catch (e) { /* ignore */ }
    if (want) { let n = 0; const iv = setInterval(() => { if (clickTab(want) || ++n > 40) clearInterval(iv); }, 250); }
  }

  // =====================================================================
  // ---------- home page (/site/index): "Mano skydelis" ----------
  // =====================================================================
  // order matters: the bento grid packs tiles in this order (see .vtp-t-* in content.css)
  const HOME_WIDGETS = [["next", "Kita paskaita", "clock-o"], ["today", "Šiandienos paskaitos", "calendar"], ["exams", "Artėjantys egzaminai", "graduation-cap"], ["grades", "Nauji pažymiai", "star-o"], ["week", "Atsiskaitymai šią savaitę", "check-square-o"], ["overdue", "Vėluojantys darbai", "exclamation-circle"]];
  let homeEl = null, homeLoading = false, homeWeekOpen = false, homeWeekShift = 0;
  const isHome = () => /^\/(site\/index)?\/?$/.test(location.pathname);
  // run something as if the current semester were chosen (the student may be looking at an old one)
  function withCurrentSem(fn) {
    const keep = data.selected;
    if (data.defaultSem) data.selected = data.defaultSem;
    try { return fn(); } finally { data.selected = keep; }
  }
  // every grade we know of for this semester, from the site and from Moodle
  function gradeList() {
    return withCurrentSem(() => {
      const out = [];
      for (const s of currentSemSubjects()) {
        const code = s.code || subjectCode(s.name);
        for (const a of s.assessments || []) {
          if (a.manual) continue;
          const list = a.parts && a.parts.length ? a.parts.map((p) => [p, `${a.name} · ${p.name}`]) : [[a, a.name]];
          for (const [w] of list) {
            if (w.actual === null || w.actual === undefined) continue;
            const link = moodleLinkOf(code, a, w === a ? null : w);
            out.push({ key: `s:${code}|${a.name}|${w === a ? "" : w.name}`, grade: w.actual, title: w.name, subject: s.name, date: w.date || a.date || "", src: "site", cmid: link?.work.cmid || null });
          }
        }
        if (s.examActual !== null && s.examActual !== undefined) out.push({ key: `e:${code}`, grade: s.examActual, title: "Egzaminas", subject: s.name, date: "", src: "site" });
      }
      const siteCmids = new Set(out.map((x) => x.cmid).filter(Boolean));
      for (const w of mo()?.works || []) {
        const g = moodleGrade10(w);
        if (g === null || siteCmids.has(w.cmid)) continue;
        out.push({ key: `m:${w.cmid}`, grade: g, title: w.title, subject: moodleSubject(w), date: "", src: "moodle", url: `https://moodle.vilniustech.lt/mod/${w.module}/view.php?id=${w.cmid}` });
      }
      return out;
    });
  }
  function newGrades() {
    const list = gradeList();
    const key = data.defaultSem && semKey(data.defaultSem);
    // first time: whatever is there once the site's grades (and Moodle's) have loaded counts as seen
    if (!data.seenGrades) {
      if (homeLoading || !key || !data.semFetchedAt?.[key]) return [];
      data.seenGrades = Object.fromEntries(list.filter((g) => g.src === "site").map((g) => [g.key, g.grade])); save();
    }
    if (!data.seenMoodleInit && moodle?.status === "ok" && moodle.works) {
      for (const g of list) if (g.src === "moodle") data.seenGrades[g.key] = g.grade;
      data.seenMoodleInit = true; save();
    }
    return list.filter((g) => data.seenGrades[g.key] !== g.grade && (g.src === "site" || data.seenMoodleInit));
  }
  function markGradesSeen() {
    data.seenGrades = { ...(data.seenGrades || {}), ...Object.fromEntries(gradeList().map((g) => [g.key, g.grade])) };
    save(); renderHome();
  }

  function lecturesOn(date) {
    const tt = data.timetable;
    if (!tt?.lectures) return [];
    const ds = ymd(date);
    if (ds < tt.semStart.replace(/\./g, "-") || ds > tt.semEnd.replace(/\./g, "-")) return [];
    const dow = (date.getDay() + 6) % 7, wk = weekOf(date);
    return tt.lectures.filter((l) => l.dow === dow && (!l.week || !wk || l.week === wk)).sort((a, b) => a.start.localeCompare(b.start));
  }
  const atTime = (date, hm) => { const [h, m] = hm.split(":").map(Number); const d = new Date(date); d.setHours(h, m, 0, 0); return d; };
  const inMin = (ms) => { const m = Math.round(ms / 60000); return m < 60 ? `${m} min.` : `${Math.floor(m / 60)} val.${m % 60 ? ` ${m % 60} min.` : ""}`; };
  const shortDow = (d) => ["Pr", "An", "Tr", "Kt", "Pn", "Št", "Sk"][(d.getDay() + 6) % 7];

  // one bento tile: small label + icon, a big number (or a button) on the right
  function homeBox(id, title, icon, body, kpi, extra) {
    return el("div", { class: `vtp-tile vtp-t-${id}`, "data-w": id },
      el("div", { class: "vtp-tile-head" },
        el("i", { class: `fa fa-${icon} vtp-tile-icon` }),
        el("span", { class: "vtp-tile-title" }, title),
        kpi ? el("span", { class: "vtp-tile-kpi" + (kpi.tone ? ` vtp-kpi-${kpi.tone}` : "") }, kpi.value) : null,
        extra || null),
      el("div", { class: "vtp-tile-body" }, body));
  }
  // the big numbers in the tile corners
  function homeKpis() {
    const now = new Date(), dow = (now.getDay() + 6) % 7;
    const items = withCurrentSem(() => timelineItems());
    const week = items.filter((x) => { if (!x.date || x.kind === "graded") return false; const n = daysBetween(now, parseYmd(x.date)); return n >= -dow && n <= 6 - dow; }).length;
    const overdue = items.filter((x) => itemState(x) === "missing").length;
    const exam = items.filter((x) => (x.kind === "exam" || (x.kind === "moodle" && x.module === "quiz" && /egzamin/i.test(x.title))) && x.date && daysBetween(now, parseYmd(x.date)) >= 0)
      .map((x) => daysBetween(now, parseYmd(x.date))).sort((a, b) => a - b)[0];
    const fresh = data.seenGrades ? newGrades().length : 0;
    const lec = lecturesOn(now).filter((l) => atTime(now, l.end) > now).length;
    return {
      today: data.timetable ? { value: lec ? `liko ${lec}` : "" } : null,
      week: week ? { value: String(week) } : null,
      overdue: { value: String(overdue), tone: overdue ? "bad" : "ok" },
      exams: exam !== undefined ? { value: exam === 0 ? "šiandien" : `${exam} d.`, tone: exam <= 3 ? "bad" : "" } : null,
      grades: fresh ? { value: `+${fresh}`, tone: "new" } : null,
    };
  }

  function homeToday() {
    const now = new Date();
    if (!data.timetable) return el("div", { class: "vtp-hempty" }, homeLoading ? "Kraunamas tvarkaraštis…" : "Tvarkaraščio nepavyko užkrauti.");
    const today = lecturesOn(now);
    let next = null;
    const rows = today.map((l) => {
      const st = atTime(now, l.start), en = atTime(now, l.end);
      const state = now >= en ? "past" : now >= st ? "now" : "future";
      if (state === "future" && !next) next = l;
      return el("div", { class: `vtp-lec vtp-lec-${state}` },
        el("div", { class: "vtp-lec-time" }, `${l.start}–${l.end}`),
        el("div", { class: "vtp-lec-main" }, el("div", { class: "vtp-lec-subj" }, l.subj), el("div", { class: "vtp-lec-meta" }, [l.type, l.lecturer].filter(Boolean).join(" · "))),
        el("div", { class: "vtp-lec-room", title: l.roomLong || null }, l.room),
        el("div", { class: "vtp-lec-state" }, state === "now" ? `vyksta, liko ${inMin(en - now)}` : state === "future" && next === l ? `po ${inMin(st - now)}` : ""));
    });
    if (homeWeekOpen) return homeWeekTable();
    return el("div", {},
      today.length ? el("div", { class: "vtp-lecs" }, ...rows) : el("div", { class: "vtp-hempty" }, "Šiandien paskaitų nėra."),
      homeNextDay(now));
  }
  // the next day with lectures (within a week), shown small under today's list
  function homeNextDay(now) {
    for (let i = 1; i <= 7; i++) {
      const d = startOfDay(now); d.setDate(d.getDate() + i);
      const list = lecturesOn(d);
      if (!list.length) continue;
      const head = i === 1 ? "Rytoj" : i === 2 ? "Poryt" : WEEKDAYS[(d.getDay() + 6) % 7];
      return el("div", { class: "vtp-nextday" },
        el("div", { class: "vtp-nextday-head" }, `${head}, ${pad(d.getMonth() + 1)}-${pad(d.getDate())}`),
        ...list.map((l) => el("div", { class: "vtp-nextday-row", title: [l.type, l.lecturer, l.roomLong].filter(Boolean).join("\n") },
          el("span", { class: "vtp-nextday-time" }, `${l.start}–${l.end}`), el("span", { class: "vtp-nextday-subj" }, l.subj), el("span", { class: "vtp-nextday-room" }, l.room))));
    }
    return null;
  }
  function homeWeekTable() {
    const now = new Date();
    const monday = startOfDay(now); monday.setDate(monday.getDate() - ((now.getDay() + 6) % 7) + homeWeekShift * 7);
    const days = [...Array(5)].map((_, i) => { const d = new Date(monday); d.setDate(d.getDate() + i); return d; });
    const wk = weekOf(monday);
    return el("div", { class: "vtp-week" },
      el("div", { class: "vtp-week-nav" },
        el("button", { class: "btn btn-default btn-xs", onclick: () => { homeWeekShift--; renderHome(); } }, el("i", { class: "fa fa-angle-left" })),
        el("span", {}, `${homeWeekShift === 0 ? "Ši savaitė" : homeWeekShift === 1 ? "Kita savaitė" : homeWeekShift === -1 ? "Praėjusi savaitė" : `${ymd(days[0])} – ${ymd(days[4])}`}${wk ? ` (${wk} savaitė)` : ""}`),
        el("button", { class: "btn btn-default btn-xs", onclick: () => { homeWeekShift++; renderHome(); } }, el("i", { class: "fa fa-angle-right" }))),
      el("div", { class: "vtp-week-grid" }, ...days.map((d) => el("div", { class: "vtp-week-day" + (ymd(d) === ymd(now) ? " vtp-week-today" : "") },
        el("div", { class: "vtp-week-head" }, `${shortDow(d)} ${pad(d.getMonth() + 1)}-${pad(d.getDate())}`),
        ...(lecturesOn(d).length ? lecturesOn(d).map((l) => el("div", { class: "vtp-week-lec", title: [l.type, l.lecturer, l.roomLong].filter(Boolean).join("\n") },
          el("div", { class: "vtp-week-time" }, `${l.start}–${l.end}`), el("div", { class: "vtp-week-subj" }, l.subj), el("div", { class: "vtp-week-room" }, `${l.room}${l.type ? ` · ${l.type}` : ""}`))) : [el("div", { class: "vtp-week-none" }, "–")])))));
  }

  function homeWeek() {
    const now = new Date();
    const items = withCurrentSem(() => timelineItems());
    const dow = (now.getDay() + 6) % 7;
    const inWeek = items.filter((x) => { if (!x.date) return false; const n = daysBetween(now, parseYmd(x.date)); return n >= -dow && n <= 6 - dow && x.kind !== "graded"; })
      .sort((a, b) => (a.date + (a.time || "99")).localeCompare(b.date + (b.time || "99")));
    const overdue = items.filter((x) => itemState(x) === "missing" && daysBetween(now, parseYmd(x.date)) < -dow);
    const row = (x) => {
      const st = itemState(x), d = parseYmd(x.date);
      return el("div", { class: `vtp-hdl vtp-hdl-${st || "none"}` },
        el("div", { class: "vtp-chip" + (ymd(d) === ymd(now) ? " vtp-chip-today" : "") }, el("div", { class: "vtp-chip-dow" }, shortDow(d)), el("div", { class: "vtp-chip-day" }, String(d.getDate()))),
        x.time ? el("div", { class: "vtp-hdl-time" }, x.time.split("–").pop()) : el("div", { class: "vtp-hdl-time" }),
        el("div", { class: "vtp-hdl-main" }, el("div", { class: "vtp-hdl-title" }, x.linked || String(x.title).split(/\s+\/\s+/)[0]), el("div", { class: "vtp-hdl-sub" }, plainSubject(x.subject))),
        el("div", { class: "vtp-hdl-state" }, x.kind === "moodle" ? moodleState(x.src) : x.kind === "exam" ? el("span", { class: "vtp-pill" }, "egzaminas") : x.kind === "custom" ? (x.done ? "atlikta" : "") : ""));
    };
    return el("div", {},
      inWeek.length ? el("div", { class: "vtp-hdls" }, ...inWeek.map(row)) : el("div", { class: "vtp-hempty" }, "Šią savaitę atsiskaitymų nėra."),
      overdue.length ? el("div", { class: "vtp-hwarn" }, `Dar ${overdue.length} vėluojančių darbų iš ankstesnių savaičių. `,
        el("a", { href: "/results/site#vtp-atsiskaitymai", onclick: () => { data.tlFilter = { status: "missing" }; save(); } }, "Rodyti")) : null,
      el("div", { class: "vtp-hlinks" }, el("a", { class: "vtp-hlink", href: "/results/site#vtp-atsiskaitymai" }, "Visi atsiskaitymai")));
  }

  function homeGrades() {
    const fresh = newGrades();
    const all = gradeList();
    if (!fresh.length) {
      const last = all.filter((g) => parseYmd(g.date)).sort((a, b) => String(b.date).localeCompare(String(a.date)))[0];
      return el("div", {}, el("div", { class: "vtp-hempty" }, homeLoading ? "Tikrinami pažymiai…" : "Naujų pažymių nėra."),
        last ? el("div", { class: "vtp-hsub" }, `Paskutinis: ${last.title}, ${plainSubject(last.subject)}: `, el("strong", {}, fmt(last.grade, Number.isInteger(last.grade) ? 0 : 1)), ` (${ymd(parseYmd(last.date))})`) : null);
    }
    return el("div", {},
      el("div", { class: "vtp-hgrades" }, ...fresh.map((g) => el("div", { class: "vtp-hgrade" },
        el("div", { class: "vtp-big-grade " + (g.src === "moodle" ? "vtp-grade-moodle" : "vtp-grade-site") + (isBad(g.grade) ? " vtp-bad" : "") }, fmt(g.grade, Number.isInteger(g.grade) ? 0 : 1)),
        el("div", { class: "vtp-hdl-main" },
          el("div", { class: "vtp-hdl-title" }, g.url ? el("a", { href: g.url, target: "_blank", rel: "noopener" }, g.title) : g.title),
          el("div", { class: "vtp-hdl-sub" }, plainSubject(g.subject), g.src === "moodle" ? " · tik Moodle" : "", parseYmd(g.date) ? ` · ${ymd(parseYmd(g.date))}` : ""))))),
      el("div", { class: "vtp-hlinks" },
        el("button", { class: "vtp-hlink", type: "button", onclick: markGradesSeen }, "Pažymėti kaip matytus"),
        el("a", { class: "vtp-hlink", href: "/results/site#vtp" }, "Skaičiuoklė")));
  }

  // the next lecture that has not started yet (today or in the next two weeks)
  function homeNext() {
    if (!data.timetable) return el("div", { class: "vtp-hempty" }, homeLoading ? "Kraunamas tvarkaraštis…" : "Tvarkaraščio nepavyko užkrauti.");
    const now = new Date();
    let found = null, current = null;
    for (let i = 0; i <= 14 && !found; i++) {
      const d = startOfDay(now); d.setDate(d.getDate() + i);
      for (const l of lecturesOn(d)) {
        const st = atTime(d, l.start), en = atTime(d, l.end);
        if (st <= now && now < en) current = { l, en };
        if (st > now) { found = { l, d, st }; break; }
      }
    }
    if (!found) return el("div", { class: "vtp-hempty" }, "Artimiausiu metu paskaitų nėra.");
    const { l, d, st } = found;
    const ms = st - now, n = daysBetween(now, d);
    const when = n === 0 ? `šiandien ${l.start}` : n === 1 ? `rytoj ${l.start}` : `${whenLabel(ymd(d)).head.toLocaleLowerCase("lt-LT")} ${l.start}`;
    return el("div", { class: "vtp-hnextbox" },
      el("div", { class: "vtp-hnext-in" }, ms < 24 * 3600 * 1000 ? `po ${inMin(ms)}` : `po ${n} d.`),
      el("div", { class: "vtp-hnext-subj" }, l.subj),
      el("div", { class: "vtp-hnext-meta" }, `${when}–${l.end}`, l.type ? ` · ${l.type}` : ""),
      el("div", { class: "vtp-hnext-room" }, el("i", { class: "fa fa-map-marker" }), ` ${l.room}`, l.roomLong ? el("small", {}, ` ${l.roomLong}`) : null),
      l.lecturer ? el("div", { class: "vtp-hnext-meta" }, l.lecturer) : null,
      null);
  }

  function homeExams() {
    const now = new Date();
    const exams = withCurrentSem(() => timelineItems()).filter((x) => (x.kind === "exam" || (x.kind === "moodle" && x.module === "quiz" && /egzamin/i.test(x.title))) && x.date && daysBetween(now, parseYmd(x.date)) >= 0)
      .sort((a, b) => (a.date + (a.time || "")).localeCompare(b.date + (b.time || "")));
    if (!exams.length) return el("div", { class: "vtp-hempty" }, homeLoading ? "Kraunama…" : "Artėjančių egzaminų nėra.");
    return el("div", { class: "vtp-hexams" }, ...exams.map((x) => {
      const d = parseYmd(x.date), n = daysBetween(now, d);
      const start = (x.time || "").split("–")[0];
      const left = start && n <= 1 ? atTime(d, start) - now : null;
      return el("div", { class: "vtp-hexam" },
        el("div", { class: "vtp-hexam-in" + (n <= 3 ? " vtp-hexam-soon" : "") }, left !== null && left > 0 && left < 24 * 3600 * 1000 ? `po ${inMin(left)}` : n === 0 ? "šiandien" : n === 1 ? "rytoj" : `po ${n} d.`),
        el("div", { class: "vtp-hdl-main" }, el("div", { class: "vtp-hdl-title" }, plainSubject(x.subject)),
          el("div", { class: "vtp-hdl-sub" }, `${whenLabel(x.date).head}${start ? `, ${start}` : ""}${x.info ? ` · ${x.info}` : ""}`)));
    }));
  }

  function homeOverdue() {
    const items = withCurrentSem(() => timelineItems()).filter((x) => itemState(x) === "missing").sort((a, b) => a.date.localeCompare(b.date));
    if (!items.length) return el("div", { class: "vtp-hempty vtp-hok" }, el("i", { class: "fa fa-check" }), " Vėluojančių darbų nėra.");
    return el("div", {},
      el("div", { class: "vtp-hdls" }, ...items.map((x) => el("div", { class: "vtp-hdl vtp-hdl-missing" },
        el("div", { class: "vtp-hdl-main" },
          el("div", { class: "vtp-hdl-title" }, x.url ? el("a", { href: x.url, target: "_blank", rel: "noopener" }, x.linked || String(x.title).split(/\s+\/\s+/)[0]) : (x.linked || x.title)),
          el("div", { class: "vtp-hdl-sub" }, plainSubject(x.subject))),
        el("div", { class: "vtp-hdl-state" }, x.kind === "moodle" ? moodleState(x.src) : el("span", { class: "vtp-pill vtp-pill-bad" }, "nepadaryta"))))),
      el("div", { class: "vtp-hlinks" }, el("a", { class: "vtp-hlink", href: "/results/site#vtp-atsiskaitymai", onclick: () => { data.tlFilter = { status: "missing" }; save(); } }, "Atidaryti Atsiskaitymuose")));
  }

  // the site's announcements, news and events: hidden until the student asks for them
  function siteBlocks() {
    const col = document.querySelector("section.content .row > .col-md-9");
    const side = document.querySelector("section.content .row > .col-md-3");
    const own = col ? [...col.children].filter((n) => n !== homeEl && !n.matches(".students-timetable-box, .browser-notification, .browser-notification-explorer, .notification-student-gone")) : [];
    return { col, side, own };
  }
  function applySiteBlocks() {
    const { col, side, own } = siteBlocks();
    const show = !!data.homeOld; // "Grąžinti seną pradinio puslapio dizainą": the site's page as it was
    // CSS does the hiding (content.css, html.vtp-home-new), so blocks the site shows or loads later stay hidden too
    document.documentElement.classList.toggle("vtp-home-new", !show);
    own.forEach((n) => (n.style.display = show ? "" : "none"));
    if (side) side.style.display = show ? "" : "none";
    if (col) col.style.width = show ? "" : "100%";
    // the "Mano VILNIUS TECH" page title above the board: not needed
    const head = document.querySelector("section.content-header");
    if (head) head.style.display = show ? "" : "none";
  }

  // the toggle for the site's own news and events lives in the page footer
  function siteToggle() {
    let t = document.getElementById("vtp-site-toggle");
    if (!t) {
      t = el("button", { id: "vtp-site-toggle", class: "vtp-site-toggle", type: "button", onclick: () => { data.homeOld = !data.homeOld; save(); renderHome(); window.scrollTo(0, 0); } });
      // the footer is ul.footer-wrapper (flex, space-between): the button goes in as its last item, at the right
      // bottom right, just left of "Fundamentinių mokslų fakultetas", with the site's own "|" divider between
      const fac = document.querySelector("footer.main-footer .faculty_ft p");
      const foot = document.querySelector("footer.main-footer, footer");
      if (fac) fac.prepend(t, el("span", { class: "vtp-foot-div" }, "|"));
      else if (foot) foot.append(t); else homeEl.after(t);
      // the site's layout script sizes the page from the footer height: let it measure again
      setTimeout(() => window.dispatchEvent(new Event("resize")), 0);
    }
    t.replaceChildren(el("i", { class: `fa fa-${data.homeOld ? "th-large" : "undo"}` }), data.homeOld ? "Naudoti naują pradinio puslapio dizainą" : "Grąžinti seną pradinio puslapio dizainą");
  }
  // the whole board fits the window: the grid gets the height left between its top and the footer
  function fitHome() {
    if (!homeEl) return;
    const grid = homeEl.querySelector(".vtp-bento");
    if (!grid) return;
    if (window.innerWidth < 992 || data.homeOld) { grid.style.height = ""; return; }
    const top = grid.getBoundingClientRect().top + window.scrollY;
    const foot = document.querySelector("footer.main-footer");
    const h = window.innerHeight - top - (foot ? foot.offsetHeight : 0) - 16;
    grid.style.height = `${Math.max(480, h)}px`;
    // whatever still sticks out below the window (paddings, margins): take it off too
    const over = document.documentElement.scrollHeight - window.innerHeight;
    if (over > 0) grid.style.height = `${Math.max(480, h - over)}px`;
  }

  function renderHome() {
    if (!homeEl) return;
    if (data.homeOld) {
      homeEl.replaceChildren();
      applySiteBlocks(); siteToggle();
      const siteTt = document.querySelector(".students-timetable-box");
      if (siteTt) siteTt.style.display = "";
      return;
    }
    const body = { today: homeToday, next: homeNext, week: homeWeek, grades: homeGrades, exams: homeExams, overdue: homeOverdue };
    const kpi = homeKpis();
    const extra = { today: el("button", { class: "vtp-tile-toggle", type: "button", onclick: () => { homeWeekOpen = !homeWeekOpen; homeWeekShift = 0; renderHome(); } }, homeWeekOpen ? "Šiandien" : "Visa savaitė"),
      grades: kpi.grades ? el("button", { class: "vtp-tile-toggle", type: "button", title: "Pažymėti kaip matytus", onclick: markGradesSeen }, el("i", { class: "fa fa-check" }), " Matyta") : null };
    homeEl.replaceChildren(
      el("div", { class: "vtp-bento" }, ...HOME_WIDGETS.map(([id, title, icon]) =>
        homeBox(id, id === "today" && homeWeekOpen ? "Savaitės tvarkaraštis" : title, icon, body[id](), id === "today" && homeWeekOpen ? null : kpi[id], extra[id]))));
    applySiteBlocks();
    siteToggle();
    fitHome();
    // the site's own timetable box shows the same as "Šiandienos paskaitos"
    const siteTt = document.querySelector(".students-timetable-box");
    if (siteTt) siteTt.style.display = "none";
  }

  async function setupHome() {
    if (!isHome()) return;
    const col = document.querySelector("section.content .row > .col-md-9") || document.querySelector("section.content");
    if (!col) return;
    homeEl = el("div", { id: "vtp-home", class: "vtp-bento-a" });
    col.prepend(homeEl);
    renderHome();
    homeLoading = true;
    try {
      // lectures: once a day
      if (!data.timetable || Date.now() - (data.timetable.at || 0) > 24 * 3600 * 1000) {
        try { data.timetable = { ...(await fetchTimetable()), at: Date.now() }; save(); } catch (e) { /* keep the old copy */ }
        renderHome();
      }
      // grades and deadlines of the current semester: when older than 30 min
      const key = data.defaultSem && semKey(data.defaultSem);
      const at = key && data.semFetchedAt?.[key];
      if (!at || Date.now() - at > 30 * 60 * 1000 || !data.semLists?.[key]) {
        const keep = data.selected;
        if (data.defaultSem) data.selected = data.defaultSem;
        try { await refreshAll(); await loadDeadlines(); } finally { data.selected = keep; save(); }
      }
      syncMoodle(false);
    } finally { homeLoading = false; renderHome(); }
    chrome.storage.onChanged?.addListener((ch, area) => { if (area === "local" && ch[MOODLE_KEY]) renderHome(); });
    window.addEventListener("resize", fitHome);
    setTimeout(fitHome, 500); setTimeout(fitHome, 2000); // the site's own layout script resizes the page after load
    setInterval(renderHome, 60 * 1000); // "po 25 min." keeps counting
  }

  // ---------- boot ----------
  async function boot() {
    await load();
    await loadMoodleCache();
    readWeekAnchor();
    setupPins();
    setupHome();
    // the timetable page loads its "Mano šio semestro" part later
    if (location.pathname.startsWith("/timetable")) {
      const mo2 = new MutationObserver(() => injectTimetableButton());
      mo2.observe(document.body, { childList: true, subtree: true });
      injectTimetableButton();
    }
    if (!injectTab()) {
      // tabs may be rendered later
      const mo = new MutationObserver(() => { if (injectTab()) mo.disconnect(); });
      mo.observe(document.body, { childList: true, subtree: true });
      setTimeout(() => mo.disconnect(), 15000);
    }
  }

  boot();
})();

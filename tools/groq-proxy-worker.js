/* =========================================================
   groq-proxy-worker.js – the Recycling Counter's small Cloudflare server
   ---------------------------------------------------------
   1. Keeps the Groq key secret: the app sends its request to "/", this adds
      the key and passes it on to Groq unchanged.
   2. Collects corrections (shared learning): the app reports each scan and
      each correction; they are stored in a D1 database.
   3. Turns corrections into lessons: when enough different people make the
      same correction, it becomes a short rule that the app adds to the AI's
      instructions for every user.
      Both counters learn: kind = "recycling" or "people". For the People
      Counter no pictures are ever stored, only a few words about what was
      corrected and roughly where in the photo.
   4. An admin page at /admin to see corrections, lessons and the correction
      rate over time, and to switch lessons on or off.

   Settings (Worker → Settings → Variables and Secrets):
     GROQ_API_KEY    (Secret)  your key from console.groq.com/keys
     ALLOWED_ORIGIN  (Text)    the site(s) allowed to use it, separated by commas,
                               e.g. https://lyanaberawoh.github.io
     ADMIN_KEY       (Secret)  the password for the /admin page
     LESSON_MIN      (Text)    optional: how many different people must agree
                               before a correction becomes a lesson (default 3)
   Binding (Worker → Settings → Bindings):
     DB              D1 database "recycle-feedback" (tables: see tools/feedback-schema.sql)
   ========================================================= */

const MAX_EVENTS = 40; // corrections in one report
const MAX_IMAGE = 60000; // characters of one item picture (a small JPEG)
const MAX_LESSONS = 30;
const ACTIONS = ["relabel", "remove", "add", "confirm", "restore"];
const KINDS = ["recycling", "people"];
// where in the photo a missed person was added (People Counter)
const PLACES = {
  "left-edge": "at the left edge of the photo",
  "right-edge": "at the right edge of the photo",
  "top-edge": "near the top of the photo",
  "bottom-edge": "near the bottom of the photo",
  background: "small and far away in the background",
  middle: "in the middle of groups, behind or between other people",
};
const kindOf = (value) => (KINDS.includes(value) ? value : "recycling");

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const origin = request.headers.get("Origin") || "";
    const allowed = (env.ALLOWED_ORIGIN || "")
      .split(",")
      .map((s) => s.trim().replace(/\/+$/, ""))
      .filter(Boolean);
    const cors = {
      "Access-Control-Allow-Origin": origin || "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, X-Admin-Key",
      Vary: "Origin",
    };
    const reply = (body, status = 200) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { ...cors, "Content-Type": "application/json" },
      });
    const fromOurSite = () => !allowed.length || allowed.includes(origin);

    try {
      if (request.method === "OPTIONS") return new Response(null, { headers: cors });

      // ---------- admin page and its data (password-protected) ----------
      if (url.pathname === "/admin") {
        return new Response(ADMIN_PAGE, {
          headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" },
        });
      }
      if (url.pathname.startsWith("/admin/api/")) {
        if (!env.ADMIN_KEY) return reply({ error: { message: "ADMIN_KEY is not set in the worker" } }, 500);
        if (!sameText(request.headers.get("X-Admin-Key") || "", env.ADMIN_KEY)) {
          return reply({ error: { message: "Wrong admin password" } }, 401);
        }
        if (!env.DB) return reply({ error: { message: "The DB database is not connected" } }, 500);
        if (url.pathname === "/admin/api/summary" && request.method === "GET") {
          return reply(await adminSummary(env, kindOf(url.searchParams.get("kind"))));
        }
        if (url.pathname === "/admin/api/lesson" && request.method === "POST") {
          const { key, status } = await request.json();
          if (typeof key !== "string" || !["auto", "on", "off"].includes(status)) {
            return reply({ error: { message: "Bad lesson update" } }, 400);
          }
          if (status === "auto") {
            await env.DB.prepare("DELETE FROM lesson_status WHERE lesson_key = ?").bind(key).run();
          } else {
            await env.DB.prepare(
              "INSERT INTO lesson_status (lesson_key, status, updated) VALUES (?, ?, ?) " +
                "ON CONFLICT(lesson_key) DO UPDATE SET status = excluded.status, updated = excluded.updated",
            )
              .bind(key, status, now())
              .run();
          }
          return reply({ ok: true });
        }
        if (url.pathname === "/admin/api/delete" && request.method === "POST") {
          const { id } = await request.json();
          await env.DB.prepare("DELETE FROM feedback WHERE id = ?").bind(Number(id)).run();
          return reply({ ok: true });
        }
        return reply({ error: { message: "Not found" } }, 404);
      }

      // ---------- quick check that the worker is running ----------
      if (url.pathname === "/health") {
        return reply({ ok: true, database: Boolean(env.DB), key: Boolean(env.GROQ_API_KEY) });
      }

      // opening the worker's address in a browser: a quick sign that it is working
      if (request.method === "GET" && url.pathname === "/") {
        return reply({ error: { message: "Use POST" } }, 405);
      }

      // everything below is for the app only
      if (!fromOurSite()) {
        return reply({ error: { message: `Not allowed: add ${origin} to ALLOWED_ORIGIN` } }, 403);
      }

      // ---------- shared lessons for the AI ----------
      if (url.pathname === "/lessons" && request.method === "GET") {
        if (!env.DB) return reply({ lessons: [] });
        const kind = kindOf(url.searchParams.get("kind"));
        const lessons = (await lessonCandidates(env, kind)).filter((l) => l.active);
        return reply({ lessons: lessons.slice(0, MAX_LESSONS).map((l) => l.text) });
      }

      // ---------- a scan happened (for the correction rate) ----------
      if (url.pathname === "/scan" && request.method === "POST") {
        if (!env.DB) return reply({ ok: false, reason: "no database" });
        const body = await readJson(request, 4000);
        await env.DB.prepare(
          "INSERT OR IGNORE INTO scans (id, created, client, model, items, kind) VALUES (?, ?, ?, ?, ?, ?)",
        )
          .bind(
            text(body.scan_id, 64),
            now(),
            text(body.client, 64),
            text(body.model, 80),
            whole(body.items),
            kindOf(body.kind),
          )
          .run();
        return reply({ ok: true });
      }

      // ---------- corrections and confirmations ----------
      if (url.pathname === "/feedback" && request.method === "POST") {
        if (!env.DB) return reply({ ok: false, reason: "no database" });
        const body = await readJson(request, 2_000_000);
        const events = (Array.isArray(body.events) ? body.events : []).slice(0, MAX_EVENTS);
        const insert = env.DB.prepare(
          "INSERT INTO feedback (created, scan_id, client, action, ai_label, ai_type, ai_size, ai_description, user_label, image, kind, place) " +
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        );
        const kind = kindOf(body.kind);
        const rows = [];
        for (const e of events) {
          if (!ACTIONS.includes(e.action)) continue;
          // never a picture from the People Counter
          const image =
            kind === "recycling" &&
            typeof e.image === "string" &&
            e.image.startsWith("data:image/jpeg;base64,") &&
            e.image.length <= MAX_IMAGE
              ? e.image
              : null;
          rows.push(
            insert.bind(
              now(),
              text(body.scan_id, 64),
              text(body.client, 64),
              e.action,
              text(e.ai_label, 40),
              text(e.ai_type, 40),
              text(e.ai_size, 20),
              text(e.ai_description, 80),
              text(e.user_label, 40),
              image,
              kind,
              PLACES[e.place] ? e.place : null,
            ),
          );
        }
        if (rows.length) await env.DB.batch(rows);
        return reply({ ok: true, saved: rows.length });
      }

      // ---------- the Groq proxy (as before) ----------
      if (url.pathname === "/" && request.method === "POST") {
        if (!env.GROQ_API_KEY) {
          return reply({ error: { message: "GROQ_API_KEY is missing in the worker settings" } }, 500);
        }
        // pass the request on as it is (not unpacked: that saves Cloudflare computer time)
        const answer = await fetch("https://api.groq.com/openai/v1/chat/completions", {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${env.GROQ_API_KEY}` },
          body: request.body,
        });
        return new Response(answer.body, {
          status: answer.status,
          headers: { ...cors, "Content-Type": "application/json" },
        });
      }

      return reply({ error: { message: "Not found" } }, 404);
    } catch (error) {
      return reply({ error: { message: `Worker error: ${error.message}` } }, 502);
    }
  },
};

/* ---------- helpers ---------- */

const now = () => new Date().toISOString();
const text = (value, max) => String(value ?? "").trim().slice(0, max);
const whole = (value) => Math.max(0, Math.min(200, Math.round(Number(value) || 0)));

async function readJson(request, maxBytes) {
  const raw = await request.text();
  if (raw.length > maxBytes) throw new Error("request too large");
  return JSON.parse(raw || "{}");
}

/** Compare two passwords without leaking how much of them matched. */
function sameText(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/**
 * Every possible lesson: the same correction of the same kind of item, with how many
 * different people made it. A lesson is active when enough people agree (LESSON_MIN),
 * unless the admin switched it off, or when the admin switched it on.
 */
async function lessonStatus(env) {
  return new Map(
    (await env.DB.prepare("SELECT lesson_key, status FROM lesson_status").all()).results.map((r) => [
      r.lesson_key,
      r.status,
    ]),
  );
}

async function lessonCandidates(env, kind = "recycling") {
  if (kind === "people") return peopleLessons(env);
  const min = Math.max(1, Number(env.LESSON_MIN) || 3);
  const { results } = await env.DB.prepare(
    "SELECT action, lower(trim(ai_description)) AS item, ai_label, user_label, " +
      "COUNT(DISTINCT client) AS people, COUNT(*) AS times, MAX(created) AS last " +
      "FROM feedback WHERE action IN ('relabel', 'remove') AND trim(ai_description) <> '' " +
      "AND COALESCE(kind, 'recycling') = 'recycling' " +
      "GROUP BY action, item, ai_label, user_label",
  ).all();
  const status = await lessonStatus(env);
  const lessons = [];
  for (const r of results) {
    if (r.action === "relabel" && (!r.user_label || r.user_label === r.ai_label)) continue;
    const key = [r.action, r.item, r.ai_label, r.user_label].join("|");
    const set = status.get(key) || "auto";
    const lessonText =
      r.action === "relabel"
        ? `Items like "${r.item}" should be labelled ${r.user_label}, not ${r.ai_label || "Other"} (corrected by ${r.people} ${r.people === 1 ? "person" : "people"}).`
        : `Do not box things like "${r.item}": people removed them as not being items (${r.people} ${r.people === 1 ? "person" : "people"}).`;
    lessons.push({
      key,
      text: lessonText,
      action: r.action,
      item: r.item,
      ai_label: r.ai_label,
      user_label: r.user_label,
      people: r.people,
      times: r.times,
      last: r.last,
      status: set,
      active: set === "on" || (set === "auto" && r.people >= min),
    });
  }
  // the same item corrected to different labels: keep only the one most people agree on
  const best = new Map();
  for (const l of lessons) {
    if (!l.active) continue;
    const other = best.get(l.item);
    if (!other || l.people > other.people) best.set(l.item, l);
  }
  for (const l of lessons) if (l.active && best.get(l.item) !== l && l.status !== "on") l.active = false;
  lessons.sort((a, b) => b.people - a.people || b.times - a.times);
  return lessons;
}

/**
 * People Counter lessons, from three kinds of correction:
 *   remove  – "things like X are not people" (users removed boxes the AI called people)
 *   restore – "things like X are people" (users put back boxes the second check rejected)
 *   add     – "people are often missed at/in PLACE" (users added missed people there)
 */
async function peopleLessons(env) {
  const min = Math.max(1, Number(env.LESSON_MIN) || 3);
  const status = await lessonStatus(env);
  const things = (
    await env.DB.prepare(
      "SELECT action, lower(trim(ai_description)) AS item, COUNT(DISTINCT client) AS people, " +
        "COUNT(*) AS times, MAX(created) AS last FROM feedback " +
        "WHERE kind = 'people' AND action IN ('remove', 'restore') AND trim(ai_description) <> '' " +
        "GROUP BY action, item",
    ).all()
  ).results;
  const places = (
    await env.DB.prepare(
      "SELECT 'add' AS action, place AS item, COUNT(DISTINCT client) AS people, COUNT(*) AS times, " +
        "MAX(created) AS last FROM feedback WHERE kind = 'people' AND action = 'add' AND place IS NOT NULL " +
        "GROUP BY place",
    ).all()
  ).results;
  const by = (n) => `${n} ${n === 1 ? "person" : "people"}`;
  const lessons = [...things, ...places].map((r) => {
    const key = ["people", r.action, r.item].join("|");
    const set = status.get(key) || "auto";
    const lessonText =
      r.action === "remove"
        ? `Things like "${r.item}" are not people: do not count them (removed by ${by(r.people)}).`
        : r.action === "restore"
          ? `Things like "${r.item}" ARE real people: count them (put back by ${by(r.people)}).`
          : `People are often missed ${PLACES[r.item]}: look there carefully (${by(r.people)} added missed people there).`;
    return {
      key,
      text: lessonText,
      action: r.action,
      item: r.item,
      people: r.people,
      times: r.times,
      last: r.last,
      status: set,
      active: set === "on" || (set === "auto" && r.people >= min),
    };
  });
  // the same thing both removed and put back: keep the side more people agree on
  for (const l of lessons) {
    if (l.action === "add" || !l.active || l.status === "on") continue;
    const other = lessons.find(
      (o) => o !== l && o.item === l.item && o.action !== "add" && o.active && o.people > l.people,
    );
    if (other) l.active = false;
  }
  lessons.sort((a, b) => b.people - a.people || b.times - a.times);
  return lessons;
}

async function adminSummary(env, kind = "recycling") {
  // only this counter's rows (rows from before v24 have no kind: they are recycling)
  const scansOf = `(SELECT * FROM scans WHERE COALESCE(kind, 'recycling') = '${kind}')`;
  const feedbackOf = `(SELECT * FROM feedback WHERE COALESCE(kind, 'recycling') = '${kind}')`;
  const one = async (sql) => (await env.DB.prepare(sql).first()) || {};
  const totals = {
    ...(await one(`SELECT COUNT(*) AS scans, COALESCE(SUM(items), 0) AS items, COUNT(DISTINCT client) AS people FROM ${scansOf}`)),
    ...(await one(
      "SELECT SUM(action = 'relabel') AS relabels, SUM(action = 'remove') AS removals, " +
        "SUM(action = 'add') AS additions, SUM(action = 'restore') AS restores, SUM(action = 'confirm') AS confirmed FROM " +
        feedbackOf,
    )),
  };
  const weeks = (
    await env.DB.prepare(
      "SELECT w.week, w.scans, w.items, COALESCE(f.corrections, 0) AS corrections, COALESCE(f.confirmed, 0) AS confirmed FROM " +
        `(SELECT strftime('%Y-W%W', created) AS week, COUNT(*) AS scans, SUM(items) AS items FROM ${scansOf} GROUP BY week) w ` +
        "LEFT JOIN (SELECT strftime('%Y-W%W', created) AS week, SUM(action IN ('relabel','remove','add','restore')) AS corrections, " +
        `SUM(action = 'confirm') AS confirmed FROM ${feedbackOf} GROUP BY week) f ON f.week = w.week ORDER BY w.week`,
    ).all()
  ).results;
  const recent = (
    await env.DB.prepare(
      "SELECT id, created, action, ai_label, ai_type, ai_size, ai_description, user_label, image, place FROM " +
        feedbackOf +
        " WHERE action <> 'confirm' ORDER BY id DESC LIMIT 60",
    ).all()
  ).results;
  return {
    totals,
    weeks,
    kind,
    lessons: await lessonCandidates(env, kind),
    lessonMin: Math.max(1, Number(env.LESSON_MIN) || 3),
    recent,
  };
}

/* ---------- the admin page (data comes from /admin/api/*, with the password) ---------- */

const ADMIN_PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Counter app – learning admin</title>
<style>
:root{--forest:#28430a;--olive:#507b00;--lime:#a7d930;--ink:#1b2a0a;--muted:#5b6a45;--line:#dde5c8;--bg:#fbfcf6;--panel:#f1f5e4}
*{box-sizing:border-box}body{margin:0;font:15px/1.5 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;color:var(--ink);background:var(--bg)}
header{background:var(--forest);color:#fff;padding:20px 24px;border-bottom:5px solid var(--lime)}header h1{margin:0;font-size:22px}header p{margin:4px 0 0;color:#d9e8bd}
main{max-width:1100px;margin:0 auto;padding:20px 24px 60px}
section{background:#fff;border:1px solid var(--line);border-radius:14px;padding:18px 20px;margin-top:18px}
h2{margin:0 0 10px;font-size:18px}
.cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:12px}
.card{background:var(--panel);border-radius:12px;padding:12px 14px}.card b{display:block;font-size:28px;line-height:1.1}.card span{color:var(--muted);font-size:13px}
table{width:100%;border-collapse:collapse;font-size:14px}th,td{text-align:left;padding:7px 8px;border-bottom:1px solid var(--line);vertical-align:top}th{color:var(--muted);font-weight:600}
.wrap{overflow-x:auto}
button,select,input{font:inherit}button{min-height:36px;padding:0 14px;border-radius:10px;border:1px solid var(--line);background:#fff;cursor:pointer}
button.primary{background:var(--forest);color:#fff;border-color:var(--forest)}
input[type=password]{min-height:40px;padding:0 12px;border:1px solid var(--line);border-radius:10px;width:260px;max-width:100%}
.on{color:var(--olive);font-weight:700}.off{color:#9a4a12}.muted{color:var(--muted)}
img.thumb{width:48px;height:48px;object-fit:cover;border-radius:6px;display:block}
.bar{height:10px;background:var(--line);border-radius:5px;overflow:hidden;min-width:80px}.bar i{display:block;height:100%;background:var(--olive)}
#error{color:#9a4a12;font-weight:600}
.switch{display:inline-flex;gap:4px;padding:4px;background:var(--panel);border-radius:12px;margin-top:14px}.switch button{border:0;background:transparent;font-weight:700}.switch button[aria-pressed=true]{background:var(--forest);color:#fff}
</style>
</head>
<body>
<header><h1>Shared learning</h1><p>Corrections from users, the lessons the AI is given, and how often people still need to correct it.</p></header>
<main>
<section id="login">
<h2>Admin password</h2>
<form id="login-form"><label for="key" class="muted">The ADMIN_KEY set in the Cloudflare worker</label><br><input id="key" type="password" autocomplete="current-password" required> <button class="primary">Open</button></form>
<p id="error" role="alert"></p>
</section>
<div id="content" hidden>
<div class="switch" role="group" aria-label="Counter"><button type="button" data-kind="recycling" aria-pressed="true">Recycling Counter</button><button type="button" data-kind="people" aria-pressed="false">People Counter</button></div>
<section><h2>Totals</h2><div class="cards" id="cards"></div></section>
<section><h2>Correction rate by week</h2><p class="muted" id="rate-note">Corrections (relabelled, removed or added items) per item scanned. Falling over time means the AI is improving.</p><div class="wrap"><table><thead><tr><th>Week</th><th>Scans</th><th id="items-head">Items</th><th>Corrections</th><th>Confirmed</th><th>Correction rate</th></tr></thead><tbody id="weeks"></tbody></table></div></section>
<section><h2>Lessons</h2><p class="muted" id="lesson-note"></p><div class="wrap"><table><thead><tr><th>Lesson</th><th>People</th><th>Sent to the AI?</th><th>Setting</th></tr></thead><tbody id="lessons"></tbody></table></div></section>
<section><h2>Recent corrections</h2><p class="muted" id="recent-note">Pictures appear only for users who agreed to share them. Delete a row that is wrong or silly.</p><div class="wrap"><table><thead><tr><th></th><th>When</th><th>What happened</th><th>AI said</th><th>User said</th><th></th></tr></thead><tbody id="recent"></tbody></table></div></section>
</div>
</main>
<script>
const $ = (id) => document.getElementById(id);
let key = sessionStorage.getItem("rc-admin") || "";
let kind = sessionStorage.getItem("rc-kind") === "people" ? "people" : "recycling";
const PLACES = { "left-edge": "left edge", "right-edge": "right edge", "top-edge": "top", "bottom-edge": "bottom", background: "far in the background", middle: "in a group, behind others" };
document.querySelectorAll("[data-kind]").forEach((b) => b.addEventListener("click", () => { kind = b.dataset.kind; sessionStorage.setItem("rc-kind", kind); load(); }));
const api = async (path, body) => {
  const r = await fetch(path, { method: body ? "POST" : "GET", headers: { "X-Admin-Key": key, "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
  const data = await r.json();
  if (!r.ok) throw new Error((data.error && data.error.message) || "Error " + r.status);
  return data;
};
const cell = (row, value) => { const td = document.createElement("td"); if (value instanceof Node) td.append(value); else td.textContent = value ?? ""; row.append(td); return td; };
const pct = (a, b) => (b ? Math.round((a / b) * 100) + "%" : "–");
async function load() {
  let data;
  try { data = await api("/admin/api/summary?kind=" + kind); }
  catch (e) { $("error").textContent = e.message; $("content").hidden = true; return; }
  $("error").textContent = ""; $("login").hidden = true; $("content").hidden = false;
  const people = kind === "people";
  document.querySelectorAll("[data-kind]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.kind === kind)));
  $("items-head").textContent = people ? "People counted" : "Items";
  $("rate-note").textContent = people ? "Corrections (boxes removed, put back or added) per person counted. Falling over time means the AI is improving." : "Corrections (relabelled, removed or added items) per item scanned. Falling over time means the AI is improving.";
  $("recent-note").textContent = people ? "No pictures of people are ever stored: only a few words about the box and where in the photo it was. Delete a row that is wrong or silly." : "Pictures appear only for users who agreed to share them. Delete a row that is wrong or silly.";
  const t = data.totals;
  const corr = (t.relabels || 0) + (t.removals || 0) + (t.additions || 0) + (t.restores || 0);
  const cards = [["Scans", t.scans], [people ? "People counted" : "Items scanned", t.items], ["Devices", t.people], ["Corrections", corr], [people ? "Counts confirmed" : "Confirmed items", t.confirmed || 0], ["Correction rate", pct(corr, t.items)]];
  $("cards").replaceChildren(...cards.map(([label, value]) => { const d = document.createElement("div"); d.className = "card"; const b = document.createElement("b"); b.textContent = value ?? 0; const s = document.createElement("span"); s.textContent = label; d.append(b, s); return d; }));
  $("weeks").replaceChildren(...data.weeks.map((w) => { const r = document.createElement("tr"); cell(r, w.week); cell(r, w.scans); cell(r, w.items); cell(r, w.corrections); cell(r, w.confirmed); const bar = document.createElement("div"); bar.className = "bar"; const i = document.createElement("i"); i.style.width = Math.min(100, w.items ? (w.corrections / w.items) * 100 : 0) + "%"; bar.append(i); const td = cell(r, pct(w.corrections, w.items)); td.append(bar); return r; }));
  if (!data.weeks.length) $("weeks").innerHTML = '<tr><td colspan="6" class="muted">No scans yet.</td></tr>';
  $("lesson-note").textContent = "A correction becomes a lesson when " + data.lessonMin + " or more different devices make it. Always = send it now; Never = never send it; Automatic = follow that rule.";
  $("lessons").replaceChildren(...data.lessons.map((l) => {
    const r = document.createElement("tr"); cell(r, l.text.replace(/ \\([^()]*\\)\\.?$/, ".")); cell(r, l.people);
    const s = cell(r, l.active ? "Yes" : "No"); s.className = l.active ? "on" : "muted";
    const sel = document.createElement("select"); [["auto", "Automatic"], ["on", "Always"], ["off", "Never"]].forEach(([v, n]) => { const o = document.createElement("option"); o.value = v; o.textContent = n; o.selected = l.status === v; sel.append(o); });
    sel.setAttribute("aria-label", "Setting for this lesson");
    sel.addEventListener("change", async () => { await api("/admin/api/lesson", { key: l.key, status: sel.value }); load(); });
    cell(r, sel); return r; }));
  if (!data.lessons.length) $("lessons").innerHTML = '<tr><td colspan="4" class="muted">No corrections yet.</td></tr>';
  const words = people
    ? { remove: "Removed (not a person)", restore: "Put back (is a person)", add: "Added a missed person" }
    : { relabel: "Relabelled", remove: "Removed (not an item)", add: "Added a missed item" };
  $("recent").replaceChildren(...data.recent.map((f) => {
    const r = document.createElement("tr");
    if (f.image) { const im = new Image(); im.src = f.image; im.alt = "Item picture"; im.className = "thumb"; cell(r, im); } else cell(r, "");
    cell(r, new Date(f.created).toLocaleString()); cell(r, words[f.action] || f.action);
    cell(r, [f.ai_label, f.ai_type, f.ai_size, f.ai_description && "“" + f.ai_description + "”", f.place && PLACES[f.place]].filter(Boolean).join(" · "));
    cell(r, f.user_label || (f.action === "remove" ? (people ? "not a person" : "not an item") : ""));
    const del = document.createElement("button"); del.textContent = "Delete"; del.addEventListener("click", async () => { if (!confirm("Delete this correction?")) return; await api("/admin/api/delete", { id: f.id }); load(); }); cell(r, del);
    return r; }));
  if (!data.recent.length) $("recent").innerHTML = '<tr><td colspan="6" class="muted">No corrections yet.</td></tr>';
}
$("login-form").addEventListener("submit", (e) => { e.preventDefault(); key = $("key").value; sessionStorage.setItem("rc-admin", key); load(); });
if (key) load();
</script>
</body>
</html>`;

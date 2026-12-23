/* =========================================================
   people-counter.js – the People Counter tab
   ---------------------------------------------------------
   Counts the people in a photo of a room or a crowd, with the same
   Groq vision model and Cloudflare worker as the Recycling Counter.

   How each person is counted once:
     1. The AI is asked for ONE box per person, around the head
        (heads hardly overlap, even in a crowd, unlike whole bodies).
     2. Boxes that cover the same spot are merged (see mergeRepeats),
        in case the AI marks one person twice.
     3. The user can tap a box to stop counting it, or add a person
        the AI missed.

   Everyone is counted the same way: the AI is not asked about anyone's
   gender, age or identity, and photos of people are never saved or
   sent to the shared-learning database.
   ========================================================= */

const PeopleCounter = (() => {
  const $ = (id) => document.getElementById(id);
  // Two requests per photo must fit Groq's free plan (about 8,000 tokens a minute, each picture
  // about 2,000 plus the room kept for the answer), so the answers are kept short.
  const OUTPUT_TOKENS = 2400; // room for about 100 short boxes
  const CHECK_TOKENS = 200;
  const MAX_PEOPLE = 100;
  const MIN_SURE = 0.4; // boxes the AI itself is less sure of than this are dropped
  const MAX_CHECK = 36; // the second look checks up to 36 boxes (a 6 × 6 sheet)

  let photo = null; // the loaded <img>
  let people = []; // [{ box: {x, y, w, h} in 0–1, byHand, removed }]
  let aiTotal = 0; // the AI's own count, which may include people too small to box
  let adding = false;

  /* ---------- the AI connection: the same one the Recycling Counter uses ---------- */

  function connection() {
    const config = window.APP_CONFIG || {};
    const ai = {
      serverUrl: (config.aiServerUrl || "").trim(),
      apiKey: (config.groqApiKey || "").trim(),
      model: (config.aiModel || "").trim() || "qwen/qwen3.8-27b",
    };
    const builtIn = Boolean(ai.serverUrl || ai.apiKey);
    if (!builtIn || new URLSearchParams(location.search).has("settings")) {
      try {
        Object.assign(ai, JSON.parse(localStorage.getItem("recycling-ai-groq") || "{}"));
      } catch (error) {
        // no saved settings
      }
    }
    if (ai.serverUrl) ai.apiKey = "";
    return ai;
  }
  const ready = (ai) => Boolean((ai.serverUrl || ai.apiKey) && ai.model);

  /* ---------- asking the AI ---------- */

  function instructions() {
    return [
      "You count people in photos of rooms and crowds.",
      "Find EVERY person in the LAST picture: adults and children; standing, sitting or lying down;",
      "facing the camera, side-on or seen from behind; near or far; partly hidden behind other people or things.",
      "Count everyone in exactly the same way. Do not judge or mention anyone's gender, age, race or identity.",
      "Do NOT count people who are only pictures: posters, screens, photos, paintings, statues, mannequins, dolls, reflections in mirrors or windows.",
      "Only box a person you can really see: a face, hair or a head on a body.",
      "These are NOT people: chairs and chair backs, monitors and computers, bags, coats or clothes on chairs, dark shapes, shadows, gaps under desks.",
      "When you are not sure something is a person, leave it out.",
      "Give ONE box per person, tightly around their HEAD (head and hair).",
      "If a person's head cannot be seen but their body clearly can, box the part of them that can be seen.",
      "Never give two boxes for the same person, and never one box for two people.",
      "The photo is exactly 1000 x 1000 pixels. Grey bars at the edges are padding: never box them.",
      "Each box is [x_min, y_min, x_max, y_max, sure] in pixels of this 1000 x 1000 photo",
      "(0,0 is the top-left corner, 1000,1000 the bottom-right corner); sure is how sure you are",
      "that it is a real person, from 0 to 1.",
      `List at most ${MAX_PEOPLE} boxes. "total" is your count of all the people in the photo,`,
      "including any too small or too hidden to box.",
      "Reply with JSON only, in exactly this shape:",
      '{"people":[[x_min,y_min,x_max,y_max,0.95],[x_min,y_min,x_max,y_max,0.8]],"total":2}',
      'If there are no people, reply {"people":[],"total":0}.',
    ].join("\n");
  }

  function buildRequest(photoUrl, model) {
    const request = {
      model,
      messages: [
        { role: "system", content: instructions() },
        {
          role: "user",
          content: [
            { type: "text", text: "Find and box every person in this photo:" },
            { type: "image_url", image_url: { url: photoUrl } },
          ],
        },
      ],
      response_format: { type: "json_object" },
      temperature: 0.1,
      max_completion_tokens: OUTPUT_TOKENS,
    };
    if (/qwen/i.test(model)) request.reasoning_effort = "none";
    return request;
  }

  /** The reply's boxes, in fractions of the photo, and the AI's own total. */
  function readPeople(data, square) {
    let reply;
    const text = String(data?.choices?.[0]?.message?.content || "")
      .replace(/<think>[\s\S]*?<\/think>/g, "")
      .trim()
      .replace(/^```(?:json)?\s*|\s*```$/g, "");
    try {
      reply = JSON.parse(text);
    } catch (error) {
      const match = text.match(/\{[\s\S]*\}/);
      try {
        reply = JSON.parse(match ? match[0] : "");
      } catch (again) {
        throw new Error("the AI's reply was not readable");
      }
    }
    const list = Array.isArray(reply) ? reply : reply.people || reply.items || [];
    const boxes = [];
    let unsure = 0;
    for (const entry of list.slice(0, MAX_PEOPLE + 20)) {
      // accept [x1, y1, x2, y2, sure] or { bbox_2d: [...], confidence }
      const found = Array.isArray(entry)
        ? { bbox_2d: entry.slice(0, 4), confidence: entry[4] }
        : entry;
      const sure = Number(found.confidence ?? found.sure);
      if (Number.isFinite(sure) && sure < MIN_SURE) {
        unsure++;
        continue;
      }
      const box = AiDetector.toBox(found, square);
      if (box) boxes.push(box);
    }
    const total = Math.round(Number(reply.total ?? reply.count));
    return {
      boxes,
      unsure,
      total: Number.isFinite(total) && total >= 0 ? total : boxes.length,
    };
  }

  /** How much two boxes overlap: shared area ÷ the smaller box's area (0–1). */
  function overlap(a, b) {
    const w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
    const h = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
    if (w <= 0 || h <= 0) return 0;
    return (w * h) / Math.min(a.w * a.h, b.w * b.h);
  }

  /**
   * Count each person once: when two boxes mostly cover the same spot (60% or more of the
   * smaller one), it is the same person marked twice, so only one box is kept.
   * Returns the boxes kept and how many repeats were dropped.
   */
  function mergeRepeats(boxes) {
    const kept = [];
    for (const box of boxes) {
      if (!kept.some((k) => overlap(k, box) >= 0.6)) kept.push(box);
    }
    return { kept, dropped: boxes.length - kept.length };
  }

  /**
   * Reading order: row by row from the top, left to right within a row, so the numbers are
   * easy to follow. A person joins the current row when their head is less than about two
   * thirds of a head's height lower than the row's first person.
   */
  function inReadingOrder(boxes) {
    const heights = boxes.map((b) => b.h).sort((a, b) => a - b);
    const gap = 0.65 * (heights[Math.floor(heights.length / 2)] || 0.1);
    const middle = (b) => b.y + b.h / 2;
    const rows = [];
    for (const box of [...boxes].sort((a, b) => middle(a) - middle(b))) {
      const row = rows.at(-1);
      if (row && middle(box) - middle(row[0]) < gap) row.push(box);
      else rows.push([box]);
    }
    return rows.flatMap((row) => row.sort((a, b) => a.x - b.x));
  }

  /* ---------- the second look: is each marked spot really a person? ---------- */

  /**
   * One picture with a numbered close-up of every box (a little wider than the box, so a
   * head shows with its shoulders). Up to 36 close-ups, on a 1000 × 1000 sheet.
   */
  function closeUpSheet(boxes) {
    const side = Math.ceil(Math.sqrt(boxes.length));
    const tile = Math.floor(1000 / side);
    const sheet = document.createElement("canvas");
    sheet.width = sheet.height = tile * side;
    const ctx = sheet.getContext("2d");
    ctx.fillStyle = "#808080";
    ctx.fillRect(0, 0, sheet.width, sheet.height);
    const W = photo.naturalWidth;
    const H = photo.naturalHeight;
    boxes.forEach((box, i) => {
      const cx = (box.x + box.w / 2) * W;
      const cy = (box.y + box.h / 2) * H;
      const size = Math.max(box.w * W, box.h * H) * 2.2;
      const x = (i % side) * tile;
      const y = Math.floor(i / side) * tile;
      ctx.save();
      ctx.beginPath();
      ctx.rect(x + 2, y + 2, tile - 4, tile - 4);
      ctx.clip();
      ctx.drawImage(
        photo,
        cx - size / 2,
        cy - size / 2,
        size,
        size,
        x + 2,
        y + 2,
        tile - 4,
        tile - 4,
      );
      ctx.restore();
      // the tile's number, large enough to read
      const font = Math.max(14, Math.round(tile / 6));
      ctx.fillStyle = "#000";
      ctx.fillRect(x + 2, y + 2, font * 1.8, font * 1.3);
      ctx.fillStyle = "#fff";
      ctx.font = `bold ${font}px sans-serif`;
      ctx.textBaseline = "top";
      ctx.fillText(String(i + 1), x + 2 + font * 0.25, y + 2 + font * 0.15);
    });
    return sheet.toDataURL("image/jpeg", 0.85);
  }

  function checkRequest(sheetUrl, count, model) {
    const request = {
      model,
      messages: [
        {
          role: "system",
          content: [
            `The picture is a sheet of ${count} numbered close-ups cut from one photo of a room or crowd.`,
            "The middle of each close-up was marked as a person's head.",
            "For each number, decide: does the MIDDLE of that close-up really show a person (a human head, face or hair, or a person's body)?",
            "Chairs, monitors, bags, clothes, dark shapes, shadows and furniture are not people.",
            "People only shown in posters, screens or mirrors are not people.",
            'Reply with JSON only: {"person":[numbers],"not_person":[numbers]}, using every number once.',
          ].join("\n"),
        },
        {
          role: "user",
          content: [
            { type: "text", text: `Check close-ups 1 to ${count}:` },
            { type: "image_url", image_url: { url: sheetUrl } },
          ],
        },
      ],
      response_format: { type: "json_object" },
      temperature: 0,
      max_completion_tokens: CHECK_TOKENS,
    };
    if (/qwen/i.test(model)) request.reasoning_effort = "none";
    return request;
  }

  /** The numbers (1-based) the second look says are not people; empty if the check failed. */
  async function notPeople(boxes, ai) {
    if (!boxes.length || boxes.length > MAX_CHECK) return new Set();
    try {
      const data = await AiDetector.send(
        checkRequest(closeUpSheet(boxes), boxes.length, ai.model),
        ai,
      );
      const text = String(data?.choices?.[0]?.message?.content || "");
      const reply = JSON.parse((text.match(/\{[\s\S]*\}/) || ["{}"])[0]);
      const no = (Array.isArray(reply.not_person) ? reply.not_person : []).map(Number);
      return new Set(no.filter((n) => n >= 1 && n <= boxes.length));
    } catch (error) {
      console.warn("Second look skipped:", error.message); // e.g. the per-minute limit: keep all
      return new Set();
    }
  }

  async function scan() {
    if (!photo) return;
    setAdding(false);
    people = [];
    aiTotal = 0;
    $("people-source").textContent = "";
    render();
    const ai = connection();
    if (!ready(ai)) {
      $("people-source").textContent = "The AI is not connected yet (see config.js).";
      return;
    }
    $("people-busy").textContent = "Counting people…";
    $("people-busy").hidden = false;
    let note = "";
    try {
      const square = AiDetector.photoAsSquare(photo, photo.naturalWidth, photo.naturalHeight);
      const data = await AiDetector.send(buildRequest(square.url, ai.model), ai);
      const { boxes, total } = readPeople(data, square);
      const { kept, dropped } = mergeRepeats(boxes);
      const ordered = inReadingOrder(kept);
      $("people-busy").textContent = "Checking each person…";
      const rejected = await notPeople(ordered, ai);
      people = ordered.map((box, i) => ({
        box,
        byHand: false,
        removed: rejected.has(i + 1), // shown greyed out: tap to count it after all
        byCheck: rejected.has(i + 1),
      }));
      aiTotal = total;
      const notes = [];
      if (dropped)
        notes.push(
          `${dropped} repeated ${dropped === 1 ? "box was" : "boxes were"} merged, so nobody is counted twice.`,
        );
      if (rejected.size)
        notes.push(
          `A closer check found ${rejected.size === 1 ? "1 box that is" : `${rejected.size} boxes that are`} not a person (grey ✕): tap one to count it if the check is wrong.`,
        );
      note = notes.join(" ");
    } catch (error) {
      console.error(error);
      note = `The AI could not count this photo: ${error.message}.`;
    }
    $("people-busy").hidden = true;
    $("people-source").textContent = note;
    render();
  }

  /* ---------- showing the result ---------- */

  const counted = () => people.filter((p) => !p.removed);
  const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

  function render() {
    const overlay = $("people-overlay");
    overlay.replaceChildren();
    overlay.classList.toggle("many", people.length > 40); // small labels in big crowds
    let number = 0;
    people.forEach((person, index) => {
      const box = document.createElement("button");
      box.type = "button";
      box.className =
        "box person" + (person.removed ? " removed" : "") + (person.byHand ? " by-hand" : "");
      const label = document.createElement("span");
      label.textContent = person.removed ? "✕" : String(++number);
      box.append(label);
      box.setAttribute(
        "aria-label",
        person.removed
          ? "Not counted. Tap to count this person again"
          : `Person ${number}${person.byHand ? " (added by you)" : ""}. Tap if this is not a person`,
      );
      Object.assign(box.style, {
        left: `${person.box.x * 100}%`,
        top: `${person.box.y * 100}%`,
        width: `${person.box.w * 100}%`,
        height: `${person.box.h * 100}%`,
      });
      if (person.box.y < 0.05) box.classList.add("label-below");
      box.addEventListener("click", (event) => {
        if (adding) return; // in add mode, a tap adds a person instead
        event.stopPropagation();
        if (person.byHand)
          people.splice(index, 1); // undo an added person
        else person.removed = !person.removed;
        render();
      });
      overlay.append(box);
    });

    const total = counted().length;
    const byHand = people.filter((p) => p.byHand).length;
    const removed = people.filter((p) => p.removed).length;
    $("people-tally-ai").textContent = people.length - byHand;
    $("people-tally-added").textContent = byHand;
    $("people-tally-removed").textContent = removed;
    $("people-tally").hidden = !photo || $("people-busy").hidden === false;
    $("people-copy").disabled = !photo;

    if (!photo) {
      $("people-summary").textContent = "No photo yet";
      $("people-detail").textContent = "The number of people appears here after you take a photo.";
      return;
    }
    if (!$("people-busy").hidden) {
      $("people-summary").textContent = "Counting…";
      $("people-detail").textContent = "The AI is looking for every person in the photo.";
      return;
    }
    $("people-summary").textContent = total ? plural(total, "person", "people") : "No people found";
    let detail = total
      ? "Each person is marked once, with a number."
      : "Try a clearer photo, or add people by hand.";
    if (aiTotal > people.length + 2) {
      detail += ` The AI thinks there may be about ${aiTotal} in all: some are too small or hidden to mark.`;
    }
    $("people-detail").textContent = detail;
  }

  function summaryText() {
    const total = counted().length;
    const byHand = people.filter((p) => p.byHand).length;
    const removed = people.filter((p) => p.removed).length;
    const lines = [`People counter: ${plural(total, "person", "people")} in this photo`];
    if (byHand || removed) {
      lines.push(
        `(AI found ${people.length - byHand}; ${byHand} added and ${removed} removed by hand)`,
      );
    }
    lines.push(`Counted ${new Date().toLocaleString()}`);
    return lines.join("\n");
  }

  async function copySummary() {
    const button = $("people-copy");
    try {
      await navigator.clipboard.writeText(summaryText());
      button.textContent = "Copied";
    } catch (error) {
      button.textContent = "Couldn't copy";
    }
    setTimeout(() => (button.textContent = "Copy summary"), 1600);
  }

  /* ---------- adding a missed person: tap on them ---------- */

  function setAdding(on) {
    adding = on;
    $("people-add").setAttribute("aria-pressed", String(on));
    $("people-add").textContent = on
      ? "Tap on the person (tap here to stop)"
      : "Add a missed person";
    $("people-overlay").classList.toggle("drawing", on);
  }

  function addAt(event) {
    if (!adding) return;
    const rect = $("people-overlay").getBoundingClientRect();
    const x = (event.clientX - rect.left) / rect.width;
    const y = (event.clientY - rect.top) / rect.height;
    // the new box is the size of a typical head in this photo
    const ws = people.map((p) => p.box.w).sort((a, b) => a - b);
    const hs = people.map((p) => p.box.h).sort((a, b) => a - b);
    const w = ws[Math.floor(ws.length / 2)] || 0.06;
    const h = hs[Math.floor(hs.length / 2)] || (w * rect.width) / rect.height;
    const box = {
      x: Math.max(0, Math.min(1 - w, x - w / 2)),
      y: Math.max(0, Math.min(1 - h, y - h / 2)),
      w,
      h,
    };
    people.push({ box, byHand: true, removed: false });
    render();
  }

  /* ---------- loading a photo ---------- */

  function loadPhotoFile(file) {
    if (!file || !file.type.startsWith("image/")) return;
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      if (photo) URL.revokeObjectURL(photo.src);
      photo = img;
      $("people-img").src = url;
      $("people-img").hidden = false;
      $("people-overlay").hidden = false;
      $("people-empty").hidden = true;
      $("people-stage").classList.add("has-photo");
      $("people-tools").hidden = false;
      $("people-tip").hidden = false;
      scan();
    };
    img.onerror = () =>
      ($("people-source").textContent = "That file could not be opened as an image.");
    img.src = url;
  }

  function start() {
    for (const id of ["people-take-photo", "people-choose-photo"]) {
      $(id).addEventListener("change", (e) => {
        loadPhotoFile(e.target.files[0]);
        e.target.value = "";
      });
    }
    const stage = $("people-stage");
    for (const name of ["dragenter", "dragover"]) {
      stage.addEventListener(name, (e) => {
        e.preventDefault();
        stage.classList.add("drag-over");
      });
    }
    for (const name of ["dragleave", "drop"]) {
      stage.addEventListener(name, (e) => {
        e.preventDefault();
        stage.classList.remove("drag-over");
      });
    }
    stage.addEventListener("drop", (e) => loadPhotoFile(e.dataTransfer.files[0]));
    document.addEventListener("paste", (e) => {
      if ($("tab-people").hidden) return;
      const file = [...(e.clipboardData?.items || [])].find((i) => i.kind === "file");
      if (file) loadPhotoFile(file.getAsFile());
    });
    $("people-overlay").addEventListener("click", addAt);
    $("people-add").addEventListener("click", () => setAdding(!adding));
    $("people-rescan").addEventListener("click", scan);
    $("people-copy").addEventListener("click", copySummary);
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape") setAdding(false);
    });

    // "How to use": remember if someone folds it away
    try {
      if (localStorage.getItem("people-howto") === "closed") $("people-how-to").open = false;
    } catch (error) {
      // no storage
    }
    $("people-how-to").addEventListener("toggle", () => {
      try {
        localStorage.setItem("people-howto", $("people-how-to").open ? "open" : "closed");
      } catch (error) {
        // no storage
      }
    });
    render();
  }

  // for testing: mergeRepeats and overlap
  return { start, loadPhotoFile, mergeRepeats, overlap };
})();

/* ---------- the tab bar: People Counter | Recycling Counter ---------- */

(() => {
  const tabs = [...document.querySelectorAll('[role="tab"]')];
  const TITLES = { "tab-people": "People counter", "tab-recycling": "Recycling counter" };

  function show(panelId, focus = false) {
    for (const tab of tabs) {
      const on = tab.getAttribute("aria-controls") === panelId;
      tab.setAttribute("aria-selected", String(on));
      tab.tabIndex = on ? 0 : -1;
      document.getElementById(tab.getAttribute("aria-controls")).hidden = !on;
      if (on && focus) tab.focus();
    }
    document.title = TITLES[panelId];
    try {
      localStorage.setItem("counter-tab", panelId);
    } catch (error) {
      // no storage
    }
    if (location.hash !== `#${panelId.slice(4)}`)
      history.replaceState(null, "", `#${panelId.slice(4)}`);
  }

  tabs.forEach((tab, i) => {
    tab.addEventListener("click", () => show(tab.getAttribute("aria-controls")));
    // arrow keys move between tabs
    tab.addEventListener("keydown", (e) => {
      const step = { ArrowRight: 1, ArrowLeft: -1 }[e.key];
      if (!step) return;
      e.preventDefault();
      show(tabs[(i + step + tabs.length) % tabs.length].getAttribute("aria-controls"), true);
    });
  });

  // open the tab in the address (#people or #recycling), else the last one used
  let first = { "#people": "tab-people", "#recycling": "tab-recycling" }[location.hash];
  try {
    first = first || localStorage.getItem("counter-tab");
  } catch (error) {
    // no storage
  }
  show(TITLES[first] ? first : "tab-recycling");
  PeopleCounter.start();
})();

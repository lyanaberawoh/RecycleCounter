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
  const OUTPUT_TOKENS = 3000; // room for about 150 short boxes
  const MAX_PEOPLE = 150;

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
      "Give ONE box per person, tightly around their HEAD (head and hair).",
      "If a person's head cannot be seen, box the part of them that can be seen.",
      "Never give two boxes for the same person, and never one box for two people.",
      "The photo is exactly 1000 x 1000 pixels. Grey bars at the edges are padding: never box them.",
      "Each box is [x_min, y_min, x_max, y_max] in pixels of this 1000 x 1000 photo",
      "(0,0 is the top-left corner, 1000,1000 the bottom-right corner).",
      `List at most ${MAX_PEOPLE} boxes. "total" is your count of all the people in the photo,`,
      "including any too small or too hidden to box.",
      "Reply with JSON only, in exactly this shape:",
      '{"people":[[x_min,y_min,x_max,y_max],[x_min,y_min,x_max,y_max]],"total":2}',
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
    for (const entry of list.slice(0, MAX_PEOPLE + 20)) {
      // accept [x1, y1, x2, y2] or { bbox_2d: [...] }
      const found = Array.isArray(entry) ? { bbox_2d: entry } : entry;
      const box = AiDetector.toBox(found, square);
      if (box) boxes.push(box);
    }
    const total = Math.round(Number(reply.total ?? reply.count));
    return { boxes, total: Number.isFinite(total) && total >= 0 ? total : boxes.length };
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
    $("people-busy").hidden = false;
    let note = "";
    try {
      const square = AiDetector.photoAsSquare(photo, photo.naturalWidth, photo.naturalHeight);
      const data = await AiDetector.send(buildRequest(square.url, ai.model), ai);
      const { boxes, total } = readPeople(data, square);
      const { kept, dropped } = mergeRepeats(boxes);
      people = inReadingOrder(kept).map((box) => ({ box, byHand: false, removed: false }));
      aiTotal = total;
      if (dropped)
        note = `${dropped} repeated ${dropped === 1 ? "box was" : "boxes were"} merged, so nobody is counted twice.`;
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

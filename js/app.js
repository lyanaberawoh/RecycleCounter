/* =========================================================
   app.js – Recycling counter
   ---------------------------------------------------------
   The AI (a Groq vision model, see ai-detector.js) finds and labels the items.
   This file does everything around it.

   Sections:
     1. Settings and shared state
     2. Starting up
     3. Cutting out an item, deciding its label
     4. Classes, controls and counts
     5. Photo: load a photo, ask the AI, draw boxes
     6. Fixing mistakes (relabel, remove, add)
     7. Connecting buttons and inputs
   ========================================================= */

(() => {
  "use strict";

  /* ---------- 1. Settings and shared state ---------- */

  const $ = (id) => document.getElementById(id);

  /**
   * How each class looks and reads. The keys are the class names in lower case,
   * so "Plastic" and "plastic" both match. A class in config.js that this list
   * does not have still works: it gets its own name and a spare colour.
   *   one / many: words used in the headline ("1 can", "3 cans")
   *   colour: boxes, totals, buttons · ink: text ON that colour · text: text IN that colour
   */
  const CLASS_STYLE = {
    plastic: {
      one: "plastic",
      many: "plastic",
      colour: "#1f7fc4",
      ink: "#ffffff",
      text: "#1f7fc4",
    },
    can: { one: "can", many: "cans", colour: "#e8a20c", ink: "#2a1d00", text: "#a86f00" },
    paper: { one: "paper", many: "paper", colour: "#7b4425", ink: "#ffffff", text: "#8a4d2a" }, // bark brown, like cardboard
  };
  const SPARE_COLOURS = ["#507b00", "#7b5cd6", "#0f8a8a", "#5b6478"];
  const UNSURE = { name: "Not sure", colour: "#d1335b", ink: "#ffffff", text: "#d1335b" };

  /**
   * A class with one of these names in config.js means "no item here". It is never
   * counted and gets no total or button.
   */
  const BACKGROUND_NAMES = ["background", "empty", "table", "nothing", "none"];
  const BACKGROUND = { name: "Table?", colour: "#8b9479", ink: "#ffffff", text: "#5b6a45" };
  const OTHER_KEY = "other"; // the user's choice "Other" when fixing an item
  const OTHER_ITEM = { name: "Other", colour: "#5b6a45", ink: "#ffffff", text: "#5b6a45" }; // AI: not recyclable here
  const APP_VERSION = "v24"; // not shown on screen: hover the status pill (or see the browser console) to check which code a phone loaded
  const CROP_SIZE = 224; // size of the item pictures in the list and the examples sent to the AI

  const settings = {
    threshold: 0.7, // below this confidence an item is "not sure"
  };

  const NOT_ITEM = "__not_item"; // the label saved for boxes the user removed

  // AI detector (see ai-detector.js). Saved in this browser only.
  const DEFAULT_AI_MODEL = "qwen/qwen3.8-27b";
  const ai = {
    on: true, // the AI is the only detector
    apiKey: "",
    model: DEFAULT_AI_MODEL,
    serverUrl: "",
  };
  let classes = []; // one entry per class: { label, key, name, one, many, colour, ink, text }

  // Photo mode
  let photo = null; // the <img> being analysed
  const FILL = [235, 235, 235]; // padding where an item's cut-out goes past the photo's edge
  let items = []; // [{ box, scores, thumb, override }]
  let selected = -1; // index of the item being fixed
  let othersOpen = false; // the grouped "Other" row in the list is expanded
  let scanId = ""; // this photo's id in the shared corrections
  let drawingMode = false;

  function setStatus(text, kind = "") {
    $("status").className = kind;
    $("status").querySelector("span").textContent = text;
  }

  const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

  /* ---------- 2. Starting up ---------- */

  const DEFAULT_CLASSES = ["Plastic", "Can", "Paper"];

  async function init() {
    const config = window.APP_CONFIG || {};
    const names =
      Array.isArray(config.classes) && config.classes.length ? config.classes : DEFAULT_CLASSES;
    classes = buildClasses(names);
    buildClassControls();
    await Learning.load(); // the checked examples that are shown to the AI
    loadAiSettings();
    SharedLearning.start(ai.serverUrl); // corrections shared between users (needs the worker)
    $("setting-share-pictures").checked = SharedLearning.sharePictures();
    $("shared-note").hidden = !SharedLearning.on();
    showReady();
    if (photo) scanPhoto();
  }

  function showReady() {
    if (aiReady()) setStatus("Ready", "ok");
    else setStatus("Not connected", "err"); // no worker address or key in config.js
    $("status").title = `Recycling counter ${APP_VERSION}`;
  }

  /* ---------- 3. Cutting out an item, deciding its label ---------- */

  /**
   * Cut a square around a box and resize it to 224 × 224 (for the list and the examples).
   * `margin` sets how much room is left round the item (1.12 = 12% bigger than the box);
   * `mirror` flips it left to right. Parts of the square outside the picture are
   * filled with the table colour.
   */
  function cropSquare(box, source, srcWidth, srcHeight, fillColour, margin = 1.12, mirror = false) {
    const centreX = (box.x + box.w / 2) * srcWidth;
    const centreY = (box.y + box.h / 2) * srcHeight;
    const side = Math.max(box.w * srcWidth, box.h * srcHeight) * margin;

    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = CROP_SIZE;
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = `rgb(${fillColour.join(",")})`;
    ctx.fillRect(0, 0, CROP_SIZE, CROP_SIZE);

    // clip the square to the picture, and move the drawing position to match
    const k = CROP_SIZE / side;
    let sx = centreX - side / 2;
    let sy = centreY - side / 2;
    let sw = side;
    let sh = side;
    let dx = 0;
    let dy = 0;
    if (sx < 0) {
      dx = -sx * k;
      sw += sx;
      sx = 0;
    }
    if (sy < 0) {
      dy = -sy * k;
      sh += sy;
      sy = 0;
    }
    if (sx + sw > srcWidth) sw = srcWidth - sx;
    if (sy + sh > srcHeight) sh = srcHeight - sy;
    if (mirror) {
      ctx.translate(CROP_SIZE, 0);
      ctx.scale(-1, 1);
    }
    if (sw > 1 && sh > 1) ctx.drawImage(source, sx, sy, sw, sh, dx, dy, sw * k, sh * k);
    return canvas;
  }

  /**
   * Decide the class of an item:
   *  - a class the user chose always wins
   *  - otherwise the AI's label, if it is confident enough
   *  - otherwise "not sure" (cls null), keeping the best guess
   * Returns { cls, score } or { cls: null, guess, score }.
   */
  function decide(item) {
    if (item.override === OTHER_KEY)
      return { cls: null, background: true, other: true, score: null };
    if (item.override) return { cls: classes.find((c) => c.key === item.override), score: null };
    if (item.aiOther) return { cls: null, background: true, other: true, score: item.aiConfidence };
    if (item.drawnByHand) return { cls: null, guess: null, score: null }; // waiting for the user to pick
    let best = 0;
    for (let k = 1; k < item.scores.length; k++) if (item.scores[k] > item.scores[best]) best = k;
    const score = item.scores[best];
    if (classes[best].isBackground)
      return { cls: null, background: true, guess: classes[best], score };
    return score >= settings.threshold
      ? { cls: classes[best], score }
      : { cls: null, guess: classes[best], score };
  }

  const styleOf = (decision) =>
    decision.cls || (decision.other ? OTHER_ITEM : decision.background ? BACKGROUND : UNSURE);
  const nameOf = (decision) => styleOf(decision).name;

  /** The classes that are real materials (everything except a Background class). */
  const materials = () => classes.filter((c) => !c.isBackground);

  /** Give an element a class's colours, as the CSS variables --c, --c-ink and --c-text. */
  function paint(element, style) {
    element.style.setProperty("--c", style.colour);
    element.style.setProperty("--c-ink", style.ink);
    element.style.setProperty("--c-text", style.text);
  }

  /* ---------- 4. Classes, controls and counts ---------- */

  /** Turn the class names into class objects, with names and colours. */
  function buildClasses(names) {
    let spare = 0;
    return names.map((label) => {
      const key = label.trim().toLowerCase();
      const isBackground = BACKGROUND_NAMES.includes(key);
      if (isBackground) return { label, key, isBackground, ...BACKGROUND, one: key, many: key };
      const style = CLASS_STYLE[key] || {
        one: key,
        many: key,
        colour: SPARE_COLOURS[spare++ % SPARE_COLOURS.length],
        ink: "#ffffff",
      };
      const name = key.charAt(0).toUpperCase() + key.slice(1); // "paper" → "Paper"
      return { label, key, name, isBackground, ...style, text: style.text || style.colour };
    });
  }

  /** Make one total and one fix button per class. */
  function buildClassControls() {
    const makeTile = (key, style, name) => {
      const tile = document.createElement("div");
      paint(tile, style);
      const number = document.createElement("b");
      number.id = `count-${key}`;
      number.textContent = "0";
      const caption = document.createElement("small");
      caption.textContent = name;
      tile.append(number, caption);
      return tile;
    };
    const tally = $("tally");
    tally.replaceChildren();
    for (const c of materials()) tally.append(makeTile(c.key, c, c.name));
    tally.append(makeTile("other", OTHER_ITEM, OTHER_ITEM.name)); // everything that isn't a material, as one category
    tally.append(makeTile("unsure", UNSURE, UNSURE.name));

    // fix-an-item buttons go in front of Remove and Done
    const buttons = $("editor-buttons");
    buttons.querySelectorAll(".set-class").forEach((b) => b.remove());
    for (const c of materials()) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "set-class";
      button.id = `btn-set-${c.key}`;
      button.textContent = c.name;
      paint(button, c);
      button.addEventListener("click", () => relabelSelected(c.key));
      buttons.insertBefore(button, $("btn-remove"));
    }
    // "Other": a real item, but not on the recycling list
    const other = document.createElement("button");
    other.type = "button";
    other.className = "set-class";
    other.id = "btn-set-other";
    other.textContent = OTHER_ITEM.name;
    paint(other, OTHER_ITEM);
    other.addEventListener("click", () => relabelSelected(OTHER_KEY));
    buttons.insertBefore(other, $("btn-remove"));
  }

  /** Count decisions per class. Returns { counts: { plastic: 2, … }, others, unsure, total }. */
  function tallyUp(decisions) {
    const counts = Object.fromEntries(materials().map((c) => [c.key, 0]));
    let others = 0;
    let unsure = 0;
    let total = 0;
    for (const d of decisions) {
      if (d.other) {
        others++; // not plastic, can or paper: counted together as one category
        total++;
        continue;
      }
      if (d.background) continue; // the table, not an item
      total++;
      if (d.cls) counts[d.cls.key]++;
      else unsure++;
    }
    return { counts, others, unsure, total };
  }

  /** "2 plastic, 3 cans and 1 paper" */
  function describeCounts(counts) {
    const parts = materials()
      .filter((c) => counts[c.key] > 0)
      .map((c) => plural(counts[c.key], c.one, c.many));
    if (parts.length <= 1) return parts.join("");
    return `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}`;
  }

  function showTotals({ counts, others, unsure, total }) {
    for (const c of materials()) $(`count-${c.key}`).textContent = counts[c.key];
    if (classes.length) {
      $("count-other").textContent = others;
      $("count-unsure").textContent = unsure;
    }

    const recyclables = describeCounts(counts);
    $("summary").textContent = total
      ? recyclables || (others === total ? "No recyclables found" : "Nothing certain")
      : "No items found";
    const notes = [];
    if (others) notes.push(`${plural(others, "other item", "other items")}`);
    if (unsure) notes.push(`${unsure} not sure, tap to fix`);
    $("summary-detail").textContent = total
      ? `${plural(total, "item", "items")} found${notes.length ? ` · ${notes.join(" · ")}` : ""}.`
      : "Spread the items out on a plain surface and try again, or add items by hand.";
    showBreakdown(counts, others, unsure, total);
  }

  /** The share of each category: a bar split by colour, and a key with counts and percentages. */
  function showBreakdown(counts, others, unsure, total) {
    $("breakdown").hidden = !total;
    $("export").hidden = !total;
    $("feedback").hidden = !items.length;
    $("export-note").textContent = "";
    if (!total) return;

    const parts = materials().map((c) => ({ style: c, name: c.name, n: counts[c.key] }));
    if (others) parts.push({ style: OTHER_ITEM, name: OTHER_ITEM.name, n: others });
    if (unsure) parts.push({ style: UNSURE, name: UNSURE.name, n: unsure });

    const bar = $("share-bar");
    const key = $("share-key");
    bar.replaceChildren();
    key.replaceChildren();
    for (const part of parts) {
      const share = part.n / total;
      if (part.n) {
        const segment = document.createElement("span");
        segment.style.width = `${share * 100}%`;
        paint(segment, part.style);
        bar.append(segment);
      }
      const row = document.createElement("li");
      const swatch = document.createElement("i");
      paint(swatch, part.style);
      const label = document.createElement("span");
      label.textContent = `${part.name} `;
      const figure = document.createElement("b");
      figure.textContent = `${part.n} · ${Math.round(share * 100)}%`;
      row.append(swatch, label, figure);
      key.append(row);
    }
    bar.setAttribute("aria-label", parts.map((p) => `${p.name} ${p.n} of ${total}`).join(", "));

    // what kind of plastic, can and paper, and plastic bottle sizes
    const detail = $("type-detail");
    detail.replaceChildren();
    for (const line of typeLines(items.map(decide))) {
      const row = document.createElement("li");
      const name = document.createElement("b");
      paint(name, line.cls);
      name.textContent = `${line.cls.name}: `;
      row.append(name, line.text);
      detail.append(row);
    }
    detail.hidden = !detail.children.length;
  }

  /* ---------- Taking the results away: Copy summary / Download CSV ---------- */

  /** One row per item in the current photo: number, category, confidence, who decided. */
  function resultRows() {
    const numbers = itemNumbers(items.map(decide));
    return items.map((item, index) => {
      const decision = decide(item);
      return {
        number: numbers[index] ?? "",
        description: item.aiDescription || "",
        type: detailOf(item).type,
        size: detailOf(item).size,
        category: nameOf(decision),
        guess: decision.cls ? "" : decision.guess ? decision.guess.name : "",
        confidence: decision.score == null ? "" : decision.score.toFixed(2),
        decidedBy: item.override ? "you" : "AI",
      };
    });
  }

  function summaryText() {
    const lines = [
      `Recycling count: ${$("summary").textContent}`,
      $("summary-detail").textContent,
      ...typeLines(items.map(decide)).map((l) => `${l.cls.name}: ${l.text}`),
      "",
    ];
    const otherRows = resultRows().filter((row) => row.category === OTHER_ITEM.name);
    for (const row of resultRows()) {
      if (row.category === OTHER_ITEM.name) continue; // listed together below
      const pct = row.confidence ? ` (${Math.round(row.confidence * 100)}%)` : "";
      const note =
        row.decidedBy === "you"
          ? " (set by you)"
          : row.guess
            ? `, leaning ${row.guess.toLowerCase()}`
            : "";
      const kind = [row.type, row.size && `about ${row.size}`].filter(Boolean).join(", ");
      lines.push(`${row.number}. ${row.category}${kind ? ` (${kind})` : ""}${pct}${note}`);
    }
    if (otherRows.length) {
      const what = otherRows.map((row) => row.description).filter(Boolean);
      lines.push(`Other: ${otherRows.length}${what.length ? ` (${what.join(", ")})` : ""}`);
    }
    return lines.join("\n");
  }

  async function copySummary() {
    try {
      await navigator.clipboard.writeText(summaryText());
      $("export-note").textContent = "Copied";
    } catch (error) {
      $("export-note").textContent = "Copying isn't allowed here. Use Download CSV instead.";
    }
  }

  function downloadCsv() {
    const quote = (value) => `"${String(value).replace(/"/g, '""')}"`;
    const header = [
      "item",
      "category",
      "type",
      "bottle_size",
      "description",
      "best_guess_if_not_sure",
      "confidence",
      "decided_by",
    ];
    const lines = [header.join(",")];
    // recyclables first, then the "Other" items together
    const rows = resultRows();
    const ordered = [
      ...rows.filter((r) => r.category !== OTHER_ITEM.name),
      ...rows.filter((r) => r.category === OTHER_ITEM.name),
    ];
    for (const row of ordered) {
      lines.push(
        [
          row.number,
          row.category,
          row.type,
          row.size,
          row.description,
          row.guess,
          row.confidence,
          row.decidedBy,
        ]
          .map(quote)
          .join(","),
      );
    }
    const blob = new Blob([lines.join("\r\n")], { type: "text/csv" });
    const now = new Date();
    const pad = (n) => String(n).padStart(2, "0");
    const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}`;
    const link = document.createElement("a");
    link.href = URL.createObjectURL(blob);
    link.download = `recycling-count-${stamp}.csv`;
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
    $("export-note").textContent = "Downloaded";
  }

  /* ---------- Checked examples, shown to the AI (see learning.js) ---------- */

  /** Save an item as an example with this label (replacing any example saved for it before). */
  /** One correction for the shared database (see shared-learning.js). */
  function sharedFields(item, action, userLabel) {
    const event = {
      action,
      ai_label: item.drawnByHand ? "" : item.aiLabel || (item.aiOther ? "Other" : ""),
      ai_type: item.drawnByHand ? "" : item.aiType || "",
      ai_size: item.drawnByHand ? "" : item.aiSize || "",
      ai_description: item.drawnByHand ? "" : item.aiDescription || "",
      user_label: userLabel,
    };
    // a small picture of the item, only if the user agreed to share pictures
    if (action !== "confirm" && item.crop && SharedLearning.sharePictures()) {
      const small = document.createElement("canvas");
      small.width = small.height = 160;
      small.getContext("2d").drawImage(item.crop, 0, 0, 160, 160);
      event.image = small.toDataURL("image/jpeg", 0.75);
    }
    return event;
  }

  function shareEvent(item, action, userLabel) {
    SharedLearning.report(scanId, [sharedFields(item, action, userLabel)]);
  }

  async function saveExample(item, key, corrected = false) {
    if (!item.crop) return false;
    if (item.exampleId) await Learning.remove(item.exampleId);
    const cls = classes.find((c) => c.key === key);
    const example = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      key,
      label: key === NOT_ITEM ? "not an item" : key === OTHER_KEY ? "Other" : cls.label,
      image: item.crop.toDataURL("image/jpeg", 0.85),
      created: new Date().toISOString(),
      corrected, // true = the user changed the label (these are shown to the AI first)
    };
    try {
      await Learning.add(example);
    } catch (error) {
      console.error(error);
      $("feedback-note").textContent = "This browser couldn't save the example.";
      return false;
    }
    item.exampleId = example.id;
    return true;
  }

  /** "Yes, these are right": save every labelled item that isn't saved yet. */
  async function confirmItems() {
    let saved = 0;
    let skipped = 0;
    for (const item of items) {
      const decision = decide(item);
      if (item.exampleId || decision.background) continue;
      if (!decision.cls) {
        skipped++;
        continue;
      }
      if (await saveExample(item, decision.cls.key)) saved++;
    }
    // tell the shared database which AI answers people confirmed (for the accuracy figures)
    const confirmed = items
      .filter((item) => !item.override && !item.drawnByHand && !item.confirmedShared)
      .map((item) => {
        item.confirmedShared = true;
        return sharedFields(item, "confirm", nameOf(decide(item)));
      });
    SharedLearning.report(scanId, confirmed);
    const known = Learning.count();
    let note = saved
      ? `Thanks! Saved ${plural(saved, "example", "examples")} for the AI (${known} in total).`
      : "Nothing new to save.";
    if (skipped)
      note += ` ${plural(skipped, "item was", "items were")} not sure: tap to label ${skipped === 1 ? "it" : "them"} first.`;
    $("feedback-note").textContent = note;
    $("btn-confirm").disabled = true;
    $("btn-confirm").textContent = "Saved";
    renderPhoto();
  }

  function resetFeedback() {
    $("btn-confirm").disabled = false;
    $("btn-confirm").textContent = "Yes, these are right";
    $("feedback-note").textContent = "";
  }

  /* ---------- 5. Photo: load, ask the AI, draw ---------- */

  function loadPhotoFile(file) {
    if (!file || !file.type.startsWith("image/")) return;
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      if (photo && photo.src.startsWith("blob:")) URL.revokeObjectURL(photo.src);
      photo = img;
      $("photo-img").src = url;
      $("photo-img").hidden = false;
      $("photo-overlay").hidden = false;
      $("photo-empty").hidden = true;
      $("photo-stage").classList.add("has-photo");
      $("photo-tools").hidden = false;
      $("photo-tip").hidden = false;
      scanPhoto();
    };
    img.onerror = () => setStatus("That file could not be opened as an image.", "err");
    img.src = url;
  }

  async function scanPhoto() {
    if (!photo) return;
    closeEditor();
    setDrawingMode(false);
    items = [];
    othersOpen = false;
    resetFeedback();
    renderPhoto();

    if (!aiReady()) {
      $("photo-busy").hidden = true;
      showScanSource("the AI is not connected yet (see AI settings)");
      $("ai-panel").open = true;
      return;
    }

    const busy = $("photo-busy");
    busy.hidden = false;
    busy.textContent = "Asking the AI…";
    let problem = "";
    scanId = SharedLearning.newScanId();
    try {
      const found = await AiDetector.findItems(
        photo,
        photo.naturalWidth,
        photo.naturalHeight,
        materials().map((c) => c.label),
        examplesForAi(),
        { ...ai, lessons: SharedLearning.lessons() }, // what many users have taught it
      );
      items = found.map((f) => aiItem(f));
      SharedLearning.reportScan(scanId, items.length, ai.model);
    } catch (error) {
      console.error(error);
      problem = error.message;
    }
    for (const item of items) cutOut(item);
    busy.hidden = true;
    showScanSource(problem);
    renderPhoto();
  }

  /* ---------- AI detector ---------- */

  const aiReady = () => ai.on && Boolean(ai.serverUrl || ai.apiKey) && Boolean(ai.model);

  /** Turn one AI answer into an item, with a score for each class. */
  function aiItem(found) {
    const k = classes.findIndex((c) => c.label === found.label);
    const rest = classes.length > 1 ? (1 - found.confidence) / (classes.length - 1) : 0;
    const scores = classes.map((c, i) => (i === k ? found.confidence : k < 0 ? 0 : rest));
    return {
      box: found.box,
      scores,
      aiOther: k < 0,
      aiConfidence: found.confidence,
      aiDescription: found.description,
      aiLabel: found.label,
      aiType: found.type, // e.g. "PET #1", "Aluminium", "Office paper"
      aiSize: found.size, // plastic bottles only, e.g. "500 ml"
    };
  }

  /** The AI's type and bottle size, while they still fit the item's category (not after a relabel). */
  function detailOf(item) {
    if (item.override && item.override !== String(item.aiLabel || "").toLowerCase())
      return { type: "", size: "" };
    return { type: item.aiType || "", size: item.aiSize || "" };
  }

  /** "PET #1 · clear water bottle · about 500 ml" */
  function aiWords(item) {
    const { type, size } = detailOf(item);
    return [type, item.aiDescription, size && `about ${size}`].filter(Boolean).join(" · ");
  }

  /**
   * One line per material with a breakdown by type, e.g.
   * "Plastic: 3 PET #1 (2 × 500 ml, 1 × 1–1.5 L) · 1 HDPE #2"
   */
  function typeLines(decisions) {
    const lines = [];
    for (const c of materials()) {
      const kinds = new Map();
      items.forEach((item, i) => {
        if (decisions[i].cls !== c) return;
        const { type, size } = detailOf(item);
        const kind = type || "kind not given";
        if (!kinds.has(kind)) kinds.set(kind, { n: 0, sizes: new Map() });
        const entry = kinds.get(kind);
        entry.n++;
        if (size) entry.sizes.set(size, (entry.sizes.get(size) || 0) + 1);
      });
      if (!kinds.size || (kinds.size === 1 && kinds.has("type not given"))) continue;
      const parts = [...kinds].map(([kind, { n, sizes }]) => {
        const sized = (AiDetector.SIZES || [])
          .filter((x) => sizes.has(x))
          .map((x) => `${sizes.get(x)} × ${x}`);
        return `${n} ${kind}${sized.length ? ` (${sized.join(", ")})` : ""}`;
      });
      lines.push({ cls: c, text: parts.join(" · ") });
    }
    return lines;
  }

  /**
   * The checked examples to show the AI: corrections first (they teach the most),
   * then the newest, and at most one "not an item" in three.
   */
  function examplesForAi() {
    const all = Learning.all().sort(
      (a, b) => (b.corrected ? 1 : 0) - (a.corrected ? 1 : 0) || b.created.localeCompare(a.created),
    );
    const chosen = [];
    let notItems = 0;
    for (const example of all) {
      if (chosen.length >= AiDetector.MAX_EXAMPLES) break;
      if (example.key === NOT_ITEM) {
        if (notItems >= Math.ceil(AiDetector.MAX_EXAMPLES / 3)) continue;
        notItems++;
        chosen.push({
          image: example.image,
          answer: "not an item (shadow, light or table): do not box this",
        });
        continue;
      }
      if (example.key === OTHER_KEY) {
        chosen.push({ image: example.image, answer: "Other (not on the recycling list)" });
        continue;
      }
      const cls = classes.find((c) => c.key === example.key);
      if (cls) chosen.push({ image: example.image, answer: cls.label });
    }
    return chosen;
  }

  /** Say what the AI did, or why it couldn't check the photo. */
  function showScanSource(problem) {
    const note = $("scan-source");
    if (problem) {
      note.textContent = `The AI couldn't check this photo: ${problem}. Press Scan again to retry.`;
      note.className = "warn";
    } else {
      const n = examplesForAi().length;
      note.textContent = `Checked by AI (${ai.model})${n ? `, using ${n} of your checked examples` : ""}.`;
      note.className = "";
    }
  }

  function loadAiSettings() {
    // A connection written into config.js: the AI is simply on, with nothing for users to set.
    // Adding ?settings to the address shows the panel again, to test other settings.
    const config = window.APP_CONFIG || {};
    const builtIn = Boolean((config.aiServerUrl || "").trim() || (config.groqApiKey || "").trim());
    const showPanel = new URLSearchParams(location.search).has("settings");
    if (builtIn && !showPanel) {
      ai.serverUrl = (config.aiServerUrl || "").trim();
      ai.apiKey = ai.serverUrl ? "" : (config.groqApiKey || "").trim();
      ai.model = (config.aiModel || "").trim() || DEFAULT_AI_MODEL;
      $("ai-panel").hidden = true;
      updateAiState();
      return;
    }
    if (builtIn) {
      // start from the built-in connection; what is saved on this device can override it
      ai.serverUrl = (config.aiServerUrl || "").trim();
      ai.apiKey = (config.groqApiKey || "").trim();
      ai.model = (config.aiModel || "").trim() || DEFAULT_AI_MODEL;
    }
    try {
      const saved = JSON.parse(localStorage.getItem("recycling-ai-groq") || "{}");
      Object.assign(ai, saved);
    } catch (error) {
      // storage not available: settings last until the page closes
    }
    ai.on = true;
    if (!ai.model) ai.model = DEFAULT_AI_MODEL;
    $("setting-ai-key").value = ai.apiKey;
    $("setting-ai-model").value = ai.model;
    $("setting-ai-server").value = ai.serverUrl;
    updateAiState();
  }

  function saveAiSettings() {
    ai.apiKey = $("setting-ai-key").value.trim();
    ai.model = $("setting-ai-model").value.trim() || DEFAULT_AI_MODEL;
    ai.serverUrl = $("setting-ai-server").value.trim();
    $("setting-ai-model").value = ai.model;
    try {
      localStorage.setItem("recycling-ai-groq", JSON.stringify(ai));
    } catch (error) {
      // fine: works until the page closes
    }
    updateAiState();
  }

  function updateAiState() {
    $("ai-state").textContent = aiReady() ? "connected" : "not connected";
    $("ai-note").textContent = aiReady()
      ? `Using ${ai.serverUrl ? "your server" : "the key saved on this device"}.`
      : "Add an API key or a server address, then Save.";
    if (classes.length) showReady();
  }

  /** The item's cut-out: shown in the list, and saved as an example when checked. */
  function cutOut(item) {
    item.crop = cropSquare(item.box, photo, photo.naturalWidth, photo.naturalHeight, FILL);
    const thumb = document.createElement("canvas");
    thumb.width = thumb.height = 96;
    thumb.getContext("2d").drawImage(item.crop, 0, 0, 96, 96);
    item.thumb = thumb.toDataURL("image/jpeg", 0.8);
  }

  /** Numbers for the items shown one by one; "Other" items get none, as they are grouped. */
  function itemNumbers(decisions) {
    let n = 0;
    return decisions.map((d) => (d.other ? null : ++n));
  }

  /** One row of the item list. */
  function itemRow(item, index, decision, number) {
    const style = styleOf(decision);
    const name = nameOf(decision);
    const row = document.createElement("li");
    if (index === selected) row.className = "selected";
    const thumb = new Image();
    thumb.src = item.thumb;
    thumb.alt = "";
    const middle = document.createElement("div");
    const nameEl = document.createElement("div");
    nameEl.className = "name";
    paint(nameEl, style);
    nameEl.textContent = number ? `${number}. ${name}` : name;
    const source = document.createElement("div");
    source.className = "source";
    source.textContent = item.override
      ? "Set by you"
      : item.drawnByHand
        ? "Added by you: tap to choose what it is"
        : decision.other
          ? `AI: ${item.aiDescription || "not on the recycling list"}`
          : decision.cls
            ? `AI${aiWords(item) ? `: ${aiWords(item)}` : ""}`
            : `AI not sure${decision.guess ? `, leaning ${decision.guess.name.toLowerCase()}` : ""}`;
    if (item.exampleId) source.textContent += " · saved as example";
    middle.append(nameEl, source);
    const score = document.createElement("div");
    score.className = "score";
    score.textContent = decision.score == null ? "–" : `${Math.round(decision.score * 100)}%`;
    row.append(thumb, middle, score);
    row.addEventListener("click", () => openEditor(index));
    return row;
  }

  /** The "Other" items as ONE row (one category); tap it to show or hide them. */
  function otherGroupRow(indexes) {
    const row = document.createElement("li");
    row.className = "group";
    row.setAttribute("role", "button");
    row.tabIndex = 0;
    row.setAttribute("aria-expanded", String(othersOpen));
    const thumb = new Image();
    thumb.src = items[indexes[0]].thumb;
    thumb.alt = "";
    const middle = document.createElement("div");
    const nameEl = document.createElement("div");
    nameEl.className = "name";
    paint(nameEl, OTHER_ITEM);
    nameEl.textContent = `${OTHER_ITEM.name} · ${plural(indexes.length, "item", "items")}`;
    const source = document.createElement("div");
    source.className = "source";
    const what = [...new Set(indexes.map((i) => items[i].aiDescription).filter(Boolean))];
    source.textContent = `${what.length ? `${what.slice(0, 4).join(", ")}${what.length > 4 ? "…" : ""} · ` : ""}not on the recycling list`;
    middle.append(nameEl, source);
    const toggle = document.createElement("div");
    toggle.className = "score";
    toggle.textContent = othersOpen ? "Hide ▴" : "Show ▾";
    row.append(thumb, middle, toggle);
    const flip = () => {
      othersOpen = !othersOpen;
      renderPhoto();
    };
    row.addEventListener("click", flip);
    row.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        flip();
      }
    });
    return row;
  }

  /** Draw the boxes on the photo and fill in the list and totals. */
  function renderPhoto() {
    const overlay = $("photo-overlay");
    overlay.querySelectorAll(".box").forEach((el) => el.remove());
    const list = $("item-list");
    list.innerHTML = "";
    const decisions = items.map(decide);
    const numbers = itemNumbers(decisions);
    const otherIndexes = [];

    items.forEach((item, index) => {
      const decision = decisions[index];
      const style = styleOf(decision);
      const name = nameOf(decision);

      // box on the photo
      const box = document.createElement("button");
      box.type = "button";
      box.className = decision.cls ? "box" : "box unsure";
      paint(box, style);
      if (item.box.y < 0.07) box.classList.add("label-below");
      if (item.box.x + item.box.w > 0.8) box.classList.add("label-right");
      if (index === selected) box.classList.add("selected");
      Object.assign(box.style, {
        left: `${item.box.x * 100}%`,
        top: `${item.box.y * 100}%`,
        width: `${item.box.w * 100}%`,
        height: `${item.box.h * 100}%`,
      });
      const number = numbers[index];
      box.setAttribute("aria-label", number ? `Item ${number}: ${name}` : `${name} item`);
      const tag = document.createElement("span");
      tag.textContent = number ? `${number} ${name}` : name;
      box.append(tag);
      box.addEventListener("click", (event) => {
        event.stopPropagation();
        if (!drawingMode) openEditor(index);
      });
      overlay.append(box);

      // the list: recyclables one by one, "Other" items grouped below
      if (decision.other) otherIndexes.push(index);
      else list.append(itemRow(item, index, decision, number));
    });
    if (otherIndexes.length) {
      list.append(otherGroupRow(otherIndexes));
      if (othersOpen || otherIndexes.includes(selected)) {
        for (const index of otherIndexes) {
          const row = itemRow(items[index], index, decisions[index], null);
          row.classList.add("sub");
          list.append(row);
        }
      }
    }

    showTotals(tallyUp(decisions));
  }

  /* ---------- 6. Fixing mistakes ---------- */

  function openEditor(index) {
    selected = index;
    const item = items[index];
    const number = itemNumbers(items.map(decide)).at(index);
    $("editor-title").textContent = number ? `Item ${number}` : "Other item";
    $("editor-scores").textContent = item.drawnByHand
      ? "What is it?"
      : aiWords(item)
        ? `AI saw: ${aiWords(item)}`
        : "";
    $("editor").hidden = false;
    renderPhoto();
    $("editor-buttons").querySelector("button").focus({ preventScroll: true });
  }

  function closeEditor() {
    selected = -1;
    $("editor").hidden = true;
    renderPhoto();
  }

  async function relabelSelected(key) {
    if (selected < 0) return;
    const item = items[selected];
    const wasChosen = item.override;
    item.override = key;
    closeEditor();
    if (wasChosen !== key) {
      shareEvent(
        item,
        item.drawnByHand ? "add" : "relabel",
        key === OTHER_KEY ? "Other" : classes.find((c) => c.key === key).label,
      );
    }
    await saveExample(item, key, true); // a correction is the most useful example for the AI
    renderPhoto();
  }

  async function removeSelected() {
    if (selected < 0) return;
    const [item] = items.splice(selected, 1);
    closeEditor();
    if (!item.drawnByHand) shareEvent(item, "remove", "");
    // a removed box teaches the app what is NOT an item (a shadow, a mark on the table)
    if (!item.drawnByHand) await saveExample(item, NOT_ITEM);
    renderPhoto();
  }

  function setDrawingMode(on) {
    drawingMode = on;
    const button = $("btn-add-item");
    button.setAttribute("aria-pressed", on);
    button.textContent = on ? "Drag a box on the photo…" : "Add a missed item";
    $("photo-overlay").classList.toggle("drawing", on);
  }

  /** Let the user drag out a box around an item that was missed. */
  function setUpBoxDrawing() {
    const overlay = $("photo-overlay");
    const preview = $("draw-preview");
    let start = null;

    const pointerPosition = (event) => {
      const rect = overlay.getBoundingClientRect();
      return {
        x: Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width)),
        y: Math.min(1, Math.max(0, (event.clientY - rect.top) / rect.height)),
      };
    };

    overlay.addEventListener("pointerdown", (event) => {
      if (!drawingMode) return;
      event.preventDefault();
      start = pointerPosition(event);
      overlay.setPointerCapture(event.pointerId);
    });

    overlay.addEventListener("pointermove", (event) => {
      if (!start) return;
      const p = pointerPosition(event);
      Object.assign(preview.style, {
        left: `${Math.min(start.x, p.x) * 100}%`,
        top: `${Math.min(start.y, p.y) * 100}%`,
        width: `${Math.abs(p.x - start.x) * 100}%`,
        height: `${Math.abs(p.y - start.y) * 100}%`,
      });
      preview.hidden = false;
    });

    overlay.addEventListener("pointerup", async (event) => {
      if (!start) return;
      const p = pointerPosition(event);
      const s = start;
      start = null;
      preview.hidden = true;
      const box = {
        x: Math.min(s.x, p.x),
        y: Math.min(s.y, p.y),
        w: Math.abs(p.x - s.x),
        h: Math.abs(p.y - s.y),
      };
      if (box.w < 0.02 || box.h < 0.02) return; // too small: probably a tap
      const item = { box, drawnByHand: true, scores: classes.map(() => 0) };
      cutOut(item);
      items.push(item);
      setDrawingMode(false);
      openEditor(items.length - 1); // ask what it is
    });

    overlay.addEventListener("pointercancel", () => {
      start = null;
      preview.hidden = true;
    });
  }

  /* ---------- 7. Connecting buttons and inputs ---------- */

  // getting a photo: camera / file / drag-and-drop / paste
  for (const id of ["input-take-photo", "input-choose-photo"]) {
    $(id).addEventListener("change", (event) => {
      loadPhotoFile(event.target.files[0]);
      event.target.value = ""; // allow choosing the same file again
    });
  }
  const stage = $("photo-stage");
  for (const type of ["dragenter", "dragover"]) {
    stage.addEventListener(type, (e) => {
      e.preventDefault();
      stage.classList.add("drag-over");
    });
  }
  for (const type of ["dragleave", "drop"]) {
    stage.addEventListener(type, (e) => {
      e.preventDefault();
      stage.classList.remove("drag-over");
    });
  }
  stage.addEventListener("drop", (e) => loadPhotoFile(e.dataTransfer.files[0]));
  document.addEventListener("paste", (e) => {
    if ($("tab-recycling").hidden) return; // the People Counter tab handles its own photos
    const file = [...(e.clipboardData?.items || [])].find((i) => i.kind === "file");
    if (file) loadPhotoFile(file.getAsFile());
  });

  // photo tools and the fix-an-item bar
  $("btn-rescan").addEventListener("click", scanPhoto);
  $("btn-copy").addEventListener("click", copySummary);
  $("btn-confirm").addEventListener("click", confirmItems);
  $("setting-share-pictures").addEventListener("change", (event) =>
    SharedLearning.sharePictures(event.target.checked),
  );

  // "How to use": remember if it was folded away, so returning users see the app first
  try {
    if (localStorage.getItem("recycling-howto") === "closed") $("how-to").open = false;
  } catch (error) {
    // storage not available: it simply starts open
  }
  $("how-to").addEventListener("toggle", () => {
    try {
      localStorage.setItem("recycling-howto", $("how-to").open ? "open" : "closed");
    } catch (error) {
      // fine
    }
  });
  $("btn-ai-save").addEventListener("click", () => {
    saveAiSettings();
    if (photo) scanPhoto();
  });
  $("btn-ai-forget").addEventListener("click", () => {
    $("setting-ai-key").value = "";
    saveAiSettings();
    $("ai-note").textContent = "Key removed from this device.";
  });
  $("btn-csv").addEventListener("click", downloadCsv);
  $("btn-add-item").addEventListener("click", () => {
    closeEditor();
    setDrawingMode(!drawingMode);
  });
  $("btn-remove").addEventListener("click", removeSelected);
  $("btn-done").addEventListener("click", closeEditor);
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      closeEditor();
      setDrawingMode(false);
    }
  });
  setUpBoxDrawing();

  // confidence needed: below it, an item is "not sure"
  $("setting-threshold").addEventListener("input", (event) => {
    settings.threshold = Number(event.target.value) / 100;
    $("setting-threshold-value").textContent = `${event.target.value}%`;
    renderPhoto();
  });

  // webcam snapshot – laptops only (phones use "Take photo")
  let webcamStream = null;
  const canUseWebcam =
    window.isSecureContext &&
    navigator.mediaDevices?.getUserMedia &&
    !matchMedia("(pointer: coarse)").matches;
  if (canUseWebcam) $("btn-webcam").hidden = $("people-webcam").hidden = false;
  $("people-webcam").addEventListener("click", () => $("btn-webcam").click());

  $("btn-webcam").addEventListener("click", async () => {
    try {
      webcamStream = await navigator.mediaDevices.getUserMedia({
        video: { width: { ideal: 1280 }, height: { ideal: 720 } },
        audio: false,
      });
    } catch (error) {
      setStatus(`The webcam could not be opened (${error.name}).`, "err");
      return;
    }
    $("webcam-video").srcObject = webcamStream;
    $("webcam-dialog").hidden = false;
  });

  function closeWebcam() {
    webcamStream?.getTracks().forEach((track) => track.stop());
    webcamStream = null;
    $("webcam-dialog").hidden = true;
  }
  $("btn-webcam-cancel").addEventListener("click", closeWebcam);
  $("btn-webcam-capture").addEventListener("click", () => {
    const video = $("webcam-video");
    const canvas = document.createElement("canvas");
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    canvas.getContext("2d").drawImage(video, 0, 0);
    canvas.toBlob(
      (blob) => {
        closeWebcam();
        const file = new File([blob], "webcam.jpg", { type: "image/jpeg" });
        // the webcam is shared by both tabs: the photo goes to the tab that is open
        if ($("tab-people").hidden) loadPhotoFile(file);
        else PeopleCounter.loadPhotoFile(file);
      },
      "image/jpeg",
      0.92,
    );
  });

  // go!
  console.info(`Recycling counter ${APP_VERSION}`);
  init();
})();

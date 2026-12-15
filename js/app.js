/* =========================================================
   app.js – Recycling counter
   ---------------------------------------------------------
   Sections:
     1. Settings and shared state
     2. Loading the Teachable Machine model
     3. Classifying one item (crop → model → label)
     4. Classes, controls and counts
     5. Photo: load a photo, find items, draw boxes
     6. Fixing mistakes (relabel, remove, add)
     7. Connecting buttons, sliders and inputs
   ========================================================= */

(() => {
  "use strict";

  /* ---------- 1. Settings and shared state ---------- */

  const $ = (id) => document.getElementById(id);

  /**
   * How each class looks and reads. The keys are the model's class names in
   * lower case, so "Plastic" and "plastic" both match. A class the model has
   * but this list does not still works: it gets its own name and a spare colour.
   *   one / many: words used in the headline ("1 can", "3 cans")
   *   colour: boxes, totals, buttons · ink: text ON that colour · text: text IN that colour
   */
  const CLASS_STYLE = {
    plastic: {
      one: "plastic",
      many: "plastic",
      colour: "#1d8fe0",
      ink: "#ffffff",
      text: "#1d8fe0",
    },
    can: { one: "can", many: "cans", colour: "#f0a202", ink: "#1d1300", text: "#b07400" },
    paper: { one: "paper", many: "paper", colour: "#23824a", ink: "#ffffff", text: "#23824a" },
  };
  const SPARE_COLOURS = ["#7b5cd6", "#0f8a8a", "#c2410c", "#5b6478"];
  const UNSURE = { name: "Not sure", colour: "#e0115f", ink: "#ffffff", text: "#e0115f" };

  /**
   * A class with one of these names means "no item here" – train it in Teachable
   * Machine with photos of the empty table. It is never counted, gets no total or
   * button. Items it wins are shown as a
   * grey dashed "Table?" box that you can remove or relabel.
   */
  const BACKGROUND_NAMES = ["background", "empty", "table", "nothing", "none"];
  const BACKGROUND = { name: "Table?", colour: "#8a94a6", ink: "#ffffff", text: "#5b6478" };
  const OTHER_ITEM = { name: "Other", colour: "#5b6478", ink: "#ffffff", text: "#5b6478" }; // AI: not recyclable here
  const APP_VERSION = "v10 · AI built in"; // shown in the status pill, to check which code a phone loaded
  const CROP_SIZE = 224; // Teachable Machine image models expect 224 × 224 pixels

  const settings = {
    sensitivity: 1, // >1 finds fainter items, <1 ignores more background
    minSizePercent: 0.5, // ignore blobs smaller than this % of the picture
    threshold: 0.7, // below this confidence an item is "not sure"
  };

  let model = null; // the Teachable Machine model
  let featureModel = null; // its first part: picture → 1,280 feature numbers (see learning.js)
  let learningOn = true; // use saved examples when labelling
  let examplesKept = true; // false if this browser can't keep examples after the page closes
  const NOT_ITEM = "__not_item"; // the label saved for boxes the user removed

  // AI detector (see ai-detector.js). Saved in this browser only.
  const DEFAULT_AI_MODEL = "gemini-flash-latest";
  const ai = {
    on: false,
    apiKey: "",
    model: DEFAULT_AI_MODEL,
    serverUrl: "",
  };
  let lastScanBy = "phone"; // "ai" or "phone": who found the items in the current photo
  let labels = []; // its class names exactly as trained, e.g. ["Plastic", "Can", "Paper"]
  let classes = []; // one entry per class: { label, key, name, one, many, colour, ink, text }

  // Photo mode
  let photo = null; // the <img> being analysed
  let background = [200, 200, 200];
  let items = []; // [{ box, scores, thumb, override }]
  let selected = -1; // index of the item being fixed
  let drawingMode = false;

  // "Show what the app sees"
  let showMask = false;
  let photoMask = null; // the detector's mask for the current photo

  function setStatus(text, kind = "") {
    $("status").className = kind;
    $("status").querySelector("span").textContent = text;
  }

  const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

  /* ---------- 2. Loading the Teachable Machine model ---------- */

  /**
   * Two ways to load:
   *  - Single-file version: the model is embedded in the page (window.EMBEDDED_MODEL)
   *  - Folder version: the files are fetched from the model/ folder
   */
  async function loadModel() {
    const embedded = window.EMBEDDED_MODEL;
    if (!embedded) {
      return tmImage.load("model/model.json", "model/metadata.json");
    }
    // turn the base64 text back into the bytes of weights.bin
    const binary = atob(embedded.weightsBase64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);

    return tmImage.loadFromFiles(
      new File([JSON.stringify(embedded.modelJson)], "model.json", { type: "application/json" }),
      new File([bytes], "weights.bin", { type: "application/octet-stream" }),
      new File([JSON.stringify(embedded.metadataJson)], "metadata.json", {
        type: "application/json",
      }),
    );
  }

  async function init() {
    try {
      const [loaded, kept] = await Promise.all([loadModel(), Learning.load()]);
      model = loaded;
      examplesKept = kept;
      featureModel = model.model && model.model.layers ? model.model.layers[0] : null;
      labels = model.getClassLabels();
      classes = buildClasses(labels);
      buildClassControls();
      setStatus(`Model ready · ${classes.map((c) => c.name).join(" / ")} · ${APP_VERSION}`, "ok");
      updateLearningPanel();
      loadAiSettings();
      if (photo) scanPhoto();
    } catch (error) {
      console.error(error);
      setStatus(`The model could not load: ${error.message}`, "err");
    }
  }

  /* ---------- 3. Classifying one item ---------- */

  /**
   * Cut a square around a box and resize it to 224 × 224 for the model.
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

  /** Run the model on a crop. Returns scores in the same order as labels. */
  async function scoreCrop(crop) {
    const predictions = await model.predict(crop);
    return labels.map((label) => predictions.find((p) => p.className === label).probability);
  }

  /**
   * The views of each item that the model looks at. One crop can mislead the model:
   * too much table, a cut-off cap, a reflection on one side. Averaging a normal, a
   * close, a very close and a mirrored view gives steadier, more accurate scores.
   */
  const PHOTO_VIEWS = [
    { margin: 1.12, mirror: false },
    { margin: 1.0, mirror: false },
    { margin: 0.92, mirror: false }, // tighter: less table, which models often mistake for paper
    { margin: 1.12, mirror: true },
  ];

  /** Score an item from several views and average. Returns { scores, crop } (crop = first view). */
  async function scoreItem(box, source, srcWidth, srcHeight, fillColour, views) {
    const total = labels.map(() => 0);
    let first = null;
    for (const view of views) {
      const crop = cropSquare(
        box,
        source,
        srcWidth,
        srcHeight,
        fillColour,
        view.margin,
        view.mirror,
      );
      first = first || crop;
      const scores = await scoreCrop(crop);
      scores.forEach((s, k) => (total[k] += s / views.length));
    }
    return { scores: total, crop: first };
  }

  /**
   * Decide the class of an item:
   *  - a class the user chose always wins
   *  - otherwise the model's top class, if it is confident enough
   *  - otherwise "not sure" (cls null), keeping the best guess
   * Returns { cls, score } or { cls: null, guess, score }.
   */
  function decide(item) {
    if (item.override) return { cls: classes.find((c) => c.key === item.override), score: null };
    if (item.aiOther && !(item.learned && item.learned.weight >= 0.5)) {
      return { cls: null, background: true, other: true, score: item.aiConfidence };
    }
    if (item.learned && item.learned.key === NOT_ITEM && item.learned.weight >= 0.5) {
      return { cls: null, background: true, learnedNotItem: true, score: null };
    }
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

  /** Turn the model's class names into class objects, with names and colours. */
  function buildClasses(modelLabels) {
    let spare = 0;
    return modelLabels.map((label) => {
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
  }

  /** Count decisions per class. Returns { counts: { plastic: 2, … }, unsure, total }. */
  function tallyUp(decisions) {
    const counts = Object.fromEntries(materials().map((c) => [c.key, 0]));
    let unsure = 0;
    let total = 0;
    for (const d of decisions) {
      if (d.background) continue; // the table, not an item
      total++;
      if (d.cls) counts[d.cls.key]++;
      else unsure++;
    }
    return { counts, unsure, total };
  }

  /** "2 plastic, 3 cans and 1 paper" */
  function describeCounts(counts) {
    const parts = materials()
      .filter((c) => counts[c.key] > 0)
      .map((c) => plural(counts[c.key], c.one, c.many));
    if (parts.length <= 1) return parts.join("");
    return `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}`;
  }

  function showTotals({ counts, unsure, total }) {
    for (const c of materials()) $(`count-${c.key}`).textContent = counts[c.key];
    if (classes.length) $("count-unsure").textContent = unsure;

    $("summary").textContent = total
      ? describeCounts(counts) || "Nothing certain"
      : "No items found";
    $("summary-detail").textContent = total
      ? `${plural(total, "item", "items")} found${unsure ? ` · ${unsure} not sure, tap to fix` : ""}.`
      : "Try a plainer background, spread the items out, or raise the sensitivity. You can also add items by hand.";
    showBreakdown(counts, unsure, total);
  }

  /** The share of each category: a bar split by colour, and a key with counts and percentages. */
  function showBreakdown(counts, unsure, total) {
    $("breakdown").hidden = !total;
    $("export").hidden = !total;
    $("feedback").hidden = !items.length;
    $("export-note").textContent = "";
    if (!total) return;

    const parts = materials().map((c) => ({ style: c, name: c.name, n: counts[c.key] }));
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
  }

  /* ---------- Taking the results away: Copy summary / Download CSV ---------- */

  /** One row per item in the current photo: number, category, confidence, who decided. */
  function resultRows() {
    return items.map((item, index) => {
      const decision = decide(item);
      return {
        number: index + 1,
        category: nameOf(decision),
        guess: decision.cls ? "" : decision.guess ? decision.guess.name : "",
        confidence: decision.score == null ? "" : decision.score.toFixed(2),
        decidedBy: item.override
          ? "you"
          : item.learned && item.learned.weight > 0
            ? "your examples"
            : item.source === "ai"
              ? "AI"
              : "model",
      };
    });
  }

  function summaryText() {
    const lines = [
      `Recycling count: ${$("summary").textContent}`,
      $("summary-detail").textContent,
      "",
    ];
    for (const row of resultRows()) {
      const pct = row.confidence ? ` (${Math.round(row.confidence * 100)}%)` : "";
      const note =
        row.decidedBy === "you"
          ? " (set by you)"
          : row.guess
            ? `, leaning ${row.guess.toLowerCase()}`
            : "";
      lines.push(`${row.number}. ${row.category}${pct}${note}`);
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
    const header = ["item", "category", "best_guess_if_not_sure", "confidence", "decided_by"];
    const lines = [header.join(",")];
    for (const row of resultRows()) {
      lines.push(
        [row.number, row.category, row.guess, row.confidence, row.decidedBy].map(quote).join(","),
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

  /* ---------- "Show what the app sees" ---------- */

  /** Draw a detector mask onto a canvas: pink where the app saw "not table", clear elsewhere. */
  function paintMask(mask, canvas) {
    canvas.width = mask.width;
    canvas.height = mask.height;
    const ctx = canvas.getContext("2d");
    const image = ctx.createImageData(mask.width, mask.height);
    for (let i = 0; i < mask.data.length; i++) {
      if (!mask.data[i]) continue;
      image.data[i * 4] = 224;
      image.data[i * 4 + 1] = 17;
      image.data[i * 4 + 2] = 95;
      image.data[i * 4 + 3] = 120;
    }
    ctx.putImageData(image, 0, 0);
  }

  function updatePhotoMask() {
    const canvas = $("mask-overlay");
    canvas.hidden = !(showMask && photoMask);
    if (!canvas.hidden) paintMask(photoMask, canvas);
  }

  /* ---------- Learning from corrections (see learning.js) ---------- */

  /**
   * Combine the model's scores with the most similar saved example.
   * The more similar it is, the more its label counts (none below 80% match, fully from 90%).
   */
  function applyLearning(item) {
    item.learned = null;
    item.scores = item.modelScores;
    if (!learningOn || !item.features) return;
    const keys = new Set([...materials().map((c) => c.key), NOT_ITEM]);
    const match = Learning.nearest(item.features, keys);
    if (!match) return;
    const weight = Learning.trust(match.similarity);
    if (weight <= 0) return;
    item.learned = { key: match.example.key, weight, similarity: match.similarity };
    if (match.example.key === NOT_ITEM) return; // decide() handles "not an item"
    const k = classes.findIndex((c) => c.key === match.example.key);
    item.scores = item.modelScores.map((s, i) => (1 - weight) * s + weight * (i === k ? 1 : 0));
  }

  /** After the examples change, look at every item again and redraw. */
  function relearnAll() {
    for (const item of items) if (item.modelScores) applyLearning(item);
    renderPhoto();
    updateLearningPanel();
  }

  /** Save an item as an example with this label (replacing any example saved for it before). */
  async function saveExample(item, key, corrected = false) {
    if (!item.features || !item.crop) return false;
    if (item.exampleId) await Learning.remove(item.exampleId);
    const cls = classes.find((c) => c.key === key);
    const example = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      key,
      folder: key === NOT_ITEM ? "Background" : cls.label, // folder name = the class name in Teachable Machine
      embedding: item.features,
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
    const known = Learning.count();
    let note = saved
      ? `Saved ${plural(saved, "example", "examples")}. This phone now knows ${known}.`
      : "Nothing new to save.";
    if (skipped)
      note += ` ${plural(skipped, "item was", "items were")} not sure: tap to label ${skipped === 1 ? "it" : "them"} first.`;
    $("feedback-note").textContent = note;
    $("btn-confirm").disabled = true;
    $("btn-confirm").textContent = "Saved";
    relearnAll();
  }

  function resetFeedback() {
    $("btn-confirm").disabled = false;
    $("btn-confirm").textContent = "Yes, these are right";
    $("feedback-note").textContent = "";
  }

  /** The "What this phone has learned" panel: totals per class. */
  function updateLearningPanel() {
    const all = Learning.all();
    $("learned-total").textContent = plural(all.length, "example", "examples");
    const list = $("learned-counts");
    list.replaceChildren();
    const groups = [
      ...materials().map((c) => ({ key: c.key, name: c.name, style: c })),
      {
        key: NOT_ITEM,
        name: "Not an item",
        style: BACKGROUND,
      },
    ];
    for (const group of groups) {
      const n = all.filter((e) => e.key === group.key).length;
      const row = document.createElement("li");
      const swatch = document.createElement("i");
      paint(swatch, group.style);
      const text = document.createElement("span");
      text.textContent = `${group.name} ${n}`;
      row.append(swatch, text);
      list.append(row);
    }
    $("btn-export-examples").disabled = !all.length;
    $("btn-clear-examples").disabled = !all.length;
    if (!examplesKept) {
      $("learning-note").textContent =
        "This browser can't keep examples after the page closes (private mode?). Export them before you leave.";
    }
  }

  function exportExamples() {
    const blob = Learning.exportZip();
    const now = new Date();
    const pad = (n) => String(n).padStart(2, "0");
    const link = document.createElement("a");
    link.href = URL.createObjectURL(blob);
    link.download = `recycling-examples-${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}.zip`;
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
  }

  // "Clear all" asks twice: the first tap arms it for 4 seconds
  let clearArmed = null;
  async function clearExamples() {
    const button = $("btn-clear-examples");
    if (!clearArmed) {
      button.textContent = "Tap again to delete all";
      clearArmed = setTimeout(() => {
        clearArmed = null;
        button.textContent = "Clear all";
      }, 4000);
      return;
    }
    clearTimeout(clearArmed);
    clearArmed = null;
    button.textContent = "Clear all";
    await Learning.clear();
    for (const item of items) item.exampleId = null;
    relearnAll();
  }

  /* ---------- 5. Photo: load, find, draw ---------- */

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

    const busy = $("photo-busy");
    busy.hidden = false;
    busy.textContent = model ? "Finding items…" : "Waiting for the model…";
    if (!model) return; // init() calls scanPhoto again when the model is ready
    await new Promise((resolve) => setTimeout(resolve, 30)); // let the message appear

    // the phone's detector also measures the table colour, used to pad cut-outs
    const result = Detector.findItems(photo, photo.naturalWidth, photo.naturalHeight, {
      processSize: 360,
      sensitivity: settings.sensitivity,
      minSizePercent: settings.minSizePercent,
    });
    background = result.background;

    let aiProblem = "";
    if (aiReady()) {
      busy.textContent = "Asking the AI…";
      try {
        const found = await AiDetector.findItems(
          photo,
          photo.naturalWidth,
          photo.naturalHeight,
          materials().map((c) => c.label),
          examplesForAi(),
          ai,
        );
        items = found.map((f) => aiItem(f));
        lastScanBy = "ai";
        photoMask = null;
      } catch (error) {
        console.error(error);
        aiProblem = error.message;
      }
    }
    if (!aiReady() || aiProblem) {
      items = result.boxes.map((box) => ({ box }));
      lastScanBy = "phone";
      photoMask = result.mask;
    }
    updatePhotoMask();
    resetFeedback();
    showScanSource(aiProblem);

    busy.textContent = `Checking ${plural(items.length, "item", "items")}…`;
    for (const item of items) await classifyPhotoItem(item);
    busy.hidden = true;
    renderPhoto();
  }

  /* ---------- AI detector ---------- */

  const aiReady = () => ai.on && Boolean(ai.serverUrl || ai.apiKey) && Boolean(ai.model);

  /** Turn one AI answer into an item, with scores in the model's class order. */
  function aiItem(found) {
    const k = classes.findIndex((c) => c.label === found.label);
    const rest = classes.length > 1 ? (1 - found.confidence) / (classes.length - 1) : 0;
    const scores = classes.map((c, i) => (i === k ? found.confidence : k < 0 ? 0 : rest));
    return {
      box: found.box,
      source: "ai",
      aiScores: scores,
      aiOther: k < 0,
      aiConfidence: found.confidence,
      aiDescription: found.description,
    };
  }

  /**
   * The checked examples to show the AI: corrections first (they teach the most),
   * then the newest, and at most one "not an item" in three.
   */
  function examplesForAi() {
    if (!learningOn) return [];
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
      const cls = classes.find((c) => c.key === example.key);
      if (cls) chosen.push({ image: example.image, answer: cls.label });
    }
    return chosen;
  }

  /** Say who found the items, and why the AI wasn't used if it failed. */
  function showScanSource(problem) {
    const note = $("scan-source");
    if (problem) {
      note.textContent = `AI not used: ${problem}. Items found by the phone's own detector instead.`;
      note.className = "warn";
    } else if (lastScanBy === "ai") {
      const n = examplesForAi().length;
      note.textContent = `Found by AI (${ai.model})${n ? `, using ${n} of your checked examples` : ""}.`;
      note.className = "";
    } else {
      note.textContent = "Found by the phone's own detector (no internet needed).";
      note.className = "";
    }
  }

  function loadAiSettings() {
    // A connection written into config.js: the AI is simply on, with nothing for users to set.
    // Adding ?settings to the address shows the panel again, to test other settings.
    const config = window.APP_CONFIG || {};
    const builtIn = Boolean(
      (config.aiServerUrl || "").trim() || (config.geminiApiKey || "").trim(),
    );
    const showPanel = new URLSearchParams(location.search).has("settings");
    if (builtIn && !showPanel) {
      ai.on = true;
      ai.serverUrl = (config.aiServerUrl || "").trim();
      ai.apiKey = ai.serverUrl ? "" : (config.geminiApiKey || "").trim();
      ai.model = (config.aiModel || "").trim() || DEFAULT_AI_MODEL;
      $("ai-panel").hidden = true;
      updateAiState();
      return;
    }
    if (builtIn) {
      // start from the built-in connection; what is saved on this device can override it
      ai.on = true;
      ai.serverUrl = (config.aiServerUrl || "").trim();
      ai.apiKey = (config.geminiApiKey || "").trim();
      ai.model = (config.aiModel || "").trim() || DEFAULT_AI_MODEL;
    }
    try {
      const saved = JSON.parse(localStorage.getItem("recycling-ai") || "{}");
      Object.assign(ai, saved);
    } catch (error) {
      // storage not available: settings last until the page closes
    }
    if (!ai.model) ai.model = DEFAULT_AI_MODEL;
    $("setting-use-ai").checked = ai.on;
    $("setting-ai-key").value = ai.apiKey;
    $("setting-ai-model").value = ai.model;
    $("setting-ai-server").value = ai.serverUrl;
    updateAiState();
  }

  function saveAiSettings() {
    ai.on = $("setting-use-ai").checked;
    ai.apiKey = $("setting-ai-key").value.trim();
    ai.model = $("setting-ai-model").value.trim() || DEFAULT_AI_MODEL;
    ai.serverUrl = $("setting-ai-server").value.trim();
    $("setting-ai-model").value = ai.model;
    try {
      localStorage.setItem("recycling-ai", JSON.stringify(ai));
    } catch (error) {
      // fine: works until the page closes
    }
    updateAiState();
  }

  function updateAiState() {
    const state = !ai.on ? "off" : aiReady() ? "on" : "needs a key";
    $("ai-state").textContent = state;
    $("ai-note").textContent =
      ai.on && !aiReady()
        ? "Add an API key or a server address, then Save."
        : ai.on
          ? `Using ${ai.serverUrl ? "your server" : "the key saved on this device"}.`
          : "";
  }

  async function classifyPhotoItem(item) {
    if (item.source === "ai") {
      // the AI has labelled it; the cut-out is still needed for the list, examples and learning
      item.modelScores = item.aiScores;
      item.crop = cropSquare(item.box, photo, photo.naturalWidth, photo.naturalHeight, background);
    } else {
      const { scores, crop } = await scoreItem(
        item.box,
        photo,
        photo.naturalWidth,
        photo.naturalHeight,
        background,
        PHOTO_VIEWS,
      );
      item.modelScores = scores;
      item.crop = crop;
    }
    item.features = featureModel ? Learning.features(featureModel, item.crop) : null;
    applyLearning(item);

    // small picture for the list
    const thumb = document.createElement("canvas");
    thumb.width = thumb.height = 96;
    thumb.getContext("2d").drawImage(item.crop, 0, 0, 96, 96);
    item.thumb = thumb.toDataURL("image/jpeg", 0.8);
  }

  /** Draw the boxes on the photo and fill in the list and totals. */
  function renderPhoto() {
    const overlay = $("photo-overlay");
    overlay.querySelectorAll(".box").forEach((el) => el.remove());
    const list = $("item-list");
    list.innerHTML = "";
    const decisions = items.map(decide);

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
      box.setAttribute("aria-label", `Item ${index + 1}: ${name}`);
      const tag = document.createElement("span");
      tag.textContent = `${index + 1} ${name}`;
      box.append(tag);
      box.addEventListener("click", (event) => {
        event.stopPropagation();
        if (!drawingMode) openEditor(index);
      });
      overlay.append(box);

      // row in the list
      const row = document.createElement("li");
      if (index === selected) row.className = "selected";
      const thumb = new Image();
      thumb.src = item.thumb;
      thumb.alt = "";
      const middle = document.createElement("div");
      const nameEl = document.createElement("div");
      nameEl.className = "name";
      paint(nameEl, style);
      nameEl.textContent = `${index + 1}. ${name}`;
      const source = document.createElement("div");
      source.className = "source";
      const learnedNote =
        item.learned && item.learned.weight > 0
          ? `Learned from your examples (${Math.round(item.learned.similarity * 100)}% match)`
          : "";
      source.textContent = item.override
        ? "Set by you"
        : decision.learnedNotItem
          ? `${learnedNote}: not an item`
          : decision.other
            ? `AI: ${item.aiDescription || "not plastic, can or paper"} (not counted)`
            : decision.cls
              ? learnedNote ||
                (item.source === "ai"
                  ? `AI${item.aiDescription ? `: ${item.aiDescription}` : ""}`
                  : "Model")
              : decision.background
                ? "Looks like table: remove it if the spot is empty"
                : `Leaning ${decision.guess.name.toLowerCase()}`;
      if (item.exampleId) source.textContent += " · saved as example";
      middle.append(nameEl, source);
      const score = document.createElement("div");
      score.className = "score";
      score.textContent = decision.score == null ? "–" : `${Math.round(decision.score * 100)}%`;
      row.append(thumb, middle, score);
      row.addEventListener("click", () => openEditor(index));
      list.append(row);
    });

    showTotals(tallyUp(decisions));
  }

  /* ---------- 6. Fixing mistakes ---------- */

  function openEditor(index) {
    selected = index;
    const item = items[index];
    $("editor-title").textContent = `Item ${index + 1}`;
    $("editor-scores").textContent = classes
      .map((c, k) => `${c.name} ${Math.round(item.scores[k] * 100)}%`)
      .join(" · ");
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
    item.override = key;
    closeEditor();
    await saveExample(item, key, true); // a correction is the most useful example of all
    relearnAll();
  }

  async function removeSelected() {
    if (selected < 0) return;
    const [item] = items.splice(selected, 1);
    closeEditor();
    // a removed box teaches the app what is NOT an item (a shadow, a mark on the table)
    if (!item.drawnByHand) await saveExample(item, NOT_ITEM);
    relearnAll();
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
      const item = { box, drawnByHand: true };
      await classifyPhotoItem(item);
      items.push(item);
      setDrawingMode(false);
      renderPhoto();
    });

    overlay.addEventListener("pointercancel", () => {
      start = null;
      preview.hidden = true;
    });
  }

  /* ---------- 7. Connecting buttons, sliders and inputs ---------- */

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
    const file = [...(e.clipboardData?.items || [])].find((i) => i.kind === "file");
    if (file) loadPhotoFile(file.getAsFile());
  });

  // photo tools and the fix-an-item bar
  $("btn-rescan").addEventListener("click", scanPhoto);
  $("btn-copy").addEventListener("click", copySummary);
  $("btn-confirm").addEventListener("click", confirmItems);
  $("btn-ai-save").addEventListener("click", () => {
    saveAiSettings();
    if (photo) scanPhoto();
  });
  $("setting-use-ai").addEventListener("change", () => {
    saveAiSettings();
    if (photo) scanPhoto();
  });
  $("btn-ai-forget").addEventListener("click", () => {
    $("setting-ai-key").value = "";
    saveAiSettings();
    $("ai-note").textContent = "Key removed from this device.";
  });
  $("btn-export-examples").addEventListener("click", exportExamples);
  $("btn-clear-examples").addEventListener("click", clearExamples);
  $("setting-use-learning").addEventListener("change", (event) => {
    learningOn = event.target.checked;
    relearnAll();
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

  // sliders: sensitivity and smallest item re-scan the photo; threshold just re-labels
  let rescanTimer;
  function connectSlider(id, apply, format, rescan) {
    $(id).addEventListener("input", (event) => {
      const value = Number(event.target.value);
      apply(value);
      $(`${id}-value`).textContent = format(value);
      if (rescan) {
        clearTimeout(rescanTimer);
        rescanTimer = setTimeout(scanPhoto, 350); // wait until the slider stops moving
      } else {
        renderPhoto();
      }
    });
  }
  connectSlider(
    "setting-sensitivity",
    (v) => (settings.sensitivity = v / 100),
    (v) => `${v}%`,
    true,
  );
  connectSlider(
    "setting-min-size",
    (v) => (settings.minSizePercent = v),
    (v) => `${v.toFixed(1)}%`,
    true,
  );
  connectSlider(
    "setting-threshold",
    (v) => (settings.threshold = v / 100),
    (v) => `${v}%`,
    false,
  );

  $("setting-show-mask").addEventListener("change", (event) => {
    showMask = event.target.checked;
    updatePhotoMask();
  });

  // webcam snapshot – laptops only (phones use "Take photo")
  let webcamStream = null;
  const canUseWebcam =
    window.isSecureContext &&
    navigator.mediaDevices?.getUserMedia &&
    !matchMedia("(pointer: coarse)").matches;
  if (canUseWebcam) $("btn-webcam").hidden = false;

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
        loadPhotoFile(new File([blob], "webcam.jpg", { type: "image/jpeg" }));
      },
      "image/jpeg",
      0.92,
    );
  });

  // go!
  init();
})();

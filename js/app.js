/* =========================================================
   app.js – Recycling counter
   ---------------------------------------------------------
   Sections:
     1. Settings and shared state
     2. Loading the Teachable Machine model
     3. Classifying one item (crop → model → label)
     4. Classes, controls and counts
     5. Photo mode: load a photo, find items, draw boxes
     6. Photo mode: fixing mistakes (relabel, remove, add)
     7. Live scan: camera, tracking, drawing
     8. Switching between Photo and Live scan
     9. Connecting buttons, sliders and inputs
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
   * button, and is left out of the heatmap colours. Items it wins are shown as a
   * grey dashed "Table?" box that you can remove or relabel.
   */
  const BACKGROUND_NAMES = ["background", "empty", "table", "nothing", "none"];
  const BACKGROUND = { name: "Table?", colour: "#8a94a6", ink: "#ffffff", text: "#5b6478" };
  const CROP_SIZE = 224; // Teachable Machine image models expect 224 × 224 pixels

  const settings = {
    sensitivity: 1, // >1 finds fainter items, <1 ignores more background
    minSizePercent: 0.5, // ignore blobs smaller than this % of the picture
    threshold: 0.7, // below this confidence an item is "not sure"
  };

  let model = null; // the Teachable Machine model
  let labels = []; // its class names exactly as trained, e.g. ["Plastic", "Can", "Paper"]
  let classes = []; // one entry per class: { label, key, name, one, many, colour, ink, text }

  // Photo mode
  let photo = null; // the <img> being analysed
  let background = [200, 200, 200];
  let items = []; // [{ box, scores, thumb, override }]
  let selected = -1; // index of the item being fixed
  let drawingMode = false;

  // Live scan
  let liveRunning = false;
  let liveStream = null;
  let liveFacing = "environment"; // back camera on phones
  let liveBusy = false;
  let liveTimer = null;
  let tracks = []; // items followed from frame to frame
  let scanTimes = []; // for the "scans a second" reading

  // Material heatmap (photo mode only: it needs many model runs)
  let heatmapOn = false;
  let photoMap = null; // the heatmap for the current photo, once built

  // "Show what the app sees"
  let showMask = false;
  let photoMask = null; // the detector's mask for the current photo
  let liveMask = null; // … and for the latest live frame
  const liveMaskCanvas = document.createElement("canvas");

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
      model = await loadModel();
      labels = model.getClassLabels();
      classes = buildClasses(labels);
      buildClassControls();
      setStatus(`Model ready · ${classes.map((c) => c.name).join(" / ")}`, "ok");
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
   * Live scan uses only the first view (for speed); following each item across
   * frames does the averaging there.
   */
  const PHOTO_VIEWS = [
    { margin: 1.12, mirror: false },
    { margin: 1.0, mirror: false },
    { margin: 0.92, mirror: false }, // tighter: less table, which models often mistake for paper
    { margin: 1.12, mirror: true },
  ];
  const LIVE_VIEWS = PHOTO_VIEWS.slice(0, 1);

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
    let best = 0;
    for (let k = 1; k < item.scores.length; k++) if (item.scores[k] > item.scores[best]) best = k;
    const score = item.scores[best];
    if (classes[best].isBackground)
      return { cls: null, background: true, guess: classes[best], score };
    return score >= settings.threshold
      ? { cls: classes[best], score }
      : { cls: null, guess: classes[best], score };
  }

  const styleOf = (decision) => decision.cls || (decision.background ? BACKGROUND : UNSURE);
  const nameOf = (decision) =>
    decision.cls ? decision.cls.name : decision.background ? BACKGROUND.name : UNSURE.name;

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

  /** Make one total, one fix button and one live chip per class. */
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
    const makeChip = (key, style) => {
      const chip = document.createElement("b");
      chip.id = `live-total-${key}`;
      paint(chip, style);
      return chip;
    };

    const tally = $("tally");
    const chips = $("live-totals");
    tally.replaceChildren();
    chips.replaceChildren();
    for (const c of materials()) {
      tally.append(makeTile(c.key, c, c.name));
      chips.append(makeChip(c.key, c));
    }
    tally.append(makeTile("unsure", UNSURE, UNSURE.name));
    chips.append(makeChip("unsure", UNSURE));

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
      buttons.insertBefore(button, $("btn-why"));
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

  function showTotals({ counts, unsure, total }, live) {
    for (const c of materials()) $(`count-${c.key}`).textContent = counts[c.key];
    if (classes.length) $("count-unsure").textContent = unsure;

    let headline;
    if (!total) headline = live ? "Looking…" : "No items found";
    else headline = describeCounts(counts) || "Nothing certain";
    $("summary").textContent = headline;

    let detail;
    if (live) {
      detail = total
        ? `${plural(total, "item", "items")} in view${unsure ? ` · ${unsure} not sure` : ""}. Hold steady.`
        : "No items in view yet. Spread them out on a plain surface.";
    } else {
      detail = total
        ? `${plural(total, "item", "items")} found${unsure ? ` · ${unsure} not sure, tap to fix` : ""}.`
        : "Try a plainer background, spread the items out, or raise the sensitivity. You can also add items by hand.";
    }
    $("summary-detail").textContent = detail;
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

  /* ---------- Heatmaps (photo mode) ---------- */

  /**
   * An item's scores: its own cut-out scores, averaged with the material
   * heatmap inside its box when the heatmap is on.
   */
  function combinedScores(item) {
    if (heatmapOn && photoMap) {
      const vote = Heatmap.voteInBox(photoMap, item.box);
      if (vote) return item.cropScores.map((s, k) => (s + vote[k]) / 2);
    }
    return item.cropScores;
  }

  function applyHeatmapVotes() {
    for (const item of items) if (item.cropScores) item.scores = combinedScores(item);
  }

  /** Build the material heatmap for the current photo, showing progress. */
  async function buildPhotoMap() {
    const width = photo.naturalWidth;
    const height = photo.naturalHeight;
    // window about one item across: the middle-sized item found, else 30% of the photo
    const sides = items
      .map((it) => Math.max(it.box.w * width, it.box.h * height))
      .sort((a, b) => a - b);
    const windowSide = sides.length
      ? sides[sides.length >> 1] * 1.12
      : Math.min(width, height) * 0.3;

    const busy = $("photo-busy");
    busy.hidden = false;
    photoMap = await Heatmap.materialMap(
      scoreCrop,
      labels.length,
      photo,
      width,
      height,
      windowSide,
      background,
      (done) => (busy.textContent = `Building heatmap… ${Math.round(done * 100)}%`),
    );
  }

  function updateHeatOverlay() {
    const canvas = $("heat-overlay");
    canvas.hidden = !(heatmapOn && photoMap);
    if (!canvas.hidden) {
      Heatmap.drawMaterialMap(
        photoMap,
        canvas,
        classes.map((c) => (c.isBackground ? null : c.colour)),
      );
    }
  }

  /** "Why?": show which parts of the selected item the model relied on. */
  let whyToken = 0;
  async function explainSelected() {
    if (selected < 0 || !model) return;
    const token = ++whyToken; // a newer request cancels this one
    const item = items[selected];
    const decision = decide(item);
    const cls = decision.cls || decision.guess;
    const classIndex = classes.indexOf(cls);
    const crop = cropSquare(item.box, photo, photo.naturalWidth, photo.naturalHeight, background);

    const panel = $("why-panel");
    const caption = $("why-caption");
    panel.hidden = false;
    const canvas = $("why-canvas");
    canvas.getContext("2d").drawImage(crop, 0, 0, 224, 224);
    caption.textContent = "Working… 0%";

    const occlusion = await Heatmap.occlusionMap(
      scoreCrop,
      crop,
      classIndex,
      background,
      (done) => {
        if (token === whyToken) caption.textContent = `Working… ${Math.round(done * 100)}%`;
      },
    );
    if (token !== whyToken || panel.hidden) return;
    Heatmap.drawOcclusion(occlusion, crop, canvas);
    caption.textContent = cls.isBackground
      ? "Red = the parts that made the model think this is just table. " +
        "If red covers a real item, add photos like it to that item's class in Teachable Machine."
      : `Red = the parts the model relied on to say ${cls.name.toLowerCase()} ` +
        `(${Math.round(occlusion.base * 100)}% from this view). ` +
        "Red on the table instead of the item means it learned the background.";
  }

  /* ---------- 5. Photo mode: load, find, draw ---------- */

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

    const result = Detector.findItems(photo, photo.naturalWidth, photo.naturalHeight, {
      processSize: 360,
      sensitivity: settings.sensitivity,
      minSizePercent: settings.minSizePercent,
    });
    background = result.background;
    photoMap = null;
    photoMask = result.mask;
    updatePhotoMask();
    items = result.boxes.map((box) => ({ box }));

    busy.textContent = `Checking ${plural(items.length, "item", "items")}…`;
    for (const item of items) await classifyPhotoItem(item);
    if (heatmapOn) {
      await buildPhotoMap();
      applyHeatmapVotes();
    }
    updateHeatOverlay();
    busy.hidden = true;
    renderPhoto();
  }

  async function classifyPhotoItem(item) {
    const { scores, crop } = await scoreItem(
      item.box,
      photo,
      photo.naturalWidth,
      photo.naturalHeight,
      background,
      PHOTO_VIEWS,
    );
    item.cropScores = scores;
    item.scores = combinedScores(item);

    // small picture for the list
    const thumb = document.createElement("canvas");
    thumb.width = thumb.height = 96;
    thumb.getContext("2d").drawImage(crop, 0, 0, 96, 96);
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
      source.textContent = item.override
        ? "Set by you"
        : decision.cls
          ? "Model"
          : decision.background
            ? "Looks like table: remove it if the spot is empty"
            : `Leaning ${decision.guess.name.toLowerCase()}`;
      middle.append(nameEl, source);
      const score = document.createElement("div");
      score.className = "score";
      score.textContent = decision.score == null ? "–" : `${Math.round(decision.score * 100)}%`;
      row.append(thumb, middle, score);
      row.addEventListener("click", () => openEditor(index));
      list.append(row);
    });

    showTotals(tallyUp(decisions), false);
  }

  /* ---------- 6. Photo mode: fixing mistakes ---------- */

  function openEditor(index) {
    selected = index;
    const item = items[index];
    $("editor-title").textContent = `Item ${index + 1}`;
    $("editor-scores").textContent = classes
      .map((c, k) => `${c.name} ${Math.round(item.scores[k] * 100)}%`)
      .join(" · ");
    $("editor").hidden = false;
    $("why-panel").hidden = true;
    renderPhoto();
    $("editor-buttons").querySelector("button").focus({ preventScroll: true });
  }

  function closeEditor() {
    selected = -1;
    whyToken++; // stop any "Why?" still working
    $("editor").hidden = true;
    $("why-panel").hidden = true;
    renderPhoto();
  }

  function relabelSelected(key) {
    if (selected < 0) return;
    items[selected].override = key;
    closeEditor();
  }

  function removeSelected() {
    if (selected < 0) return;
    items.splice(selected, 1);
    closeEditor();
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
      const item = { box };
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

  /* ---------- 7. Live scan ---------- */

  const liveVideo = $("live-video");
  const liveCanvas = $("live-canvas");
  const frameCanvas = document.createElement("canvas"); // copy of the current video frame

  /** How much two boxes overlap: 0 = not at all, 1 = exactly the same. */
  function overlap(a, b) {
    const ix = Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x));
    const iy = Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
    const inter = ix * iy;
    return inter / (a.w * a.h + b.w * b.h - inter);
  }

  const blendBoxes = (a, b, k) => ({
    x: a.x + (b.x - a.x) * k,
    y: a.y + (b.y - a.y) * k,
    w: a.w + (b.w - a.w) * k,
    h: a.h + (b.h - a.h) * k,
  });

  /**
   * Tracking: match this frame's items to the ones already being followed.
   * Matched items get smoothed boxes and scores (no flicker); unmatched
   * new items start a track; tracks missing for 3 scans are dropped.
   */
  function updateTracks(detections) {
    const used = new Set();
    for (const track of tracks) {
      let bestIndex = -1;
      let bestOverlap = 0.2;
      detections.forEach((d, j) => {
        if (used.has(j)) return;
        const o = overlap(track.box, d.box);
        if (o > bestOverlap) {
          bestOverlap = o;
          bestIndex = j;
        }
      });
      if (bestIndex >= 0) {
        const d = detections[bestIndex];
        used.add(bestIndex);
        track.box = blendBoxes(track.box, d.box, 0.5);
        track.scores = track.scores.map((s, k) => s * 0.65 + d.scores[k] * 0.35);
        track.hits++;
        track.misses = 0;
      } else {
        track.misses++;
      }
    }
    tracks = tracks.filter((t) => t.misses <= 2);
    detections.forEach((d, j) => {
      if (!used.has(j)) tracks.push({ box: d.box, scores: d.scores, hits: 1, misses: 0 });
    });
  }

  // only show items seen in at least 2 scans, so one-frame glitches never count
  const visibleTracks = () => tracks.filter((t) => t.hits >= 2 && !decide(t).background);

  function drawLiveBoxes() {
    const rect = liveCanvas.getBoundingClientRect();
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const w = Math.round(rect.width * dpr);
    const h = Math.round(rect.height * dpr);
    if (liveCanvas.width !== w || liveCanvas.height !== h) {
      liveCanvas.width = w;
      liveCanvas.height = h;
    }
    const ctx = liveCanvas.getContext("2d");
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, rect.width, rect.height);
    ctx.font = "600 13px system-ui, sans-serif";

    if (showMask && liveMask) {
      paintMask(liveMask, liveMaskCanvas);
      ctx.drawImage(liveMaskCanvas, 0, 0, rect.width, rect.height);
    }

    visibleTracks().forEach((track, index) => {
      const decision = decide(track);
      const style = styleOf(decision);
      const x = track.box.x * rect.width;
      const y = track.box.y * rect.height;
      const bw = track.box.w * rect.width;
      const bh = track.box.h * rect.height;

      // the box (dashed when not sure)
      ctx.lineWidth = 3;
      ctx.strokeStyle = style.colour;
      ctx.setLineDash(decision.cls ? [] : [7, 5]);
      ctx.beginPath();
      if (ctx.roundRect) ctx.roundRect(x, y, bw, bh, 8);
      else ctx.rect(x, y, bw, bh);
      ctx.stroke();
      ctx.setLineDash([]);

      // the label above it (or below, if there is no room)
      const text = `${index + 1} ${nameOf(decision)} ${Math.round(decision.score * 100)}%`;
      const tagWidth = ctx.measureText(text).width + 12;
      let tagY = y - 22;
      if (tagY < 2) tagY = y + bh + 2;
      const tagX = Math.min(x, rect.width - tagWidth - 2);
      ctx.fillStyle = style.colour;
      ctx.fillRect(tagX, tagY, tagWidth, 20);
      ctx.fillStyle = style.ink;
      ctx.fillText(text, tagX + 6, tagY + 14);
    });
  }

  function showLiveTotals() {
    const totals = tallyUp(visibleTracks().map(decide));
    showTotals(totals, true);

    // chips on the camera view: every class, plus "not sure" only when there are some
    for (const c of materials()) {
      $(`live-total-${c.key}`).textContent = plural(totals.counts[c.key], c.one, c.many);
    }
    $("live-total-unsure").textContent = `${totals.unsure} not sure`;
    $("live-total-unsure").hidden = !totals.unsure;
    $("live-totals").hidden = false;
  }

  /** One live scan: copy the frame → find items → classify each → track → draw. */
  async function liveScanOnce() {
    const width = liveVideo.videoWidth;
    const height = liveVideo.videoHeight;
    if (frameCanvas.width !== width || frameCanvas.height !== height) {
      frameCanvas.width = width;
      frameCanvas.height = height;
    }
    frameCanvas.getContext("2d").drawImage(liveVideo, 0, 0, width, height);

    const result = Detector.findItems(frameCanvas, width, height, {
      processSize: 300, // a bit smaller than photo mode, for speed
      sensitivity: settings.sensitivity,
      minSizePercent: settings.minSizePercent,
    });

    liveMask = result.mask;
    const detections = [];
    for (const box of result.boxes.slice(0, 12)) {
      const { scores } = await scoreItem(
        box,
        frameCanvas,
        width,
        height,
        result.background,
        LIVE_VIEWS,
      );
      detections.push({ box, scores });
    }

    updateTracks(detections);
    drawLiveBoxes();
    showLiveTotals();

    const now = performance.now();
    scanTimes.push(now);
    scanTimes = scanTimes.filter((t) => now - t < 2000);
    setStatus(`Live scan running · ${(scanTimes.length / 2).toFixed(1)} scans a second`, "ok");
  }

  /** The live loop: scan whenever the previous scan has finished. */
  async function liveLoop() {
    if (!liveRunning) return;
    const ready = model && liveVideo.readyState >= 2 && liveVideo.videoWidth && !document.hidden;
    if (!liveBusy && ready) {
      liveBusy = true;
      try {
        await liveScanOnce();
      } catch (error) {
        console.error(error);
      } finally {
        liveBusy = false;
      }
    }
    liveTimer = setTimeout(liveLoop, 40);
  }

  async function startLive() {
    stopLive(true);
    if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia) {
      setStatus(
        "Live scan needs the camera, which only opens from an https:// link or a file opened on a computer.",
        "err",
      );
      return;
    }
    try {
      liveStream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: { facingMode: { ideal: liveFacing }, width: { ideal: 960 }, height: { ideal: 720 } },
      });
    } catch (error) {
      setStatus(
        error.name === "NotAllowedError"
          ? "Camera access was blocked. Allow it for this page and try again."
          : `No camera could be opened (${error.name}).`,
        "err",
      );
      return;
    }

    liveVideo.srcObject = liveStream;
    liveVideo.hidden = false;
    $("live-hint").hidden = true;
    $("live-stage").classList.add("running");
    await liveVideo.play().catch(() => {});

    $("btn-live-start").textContent = "Stop";
    $("btn-live-freeze").disabled = false;
    $("results-label").innerHTML = '<span class="live-dot"></span>Live count';
    $("item-list").hidden = true;

    const cameras = (await navigator.mediaDevices.enumerateDevices()).filter(
      (d) => d.kind === "videoinput",
    );
    $("btn-live-flip").hidden = cameras.length < 2;

    setStatus(model ? "Live scan running" : "Waiting for the model…", "ok");
    navigator.wakeLock?.request("screen").catch(() => {}); // keep the screen on if allowed

    tracks = [];
    scanTimes = [];
    liveRunning = true;
    liveLoop();
  }

  function stopLive(quiet) {
    liveRunning = false;
    clearTimeout(liveTimer);
    liveStream?.getTracks().forEach((track) => track.stop());
    liveStream = null;
    $("btn-live-start").textContent = "Start live scan";
    $("btn-live-freeze").disabled = true;
    $("live-totals").hidden = true;
    if (!quiet) {
      liveVideo.hidden = true;
      $("live-hint").hidden = false;
      $("live-stage").classList.remove("running");
      tracks = [];
      drawLiveBoxes();
      setStatus("Live scan stopped", "ok");
    }
  }

  /** Freeze & fix: take the current frame into Photo mode. */
  function freezeLiveFrame() {
    if (!liveVideo.videoWidth) return;
    const canvas = document.createElement("canvas");
    canvas.width = liveVideo.videoWidth;
    canvas.height = liveVideo.videoHeight;
    canvas.getContext("2d").drawImage(liveVideo, 0, 0);
    canvas.toBlob(
      (blob) => {
        setMode("photo");
        loadPhotoFile(new File([blob], "live.jpg", { type: "image/jpeg" }));
      },
      "image/jpeg",
      0.92,
    );
  }

  /* ---------- 8. Switching between Photo and Live scan ---------- */

  function setMode(mode) {
    const live = mode === "live";
    $("tab-photo").setAttribute("aria-selected", !live);
    $("tab-live").setAttribute("aria-selected", live);
    $("photo-mode").hidden = live;
    $("live-mode").hidden = !live;
    closeEditor();
    setDrawingMode(false);

    if (live) {
      $("item-list").hidden = true;
      $("results-label").textContent = "Live count";
      showTotals(tallyUp([]), true);
    } else {
      if (liveRunning || liveStream) stopLive(false);
      $("item-list").hidden = false;
      $("results-label").textContent = "In this photo";
      renderPhoto();
      if (!photo) {
        $("summary").textContent = "No photo yet";
        $("summary-detail").textContent = "Counts appear here after you take a photo.";
      }
    }
  }

  /* ---------- 9. Connecting buttons, sliders and inputs ---------- */

  // tabs
  $("tab-photo").addEventListener("click", () => setMode("photo"));
  $("tab-live").addEventListener("click", () => setMode("live"));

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

  // live scan
  $("btn-live-start").addEventListener("click", () =>
    liveRunning ? stopLive(false) : startLive(),
  );
  $("btn-live-flip").addEventListener("click", () => {
    liveFacing = liveFacing === "user" ? "environment" : "user";
    startLive();
  });
  $("btn-live-freeze").addEventListener("click", freezeLiveFrame);
  new ResizeObserver(() => {
    if (liveRunning) drawLiveBoxes();
  }).observe(liveCanvas);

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

  $("btn-why").addEventListener("click", explainSelected);

  $("setting-heatmap").addEventListener("change", async (event) => {
    heatmapOn = event.target.checked;
    if (heatmapOn && photo && model && !photoMap && items.length) {
      await buildPhotoMap();
      $("photo-busy").hidden = true;
    }
    applyHeatmapVotes();
    updateHeatOverlay();
    renderPhoto();
  });

  $("setting-show-mask").addEventListener("change", (event) => {
    showMask = event.target.checked;
    updatePhotoMask();
    if (liveRunning) drawLiveBoxes();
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

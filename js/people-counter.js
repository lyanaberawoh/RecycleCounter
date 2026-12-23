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
   gender, age or identity.

   Shared learning (v24): corrections go to the same database as the
   Recycling Counter's (kind "people") – never a picture, only a few words
   about each corrected box (e.g. "camera on tripod") and roughly where in
   the photo a missed person was. Lessons learned from many users are added
   to the AI's instructions.
   ========================================================= */

const PeopleCounter = (() => {
  const $ = (id) => document.getElementById(id);
  // Two requests per photo must fit Groq's free plan (about 8,000 tokens a minute, each picture
  // about 2,000 plus the room kept for the answer), so the answers are kept short.
  const OUTPUT_TOKENS = 2400; // room for about 100 short boxes
  const CHECK_TOKENS = 600; // the check also names each close-up in a few words
  const MAX_PEOPLE = 100;
  const MIN_SURE = 0.3; // boxes the AI itself is less sure of than this are dropped
  const MAX_CHECK = 36; // the second look checks up to 36 boxes (a 6 × 6 sheet)

  let photo = null; // the loaded <img>
  let people = []; // [{ box: {x, y, w, h} in 0–1, byHand, removed }]
  let aiTotal = 0; // the AI's own count, which may include people too small to box
  let adding = false;
  let looking = false; // "Look closer" is running
  let scanId = ""; // this photo's id in the shared corrections
  let what = new Map(); // the check's few words about each close-up, by number
  let confirmed = false; // "Yes, this count is right" was tapped for this photo

  /* ---------- shared learning (see shared-learning.js and the worker) ---------- */

  /** Lessons from many users' corrections, added to the AI's instructions. */
  function lessonText() {
    const lessons = SharedLearning.lessons("people");
    if (!lessons.length) return "";
    return [
      "",
      "Lessons from people's corrections of earlier photos. Follow them:",
      ...lessons.map((l) => `- ${l}`),
    ].join("\n");
  }

  /** A few neutral words about a box: never anything about who a person is. */
  function neutral(words) {
    return String(words || "")
      .toLowerCase()
      .replace(
        /\b(man|men|woman|women|boy|boys|girl|girls|lady|ladies|gentleman|gentlemen|male|female|guy|guys|kid|kids|child|children|baby|teen|teenager|old|young|elderly|aunt|uncle|mother|father|mum|dad|bride|groom)\b/g,
        "person",
      )
      .replace(/[^a-z\s-]/g, "")
      .replace(/\b(person)( person)+\b/g, "person")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 40);
  }

  /** Roughly where in the photo a missed person was (no picture is ever sent). */
  function placeOf(box) {
    const cx = box.x + box.w / 2;
    const cy = box.y + box.h / 2;
    if (cx < 0.12) return "left-edge";
    if (cx > 0.88) return "right-edge";
    if (cy < 0.12) return "top-edge";
    if (cy > 0.88) return "bottom-edge";
    const others = people.filter((p) => !p.removed && !p.byHand && !p.byLook);
    const near = others.some(
      (p) =>
        Math.abs(p.box.x + p.box.w / 2 - cx) < p.box.w * 2.5 &&
        Math.abs(p.box.y + p.box.h / 2 - cy) < p.box.h * 2.5,
    );
    return near ? "middle" : "background";
  }

  /**
   * Send this photo's corrections (once each): boxes the user removed, boxes the check
   * rejected that the user put back, and people added by hand or found by Look closer.
   */
  function shareCorrections(confirm = false) {
    if (!scanId || !SharedLearning.on()) return;
    const events = [];
    for (const person of people) {
      let action = "";
      if (person.byHand) action = person.removed ? "" : "add";
      else if (person.byLook) action = person.removed ? "remove" : "add";
      else if (person.byCheck) action = person.removed ? "" : "restore";
      else if (person.removed) action = "remove";
      if (!action || person.shared) continue; // nothing to say, or already sent
      person.shared = action;
      events.push({
        action,
        ai_label: person.byHand ? "" : "person",
        ai_description: action === "add" ? "" : person.what || "",
        user_label: action === "remove" ? "not a person" : "person",
        place: action === "add" ? placeOf(person.box) : "",
      });
    }
    if (confirm && !confirmed) {
      confirmed = true;
      events.push({ action: "confirm", user_label: String(counted().length) });
    }
    SharedLearning.report(scanId, events, "people");
  }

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

  /** What counts as a person: shared by the first count and "Look closer". */
  const WHO_COUNTS = [
    "Count EVERY real person, whichever way they face:",
    "- facing the camera, side-on, looking down or away, or seen from the back (back of the head, hair, a headscarf or a hat);",
    "- standing, sitting, bending or walking; adults and children;",
    "- partly hidden behind other people, furniture, equipment or the edge of the photo;",
    "- far away, small, in the background or in a dark part of the photo.",
    "A person standing behind another person counts if any part of their head can be seen.",
    "Look across the whole photo in order: left to right, then front to back, and check the gaps between people.",
    "Count everyone in exactly the same way. Do not judge or mention anyone's gender, age, race or identity.",
    "NOT people: posters, screens, photos, paintings, statues, mannequins, dolls, reflections; chairs, cameras, tripods,",
    "lights, monitors, bags, clothes, flowers, dark shapes and shadows.",
    "If you are not sure something is a person, still box it but give it a low sure (0.3 to 0.6): the app double-checks it.",
    "Give ONE box per person, around their HEAD only (head and hair, or headscarf or hat), never the whole body.",
    "If the head is hidden but the body clearly shows, box the top of the part you can see.",
    "Never give two boxes for the same person, and never one box for two people.",
  ];

  function instructions() {
    return [
      "You count people in photos of rooms, events and crowds.",
      "Find every person in the LAST picture.",
      ...WHO_COUNTS,
      "The photo is exactly 1000 x 1000 pixels. Grey bars at the edges are padding: never box them.",
      "Each box is [x_min, y_min, x_max, y_max, sure] in pixels of this 1000 x 1000 photo",
      "(0,0 is the top-left corner, 1000,1000 the bottom-right corner); sure is how sure you are",
      "that it is a real person, from 0 to 1.",
      `List at most ${MAX_PEOPLE} boxes. "total" is your count of all the people in the photo,`,
      "including any too small or too hidden to box.",
      "Reply with JSON only, in exactly this shape:",
      '{"people":[[x_min,y_min,x_max,y_max,0.95],[x_min,y_min,x_max,y_max,0.5]],"total":2}',
      'If there are no people, reply {"people":[],"total":0}.',
    ].join("\n");
  }

  function buildRequest(photoUrl, model) {
    const request = {
      model,
      messages: [
        { role: "system", content: instructions() + lessonText() },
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
      if (box) boxes.push(headOf(box, square));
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
   * Heads only: a box much taller than it is wide is a whole body, so it is cut down to its
   * top (the head). Without this, one person's body box could cover, and swallow, the head
   * of someone standing behind them. Sizes are compared in pixels, not fractions.
   */
  function headOf(box, square) {
    const pw = box.w * square.w; // the box in pixels of the 1000 × 1000 photo
    const ph = box.h * square.h;
    if (ph <= pw * 1.8) return box;
    const headW = pw * 0.7;
    const headH = Math.min(ph, pw * 0.8);
    return {
      x: box.x + (box.w - headW / square.w) / 2,
      y: box.y,
      w: headW / square.w,
      h: headH / square.h,
    };
  }

  /**
   * Count each person once: two boxes are the same person only when they cover the same spot
   * AND are about the same size (a small head next to a big one is a different person).
   * Returns the boxes kept and how many repeats were dropped.
   */
  function samePerson(a, b) {
    const areaA = a.w * a.h;
    const areaB = b.w * b.h;
    const ratio = Math.max(areaA, areaB) / Math.min(areaA, areaB);
    const w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
    const h = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
    if (w <= 0 || h <= 0) return false;
    const shared = w * h;
    const iou = shared / (areaA + areaB - shared);
    return iou >= 0.45 || (ratio <= 2.5 && overlap(a, b) >= 0.7);
  }

  function mergeRepeats(boxes, already = []) {
    const kept = [];
    for (const box of boxes) {
      if (![...already, ...kept].some((k) => samePerson(k, box))) kept.push(box);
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
          content:
            [
              `The picture is a sheet of ${count} numbered close-ups cut from one photo of a room or crowd.`,
              "The middle of each close-up was marked as a person's head.",
              "For each number, decide: does the MIDDLE of that close-up really show a person (a human head, face or hair, or a person's body)?",
              "Chairs, monitors, bags, clothes, dark shapes, shadows and furniture are not people.",
              "People only shown in posters, screens or mirrors are not people.",
              "Also name what is in the middle of each close-up in 2 to 4 neutral words, such as",
              '"person seen from behind", "person side-on", "person partly hidden", "camera on tripod", "chair back".',
              "Never mention gender, age, race or identity.",
              'Reply with JSON only: {"person":[numbers],"not_person":[numbers],"what":{"1":"words","2":"words"}}, using every number once.',
            ].join("\n") + lessonText(),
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
    what = new Map(); // a few words about each close-up, for shared learning
    if (!boxes.length || boxes.length > MAX_CHECK) return new Set();
    try {
      const data = await AiDetector.send(
        checkRequest(closeUpSheet(boxes), boxes.length, ai.model),
        ai,
      );
      const text = String(data?.choices?.[0]?.message?.content || "");
      const reply = JSON.parse((text.match(/\{[\s\S]*\}/) || ["{}"])[0]);
      const no = (Array.isArray(reply.not_person) ? reply.not_person : []).map(Number);
      for (const [n, words] of Object.entries(reply.what || {}))
        what.set(Number(n), neutral(words));
      return new Set(no.filter((n) => n >= 1 && n <= boxes.length));
    } catch (error) {
      console.warn("Second look skipped:", error.message); // e.g. the per-minute limit: keep all
      return new Set();
    }
  }

  /* ---------- "Look closer": search each half of the photo, zoomed in, for missed people ---------- */

  /** The two overlapping halves: left and right for a wide photo, top and bottom for a tall one. */
  function halves() {
    const wide = photo.naturalWidth >= photo.naturalHeight;
    return wide
      ? [
          { x: 0, y: 0, w: 0.56, h: 1, name: "left" },
          { x: 0.44, y: 0, w: 0.56, h: 1, name: "right" },
        ]
      : [
          { x: 0, y: 0, w: 1, h: 0.56, name: "top" },
          { x: 0, y: 0.44, w: 1, h: 0.56, name: "bottom" },
        ];
  }

  /** One half, enlarged to fill 1000 × 1000 (grey padding), with the counted people marked in pink. */
  function halfPicture(part) {
    const W = photo.naturalWidth;
    const H = photo.naturalHeight;
    const sw = part.w * W;
    const sh = part.h * H;
    const scale = 1000 / Math.max(sw, sh);
    const dw = sw * scale;
    const dh = sh * scale;
    const square = { x: (1000 - dw) / 2, y: (1000 - dh) / 2, w: dw, h: dh };
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 1000;
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#808080";
    ctx.fillRect(0, 0, 1000, 1000);
    ctx.drawImage(photo, part.x * W, part.y * H, sw, sh, square.x, square.y, dw, dh);
    ctx.strokeStyle = "#ff2bd6";
    ctx.lineWidth = 4;
    for (const person of counted()) {
      const b = person.box;
      ctx.strokeRect(
        square.x + ((b.x - part.x) / part.w) * dw,
        square.y + ((b.y - part.y) / part.h) * dh,
        (b.w / part.w) * dw,
        (b.h / part.h) * dh,
      );
    }
    return { url: canvas.toDataURL("image/jpeg", 0.85), square };
  }

  function lookRequest(url, model) {
    const request = {
      model,
      messages: [
        {
          role: "system",
          content:
            [
              "You help count people. The picture is part of a photo, enlarged.",
              "People who are already counted have a PINK box around their head.",
              "Find every person who does NOT have a pink box yet: people facing away, side-on, behind others,",
              "small in the background, in the dark, or cut off by the edge.",
              ...WHO_COUNTS,
              "Grey bars at the edges are padding. Boxes are [x_min, y_min, x_max, y_max, sure] in pixels of",
              "this 1000 x 1000 picture.",
              'Reply with JSON only: {"people":[[x_min,y_min,x_max,y_max,0.8]]}. If everyone already has a',
              'pink box, reply {"people":[]}.',
            ].join("\n") + lessonText(),
        },
        {
          role: "user",
          content: [
            { type: "text", text: "Box every person without a pink box:" },
            { type: "image_url", image_url: { url } },
          ],
        },
      ],
      response_format: { type: "json_object" },
      temperature: 0.1,
      max_completion_tokens: 1200,
    };
    if (/qwen/i.test(model)) request.reasoning_effort = "none";
    return request;
  }

  /** Send, and if Groq's per-minute limit is reached, wait for it once and try again. */
  async function sendPatiently(request, ai, wait) {
    try {
      return await AiDetector.send(request, ai);
    } catch (error) {
      if (error.status !== 429) throw error;
      await wait();
      return AiDetector.send(request, ai);
    }
  }

  async function lookCloser() {
    if (!photo || looking) return;
    const ai = connection();
    if (!ready(ai)) return;
    looking = true;
    setAdding(false);
    $("people-look").disabled = true;
    $("people-busy").hidden = false;
    let found = 0;
    let problem = "";
    for (const [n, part] of halves().entries()) {
      $("people-busy").textContent = `Looking closer (${n + 1} of 2)…`;
      try {
        const picture = halfPicture(part);
        const data = await sendPatiently(lookRequest(picture.url, ai.model), ai, async () => {
          for (let s = 30; s > 0; s--) {
            $("people-busy").textContent = `The free AI needs a short break… ${s}s`;
            await new Promise((r) => setTimeout(r, 1000));
          }
          $("people-busy").textContent = `Looking closer (${n + 1} of 2)…`;
        });
        const { boxes } = readPeople(data, picture.square);
        // from this half back to the whole photo
        const whole = boxes.map((b) => ({
          x: part.x + b.x * part.w,
          y: part.y + b.y * part.h,
          w: b.w * part.w,
          h: b.h * part.h,
        }));
        const { kept } = mergeRepeats(
          whole,
          people.filter((p) => !p.removed || p.byCheck).map((p) => p.box),
        );
        for (const box of kept)
          people.push({
            box,
            byHand: false,
            removed: false,
            byLook: true,
            what: "found by look closer",
          });
        found += kept.length;
        // keep the numbers in reading order
        const order = inReadingOrder(people.map((person) => person.box));
        people = order.map((box) => people.find((person) => person.box === box));
        render();
      } catch (error) {
        console.error(error);
        problem = ` (part of the photo could not be checked: ${error.message})`;
      }
    }
    looking = false;
    $("people-look").disabled = false;
    $("people-busy").hidden = true;
    $("people-source").textContent =
      (found
        ? `Looking closer found ${plural(found, "more person", "more people")} (dotted boxes). Tap any that aren't people.`
        : "Looking closer found nobody else.") + problem;
    render();
  }

  async function scan() {
    if (!photo) return;
    shareCorrections(); // the last photo's corrections, before they are cleared
    scanId = SharedLearning.newScanId();
    confirmed = false;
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
        what: what.get(i + 1) || "",
      }));
      SharedLearning.reportScan(scanId, people.length, ai.model, "people");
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
        "box person" +
        (person.removed ? " removed" : "") +
        (person.byHand ? " by-hand" : "") +
        (person.byLook ? " by-look" : "");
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
    $("people-look").disabled = !photo || looking || !$("people-busy").hidden;
    $("people-confirm-box").hidden = !photo || !$("people-busy").hidden;
    $("people-share-note").hidden = !SharedLearning.on();
    if (!confirmed) $("people-confirm-note").textContent = "";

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
    // ask the user to double-check: the people the AI misses most
    detail +=
      " Please double-check: people facing away, at the back or at the edges are the easiest to miss. Use Look closer, or Add a missed person.";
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
    $("people-look").addEventListener("click", lookCloser);
    $("people-confirm").addEventListener("click", () => {
      shareCorrections(true);
      render();
      $("people-confirm-note").textContent = SharedLearning.on()
        ? "Thanks! Your corrections help the AI count better for everyone."
        : "Thanks!";
    });
    // corrections are also sent when the user leaves the page or switches app
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "hidden") shareCorrections();
    });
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

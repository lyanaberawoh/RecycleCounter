/* =========================================================
   ai-detector.js – finds and labels items with a Groq vision model
   ---------------------------------------------------------
   One request does both jobs: it finds every separate item in
   the photo AND says what material each one is.

   What is sent (Groq's OpenAI-style "chat completions" format):
     • the photo, as a 1000 × 1000 square (made smaller and padded with grey)
     • 1 item that people corrected or confirmed in this app,
       each with its right label ("this was a Can"). This is how the
       AI "learns" from testing: it isn't retrained, but it sees your
       example every time. (Kept to 1 so a request fits Groq's
       free plan; see MAX_EXAMPLES.)

   What comes back (asked for as JSON):
     { "items": [{ "bbox_2d": [x_min, y_min, x_max, y_max],  // pixels on the 1000 × 1000 square
                   "label": "Can",                           // a class, or "Other"
                   "description": "crushed drink can",
                   "confidence": 0.9 }] }

   Two ways to reach Groq:
     • your own small server that holds the key (tools/groq-proxy-worker.js),
       so a public website never contains the key, or
     • a Groq API key saved on this device (quick for testing).
   ========================================================= */

const AiDetector = (() => {
  const API = "https://api.groq.com/openai/v1/chat/completions";
  const SQUARE = 1000; // the photo is sent as a 1000 × 1000 square (see photoAsSquare)
  // Kept small for Groq's free plan (about 8,000 tokens a minute; each picture counts as
  // about 2,000 and the answer up to OUTPUT_TOKENS). The model takes at most 3 pictures,
  // so MAX_EXAMPLES can go up to 2 on a paid plan.
  const MAX_EXAMPLES = 1;
  const OUTPUT_TOKENS = 1200; // room for the answer: about 25 items with type and size
  const OTHER = "Other";

  /**
   * The photo as a 1000 × 1000 square JPEG: the photo is shrunk to fit and centred,
   * with grey bars filling the rest. On this square, pixel positions and "0–1000"
   * positions are the same numbers, so the boxes come back right whichever way the
   * model measures them. Returns the picture and where the photo sits inside it.
   */
  function photoAsSquare(image, width, height) {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = SQUARE;
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#808080";
    ctx.fillRect(0, 0, SQUARE, SQUARE);
    const scale = SQUARE / Math.max(width, height);
    const w = width * scale;
    const h = height * scale;
    const x = (SQUARE - w) / 2;
    const y = (SQUARE - h) / 2;
    ctx.drawImage(image, x, y, w, h);
    return { url: canvas.toDataURL("image/jpeg", 0.85), x, y, w, h };
  }

  /** What each category may contain, and the detail ("type") the AI gives for it. */
  const TYPES = {
    plastic: ["PET #1", "HDPE #2"],
    can: ["Aluminium"],
    paper: ["Office paper", "Print & packaging"],
  };
  /** Bottle sizes the AI picks from (plastic water and drink bottles only). */
  const SIZES = ["330–355 ml", "500 ml", "600–750 ml", "1–1.5 L"];

  /** The instructions for the AI. */
  function instructions(classNames) {
    return [
      "You count recyclable items in photos for a recycling app.",
      "Find EVERY separate physical item in the LAST picture and draw a tight box around each one.",
      "Each item gets its own box, even when items touch or overlap.",
      "Do not box shadows, reflections, patches of sunlight, marks or patterns on the table, or the table itself.",
      `Label each item with exactly one of: ${classNames.join(", ")}, or ${OTHER}. Be strict: only the items listed below count as recyclable; everything else is ${OTHER}.`,
      "Plastic: ONLY these two kinds.",
      "  PET #1: clear water bottles, soft drink bottles, juice bottles, mouthwash bottles, clear food containers.",
      "  HDPE #2: shampoo, conditioner and detergent bottles, milk jugs, jerrycans, sturdy buckets.",
      `  Every other plastic is ${OTHER}: bags, wrappers, films, cups, straws, cutlery, foam boxes, black or coloured food trays, toys.`,
      `Can: ONLY aluminium drink cans (soft drinks, beer, energy drinks, sparkling water), including crushed ones. Steel or tin food cans, biscuit tins, aerosol cans and other metal are ${OTHER}.`,
      "Paper: ONLY these two kinds of flat, thin recyclable paper.",
      "  Office paper: printer paper, notebooks, envelopes (plastic-window envelopes too), flyers, catalogs.",
      "  Print & packaging: newspapers, magazines, kraft paper, paper grocery or gift bags without foil or glitter.",
      `  Cardboard is NOT Paper: shipping boxes, cereal boxes, tissue boxes, egg cartons, paper tubes and any other card or carton are ${OTHER}.`,
      `  Paper with foil, glitter or wax, paper cups, tissues, napkins and greasy or food-stained paper are ${OTHER}.`,
      `${OTHER}: anything not listed above (glass, food, cloth, electronics, other plastics and metals, people, hands).`,
      'type: the kind within the label. Plastic: "PET #1" or "HDPE #2". Can: "Aluminium".',
      `Paper: \"Office paper\" or \"Print & packaging\". ${OTHER}: \"\".`,
      `size: ONLY for plastic water or drink bottles, the closest of ${SIZES.map((x) => `\"${x}\"`).join(", ")}.`,
      'Judge it from the bottle\'s shape and its size next to the other items. Use "" for anything that is not such a bottle, or if you cannot tell.',
      "The photo is exactly 1000 x 1000 pixels. Grey bars at the edges are padding: never box them.",
      "bbox_2d is [x_min, y_min, x_max, y_max] in pixels of this 1000 x 1000 photo",
      "(0,0 is the top-left corner, 1000,1000 the bottom-right corner). x goes left to right, y top to bottom.",
      "Each box must tightly cover only its own item.",
      "confidence is how sure you are of the label, from 0 to 1.",
      "description is 2 to 4 words, e.g. 'clear water bottle' or 'crushed soda can'.",
      "Earlier pictures, if any, are single items checked by people: when an item in the photo",
      "looks like one of them, use that example's label.",
      "Reply with JSON only, in exactly this shape:",
      '{"items":[{"bbox_2d":[x_min,y_min,x_max,y_max],"label":"...","type":"...","size":"...","description":"...","confidence":0.9}]}',
      'Return at most 25 items. If there are no items, reply {"items":[]}.',
    ].join("\n");
  }

  /** The AI's "type", kept only if it is one of the allowed kinds for that label. */
  function readType(label, value) {
    const allowed = TYPES[String(label).toLowerCase()] || [];
    const wanted = String(value || "")
      .trim()
      .toLowerCase()
      .replace(/\s+/g, " ");
    return (
      allowed.find(
        (t) => t.toLowerCase() === wanted || wanted.startsWith(t.toLowerCase().split(" ")[0]),
      ) || ""
    );
  }

  /** The AI's bottle size, matched to one of SIZES by its numbers ("500ml", "1.5 L" and so on). */
  function readSize(value) {
    const text = String(value || "")
      .toLowerCase()
      .replace(/\s+/g, "");
    if (!text) return "";
    const exact = SIZES.find((x) => x.toLowerCase().replace(/\s+/g, "") === text);
    if (exact) return exact;
    const n = parseFloat(text.replace(",", "."));
    if (!Number.isFinite(n)) return "";
    const ml = /l$|litre|liter/.test(text) && !/ml/.test(text) ? n * 1000 : n;
    if (ml >= 300 && ml < 420) return SIZES.at(0);
    if (ml >= 420 && ml < 560) return SIZES.at(1);
    if (ml >= 560 && ml < 850) return SIZES.at(2);
    if (ml >= 850 && ml <= 1600) return SIZES.at(3);
    return "";
  }

  /** Rules learned from many users' corrections (shared-learning.js), added to the instructions. */
  function lessonText(lessons) {
    if (!lessons || !lessons.length) return "";
    return [
      "",
      "Lessons from people's corrections of earlier photos. Follow them when an item matches:",
      ...lessons.map((l) => `- ${l}`),
    ].join("\n");
  }

  /** The request body: examples first, then the photo. */
  function buildRequest(photoUrl, classNames, examples, model, lessons = []) {
    const content = [];
    examples.forEach((example, i) => {
      content.push({
        type: "text",
        text: `Example ${i + 1} (checked by a person): ${example.answer}`,
      });
      content.push({ type: "image_url", image_url: { url: example.image } });
    });
    content.push({ type: "text", text: "Now find and label every item in this photo:" });
    content.push({ type: "image_url", image_url: { url: photoUrl } });
    const request = {
      model,
      messages: [
        { role: "system", content: instructions(classNames) + lessonText(lessons) },
        { role: "user", content },
      ],
      response_format: { type: "json_object" },
      temperature: 0.2,
      max_completion_tokens: OUTPUT_TOKENS,
    };
    // Qwen models can "think" first; for this job a direct answer is faster and just as good
    if (/qwen/i.test(model)) request.reasoning_effort = "none";
    return request;
  }

  /** A plain-English message for a failed request, with Groq's or the worker's own reason. */
  function explain(status, message) {
    const text = (message || "").slice(0, 160);
    const reason = text ? ` (${text})` : "";
    if (/GROQ_API_KEY/.test(text) || /^Not allowed/.test(text)) return text; // from your worker
    if (status === 401) return "the Groq API key is not valid";
    if (status === 403) return `the Groq API key is not allowed to do this${reason}`;
    if (status === 404 || /model.*(not found|does not exist|decommissioned)/i.test(text)) {
      return `the model name was not found: check aiModel in config.js${reason}`;
    }
    if (status === 413) return "the photo is too large for the AI";
    if (/request too large|tokens per minute|\(OTPM\)|\(ITPM\)|\(TPM\)/i.test(text)) {
      return `the request is bigger than your Groq plan allows per minute${reason}`;
    }
    if (status === 429)
      return `too many requests or the free limit is used up; wait a minute${reason}`;
    if (status >= 500 || status === 498) return `the AI is busy or down${reason}`;
    return text || `error ${status}`;
  }

  /** Send the request once, through your server or straight to Groq with a key. */
  async function sendOnce(request, { apiKey, serverUrl }) {
    let response;
    try {
      if (serverUrl) {
        // sent as plain text, so the browser doesn't have to ask the server for permission first
        response = await fetch(serverUrl, {
          method: "POST",
          headers: { "Content-Type": "text/plain;charset=utf-8" },
          body: JSON.stringify(request),
        });
      } else {
        response = await fetch(API, {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
          body: JSON.stringify(request),
        });
      }
    } catch (error) {
      const problem = new Error("no connection to the AI (are you online?)");
      problem.status = 0;
      throw problem;
    }
    let data = null;
    try {
      data = await response.json();
    } catch (error) {
      data = null;
    }
    if (!response.ok || data?.error) {
      const status = response.ok ? 0 : response.status;
      const message = data?.error?.message || (typeof data?.error === "string" ? data.error : "");
      const problem = new Error(explain(status, message));
      problem.status = status;
      problem.fromWorker = /GROQ_API_KEY|^Not allowed/.test(message);
      throw problem;
    }
    return data;
  }

  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  /** Send the request; if the AI is briefly busy (error 5xx), try again after 2 s, then 5 s. */
  async function send(request, connection) {
    const delays = [2000, 5000];
    for (let attempt = 0; ; attempt++) {
      try {
        return await sendOnce(request, connection);
      } catch (problem) {
        const busy = (problem.status >= 500 || problem.status === 498) && !problem.fromWorker;
        if (!busy || attempt >= delays.length) throw problem;
        await wait(delays[attempt]);
      }
    }
  }

  /** Read the reply: the list of items. */
  function readReply(data) {
    let text = String(data?.choices?.[0]?.message?.content || "");
    text = text
      .replace(/<think>[\s\S]*?<\/think>/g, "") // in case the model shows its thinking
      .trim()
      .replace(/^```(?:json)?\s*|\s*```$/g, ""); // in case it wraps the JSON in a code block
    if (!text) throw new Error("the AI sent an empty reply");
    let reply;
    try {
      reply = JSON.parse(text);
    } catch (error) {
      const match = text.match(/\{[\s\S]*\}|\[[\s\S]*\]/); // the JSON inside other words
      try {
        reply = JSON.parse(match ? match[0] : "");
      } catch (again) {
        throw new Error("the AI's reply was not readable");
      }
    }
    if (Array.isArray(reply)) return reply;
    return Array.isArray(reply.items) ? reply.items : [];
  }

  /**
   * Turn one reply item into a box in fractions of the photo (0–1), or null if unusable.
   * The numbers are positions on the 1000 × 1000 square; `photo` says where the photo
   * sits inside it, so the grey bars are taken off again.
   */
  function toBox(found, photo) {
    const b = found.bbox_2d || found.box_2d || found.box || found.bbox;
    if (!Array.isArray(b) || b.length !== 4 || b.some((v) => !Number.isFinite(Number(v)))) {
      return null;
    }
    const [ax, ay, bx, by] = b.map(Number);
    const clamp = (v) => Math.max(0, Math.min(1, v));
    const fx = (v) => clamp((v - photo.x) / photo.w);
    const fy = (v) => clamp((v - photo.y) / photo.h);
    const x1 = fx(Math.min(ax, bx));
    const x2 = fx(Math.max(ax, bx));
    const y1 = fy(Math.min(ay, by));
    const y2 = fy(Math.max(ay, by));
    const w = x2 - x1;
    const h = y2 - y1;
    if (w < 0.01 || h < 0.01) return null;
    return { x: x1, y: y1, w, h };
  }

  /**
   * Find and label the items in a photo.
   *   image, width, height: the photo
   *   classNames: the app's classes, e.g. ["Plastic", "Can", "Paper"]
   *   examples: [{ image: data URL, answer: "Can" or "not an item (…)" }]
   *   connection: { apiKey, model, serverUrl }
   * Returns [{ box, label, description, confidence }], label being a class name or "Other".
   */
  async function findItems(image, width, height, classNames, examples, connection) {
    const photo = photoAsSquare(image, width, height);
    const request = buildRequest(
      photo.url,
      classNames,
      examples.slice(0, MAX_EXAMPLES),
      connection.model,
      connection.lessons,
    );
    const list = readReply(await send(request, connection));
    const items = [];
    for (const found of list) {
      const box = toBox(found, photo);
      if (!box) continue;
      const answer = String(found.label || "")
        .trim()
        .toLowerCase();
      let label = classNames.find((name) => name.toLowerCase() === answer);
      // the rules say only PET #1 / HDPE #2 plastic and aluminium cans count: if the AI names
      // another kind anyway, follow the rules and make it Other
      const said = String(found.type || "").toLowerCase();
      if (
        label &&
        label.toLowerCase() === "plastic" &&
        /#\s*[3-7]|\b(pp|ps|pvc|v|ldpe|polypropylene|polystyrene|styrofoam|foam|other)\b/.test(said)
      )
        label = undefined;
      if (label && label.toLowerCase() === "can" && /\b(steel|tin|iron)\b/.test(said))
        label = undefined;
      // cardboard does not count as Paper
      const paperWords = `${said} ${String(found.description || "").toLowerCase()}`;
      if (
        label &&
        label.toLowerCase() === "paper" &&
        /cardboard|carton|corrugated|\b(card|box|boxes|tube)\b/.test(paperWords)
      )
        label = undefined;
      const confidence = Number(found.confidence);
      const type = label ? readType(label, found.type) : "";
      items.push({
        box,
        label: label || OTHER,
        type,
        size: label && label.toLowerCase() === "plastic" ? readSize(found.size) : "",
        description: String(found.description || "").slice(0, 60),
        confidence: Number.isFinite(confidence) ? Math.max(0, Math.min(1, confidence)) : 0.5,
      });
    }
    // reading order: top row first (rows about 15% of the photo high), left to right
    items.sort((a, b) => {
      const rowA = Math.floor((a.box.y + a.box.h / 2) / 0.15);
      const rowB = Math.floor((b.box.y + b.box.h / 2) / 0.15);
      return rowA - rowB || a.box.x - b.box.x;
    });
    return items;
  }

  // photoAsSquare, send, readReply and toBox are also used by the People Counter (people-counter.js)
  return { findItems, OTHER, MAX_EXAMPLES, TYPES, SIZES, photoAsSquare, send, readReply, toBox };
})();

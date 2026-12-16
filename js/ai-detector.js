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
  const OUTPUT_TOKENS = 1200; // room for the answer: about 30 items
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

  /** The instructions for the AI. */
  function instructions(classNames) {
    return [
      "You count recyclable items in photos for a recycling app.",
      "Find EVERY separate physical item in the LAST picture and draw a tight box around each one.",
      "Each item gets its own box, even when items touch or overlap.",
      "Do not box shadows, reflections, patches of sunlight, marks or patterns on the table, or the table itself.",
      `Label each item with exactly one of: ${classNames.join(", ")}, or ${OTHER} if it is none of these.`,
      "Plastic: plastic bottles, cups, containers, bags and wrappers.",
      "Can: metal drink or food cans, including crushed ones.",
      "Paper: paper, cardboard, cartons made of card, newspaper, paper cups.",
      `${OTHER}: anything else (glass, food, cloth, electronics, people, hands).`,
      "The photo is exactly 1000 x 1000 pixels. Grey bars at the edges are padding: never box them.",
      "bbox_2d is [x_min, y_min, x_max, y_max] in pixels of this 1000 x 1000 photo",
      "(0,0 is the top-left corner, 1000,1000 the bottom-right corner). x goes left to right, y top to bottom.",
      "Each box must tightly cover only its own item.",
      "confidence is how sure you are of the label, from 0 to 1.",
      "description is 2 to 4 words, e.g. 'crushed drink can' or 'clear water bottle'.",
      "Earlier pictures, if any, are single items checked by people: when an item in the photo",
      "looks like one of them, use that example's label.",
      "Reply with JSON only, in exactly this shape:",
      '{"items":[{"bbox_2d":[x_min,y_min,x_max,y_max],"label":"...","description":"...","confidence":0.9}]}',
      'Return at most 30 items. If there are no items, reply {"items":[]}.',
    ].join("\n");
  }

  /** The request body: examples first, then the photo. */
  function buildRequest(photoUrl, classNames, examples, model) {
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
        { role: "system", content: instructions(classNames) },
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
    );
    const list = readReply(await send(request, connection));
    const items = [];
    for (const found of list) {
      const box = toBox(found, photo);
      if (!box) continue;
      const answer = String(found.label || "")
        .trim()
        .toLowerCase();
      const label = classNames.find((name) => name.toLowerCase() === answer);
      const confidence = Number(found.confidence);
      items.push({
        box,
        label: label || OTHER,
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

  return { findItems, OTHER, MAX_EXAMPLES };
})();

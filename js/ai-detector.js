/* =========================================================
   ai-detector.js – finds and labels items with Google Gemini
   ---------------------------------------------------------
   One request does both jobs the app used to do in two steps:
   it finds every separate item in the photo AND says what
   material each one is.

   What is sent:
     • the photo (made smaller first, to save time and cost)
     • up to 8 items that people corrected or confirmed in this
       app, each with its right label ("this was a Can"). This is
       how the AI "learns" from testing: it can't be retrained,
       but it sees your examples every time it looks at a photo.

   What comes back (asked for as JSON):
     [{ "box_2d": [y_min, x_min, y_max, x_max],   // 0–1000 across the photo
        "label": "Can",                            // one of the classes, or "Other"
        "description": "crushed drink can",
        "confidence": 0.9 }]

   Two ways to reach Gemini:
     • an API key saved on this device (quick for testing in class), or
     • your own small server that holds the key (see tools/gemini-proxy-worker.js),
       so a public website never contains the key.
   ========================================================= */

const AiDetector = (() => {
  const API = "https://generativelanguage.googleapis.com/v1beta/models";
  const PHOTO_MAX_SIDE = 1024; // pixels on the longest side of the photo that is sent
  const MAX_EXAMPLES = 8;
  const OTHER = "Other";

  /** The photo as a smaller JPEG, without the "data:image/jpeg;base64," start. */
  function photoAsJpeg(image, width, height) {
    const scale = Math.min(1, PHOTO_MAX_SIDE / Math.max(width, height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(width * scale);
    canvas.height = Math.round(height * scale);
    canvas.getContext("2d").drawImage(image, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL("image/jpeg", 0.85).split(",")[1];
  }

  /** The instructions for Gemini. */
  function instructions(classNames) {
    return [
      "You count recyclable items in photos for a recycling app.",
      "Find EVERY separate physical item in the photo and draw a tight box around each one.",
      "Each item gets its own box, even when items touch or overlap.",
      "Do not box shadows, reflections, patches of sunlight, marks or patterns on the table, or the table itself.",
      `Label each item with exactly one of: ${classNames.join(", ")}, or ${OTHER} if it is none of these.`,
      "Plastic: plastic bottles, cups, containers, bags and wrappers.",
      "Can: metal drink or food cans, including crushed ones.",
      "Paper: paper, cardboard, cartons made of card, newspaper, paper cups.",
      `${OTHER}: anything else (glass, food, cloth, electronics, people, hands).`,
      "box_2d is [y_min, x_min, y_max, x_max] with values from 0 to 1000 across the whole photo.",
      "confidence is how sure you are of the label, from 0 to 1.",
      "description is a few words, e.g. 'crushed drink can' or 'clear water bottle'.",
      "If example items are given, they were checked by people: when an item in the photo",
      "looks like an example, use that example's label.",
      "Return at most 40 items. Return an empty list if there are no items.",
    ].join("\n");
  }

  /** The JSON shape Gemini must reply with. */
  function replySchema(classNames) {
    return {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        properties: {
          box_2d: { type: "ARRAY", items: { type: "INTEGER" } },
          label: { type: "STRING", enum: [...classNames, OTHER] },
          description: { type: "STRING" },
          confidence: { type: "NUMBER" },
        },
        required: ["box_2d", "label", "confidence"],
      },
    };
  }

  /** The request body: examples first, then the photo. */
  function buildRequest(photoBase64, classNames, examples) {
    const parts = [];
    if (examples.length) {
      parts.push({ text: `Examples checked by people (${examples.length}):` });
      examples.forEach((example, i) => {
        parts.push({ text: `Example ${i + 1}: ${example.answer}` });
        parts.push({ inlineData: { mimeType: "image/jpeg", data: example.image.split(",")[1] } });
      });
    }
    parts.push({ text: "Now find and label every item in this photo:" });
    parts.push({ inlineData: { mimeType: "image/jpeg", data: photoBase64 } });
    return {
      systemInstruction: { parts: [{ text: instructions(classNames) }] },
      contents: [{ role: "user", parts }],
      generationConfig: {
        responseMimeType: "application/json",
        responseSchema: replySchema(classNames),
      },
    };
  }

  /** A plain-English message for a failed request, with Google's or the worker's own reason. */
  function explain(status, message) {
    const text = (message || "").slice(0, 160);
    const reason = text ? ` (${text})` : "";
    if (/GEMINI_API_KEY/.test(text) || /^Not allowed/.test(text)) return text; // from your worker
    if (status === 400 && /api key/i.test(text)) return "the API key is not valid";
    if (status === 403) return `the API key is not allowed to use Gemini${reason}`;
    if (status === 404) return `the model name was not found${reason}`;
    if (status === 429)
      return `too many requests or the free limit is used up; wait a minute${reason}`;
    if (status >= 500) return `Gemini is busy or down${reason}`;
    return text || `error ${status}`;
  }

  /** Send the request once, straight to Google with a key, or through your own server. */
  async function sendOnce(request, { apiKey, model, serverUrl }) {
    let response;
    try {
      if (serverUrl) {
        response = await fetch(serverUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ model, request }),
        });
      } else {
        response = await fetch(`${API}/${encodeURIComponent(model)}:generateContent`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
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
    if (!response.ok) {
      const problem = new Error(explain(response.status, data?.error?.message));
      problem.status = response.status;
      problem.fromWorker = /GEMINI_API_KEY|^Not allowed/.test(data?.error?.message || "");
      throw problem;
    }
    return data;
  }

  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  /**
   * Send the request. Gemini sometimes answers "overloaded" (error 500 or 503) for a
   * moment, so those are tried again: after 2 seconds, then after 5 seconds.
   */
  async function send(request, connection) {
    const delays = [2000, 5000];
    for (let attempt = 0; ; attempt++) {
      try {
        return await sendOnce(request, connection);
      } catch (problem) {
        const busy = problem.status >= 500 && !problem.fromWorker;
        if (!busy || attempt >= delays.length) throw problem;
        await wait(delays[attempt]);
      }
    }
  }

  /** Read Gemini's reply: the JSON list of items. */
  function readReply(data) {
    if (data?.promptFeedback?.blockReason) {
      throw new Error(`the AI refused the photo (${data.promptFeedback.blockReason})`);
    }
    const parts = data?.candidates?.[0]?.content?.parts || [];
    const text = parts
      .map((p) => p.text || "")
      .join("")
      .trim()
      .replace(/^```(?:json)?\s*|\s*```$/g, ""); // in case it wraps the JSON in a code block
    if (!text) throw new Error("the AI sent an empty reply");
    let list;
    try {
      list = JSON.parse(text);
    } catch (error) {
      throw new Error("the AI's reply was not readable");
    }
    if (!Array.isArray(list)) list = list.items || [];
    return list;
  }

  /** Turn one reply item into a box in fractions of the photo (0–1), or null if unusable. */
  function toBox(found) {
    const b = found.box_2d;
    if (!Array.isArray(b) || b.length !== 4 || b.some((v) => !Number.isFinite(Number(v)))) {
      return null;
    }
    const clamp = (v) => Math.max(0, Math.min(1000, Number(v))) / 1000;
    const [y1, x1, y2, x2] = b.map(clamp);
    const x = Math.min(x1, x2);
    const y = Math.min(y1, y2);
    const w = Math.abs(x2 - x1);
    const h = Math.abs(y2 - y1);
    if (w < 0.01 || h < 0.01) return null;
    return { x, y, w, h };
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
    const request = buildRequest(
      photoAsJpeg(image, width, height),
      classNames,
      examples.slice(0, MAX_EXAMPLES),
    );
    const list = readReply(await send(request, connection));
    const items = [];
    for (const found of list) {
      const box = toBox(found);
      if (!box) continue;
      const label = classNames.find(
        (name) =>
          name.toLowerCase() ===
          String(found.label || "")
            .trim()
            .toLowerCase(),
      );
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

/* =========================================================
   shared-learning.js – corrections shared between all users
   ---------------------------------------------------------
   The AI can't be retrained, but it can be told what people have
   taught it. This module talks to the same Cloudflare worker that
   holds the AI key (tools/groq-proxy-worker.js):

     POST /scan      a scan happened, with how many items it found
     POST /feedback  what users corrected, removed, added or confirmed
     GET  /lessons   rules learned from many users' corrections, e.g.
                     'Items like "biscuit tin" should be labelled Other'

   The lessons are added to the AI's instructions on every scan.
   Nothing here can stop the app from working: if the worker is not
   reachable, scans go on as before.

   Sent: the AI's label, type, size and few-word description, the
   user's label, an anonymous random id for this device, and – only
   if the user ticks the box – a small picture of the corrected item.
   ========================================================= */

const SharedLearning = (() => {
  let base = ""; // the worker's address, e.g. https://groq-api.example.workers.dev
  const lessons = { recycling: [], people: [] }; // per counter

  /** An anonymous random id for this device, so a lesson needs several different people. */
  const clientId = (() => {
    try {
      let id = localStorage.getItem("recycling-client");
      if (!id) {
        id = crypto.randomUUID
          ? crypto.randomUUID()
          : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
        localStorage.setItem("recycling-client", id);
      }
      return id;
    } catch (error) {
      return `session-${Math.random().toString(36).slice(2)}`;
    }
  })();

  /** Is the user happy to share pictures of the items they correct? (default: no) */
  function sharePictures(value) {
    try {
      if (value !== undefined)
        localStorage.setItem("recycling-share-pictures", value ? "yes" : "no");
      return localStorage.getItem("recycling-share-pictures") === "yes";
    } catch (error) {
      return false;
    }
  }

  /** Start: only when the app reaches the AI through the worker (not with a key on this device). */
  function start(serverUrl) {
    base = String(serverUrl || "").replace(/\/+$/, "");
    if (base) {
      refreshLessons("recycling");
      refreshLessons("people");
    }
  }

  const on = () => Boolean(base);

  async function post(path, body) {
    if (!base) return false;
    try {
      const response = await fetch(`${base}${path}`, {
        method: "POST",
        headers: { "Content-Type": "text/plain;charset=utf-8" }, // no permission round-trip needed
        body: JSON.stringify(body),
        keepalive: JSON.stringify(body).length < 60000,
      });
      return response.ok;
    } catch (error) {
      return false; // offline or worker not updated yet: the app carries on
    }
  }

  async function refreshLessons(kind = "recycling") {
    if (!base) return;
    try {
      const response = await fetch(`${base}/lessons?kind=${kind}`, { cache: "no-store" });
      if (!response.ok) return;
      const data = await response.json();
      if (Array.isArray(data.lessons))
        lessons[kind] = data.lessons.filter((l) => typeof l === "string").slice(0, 30);
    } catch (error) {
      // keep the lessons we have
    }
  }

  const newScanId = () => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

  /** A scan finished with this many items. */
  function reportScan(scanId, itemCount, model, kind = "recycling") {
    post("/scan", { scan_id: scanId, client: clientId, model, items: itemCount, kind });
    refreshLessons(kind); // for the next photo
  }

  /** events: [{ action, ai_label, ai_type, ai_size, ai_description, user_label, image }] */
  function report(scanId, events, kind = "recycling") {
    if (!events.length) return Promise.resolve(false);
    return post("/feedback", { scan_id: scanId, client: clientId, events, kind });
  }

  return {
    start,
    on,
    report,
    reportScan,
    newScanId,
    sharePictures,
    lessons: (kind = "recycling") => lessons[kind].slice(),
  };
})();

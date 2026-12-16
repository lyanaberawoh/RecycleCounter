/* =========================================================
   groq-proxy-worker.js – a tiny Cloudflare server that keeps the Groq key secret
   ---------------------------------------------------------
   The app sends its request here; this adds your Groq key and passes
   it on to Groq unchanged. Visitors never see the key.

   Set up (Cloudflare → Workers & Pages → Create application →
   "Start with Hello World!" – NOT "Import a repository"):
     1. Name it e.g. groq-proxy → Deploy → Edit code → paste this file → Deploy.
     2. Settings → Variables and Secrets → Add:
          GROQ_API_KEY    (Secret)  your key from console.groq.com/keys
          ALLOWED_ORIGIN  (Text)    the site(s) allowed to use it, separated by commas,
                                    e.g. https://lyanaberawoh.github.io
     3. Open the worker's address in a browser: it should say {"error":{"message":"Use POST"}}
     4. Put that address in js/config.js → aiServerUrl.
   ========================================================= */

export default {
  async fetch(request, env) {
    const origin = request.headers.get("Origin") || "";
    const allowed = (env.ALLOWED_ORIGIN || "")
      .split(",")
      .map((s) => s.trim().replace(/\/+$/, ""))
      .filter(Boolean);
    const cors = {
      "Access-Control-Allow-Origin": origin || "*",
      "Access-Control-Allow-Methods": "POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
      Vary: "Origin",
    };
    const reply = (body, status) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { ...cors, "Content-Type": "application/json" },
      });

    try {
      if (request.method === "OPTIONS") return new Response(null, { headers: cors });
      if (request.method !== "POST") return reply({ error: { message: "Use POST" } }, 405);
      if (allowed.length && !allowed.includes(origin)) {
        return reply({ error: { message: `Not allowed: add ${origin} to ALLOWED_ORIGIN` } }, 403);
      }
      if (!env.GROQ_API_KEY) {
        return reply({ error: { message: "GROQ_API_KEY is missing in the worker settings" } }, 500);
      }

      // pass the request on as it is (not unpacked: that saves Cloudflare computer time)
      const answer = await fetch("https://api.groq.com/openai/v1/chat/completions", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${env.GROQ_API_KEY}`,
        },
        body: request.body,
      });
      return new Response(answer.body, {
        status: answer.status,
        headers: { ...cors, "Content-Type": "application/json" },
      });
    } catch (error) {
      return reply({ error: { message: `Worker error: ${error.message}` } }, 502);
    }
  },
};

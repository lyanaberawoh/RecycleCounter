/* =========================================================
   gemini-proxy-worker.js – a tiny server that keeps the API key secret
   ---------------------------------------------------------
   Use this when the app is on a public website (e.g. GitHub Pages).
   The app sends the request here; this adds the key and passes it
   on to Gemini. Visitors never see the key.

   Set up on Cloudflare Workers (free plan):
     1. dash.cloudflare.com → Workers & Pages → Create → Worker.
     2. Replace its code with this file → Deploy.
     3. Settings → Variables and Secrets → add:
          GEMINI_API_KEY  (type: Secret)  your key from aistudio.google.com
          ALLOWED_ORIGIN  (type: Text)    your site, e.g. https://lyanaberawoh.github.io
     4. Copy the worker's address (https://….workers.dev) into the app:
        AI settings → Server address.
   ========================================================= */

export default {
  async fetch(request, env) {
    const origin = request.headers.get("Origin") || "";
    const allowed = env.ALLOWED_ORIGIN || "";
    const cors = {
      "Access-Control-Allow-Origin": allowed || "*",
      "Access-Control-Allow-Methods": "POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
    };
    const reply = (body, status) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { ...cors, "Content-Type": "application/json" },
      });

    if (request.method === "OPTIONS") return new Response(null, { headers: cors });
    if (request.method !== "POST") return reply({ error: { message: "Use POST" } }, 405);
    // only your own site may use the key
    if (allowed && origin !== allowed) return reply({ error: { message: "Not allowed" } }, 403);

    let body;
    try {
      body = await request.json();
    } catch (error) {
      return reply({ error: { message: "Bad request" } }, 400);
    }
    const model = String(body.model || "");
    if (!/^[a-z0-9.\-]+$/.test(model) || !model.startsWith("gemini")) {
      return reply({ error: { message: "Bad model name" } }, 400);
    }

    const answer = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": env.GEMINI_API_KEY },
        body: JSON.stringify(body.request),
      },
    );
    return new Response(answer.body, {
      status: answer.status,
      headers: { ...cors, "Content-Type": "application/json" },
    });
  },
};

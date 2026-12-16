/* =========================================================
   config.js – connects the app to the AI (a Groq vision model)
   ---------------------------------------------------------
   Fill in ONE of the two below. Users then just take a photo:
   the AI is used automatically, with no key or settings to enter.
   If both are empty, users can paste their own key in the app.

   aiServerUrl  (use this for a public website, e.g. GitHub Pages)
     The address of your own small Cloudflare worker that holds the key,
     e.g. "https://groq-proxy.yourname.workers.dev".
     Set it up with tools/groq-proxy-worker.js (steps are in that file).
     The key never appears in the website, so nobody can copy it.

   groqApiKey  (only for a copy that is NOT public)
     Your key from console.groq.com/keys (it starts with gsk_).
     Anyone who opens the page can read this key from its code and use it
     on your account. Never upload a file with a key in it to GitHub.

   aiModel
     The Groq vision model. Groq's list: console.groq.com/docs/vision
     (only models that accept images work here).

   To check or test the connection, open the app with ?settings at the end
   of the address (e.g. …/index.html?settings) to show the AI settings panel.
   ========================================================= */

window.APP_CONFIG = {
  aiServerUrl: "https://groq-proxy.lyanaberawoh21.workers.dev",
  groqApiKey: "",
  aiModel: "qwen/qwen3.8-27b",

  // what the AI sorts items into (anything else is shown as "Other" and not counted)
  classes: ["Plastic", "Can", "Paper"],
};

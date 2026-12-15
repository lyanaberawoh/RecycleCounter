/* =========================================================
   config.js – connects the app to the AI (Google Gemini)
   ---------------------------------------------------------
   Fill in ONE of the two below. Users then just take a photo:
   the AI is used automatically, with no key or settings to enter.
   If both are empty, users can paste their own key in the app.

   aiServerUrl  (use this for a public website, e.g. GitHub Pages)
     The address of your own small server that holds the key,
     e.g. "https://recycling-ai.yourname.workers.dev".
     Set it up with tools/gemini-proxy-worker.js (steps are in that file).
     The key never appears in the website, so nobody can copy it.

   geminiApiKey  (only for a copy that is NOT public)
     Your key from aistudio.google.com → Get API key.
     Anyone who opens the page can read this key from its code and use it
     on your account. Never upload a file with a key in it to GitHub:
     Google scans GitHub for keys and may switch a leaked key off.

   To check or test the connection, open the app with ?settings at the end
   of the address (e.g. …/index.html?settings) to show the AI settings panel.
   ========================================================= */

window.APP_CONFIG = {
  aiServerUrl: "https://recyclecounter.lyanaberawoh21.workers.dev",
  geminiApiKey: "",
  aiModel: "gemini-flash-latest",

  // what the AI sorts items into (anything else is shown as "Other" and not counted)
  classes: ["Plastic", "Can", "Paper"],
};

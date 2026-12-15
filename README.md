# Recycling counter

Take a photo of several items. An AI (Google Gemini) finds every item, draws a box
around it and says what it is made of: **Plastic**, **Can** or **Paper**. Anything else
is shown as **Other** (grey) and not counted. The app shows the totals, each
category's share, and a list of items. It needs internet.

## What's in the folder

| Path | What it is |
|---|---|
| `index.html` | The page |
| `css/style.css` | All the styling |
| `js/config.js` | **Where you connect the AI**, and the categories to count |
| `js/ai-detector.js` | Sends the photo to Gemini and reads its answer |
| `js/learning.js` | Keeps the examples people have checked (sent to the AI) |
| `js/app.js` | Everything else: photo, boxes, counts, fixing mistakes, export |
| `tools/gemini-proxy-worker.js` | Small Cloudflare server that keeps the Gemini key secret |
| `tools/build_single_file.py` | Packs everything into one HTML file |

## Connecting the AI

Open `js/config.js` and fill in ONE of:

- `aiServerUrl`: **for GitHub Pages or any public site.** The address of your
  Cloudflare worker (`tools/gemini-proxy-worker.js`; set-up steps are at the top of
  that file). The Gemini key is kept in the worker, never in the website.
- `geminiApiKey`: only for a copy that is **not** public. Anyone who opens the page
  can read the key, and Google switches off keys it finds on GitHub.

Users then just take a photo: there is nothing for them to set up. Add `?settings`
to the address (`…/index.html?settings`) to show the AI settings for testing. If
`config.js` is empty, the AI settings are shown so a user can paste their own key.

`aiModel`: `gemini-flash-latest` always uses Google's newest Flash model. You can
type a fixed model code from ai.google.dev/gemini-api/docs/models instead.

`classes`: the categories to count. Change the list to count other materials.

## How the AI learns from testing

After each scan the app asks **Are these right?**

- **Tap a wrong item** and pick the right category: saved as a correction.
- **Remove a box** that isn't an item (a shadow, a mark): saved as "not an item".
- **Yes, these are right**: every labelled item is saved.
- **Add a missed item**: drag a box around it and pick what it is.

With every photo, up to 8 of these checked examples are sent to Gemini
(corrections first, then the newest), with the instruction to follow them. Gemini
itself is not retrained; it is shown your examples each time. Examples are kept in
the browser on that device.

## Results

- **Not sure:** the AI's confidence is below the level set in **Settings** (70%).
  Tap the item to choose.
- **Copy summary** copies the result as text. **Download CSV** saves one row per
  item: category, the AI's confidence, and whether the AI or you decided.
- If the AI can't be reached, the app says why. Press **Scan again** to retry.

## Things to know

- Photos and example cut-outs are sent to Google. On the free plan Google may use
  them to improve its products, so avoid photos with faces or names.
- Each photo is one request to Gemini. The free plan has a daily limit; paid use
  costs a small amount per photo.
- The AI's confidence is its own estimate, not an exact probability.

## Running it

- On a phone or laptop: put the folder on GitHub Pages (https is needed for the
  camera) and open `index.html`.
- On your own computer: serve the folder (for example
  `python -m http.server 8000` and open http://localhost:8000), or run
  `python tools/build_single_file.py` to make `Recycling counter.html`, which uses
  the connection in `config.js`.

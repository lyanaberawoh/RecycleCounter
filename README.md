# Recycling counter

Take a photo and it identifies and counts the recycling in it (plastic, cans
and paper), using a Teachable Machine image model.

## What's in the folder

| Path | What it is |
|---|---|
| `index.html` | The page: header, photo area, results panel, dialogs |
| `css/style.css` | All the styling |
| `js/detector.js` | Finds separate items in a picture (image processing, no AI) |
| `js/config.js` | **Where you connect the AI**: your server address (or, for private use, a key) |
| `js/ai-detector.js` | Asks Google Gemini to find and label the items (optional, needs internet) |
| `js/learning.js` | Learns from your corrections: saves examples, finds the closest one, exports them |
| `js/app.js` | Everything else: loads the model, classifies items, counts, fixing mistakes |
| `lib/` | TensorFlow.js 1.3.1 and the Teachable Machine image library 0.8.5 |
| `model/` | The Teachable Machine export: `model.json`, `metadata.json`, `weights.bin` |
| `tools/gemini-proxy-worker.js` | A small Cloudflare server that keeps the Gemini key secret on a public site |
| `tools/build_single_file.py` | Packs everything into one offline HTML file |
| `Recycling counter.html` | That single file, ready to double-click |

## What it does

Take or choose a photo. The app finds each item, labels it with the model, and
shows the breakdown: a count per category, each category's share of the items
(bar and percentages), and a list of items with the model's confidence. Tap any
item to correct it. **Copy summary** copies the result as text; **Download CSV**
saves one row per item (category, confidence, and whether you or the model set it).

## Running it

- **Single file:** open `Recycling counter.html` in Chrome or Edge. Works offline.
- **Folder version:** it must be served from a web server, because browsers
  block a page opened from disk from loading `model/` files. For a quick test:
  `python -m http.server` in this folder, then open `http://localhost:8000`.
- **On phones:** put the folder online (GitHub Pages, or drag it onto
  https://app.netlify.com/drop) and open the `https://` link. "Take photo" opens
  the phone's camera.

## Using a new model

1. Export from Teachable Machine (Image project → Export → TensorFlow.js → Download).
2. Replace the three files in `model/`.
3. Run `python tools/build_single_file.py` to rebuild the single file.

The app reads the class list from the model, so new or renamed classes appear
automatically, with their own total, fix button and colour. To choose a class's
colour and wording ("1 can", "3 cans"), add it to `CLASS_STYLE` near the top of
`js/app.js`; the key is the class name in lower case.

## When items are missed or merged

Open **Detection settings** and tick **Show what the app sees**. Everything tinted
pink is what the app counted as "not the table":

- an item with no pink on it → raise **Sensitivity**, or use a background that
  contrasts with it (white paper on a white desk is hard)
- two items inside one pink shape → move them apart; items that touch along a
  straight edge, or a tight cluster, can't be told apart by shape
- a pink patch on empty table → lower **Sensitivity**, or even out the lighting
- strong sunlight through a window can still confuse it on a white or grey table;
  on a coloured table (e.g. wood) sun patches and shadows are ignored

If the boxes are right but the labels are wrong, that is the model: add more
training photos in Teachable Machine that look like the app's cut-outs (one item,
filling most of the frame, on the same kind of table).

## AI detector (Google Gemini)

Turn it on in **AI detector** (below the item list). With it on, each photo is sent
to Gemini, which finds every item, draws its box and labels it Plastic, Can, Paper
or **Other** (anything else: shown in grey and not counted). It copes far better
than the phone's own detector with shadows, sunlight, labels and touching items.

**How it learns:** Gemini can't be retrained by the app. Instead, every request
includes up to 8 of your checked examples (corrections first, then the newest, and
a few removed "not an item" boxes), with the instruction to follow them. On top of
that, the phone's own learning (below) still checks each item against your examples.

**Connecting it (built in).** Open `js/config.js` and fill in ONE of:

- `aiServerUrl`: **use this for GitHub Pages or any public site.** Set up
  `tools/gemini-proxy-worker.js` on Cloudflare Workers (free; steps at the top of
  that file), put your Gemini key in the worker's settings, and paste the worker's
  address here. The key never appears in the website.
- `geminiApiKey`: your key from aistudio.google.com, **only for a copy that is not
  public** (e.g. the single file on your own laptop). Anyone with the page can read
  the key from its code, and Google switches off keys it finds on GitHub.

With either filled in, the AI is simply on: users see no key box or AI settings,
they just take a photo. Add `?settings` to the address (`…/index.html?settings`)
to show the AI panel and test other settings on your own device.

With `config.js` left empty, the AI panel is shown and each user can paste their
own key, which is saved on that device only.

**Model:** `gemini-flash-latest` always points to Google's newest Flash model. To
fix the version, type a model code from ai.google.dev/gemini-api/docs/models
(for example `gemini-3.8-flash`).

If the AI can't be reached (no internet, wrong key, free limit used up), the app
says why and uses the phone's own detector for that photo. The list shows who
labelled each item ("AI: red drink can", "Model", "Learned from your examples"),
and the CSV's `decided_by` column says AI, model, your examples or you.

Things to know:
- Photos (and your example cut-outs) are sent to Google. On the free plan Google may
  use them to improve its products, so avoid photos with people's faces or names.
- Each photo is one request: the free plan has a daily limit, and paid use costs a
  small amount per photo.
- The AI's confidence is its own estimate, less exact than the model's scores.
- The Sensitivity and Smallest item sliders only affect the phone's detector.

## Learning from corrections

After each scan the app asks **Are these right?**

- **Fix an item** (tap it, pick the right class) → saved as an example straight away.
- **Remove a box** that isn't an item (shadow, mark on the table) → saved as a
  "not an item" example.
- **Yes, these are right** → every labelled item in the photo is saved.

Each example stores the model's 1,280 "feature" numbers for that item, plus a
224 × 224 photo of it, in the browser's storage on that device (they survive closing
the page, but not clearing browser data or private mode).

For every new item the app finds the most similar saved example:

| Match | What happens |
|---|---|
| below 80% | ignored, the model decides alone |
| 80% to 90% | the example's label is blended in, more as the match gets closer |
| 90% or more | the example's label is used |

These limits come from a test on 180 real photos: the same item photographed
again matched 86–97%, and items of different materials never matched above 78%.
The list shows "Learned from your examples (93% match)" when an example decided.
So it fixes repeat mistakes on the **same or very similar items**; it does not
change how the model sees new kinds of item.

**What this phone has learned** (below the list) shows the counts, lets you switch
the learning off to compare with the model alone, and has:

- **Export for Teachable Machine**: a zip with one folder per class (`Plastic/`,
  `Can/`, `Paper/`, `Background/`) and a README. In Teachable Machine, upload each
  folder into the class of the same name, retrain, export, and replace the files in
  `model/`. This is what improves the model for everyone. Saved examples keep
  working with the new model, because Teachable Machine only retrains the last layer.
- **Clear all** (tap twice).

## Add a Background class (recommended)

A model that has never seen the empty table has to call it something, often
"paper". Every cut-out includes some table, so this pulls labels towards paper.

In Teachable Machine, add a class named **Background** with 30+ photos of the
empty table or surface the app will be used on (different spots, lighting and
angles), retrain, and export. The app treats a class named Background, Empty,
Table, Nothing or None as "no item": it is never counted, gets no total or
button. Items it wins show as a grey dashed
"Table?" box.

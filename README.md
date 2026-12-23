# Recycling counter

Take a photo of several items. An AI (a Groq vision model) finds every item, draws a box
around it and says what it is made of: **Plastic**, **Can** or **Paper**. Anything else
is shown as **Other** (grey) and not counted. The app shows the totals, each
category's share, and a list of items. It needs internet.

## What's in the folder

| Path | What it is |
|---|---|
| `index.html` | The page |
| `css/style.css` | All the styling |
| `js/config.js` | **Where you connect the AI**, and the categories to count |
| `js/ai-detector.js` | Sends the photo to Groq and reads its answer |
| `js/learning.js` | Keeps the examples people have checked (sent to the AI) |
| `js/app.js` | Everything else: photo, boxes, counts, fixing mistakes, export |
| `tools/groq-proxy-worker.js` | Small Cloudflare server that keeps the Groq key secret |
| `tools/build_single_file.py` | Packs everything into one HTML file |

## Connecting the AI (Groq)

1. **Get a Groq key:** console.groq.com/keys → Create API Key (it starts with `gsk_`).
2. **Make a Cloudflare worker to hold it** (recommended for GitHub Pages):
   Cloudflare → Workers & Pages → Create application → **Start with Hello World!**
   (not "Import a repository") → name it `groq-proxy` → Deploy → Edit code → paste
   `tools/groq-proxy-worker.js` → Deploy. Then Settings → Variables and Secrets:
   `GROQ_API_KEY` (Secret) = your key, `ALLOWED_ORIGIN` (Text) = your site,
   e.g. `https://lyanaberawoh.github.io`.
   Opening the worker's address should show `{"error":{"message":"Use POST"}}`.
3. **In `js/config.js`** set `aiServerUrl` to the worker's address.

For a private copy only, you can instead put the key in `groqApiKey` (anyone who
opens the page can read it). Users see no settings: they just take a photo. Add
`?settings` to the address to show the AI settings for testing.

`aiModel`: the Groq vision model, `qwen/qwen3.8-27b` by default. Groq's list of
models that accept photos: console.groq.com/docs/vision.

`classes`: the categories to count.

## How the AI learns from testing

After each scan the app asks **Are these right?** Fix wrong items, remove boxes
that aren't items, add missed ones, or press **Yes, these are right**. These
checked examples are saved on the device, and the 2 most useful (corrections
first) are sent with every photo, with the instruction to follow them. The AI is
not retrained; it is shown your examples each time. (Groq's vision model takes
at most 3 pictures per request: the photo and 2 examples.)

## Results

- **Not sure:** the AI's confidence is below the level set in **Settings** (70%).
  Tap the item to choose.
- **Copy summary** copies the result as text. **Download CSV** saves one row per
  item: category, the AI's confidence, and whether the AI or you decided.
- If the AI can't be reached, the app says why. Press **Scan again** to retry.

## Things to know

- Photos and example cut-outs are sent to Groq, so avoid photos with faces or names.
- Each photo is one request to Groq. The free plan has per-minute and daily limits.
- How well the boxes fit depends on the model; labels are usually more reliable
  than exact box positions. Tap a box to fix it.
- The AI's confidence is its own estimate, not an exact probability.

## Running it

- On a phone or laptop: put the folder on GitHub Pages (https is needed for the
  camera) and open `index.html`.
- On your own computer: serve the folder (for example
  `python -m http.server 8000` and open http://localhost:8000), or run
  `python tools/build_single_file.py` to make `Recycling counter.html`, which uses
  the connection in `config.js`.

## What counts as recyclable (v20)

The AI follows these rules; anything else is counted as **Other**.

- **Plastic** – only PET #1 (clear water, soft drink and juice bottles, mouthwash bottles, clear food containers) and HDPE #2 (shampoo, conditioner and detergent bottles, milk jugs, jerrycans, sturdy buckets). Other plastics (bags, wrappers, cups, foam, PP #5 and so on) are Other.
- **Can** – only aluminium drink cans. Steel or tin food cans, biscuit tins and aerosols are Other.
- **Paper** – Office paper (printer paper, notebooks, envelopes incl. plastic-window ones, flyers, catalogs); Print & packaging (newspapers, magazines, kraft paper, paper bags without foil or glitter). Cardboard (boxes, cartons, paper tubes) is **Other**. Foil, glitter, waxed, greasy paper, paper cups and tissues are Other.
- **Bottle size** – for plastic water and drink bottles the AI estimates 330–355 ml, 500 ml, 600–750 ml or 1–1.5 L from the photo. It is an estimate: check it on the label.

These rules are written in `js/ai-detector.js` (the `instructions` function).

## Shared learning (v19)

Every user's corrections are saved in a small database, and the AI learns from them.

1. After a scan, users fix wrong items (**Plastic / Can / Paper / Other**), **Remove** boxes that
   are not items, or tap **Yes, these are right**.
2. The app sends these answers to the Cloudflare worker, which stores them in the D1 database
   `recycle-feedback` (tables in `tools/feedback-schema.sql`). Each device gets an anonymous random
   id. A small picture of a corrected item is only sent if the user ticks
   *Also share a small picture of each item I correct*.
3. When at least **3 different people** (`LESSON_MIN`) make the same correction, it becomes a
   **lesson**, e.g. *Items like "biscuit tin" should be labelled Other, not Can*.
4. Every scan adds the current lessons (at most 30) to the AI's instructions, so the AI improves
   for everyone.

**Admin page:** `https://<your-worker>.workers.dev/admin` (password = the `ADMIN_KEY` secret).
It shows scans, the correction rate per week (lower = the AI is getting better), every lesson with
a setting (*Automatic*, *Always use*, *Never use*) and the latest corrections, which you can delete.

Worker settings: `GROQ_API_KEY` (secret), `ALLOWED_ORIGIN`, `ADMIN_KEY` (secret), `LESSON_MIN`
(optional, default 3) and a D1 binding named `DB`.

## People Counter (v21)

The app now has two tabs at the top: **People Counter** and **Recycling Counter**. The Recycling
Counter is unchanged. The People Counter (`js/people-counter.js`) uses the same Groq model and
Cloudflare worker:

1. Take or choose a photo of a room or crowd.
2. The AI returns one box per person, around the head (heads hardly overlap, even in a crowd),
   plus its own total.
3. Boxes covering the same spot (60% or more of the smaller one) are merged, so each person is
   counted once. People are numbered row by row, left to right.
4. Tap a box that isn't a person to stop counting it; use *Add a missed person* and tap anyone
   the AI skipped. *Copy summary* copies the total.

Everyone is counted the same way: the AI is not asked about gender, age or identity. People
photos are not saved and are not sent to the shared-learning database.
Link straight to a tab with `#people` or `#recycling` at the end of the address.

Earlier versions are kept as branches (`v20-recycling-counter`, `v19-shared-learning`, …).

### v22: fewer false people
The AI now gives a "sure" score per person (boxes below 0.4 are dropped) and is told that chairs,
monitors, bags, clothes and dark shapes are not people. After the first answer, the app sends one
picture of numbered close-ups of every box (up to 36) and asks whether each one shows a person;
rejected boxes are greyed out (✕) and not counted, and can be tapped back. If this check fails
(e.g. the per-minute limit), all boxes are kept.

### v23: fewer missed people
- People count whichever way they face (side-on, looking down, back of the head, headscarf or hat),
  partly hidden, cut off at the edge or small in the background. Unsure people are still boxed
  with a low "sure" score (≥ 0.3) and left to the second-look check.
- Heads only: a whole-body box (taller than 1.8 × its width) is cut down to its head, so it can't
  swallow the head of someone standing behind.
- Two boxes are merged only if they overlap a lot (IoU ≥ 0.45), or mostly overlap and are about
  the same size (area ratio ≤ 2.5).
- After every count the app asks the user to double-check. **Look closer** sends each half of the
  photo, enlarged, with the counted people marked in pink, and asks the AI for people without a box
  (dotted boxes). If Groq's per-minute limit is hit, it waits 30 seconds and tries once more.

## People Counter shared learning (v24)

The People Counter now learns from everyone's corrections, using the same worker and D1 database
(rows have `kind = 'people'`; new columns `kind` and `place`, see `tools/feedback-schema.sql`).

**No pictures of people are ever stored.** For each correction only these are sent:
- *remove*: the user removed a box → the second check's few neutral words about it
  (e.g. "camera on tripod"); gender and age words are replaced with "person";
- *restore*: the user put back a box the second check rejected (e.g. "person seen from behind");
- *add*: a missed person added by hand or found by Look closer → only roughly where:
  left / right / top / bottom edge, far in the background, or in a group behind others;
- *confirm*: the user tapped **Yes, this count is right**.

Corrections are sent when the user confirms, starts a new scan or leaves the page. When
`LESSON_MIN` (3) different devices make the same correction, it becomes a lesson, e.g.
*Things like "camera on tripod" are not people*, *People are often missed at the right edge of the
photo*. Lessons go into the count, the second check and Look closer. The admin page has a
**Recycling Counter | People Counter** switch.

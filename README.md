# Recycling counter

Counts recycling (plastic, cans and paper) in a photo or live camera view,
using a Teachable Machine image model.

## What's in the folder

| Path | What it is |
|---|---|
| `index.html` | The page: header, Photo / Live scan tabs, results panel, dialogs |
| `css/style.css` | All the styling |
| `js/detector.js` | Finds separate items in a picture (image processing, no AI) |
| `js/heatmap.js` | Heatmaps: where the model sees each material, and why it chose a label |
| `js/app.js` | Everything else: loads the model, classifies items, counts, photo mode, live scan |
| `lib/` | TensorFlow.js 1.3.1 and the Teachable Machine image library 0.8.5 |
| `model/` | The Teachable Machine export: `model.json`, `metadata.json`, `weights.bin` |
| `tools/build_single_file.py` | Packs everything into one offline HTML file |
| `Recycling counter.html` | That single file, ready to double-click |

## Running it

- **Single file:** open `Recycling counter.html` in Chrome or Edge. Works offline.
- **Folder version:** it must be served from a web server, because browsers
  block a page opened from disk from loading `model/` files. For a quick test:
  `python -m http.server` in this folder, then open `http://localhost:8000`.
- **On phones:** the camera needs an `https://` link. Drag this whole folder
  onto https://app.netlify.com/drop to get one.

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

If the boxes are right but the labels are wrong, that is the model: add more
training photos in Teachable Machine that look like the app's cut-outs (one item,
filling most of the frame, on the same kind of table).

## Heatmaps (photo mode)

- **Material heatmap** (Detection settings): runs the model on overlapping squares
  across the whole photo and colours each area by the material it sees, in the
  class colours. Each item's label then combines its own cut-out with the heatmap
  inside its box. If the empty table is coloured, the model has learned the
  background (see below).
- **Why?** (tap an item, then Why?): greys out one patch of the item at a time and
  measures how much the score drops. Red = the parts the model relied on.

## Add a Background class (recommended)

A model that has never seen the empty table has to call it something, often
"paper". Every cut-out includes some table, so this pulls labels towards paper.

In Teachable Machine, add a class named **Background** with 30+ photos of the
empty table or surface the app will be used on (different spots, lighting and
angles), retrain, and export. The app treats a class named Background, Empty,
Table, Nothing or None as "no item": it is never counted, gets no total or
button, and is left clear in the heatmap. Items it wins show as a grey dashed
"Table?" box.

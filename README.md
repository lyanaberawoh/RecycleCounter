# Recycling counter

Take a photo and it identifies and counts the recycling in it (plastic, cans
and paper), using a Teachable Machine image model.

## What's in the folder

| Path | What it is |
|---|---|
| `index.html` | The page: header, photo area, results panel, dialogs |
| `css/style.css` | All the styling |
| `js/detector.js` | Finds separate items in a picture (image processing, no AI) |
| `js/app.js` | Everything else: loads the model, classifies items, counts, fixing mistakes |
| `lib/` | TensorFlow.js 1.3.1 and the Teachable Machine image library 0.8.5 |
| `model/` | The Teachable Machine export: `model.json`, `metadata.json`, `weights.bin` |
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

## Add a Background class (recommended)

A model that has never seen the empty table has to call it something, often
"paper". Every cut-out includes some table, so this pulls labels towards paper.

In Teachable Machine, add a class named **Background** with 30+ photos of the
empty table or surface the app will be used on (different spots, lighting and
angles), retrain, and export. The app treats a class named Background, Empty,
Table, Nothing or None as "no item": it is never counted, gets no total or
button. Items it wins show as a grey dashed
"Table?" box.

/* =========================================================
   learning.js – the app learns from the user's corrections
   ---------------------------------------------------------
   The Teachable Machine model has two parts:
     1. a feature extractor (MobileNet) that turns a picture into
        1,280 numbers describing it – Teachable Machine never
        retrains this part
     2. a small final layer that turns those numbers into
        plastic / can / paper – this is what Teachable Machine trains

   When the user confirms or corrects an item, we save its 1,280
   numbers with the right label (an "example"), on this device.
   For every new item we find the most similar saved example:
     similarity below 0.80 → ignore it (just the model's opinion)
     0.80 to 0.90          → blend the example's label in
     0.90 or more          → trust the example fully
   These limits come from testing on 180 real photos: the same
   item photographed again scores 0.86–0.97, while items of
   DIFFERENT materials never scored above 0.78.

   Examples are also exported as photos, sorted into one folder
   per class, to add to the Teachable Machine project and retrain
   the real model for everyone.

   Examples are kept in the browser's IndexedDB, so they survive
   closing the page – on this device and browser only.
   ========================================================= */

const Learning = (() => {
  const DB_NAME = "recycling-counter";
  const STORE = "examples";
  const TRUST_FROM = 0.8;
  const TRUST_FULL = 0.9;

  let db = null; // null = no storage available: examples last until the page closes
  let examples = []; // { id, key, folder, embedding: Float32Array (length 1), image, created }

  /* ---------- storage (IndexedDB) ---------- */

  const done = (request) =>
    new Promise((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });

  function openDatabase() {
    return new Promise((resolve) => {
      if (!window.indexedDB) return resolve(null);
      try {
        const request = indexedDB.open(DB_NAME, 1);
        request.onupgradeneeded = () => request.result.createObjectStore(STORE, { keyPath: "id" });
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => resolve(null);
      } catch (error) {
        resolve(null);
      }
    });
  }

  const store = (mode) => db.transaction(STORE, mode).objectStore(STORE);

  /** Load the saved examples. Returns true if they will be kept after the page closes. */
  async function load() {
    db = await openDatabase();
    if (!db) return false;
    try {
      examples = await done(store("readonly").getAll());
    } catch (error) {
      examples = [];
    }
    return true;
  }

  async function add(example) {
    examples.push(example);
    if (db) await done(store("readwrite").put(example));
  }

  async function remove(id) {
    examples = examples.filter((e) => e.id !== id);
    if (db) await done(store("readwrite").delete(id));
  }

  async function clear() {
    examples = [];
    if (db) await done(store("readwrite").clear());
  }

  /* ---------- features and matching ---------- */

  /**
   * The 1,280 feature numbers for a 224 × 224 canvas, scaled to length 1 so that
   * comparing two items is a single dot product. Prepared exactly as Teachable
   * Machine prepares a picture (pixel / 127 − 1).
   */
  function features(featureModel, canvas) {
    const values = tf.tidy(() => {
      const input = tf.browser.fromPixels(canvas).toFloat().div(tf.scalar(127)).sub(tf.scalar(1));
      return featureModel.predict(input.expandDims(0)).dataSync();
    });
    let length = 0;
    for (const v of values) length += v * v;
    length = Math.sqrt(length) || 1;
    return Float32Array.from(values, (v) => v / length);
  }

  /** The most similar saved example whose label is in `keys`, as { example, similarity }. */
  function nearest(embedding, keys) {
    let best = null;
    let bestSimilarity = -1;
    for (const example of examples) {
      if (!keys.has(example.key)) continue;
      let similarity = 0;
      const other = example.embedding;
      for (let i = 0; i < other.length; i++) similarity += other[i] * embedding[i];
      if (similarity > bestSimilarity) {
        bestSimilarity = similarity;
        best = example;
      }
    }
    return best ? { example: best, similarity: bestSimilarity } : null;
  }

  /** How much to trust an example of this similarity: 0 (not at all) to 1 (fully). */
  const trust = (similarity) =>
    Math.max(0, Math.min(1, (similarity - TRUST_FROM) / (TRUST_FULL - TRUST_FROM)));

  const all = () => examples.slice();
  const count = () => examples.length;

  /* ---------- export: a .zip with one folder per class ---------- */

  const CRC_TABLE = (() => {
    const table = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      table[n] = c >>> 0;
    }
    return table;
  })();

  function crc32(bytes) {
    let c = 0xffffffff;
    for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  }

  /**
   * Build a .zip file from [{ name, bytes }]. Files are stored as they are (photos are
   * already compressed), which keeps this short: local headers, then a central directory.
   */
  function zip(files) {
    const encoder = new TextEncoder();
    const parts = [];
    const directory = [];
    let offset = 0;
    for (const file of files) {
      const name = encoder.encode(file.name);
      const crc = crc32(file.bytes);
      const size = file.bytes.length;

      const local = new DataView(new ArrayBuffer(30));
      local.setUint32(0, 0x04034b50, true); // local file header
      local.setUint16(4, 20, true); // version needed
      local.setUint16(6, 0x0800, true); // names are UTF-8
      local.setUint32(14, crc, true);
      local.setUint32(18, size, true);
      local.setUint32(22, size, true);
      local.setUint16(26, name.length, true);
      parts.push(new Uint8Array(local.buffer), name, file.bytes);

      const central = new DataView(new ArrayBuffer(46));
      central.setUint32(0, 0x02014b50, true); // central directory entry
      central.setUint16(4, 20, true);
      central.setUint16(6, 20, true);
      central.setUint16(8, 0x0800, true);
      central.setUint32(16, crc, true);
      central.setUint32(20, size, true);
      central.setUint32(24, size, true);
      central.setUint16(28, name.length, true);
      central.setUint32(42, offset, true);
      directory.push(new Uint8Array(central.buffer), name);

      offset += 30 + name.length + size;
    }
    const directorySize = directory.reduce((sum, part) => sum + part.length, 0);
    const end = new DataView(new ArrayBuffer(22));
    end.setUint32(0, 0x06054b50, true); // end of central directory
    end.setUint16(8, files.length, true);
    end.setUint16(10, files.length, true);
    end.setUint32(12, directorySize, true);
    end.setUint32(16, offset, true);
    return new Blob([...parts, ...directory, new Uint8Array(end.buffer)], {
      type: "application/zip",
    });
  }

  /** Turn a data: URL (the saved photo) back into bytes. */
  function dataUrlBytes(dataUrl) {
    const binary = atob(dataUrl.slice(dataUrl.indexOf(",") + 1));
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  }

  /** All examples as a .zip: one folder per class, plus a short README. */
  function exportZip() {
    const counters = {};
    const files = examples.map((example) => {
      counters[example.folder] = (counters[example.folder] || 0) + 1;
      const n = String(counters[example.folder]).padStart(4, "0");
      return {
        name: `${example.folder}/${example.folder.toLowerCase()}-${n}.jpg`,
        bytes: dataUrlBytes(example.image),
      };
    });
    const readme = [
      "Examples saved by the Recycling counter app",
      "",
      "Each folder holds photos of one class, confirmed or corrected by a person.",
      "",
      "To improve the model:",
      "1. Open your Teachable Machine image project.",
      "2. For each class, click Upload and add the photos from the folder of the same name.",
      "   Background = boxes that were removed because they were not items. If your project",
      "   has no Background class yet, add one with this name and upload this folder to it.",
      "3. Look through the photos first and delete any that are in the wrong folder.",
      "4. Train the model, check the accuracy, then export it (TensorFlow.js) and replace",
      "   the three files in the app's model folder.",
      "",
    ].join("\r\n");
    files.push({ name: "README.txt", bytes: new TextEncoder().encode(readme) });
    return zip(files);
  }

  return { load, add, remove, clear, features, nearest, trust, all, count, exportZip };
})();

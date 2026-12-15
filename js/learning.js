/* =========================================================
   learning.js – keeps the examples people have checked
   ---------------------------------------------------------
   When someone corrects an item, removes a box that isn't an
   item, or presses "Yes, these are right", that cut-out is saved
   here with its right label. Up to 8 of them (corrections first)
   are sent to the AI with every photo, so it follows them.

   Saved in the browser's IndexedDB: they stay after the page
   closes, on this device and browser only.
   ========================================================= */

const Learning = (() => {
  const DB_NAME = "recycling-counter";
  const STORE = "examples";

  let db = null; // null = no storage available: examples last until the page closes
  let examples = []; // { id, key, label, image (data URL), created, corrected }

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

  const all = () => examples.slice();
  const count = () => examples.length;

  return { load, add, remove, all, count };
})();

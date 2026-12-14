/* =========================================================
   heatmap.js – where does the model see each material?
   ---------------------------------------------------------
   Two kinds of heatmap, both built from the same model:

   1. MATERIAL MAP (whole photo)
      Slide a square window across the photo, run the model on
      each square, and add its scores to every cell the square
      covers. Each cell ends up with an average opinion: "this
      bit looks 80% can". Items are labelled partly from the map
      (a vote over many overlapping views), and the map shows if
      the model wrongly sees material on the empty table.

   2. OCCLUSION MAP ("Why?" for one item)
      Grey out one small patch of the item at a time and run the
      model again. If the score for its class drops a lot, that
      patch mattered. Bright = the parts the model relied on.

   The model is passed in as `predict(canvas) → scores[]`, so this
   file does not depend on Teachable Machine directly.
   ========================================================= */

const Heatmap = (() => {
  const SIZE = 224; // the model's input size

  /** Copy a square of `source` onto a 224 × 224 canvas, filling any part outside it. */
  function squareCrop(source, srcWidth, srcHeight, x, y, side, fill) {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = SIZE;
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = `rgb(${fill.join(",")})`;
    ctx.fillRect(0, 0, SIZE, SIZE);
    const k = SIZE / side;
    const sx = Math.max(0, x);
    const sy = Math.max(0, y);
    const sw = Math.min(srcWidth, x + side) - sx;
    const sh = Math.min(srcHeight, y + side) - sy;
    if (sw > 1 && sh > 1) {
      ctx.drawImage(source, sx, sy, sw, sh, (sx - x) * k, (sy - y) * k, sw * k, sh * k);
    }
    return canvas;
  }

  /**
   * Build the material map.
   * @param predict   async (canvas) → [score per class]
   * @param classCount  number of classes
   * @param windowSide  window size in source pixels (about one item across)
   * @param onProgress  called with 0–1 as windows finish
   * @returns { cols, rows, classCount, scores: Float32Array(cols·rows·classCount) }
   */
  async function materialMap(
    predict,
    classCount,
    source,
    srcWidth,
    srcHeight,
    windowSide,
    fill,
    onProgress,
  ) {
    const cols = 64;
    const rows = Math.max(1, Math.round((cols * srcHeight) / srcWidth));
    const cellW = srcWidth / cols;
    const cellH = srcHeight / rows;
    const sums = new Float32Array(cols * rows * classCount);
    const weights = new Float32Array(cols * rows);

    // window positions: overlap by about two thirds, but never more than 150 windows
    const side = Math.min(windowSide, srcWidth, srcHeight);
    let stride = side / 3;
    const positions = (length) => {
      const list = [];
      for (let p = 0; p + side < length + 0.5; p += stride) list.push(p);
      if (!list.length || list.at(-1) + side < length - 1) list.push(length - side);
      return list;
    };
    while (positions(srcWidth).length * positions(srcHeight).length > 150) stride *= 1.15;
    const xs = positions(srcWidth);
    const ys = positions(srcHeight);

    let done = 0;
    const totalWindows = xs.length * ys.length;
    for (const y of ys) {
      for (const x of xs) {
        const scores = await predict(squareCrop(source, srcWidth, srcHeight, x, y, side, fill));

        // add the scores to every cell under the window, counting the middle more than the edges
        const c0 = Math.floor(x / cellW);
        const c1 = Math.min(cols - 1, Math.floor((x + side) / cellW));
        const r0 = Math.floor(y / cellH);
        const r1 = Math.min(rows - 1, Math.floor((y + side) / cellH));
        for (let r = r0; r <= r1; r++) {
          for (let c = c0; c <= c1; c++) {
            const dx = ((c + 0.5) * cellW - (x + side / 2)) / (side / 2);
            const dy = ((r + 0.5) * cellH - (y + side / 2)) / (side / 2);
            const w = Math.max(0.05, 1 - 0.8 * Math.max(Math.abs(dx), Math.abs(dy)));
            const cell = r * cols + c;
            weights[cell] += w;
            for (let k = 0; k < classCount; k++) sums[cell * classCount + k] += w * scores[k];
          }
        }
        done++;
        if (onProgress) onProgress(done / totalWindows);
      }
    }

    for (let cell = 0; cell < cols * rows; cell++) {
      for (let k = 0; k < classCount; k++) {
        sums[cell * classCount + k] /= weights[cell] || 1;
      }
    }
    return { cols, rows, classCount, scores: sums };
  }

  /** Average the map's scores over the middle of a box (fractions 0–1). */
  function voteInBox(map, box) {
    const { cols, rows, classCount, scores } = map;
    const total = new Array(classCount).fill(0);
    let n = 0;
    // use the central 70% of the box, so the table round the item counts less
    const x0 = box.x + box.w * 0.15;
    const x1 = box.x + box.w * 0.85;
    const y0 = box.y + box.h * 0.15;
    const y1 = box.y + box.h * 0.85;
    for (let r = 0; r < rows; r++) {
      const cy = (r + 0.5) / rows;
      if (cy < y0 || cy > y1) continue;
      for (let c = 0; c < cols; c++) {
        const cx = (c + 0.5) / cols;
        if (cx < x0 || cx > x1) continue;
        for (let k = 0; k < classCount; k++) total[k] += scores[(r * cols + c) * classCount + k];
        n++;
      }
    }
    return n ? total.map((t) => t / n) : null;
  }

  /**
   * Draw the map: each cell takes the colour of its strongest class,
   * more see-through where the model is unsure.
   */
  function drawMaterialMap(map, canvas, colours) {
    const { cols, rows, classCount, scores } = map;
    canvas.width = cols;
    canvas.height = rows;
    const ctx = canvas.getContext("2d");
    const image = ctx.createImageData(cols, rows);
    const hex = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
    const rgb = colours.map((c) => (c ? hex(c) : null)); // null = not drawn (e.g. Background)
    for (let cell = 0; cell < cols * rows; cell++) {
      let best = 0;
      for (let k = 1; k < classCount; k++) {
        if (scores[cell * classCount + k] > scores[cell * classCount + best]) best = k;
      }
      const top = scores[cell * classCount + best];
      const sureness = Math.max(0, (top - 1 / classCount) / (1 - 1 / classCount)); // 0 = a guess, 1 = certain
      if (!rgb[best]) continue; // leave this cell clear
      image.data.set([...rgb[best], Math.round(40 + 170 * sureness)], cell * 4);
    }
    ctx.putImageData(image, 0, 0);
  }

  /**
   * Occlusion map for one item crop (224 × 224).
   * Returns { grid, size, base }: grid[i] = how much the class score fell when patch i was hidden.
   */
  async function occlusionMap(predict, crop, classIndex, fill, onProgress) {
    const steps = 7; // 7 × 7 patches
    const patch = 64; // each patch 64 px, overlapping (step 32)
    const step = (SIZE - patch) / (steps - 1);
    const base = (await predict(crop))[classIndex];
    const grid = new Float32Array(steps * steps);
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = SIZE;
    const ctx = canvas.getContext("2d");
    for (let r = 0; r < steps; r++) {
      for (let c = 0; c < steps; c++) {
        ctx.drawImage(crop, 0, 0);
        ctx.fillStyle = `rgb(${fill.join(",")})`;
        ctx.fillRect(c * step, r * step, patch, patch);
        const score = (await predict(canvas))[classIndex];
        grid[r * steps + c] = Math.max(0, base - score);
        if (onProgress) onProgress((r * steps + c + 1) / (steps * steps));
      }
    }
    return { grid, steps, patch, step, base };
  }

  /** Draw the crop with the occlusion map on top: red where hiding a patch hurt the score most. */
  function drawOcclusion(occlusion, crop, canvas) {
    canvas.width = canvas.height = SIZE;
    const ctx = canvas.getContext("2d");
    ctx.drawImage(crop, 0, 0);
    ctx.fillStyle = "rgba(11, 31, 75, 0.45)"; // dim the picture so the heat stands out
    ctx.fillRect(0, 0, SIZE, SIZE);

    // spread each patch's drop over the pixels it covered, then colour by the result
    const heat = new Float32Array(SIZE * SIZE);
    const count = new Float32Array(SIZE * SIZE);
    const { grid, steps, patch, step } = occlusion;
    for (let r = 0; r < steps; r++) {
      for (let c = 0; c < steps; c++) {
        const x0 = Math.round(c * step);
        const y0 = Math.round(r * step);
        for (let y = y0; y < Math.min(SIZE, y0 + patch); y++) {
          for (let x = x0; x < Math.min(SIZE, x0 + patch); x++) {
            heat[y * SIZE + x] += grid[r * steps + c];
            count[y * SIZE + x]++;
          }
        }
      }
    }
    let max = 1e-6;
    for (let i = 0; i < heat.length; i++) {
      heat[i] /= count[i] || 1;
      if (heat[i] > max) max = heat[i];
    }
    const overlay = ctx.createImageData(SIZE, SIZE);
    for (let i = 0; i < heat.length; i++) {
      const v = heat[i] / max; // 0–1
      overlay.data.set([255, Math.round(200 * (1 - v)), 0, Math.round(200 * v)], i * 4);
    }
    const layer = document.createElement("canvas");
    layer.width = layer.height = SIZE;
    layer.getContext("2d").putImageData(overlay, 0, 0);
    ctx.drawImage(layer, 0, 0);
    return max;
  }

  return { materialMap, voteInBox, drawMaterialMap, occlusionMap, drawOcclusion };
})();

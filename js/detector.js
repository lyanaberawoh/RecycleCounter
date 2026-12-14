/* =========================================================
   detector.js – finds separate items in a picture
   ---------------------------------------------------------
   The Teachable Machine model can only name a whole picture.
   It cannot say WHERE things are. So this file finds each item
   first, using plain image processing:

     1. shrink the picture and smooth out noise
     2. learn what the background (table / paper) looks like
        from a strip round the edge of the picture
     3. mark pixels that differ from that background, or that
        sit on a strong edge – but not pixels that are only
        a shadow (darker, same colour)
     4. tidy the marks: close gaps, fill holes, remove specks
     5. group touching marked pixels into "blobs"
     6. split a blob that is really two items touching
     7. turn each blob into a box, dropping ones that are too
        small or look like background patterns

   It has no idea what a bottle is – it only finds "things that
   are not the background". The model then names each thing.

   Everything here is pure maths on arrays; nothing touches the
   page, so it can be read and tested on its own.
   ========================================================= */

const Detector = (() => {
  /* ---------- small helpers ---------- */

  /** Average each pixel with its neighbours (3×3 box blur) to remove grain. */
  function boxBlur(channel, width, height) {
    const temp = new Float32Array(channel.length);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const i = y * width + x;
        const left = x > 0 ? i - 1 : i;
        const right = x < width - 1 ? i + 1 : i;
        temp[i] = (channel[left] + channel[i] + channel[right]) / 3;
      }
    }
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const i = y * width + x;
        const up = y > 0 ? i - width : i;
        const down = y < height - 1 ? i + width : i;
        channel[i] = (temp[up] + temp[i] + temp[down]) / 3;
      }
    }
  }

  /** Solve the linear system A·x = b (Gaussian elimination). A is n×n, as a flat array. */
  function solve(a, b, n) {
    const m = a.slice();
    const v = b.slice();
    for (let col = 0; col < n; col++) {
      let pivot = col;
      for (let r = col + 1; r < n; r++) {
        if (Math.abs(m[r * n + col]) > Math.abs(m[pivot * n + col])) pivot = r;
      }
      if (Math.abs(m[pivot * n + col]) < 1e-9) continue; // not enough information: leave this term at 0
      for (let k = 0; k < n; k++)
        [m[col * n + k], m[pivot * n + k]] = [m[pivot * n + k], m[col * n + k]];
      [v[col], v[pivot]] = [v[pivot], v[col]];
      for (let r = 0; r < n; r++) {
        if (r === col) continue;
        const f = m[r * n + col] / m[col * n + col];
        for (let k = col; k < n; k++) m[r * n + k] -= f * m[col * n + k];
        v[r] -= f * v[col];
      }
    }
    return v.map((value, i) => (Math.abs(m[i * n + i]) < 1e-9 ? 0 : value / m[i * n + i]));
  }

  /** The terms of the background surface at point (x, y): a curved surface, so it fits light
   *  that is brighter on one side AND darker in the corners (a camera's vignette). */
  const surfaceTerms = (x, y) => [1, x, y, x * x, x * y, y * y];
  const surfaceAt = (coef, x, y) => {
    const t = surfaceTerms(x, y);
    let sum = 0;
    for (let k = 0; k < 6; k++) sum += coef[k] * t[k];
    return sum;
  };

  /**
   * Fit that surface to the background pixels, by least squares.
   * It fits, drops the 30% of points that fit worst (bits of items
   * poking into the edge strip), and fits again.
   */
  function fitBackground(channel, points, width) {
    let usable = points;
    let coef = [0, 0, 0, 0, 0, 0];
    for (let pass = 0; pass < 2; pass++) {
      const a = new Array(36).fill(0);
      const b = new Array(6).fill(0);
      for (const i of usable) {
        const t = surfaceTerms((i % width) / width, Math.floor(i / width) / width);
        for (let r = 0; r < 6; r++) {
          b[r] += t[r] * channel[i];
          for (let c = 0; c < 6; c++) a[r * 6 + c] += t[r] * t[c];
        }
      }
      coef = solve(a, b, 6);
      if (pass === 0) {
        const errors = usable.map((i) => [
          i,
          Math.abs(
            channel[i] - surfaceAt(coef, (i % width) / width, Math.floor(i / width) / width),
          ),
        ]);
        errors.sort((p, q) => p[1] - q[1]);
        usable = errors.slice(0, Math.ceil(errors.length * 0.7)).map((e) => e[0]);
      }
    }
    return coef;
  }

  /** Median and "typical spread" (median absolute deviation) of a list of numbers. */
  function medianAndSpread(values) {
    const sorted = values.slice().sort((a, b) => a - b);
    const median = sorted[sorted.length >> 1];
    const deviations = sorted.map((v) => Math.abs(v - median)).sort((a, b) => a - b);
    return [median, deviations[deviations.length >> 1] || 1];
  }

  /* ---------- morphology: growing and shrinking marked areas ---------- */

  /** Grow every marked area by r pixels in all directions. */
  function dilate(mask, width, height, r) {
    const temp = new Uint8Array(mask.length);
    const out = new Uint8Array(mask.length);
    for (let y = 0; y < height; y++) {
      let count = 0;
      const row = y * width;
      for (let x = -r; x < width; x++) {
        if (x + r < width) count += mask[row + x + r];
        if (x - r - 1 >= 0) count -= mask[row + x - r - 1];
        if (x >= 0) temp[row + x] = count > 0 ? 1 : 0;
      }
    }
    for (let x = 0; x < width; x++) {
      let count = 0;
      for (let y = -r; y < height; y++) {
        if (y + r < height) count += temp[(y + r) * width + x];
        if (y - r - 1 >= 0) count -= temp[(y - r - 1) * width + x];
        if (y >= 0) out[y * width + x] = count > 0 ? 1 : 0;
      }
    }
    return out;
  }

  const invert = (mask) => mask.map((v) => 1 - v);

  /** Shrink every marked area by r pixels (grow the background instead). */
  const erode = (mask, width, height, r) => invert(dilate(invert(mask), width, height, r));

  /** Fill any unmarked pocket that the outside background cannot reach (e.g. a clear bottle's middle). */
  function fillHoles(mask, width, height) {
    const reached = new Uint8Array(mask.length);
    const stack = [];
    const visit = (i) => {
      if (!mask[i] && !reached[i]) {
        reached[i] = 1;
        stack.push(i);
      }
    };
    for (let x = 0; x < width; x++) {
      visit(x);
      visit((height - 1) * width + x);
    }
    for (let y = 0; y < height; y++) {
      visit(y * width);
      visit(y * width + width - 1);
    }
    while (stack.length) {
      const i = stack.pop();
      const x = i % width;
      const y = (i / width) | 0;
      if (x > 0) visit(i - 1);
      if (x < width - 1) visit(i + 1);
      if (y > 0) visit(i - width);
      if (y < height - 1) visit(i + width);
    }
    for (let i = 0; i < mask.length; i++) if (!mask[i] && !reached[i]) mask[i] = 1;
  }

  /**
   * How far each marked pixel is from the nearest unmarked one (chamfer distance:
   * 3 per straight step, 4 per diagonal step). Deep inside an item = big number;
   * the narrow "neck" where two items touch = small number.
   */
  function distanceInside(mask, width, height) {
    const big = 1e9;
    const d = new Float32Array(mask.length);
    for (let i = 0; i < mask.length; i++) d[i] = mask[i] ? big : 0;
    const at = (x, y) => (x < 0 || y < 0 || x >= width || y >= height ? 0 : d[y * width + x]);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const i = y * width + x;
        if (!d[i]) continue;
        d[i] = Math.min(
          d[i],
          at(x - 1, y) + 3,
          at(x, y - 1) + 3,
          at(x - 1, y - 1) + 4,
          at(x + 1, y - 1) + 4,
        );
      }
    }
    for (let y = height - 1; y >= 0; y--) {
      for (let x = width - 1; x >= 0; x--) {
        const i = y * width + x;
        if (!d[i]) continue;
        d[i] = Math.min(
          d[i],
          at(x + 1, y) + 3,
          at(x, y + 1) + 3,
          at(x + 1, y + 1) + 4,
          at(x - 1, y + 1) + 4,
        );
      }
    }
    return d;
  }

  /** Flood fill from `start` over pixels where `inside(j)` is true. Returns the pixel list. */
  function floodFill(start, width, height, inside, seen) {
    const pixels = [start];
    seen[start] = 1;
    for (let n = 0; n < pixels.length; n++) {
      const i = pixels[n];
      const x = i % width;
      const y = (i / width) | 0;
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const nx = x + dx;
          const ny = y + dy;
          if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
          const j = ny * width + nx;
          if (!seen[j] && inside(j)) {
            seen[j] = 1;
            pixels.push(j);
          }
        }
      }
    }
    return pixels;
  }

  /**
   * Split a blob that is really several items touching.
   * Each item has a "core" deep inside it; where items touch, the blob is narrow.
   * The blob is cut at several depths. At each depth the parts that stay separate
   * are cores; every pixel then goes to its nearest core. A split is kept only if
   * every part is a fair size and the join between two parts is clearly narrower
   * than the parts themselves – so a single bottle is never cut in half.
   */
  function splitBlob(pixels, distance, width, height) {
    let deepest = 0;
    for (const i of pixels) if (distance[i] > deepest) deepest = distance[i];
    if (deepest < 12) return [pixels]; // too thin to split safely

    const inBlob = new Uint8Array(distance.length);
    for (const i of pixels) inBlob[i] = 1;
    let best = [pixels];

    for (const level of [0.35, 0.45, 0.55, 0.65, 0.75, 0.85]) {
      const cut = deepest * level;
      const seen = new Uint8Array(distance.length);
      const cores = [];
      for (const i of pixels) {
        if (seen[i] || distance[i] < cut) continue;
        const core = floodFill(i, width, height, (j) => inBlob[j] && distance[j] >= cut, seen);
        if (core.length >= 4) cores.push(core);
      }
      if (cores.length <= best.length) continue;

      const parts = growCores(cores, inBlob, width, height, pixels);
      if (isGoodSplit(parts, distance, width, height, pixels.length)) best = parts;
    }
    return best;
  }

  /** Grow all cores outwards at the same speed until the blob is shared out. */
  function growCores(cores, inBlob, width, height, pixels) {
    const owner = new Int32Array(inBlob.length).fill(-1);
    let frontier = [];
    cores.forEach((core, k) => {
      for (const i of core) {
        owner[i] = k;
        frontier.push(i);
      }
    });
    while (frontier.length) {
      const next = [];
      for (const i of frontier) {
        const x = i % width;
        const y = (i / width) | 0;
        for (const [dx, dy] of [
          [1, 0],
          [-1, 0],
          [0, 1],
          [0, -1],
        ]) {
          const nx = x + dx;
          const ny = y + dy;
          if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
          const j = ny * width + nx;
          if (inBlob[j] && owner[j] < 0) {
            owner[j] = owner[i];
            next.push(j);
          }
        }
      }
      frontier = next;
    }
    const parts = cores.map(() => []);
    for (const i of pixels) if (owner[i] >= 0) parts[owner[i]].push(i);
    parts.owner = owner;
    return parts;
  }

  /** Every part big enough, and every join between two parts much narrower than they are. */
  function isGoodSplit(parts, distance, width, height, blobSize) {
    const owner = parts.owner;
    const thickness = parts.map((part) => {
      let d = 0;
      for (const i of part) if (distance[i] > d) d = distance[i];
      return (2 * d) / 3; // the part's widest inner width, in pixels
    });
    if (parts.some((part) => part.length < blobSize * 0.12)) return false;

    const joins = new Map(); // "a-b" → number of pixels along the join
    parts.forEach((part, a) => {
      for (const i of part) {
        const x = i % width;
        if (x + 1 < width) {
          const b = owner[i + 1];
          if (b >= 0 && b !== a)
            joins.set(
              `${Math.min(a, b)}-${Math.max(a, b)}`,
              (joins.get(`${Math.min(a, b)}-${Math.max(a, b)}`) || 0) + 1,
            );
        }
        if (i + width < owner.length) {
          const b = owner[i + width];
          if (b >= 0 && b !== a)
            joins.set(
              `${Math.min(a, b)}-${Math.max(a, b)}`,
              (joins.get(`${Math.min(a, b)}-${Math.max(a, b)}`) || 0) + 1,
            );
        }
      }
    });
    for (const [key, length] of joins) {
      const [a, b] = key.split("-").map(Number);
      if (length > 0.8 * Math.min(thickness[a], thickness[b])) return false;
    }
    return true;
  }

  /* ---------- the main function ---------- */

  /**
   * Find items in a picture.
   * @param source  an <img>, <video> or <canvas>
   * @param srcWidth, srcHeight  its real pixel size
   * @param options  { processSize, sensitivity, minSizePercent }
   * @returns { boxes, background, mask }
   *   boxes: [{x, y, w, h}] as fractions of the picture (0–1)
   *   background: [r, g, b] colour of the table, used to pad crops
   *   mask: { data, width, height } – what the app counted as "not background"
   */
  function findItems(source, srcWidth, srcHeight, options) {
    const { processSize = 360, sensitivity = 1, minSizePercent = 0.5 } = options || {};

    // Step 1 – shrink the picture (fast to process) and read its pixels
    const scale = processSize / Math.max(srcWidth, srcHeight);
    const width = Math.max(16, Math.round(srcWidth * scale));
    const height = Math.max(16, Math.round(srcHeight * scale));
    const total = width * height;

    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    ctx.drawImage(source, 0, 0, width, height);
    const pixels = ctx.getImageData(0, 0, width, height).data;

    const red = new Float32Array(total);
    const green = new Float32Array(total);
    const blue = new Float32Array(total);
    for (let i = 0; i < total; i++) {
      red[i] = pixels[i * 4];
      green[i] = pixels[i * 4 + 1];
      blue[i] = pixels[i * 4 + 2];
    }
    for (const channel of [red, green, blue]) {
      boxBlur(channel, width, height);
      boxBlur(channel, width, height);
    }

    // Step 2 – learn the background from a strip round the edge
    const band = Math.max(2, Math.round(Math.min(width, height) * 0.04));
    const edgePoints = [];
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const inStrip = x < band || y < band || x >= width - band || y >= height - band;
        if (inStrip && (x + y) % 2 === 0) edgePoints.push(y * width + x);
      }
    }
    const surfaceR = fitBackground(red, edgePoints, width);
    const surfaceG = fitBackground(green, edgePoints, width);
    const surfaceB = fitBackground(blue, edgePoints, width);
    const clamp = (v) => Math.max(0, Math.min(255, v));
    const background = [surfaceR, surfaceG, surfaceB].map((c) =>
      Math.round(clamp(surfaceAt(c, 0.5, (0.5 * height) / width))),
    );

    // Is the table coloured (wood, a coloured mat) or neutral (white, grey)?
    // On a coloured table, outlines are found by COLOUR changes, so the sharp
    // edge of a patch of sunlight (a brightness change only) is not mistaken
    // for an item. On a neutral table colour can't separate things, so
    // brightness is used.
    const [bR, bG, bB] = background;
    const colourfulTable =
      (Math.max(bR, bG, bB) - Math.min(bR, bG, bB)) / (Math.max(bR, bG, bB) + 1) > 0.2;

    // Steps 3–4 run twice. Pass 1 learns the background from the edge strip only.
    // Pass 2 re-learns it from ALL the table between the items that pass 1 found,
    // which copes much better with uneven light (bright middle, dark corners).
    let surfaces = [surfaceR, surfaceG, surfaceB];
    let mask = markItems(surfaces, stripInside(edgePoints));
    const tableNow = dilate(mask, width, height, Math.round(Math.min(width, height) * 0.03));
    const tablePoints = [];
    for (let i = 0; i < total; i += 3) if (!tableNow[i]) tablePoints.push(i);
    if (tablePoints.length > total * 0.08) {
      surfaces = [red, green, blue].map((channel) => fitBackground(channel, tablePoints, width));
      mask = markItems(surfaces, stripInside(tablePoints));
    }

    function stripInside(points) {
      return points.filter((i) => {
        const x = i % width;
        const y = (i / width) | 0;
        return x > 0 && y > 0 && x < width - 1 && y < height - 1;
      });
    }

    /** Steps 3–4 for one background estimate: returns the tidied mask. */
    function markItems([sR, sG, sB], backgroundPoints) {
      // Step 3a – how different is each pixel from the background?
      // Shadow (darker) and sunlight (brighter) keep the table's colour, so they score low.
      const difference = new Float32Array(total);
      const gray = new Float32Array(total); // brightness, for edges on a neutral table
      const hueA = new Float32Array(total); // colour without brightness (red share),
      const hueB = new Float32Array(total); // and green share, for edges on a coloured table
      for (let i = 0; i < total; i++) {
        const x = (i % width) / width;
        const y = Math.floor(i / width) / width;
        const br = clamp(surfaceAt(sR, x, y));
        const bg = clamp(surfaceAt(sG, x, y));
        const bb = clamp(surfaceAt(sB, x, y));
        const dr = red[i] - br;
        const dg = green[i] - bg;
        const db = blue[i] - bb;
        let diff = Math.sqrt(dr * dr + dg * dg + db * db);

        const sumPixel = red[i] + green[i] + blue[i] + 1;
        const sumBack = br + bg + bb + 1;
        const brightness = sumPixel / sumBack; // < 1 means darker than the table here
        const colourShift =
          255 *
          Math.hypot(
            red[i] / sumPixel - br / sumBack,
            green[i] / sumPixel - bg / sumBack,
            blue[i] / sumPixel - bb / sumBack,
          );
        const lightingOnly =
          (brightness > 0.3 && brightness < 0.92) || (brightness > 1.08 && brightness < 3);
        if (lightingOnly && colourShift < 8) diff *= 0.3; // shadow or sunlight, not an item
        difference[i] = diff;
        gray[i] = 0.299 * red[i] + 0.587 * green[i] + 0.114 * blue[i];
        hueA[i] = (510 * red[i]) / sumPixel;
        hueB[i] = (510 * green[i]) / sumPixel;
      }

      // Step 3b – how strong is the edge at each pixel? (Sobel filter)
      // Coloured table: edges in colour only. Neutral table: edges in brightness.
      const sobel = (img, i) => {
        const gx =
          img[i - width + 1] +
          2 * img[i + 1] +
          img[i + width + 1] -
          img[i - width - 1] -
          2 * img[i - 1] -
          img[i + width - 1];
        const gy =
          img[i + width - 1] +
          2 * img[i + width] +
          img[i + width + 1] -
          img[i - width - 1] -
          2 * img[i - width] -
          img[i - width + 1];
        return Math.abs(gx) + Math.abs(gy);
      };
      const edge = new Float32Array(total);
      for (let y = 1; y < height - 1; y++) {
        for (let x = 1; x < width - 1; x++) {
          const i = y * width + x;
          edge[i] = colourfulTable ? sobel(hueA, i) + sobel(hueB, i) : sobel(gray, i);
        }
      }

      // Step 3c – choose cut-offs from how much the BACKGROUND itself varies,
      // so a patterned table (wood grain) needs a bigger difference than plain paper
      const [diffMedian, diffSpread] = medianAndSpread(backgroundPoints.map((i) => difference[i]));
      const [edgeMedian, edgeSpread] = medianAndSpread(backgroundPoints.map((i) => edge[i]));
      const sortedDiffs = backgroundPoints.map((i) => difference[i]).sort((a, b) => a - b);
      const diff95 = sortedDiffs[Math.floor(sortedDiffs.length * 0.95)] || 0;

      const diffCutoff =
        Math.min(45, Math.max(10, diffMedian + 7 * diffSpread, diff95 * 1.25)) / sensitivity;
      const edgeCutoff = Math.max(22, edgeMedian + 8 * edgeSpread) / sensitivity;

      // Step 3d – mark pixels that are different enough OR on a strong edge
      let marked = new Uint8Array(total);
      for (let i = 0; i < total; i++) {
        marked[i] = difference[i] > diffCutoff || edge[i] > edgeCutoff ? 1 : 0;
      }

      // Step 4 – tidy up the marks
      const r = Math.max(2, Math.round(Math.min(width, height) * 0.014));
      marked = erode(dilate(marked, width, height, r), width, height, r); // close small gaps in outlines
      fillHoles(marked, width, height); // make shapes solid
      return dilate(erode(marked, width, height, 3), width, height, 3); // remove specks and thin slivers
    }

    // Step 5 – group touching marked pixels into blobs, and
    // Step 6 – split any blob that is really several items touching
    const distance = distanceInside(mask, width, height);
    const seen = new Uint8Array(total);
    const minArea = (minSizePercent / 100) * total;
    const found = [];

    for (let start = 0; start < total; start++) {
      if (!mask[start] || seen[start]) continue;
      const blob = floodFill(start, width, height, (j) => mask[j] === 1, seen);
      if (blob.length < minArea) continue;

      for (const part of splitBlob(blob, distance, width, height)) {
        let x0 = width;
        let y0 = height;
        let x1 = 0;
        let y1 = 0;
        for (const i of part) {
          const x = i % width;
          const y = (i / width) | 0;
          if (x < x0) x0 = x;
          if (x > x1) x1 = x;
          if (y < y0) y0 = y;
          if (y > y1) y1 = y;
        }
        const area = part.length;
        const bw = x1 - x0 + 1;
        const bh = y1 - y0 + 1;

        // Step 7 – keep parts that look like items
        const touchesEdge = x0 === 0 || y0 === 0 || x1 === width - 1 || y1 === height - 1;
        if (area < minArea) continue; // too small
        if (area > 0.85 * total) continue; // covers nearly the whole picture: the table, not an item
        if ((bw > 0.9 * width && bh < 0.2 * height) || (bh > 0.9 * height && bw < 0.2 * width))
          continue; // a thin streak across the frame
        if (Math.max(bw / bh, bh / bw) > 7) continue; // far too long and thin
        if (area < 0.35 * bw * bh && (bw > 0.6 * width || bh > 0.6 * height)) continue; // big but hollow
        if (touchesEdge && area < 0.03 * total) continue; // a small bit at the edge: a dark corner or shadow

        const padX = bw * 0.05;
        const padY = bh * 0.05;
        found.push({
          x: Math.max(0, x0 - padX) / width,
          y: Math.max(0, y0 - padY) / height,
          w: Math.min(width, bw + 2 * padX) / width,
          h: Math.min(height, bh + 2 * padY) / height,
        });
      }
    }

    // Merge a box into a bigger one if it sits mostly inside it
    found.sort((a, b) => b.w * b.h - a.w * a.h);
    const boxes = [];
    for (const box of found) {
      const host = boxes.find((o) => {
        const ix = Math.max(0, Math.min(o.x + o.w, box.x + box.w) - Math.max(o.x, box.x));
        const iy = Math.max(0, Math.min(o.y + o.h, box.y + box.h) - Math.max(o.y, box.y));
        return ix * iy > 0.6 * box.w * box.h;
      });
      if (host) {
        const left = Math.min(host.x, box.x);
        const top = Math.min(host.y, box.y);
        host.w = Math.max(host.x + host.w, box.x + box.w) - left;
        host.h = Math.max(host.y + host.h, box.y + box.h) - top;
        host.x = left;
        host.y = top;
      } else {
        boxes.push({ ...box });
      }
    }

    // Number items in reading order: top row first, left to right
    boxes.sort((a, b) => (Math.abs(a.y - b.y) < 0.12 ? a.x - b.x : a.y - b.y));
    return { boxes, background, mask: { data: mask, width, height } };
  }

  return { findItems };
})();

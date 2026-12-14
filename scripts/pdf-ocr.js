// Reads TCB's scanned (image-only) daily price PDF.
//
// The PDF is just JPEG scans of a printed table, so there is no text layer.
// We find the table's grid in the pixels, then OCR each numeric cell on its
// own with Tesseract (Bengali digits only). One small cell at a time is far
// more accurate than OCR-ing the whole page, which is garbage for this table.
//
// Product names / units / categories are NOT read from the scan: the table has
// a fixed row order, so they come from the last spreadsheet-based data.json.
// That removes the riskiest OCR (Bengali words) and lets us verify every row
// from its own percentage columns.
const jpeg = require('jpeg-js');

const BN = '০১২৩৪৫৬৭৮৯';

// Column x-positions of the table on a 2551px-wide scan, measured from a real
// page. Pages from the same template differ only by a few pixels.
const TEMPLATE = [115, 422, 584, 753, 919, 1077, 1225, 1388, 1540, 1697, 1857, 2012, 2307];
const C = { name: 0, unit: 1, lo: 2, hi: 3, wLo: 4, wHi: 5, mLo: 6, mHi: 7, mPct: 8, yLo: 9, yHi: 10, yPct: 11 };

function toNumber(s) {
  const t = String(s || '').replace(/[০-৯]/g, (d) => BN.indexOf(d)).replace(/[^0-9.]/g, '');
  if (!t || t === '.') return null;
  const n = Number(t);
  return Number.isFinite(n) ? n : null;
}

// Pull the embedded JPEG page scans out of the PDF, in page order.
function extractJpegs(pdf) {
  const out = [];
  const soi = Buffer.from([0xff, 0xd8, 0xff]);
  const eoi = Buffer.from([0xff, 0xd9]);
  let i = 0;
  while ((i = pdf.indexOf(soi, i)) >= 0) {
    const e = pdf.indexOf(eoi, i);
    if (e < 0) break;
    if (e - i > 100000) out.push(pdf.subarray(i, e + 2)); // skip logos/thumbnails
    i = e + 2;
  }
  return out;
}

function mergeNear(ys, gap = 5) {
  const g = [];
  let s = null, p = null;
  for (const v of ys) {
    if (s === null) { s = p = v; } else if (v - p <= gap) { p = v; } else { g.push((s + p) >> 1); s = p = v; }
  }
  if (s !== null) g.push((s + p) >> 1);
  return g;
}

// Table left/right edges: the outermost long vertical rules.
function columnEdges(img) {
  const { width: W, data } = img;
  // Window of rows that is table data on every page layout we have seen. The
  // rules are thin and faint on some scans, so allow +-2px jitter and count
  // coverage instead of requiring an unbroken line.
  const Y0 = 420, Y1 = 700;
  const hits = [];
  for (let x = 2; x < W - 2; x++) {
    let dark = 0;
    for (let y = Y0; y < Y1; y++) {
      const i = (y * W + x) * 4;
      if (Math.min(data[i - 8], data[i - 4], data[i], data[i + 4], data[i + 8]) < 170) dark++;
    }
    if (dark > (Y1 - Y0) * 0.8) hits.push(x);
  }
  const vs = mergeNear(hits, 4);
  const left = vs.find((x) => x > W * 0.02 && x < W * 0.12);
  const right = [...vs].reverse().find((x) => x > W * 0.85 && x < W * 0.98);
  if (left === undefined || right === undefined) throw new Error('Could not find the price table edges in the PDF scan.');
  const k = (right - left) / (TEMPLATE[12] - TEMPLATE[0]);
  // Snap each expected rule to the real one if this scan is slightly skewed.
  return TEMPLATE.map((x) => {
    const guess = Math.round(left + (x - TEMPLATE[0]) * k);
    const near = vs.filter((v) => Math.abs(v - guess) <= 14).sort((a, b) => Math.abs(a - guess) - Math.abs(b - guess))[0];
    return near === undefined ? guess : near;
  });
}

// Horizontal rules. They are solid on some scans and faint/dotted on others, so
// instead of tracing lines we look for sharp spikes in how many dark pixels sit
// on one scanline across the numeric columns, then keep the longest chain of
// spikes that are one table-row apart (34-62px).
function rowRules(img, edges) {
  const { width: W, height: H, data } = img;
  let wint = 0;
  for (let i = 2; i <= 10; i++) wint += edges[i + 1] - edges[i] - 28;
  const prof = new Int32Array(H);
  for (let y = 0; y < H; y++) {
    let c = 0;
    for (let i = 2; i <= 10; i++) for (let x = edges[i] + 14; x < edges[i + 1] - 14; x++) if (data[(y * W + x) * 4] < 110) c++;
    prof[y] = c;
  }
  const peaks = [];
  for (let y = 5; y < H - 5; y++) {
    if (prof[y] >= 0.25 * wint && prof[y] >= prof[y - 1] && prof[y] > prof[y + 1] &&
        prof[y] - Math.min(prof[y - 4], prof[y + 4]) > 0.12 * wint) peaks.push(y);
  }
  const ok = (a, b) => b - a >= 34 && b - a <= 62;
  // best[i] = longest chain starting at peak i
  const best = new Int32Array(peaks.length).fill(1);
  for (let i = peaks.length - 1; i >= 0; i--) {
    for (let j = i + 1; j < peaks.length && peaks[j] - peaks[i] <= 62; j++) if (ok(peaks[i], peaks[j])) best[i] = Math.max(best[i], 1 + best[j]);
  }
  const start = best.findIndex((b) => b >= 8);
  if (start < 0) throw new Error('Could not find the rows of the price table in the PDF scan.');
  const chain = [peaks[start]];
  let i = start, pitch = 44;
  while (best[i] > 1) {
    let pick = -1;
    for (let j = i + 1; j < peaks.length && peaks[j] - peaks[i] <= 62; j++) {
      if (!ok(peaks[i], peaks[j]) || best[j] !== best[i] - 1) continue;
      if (pick < 0 || Math.abs(peaks[j] - peaks[i] - pitch) < Math.abs(peaks[pick] - peaks[i] - pitch)) pick = j;
    }
    if (pick < 0) break;
    pitch = peaks[pick] - peaks[i];
    chain.push(peaks[pick]);
    i = pick;
  }
  return chain;
}

function meanGray(img, x0, y0, x1, y1) {
  const { width: W, data } = img;
  let sum = 0, n = 0;
  for (let y = y0; y < y1; y += 2) for (let x = x0; x < x1; x += 2) { sum += data[(y * W + x) * 4]; n++; }
  return n ? sum / n : 255;
}

// Rows of the chain after the first shaded band (the column-header strip) that
// are not themselves shaded (shaded bands are category titles like "ডাল").
function dataRows(img, edges, rules) {
  const bands = [];
  for (let i = 0; i + 1 < rules.length; i++) {
    const gray = meanGray(img, edges[2] + 20, rules[i] + 8, edges[9] - 20, rules[i + 1] - 8);
    bands.push({ y0: rules[i], y1: rules[i + 1], gray, shaded: gray < 195 });
  }
  // The column-header strip is the darkest of the first few bands.
  let hdr = 0;
  for (let i = 1; i < Math.min(6, bands.length); i++) if (bands[i].gray < bands[hdr].gray) hdr = i;
  return bands.slice(hdr + 1);
}

// Cross-check: the sheet's own % columns are computed from the min/max prices,
// so recomputing them proves the digits we read are consistent.
function pctChange(lo, hi, bLo, bHi) {
  if (![lo, hi, bLo, bHi].every((n) => typeof n === 'number') || bLo + bHi === 0) return null;
  const a = (lo + hi) / 2, b = (bLo + bHi) / 2;
  return Math.round(((a - b) / b) * 10000) / 100;
}

// Re-locate this row's vertical rules: scans are slightly skewed, so a rule's x
// drifts down the page. Snap each expected rule to the darkest column nearby.
function localEdges(img, edges, y0, y1) {
  const { width: W, data } = img;
  const h = y1 - y0 - 8;
  return edges.map((e) => {
    let best = e, bestN = 0;
    for (let x = e - 22; x <= e + 22; x++) {
      let n = 0;
      for (let y = y0 + 4; y < y1 - 4; y++) if (data[(y * W + x) * 4] < 150) n++;
      if (n > bestN) { bestN = n; best = x; }
    }
    return bestN > h * 0.5 ? best : e;
  });
}

// Crop a cell, enlarge it 2x (Tesseract is much better on bigger glyphs) and
// add a white margin, then hand it over as a JPEG.
function cropCell(img, box, scale = 2, pad = 12) {
  const { width: W, data } = img;
  const w = Math.max(1, box.width), h = Math.max(1, box.height);
  const ow = w * scale + pad * 2, oh = h * scale + pad * 2;
  const out = Buffer.alloc(ow * oh * 4, 255);
  for (let y = 0; y < h * scale; y++) {
    const sy = y / scale, y0 = Math.floor(sy), fy = sy - y0;
    for (let x = 0; x < w * scale; x++) {
      const sx = x / scale, x0 = Math.floor(sx), fx = sx - x0;
      const p = (yy, xx) => data[((box.top + Math.min(yy, h - 1)) * W + box.left + Math.min(xx, w - 1)) * 4];
      const v = p(y0, x0) * (1 - fx) * (1 - fy) + p(y0, x0 + 1) * fx * (1 - fy) + p(y0 + 1, x0) * (1 - fx) * fy + p(y0 + 1, x0 + 1) * fx * fy;
      const o = ((y + pad) * ow + x + pad) * 4;
      out[o] = out[o + 1] = out[o + 2] = v; out[o + 3] = 255;
    }
  }
  return jpeg.encode({ data: out, width: ow, height: oh }, 95).data;
}

async function readCell(worker, img, box) {
  if (box.width < 10 || box.height < 10) return '';
  const { data } = await worker.recognize(cropCell(img, box));
  return data.text.replace(/\s+/g, ' ').trim();
}
const PRICE = ['lo', 'hi', 'mLo', 'mHi', 'yLo', 'yHi'];
const PCT = ['mPct', 'yPct'];
// Crop variants, tried in order. The first is usually right; the others only
// run for a row whose numbers don't add up.
const VARIANTS = [{ dx: 10, dy: 6 }, { dx: 18, dy: 8 }, { dx: 6, dy: 3 }];

async function readRowVariant(workers, img, edges, row, v, names) {
  const out = {};
  for (const name of names) {
    const c = C[name];
    const worker = PCT.includes(name) ? workers.pct : workers.num;
    out[name] = await readCell(worker, img, {
      left: edges[c] + v.dx, top: row.y0 + v.dy, width: edges[c + 1] - edges[c] - 2 * v.dx, height: row.y1 - row.y0 - 2 * v.dy,
    });
  }
  return out;
}

// Raw text -> possible numbers. A lone dash means 0 (the sheet's "-"); nothing
// means absent. Cell borders and the thousands comma often leak in as extra
// leading/inner digits ("১,০১৫" -> "১১০১৫", "৯০" -> "৭৯০"), so besides the raw
// reading we offer the value with those stray digits removed; the caller's
// consistency checks decide which one is right.
function cellValues(text) {
  const t = String(text || '').trim();
  const D = t.replace(/[^০-৯0-9]/g, '');
  const n = toNumber(t);
  if (n === null) return [/^[-–—\s.]+$/.test(t) && /[-–—]/.test(t) ? 0 : null];
  const out = [n];
  for (let k = 1; k <= 2; k++) if (D.length - k >= 2) out.push(toNumber(D.slice(k)));
  if (D.length >= 5) out.push(toNumber(D.slice(0, -4) + D.slice(-3)));
  // Any single stray digit in the middle (e.g. a rule read as "১")
  if (D.length >= 4) for (let k = 1; k < D.length - 1; k++) out.push(toNumber(D.slice(0, k) + D.slice(k + 1)));
  return [...new Set(out.filter((x) => x !== null))];
}

// The "(+)"/"(-)" in front of a % is often read as a stray leading digit
// ("(-)৪.৬৩" -> "৭৪.৬৩"). Offer the number with and without it.
function pctValues(text) {
  const t = String(text || '').replace(/[^০-৯0-9.]/g, '');
  const out = [toNumber(t)];
  if (/^[০-৯0-9]/.test(t)) out.push(toNumber(t.slice(1)));
  return out.filter((x) => x !== null);
}

const uniq = (a) => [...new Set(a)];
const near = (x, ref, lo, hi) => !(ref > 0) || (x > 0 && x / ref >= lo && x / ref <= hi);

// Pick lo/hi (and the matching comparison pair) so that the sheet's own % column
// agrees with the prices. Returns { lo, hi, strong, absent }.
// strong = a candidate % reading matched the recomputed %.
function resolvePair(cands, pctCands, today, keys, blank, hint = {}) {
  const [kLo, kHi] = keys;
  // Several readings can satisfy a 0% change; prefer the one closest to the hint.
  const byHint = (list, h) => (h > 0 ? [...list].sort((x, y) => Math.abs(Math.log(x / h)) - Math.abs(Math.log(y / h))) : list);
  // Both cells blank in at least two reads: the sheet has no comparison price.
  if (blank[kLo] >= 2 && blank[kHi] >= 2) return { lo: null, hi: null, strong: true, absent: true };
  let weak = null;
  for (const a of byHint(cands[kLo], hint.lo)) for (const b of byHint(cands[kHi], hint.hi)) {
    if (a === null || b === null || a > b) continue;
    const calc = pctChange(today.lo, today.hi, a, b);
    if (calc !== null && pctCands.some((p) => Math.abs(Math.abs(calc) - p) <= 0.02)) return { lo: a, hi: b, strong: true };
    weak = weak || { lo: a, hi: b }; // best guess by hint, used only if the caller trusts it
  }
  return weak ? { ...weak, strong: false } : null;
}

// Combine the OCR readings of one row into verified numbers.
// prev = the same row from the last good data.json. It is used only as a
// plausibility check (is this price in the same ballpark?), never as a source
// of values.
function solveRow(texts, prev) {
  const cands = {}, blank = {};
  for (const k of PRICE) {
    cands[k] = uniq(texts[k].flatMap(cellValues).filter((x) => x !== null));
    // a read is 'empty' if it holds no digit other than zeros (blank cell or a dash)
    blank[k] = texts[k].filter((t) => cellValues(t).every((x) => x === null || x === 0)).length;
  }
  const pct = {};
  for (const k of PCT) pct[k] = uniq(texts[k].flatMap(pctValues));
  const problems = [];
  const out = {};

  // Today's prices, anchored by the month column: pick the (lo,hi) pair that
  // makes the sheet's month-% come out right.
  const todayCands = [];
  for (const a of cands.lo) for (const b of cands.hi) {
    if (a <= b && near(a, prev && prev.lo, 0.4, 2.5) && near(b, prev && prev.hi, 0.4, 2.5)) todayCands.push({ lo: a, hi: b });
  }
  // The sheet's "-" for "not available today" is easy to lose when enlarged.
  if (blank.lo >= 2 && blank.hi >= 2 && !(prev && prev.lo > 0)) todayCands.push({ lo: 0, hi: 0 });
  // Prefer the reading closest to the last good data (ties are common when % is 0).
  if (prev && prev.lo > 0 && prev.hi > 0) {
    const dist = (c) => Math.abs(Math.log((c.lo || 1) / prev.lo)) + Math.abs(Math.log((c.hi || 1) / prev.hi));
    todayCands.sort((x, y) => dist(x) - dist(y));
  }
  let solved = null;
  for (const t of todayCands) {
    const m = resolvePair(cands, pct.mPct, t, ['mLo', 'mHi'], blank, { lo: t.lo, hi: t.hi });
    if (m && m.strong) { solved = { t, m }; break; }
  }
  if (!solved) {
    const t = todayCands[0];
    if (!t) return { values: null, problems: ['today/month prices could not be verified'] };
    const m = resolvePair(cands, pct.mPct, t, ['mLo', 'mHi'], blank);
    solved = { t, m };
    problems.push('weak: month % not confirmed');
  }
  out.lo = solved.t.lo; out.hi = solved.t.hi;
  out.mLo = solved.m ? solved.m.lo : null; out.mHi = solved.m ? solved.m.hi : null;
  out.mPct = pctChange(out.lo, out.hi, out.mLo, out.mHi);

  // Year-ago prices are only context (a price from a year ago), so if they
  // cannot be confirmed we leave them blank rather than guess.
  const y = resolvePair(cands, pct.yPct, solved.t, ['yLo', 'yHi'], blank, { lo: prev && prev.yLo, hi: prev && prev.yHi });
  if (y && (y.strong || (near(y.lo, prev && prev.yLo, 0.7, 1.4) && near(y.hi, prev && prev.yHi, 0.7, 1.4)))) {
    out.yLo = y.lo; out.yHi = y.hi; out.yPct = pctChange(out.lo, out.hi, y.lo, y.hi);
    if (!y.strong) problems.push('weak: year % not confirmed');
  } else {
    out.yLo = null; out.yHi = null; out.yPct = null;
    problems.push('year-ago price unreadable (left blank)');
  }
  return { values: out, problems };
}

// OCR one page. `prevAt(i)` returns the previous data for the i-th data row on
// this page (or undefined). Rows are re-read with other crops until they verify.
async function readPage(workers, jpg, prevAt = () => undefined) {
  const img = jpeg.decode(jpg, { useTArray: true, formatAsRGBA: true });
  const edges = columnEdges(img);
  const rules = rowRules(img, edges);
  const rows = dataRows(img, edges, rules);
  let n = 0;
  for (const r of rows) {
    if (r.shaded) continue;
    const prev = prevAt(n++);
    const e = localEdges(img, edges, r.y0, r.y1);
    const texts = {};
    const add = (cells) => { for (const k of Object.keys(cells)) (texts[k] ||= []).push(cells[k]); };
    add(await readRowVariant(workers, img, e, r, VARIANTS[0], [...PRICE, ...PCT]));
    let res = solveRow(texts, prev);
    for (let vi = 1; vi < VARIANTS.length && (!res.values || res.problems.length); vi++) {
      add(await readRowVariant(workers, img, e, r, VARIANTS[vi], [...PRICE, ...PCT]));
      res = solveRow(texts, prev);
    }
    r.values = res.values;
    r.problems = res.problems;
    r.texts = texts;
  }
  return { rows, edges, rules, dataRowCount: n };
}

// Read a whole scanned report. `prev` = the data.json rows (same order as the
// table) used for plausibility checks. Returns one verified row per table row.
async function readReport(pdfBuffer, prev, log = () => {}) {
  const { createWorker, PSM } = require('tesseract.js');
  const os = require('os');
  const jpgs = extractJpegs(pdfBuffer);
  if (!jpgs.length) throw new Error('No page images found in the PDF (is it a text PDF now?).');
  const mk = async (whitelist) => {
    const w = await createWorker('ben', 1, { cachePath: os.tmpdir() });
    await w.setParameters({ tessedit_pageseg_mode: PSM.SINGLE_LINE, tessedit_char_whitelist: whitelist });
    return w;
  };
  // Digits only: the sheet's "," is dropped on purpose (it is read as a stray digit).
  const workers = { num: await mk('০১২৩৪৫৬৭৮৯-'), pct: await mk('০১২৩৪৫৬৭৮৯.') };
  const rows = [];
  try {
    for (let p = 0; p < jpgs.length; p++) {
      const page = await readPage(workers, jpgs[p], (i) => prev[rows.length + i]);
      log(`page ${p + 1}: ${page.dataRowCount} price rows`);
      rows.push(...page.rows.filter((r) => !r.shaded));
    }
  } finally {
    await workers.num.terminate();
    await workers.pct.terminate();
  }
  return rows.map((r) => ({ values: r.values, problems: r.problems }));
}

module.exports = { meanGray, toNumber, extractJpegs, columnEdges, rowRules, dataRows, readPage, readReport, solveRow, pctChange, localEdges, readCell, C };

// Daily TCB (Trading Corporation of Bangladesh) Dhaka retail price scraper.
//
// We use TCB instead of DAM: TCB publishes a genuinely daily-updated Excel
// (.xlsx) file with clean, correctly-encoded Bengali text and real columns
// (name, unit, today's price, 1-week-ago, 1-month-ago, 1-year-ago, % change).
// DAM's PDF used a legacy font that garbled product names and required
// fragile positional guessing; TCB's spreadsheet needs none of that.
const fs = require('fs');
const path = require('path');
const XLSX = require('xlsx');
const { Agent } = require('undici');

const LISTING_URL = 'https://tcb.gov.bd/pages/daily-rmps';
const DATA_PATH = path.join(__dirname, '..', 'data.json');

// tcb.gov.bd (and dam.gov.bd — same government CMS platform) serve an
// incomplete certificate chain (missing intermediate CA), confirmed on
// GitHub's own Actions runners, not just a local network quirk. Scoped to
// just these requests, not process-wide, since it's a known-broken public
// government site and we're only reading public price data.
const insecureDispatcher = new Agent({
  connect: { rejectUnauthorized: false, timeout: 30000 },
  headersTimeout: 60000,
  bodyTimeout: 60000,
});

// tcb.gov.bd is slow and sometimes times out from GitHub's runners, so retry
// a few times with a growing pause before giving up.
async function fetchInsecure(url, attempts = 4) {
  let lastErr;
  for (let i = 1; i <= attempts; i++) {
    try {
      return await fetch(url, { dispatcher: insecureDispatcher });
    } catch (e) {
      lastErr = e;
      console.warn('fetch attempt ' + i + '/' + attempts + ' failed for ' + url + ': ' + (e.cause?.code || e.message));
      if (i < attempts) await new Promise((r) => setTimeout(r, i * 5000));
    }
  }
  throw lastErr;
}

async function listDetailPageUrls() {
  const res = await fetchInsecure(LISTING_URL);
  const html = await res.text();
  const urls = [...new Set([...html.matchAll(/href="(\/pages\/daily-rmps\/[^"]+)"/g)].map((m) => m[1]))];
  if (!urls.length) throw new Error('No daily-rmps detail links found — TCB may have changed their page structure.');
  return urls.map((u) => 'https://tcb.gov.bd' + u); // newest first
}

// TCB posts the daily report as an .xlsx on some days and only as a scanned PDF
// on others. Take the NEWEST entry that has either; an xlsx is exact, a PDF is
// read by OCR (scripts/pdf-ocr.js).
async function findLatestReport() {
  const urls = await listDetailPageUrls();
  for (const detailUrl of urls) {
    const res = await fetchInsecure(detailUrl);
    const html = await res.text();
    const xlsx = html.match(/https:\/\/objectstorage[^"'\s<>]+\.xlsx/);
    const pdf = html.match(/https:\/\/objectstorage[^"'\s<>]+\.pdf/);
    const date = (html.match(/[০-৯]{2}-[০-৯]{2}-[০-৯]{4}/) || [])[0] || null;
    if (xlsx) return { kind: 'xlsx', url: xlsx[0], detailUrl, date };
    if (pdf) return { kind: 'pdf', url: pdf[0], detailUrl, date };
    console.log('No .xlsx or .pdf on', decodeURI(detailUrl).slice(-40), '- trying an older entry');
  }
  return null;
}
// "০২-১০-২০২৬" (DD-MM-YYYY, Bengali digits) -> 20261002, so dates compare.
function dateKey(s) {
  const m = String(s || '').replace(/[০-৯]/g, (d) => '০১২৩৪৫৬৭৮৯'.indexOf(d)).match(/(\d{2})-(\d{2})-(\d{4})/);
  return m ? Number(m[3] + m[2] + m[1]) : 0;
}

function round2(n) {
  return typeof n === 'number' ? Math.round(n * 100) / 100 : n;
}

function extractItems(rows) {
  let cat = 'চাল'; // rows before the first category header are all rice varieties
  const items = [];
  for (let i = 8; i < rows.length; i++) {
    const r = rows[i];
    if (!r || !r[0] || !String(r[0]).trim()) continue;
    const name = String(r[0]).trim();
    // The sheet ends its real table here; what follows is a differently
    // shaped "what changed this week" summary we don't want to ingest.
    if (name.includes('যে সকল') || name.includes('জ্ঞাতার্থে')) break;

    if (typeof r[1] === 'string' && r[1].trim() && typeof r[2] === 'number') {
      items.push({
        cat, name, unit: r[1].trim(),
        lo: r[2], hi: r[3],
        mLo: r[6] ?? null, mHi: r[7] ?? null, mPct: round2(typeof r[8] === 'number' ? r[8] : null),
        yLo: r[9] ?? null, yHi: r[10] ?? null, yPct: round2(typeof r[11] === 'number' ? r[11] : null),
      });
    } else if (typeof r[2] !== 'number') {
      // A row with no price in this column is a category header, e.g. "ভোজ্য তেল".
      cat = name.replace(/[ঃ:]\s*$/, '').trim();
    }
  }
  return items;
}

function extractReportDate(rows) {
  // The sheet writes dates in Bengali numerals (২৫-০৯-২০২৬), not ASCII.
  for (const r of rows.slice(0, 8)) {
    const cell = (r || []).find(c => typeof c === 'string' && c.includes('তারিখঃ'));
    if (cell) {
      const m = cell.match(/([০-৯]{2})-([০-৯]{2})-([০-৯]{4})/);
      if (m) return `${m[1]}-${m[2]}-${m[3]}`;
    }
  }
  return null;
}

function slugify(name, index) {
  // Names are Bengali; transliteration is unreliable, so id = stable index
  // into the *current* extraction order. Since we always fully replace the
  // items array together (not merge by id into an old list), a shifted
  // order across days doesn't cause stale cross-item mixing the way it
  // would if we merged field-by-field into pre-existing ids.
  return `item-${index + 1}`;
}

// Build items from a scanned PDF. The table has a fixed row order, so names,
// units and categories come from the last good data.json and only the numbers
// are OCR'd; every row is cross-checked (see pdf-ocr.js) or the run fails.
async function itemsFromPdf(buf, existing) {
  const { readReport, pctChange } = require('./pdf-ocr');
  const prev = (existing.items || []).filter((it) => /^item-\d+$/.test(it.id));
  if (prev.length < 30) throw new Error('No earlier spreadsheet data to take product names from — run once on a day that has an .xlsx.');
  const rows = await readReport(buf, prev, (m) => console.log('OCR', m));
  if (rows.length !== prev.length) {
    throw new Error(`PDF has ${rows.length} price rows but data.json has ${prev.length} items — the table changed; refusing to guess.`);
  }
  const bad = rows.map((r, i) => (r.values ? null : `${prev[i].name}: ${r.problems.join('; ')}`)).filter(Boolean);
  if (bad.length) throw new Error('Could not verify these rows from the PDF:\n  ' + bad.join('\n  '));
  const weakMonth = rows.filter((r) => r.problems.some((p) => p.startsWith('weak: month'))).length;
  const weakYear = rows.filter((r) => r.problems.some((p) => p.startsWith('weak: year'))).length;
  const noYear = rows.filter((r) => r.problems.some((p) => p.startsWith('year-ago'))).length;
  console.log(`OCR check: ${rows.length - weakMonth - weakYear - noYear} rows fully verified, ${weakMonth} month-weak, ${weakYear} year-weak, ${noYear} year blank.`);
  if (weakMonth > 3) throw new Error(`${weakMonth} rows could not be confirmed against their month %; refusing to publish OCR data.`);
  return prev.map((p, i) => {
    const v = rows[i].values;
    return {
      cat: p.cat, name: p.name, unit: p.unit,
      lo: v.lo, hi: v.hi,
      mLo: v.mLo, mHi: v.mHi, mPct: v.mPct,
      yLo: v.yLo, yHi: v.yHi, yPct: v.yPct,
    };
  });
}

async function main() {
  console.log('Finding latest TCB daily report...');
  const found = await findLatestReport();
  if (!found) {
    console.log('No .xlsx or .pdf among the recent TCB reports - keeping existing data.');
    return;
  }
  console.log(`Latest report: ${found.kind.toUpperCase()}, dated ${found.date || '?'}`);
  console.log('Detail page:', found.detailUrl);
  console.log('File:', found.url);

  const existing = fs.existsSync(DATA_PATH) ? JSON.parse(fs.readFileSync(DATA_PATH, 'utf8')) : {};

  // Skip the (slow) download/OCR when we already have this day.
  if (found.date && existing.date === found.date) {
    console.log(`Report date ${found.date} matches existing data — nothing to update.`);
    return;
  }
  if (found.date && existing.date && dateKey(found.date) < dateKey(existing.date)) {
    console.log(`Report date ${found.date} is older than existing ${existing.date} — keeping existing data.`);
    return;
  }

  const res = await fetchInsecure(found.url);
  if (!res.ok) throw new Error(`Failed to download ${found.kind}: ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());

  let items, reportDate;
  if (found.kind === 'xlsx') {
    const wb = XLSX.read(buf, { type: 'buffer' });
    const sheet = wb.Sheets[wb.SheetNames[0]];
    const rows = XLSX.utils.sheet_to_json(sheet, { header: 1 });
    items = extractItems(rows);
    if (items.length < 30) {
      console.error(`SAFETY STOP: only extracted ${items.length} items (expected 50+). TCB may have changed their spreadsheet layout. Refusing to write.`);
      process.exit(1);
    }
    reportDate = extractReportDate(rows);
  } else {
    items = await itemsFromPdf(buf, existing);
    reportDate = found.date;
  }

  if (reportDate && existing.date === reportDate) {
    console.log(`Report date ${reportDate} matches existing data — nothing to update.`);
    return;
  }
  if (reportDate && existing.date && dateKey(reportDate) < dateKey(existing.date)) {
    console.log(`Report date ${reportDate} is older than existing ${existing.date} — keeping existing data.`);
    return;
  }

  const withIds = items.map((it, i) => ({ id: slugify(it.name, i), ...it }));

  // Preserve any manually-curated items (e.g. the LPG cylinder entry, which
  // BERC only publishes as a scanned PDF and isn't scraped). These carry an
  // id outside the "item-N" scheme this scraper generates, so a full
  // replace of `items` below would otherwise silently drop them.
  const manualItems = (existing.items || []).filter(it => !/^item-\d+$/.test(it.id));

  const out = {
    date: reportDate || existing.date || null,
    source: 'tcb.gov.bd',
    updatedAt: new Date().toISOString(),
    items: [...manualItems, ...withIds],
  };

  fs.writeFileSync(DATA_PATH, JSON.stringify(out, null, 2) + '\n');
  console.log(`Wrote ${withIds.length} items for report date ${out.date} (from ${found.kind}).`);
}
main().catch(e => {
  console.error('Scrape failed:', e);
  process.exit(1);
});


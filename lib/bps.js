// lib/bps.js — pengambil data dari situs BPS Kabupaten Tanjung Jabung Barat
// dan BPS Provinsi Jambi (sumber cadangan).
// Tanpa WebAPI key: data tabel diambil dari payload Next.js (flight) halaman
// statistics-table, ganti tahun lewat POST server-action.

export const BPS_BASE = "https://tanjabbarkab.bps.go.id";
const SEARCH_URL = "https://searchengine.web.bps.go.id/search";
const UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";

// Dua sumber data: kabupaten (utama) dan provinsi (cadangan).
// mfd = kode satker di mesin pencari BPS.
export const SITES = {
  kabupaten: {
    key: "kabupaten",
    host: "tanjabbarkab.bps.go.id",
    mfd: "1507",
    label: "BPS Kabupaten Tanjung Jabung Barat",
  },
  provinsi: {
    key: "provinsi",
    host: "jambi.bps.go.id",
    mfd: "1500",
    label: "BPS Provinsi Jambi",
  },
};

export function siteFromUrl(url) {
  if (!url) return SITES.kabupaten;
  return url.includes(SITES.provinsi.host) ? SITES.provinsi : SITES.kabupaten;
}

// ID server-action ganti tahun (build-specific; jika BPS redeploy bisa berubah —
// fungsi fetchYearViaAction akan gagal dan pemanggil harus punya fallback).
// Terverifikasi 17 Nov 2026: ID yang sama berlaku untuk kedua situs
// (tanjabbarkab.bps.go.id dan jambi.bps.go.id).
const NEXT_ACTION_ID = "40382a7a88544467ec6774bedd0d3ebbfb7931756e";

export function detectType(url) {
  if (url.includes("/statistics-table/")) return "table";
  if (url.includes("/pressrelease/")) return "press";
  if (url.includes("/publication/")) return "publication";
  if (url.includes("/infographic")) return "infographic";
  return "other";
}

const TYPE_RANK = { table: 0, press: 1, publication: 2, infographic: 3, other: 4 };

function stripTags(s) {
  return s
    .replace(/<[^>]+>/g, "")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&nbsp;/g, " ")
    .trim();
}

// ---------- Pencarian (search engine BPS, butuh handshake cookie) ----------

const SEARCH_HEADERS = {
  "User-Agent": UA,
  Accept: "text/html,application/xhtml+xml",
  "Accept-Language": "en-US,en;q=0.9",
};

// Satu sesi pencarian = satu handshake cookie, lalu banyak kueri.
// Mesin pencari BPS butuh handshake (302 → 200); dari IP datacenter request
// pertama bisa ditolak, jadi handshake dicoba ulang saat gagal.
export async function createSearchSession(siteKey = "kabupaten") {
  const site = SITES[siteKey] || SITES.kabupaten;
  let cookie = "";
  let handshaken = false;

  async function handshake(q = "bps") {
    try {
      const res = await fetch(
        `${SEARCH_URL}?mfd=${site.mfd}&content=all&q=${encodeURIComponent(q)}`,
        {
          headers: SEARCH_HEADERS,
          redirect: "manual",
          cache: "no-store",
          signal: AbortSignal.timeout(10000),
        }
      );
      const setCookies = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
      cookie = setCookies.map((c) => c.split(";")[0]).join("; ");
    } catch {
      cookie = "";
    }
    handshaken = true;
  }

  async function search(q) {
    if (!q) return [];
    if (!handshaken) await handshake(q);
    const url =
      `${SEARCH_URL}?mfd=${site.mfd}&content=all&q=${encodeURIComponent(q)}` +
      `&page=1&title=0&from=all&to=all&sort=relevansi`;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const res = await fetch(url, {
          headers: cookie ? { ...SEARCH_HEADERS, Cookie: cookie } : SEARCH_HEADERS,
          cache: "no-store",
          signal: AbortSignal.timeout(12000),
        });
        if (res.ok) {
          const html = await res.text();
          // Hasil kosong yang sah (200) tidak perlu diulang — pemanggil akan
          // mencoba kueri lain yang lebih pendek.
          if (!isChallengeHtml(html)) return parseSearchHtml(html, site.host);
        }
      } catch {
        // jaringan gagal → coba lagi
      }
      await new Promise((r) => setTimeout(r, 400));
      await handshake(q);
    }
    return [];
  }

  return { search, site };
}

export async function bpsSearch(q, siteKey = "kabupaten") {
  const session = await createSearchSession(siteKey);
  return session.search(q);
}

export function parseSearchHtml(html, host = SITES.kabupaten.host) {
  const results = [];
  const chunks = html.split('<div class="card-result');
  for (let i = 1; i < chunks.length; i++) {
    const chunk = chunks[i];
    const urlM = chunk.match(new RegExp(`<a href="(https:\\/\\/${host.replace(/\./g, "\\.")}[^"]+)"`));
    if (!urlM) continue;
    const url = urlM[1].replace(/&amp;/g, "&");
    const tM = chunk.match(/<h5[^>]*>([\s\S]*?)<\/h5>/);
    const pM = chunk.match(/<p[^>]*>([\s\S]*?)<\/p>/);
    results.push({
      url,
      title: stripTags(tM ? tM[1] : "") || url,
      desc: stripTags(pM ? pM[1] : ""),
      type: detectType(url),
    });
  }
  return results;
}

// ---------- Parsing payload flight (halaman GET) ----------

// Ambil substring JSON seimbang mulai dari posisi '{' tertentu,
// memperhitungkan karakter escape (\x di-skip).
function extractBalanced(str, start) {
  let depth = 0;
  let esc = false;
  for (let i = start; i < str.length; i++) {
    const c = str[i];
    if (esc) {
      esc = false;
      continue;
    }
    if (c === "\\") {
      esc = true;
      continue;
    }
    if (c === "{") depth++;
    else if (c === "}") {
      depth--;
      if (depth === 0) return str.slice(start, i + 1);
    }
  }
  return null;
}

// Payload GET berisi objek data dengan quotes ter-escape: \"status\":\"OK\" ...
export function extractFlightData(html) {
  const marker = '\\"data\\":{';
  const i = html.indexOf(marker);
  if (i === -1) return null;
  const brace = html.indexOf("{", i + marker.length - 1);
  const raw = extractBalanced(html, brace);
  if (!raw) return null;
  try {
    return JSON.parse(raw.replace(/\\"/g, '"'));
  } catch {
    return null;
  }
}

// Respons POST server-action berisi JSON bersih pada baris "1:{...}"
export function parseActionResponse(text) {
  const marker = '"response":';
  const i = text.indexOf(marker);
  if (i === -1) return null;
  const raw = extractBalanced(text, i + marker.length);
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

// ---------- Tabel statistik ----------

export function tableIdFromUrl(tableUrl) {
  const m = tableUrl.match(/\/statistics-table\/\d+\/([^/?#]+)\/?/);
  return m ? decodeURIComponent(m[1]) : null;
}

// Daftar tahun tersedia dari payload halaman GET (listTahun)
export function parseListTahun(html) {
  const out = [];
  const re = /\\"th_id\\":(\d+),\\"th\\":\\"(\d{4})\\"/g;
  let m;
  while ((m = re.exec(html))) out.push({ th_id: Number(m[1]), year: m[2] });
  return out;
}

async function fetchYearViaAction(tableUrl, year) {
  const id = tableIdFromUrl(tableUrl);
  if (!id) return null;
  try {
    const res = await fetch(tableUrl, {
      method: "POST",
      headers: {
        "User-Agent": UA,
        Accept: "text/x-component",
        "Content-Type": "text/plain;charset=UTF-8",
        "next-action": NEXT_ACTION_ID,
      },
      body: JSON.stringify([{ locale: "id", id, year: String(year - 1900) }]),
      cache: "no-store",
    });
    if (!res.ok) return null;
    return parseActionResponse(await res.text());
  } catch {
    return null;
  }
}

// ---------- Pengambil HTML tahan tantangan Cloudflare ----------
// Situs BPS (tanjabbarkab/jambi) memakai Cloudflare yang menantang IP
// datacenter (mis. server Vercel) dengan 403 "Just a moment...". Dari server
// tersebut, ambil langsung; jika gagal, coba lewat relay publik yang
// mengambil dari IP lain. Relay tetap mengambil dari situs BPS — hanya jalan.

export function isChallengeHtml(html) {
  return /just a moment|attention required|cf-browser-verification|checking your browser/i.test(
    (html || "").slice(0, 3000)
  );
}

export const RELAYS = [
  (u) => `https://api.allorigins.win/raw?url=${encodeURIComponent(u)}`,
  (u) => `https://api.codetabs.com/v1/proxy?quest=${encodeURIComponent(u)}`,
  (u) => `https://corsproxy.io/?url=${encodeURIComponent(u)}`,
];

export async function fetchHtmlResilient(url) {
  // Ambil langsung. Situs BPS memakai Cloudflare yang menantang IP datacenter
  // (mis. server Vercel) dengan 403 "Just a moment..." — pemanggil harus
  // punya jalur cadangan (mis. WebAPI) bila null dikembalikan.
  try {
    const res = await fetch(url, {
      headers: { "User-Agent": UA },
      cache: "no-store",
      signal: AbortSignal.timeout(12000),
    });
    if (res.ok) {
      const html = await res.text();
      if (html.length > 1000 && !isChallengeHtml(html)) return html;
    }
  } catch {
    // gagal → null
  }
  return null;
}

// ---------- Jalur cadangan: WebAPI resmi BPS ----------
// Situs BPS menolak IP datacenter (mis. Vercel) dengan 403 Cloudflare,
// tetapi webapi.bps.go.id terbuka. Kunci gratis diatur di env BPS_WEBAPI_KEY.
const WEBAPI_BASE = "https://webapi.bps.go.id/v1/api";

function webapiKey() {
  return process.env.BPS_WEBAPI_KEY || "";
}

// var_id dari id URL tabel: "NTUjMg==" -> "55#2" -> 55
export function varIdFromTableUrl(url) {
  const m = (url || "").match(/statistics-table\/\d+\/([A-Za-z0-9+%=]+)/);
  if (!m) return null;
  try {
    const dec = Buffer.from(m[1], "base64").toString("utf-8");
    const n = parseInt(dec.split("#")[0], 10);
    return Number.isNaN(n) ? null : n;
  } catch {
    return null;
  }
}

async function webapiJson(path) {
  if (!webapiKey()) return null;
  const url = `${WEBAPI_BASE}${path}key/${encodeURIComponent(webapiKey())}/`;
  try {
    const res = await fetch(url, {
      headers: { "User-Agent": UA, Accept: "application/json" },
      cache: "no-store",
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

// Daftar tahun yang punya data untuk sebuah var di domain, via WebAPI.
async function webapiListTahun(domain, varId) {
  const d = await webapiJson(`/list/model/th/domain/${domain}/var/${varId}/`);
  try {
    const arr = d && d.data && d.data[1];
    if (Array.isArray(arr) && arr.length)
      return arr.map((t) => Number(t.th)).filter((y) => y >= 1900 && y <= 2100).sort((a, b) => a - b);
  } catch {}
  return [];
}

// Ambil data tabel via WebAPI; bentuk hasil sama dengan fetchTableData
// sehingga bisa dipakai langsung oleh buildTableAnswer.
export async function webapiFetchTable(tableUrl, wantYears = []) {
  if (!webapiKey()) return null;
  const varId = varIdFromTableUrl(tableUrl);
  if (!varId) return null;
  const domain = siteFromUrl(tableUrl).mfd;

  let years = wantYears.map(Number).filter((y) => y >= 1990 && y <= new Date().getFullYear() + 1);
  const avail = await webapiListTahun(domain, varId);
  if (!years.length && avail.length) years = avail.slice(-6);
  if (!years.length) return null;

  const byYear = {};
  let meta = null;
  for (const y of years.slice(0, 8)) {
    const d = await webapiJson(`/list/model/data/domain/${domain}/var/${varId}/th/${y - 1900}/`);
    if (!d || !d.datacontent || !d.var) continue;
    const one = {
      var: d.var,
      vervar: d.vervar,
      turvar: d.turvar,
      tahun: d.tahun,
      turtahun: d.turtahun,
      datacontent: d.datacontent,
      last_update: d.last_update,
    };
    byYear[y] = one;
    if (!meta) meta = one;
  }
  if (!meta) return null;
  const listTahun = (avail.length ? avail : Object.keys(byYear).map(Number)).sort((a, b) => a - b);
  return { meta, listTahun, byYear, defaultYear: listTahun[listTahun.length - 1] || null };
}

// Ambil data tabel untuk daftar tahun. Mengembalikan:
// { meta, listTahun, byYear: { "2020": data, ... }, defaultYear }
// meta = data GET terbaru (var, vervar, last_update, ...).
export async function fetchTableData(tableUrl, wantYears = []) {
  const html = await fetchHtmlResilient(tableUrl);
  if (html) {
    const meta = extractFlightData(html);
    if (meta && meta.var) {
      const listTahun = parseListTahun(html);
      const defaultYear = (meta.tahun && meta.tahun[0] && meta.tahun[0].label) || null;

      const byYear = {};
      if (defaultYear) byYear[defaultYear] = meta;

      for (const y of wantYears.slice(0, 8)) {
        if (byYear[y]) continue;
        const d = await fetchYearViaAction(tableUrl, Number(y));
        if (d && d.datacontent) byYear[y] = d;
      }

      // Situs BPS kini memakai ID server-action baru, sehingga ganti tahun
      // lewat POST bisa gagal (hanya tahun default yang didapat). Bila tahun
      // yang diminta belum lengkap, lengkapi lewat WebAPI resmi BPS.
      if (wantYears.length > 1 && wantYears.some((y) => !byYear[y])) {
        const api = await webapiFetchTable(tableUrl, wantYears);
        if (api && Object.keys(api.byYear || {}).length > Object.keys(byYear).length) {
          // WebAPI hanya memberi tahun pada last_update; pertahankan tanggal
          // lengkap dari halaman situs bila ada.
          const apiLast = String(api.meta?.last_update || "");
          if (meta.last_update && apiLast.length < String(meta.last_update).length) {
            api.meta.last_update = meta.last_update;
          }
          return api;
        }
      }
      return { meta, listTahun, byYear, defaultYear };
    }
  }
  // Situs BPS menolak IP server ini (403 Cloudflare) → WebAPI resmi BPS.
  return webapiFetchTable(tableUrl, wantYears);
}

// ---------- Format jawaban ----------

export function fmtNum(v, decimal = 2) {
  if (v === null || v === undefined || v === "") return "-";
  if (typeof v === "string") {
    const s = v.trim();
    if (s === "-" || s === "") return "-";
    const n = Number(s);
    if (Number.isNaN(n)) return s;
    v = n;
  }
  if (typeof v !== "number" || Number.isNaN(v)) return "-";
  return v.toFixed(decimal).replace(".", ",");
}

function yearLabel(data) {
  return data && data.tahun && data.tahun[0] ? data.tahun[0].label : "?";
}

export function tableYearsAvailable(table) {
  if (table.listTahun && table.listTahun.length)
    return table.listTahun.map((t) => t.year).sort();
  const y = table.defaultYear;
  return y ? [y] : [];
}

// Kunci datacontent BPS: <vervar><var><turvar><th><turtahun>
function dataKey(verVal, varVal, turVal, thVal, ttVal) {
  return `${verVal}${varVal}${turVal}${thVal}${ttVal}`;
}

// Buat jawaban markdown tabel. years: daftar tahun terurut naik (yang datanya ada).
export function buildTableAnswer(table, years, opts = {}) {
  const { meta } = table;
  const info = meta.var[0] || {};
  const vervar = meta.vervar || [];
  const unit = info.unit || "";
  const decimal = typeof info.decimal === "number" ? info.decimal : 2;
  
  let have = years.filter((y) => table.byYear && table.byYear[y]);
  let fallbackUsed = false;

  // Jika tahun yang diminta tidak ada datanya sama sekali di table.byYear,
  // gunakan tahun yang tersedia agar tidak menghasilkan tabel kosong atau undefined-undefined.
  if (!have.length) {
    const available = Object.keys(table.byYear || {})
      .map(Number)
      .filter((y) => !isNaN(y))
      .sort((a, b) => a - b);
    if (available.length) {
      have = available.slice(-5);
      fallbackUsed = true;
    } else if (table.defaultYear) {
      have = [Number(table.defaultYear)];
      fallbackUsed = true;
    }
  }

  // Jika tabel punya beberapa indikator (turvar), pilih yang cocok dengan
  // kata kunci pertanyaan; kalau tidak ada yang cocok, pakai yang pertama.
  let pickTur = null;
  let indicatorNote = null;
  const d0 = have.length ? table.byYear[have[0]] : null;
  if (d0 && d0.turvar && d0.turvar.length > 1) {
    let chosen = null;
    if (opts.prefer && opts.prefer.length) {
      // Pilih indikator yang paling banyak cocok; kata kunci lebih panjang
      // (mis. "sawit") lebih menentukan daripada yang umum ("kelapa").
      let bestScore = 0;
      for (const tv of d0.turvar) {
        const label = (tv.label || "").toLowerCase();
        const score = opts.prefer.reduce(
          (sum, p) => (p && label.includes(p) ? sum + p.length : sum),
          0
        );
        if (score > bestScore) {
          bestScore = score;
          chosen = tv;
        }
      }
    }
    if (!chosen) chosen = d0.turvar[0];
    pickTur = chosen;
    const others = d0.turvar.filter((t) => t !== chosen).map((t) => t.label);
    indicatorNote = others.length
      ? `Indikator: **${chosen.label}**. Tabel ini juga memuat: ${others.join(", ")}.`
      : `Indikator: **${chosen.label}**`;
  }

  const lines = [];
  let span = "";
  if (have.length > 0) {
    span = have.length === 1 ? `${have[0]}` : `${have[0]}–${have[have.length - 1]}`;
  } else if (years.length > 0) {
    span = years.length === 1 ? `${years[0]}` : `${years[0]}–${years[years.length - 1]}`;
  }

  const title = unit ? `${info.label} (${unit})` : info.label;
  if (span) {
    lines.push(`**${title}, ${span}**`);
  } else {
    lines.push(`**${title}**`);
  }
  if (info.def && opts.withDef) {
    lines.push("");
    lines.push(info.def.length > 400 ? info.def.slice(0, 400) + "…" : info.def);
  }
  if (indicatorNote) {
    lines.push("");
    lines.push(indicatorNote);
  }
  lines.push("");
  const header = `| Wilayah | ${have.join(" | ")} |`;
  const sep = `|---|${have.map(() => "---").join("|")}`;
  lines.push(header);
  lines.push(sep);

  const filter = opts.regionFilter; // Set label wilayah yang diminta (lowercase), atau null
  for (const v of vervar) {
    if (filter && !filter.has(v.label.toLowerCase())) continue;
    const cells = have.map((y) => {
      const d = table.byYear[y];
      if (!d || !d.datacontent) return "-";
      const th = d.tahun && d.tahun[0] ? d.tahun[0].val : "";
      const tt = d.turtahun && d.turtahun[0] ? d.turtahun[0].val : 0;
      const turVal = pickTur
        ? pickTur.val
        : d.turvar && d.turvar.length
          ? d.turvar[0].val
          : 0;
      let val = d.datacontent[dataKey(v.val, meta.var[0].val, turVal, th, tt)];
      if (val === undefined && (turVal === undefined || turVal !== 0)) {
        val = d.datacontent[dataKey(v.val, meta.var[0].val, 0, th, tt)];
      }
      return fmtNum(val, decimal);
    });
    lines.push(`| ${v.label} | ${cells.join(" | ")} |`);
  }

  lines.push("");
  const site = siteFromUrl(table.url);
  lines.push(
    `Sumber: [${info.label}](${table.url || ""}) — ${site.label}`
  );
  if (meta.last_update) lines.push(`Terakhir diperbarui: ${meta.last_update}`);
  const missing = years.filter((y) => !table.byYear || !table.byYear[y]);
  if (missing.length) {
    if (fallbackUsed && have.length) {
      lines.push(
        `Catatan: data tahun ${missing.join(", ")} belum tersedia di situs BPS. Menampilkan data tahun ${have.join(", ")} yang tersedia.`
      );
    } else {
      lines.push(`Catatan: data tahun ${missing.join(", ")} tidak tersedia.`);
    }
  }
  return lines.join("\n");
}

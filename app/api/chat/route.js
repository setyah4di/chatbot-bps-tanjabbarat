// app/api/chat/route.js — otak chatbot: terjemahkan pertanyaan → data BPS
// Sumber utama: situs BPS Kabupaten Tanjung Jabung Barat; jika data tidak ada,
// otomatis dicari di situs BPS Provinsi Jambi.
import {
  createSearchSession,
  fetchTableData,
  buildTableAnswer,
  tableYearsAvailable,
  siteFromUrl,
} from "../../../lib/bps";

export const runtime = "nodejs";
export const maxDuration = 60;

const STOPWORDS = new Set(
  `berapa berapakah berapa kah kah data angka jumlah nilai rate persen di pada pada tahun tahunan dari sampai hingga ke untuk dan atau yang itu ini kabupaten kab provinsi prov tanjung jabung barat tanjabbar tanjab tanjabbarg jambi jamby silakan tolong mohon saya
  tren trend grafik kecenderungan perkembangan
  `
    .split(/\s+/)
    .filter(Boolean)
);

const REGION_ALIASES = {
  "provinsi jambi": "provinsi jambi",
  "tanjung jabung barat": "tanjung jabung barat",
  "tanjabbar": "tanjung jabung barat",
  "tanjung jabung timur": "tanjung jabung timur",
  "tanjabtim": "tanjung jabung timur",
  "kerinci": "kerinci",
  "merangin": "merangin",
  "sarolangun": "sarolangun",
  "batanghari": "batanghari",
  "muaro jambi": "muaro jambi",
  "tebo": "tebo",
  "bungo": "bungo",
  "kota jambi": "kota jambi",
  "kota sungai penuh": "kota sungai penuh",
  "sungai penuh": "kota sungai penuh",
  "indonesia": "indonesia",
};

const TREND_WORDS = /tren|perkembangan|kecenderungan|grafik|dari\s+tahun\s+\d{4}\s*(hingga|sampai|ke|s\/d|-)\s*\d{4}/i;

// Mesin pencari BPS tidak mengenali banyak singkatan — ekspansi sebelum mencari.
const ABBREV_EXPANSIONS = {
  hls: "harapan lama sekolah",
  rls: "rata rata lama sekolah",
  apm: "angka partisipasi murni",
  apk: "angka partisipasi kasar",
  uhh: "umur harapan hidup",
  pdrb: "produk domestik regional bruto",
  ipk: "indeks kepuasan masyarakat",
};

function extractYears(text) {
  // Rentang "2021 sampai 2025" / "2021-2025" → semua tahun di antaranya
  const range = text.match(/20(\d{2})\s*(?:tahun\s*)?(?:sampai|hingga|ke|s\/d|sd|-|–|—|\/)\s*(?:tahun\s*)?20(\d{2})/i);
  if (range) {
    const a = Number("20" + range[1]);
    const b = Number("20" + range[2]);
    const max = new Date().getFullYear() + 1;
    if (a >= 1990 && b <= max && b > a) {
      const years = [];
      for (let y = a; y <= b && years.length < 8; y++) years.push(y);
      return years;
    }
  }
  const years = (text.match(/20\d{2}/g) || [])
    .map(Number)
    .filter((y) => y >= 1990 && y <= new Date().getFullYear() + 1);
  return [...new Set(years)].sort((a, b) => a - b);
}

function extractRegions(text) {
  const lower = " " + text.toLowerCase() + " ";
  const found = new Set();
  for (const [alias, label] of Object.entries(REGION_ALIASES)) {
    if (lower.includes(alias)) found.add(label);
  }
  return found;
}

function extractKeywords(text, expand = true) {
  let t = text.toLowerCase();
  t = t.replace(/20\d{2}/g, " ");
  for (const alias of Object.keys(REGION_ALIASES)) t = t.split(alias).join(" ");
  const words = t
    .replace(/[^a-z0-9\s-]/g, " ")
    .split(/\s+/)
    .filter((w) => w.length > 2 && !STOPWORDS.has(w))
    .map((w) => (expand && ABBREV_EXPANSIONS[w] ? ABBREV_EXPANSIONS[w] : w));
  return words;
}

// Normalisasi ejaan yang sering berbeda antara pertanyaan dan judul BPS.
function normText(s) {
  return (s || "").toLowerCase().replace(/ratio/g, "rasio");
}

// Pilih hasil terbaik: tabel diprioritaskan, lalu tekanan media/publikasi,
// dengan boost jika judul memuat kata kunci.
function rankResults(results, keywords) {
  const normKeywords = keywords.map(normText);
  const typeBonus = { table: 60, press: 20, publication: 15, infographic: 5, other: 0 };
  return results
    .map((r) => {
      const titleLower = normText(r.title);
      const matches = normKeywords.filter((kw) => kw && titleLower.includes(kw)).length;
      const coverage = keywords.length ? matches / keywords.length : 0;
      // Kata kunci pertama biasanya inti pertanyaan ("gini", "ipm").
      const firstHit = normKeywords[0] && titleLower.includes(normKeywords[0]) ? 10 : 0;
      const score =
        (typeBonus[r.type] ?? 0) + matches * 10 + coverage * 20 + firstHit + (r.type === "table" ? 10 : 0);
      return { r, score, matches };
    })
    .sort((a, b) => b.score - a.score)
    .map((x) => ({ ...x.r, matches: x.matches }));
}

// Mesin pencari BPS kadang hanya menemukan hasil untuk kueri pendek
// (mis. "laju pertumbuhan" berhasil, "laju pertumbuhan ekonomi pdrb" kosong).
// Susun kueri bertahap: frasa penuh → pasangan kata → kata tunggal.
function buildSearchQueries(keywords) {
  const kw = keywords.map((k) => k.trim()).filter(Boolean);
  const out = [];
  const seen = new Set();
  const add = (q) => {
    const n = String(q).trim().replace(/\s+/g, " ");
    if (n && !seen.has(n)) {
      seen.add(n);
      out.push(n);
    }
  };
  if (!kw.length) return out;
  add(kw.join(" "));
  add(kw.join(" ").replace(/-/g, " "));
  for (let i = 0; i < kw.length - 1; i++) add(`${kw[i]} ${kw[i + 1]}`);
  // Kata tunggal diurut terpanjang dulu — paling khas, paling kecil risikonya.
  for (const k of [...kw].sort((a, b) => b.length - a.length)) add(k);
  return out.slice(0, 10);
}

function matchCount(title, keywords) {
  const t = normText(title);
  return keywords.filter((k) => k && t.includes(normText(k))).length;
}

function answerNonTable(r) {
  const typeLabel = { press: "Siaran pers", publication: "Publikasi", infographic: "Infografis", other: "Halaman" };
  return {
    answer: `Yang paling relevan dari situs ${siteFromUrl(r.url).label}:\n\n**${r.title}**\n${r.desc ? r.desc + "\n" : ""}\nBaca lengkap: ${r.url}`,
    links: [r.url],
  };
}

function answerNoResult(keywords) {
  return {
    answer:
      keywords.length
        ? `Tidak menemukan data yang cocok untuk "${keywords.join(" ")}" baik di situs BPS Tanjung Jabung Barat maupun BPS Provinsi Jambi. Coba gunakan istilah lain, misalnya "kemiskinan", "penduduk", "ipm", "padi", atau "inflasi".`
        : "Tulis pertanyaan data yang ingin dicari, misalnya: *Berapa jumlah penduduk Tanjung Jabung Barat 2024?*",
    links: [],
  };
}

// Catatan transparansi ketika jawaban berasal dari situs provinsi sebagai cadangan.
const FALLBACK_NOTE =
  "Data tidak tersedia di situs BPS Kabupaten Tanjung Jabung Barat — berikut dari situs BPS Provinsi Jambi:";

export async function POST(req) {
  let message = "";
  try {
    const body = await req.json();
    message = String(body.message || "").slice(0, 500);
  } catch {
    /* abaikan */
  }
  if (!message.trim()) {
    return Response.json({ answer: "Pertanyaan masih kosong. Contoh: *Berapa IPM Tanjung Jabung Barat 2024?*", links: [] });
  }

  const years = extractYears(message);
  const regions = extractRegions(message);
  const keywords = extractKeywords(message);
  const isTrend = TREND_WORDS.test(message);

  // Urutan sumber: kabupaten dulu, provinsi Jambi sebagai cadangan.
  // Jika pertanyaan eksplisit menyebut provinsi Jambi, provinsi diutamakan.
  const SITE_ORDER = regions.has("provinsi jambi")
    ? ["provinsi", "kabupaten"]
    : ["kabupaten", "provinsi"];

  // Varian kueri disusun bertahap oleh buildSearchQueries (frasa → pasangan
  // kata → kata tunggal), karena mesin pencari BPS sering kosong untuk frasa
  // panjang tetapi menemukan hasil untuk potongan yang lebih pendek.

  // Coba tiap sumber berurutan: kabupaten dulu, lalu provinsi Jambi.
  // Pindah sumber bila: pencarian kosong, hasil terbaik tidak relevan,
  // atau tabel tidak bisa diambil.
  let response = null;
  for (const siteKey of SITE_ORDER) {
    let results = [];
    let best = null;
    let ranked = [];
    try {
      const session = await createSearchSession(siteKey);
      const queries = buildSearchQueries(keywords);
      for (let qi = 0; qi < queries.length; qi++) {
        const found = await session.search(queries[qi]);
        if (found.length) {
          const seen = new Set(results.map((r) => r.url));
          for (const r of found) {
            if (!seen.has(r.url)) {
              seen.add(r.url);
              results.push(r);
            }
          }
          ranked = rankResults(results, keywords);
          // Tabel dengan dua kata kunci cocok dianggap cukup kuat.
          const tableHit = ranked.find((x) => x.type === "table" && matchCount(x.title, keywords) > 0);
          if (tableHit) {
            best = tableHit;
            if (matchCount(tableHit.title, keywords) >= 2 || keywords.length <= 1) break;
          }
        }
        // Sudah ada kandidat tabel tapi tak kunjung kuat — jangan terus menembak.
        if (best && qi >= 5) break;
      }
      if (!best && results.length) best = rankResults(results, keywords)[0] || null;
    } catch {
      continue;
    }
    if (!best) continue;

    if (best.type !== "table") {
      const relevant = matchCount(best.title, keywords) > 0;
      if (!relevant) continue; // tidak relevan → coba sumber berikutnya
      const r = answerNonTable(best);
      if (siteKey === "provinsi" && !regions.has("provinsi jambi")) {
        r.answer = `${FALLBACK_NOTE}\n\n${r.answer}`;
      }
      response = r;
      break;
    }
    // Tabel tanpa satu pun kata kunci di judulnya hampir pasti salah tabel.
    if (matchCount(best.title, keywords) === 0) continue;

    // Tahun yang diminta: jika pertanyaan tren tanpa menyebut tahun, ambil 6 tahun terakhir.
    let wantYears = years;
    if (isTrend && wantYears.length < 2) {
      const available = await tableYearsAvailableSafe(best.url);
      if (available.length > 1) {
        const last = available.slice(-6).map(Number);
        wantYears = last;
      }
    }
    wantYears = wantYears.map(Number).filter((y) => y >= 1990 && y <= new Date().getFullYear() + 1);

    let table;
    try {
      table = await fetchTableData(best.url, wantYears);
    } catch {
      table = null;
    }
    if (!table) continue; // tabel gagal diambil → coba sumber berikutnya

    // Urut naik, batasi 6 tahun. Jika pengguna menyebut tahun tertentu,
    // tampilkan hanya tahun itu (tahun yang datanya tak ada tetap dicatat).
    const have = years.length
      ? years.map(Number).slice(0, 6)
      : Object.keys(table.byYear)
          .map(Number)
          .sort((a, b) => a - b)
          .slice(0, 6);
    if (!have.length) continue;

    // Filter wilayah hanya dipakai bila tabel memuat wilayah tersebut;
    // tabel provinsi yang tak punya baris kabupaten diminta → tampilkan semua.
    let regionFilter = regions.size ? regions : null;
    if (regionFilter && Array.isArray(table.meta.vervar)) {
      const labels = table.meta.vervar.map((v) => (v.label || "").toLowerCase());
      const any = [...regionFilter].some((r) => labels.includes(r));
      if (!any) regionFilter = null;
    }

    const answer = buildTableAnswer(
      { ...table, url: best.url },
      have,
      {
        regionFilter,
        withDef: false,
        prefer: keywords.map((k) => k.toLowerCase()),
      }
    );
    const full =
      siteKey === "provinsi" && !regions.has("provinsi jambi")
        ? `${FALLBACK_NOTE}\n\n${answer}`
        : answer;
    response = {
      answer: full,
      links: [best.url, ...ranked.slice(1, 4).map((r) => r.url)].filter(Boolean),
    };
    break;
  }

  return Response.json(response || answerNoResult(keywords));
}

async function tableYearsAvailableSafe(url) {
  try {
    return await tableYearsAvailableFetch(url);
  } catch {
    return [];
  }
}

// helper kecil agar tak menambah dependensi
async function tableYearsAvailableFetch(url) {
  const { fetchTableData } = await import("../../../lib/bps");
  const t = await fetchTableData(url, []);
  return tableYearsAvailable(t || { listTahun: [] });
}

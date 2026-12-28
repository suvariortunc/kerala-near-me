#!/usr/bin/env node
// Kerala Near Me: Build-time Schema, Geo, Canonical Taxonomy Tagging & Photos Dedupe Validator
// Zero external dependencies (Node 18+ ESM).
// Usage: node tools/nearme/validate.mjs [--places places.json] [--cloud cloud_finds.json] [--photos photos_index.json] [--write] [--strict]
// v3.11: report mode by default (always exits 0, never blocks the daily photo commit, LESSONS #4).
// --strict exits 1 on schema errors or taxonomy orphans. --write is for local use only, never in CI.

import fs from "node:fs";

const args = process.argv.slice(2);
function getArg(flag, def) {
  const i = args.indexOf(flag);
  return i >= 0 && args[i + 1] ? args[i + 1] : def;
}
const placesPath = getArg("--places", "places.json");
const cloudPath = getArg("--cloud", "cloud_finds.json");
const photosPath = getArg("--photos", "photos_index.json");
const writeMode = args.includes("--write");
const strictMode = args.includes("--strict");
const finish = (code) => process.exit(strictMode ? code : 0);

const WATER_RX = /kayak|mangrove|boat|shikara|paddle|sup|surfona|canoe|back\s?waters?|houseboat/i;
const KALARI_RX = /massage|kalari|chavutti|marma|thai|physio|bodywork/i;

const SUBS = {
  eat: [
    { id: "all_eat",   cats: ["breakfast", "lunch", "dinner", "cafe", "snack", "food"] },
    { id: "breakfast", cats: ["breakfast", "cafe"] },
    { id: "lunch",     cats: ["lunch"] },
    { id: "dinner",    cats: ["dinner"] },
    { id: "cafe",      cats: ["cafe"] },
    { id: "local",     cats: ["snack", "food"] }
  ],
  wellness: [
    { id: "all_well", cats: ["wellness", "yoga", "breathwork"], extra: (c, b) => KALARI_RX.test(b) },
    { id: "ayur",     cats: ["wellness"], rx: /ayurved|panchakarma|spa|retreat|health|clinic|chikit|vaidya|treatment|therapy|shirodhara|abhyanga|wellness|naturopath/i },
    { id: "yoga",     cats: ["yoga"] },
    { id: "breath",   cats: ["breathwork"] },
    { id: "massage",  cats: ["wellness", "yoga", "martial_arts", "market"], rx: KALARI_RX },
    { id: "beauty",   cats: ["wellness"], rx: /beauty|hair|facial|keshya|mukha|parlou?r|skin|salon/i }
  ],
  active: [
    { id: "all_act", cats: ["surf", "surf_spot", "boxing", "martial_arts"], extra: (c, b) => c.category === "sightseeing" && WATER_RX.test(b) },
    { id: "spots",   cats: ["surf_spot"] },
    { id: "surf",    cats: ["surf"] },
    { id: "water",   cats: ["sightseeing", "surf"], rx: WATER_RX },
    { id: "fight",   cats: ["boxing", "martial_arts"], rx: /fight|boxing|martial|mma|karate|kickbox|warrior/i },
    { id: "gym",     cats: ["boxing", "martial_arts"], rx: /gym|fitness|a\/c|protocol|blacksmith|concept|gymshark|swasthiya/i }
  ],
  night: [
    { id: "all_night", cats: ["bar", "culture"] },
    { id: "bars",      cats: ["bar"] },
    { id: "music",     cats: ["bar", "culture"], rx: /music|live|vinyl|acoustic|jam|jazz|sitar|reggae/i },
    { id: "party",     cats: ["bar", "culture"], rx: /party|bohemian|haad yuan|dj|club|night session|shack/i },
    { id: "sunset",    cats: ["bar", "culture", "cafe"], rx: /sunset|cliff|beach|sea|ocean|bay|marina|shack|terrace|lounge/i }
  ],
  explore: [
    { id: "all_exp", cats: ["sightseeing", "ritual", "festival", "market", "shopping", "craft"] },
    { id: "beaches", cats: ["sightseeing", "market"], rx: /beach|cliff|point|light ?house|viewpoint|fort|lake|waterfall|park|island|sea|coast/i },
    { id: "temples", cats: ["sightseeing", "ritual", "festival"], rx: /temple|mandapam|ritual|spouts|theertham|kambavala|chenda|melam|church|mosque|ashram|pilgrim|bhagavathy|mahadeva|devi|swamy/i },
    { id: "culture", cats: ["craft", "festival", "ritual", "culture"] },
    { id: "markets", cats: ["market", "shopping", "craft"], notRx: /kalari|beach/i }
  ]
};

const CU_IN = { indian: ["indian", "kerala", "south_indian", "north_indian"], world: ["european", "american", "asian", "thai", "japanese", "middle_eastern", "mexican"], vegetarian: ["vegetarian", "vegan"] };
const hasCu = (c, id) => (CU_IN[id] || [id]).some((x) => (c.cu || []).includes(x) || (c.cl || []).includes(x));
const REFINES = {
  eat: [
    { id: "seafood", cu: "seafood" }, { id: "italian", cu: "italian" }, { id: "chinese", cu: "chinese" }, { id: "momo", cu: "tibetan" },
    { id: "south", cu: "south_indian" }, { id: "north", cu: "north_indian" }, { id: "veg", cu: "vegetarian" }, { id: "kerala", cu: "kerala" }, { id: "world", cu: "world" },
    { id: "coffee",  rx: /coffee|cafe|café|roast|latte|espresso|drifters|baker|mill|kapi|artisan/i },
    { id: "cacao",   rx: /cacao|cocoa|chocolate|brownie|mocha|truffle|cake/i },
    { id: "view",    rx: /cliff|sea|beach|ocean|lake|shore|shack|sunset|bay|coral|dolphin/i }
  ],
  wellness: [
    { id: "spa",     rx: /spa|massage|chavutti|abhyanga|shirodhara|treatment|therapy|ayur/i },
    { id: "ttc",     rx: /ttc|teacher training|retreat|ashram|course|international/i },
    { id: "shala",   rx: /drop.?in|class|academy|school|shala|yogshala|sivananda|kind/i },
    { id: "healing", rx: /meditation|healing|spiritual|holistic|breath|omunity|gaia|tattva|peace|soul|nidra/i },
    { id: "kalari",  rx: /kalari|chavutti|marma|myofascial|flow/i },
    { id: "herbal",  rx: /herbal|beauty|hair|facial|keshya|mukha|saffron|hibiscus|kottakkal/i }
  ],
  active: [
    { id: "surf_s",   rx: /surf|wave|paddle cult|pointbreak|mahalo|moana|kuma|elixir|ruasta|saltybaba|plan nothing/i },
    { id: "mangrove", rx: /mangrove|paravur|kappil|bioluminesc|kavaru|walking trees/i },
    { id: "boat",     rx: /shikara|boat|houseboat|paddle|sup|canoe|kayak|back\s?waters?|island/i },
    { id: "combat",   rx: /fight|boxing|martial|warrior|brothers/i },
    { id: "acgym",    rx: /a\/c|gym|fitness|blacksmith|concept|gymshark|protocol|swasthiya/i }
  ],
  night: [
    { id: "cliff_n",  rx: /cliff|sunset|sky|terrace|lawn|tides|clafouti|sarwaa/i },
    { id: "beach_n",  rx: /beach|sand|shack|bay|marina|seaside|marine|odayam/i },
    { id: "acoustic", rx: /music|live|acoustic|sitar|jam|jazz|terrace|session/i },
    { id: "vinyl",    rx: /vinyl|reggae|bohemian|haad yuan|rock n roll|soul & surf/i },
    { id: "drinks",   rx: /beer|parlour|bar|lounge|bistro|shack|mimosa|del mar|surfers/i }
  ],
  explore: [
    { id: "beach_e", rx: /beach|odayam|edava|kappil|aaliyirakkam|vettakada|chethy|kattoor|mararikulam/i },
    { id: "views",   rx: /cliff|point|light ?house|view|sunset|lake|island|back\s?waters?|naval/i },
    { id: "sacred",  rx: /temple|church|basilica|swamy|mahadeva|devi|bhagavathy|krishna|mandapam/i },
    { id: "rituals", rx: /ritual|kambavala|theertham|kathakali|chenda|melam|spouts|dawn|festival/i },
    { id: "spices",  rx: /spice|craft|handicraft|emporium|boutique|textile|silk|gift|bazaar/i },
    { id: "malls",   rx: /mall|arcade|miniso|trends|square|junction/i }
  ]
};

const BBOXES = [
  { name: "Kerala", latMin: 8.0, latMax: 12.9, lngMin: 74.8, lngMax: 77.6 },
  { name: "Bengaluru", latMin: 12.7, latMax: 13.3, lngMin: 77.3, lngMax: 77.9 }
];

const hasCat = (c, cats) => cats.includes(c.category) || (c.cats || []).some((x) => cats.includes(x));
const placeText = (c) => `${c.name || ""} ${(c.finds || []).join(" ")}`;

function matchesSub(c, sObj) {
  const txt = placeText(c);
  if (sObj.extra && sObj.extra(c, txt)) return true;
  if (!hasCat(c, sObj.cats)) return false;
  if (sObj.rx && !sObj.rx.test(txt)) return false;
  if (sObj.notRx && sObj.notRx.test(txt)) return false;
  return true;
}

function pkey(s) {
  return String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "");
}

function hashId(s) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36);
}

function stableId(c) {
  if (c && c.id) return String(c.id);
  return "pl_" + hashId(pkey(c?.name) + "|" + Number(c?.lat || 0).toFixed(4) + "|" + Number(c?.lng || 0).toFixed(4));
}

function haversineKm(aLat, aLng, bLat, bLng) {
  const R = 6371, rad = Math.PI / 180;
  const dLat = (bLat - aLat) * rad, dLng = (bLng - aLng) * rad;
  const s = Math.sin(dLat / 2) ** 2 + Math.cos(aLat * rad) * Math.cos(bLat * rad) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(s));
}

function normName(s) {
  return String(s || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, " ").trim();
}
function bigrams(s) {
  const set = new Set();
  for (let i = 0; i < s.length - 1; i++) set.add(s.slice(i, i + 2));
  return set;
}
function diceSimilarity(a, b) {
  const na = normName(a), nb = normName(b);
  if (!na || !nb) return 0;
  if (na === nb) return 1;
  const ba = bigrams(na), bb = bigrams(nb);
  if (!ba.size || !bb.size) return 0;
  let inter = 0;
  for (const g of ba) if (bb.has(g)) inter++;
  return (2 * inter) / (ba.size + bb.size);
}
function inAnyBbox(lat, lng) {
  return BBOXES.some((b) => lat >= b.latMin && lat <= b.latMax && lng >= b.lngMin && lng <= b.lngMax);
}

function computeTags(c) {
  const tags = new Set();
  const txt = placeText(c);
  let domainCount = 0;
  let nonAllSubCount = 0;
  for (const [dId, sList] of Object.entries(SUBS)) {
    let inDom = false;
    for (const sObj of sList) {
      if (matchesSub(c, sObj)) {
        tags.add(dId + "." + sObj.id);
        inDom = true;
        if (!sObj.id.startsWith("all_")) nonAllSubCount++;
      }
    }
    if (inDom) {
      domainCount++;
      for (const rObj of REFINES[dId] || []) {
        if (rObj.cu ? hasCu(c, rObj.cu) : rObj.rx.test(txt)) tags.add("ref:" + dId + "." + rObj.id);
      }
    }
  }
  return { domainCount, nonAllSubCount, tags: Array.from(tags) };
}

let errors = [];
let warnings = [];
if (!fs.existsSync(placesPath)) {
  console.error("ERROR: places file not found:", placesPath);
  finish(1);
}

const raw = JSON.parse(fs.readFileSync(placesPath, "utf8"));
const places = Array.isArray(raw) ? raw : (raw.places || []);
const OPEN_RE = /^\d{1,2}:\d{2}\s*-\s*\d{1,2}:\d{2}$/;

const coordBuckets = new Map();
const outOfBounds = [];
let missingIds = 0;
const domainOrphans = [];
const subOrphans = [];

for (let i = 0; i < places.length; i++) {
  const p = places[i];
  const ctx = `places[${i}] (${p && p.name ? p.name : "unnamed"})`;
  if (!p || typeof p !== "object") { errors.push(`${ctx}: not an object`); continue; }
  if (!p.name || typeof p.name !== "string") errors.push(`${ctx}: missing/invalid name`);
  if (typeof p.lat !== "number" || Number.isNaN(p.lat)) errors.push(`${ctx}: invalid lat`);
  if (typeof p.lng !== "number" || Number.isNaN(p.lng)) errors.push(`${ctx}: invalid lng`);
  if (!p.category || typeof p.category !== "string") errors.push(`${ctx}: missing/invalid category`);
  if (p.rating !== undefined && p.rating !== null && (typeof p.rating !== "number" || p.rating < 0 || p.rating > 5)) {
    errors.push(`${ctx}: invalid rating ${p.rating}`);
  }
  if (p.reviews !== undefined && p.reviews !== null && (typeof p.reviews !== "number" || p.reviews < 0)) {
    errors.push(`${ctx}: invalid reviews ${p.reviews}`);
  }
  if (Array.isArray(p.open_hours)) {
    for (const h of p.open_hours) {
      if (typeof h === "string" && h !== "24h" && !OPEN_RE.test(h.trim())) {
        warnings.push(`${ctx}: non-standard open_hours "${h}"`);
      }
    }
  }
  if (p.days !== undefined && !Array.isArray(p.days)) errors.push(`${ctx}: days must be an array`);

  if (!p.id) { missingIds++; p.id = stableId(p); }

  if (typeof p.lat === "number" && typeof p.lng === "number") {
    if (!inAnyBbox(p.lat, p.lng)) outOfBounds.push({ name: p.name, lat: p.lat, lng: p.lng });
    const k = `${p.lat.toFixed(5)},${p.lng.toFixed(5)}`;
    if (!coordBuckets.has(k)) coordBuckets.set(k, []);
    coordBuckets.get(k).push(p.name);
  }

  const { domainCount, nonAllSubCount, tags } = computeTags(p);
  if (domainCount === 0) domainOrphans.push({ name: p.name, category: p.category });
  if (nonAllSubCount === 0) subOrphans.push({ name: p.name, category: p.category });
  p.tags = tags;
}

const sharedCoords = [];
for (const [k, names] of coordBuckets.entries()) {
  if (names.length > 1) sharedCoords.push({ coord: k, count: names.length, names });
}

const likelyDupes = [];
for (let i = 0; i < places.length; i++) {
  for (let j = i + 1; j < places.length; j++) {
    const a = places[i], b = places[j];
    if (typeof a.lat !== "number" || typeof b.lat !== "number") continue;
    const distKm = haversineKm(a.lat, a.lng, b.lat, b.lng);
    if (distKm < 0.15) {
      const sim = diceSimilarity(a.name, b.name);
      if (sim > 0.85) likelyDupes.push({ a: a.name, b: b.name, distM: Math.round(distKm * 1000), sim: Number(sim.toFixed(2)) });
    }
  }
}

if (fs.existsSync(cloudPath)) {
  try {
    const cf = JSON.parse(fs.readFileSync(cloudPath, "utf8"));
    const arr = Array.isArray(cf) ? cf : (cf.places || []);
    arr.forEach((p, idx) => {
      if (!p.name || typeof p.lat !== "number" || typeof p.lng !== "number" || !p.category) {
        errors.push(`cloud_finds[${idx}]: missing required fields (name, lat, lng, category)`);
      }
    });
  } catch (e) {
    errors.push(`cloud_finds.json parse error: ${e.message}`);
  }
}

let photosDeduped = 0;
if (fs.existsSync(photosPath)) {
  try {
    const pi = JSON.parse(fs.readFileSync(photosPath, "utf8"));
    const target = pi.photos && typeof pi.photos === "object" ? pi.photos : pi;
    for (const [k, val] of Object.entries(target)) {
      if (Array.isArray(val)) {
        const uniq = Array.from(new Set(val));
        if (uniq.length !== val.length) {
          photosDeduped += (val.length - uniq.length);
          target[k] = uniq;
        }
      }
    }
    if (writeMode && photosDeduped > 0) fs.writeFileSync(photosPath, JSON.stringify(pi, null, 2) + "\n", "utf8");
  } catch (e) {
    warnings.push(`photos_index.json check skipped: ${e.message}`);
  }
}

if (writeMode && errors.length === 0) {
  fs.writeFileSync(placesPath, JSON.stringify(raw, null, 2) + "\n", "utf8");
}

console.log("=== Near Me Build Validator Report ===");
console.log(`Total places: ${places.length}`);
console.log(`Missing IDs backfilled: ${missingIds}`);
console.log(`Domain orphans: ${domainOrphans.length}`);
console.log(`Sub-category orphans: ${subOrphans.length}`);
console.log(`Shared-coordinate clusters: ${sharedCoords.length} (${sharedCoords.reduce((s, c) => s + c.count, 0)} places)`);
console.log(`Out-of-bbox places: ${outOfBounds.length}`);
console.log(`Likely duplicates (>0.85 sim & <150m): ${likelyDupes.length}`);
console.log(`Photos duplicates removed: ${photosDeduped}`);
console.log(`Warnings: ${warnings.length} | Errors: ${errors.length}`);

if (sharedCoords.length) console.log("Shared coords:", JSON.stringify(sharedCoords));
if (domainOrphans.length) console.log("Domain orphans:", JSON.stringify(domainOrphans));
if (subOrphans.length) console.log("Sub orphans:", JSON.stringify(subOrphans));
if (errors.length) {
  console.error("SCHEMA ERRORS:", errors.join("\n"));
  finish(1);
}
if (domainOrphans.length > 0 || subOrphans.length > 0) {
  console.error("FAIL: new taxonomy orphans detected.");
  finish(1);
}
console.log("VALIDATION: PASS" + (strictMode ? "" : " (report mode)"));

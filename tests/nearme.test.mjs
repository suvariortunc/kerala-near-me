// P10 Unit Tests (Node 18+ built-in runner: `node --test tests/nearme.test.mjs`)
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

const PLACES_FILE = process.env.PLACES_FILE || "places.json";
const HTML_FILE = process.env.HTML_FILE || "index.html";

function loadAppContext() {
  const html = fs.readFileSync(HTML_FILE, "utf8");
  const m = html.match(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/);
  assert.ok(m, "index.html must contain a <script> block");
  const js = m[1];
  assert.equal(/[\u2018\u2019\u201C\u201D]/.test(js), false, "No smart quotes allowed in <script>");

  const storage = new Map();
  const mockStorage = {
    getItem: (k) => (storage.has(k) ? storage.get(k) : null),
    setItem: (k, v) => storage.set(k, String(v)),
    removeItem: (k) => storage.delete(k)
  };
  const noopEl = () => ({
    innerHTML: "", textContent: "", value: "", style: {},
    classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
    addEventListener() {}, querySelector: () => null, querySelectorAll: () => [],
    setAttribute() {}, focus() {}, remove() {}
  });
  const ctx = {
    console, Math, Date, JSON, Set, Map, RegExp, Object, Array, String, Number, Boolean, Error, Promise, URL,
    setTimeout: () => 0, clearTimeout: () => {}, setInterval: () => 0, clearInterval: () => {},
    localStorage: mockStorage, sessionStorage: mockStorage,
    navigator: { geolocation: null, onLine: false, clipboard: { writeText: async () => {} } },
    location: { search: "", href: "https://suvariortunc.github.io/kerala-near-me/", pathname: "/kerala-near-me/", replace() {} },
    document: {
      getElementById: noopEl, querySelector: () => null, querySelectorAll: () => [],
      createElement: noopEl, body: noopEl(), head: noopEl(), addEventListener() {}, activeElement: null
    },
    window: { addEventListener() {}, open() {}, matchMedia: () => ({ matches: false }) },
    fetch: async () => ({ ok: false, json: async () => ({}), text: async () => "" })
  };
  vm.createContext(ctx);
  vm.runInContext(
    js + "\n;globalThis.__exp = { UI_VER, pid, pkey, openState, rank, matchesSub, matchesFilter, calcSunsetIst, parseMapsCoords, migrateFb, indexPlaces, I18N, DOMAINS, SUBS };",
    ctx
  );
  return { ctx, exp: ctx.__exp, storage };
}

test("openState handles overnight hours across midnight", () => {
  const { exp } = loadAppContext();
  const place = { open_hours: ["18:00-02:00"], closed_days: [] };
  assert.equal(exp.openState(place, 5, 23 * 60 + 30).st, "open");
  assert.equal(exp.openState(place, 6, 60).st, "open");
  assert.equal(exp.openState(place, 6, 180).st, "closed");
});

test("rank() never scores null rating above real 4.4 place & Top rated puts nulls last", () => {
  const { ctx, exp } = loadAppContext();
  const sample = [
    { name: "Unrated Spot", lat: 8.7380, lng: 76.7035, category: "dinner", rating: null, days: [], finds: [], open_hours: ["00:00-23:59"] },
    { name: "Rated 4.4 Spot", lat: 8.7380, lng: 76.7035, category: "dinner", rating: 4.4, reviews: 50, days: [], finds: [], open_hours: ["00:00-23:59"] }
  ];
  vm.runInContext("here={lat:8.7379,lng:76.7035}; indexPlaces({places:" + JSON.stringify(sample) + "}); dom='all'; sortMode='priority';", ctx);
  const priList = exp.rank().list;
  assert.equal(priList[0].c.name, "Rated 4.4 Spot");

  vm.runInContext("sortMode='top';", ctx);
  const topList = exp.rank().list;
  assert.equal(topList[0].c.name, "Rated 4.4 Spot");
  assert.equal(topList[1].c.name, "Unrated Spot");
});

test("matchesFilter uses build-time c.tags first and falls back to regex", () => {
  const { exp } = loadAppContext();
  const tagged = { name: "Mystery Place", category: "dinner", tags: ["eat.local", "ref:eat.seafood"] };
  assert.equal(exp.matchesFilter(tagged, "eat", "local", "seafood", ""), true);
  assert.equal(exp.matchesFilter(tagged, "eat", "dinner", "", ""), false);
  const untagged = { name: "Baker & Mill", category: "breakfast", finds: ["coffee"] };
  assert.equal(exp.matchesFilter(untagged, "eat", "breakfast", "coffee", ""), true);
});

test("I18N EN and TR dictionaries have 100% key parity", () => {
  const { exp } = loadAppContext();
  assert.deepEqual(Object.keys(exp.I18N.en).sort(), Object.keys(exp.I18N.tr).sort());
});

test("parseMapsCoords extracts coordinates from @lat,lng and q=lat,lng URLs", () => {
  const { exp } = loadAppContext();
  const a = exp.parseMapsCoords("https://www.google.com/maps/place/Varkala/@8.7379,76.7035,17z"); assert.equal(a.lat, 8.7379); assert.equal(a.lng, 76.7035);
  const b = exp.parseMapsCoords("https://maps.google.com/?q=9.6012,76.3018"); assert.equal(b.lat, 9.6012); assert.equal(b.lng, 76.3018);
});

test("migrateFb preserves legacy pkey(name) verdicts and writes backup", () => {
  const { ctx, exp, storage } = loadAppContext();
  const place = { name: "Baker & Mill", lat: 8.7379, lng: 76.7035, category: "breakfast" };
  const oldKey = exp.pkey(place.name);
  const newId = exp.pid(place);
  storage.set("nearme_fb", JSON.stringify({ [oldKey]: { verdict: "liked", note: "Great espresso" } }));
  vm.runInContext("fb=JSON.parse(localStorage.getItem('nearme_fb')); migrateFb([" + JSON.stringify(place) + "]);", ctx);
  assert.ok(storage.has("nearme_fb_v3_backup"), "Backup must be created before migration");
  const migrated = JSON.parse(storage.get("nearme_fb"));
  assert.equal(migrated[newId].verdict, "liked");
  assert.equal(migrated[newId].note, "Great espresso");
});

test("Varkala smoke check at a fixed clock (14:15 IST) returns at least 25% of places within 60 km", () => {
  const { ctx, exp } = loadAppContext();
  const data = JSON.parse(fs.readFileSync(PLACES_FILE, "utf8"));
  const V = { lat: 8.7379, lng: 76.7035 };
  const km = (a, b) => { const R = 6371, t = (x) => x * Math.PI / 180, dl = t(b.lat - a.lat), dg = t(b.lng - a.lng);
    const s = Math.sin(dl / 2) ** 2 + Math.cos(t(a.lat)) * Math.cos(t(b.lat)) * Math.sin(dg / 2) ** 2; return 2 * R * Math.asin(Math.sqrt(s)); };
  const nearby = data.places.filter((p) => typeof p.lat === "number" && km(V, p) <= 60).length;
  const min = Math.max(10, Math.floor(nearby * 0.25));
  // Fixed clock (LESSONS #33): the result must not depend on when the test runs.
  vm.runInContext("here={lat:8.7379,lng:76.7035,acc:10,t:Date.now()}; indexPlaces(" + JSON.stringify(data) + "); at=14*60+15; dom='all'; sub=null; crav=null; selList=null; sortMode='priority';", ctx);
  const res = exp.rank().list;
  assert.ok(res.length >= min, `Expected >= ${min} Varkala places at 14:15 IST (25% of ${nearby} within 60 km), got ${res.length}`);
});

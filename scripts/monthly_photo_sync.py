#!/usr/bin/env python3
"""Monthly Free-Tier Photo Optimizer & Sync Runner for GitHub Actions.

Runs inside `suvariortunc/kerala-near-me` (even when your Mac is off):
- Reads `places.json` in the repo root.
- Also reads the other towns in CITY_FILES (empty: Chiang Mai paused by the user, 30 Dec 2026).
- Ranks the places by priority (food/drink, rating, reviews, plan days, saved finds).
- Downloads up to 800 free Place Photos/month
  with a hard monthly quota guard in `data/api_quota.json` (official free cap = 1,000/mo).
- Fetches one photo for every place first, then a second, and so on (28 Dec 2026).
- Uses only the checked Place IDs in `data/place_ids.json`; a place without one is skipped, never guessed.
- Downloads JPEGs to `photos/<slug>/` and updates `photos_index.json`.
"""

from __future__ import annotations

import argparse
import hashlib
import datetime as dt
import json
import os
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path
from zoneinfo import ZoneInfo

ROOT = Path(__file__).resolve().parent.parent
PLACES_FILE = ROOT / "places.json"
CITY_FILES: list[str] = []  # Chiang Mai paused by the user, 30 Dec 2026: Varkala first; put "places_chiang_mai.json" back when they say so (each place there carries its own Google id "g")
QUOTA_FILE = ROOT / "data" / "api_quota.json"
PHOTOS_DIR = ROOT / "photos"
INDEX_FILE = ROOT / "photos_index.json"

IDS_FILE = ROOT / "data" / "place_ids.json"

FOOD_CATS = {"breakfast", "lunch", "dinner", "cafe", "snack", "bar", "restaurant", "bakery"}
SAFE_CAPS = {"gplaces": 950, "gplaces_photos": 800}  # + 150 for tools/place_photos.py on the Mac = 950 of the free 1,000


PACE_S = 2.5  # at most 24 requests a minute
MAX_MIN = 90  # the rest is done the next day
_last = [0.0]


class DailyCap(Exception):
    pass


def google(req, timeout: int = 45) -> bytes:
    """One Google request, never faster than PACE_S. "Too many" waits and tries again; a daily cap ends the run."""
    for attempt in range(6):
        time.sleep(max(0.0, PACE_S - (time.time() - _last[0])))
        _last[0] = time.time()
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                return resp.read()
        except urllib.error.HTTPError as e:
            msg = " ".join(e.read().decode("utf-8", "replace").split())
            if e.code != 429:
                raise
            limit = re.search(r'"quota_limit": "([^"]+)"', msg), re.search(r'"quota_limit_value": "([^"]+)"', msg)
            what = " = ".join(m.group(1) for m in limit if m) or msg[:200]
            if "perday" in msg.lower() or "per day" in msg.lower():
                raise DailyCap(what)
            print(f"  [wait] Google: too many requests ({what})", file=sys.stderr, flush=True)
            time.sleep(PACE_S and 21 * (attempt + 1))
    raise RuntimeError("still too many requests after 6 tries")


def slugify(text: str) -> str:
    return re.sub(r"[^a-z0-9]+", "-", text.lower()).strip("-") or "place"


def month_key() -> str:
    # Google's free month starts on the 1st at midnight Pacific (13:30 in India), 8 hours after UTC. In UTC the job would
    # spend the new month's pictures while Google still counts them in the old month (29 Dec 2026).
    return dt.datetime.now(ZoneInfo("America/Los_Angeles")).strftime("%Y-%m")


def load_quota() -> dict:
    m = month_key()
    if QUOTA_FILE.exists():
        data = json.loads(QUOTA_FILE.read_text(encoding="utf-8"))
        if data.get("month") == m:
            data.setdefault("used", {})
            for k in SAFE_CAPS:
                data["used"].setdefault(k, 0)
            return data
    return {"month": m, "used": {k: 0 for k in SAFE_CAPS}}


def save_quota(q: dict) -> None:
    QUOTA_FILE.parent.mkdir(parents=True, exist_ok=True)
    QUOTA_FILE.write_text(json.dumps(q, indent=2) + "\n", encoding="utf-8")


def rem(q: dict, key: str) -> int:
    return max(0, SAFE_CAPS[key] - int(q["used"].get(key, 0)))


def consume(q: dict, key: str, n: int = 1) -> None:
    q["used"][key] = int(q["used"].get(key, 0)) + n
    save_quota(q)


def on_disk(slug: str) -> list[str]:
    """Photos really there. Google renames a photo in every answer, so names can't tell what we already have."""
    return sorted(f.name for f in (PHOTOS_DIR / slug).glob("photo_*.jpg"))


def score_places(places: list[dict]) -> list[dict]:
    out = []
    for p in places:
        name = (p.get("name") or "").strip()
        if not name:
            continue
        slug = slugify(name)
        cat = str(p.get("category") or "other").lower()
        days = p.get("days") or []
        finds = p.get("finds") or []
        rating = float(p["rating"]) if p.get("rating") is not None else 0.0
        reviews = int(p.get("reviews") or 0)

        score = 0
        if days:
            score += 30
        if len(days) >= 2:
            score += 10
        if finds:
            score += 15
        if cat in FOOD_CATS:
            score += 20
        elif cat in {"wellness", "sightseeing", "culture", "yoga", "surf"}:
            score += 10
        else:
            score += 5
        if rating >= 4.6:
            score += 10
        elif rating >= 4.3:
            score += 5
        if reviews >= 500:
            score += 8
        elif reviews >= 100:
            score += 4

        already = len(on_disk(slug))
        mf = PHOTOS_DIR / slug / "meta.json"
        done = mf.exists() and json.loads(mf.read_text(encoding="utf-8")).get("no_more", False)

        out.append(
            {
                "slug": slug,
                "name": name,
                "category": cat,
                "rating": rating or None,
                "reviews": reviews,
                "priority_score": score,
                "already": already,
                "done": done,
            }
        )
    out.sort(key=lambda x: (-x["priority_score"], -(x["rating"] or 0.0), -x["reviews"], x["name"]))
    return out


def allocate(candidates: list[dict], budget: int, max_places: int, per_place: int = 3) -> list[dict]:
    """One photo for every place, best places first; then a second for every place, up to per_place."""
    plan = [{**c, "target": c["already"], "to_fetch": 0} for c in candidates[:max_places]]
    for level in range(1, per_place + 1):
        for x in plan:
            if budget > 0 and x["target"] < level and not x["done"]:
                x["target"] += 1
                x["to_fetch"] += 1
                budget -= 1
    return plan


def make_thumb(d: Path, first: str) -> bool:
    """Small copy for the list (a few KB instead of ~180), so the page stays light on mobile data."""
    t = d / "thumb.jpg"
    if t.exists():
        return True
    try:
        from PIL import Image, ImageOps

        im = ImageOps.fit(Image.open(d / first).convert("RGB"), (168, 168))
        im.save(t, "JPEG", quality=78, optimize=True)
        return True
    except Exception as e:
        print(f"  [warn] no thumbnail for {d.name}: {e}", file=sys.stderr)
        return False


def rebuild_index() -> None:
    idx, thumbs = {}, []
    for d in sorted(PHOTOS_DIR.glob("*")) if PHOTOS_DIR.exists() else []:
        files = on_disk(d.name)
        if files:
            idx[d.name] = [f"photos/{d.name}/{f}" for f in files]
            if make_thumb(d, files[0]):
                thumbs.append(d.name)
    INDEX_FILE.write_text(
        json.dumps({"updated_at": dt.datetime.now(dt.timezone.utc).isoformat(timespec="seconds"), "photos": idx, "thumbs": thumbs}, separators=(",", ":")) + "\n",
        encoding="utf-8",
    )


def merge_cloud_finds(raw: dict) -> int:
    """Optionally fetch cloud_finds.json (e.g. from Google Drive) and merge into places.json."""
    url = os.environ.get("CLOUD_FINDS_URL", "").strip()
    if not url:
        return 0
    m = re.search(r"/file/d/([a-zA-Z0-9_-]+)", url)
    if m:
        url = f"https://drive.google.com/uc?export=download&id={m.group(1)}"
    try:
        req = urllib.request.Request(url, headers={"User-Agent": "kerala-near-me-sync/1.0"})
        with urllib.request.urlopen(req, timeout=30) as resp:
            data = json.loads(resp.read().decode("utf-8"))
    except Exception as e:
        print(f"[warn] Could not fetch CLOUD_FINDS_URL: {e}", file=sys.stderr)
        return 0

    incoming = data.get("places") if isinstance(data, dict) else (data if isinstance(data, list) else [])
    if not incoming:
        return 0

    places = raw.setdefault("places", [])
    by_slug = {slugify(p.get("name") or ""): i for i, p in enumerate(places)}
    added_or_updated = 0
    for item in incoming:
        if not isinstance(item, dict) or not item.get("name") or item.get("lat") is None or item.get("lng") is None:
            continue
        slug = slugify(item["name"])
        clean = {
            "name": str(item["name"]).strip(),
            "category": str(item.get("category") or "other").lower(),
            "lat": round(float(item["lat"]), 6),
            "lng": round(float(item["lng"]), 6),
            "open_hours": item.get("open_hours") or [],
            "closed_days": item.get("closed_days") or [],
            "rating": item.get("rating"),
            "days": item.get("days") or [],
            "finds": item.get("finds") or ["Cloud finds"],
        }
        if item.get("reviews"):
            clean["reviews"] = int(item["reviews"])
        if slug in by_slug:
            existing = places[by_slug[slug]]
            existing.update({k: v for k, v in clean.items() if v not in (None, [], "")})
        else:
            places.append(clean)
            by_slug[slug] = len(places) - 1
        added_or_updated += 1

    if added_or_updated:
        places.sort(key=lambda c: c.get("name", ""))
        PLACES_FILE.write_text(json.dumps(raw, ensure_ascii=False, separators=(",", ":")), encoding="utf-8")
        print(f"Merged {added_or_updated} cloud find(s) from Google Drive into places.json.")
    return added_or_updated


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--budget", type=int, default=950)
    ap.add_argument("--max-places", type=int, default=1500)
    ap.add_argument("--daily-limit", type=int, default=0, help="Max photos to download in this run (0 = full remaining monthly budget)")
    ap.add_argument("--dry-run", action="store_true")
    args = ap.parse_args()

    raw = json.loads(PLACES_FILE.read_text(encoding="utf-8"))
    if not args.dry_run:
        merge_cloud_finds(raw)
    q = load_quota()
    eff_budget = min(args.budget, rem(q, "gplaces_photos"))
    if args.daily_limit > 0:
        eff_budget = min(eff_budget, args.daily_limit)
    ids = json.loads(IDS_FILE.read_text(encoding="utf-8")) if IDS_FILE.exists() else {}
    places = list(raw.get("places") or [])
    known = {slugify(p.get("name") or "") for p in places}
    for f in CITY_FILES:
        extra = json.loads((ROOT / f).read_text(encoding="utf-8")).get("places") or [] if (ROOT / f).exists() else []
        for p in extra:
            s = slugify(p.get("name") or "")
            if p.get("g") and s not in known:  # two towns with a place of the same name: the first town keeps the folder
                known.add(s)
                ids[s] = p["g"]
                places.append(p)
    # user, 29 Dec 2026: nothing new for places before Varkala (Marari, Alappuzha: a finished trip); their pictures stay
    cands = score_places([p for p in places if float(p.get("lat") or 0) < 8.9 or p.get("g") and CITY_FILES and p not in (raw.get("places") or [])])
    noid = [x["name"] for x in cands if x["slug"] not in ids]
    print(f"{len(noid)} place(s) without a checked Google id are skipped.")
    plan = allocate([x for x in cands if x["slug"] in ids], budget=eff_budget, max_places=args.max_places)
    pending = [x for x in plan if x["to_fetch"] > 0]
    print(f"Cloud Photo Sync ({q['month']}): {len(plan)} places planned, {sum(x['to_fetch'] for x in pending)} photos to fetch (run budget={eff_budget}, monthly left={rem(q, 'gplaces_photos')}/800).")

    api_key = os.environ.get("GOOGLE_PLACES_API_KEY", "").strip()
    if args.dry_run or not api_key:
        if not api_key and not args.dry_run:
            print("GOOGLE_PLACES_API_KEY secret is not set yet; skipping downloads cleanly.")
        if not INDEX_FILE.exists():
            rebuild_index()
        for x in pending[:8]:
            print(f"  {x['name']} (score={x['priority_score']}) -> {x['to_fetch']} photo(s)")
        return 0

    downloaded, began = 0, time.time()
    for x in pending:
        if rem(q, "gplaces") < 1 or rem(q, "gplaces_photos") < 1 or (args.daily_limit > 0 and downloaded >= args.daily_limit):
            print("[quota-stop] Daily/monthly free cap reached; stopping safely.")
            break
        if time.time() - began > MAX_MIN * 60:
            print(f"[time-stop] {MAX_MIN} minutes; the rest continues in the next run.")
            break
        try:
            pid = ids[x["slug"]]
            req = urllib.request.Request(
                f"https://places.googleapis.com/v1/places/{urllib.parse.quote(pid)}",
                headers={"X-Goog-Api-Key": api_key, "X-Goog-FieldMask": "id,photos"},
            )
            details = json.loads(google(req).decode("utf-8"))
            consume(q, "gplaces", 1)

            pdir = PHOTOS_DIR / x["slug"]
            pdir.mkdir(parents=True, exist_ok=True)
            mf = pdir / "meta.json"
            meta = json.loads(mf.read_text(encoding="utf-8")) if mf.exists() else {"slug": x["slug"], "name": x["name"], "place_id": pid, "files": []}
            have = {hashlib.sha1((pdir / f).read_bytes()).hexdigest() for f in on_disk(x["slug"])}
            n = len(have)
            photos = details.get("photos") or []
            start = max(n, int(meta.get("tried") or 0))  # a repeated picture is not asked for again
            for po in photos[start : start + x["to_fetch"]]:
                start += 1
                meta["tried"] = start
                if rem(q, "gplaces_photos") < 1:
                    break
                url = f"https://places.googleapis.com/v1/{po['name']}/media?maxWidthPx=800&key={urllib.parse.quote(api_key)}"
                consume(q, "gplaces_photos", 1)  # counted before the call: a failed one may be charged too
                downloaded += 1
                body = google(url)
                h = hashlib.sha1(body).hexdigest()
                if h in have:
                    continue
                have.add(h)
                n += 1
                (pdir / f"photo_{n:02d}.jpg").write_bytes(body)
            meta["no_more"] = start >= len(photos)
            meta["files"] = [{"file": f} for f in on_disk(x["slug"])]
            meta["updated_at"] = dt.datetime.now(dt.timezone.utc).isoformat(timespec="seconds")
            mf.write_text(json.dumps(meta, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
        except DailyCap as e:
            print(f"[daily-cap] Google's daily limit is used up ({e}); the rest continues in the next run.")
            break
        except Exception as e:
            print(f"  [warn] {x['name']}: {e}", file=sys.stderr)

    rebuild_index()
    print(f"Done. Downloaded {downloaded} photo(s). Remaining free photo quota: {rem(q, 'gplaces_photos')}/800.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

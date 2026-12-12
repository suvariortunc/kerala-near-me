#!/usr/bin/env python3
"""Monthly Free-Tier Photo Optimizer & Sync Runner for GitHub Actions.

Runs inside `suvariortunc/kerala-near-me` (even when your Mac is off):
- Reads `places.json` in the repo root.
- Ranks up to 300 places by priority (food/drink, rating, reviews, plan days, saved finds).
- Allocates up to 950 free Place Photos/month (Tier 1: 5, Tier 2: 3-4, Tier 3: 2)
  with a hard monthly quota guard in `data/api_quota.json` (official free cap = 1,000/mo).
- Resolves missing Place IDs via `places:searchText` IDs-only field mask (unlimited free SKU).
- Downloads JPEGs to `photos/<slug>/` and updates `photos_index.json`.
"""

from __future__ import annotations

import argparse
import datetime as dt
import json
import os
import re
import sys
import urllib.parse
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
PLACES_FILE = ROOT / "places.json"
QUOTA_FILE = ROOT / "data" / "api_quota.json"
PHOTOS_DIR = ROOT / "photos"
INDEX_FILE = ROOT / "photos_index.json"

FOOD_CATS = {"breakfast", "lunch", "dinner", "cafe", "snack", "bar", "restaurant", "bakery"}
SAFE_CAPS = {"gplaces": 950, "gplaces_photos": 950}


def slugify(text: str) -> str:
    return re.sub(r"[^a-z0-9]+", "-", text.lower()).strip("-") or "place"


def month_key() -> str:
    return dt.datetime.now(dt.timezone.utc).strftime("%Y-%m")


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

        meta_file = PHOTOS_DIR / slug / "meta.json"
        already = 0
        if meta_file.exists():
            try:
                already = len(json.loads(meta_file.read_text(encoding="utf-8")).get("files") or [])
            except Exception:
                already = 0

        out.append(
            {
                "slug": slug,
                "name": name,
                "category": cat,
                "rating": rating or None,
                "reviews": reviews,
                "priority_score": score,
                "already": already,
            }
        )
    out.sort(key=lambda x: (-x["priority_score"], -(x["rating"] or 0.0), -x["reviews"], x["name"]))
    return out


def allocate(candidates: list[dict], budget: int, max_places: int) -> list[dict]:
    pool = candidates[:max_places]
    n = len(pool)
    if not n:
        return []
    t1 = min(70, max(1, round(n * 0.25)))
    t2 = min(t1 + 150, max(t1, round(n * 0.75)))
    plan = []
    for i, c in enumerate(pool):
        tier, target = (1, 5) if i < t1 else ((2, 3) if i < t2 else (3, 2))
        plan.append({**c, "tier": tier, "target": target, "to_fetch": max(0, target - c["already"])})
    total = sum(x["to_fetch"] for x in plan)
    if total > budget:
        for x in reversed(plan):
            while total > budget and x["to_fetch"] > 1:
                x["to_fetch"] -= 1
                x["target"] = x["already"] + x["to_fetch"]
                total -= 1
        for x in reversed(plan):
            if total <= budget:
                break
            total -= x["to_fetch"]
            x["to_fetch"] = 0
            x["target"] = x["already"]
    elif total < budget:
        for x in plan:
            while total < budget and x["target"] < 5:
                x["target"] += 1
                x["to_fetch"] += 1
                total += 1
    return plan


def resolve_place_id(name: str, trip: str, api_key: str) -> str:
    req = urllib.request.Request(
        "https://places.googleapis.com/v1/places:searchText",
        data=json.dumps({"textQuery": f"{name}, {trip}", "maxResultCount": 1}).encode("utf-8"),
        method="POST",
        headers={
            "Content-Type": "application/json",
            "X-Goog-Api-Key": api_key,
            "X-Goog-FieldMask": "places.id",
        },
    )
    with urllib.request.urlopen(req, timeout=30) as resp:
        places = json.loads(resp.read().decode("utf-8")).get("places") or []
    return str(places[0].get("id") or "") if places else ""


def rebuild_index() -> None:
    idx = {}
    if PHOTOS_DIR.exists():
        for mf in sorted(PHOTOS_DIR.glob("*/meta.json")):
            try:
                m = json.loads(mf.read_text(encoding="utf-8"))
                files = [f"photos/{m['slug']}/{f['file']}" for f in (m.get("files") or []) if f.get("file")]
                if files:
                    idx[m["slug"]] = files
            except Exception:
                continue
    INDEX_FILE.write_text(
        json.dumps({"updated_at": dt.datetime.now(dt.timezone.utc).isoformat(timespec="seconds"), "photos": idx}, separators=(",", ":")) + "\n",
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
    ap.add_argument("--max-places", type=int, default=300)
    ap.add_argument("--daily-limit", type=int, default=0, help="Max photos to download in this run (0 = full remaining monthly budget)")
    ap.add_argument("--dry-run", action="store_true")
    args = ap.parse_args()

    raw = json.loads(PLACES_FILE.read_text(encoding="utf-8"))
    if not args.dry_run:
        merge_cloud_finds(raw)
    trip = raw.get("trip") or "Kerala"
    q = load_quota()
    eff_budget = min(args.budget, rem(q, "gplaces_photos"))
    if args.daily_limit > 0:
        eff_budget = min(eff_budget, args.daily_limit)
    plan = allocate(score_places(raw.get("places") or []), budget=eff_budget, max_places=args.max_places)
    pending = [x for x in plan if x["to_fetch"] > 0]
    print(f"Cloud Photo Sync ({q['month']}): {len(plan)} places planned, {sum(x['to_fetch'] for x in pending)} photos to fetch (run budget={eff_budget}, monthly left={rem(q, 'gplaces_photos')}/950).")

    api_key = os.environ.get("GOOGLE_PLACES_API_KEY", "").strip()
    if args.dry_run or not api_key:
        if not api_key and not args.dry_run:
            print("GOOGLE_PLACES_API_KEY secret is not set yet; skipping downloads cleanly.")
        if not INDEX_FILE.exists():
            rebuild_index()
        for x in pending[:8]:
            print(f"  [T{x['tier']}] {x['name']} (score={x['priority_score']}) -> {x['to_fetch']} photo(s)")
        return 0

    downloaded = 0
    for x in pending:
        if rem(q, "gplaces") < 1 or rem(q, "gplaces_photos") < 1 or (args.daily_limit > 0 and downloaded >= args.daily_limit):
            print("[quota-stop] Daily/monthly free cap reached; stopping safely.")
            break
        try:
            pid = resolve_place_id(x["name"], trip, api_key)
            if not pid:
                continue
            req = urllib.request.Request(
                f"https://places.googleapis.com/v1/places/{urllib.parse.quote(pid)}",
                headers={"X-Goog-Api-Key": api_key, "X-Goog-FieldMask": "id,photos"},
            )
            with urllib.request.urlopen(req, timeout=30) as resp:
                details = json.loads(resp.read().decode("utf-8"))
            consume(q, "gplaces", 1)

            pdir = PHOTOS_DIR / x["slug"]
            pdir.mkdir(parents=True, exist_ok=True)
            mf = pdir / "meta.json"
            meta = json.loads(mf.read_text(encoding="utf-8")) if mf.exists() else {"slug": x["slug"], "name": x["name"], "place_id": pid, "files": []}
            have = {f.get("photo_name") for f in meta.get("files") or []}

            for idx, po in enumerate((details.get("photos") or [])[: x["target"]], 1):
                if rem(q, "gplaces_photos") < 1:
                    break
                pname = po.get("name") or ""
                if not pname or pname in have:
                    continue
                url = f"https://places.googleapis.com/v1/{pname}/media?maxWidthPx=800&key={urllib.parse.quote(api_key)}"
                out_jpg = pdir / f"photo_{idx:02d}.jpg"
                with urllib.request.urlopen(url, timeout=45) as resp:
                    out_jpg.write_bytes(resp.read())
                consume(q, "gplaces_photos", 1)
                meta.setdefault("files", []).append({"file": out_jpg.name, "photo_name": pname})
                have.add(pname)
                downloaded += 1
            meta["updated_at"] = dt.datetime.now(dt.timezone.utc).isoformat(timespec="seconds")
            mf.write_text(json.dumps(meta, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
        except Exception as e:
            print(f"  [warn] {x['name']}: {e}", file=sys.stderr)

    rebuild_index()
    print(f"Done. Downloaded {downloaded} photo(s). Remaining free photo quota: {rem(q, 'gplaces_photos')}/950.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

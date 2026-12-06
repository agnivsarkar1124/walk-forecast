#!/usr/bin/env python3
"""Download walkways and buildings for UT, West Campus and nearby neighborhoods.
Usage: python3 update_campus_data.py   (writes campus_graph.json and buildings.json)
Data (c) OpenStreetMap contributors, ODbL."""
import json, math, sys, time, urllib.error, urllib.parse, urllib.request

BBOX = (30.2730, -97.7580, 30.3080, -97.7150)  # south, west, north, east; edit to widen
QUERY = f"""[out:json][timeout:90];
way["highway"~"^(footway|path|pedestrian|steps|corridor|living_street|service|residential|unclassified|tertiary|secondary|cycleway|track)$"]({",".join(map(str, BBOX))});
(._;>;);
out body;"""
ALWAYS = {"footway", "path", "pedestrian", "steps", "living_street"}

def walkable(tags):
    kind, foot = tags.get("highway"), tags.get("foot")
    if foot in ("no", "private"):
        return False
    if foot in ("yes", "designated", "permissive"):
        return True
    if tags.get("access") in ("no", "private"):
        return False
    if kind in ALWAYS:
        return True
    # Indoor corridors and bike paths need an explicit foot tag (handled above).
    if kind in ("corridor", "cycleway"):
        return False
    # A separately mapped sidewalk is already its own footway.
    if tags.get("sidewalk") in ("separate", "no", "none") and kind in ("secondary", "tertiary"):
        return False
    return True

def meters(a, b):
    lat1, lon1, lat2, lon2 = map(math.radians, (*a, *b))
    h = math.sin((lat2 - lat1) / 2) ** 2 + math.cos(lat1) * math.cos(lat2) * math.sin((lon2 - lon1) / 2) ** 2
    return 2 * 6371000 * math.asin(math.sqrt(h))

def build(osm):
    coords = {e["id"]: (e["lat"], e["lon"]) for e in osm["elements"] if e["type"] == "node"}
    edges, adj = [], {}
    for way in osm["elements"]:
        tags = way.get("tags", {})
        if way["type"] != "way" or not walkable(tags):
            continue
        for a, b in zip(way["nodes"], way["nodes"][1:]):
            if a not in coords or b not in coords:
                continue
            edges.append({"a": a, "b": b, "m": round(meters(coords[a], coords[b]), 2),
                          "kind": tags["highway"], "covered": tags.get("covered") == "yes" or tags.get("tunnel") not in (None, "no"),
                          "surface": tags.get("surface")})
            adj.setdefault(a, set()).add(b)
            adj.setdefault(b, set()).add(a)
    # Keep the largest connected network so every kept point can reach every other.
    seen, parts = set(), []
    for start in adj:
        if start in seen:
            continue
        part, stack = {start}, [start]
        while stack:
            for n in adj[stack.pop()]:
                if n not in part:
                    part.add(n)
                    stack.append(n)
        seen |= part
        parts.append(part)
    if not parts:
        sys.exit("No walkable ways found.")
    main = max(parts, key=len)
    kept = [e for e in edges if e["a"] in main]
    print(f"{len(main)} nodes, {len(kept)} edges, {sum(e['m'] for e in kept) / 1000:.1f} km; "
          f"dropped {len(parts) - 1} disconnected pieces ({len(adj) - len(main)} nodes)")
    return {"attribution": "(c) OpenStreetMap contributors, ODbL",
            "nodes": {str(n): coords[n] for n in main}, "edges": kept}

def fetch(query):
    req = urllib.request.Request("https://overpass-api.de/api/interpreter",
                                 data=urllib.parse.urlencode({"data": query}).encode(),
                                 headers={"User-Agent": "walk-forecast-graph-builder"})
    for attempt in range(5):
        try:
            with urllib.request.urlopen(req, timeout=200) as res:
                data = json.load(res)
            if "remark" in data:  # the server reports timeouts here, with partial data
                raise urllib.error.URLError(data["remark"])
            return data
        except (urllib.error.URLError, TimeoutError) as err:
            if attempt == 4:
                raise
            print(f"{err}; retrying in 45s")
            time.sleep(45)

def number(v):
    try:
        return float(str(v).split()[0].split(";")[0].rstrip("m'"))
    except (ValueError, IndexError):
        return None

def slim_buildings(raw):
    out = []
    for e in raw["elements"]:
        t = e.get("tags", {})
        rings = [e.get("geometry")] if e["type"] == "way" else [m.get("geometry") for m in e.get("members", []) if m.get("role") == "outer"]
        h = number(t.get("height"))
        if h is None and number(t.get("building:levels")) is not None:
            h = number(t["building:levels"]) * 3.5
        for r in rings:
            if r and len(r) >= 4:
                out.append([8 if h is None else h, [[round(q["lat"], 6), round(q["lon"], 6)] for q in r]])
    return out

def save(name, value):
    with open(name, "w") as f:
        json.dump(value, f, separators=(",", ":"))

if __name__ == "__main__":
    print("Downloading walkways...")
    graph = build(fetch(QUERY.replace("timeout:90", "timeout:180")))
    print("Downloading buildings...")
    # Slightly larger than the walkway area so edge streets still get shadows.
    s, w, n, e = BBOX
    box = f"{s - .003},{w - .004},{n + .003},{e + .004}"
    raw = fetch(f'[out:json][timeout:180];(way["building"]({box});relation["building"]({box});'
                f'way["building:part"]({box});relation["building:part"]({box}););out body geom;')
    buildings = slim_buildings(raw)
    save("campus_graph.json", graph)
    save("buildings.json", buildings)
    print(f"Saved campus_graph.json and buildings.json ({len(buildings)} building shapes)")

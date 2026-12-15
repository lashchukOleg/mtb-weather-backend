#!/usr/bin/env python3
"""Extract MTB trails from OpenStreetMap extracts (.osm.pbf from download.geofabrik.de).

Selects the same things the Overpass query in trailSearch.js selects:
  - relations route=mtb (with the geometry of their member ways)
  - ways with mtb:scale, mtb:scale:imba or mtb=yes|designated
  - paths/tracks/bridleways with bicycle=yes|designated|permissive
  - unpaved cycleways

Output: NDJSON, one element per line, in the same shape as Overpass "out geom":
  {"type":"way","id":1,"tags":{...},"geometry":[{"lat":..,"lon":..},...]}
  {"type":"relation","id":2,"tags":{...},"members":[{"type":"way","ref":1,"geometry":[...]}]}
plus a "group" field: "official" (shown in both search modes) or "all" (only in "all paths" mode).

Usage: python3 build_trails.py OUT.ndjson REGION_NAME file1.osm.pbf [file2.osm.pbf ...]
Needs: pip install osmium
"""
import json
import re
import sys

import osmium

PATH_HIGHWAYS = {"path", "track", "bridleway"}
BIKE_OK = {"yes", "designated", "permissive"}
UNPAVED = {"dirt", "earth", "ground", "grass", "gravel", "fine_gravel", "compacted", "unpaved",
           "sand", "rock", "pebblestone", "mud", "woodchips"}
SIMPLIFY_DEG = 0.00003  # ~3 m: drops points that do not change the line shape


def mtb_tagged(tags):
    return "mtb:scale" in tags or "mtb:scale:imba" in tags or tags.get("mtb") in ("yes", "designated")


def way_group(tags):
    """'official' / 'all' when the way itself is a trail, else None."""
    if "highway" not in tags:
        return None
    if mtb_tagged(tags):
        return "official"
    hw = tags.get("highway")
    if hw in PATH_HIGHWAYS and tags.get("bicycle") in BIKE_OK:
        return "all"
    if hw == "cycleway" and tags.get("surface") in UNPAVED:
        return "all"
    return None


def simplify(points, tol=SIMPLIFY_DEG):
    """Douglas-Peucker on (lat, lon) pairs."""
    if len(points) < 3:
        return points
    keep = [False] * len(points)
    keep[0] = keep[-1] = True
    stack = [(0, len(points) - 1)]
    while stack:
        a, b = stack.pop()
        (y1, x1), (y2, x2) = points[a], points[b]
        dx, dy = x2 - x1, y2 - y1
        norm = (dx * dx + dy * dy) ** 0.5
        best, idx = 0.0, None
        for i in range(a + 1, b):
            y, x = points[i]
            d = abs(dy * (x - x1) - dx * (y - y1)) / norm if norm else ((x - x1) ** 2 + (y - y1) ** 2) ** 0.5
            if d > best:
                best, idx = d, i
        if idx is not None and best > tol:
            keep[idx] = True
            stack.append((a, idx))
            stack.append((idx, b))
    return [p for p, k in zip(points, keep) if k]


def clean_line(nodes):
    pts = []
    for n in nodes:
        if not n.location.valid():
            continue
        p = (round(n.location.lat, 5), round(n.location.lon, 5))
        if not pts or pts[-1] != p:  # repeated points break MongoDB's geo index
            pts.append(p)
    return simplify(pts)


class RelationPass(osmium.SimpleHandler):
    """Pass 1: MTB route relations and the ids of their member ways."""

    def __init__(self):
        super().__init__()
        self.relations = {}
        self.member_ways = set()

    def relation(self, r):
        if r.tags.get("route") != "mtb":
            return
        members = [m.ref for m in r.members if m.type == "w"]
        if not members:
            return
        self.relations[r.id] = {"tags": dict(r.tags), "members": members}
        self.member_ways.update(members)


class WayPass(osmium.SimpleHandler):
    """Pass 2: trail ways (written out) and geometry of relation members (kept in memory)."""

    def __init__(self, member_ways, out, seen):
        super().__init__()
        self.member_ways = member_ways
        self.member_geom = {}
        self.out = out
        self.seen = seen
        self.count = 0

    def way(self, w):
        group = way_group(w.tags)
        is_member = w.id in self.member_ways
        if group is None and not is_member:
            return
        pts = clean_line(w.nodes)
        if len(pts) < 2:
            return
        if is_member:
            self.member_geom[w.id] = pts
        if group and w.id not in self.seen:
            self.seen.add(w.id)
            self.out.write(json.dumps({
                "type": "way", "id": w.id, "group": group, "tags": dict(w.tags),
                "geometry": [{"lat": a, "lon": b} for a, b in pts]
            }, ensure_ascii=False) + "\n")
            self.count += 1


def main():
    if len(sys.argv) < 4:
        print(__doc__)
        sys.exit(1)
    out_path, region, files = sys.argv[1], sys.argv[2], sys.argv[3:]
    seen_ways, seen_rels = set(), set()
    total_ways = total_rels = 0
    with open(out_path, "w", encoding="utf-8") as out:
        for f in files:
            rp = RelationPass()
            rp.apply_file(f)
            wp = WayPass(rp.member_ways, out, seen_ways)
            # 'flex_mem' keeps node locations in memory; fine for a country on a GitHub runner
            wp.apply_file(f, locations=True, idx="flex_mem")
            rels = 0
            for rid, rel in rp.relations.items():
                if rid in seen_rels:
                    continue
                members = [{"type": "way", "ref": ref,
                            "geometry": [{"lat": a, "lon": b} for a, b in wp.member_geom[ref]]}
                           for ref in rel["members"] if ref in wp.member_geom]
                if not members:
                    continue
                seen_rels.add(rid)
                out.write(json.dumps({"type": "relation", "id": rid, "group": "official",
                                      "tags": rel["tags"], "members": members}, ensure_ascii=False) + "\n")
                rels += 1
            total_ways += wp.count
            total_rels += rels
            print(f"{f}: {wp.count} trail ways, {rels} MTB routes", flush=True)
    print(f"{region}: total {total_ways} ways, {total_rels} routes -> {out_path}")


def poly_to_geojson(path):
    """Geofabrik .poly border file -> GeoJSON MultiPolygon. Holes (sections starting with '!') are ignored."""
    with open(path) as fh:
        lines = [l.strip() for l in fh if l.strip()][1:]  # first line is the region name
    polygons, cur = [], None
    for line in lines:
        if line == "END":
            if cur is None:          # final END of the file
                break
            if cur != "hole" and len(cur) >= 3:
                if cur[0] != cur[-1]:
                    cur.append(cur[0])
                polygons.append([cur])
            cur = None
            continue
        if cur is None:              # section header
            cur = "hole" if line.startswith("!") else []
            continue
        if cur == "hole":
            continue
        lon, lat = line.split()[:2]
        cur.append([round(float(lon), 4), round(float(lat), 4)])
    return {"type": "MultiPolygon", "coordinates": polygons}


if __name__ == "__main__":
    if len(sys.argv) == 3 and sys.argv[1] == "--poly":
        print(json.dumps(poly_to_geojson(sys.argv[2])))
    else:
        main()

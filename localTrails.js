// Trails preloaded into MongoDB (scripts/import-trails.js) for selected countries.
// Search there first; places outside these countries still use Overpass.
const mongoose = require('mongoose');

const TRAILS = 'osm_trails';
const REGIONS = 'regions';
const AREAS = 'osm_areas'; // bike parks and trail centres (scripts/build_trails.py --areas)

function db() {
    return mongoose.connection.readyState === 1 ? mongoose.connection.db : null;
}

// Name of the preloaded region that contains this point, or null.
async function coveredRegion(lat, lon) {
    const d = db();
    if (!d) return null;
    const r = await d.collection(REGIONS).findOne(
        { geo: { $geoIntersects: { $geometry: { type: 'Point', coordinates: [lon, lat] } } } },
        { projection: { _id: 1 } }
    );
    return r ? r._id : null;
}

// Circle as a GeoJSON polygon (lon, lat), for $geoIntersects
function circlePolygon(lat, lon, radiusKm, steps = 48) {
    const ring = [];
    const dLat = radiusKm / 111.32;
    const dLon = radiusKm / (111.32 * Math.cos(lat * Math.PI / 180));
    for (let i = 0; i < steps; i++) {
        const a = (2 * Math.PI * i) / steps;
        ring.push([lon + dLon * Math.cos(a), lat + dLat * Math.sin(a)]);
    }
    ring.push(ring[0]);
    return { type: 'Polygon', coordinates: [ring] };
}

// Keep only the parts of a line inside the box (plus one point on each side),
// like Overpass "out geom(bbox)" does. line: [[lon, lat], ...] -> [[{lat, lon}, ...], ...]
function clipLine(line, b) {
    const inside = p => p[1] >= b.s && p[1] <= b.n && p[0] >= b.w && p[0] <= b.e;
    const pieces = [];
    let cur = null;
    for (let i = 0; i < line.length; i++) {
        if (inside(line[i])) {
            if (!cur) {
                cur = [];
                if (i > 0) cur.push(line[i - 1]);
            }
            cur.push(line[i]);
        } else if (cur) {
            cur.push(line[i]);
            pieces.push(cur);
            cur = null;
        }
    }
    if (cur) pieces.push(cur);
    return pieces.filter(p => p.length > 1).map(p => p.map(([lon, lat]) => ({ lat, lon })));
}

// Stored document -> element in the Overpass "out geom" shape used by processElements()
function toElements(doc, bbox) {
    const [type, id] = doc._id.split('/');
    const lines = doc.geo.type === 'LineString' ? [doc.geo.coordinates] : doc.geo.coordinates;
    if (type === 'way') {
        return clipLine(lines[0], bbox).map(geometry => ({ type, id: Number(id), tags: doc.tags, geometry }));
    }
    const members = [];
    lines.forEach((line, i) => {
        for (const geometry of clipLine(line, bbox)) members.push({ type: 'way', ref: doc.refs[i], geometry });
    });
    return members.length ? [{ type, id: Number(id), tags: doc.tags, members }] : [];
}

async function findElements(lat, lon, radiusKm, mode, bbox) {
    const d = db();
    if (!d) throw new Error('database not connected');
    const filter = { geo: { $geoIntersects: { $geometry: circlePolygon(lat, lon, radiusKm) } } };
    if (mode !== 'all') filter.group = 'official';
    const docs = await d.collection(TRAILS).find(filter, { projection: { tags: 1, geo: 1, refs: 1 } })
        .limit(5000).toArray();
    const elements = [];
    for (const doc of docs) {
        // A way clipped into several pieces becomes several elements with the same id: keep the first
        // piece as the element and add the others as extra lines via a relation-like merge.
        const parts = toElements(doc, bbox);
        if (parts.length > 1 && parts[0].type === 'way') {
            elements.push({ ...parts[0], extraGeometry: parts.slice(1).map(p => p.geometry) });
        } else {
            elements.push(...parts);
        }
    }
    return elements;
}

// Bike park / trail centre areas touching the search circle: [{ id, tags, geo }]
async function findAreas(lat, lon, radiusKm) {
    const d = db();
    if (!d) return [];
    const docs = await d.collection(AREAS)
        .find({ geo: { $geoIntersects: { $geometry: circlePolygon(lat, lon, radiusKm) } } }, { projection: { tags: 1, geo: 1 } })
        .limit(200).toArray();
    return docs.map(doc => ({ id: doc._id, tags: doc.tags || {}, geo: doc.geo }));
}

module.exports = { database: db, coveredRegion, findElements, findAreas, AREAS, clipLine, toElements, circlePolygon, TRAILS, REGIONS };

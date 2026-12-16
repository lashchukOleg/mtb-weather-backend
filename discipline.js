// Discipline of a trail: downhill, enduro, cross-country (xc) or bike park.
// OpenStreetMap has no common tag for this, so it is a best guess, in this order:
//  1. the mtb:type tag on the trail, used by some mappers;
//  2. words in the trail name (DH, zjazd/sjezd, enduro, bike park, pumptrack, XC, maraton...);
//  3. the trail lies inside a mapped bike park or trail centre area (see areaDisciplineOf);
//  4. an official MTB route (route=mtb relation) with no other hint: a marked cross-country loop.
// The result is { code, by } (plus `area` with the area's name for 3), or null.

const DISCIPLINE_TAG_VALUES = {
    downhill: ['downhill', 'dh', 'freeride', 'gravity'],
    enduro: ['enduro', 'all-mountain', 'all_mountain', 'allmountain', 'am'],
    bikepark: ['bikepark', 'bike_park', 'pumptrack', 'pump_track', 'dirt', 'dirtjump', 'dirt_jump', 'slopestyle', 'flow', 'flowtrail', 'jump', 'skills'],
    xc: ['cross-country', 'cross_country', 'crosscountry', 'xc', 'marathon', 'touring']
};
// Order matters: a DH line in a bike park is downhill.
const WORD = (alts) => new RegExp(`(?<![\\p{L}\\d])(?:${alts})(?![\\p{L}\\d])`, 'iu');
const DISCIPLINE_NAME = [
    ['downhill', WORD('dh|downhill|freeride|gravity|zjazd\\p{L}*|sjezd\\p{L}*|sjezdov\\p{L}*')],
    ['enduro', WORD('enduro\\p{L}*|all[- ]?mountain')],
    ['bikepark', WORD('bike ?park\\p{L}*|bikepark\\p{L}*|pump ?track\\p{L}*|dirt\\p{L}*|flow ?trail\\p{L}*|flow|skills? ?park|jump ?line|slopestyle')],
    ['xc', WORD('xc|cross[- ]?country|maraton\\p{L}*|marathon')]
];

// Share of a trail's points that must lie inside an area for the trail to take the area's discipline.
// Long trails only passing through a bike park keep "not specified".
const MIN_SHARE_INSIDE = 0.6;

function splitValues(value) {
    return String(value || '').toLowerCase().split(/[;,]/).map(v => v.trim()).filter(Boolean);
}

function nameDiscipline(tags, keys) {
    const names = keys.map(k => tags[k]).filter(Boolean).join(' | ');
    if (!names) return null;
    for (const [code, re] of DISCIPLINE_NAME) {
        if (re.test(names)) return code;
    }
    return null;
}

// ===== Areas: bike parks, pumptracks, trail centres =====
// Mapped as an area (closed way or multipolygon) with leisure/landuse/sport/tourism and either
//  - a bike-park value: leisure=bikepark, sport=bmx|pumptrack|dirt..., cycling=pump_track...,
//  - a name with the discipline words above ("Bike Park Kluszkowce", "Enduro Trails Bielsko-Biała"),
//  - or sport=mtb|downhill|freeride (an area for mountain biking: counted as a bike park).
// Returns 'bikepark', 'downhill' or 'enduro'; null for anything else.
const AREA_TYPE_KEYS = ['leisure', 'landuse', 'sport', 'tourism'];
const AREA_NOT = ['highway', 'route', 'building', 'amenity', 'shop', 'railway', 'aerialway', 'piste:type'];
const BIKEPARK_VALUES = /^(bike_?park|pump_?track|pumptrack|dirt|dirt_?jump|bmx|slopestyle|freestyle_bmx)$/;
const MTB_SPORTS = ['mtb', 'mountain_biking', 'downhill', 'freeride'];
// Not bicycle places even when the name says enduro/downhill: motocross, ski slopes, sledding, ziplines
const NOT_BIKE_SPORTS = ['motocross', 'motor', 'karting', 'speedway', 'skiing', 'ski', 'sledding', 'toboggan', 'ice_skating'];
const NOT_BIKE_NAME = WORD('moto\\p{L}*|motocross\\p{L}*|motokros\\p{L}*|mx|quad\\p{L}*|narciar\\p{L}*|lyž\\p{L}*|ski|sank\\p{L}*|sán\\p{L}*|linow\\p{L}*|liniow\\p{L}*|lanov\\p{L}*|sjezdovk\\p{L}*|stok\\p{L}*|svah');
// For areas only clear bike words count: "zjazd"/"sjezd" in an area name is usually a ski slope.
const AREA_NAME = [
    ['downhill', WORD('dh|downhill|freeride|gravity')],
    ['enduro', WORD('enduro\\p{L}*|all[- ]?mountain')],
    ['bikepark', WORD('bike ?park\\p{L}*|bikepark\\p{L}*|pump ?track\\p{L}*|dirt\\p{L}*|flow ?trail\\p{L}*|skills? ?park|jump ?line|slopestyle')]
];

function areaDisciplineOf(tags) {
    if (!tags) return null;
    if (AREA_NOT.some(k => tags[k])) return null;
    if (!AREA_TYPE_KEYS.some(k => tags[k])) return null;
    const values = ['leisure', 'sport', 'cycling', 'mtb:type', 'bicycle'].flatMap(k => splitValues(tags[k]));
    if (values.some(v => NOT_BIKE_SPORTS.includes(v))) return null;
    const names = ['name', 'name:en', 'alt_name', 'official_name'].map(k => tags[k]).filter(Boolean).join(' | ');
    if (NOT_BIKE_NAME.test(names)) return null;
    if (values.some(v => BIKEPARK_VALUES.test(v))) return 'bikepark';
    for (const [code, re] of AREA_NAME) {
        if (re.test(names)) return code;
    }
    if (values.some(v => MTB_SPORTS.includes(v))) return 'bikepark';
    return null;
}

// GeoJSON Polygon/MultiPolygon ([lon, lat]) -> { polygons: [[outer, ...holes], ...], box }
function prepareArea(geo) {
    const polygons = geo.type === 'Polygon' ? [geo.coordinates] : geo.type === 'MultiPolygon' ? geo.coordinates : [];
    const box = { s: 90, n: -90, w: 180, e: -180 };
    for (const poly of polygons) {
        for (const [lon, lat] of poly[0] || []) {
            if (lat < box.s) box.s = lat;
            if (lat > box.n) box.n = lat;
            if (lon < box.w) box.w = lon;
            if (lon > box.e) box.e = lon;
        }
    }
    return { polygons, box };
}

// Ray casting; ring is [[lon, lat], ...]
function inRing(lat, lon, ring) {
    let inside = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
        const [xi, yi] = ring[i];
        const [xj, yj] = ring[j];
        if ((yi > lat) !== (yj > lat) && lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) inside = !inside;
    }
    return inside;
}

function inArea(lat, lon, area) {
    const b = area.shape.box;
    if (lat < b.s || lat > b.n || lon < b.w || lon > b.e) return false;
    return area.shape.polygons.some(([outer, ...holes]) => outer && inRing(lat, lon, outer) && !holes.some(h => inRing(lat, lon, h)));
}

// Stored or Overpass area -> { id, name, discipline, shape } or null when it is no discipline area
function toArea({ id, tags, geo }) {
    const discipline = areaDisciplineOf(tags);
    if (!discipline || !geo) return null;
    const shape = prepareArea(geo);
    if (!shape.polygons.length) return null;
    return { id, name: tags.name || tags['name:en'] || null, discipline, shape };
}

// The area most of the trail lies in, or null. lines: [[[lat, lon], ...], ...]
function areaOfTrail(lines, areas) {
    if (!areas || !areas.length) return null;
    const points = lines.flat();
    if (!points.length) return null;
    let best = null;
    let bestShare = 0;
    for (const area of areas) {
        let inside = 0;
        for (const [lat, lon] of points) if (inArea(lat, lon, area)) inside++;
        const share = inside / points.length;
        if (share > bestShare) { best = area; bestShare = share; }
    }
    return bestShare >= MIN_SHARE_INSIDE ? best : null;
}

function disciplineOf(el, lines = [], areas = []) {
    const t = el.tags || {};
    for (const value of splitValues(t['mtb:type'])) {
        for (const [code, values] of Object.entries(DISCIPLINE_TAG_VALUES)) {
            if (values.includes(value)) return { code, by: 'tag' };
        }
    }
    const byName = nameDiscipline(t, ['name', 'name:en', 'mtb:name', 'ref']);
    if (byName) return { code: byName, by: 'name' };
    // Long official routes are not "inside" a bike park even when they cross one.
    if (el.type === 'way') {
        const area = areaOfTrail(lines, areas);
        if (area) return { code: area.discipline, by: 'area', area: area.name };
    }
    if (el.type === 'relation') return { code: 'xc', by: 'route' };
    return null;
}

module.exports = { disciplineOf, areaDisciplineOf, toArea, areaOfTrail, inArea, prepareArea };

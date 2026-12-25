// Trail search using free OpenStreetMap services:
//  - Nominatim: city name -> coordinates (Open-Meteo Geocoding and Photon as backups)
//  - Overpass API: MTB routes and bike-allowed paths around those coordinates
// Both services ask for a descriptive User-Agent and moderate use, so results are cached.

const localTrails = require('./localTrails');
const { disciplineOf, toArea } = require('./discipline');

const USER_AGENT = 'mtb-weather-backend/1.0 (+https://github.com/lashchukOleg/mtb-weather-backend)';
const NOMINATIM_URL = process.env.NOMINATIM_URL || 'https://nominatim.openstreetmap.org/search';
// Backup geocoders, used when Nominatim refuses (it limits shared cloud IPs such as Render's)
const OPENMETEO_GEOCODING_URL = process.env.OPENMETEO_GEOCODING_URL || 'https://geocoding-api.open-meteo.com/v1/search';
const PHOTON_URL = process.env.PHOTON_URL || 'https://photon.komoot.io/api/';
const GEOCODE_TIMEOUT_MS = 15000;
// Public Overpass servers, tried in order until one answers.
// Override with OVERPASS_URLS="https://a/api/interpreter,https://b/api/interpreter" (OVERPASS_URL also works).
const OVERPASS_URLS = (process.env.OVERPASS_URLS || process.env.OVERPASS_URL ||
    [
        'https://overpass-api.de/api/interpreter',
        // other machines of the main service, used when overpass-api.de refuses
        'https://z.overpass-api.de/api/interpreter',
        'https://lz4.overpass-api.de/api/interpreter',
        // independent public mirrors
        'https://overpass.private.coffee/api/interpreter',
        'https://overpass.kumi.systems/api/interpreter'
    ].join(','))
    .split(',').map(u => u.trim()).filter(Boolean);
const OVERPASS_TIMEOUT_MS = 45000;

const MAX_TRAILS = 150;
const MIN_PATH_LENGTH_KM = 0.3; // in "all" mode, skip tiny path fragments

// ===== Simple in-memory cache =====
function createCache(ttlMs, maxEntries) {
    const map = new Map();
    return {
        get(key) {
            const hit = map.get(key);
            if (!hit) return undefined;
            if (Date.now() > hit.expires) { map.delete(key); return undefined; }
            return hit.value;
        },
        set(key, value) {
            if (map.size >= maxEntries) map.delete(map.keys().next().value);
            map.set(key, { value, expires: Date.now() + ttlMs });
        }
    };
}
const geoCache = createCache(24 * 3600 * 1000, 500);
const trailCache = createCache(6 * 3600 * 1000, 200);

// code: a stable error code the frontend translates (EN/PL)
function httpError(status, code, publicMessage, internal) {
    const err = new Error(internal || publicMessage);
    err.status = status;
    err.code = code;
    err.publicMessage = publicMessage;
    return err;
}

// Nominatim allows at most 1 request per second.
let lastNominatimCall = 0;
async function nominatimThrottle() {
    const wait = lastNominatimCall + 1100 - Date.now();
    lastNominatimCall = Math.max(Date.now(), lastNominatimCall + 1100);
    if (wait > 0) await new Promise(r => setTimeout(r, wait));
}

// ===== Geocoding =====
// Each geocoder returns { name, lat, lon }, null when it found nothing,
// or throws when the service did not answer.
async function getJson(url, label) {
    let res;
    try {
        res = await fetch(url, { headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' }, signal: AbortSignal.timeout(GEOCODE_TIMEOUT_MS) });
    } catch (e) {
        throw new Error(`${label}: ${e.name === 'TimeoutError' ? 'timeout' : e.message}`);
    }
    if (!res.ok) throw new Error(`${label}: HTTP ${res.status}`);
    try {
        return await res.json();
    } catch (e) {
        throw new Error(`${label}: not JSON`);
    }
}

async function geocodeNominatim(city, lang) {
    await nominatimThrottle();
    const data = await getJson(`${NOMINATIM_URL}?${new URLSearchParams({ q: city, format: 'jsonv2', limit: '1', 'accept-language': lang })}`, 'nominatim');
    if (!Array.isArray(data)) throw new Error('nominatim: unexpected answer');
    if (!data.length) return null;
    return { name: data[0].display_name, lat: Number(data[0].lat), lon: Number(data[0].lon) };
}

async function geocodeOpenMeteo(city, lang) {
    const data = await getJson(`${OPENMETEO_GEOCODING_URL}?${new URLSearchParams({ name: city, count: '1', language: lang, format: 'json' })}`, 'open-meteo');
    const r = data && data.results && data.results[0];
    if (!r) return null;
    const name = [r.name, r.admin2, r.admin1, r.country].filter((v, i, a) => v && a.indexOf(v) === i).join(', ');
    return { name, lat: Number(r.latitude), lon: Number(r.longitude) };
}

async function geocodePhoton(city, lang) {
    // Photon knows only a few languages; other names come in the local language
    const params = { q: city, limit: '1' };
    if (['en', 'de', 'fr'].includes(lang)) params.lang = lang;
    const data = await getJson(`${PHOTON_URL}?${new URLSearchParams(params)}`, 'photon');
    const f = data && data.features && data.features[0];
    if (!f || !f.geometry) return null;
    const pr = f.properties || {};
    const name = [pr.name, pr.county, pr.state, pr.country].filter((v, i, a) => v && a.indexOf(v) === i).join(', ');
    const [lon, lat] = f.geometry.coordinates;
    return { name, lat: Number(lat), lon: Number(lon) };
}

const GEOCODERS = [geocodeNominatim, geocodeOpenMeteo, geocodePhoton];
// A geocoder that refused is skipped for a while instead of being asked on every search
const GEOCODER_PAUSE_MS = 10 * 60 * 1000;
const geocoderPausedUntil = new Map();

// Places found once are kept in MongoDB, so a restart of the free server does not
// send the same towns to the geocoders again.
const GEO_COLLECTION = 'geocache';
async function readStoredPlace(key) {
    const db = localTrails.database();
    if (!db) return null;
    try {
        const doc = await db.collection(GEO_COLLECTION).findOne({ _id: key });
        return doc ? doc.place : null;
    } catch (e) {
        return null;
    }
}
async function storePlace(key, place) {
    const db = localTrails.database();
    if (!db) return;
    try {
        await db.collection(GEO_COLLECTION).updateOne({ _id: key }, { $set: { place, at: new Date() } }, { upsert: true });
    } catch (e) { /* the cache is optional */ }
}

async function geocodeCity(city, lang = 'en') {
    const key = `${lang}|${city.toLowerCase()}`;
    const cached = geoCache.get(key) || await readStoredPlace(key);
    if (cached) {
        geoCache.set(key, cached);
        return cached;
    }

    // Nominatim is the best; when it answers "nothing found", trust it.
    // A backup that finds nothing may just read the name differently, so try the next one.
    const failures = [];
    let answeredNothing = false;
    const now = Date.now();
    const usable = GEOCODERS.filter(g => (geocoderPausedUntil.get(g) || 0) <= now);
    const order = usable.length ? usable : GEOCODERS; // all paused: try them all again
    for (const geocoder of order) {
        let place;
        try {
            place = await geocoder(city, lang);
        } catch (e) {
            failures.push(e.message);
            geocoderPausedUntil.set(geocoder, Date.now() + GEOCODER_PAUSE_MS);
            continue;
        }
        geocoderPausedUntil.delete(geocoder);
        if (!place || !Number.isFinite(place.lat) || !Number.isFinite(place.lon)) {
            answeredNothing = true;
            if (geocoder === geocodeNominatim) break;
            continue;
        }
        if (failures.length) console.warn(`Geocoding "${city}": used ${geocoder.name} after ${failures.join('; ')}`);
        geoCache.set(key, place);
        storePlace(key, place);
        return place;
    }
    if (answeredNothing) throw httpError(404, 'CITY_NOT_FOUND', `City "${city}" not found`);
    const err = httpError(502, 'GEOCODER_DOWN', 'City search is not available right now', `All geocoders failed: ${failures.join('; ')}`);
    err.detail = failures.join('; ');
    throw err;
}

// ===== Overpass =====
function bboxAround(lat, lon, radiusKm) {
    const dLat = radiusKm / 111.32;
    const dLon = radiusKm / (111.32 * Math.cos(lat * Math.PI / 180));
    return { s: lat - dLat, w: lon - dLon, n: lat + dLat, e: lon + dLon };
}

const AREA_NAME_HINT = 'bike|pump|enduro|downhill|freeride|dirt|flow|bmx|trail|single|singl|zjazd|sjezd|mtb';
const AREA_SPORT_HINT = 'mtb|mountain_biking|bmx|downhill|freeride|dirt|pump';

function buildQuery(lat, lon, radiusKm, mode) {
    const around = `(around:${Math.round(radiusKm * 1000)},${lat.toFixed(5)},${lon.toFixed(5)})`;
    const b = bboxAround(lat, lon, radiusKm);
    const parts = [
        // Official mountain-bike routes
        `relation["route"="mtb"]${around};`,
        // Single paths rated for mountain bikes
        `way["highway"]["mtb:scale"]${around};`,
        `way["highway"]["mtb:scale:imba"]${around};`,
        `way["highway"]["mtb"~"^(yes|designated)$"]${around};`
    ];
    if (mode === 'all') {
        // Unpaved paths and tracks where bicycles are explicitly allowed
        parts.push(`way["highway"~"^(path|track|bridleway)$"]["bicycle"~"^(yes|designated|permissive)$"]${around};`);
        parts.push(`way["highway"="cycleway"]["surface"~"^(dirt|earth|ground|grass|gravel|fine_gravel|compacted|unpaved|sand|rock|pebblestone|mud|woodchips)$"]${around};`);
    }
    // Bike parks, pumptracks and trail centres mapped as areas: trails inside them get the area's discipline.
    // A loose name/sport match here; areaDisciplineOf() in discipline.js decides.
    for (const type of ['way', 'relation']) {
        parts.push(`${type}["leisure"]["name"~"${AREA_NAME_HINT}",i]${around};`);
        parts.push(`${type}["landuse"~"^(recreation_ground|winter_sports)$"]["name"~"${AREA_NAME_HINT}",i]${around};`);
        parts.push(`${type}["tourism"~"^(attraction|theme_park)$"]["name"~"${AREA_NAME_HINT}",i]${around};`);
        parts.push(`${type}["sport"~"${AREA_SPORT_HINT}",i]${around};`);
        parts.push(`${type}["leisure"~"bike|pump",i]${around};`);
    }
    // Geometry is clipped to the search area so long routes stay small.
    return `[out:json][timeout:40];(${parts.join('')});out tags geom(${b.s.toFixed(5)},${b.w.toFixed(5)},${b.n.toFixed(5)},${b.e.toFixed(5)});`;
}

// The server that answered last time is tried first.
let preferredOverpass = 0;

async function tryOverpass(url, query) {
    let res;
    try {
        res = await fetch(url, {
            method: 'POST',
            headers: { 'User-Agent': USER_AGENT, 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({ data: query }),
            signal: AbortSignal.timeout(OVERPASS_TIMEOUT_MS)
        });
    } catch (e) {
        return { ok: false, busy: true, reason: e.name === 'TimeoutError' ? 'timeout' : `network error (${e.cause?.code || e.message})` };
    }
    if (res.status === 429 || res.status === 503 || res.status === 504) {
        return { ok: false, busy: true, reason: `HTTP ${res.status}` };
    }
    const text = await res.text();
    if (!res.ok) return { ok: false, busy: false, reason: `HTTP ${res.status}` };

    // Overpass reports some errors as an HTML page with status 200.
    let data;
    try {
        data = JSON.parse(text);
    } catch (e) {
        const msg = (text.replace(/<[^>]*>/g, '').match(/Error: ([^\n]+)/) || [])[1];
        return { ok: false, busy: true, reason: msg ? `error page: ${msg.trim().slice(0, 120)}` : 'not JSON' };
    }
    // Timeout or memory limit inside Overpass: the result is incomplete.
    if (data.remark && /runtime error|timed out|out of memory/i.test(data.remark) && !(data.elements || []).length) {
        return { ok: false, busy: true, reason: `remark: ${data.remark.slice(0, 120)}` };
    }
    return { ok: true, data };
}

async function runOverpass(query) {
    const attempts = [];
    const order = OVERPASS_URLS.map((_, i) => (preferredOverpass + i) % OVERPASS_URLS.length);
    let allBusy = true;
    for (const i of order) {
        const url = OVERPASS_URLS[i];
        const result = await tryOverpass(url, query);
        if (result.ok) {
            preferredOverpass = i;
            if (attempts.length) console.log(`Overpass: used ${new URL(url).host} after ${attempts.join('; ')}`);
            return result.data;
        }
        allBusy = allBusy && result.busy;
        attempts.push(`${new URL(url).host}: ${result.reason}`);
    }
    const detail = attempts.join('; ');
    const err = allBusy
        ? httpError(503, 'TRAILS_BUSY', 'The trail database is busy, please try again in a minute', `All Overpass servers failed: ${detail}`)
        : httpError(502, 'TRAILS_FAILED', 'Trail search failed, please try again later', `All Overpass servers failed: ${detail}`);
    err.detail = detail;
    throw err;
}

// ===== Filtering and formatting =====
const FORBIDDEN = new Set(['no', 'private', 'dismount', 'use_sidepath']);

// Is riding a bicycle allowed here according to OSM tags?
function bikeAllowed(tags) {
    if (FORBIDDEN.has(tags.bicycle) || tags.mtb === 'no') return false;
    const bikeExplicitlyOk = ['yes', 'designated', 'permissive'].includes(tags.bicycle) || ['yes', 'designated'].includes(tags.mtb);
    if (['no', 'private'].includes(tags.access) && !bikeExplicitlyOk) return false;
    if (['no', 'private'].includes(tags.vehicle) && !bikeExplicitlyOk) return false;
    if (tags.state === 'proposed' || tags.disused || tags['disused:route'] || tags.abandoned) return false;
    if (tags.highway === 'construction' || tags.highway === 'proposed') return false;
    return true;
}

const SCALE_LABELS = [
    { label: 'S0 – easy', scale: 'S0', level: 'easy' },
    { label: 'S1 – moderate', scale: 'S1', level: 'medium' },
    { label: 'S2 – difficult', scale: 'S2', level: 'hard' },
    { label: 'S3 – very difficult', scale: 'S3', level: 'expert' },
    { label: 'S4 – extreme', scale: 'S4', level: 'expert' },
    { label: 'S5 – extreme', scale: 'S5', level: 'expert' },
    { label: 'S6 – extreme', scale: 'S6', level: 'expert' }
];
const IMBA_LABELS = [
    { label: 'IMBA: easiest', scale: 'IMBA 0', level: 'easy' },
    { label: 'IMBA: easy', scale: 'IMBA 1', level: 'easy' },
    { label: 'IMBA: more difficult', scale: 'IMBA 2', level: 'medium' },
    { label: 'IMBA: very difficult', scale: 'IMBA 3', level: 'hard' },
    { label: 'IMBA: extremely difficult', scale: 'IMBA 4', level: 'expert' }
];

function difficultyOf(tags) {
    const scale = parseInt(tags['mtb:scale'], 10);
    if (scale >= 0 && scale <= 6) return SCALE_LABELS[scale];
    const imba = parseInt(tags['mtb:scale:imba'], 10);
    if (imba >= 0 && imba <= 4) return IMBA_LABELS[imba];
    return { label: 'Not rated', scale: null, level: 'unknown' };
}

const HIGHWAY_NAMES = {
    path: 'path', track: 'forest/field track', bridleway: 'bridleway',
    cycleway: 'cycleway', footway: 'footway', unclassified: 'minor road', service: 'service road'
};

// Stable code for the kind of trail (translated on the frontend)
function kindCodeOf(el) {
    if (el.type === 'relation') return 'official';
    const t = el.tags;
    if (t['mtb:scale'] || t['mtb:scale:imba'] || t.mtb) return 'mtb';
    if (t.highway === 'cycleway') return 'cycleway';
    return ['path', 'track', 'bridleway'].includes(t.highway) ? t.highway : 'other';
}

function kindOf(el) {
    if (el.type === 'relation') return 'Official MTB route';
    const t = el.tags;
    if (t['mtb:scale'] || t['mtb:scale:imba'] || t.mtb) return 'MTB trail';
    return 'Bike-allowed ' + (HIGHWAY_NAMES[t.highway] || 'path');
}

function haversineKm(a, b) {
    const R = 6371;
    const toRad = d => d * Math.PI / 180;
    const dLat = toRad(b[0] - a[0]);
    const dLon = toRad(b[1] - a[1]);
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a[0])) * Math.cos(toRad(b[0])) * Math.sin(dLon / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(h));
}

const round = n => Math.round(n * 1e5) / 1e5;

// Overpass "geom" output -> list of polylines [[lat, lon], ...]
function linesOf(el) {
    const toLine = geom => (geom || []).filter(Boolean).map(p => [round(p.lat), round(p.lon)]);
    if (el.type === 'way') {
        return [el.geometry, ...(el.extraGeometry || [])].map(toLine).filter(l => l.length > 1);
    }
    return (el.members || [])
        .filter(m => m.type === 'way')
        .map(m => toLine(m.geometry))
        .filter(l => l.length > 1);
}

function lengthOf(lines) {
    let km = 0;
    for (const line of lines) for (let i = 1; i < line.length; i++) km += haversineKm(line[i - 1], line[i]);
    return km;
}

function centerOf(lines) {
    const all = lines.flat();
    if (!all.length) return null;
    // Middle point of the trail, so the marker sits on the line itself
    return all[Math.floor(all.length / 2)];
}

function formatTrail(el, lines, areas) {
    const t = el.tags || {};
    const kind = kindOf(el);
    const lengthKm = Math.round(lengthOf(lines) * 10) / 10;
    const name = t.name || t['name:en'] || t.ref || null;
    return {
        id: `${el.type}/${el.id}`,
        name,
        kind,
        kindCode: kindCodeOf(el),
        official: el.type === 'relation',
        difficulty: difficultyOf(t),
        discipline: disciplineOf(el, lines, areas),
        lengthKm,
        surface: t.surface || null,
        network: t.network || null,
        description: t.description || t.note || null,
        website: t.website || t.url || null,
        osmUrl: `https://www.openstreetmap.org/${el.type}/${el.id}`,
        center: centerOf(lines),
        lines
    };
}

// Named ways that belong to one trail are often split in OSM into many pieces: merge them.
function mergeNamedWays(trails) {
    const groups = new Map();
    const result = [];
    for (const t of trails) {
        if (t.official || !t.name) { result.push(t); continue; }
        const key = `${t.name}|${t.kind}|${t.difficulty.label}|${t.discipline ? t.discipline.code : ''}`;
        const g = groups.get(key);
        if (!g) { groups.set(key, t); result.push(t); continue; }
        (g.parts = g.parts || [g.id]).push(t.id); // reviews may be saved under any of these ids
        g.lines.push(...t.lines);
        g.lengthKm = Math.round((g.lengthKm + t.lengthKm) * 10) / 10;
        g.surface = g.surface || t.surface;
    }
    return result;
}

function processElements(elements, mode, areas = []) {
    // Ways that are part of an official route are shown with that route, not twice.
    const memberWays = new Set();
    for (const el of elements) {
        if (el.type === 'relation' && bikeAllowed(el.tags || {})) {
            for (const m of el.members || []) if (m.type === 'way') memberWays.add(m.ref);
        }
    }

    const trails = [];
    const seen = new Set();
    for (const el of elements) {
        const id = `${el.type}/${el.id}`;
        if (seen.has(id)) continue;
        seen.add(id);
        if (!el.tags || !bikeAllowed(el.tags)) continue;
        if (el.type === 'way' && memberWays.has(el.id)) continue;
        const lines = linesOf(el);
        if (!lines.length) continue;
        const trail = formatTrail(el, lines, areas);
        if (mode === 'all' && !trail.official && trail.lengthKm < MIN_PATH_LENGTH_KM && !el.tags['mtb:scale']) continue;
        trails.push(trail);
    }

    const merged = mergeNamedWays(trails);
    const rank = t => (t.official ? 0 : t.difficulty.level !== 'unknown' ? 1 : 2);
    merged.sort((a, b) => rank(a) - rank(b) || b.lengthKm - a.lengthKm);
    let n = 0;
    for (const t of merged) {
        if (!t.name) {
            t.unnamedIndex = ++n;
            t.name = `Unnamed ${t.kind.toLowerCase()} #${n}`;
        }
    }
    return { total: merged.length, trails: merged.slice(0, MAX_TRAILS) };
}

// ===== Areas from Overpass =====
// Overpass "out geom" gives closed ways (rings) and multipolygon relations (member ways that
// may need joining into rings). -> GeoJSON MultiPolygon ([lon, lat]) or null.
function joinRings(lines) {
    const rings = [];
    const open = lines.map(l => l.slice()).filter(l => l.length > 1);
    const same = (a, b) => a[0] === b[0] && a[1] === b[1];
    while (open.length) {
        let ring = open.shift();
        let grown = true;
        while (!same(ring[0], ring[ring.length - 1]) && grown) {
            grown = false;
            for (let i = 0; i < open.length; i++) {
                const l = open[i];
                const end = ring[ring.length - 1];
                if (same(end, l[0])) ring = ring.concat(l.slice(1));
                else if (same(end, l[l.length - 1])) ring = ring.concat(l.slice(0, -1).reverse());
                else continue;
                open.splice(i, 1);
                grown = true;
                break;
            }
        }
        if (same(ring[0], ring[ring.length - 1]) && ring.length >= 4) rings.push(ring);
    }
    return rings;
}

function overpassAreaGeo(el) {
    const line = geom => (geom || []).filter(Boolean).map(p => [p.lon, p.lat]);
    if (el.type === 'way') {
        const ring = line(el.geometry);
        const closed = ring.length >= 4 && ring[0][0] === ring[ring.length - 1][0] && ring[0][1] === ring[ring.length - 1][1];
        return closed ? { type: 'MultiPolygon', coordinates: [[ring]] } : null;
    }
    const members = (el.members || []).filter(m => m.type === 'way');
    const outers = joinRings(members.filter(m => m.role !== 'inner').map(m => line(m.geometry)));
    const inners = joinRings(members.filter(m => m.role === 'inner').map(m => line(m.geometry)));
    if (!outers.length) return null;
    // holes are only used to leave them out, so each outer ring simply gets all of them
    return { type: 'MultiPolygon', coordinates: outers.map(o => [o, ...inners]) };
}

// Overpass elements -> { trails: elements, areas: discipline areas }
function splitAreas(elements) {
    const trails = [];
    const areas = [];
    for (const el of elements) {
        const tags = el.tags || {};
        if (!tags.highway && tags.route !== 'mtb') {
            const area = toArea({ id: `${el.type}/${el.id}`, tags, geo: overpassAreaGeo(el) });
            if (area) areas.push(area);
            continue;
        }
        trails.push(el);
    }
    return { trails, areas };
}

// Areas for the map: [[[lat, lon], ...] rings] per polygon, small numbers only
function publicAreas(areas) {
    return areas.slice(0, 40).map(a => ({
        id: a.id,
        name: a.name,
        discipline: a.discipline,
        polygons: a.shape.polygons.map(poly => poly.map(ring => ring.map(([lon, lat]) => [round(lat), round(lon)])))
    }));
}

// ===== Data source =====
// Preloaded countries come from our own database, everything else from Overpass.
async function loadElements(place, radiusKm, mode) {
    try {
        const region = await localTrails.coveredRegion(place.lat, place.lon);
        if (region) {
            const elements = await localTrails.findElements(place.lat, place.lon, radiusKm, mode,
                bboxAround(place.lat, place.lon, radiusKm));
            // a problem with the areas must not cost the trails
            const stored = await localTrails.findAreas(place.lat, place.lon, radiusKm).catch(e => {
                console.error('Area lookup failed:', e.message);
                return [];
            });
            const areas = stored.map(toArea).filter(Boolean);
            return { elements, areas, source: 'database' };
        }
    } catch (e) {
        console.error('Local trail database error, using Overpass:', e.message);
    }
    const data = await runOverpass(buildQuery(place.lat, place.lon, radiusKm, mode));
    const { trails, areas } = splitAreas(data.elements || []);
    return { elements: trails, areas, source: 'overpass' };
}

// ===== Public API =====
async function searchByCity(city, radiusKm, mode, lang = 'en') {
    const place = await geocodeCity(city, lang);
    const cacheKey = `${place.lat.toFixed(3)},${place.lon.toFixed(3)},${radiusKm},${mode}`;
    let found = trailCache.get(cacheKey);
    if (!found) {
        const { elements, areas, source } = await loadElements(place, radiusKm, mode);
        found = { ...processElements(elements, mode, areas), areas: publicAreas(areas), source };
        trailCache.set(cacheKey, found);
    }
    return {
        place,
        radiusKm,
        mode,
        total: found.total,
        count: found.trails.length,
        trails: found.trails,
        areas: found.areas, // bike parks and trail centres in the search area
        source: found.source, // 'database' (preloaded country) or 'overpass'
        attribution: '© OpenStreetMap contributors (ODbL)'
    };
}

module.exports = { disciplineOf, splitAreas, overpassAreaGeo, searchByCity, geocodeCity, _resetGeocoderPauses: () => geocoderPausedUntil.clear(), processElements, bikeAllowed, difficultyOf, lengthOf, haversineKm, buildQuery, runOverpass };

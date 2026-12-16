// Discipline guess from OSM tags and names: run with `npm test`
const assert = require('assert');
const { disciplineOf, areaDisciplineOf, toArea } = require('../discipline');
const ts = require('../trailSearch');
const fs = require('fs');
const path = require('path');
const { toAreaDoc } = require('../scripts/import-trails');

const way = tags => ({ type: 'way', id: 1, tags });
const rel = tags => ({ type: 'relation', id: 2, tags });
const d = el => { const r = disciplineOf(el); return r && `${r.code}/${r.by}`; };

// the mtb:type tag wins
assert.strictEqual(d(way({ highway: 'path', 'mtb:type': 'downhill', name: 'Enduro line' })), 'downhill/tag');
assert.strictEqual(d(way({ highway: 'path', 'mtb:type': 'flow;jump' })), 'bikepark/tag');
assert.strictEqual(d(way({ highway: 'path', 'mtb:type': 'Cross-Country' })), 'xc/tag');
// words in the name, Polish and Czech too
assert.strictEqual(d(way({ highway: 'path', name: 'Trasa DH Czarna' })), 'downhill/name');
assert.strictEqual(d(way({ highway: 'path', name: 'Trasa zjazdowa nr 2' })), 'downhill/name');
assert.strictEqual(d(way({ highway: 'path', name: 'Sjezdová trať Ještěd' })), 'downhill/name');
assert.strictEqual(d(way({ highway: 'path', name: 'Enduro Trails Srebrna Góra – Czarna' })), 'enduro/name');
assert.strictEqual(d(way({ highway: 'path', name: 'Bike Park Kluszkowce – Flow' })), 'bikepark/name');
assert.strictEqual(d(way({ highway: 'path', name: 'Bikepark Špičák' })), 'bikepark/name');
assert.strictEqual(d(way({ highway: 'path', name: 'Pumptrack Karpacz' })), 'bikepark/name');
assert.strictEqual(d(way({ highway: 'path', name: 'Bike Park DH Kamienica' })), 'downhill/name');
assert.strictEqual(d(rel({ route: 'mtb', name: 'MTB maraton Bardo' })), 'xc/name');
// an official route without hints is a marked cross-country loop
assert.strictEqual(d(rel({ route: 'mtb', name: 'Pętla dwóch rzek' })), 'xc/route');
// no hints
assert.strictEqual(d(way({ highway: 'path', 'mtb:scale': '2', name: 'Ścieżka pod Chojnikiem' })), null);
assert.strictEqual(d(way({ highway: 'track', bicycle: 'yes' })), null);
// words inside other words do not count
assert.strictEqual(d(way({ highway: 'path', name: 'Ścieżka przez Dhamę' })), null);
assert.strictEqual(d(way({ highway: 'path', name: 'Dirtowa' })), 'bikepark/name');

// ===== Areas: bike parks and trail centres =====
const A = tags => areaDisciplineOf(tags);
assert.strictEqual(A({ leisure: 'sports_centre', sport: 'cycling', name: 'Bike Park Kluszkowce' }), 'bikepark');
assert.strictEqual(A({ landuse: 'recreation_ground', name: 'Enduro Trails Bielsko-Biała' }), 'enduro');
assert.strictEqual(A({ leisure: 'track', sport: 'bmx', cycling: 'pump_track' }), 'bikepark');
assert.strictEqual(A({ leisure: 'bikepark', name: 'Trail park' }), 'bikepark');
assert.strictEqual(A({ landuse: 'recreation_ground', sport: 'mtb' }), 'bikepark');
assert.strictEqual(A({ leisure: 'sports_centre', name: 'Downhill Park Szczyrk' }), 'downhill');
assert.strictEqual(A({ leisure: 'park', name: 'Park Miejski' }), null);
assert.strictEqual(A({ building: 'yes', shop: 'bicycle', leisure: 'sports_centre', name: 'Bike Park shop' }), null);
assert.strictEqual(A({ highway: 'pedestrian', area: 'yes', name: 'Bike Park' }), null);
assert.strictEqual(A({ name: 'Bike Park' }), null); // no area-type tag
assert.strictEqual(A({ leisure: 'sports_centre', name: 'Maraton MTB' }), null); // XC is not an area discipline
assert.strictEqual(A({ leisure: 'pitch', sport: 'soccer', name: 'Orlik' }), null);
// false positives seen in the Poland/Czechia import
assert.strictEqual(A({ leisure: 'track', name: 'Tor motocrossowy Enduro Stars w Mieroszowie' }), null);
assert.strictEqual(A({ leisure: 'sports_centre', sport: 'motocross', name: 'Enduro Park' }), null);
assert.strictEqual(A({ leisure: 'track', name: 'Motokrosová a enduro trať GreenRacing Vílanec' }), null);
assert.strictEqual(A({ landuse: 'winter_sports', name: 'Sjezdový svah Lopata' }), null);
assert.strictEqual(A({ landuse: 'winter_sports', name: 'Kačenčina sjezdovka' }), null);
assert.strictEqual(A({ leisure: 'park', name: 'Zjazd linowy' }), null);
assert.strictEqual(A({ leisure: 'park', name: 'Górka do zjazdu na sankach' }), null);
assert.strictEqual(A({ leisure: 'park', name: 'Zjazdowa Turnia' }), null);
assert.strictEqual(A({ leisure: 'track', name: 'Tor DH Milovice Trails' }), 'downhill');
assert.strictEqual(A({ leisure: 'track', name: 'Enduro Park Bembenik' }), 'enduro');
assert.strictEqual(A({ leisure: 'track', sport: 'cycling', name: 'Pumptrack Wawer' }), 'bikepark');

// square area 15.50..15.51 x 50.80..50.81 with a hole 15.502..15.504 x 50.802..50.804
const sq = (lon, lat, d) => [[lon, lat], [lon + d, lat], [lon + d, lat + d], [lon, lat + d], [lon, lat]];
const park = toArea({ id: 'way/1', tags: { leisure: 'sports_centre', sport: 'cycling', name: 'Bike Park Testowy' },
    geo: { type: 'MultiPolygon', coordinates: [[sq(15.50, 50.80, 0.01), sq(15.502, 50.802, 0.002)]] } });
assert.ok(park && park.discipline === 'bikepark');
const lineAt = (lat, lon, n, step = 0.001) => Array.from({ length: n }, (_, i) => [lat + i * step * 0.5, lon + i * step]);
const inside = lineAt(50.806, 15.501, 8);                 // all points in the park, outside the hole
const half = lineAt(50.806, 15.505, 10);                   // runs out of the park after half
const inHole = [[50.8025, 15.5025], [50.8030, 15.5030], [50.8035, 15.5035]];
const dw = (tags, lines) => { const r = disciplineOf({ type: 'way', id: 9, tags }, lines, [park]); return r && `${r.code}/${r.by}${r.area ? '/' + r.area : ''}`; };
assert.strictEqual(dw({ highway: 'path', 'mtb:scale': '1' }, [inside]), 'bikepark/area/Bike Park Testowy');
assert.strictEqual(dw({ highway: 'path', 'mtb:scale': '1' }, [half]), null);
assert.strictEqual(dw({ highway: 'path', 'mtb:scale': '1' }, [inHole]), null);
assert.strictEqual(dw({ highway: 'path', name: 'Czarna DH' }, [inside]), 'downhill/name'); // own hint wins
assert.strictEqual(dw({ highway: 'path', 'mtb:type': 'xc' }, [inside]), 'xc/tag');
const route = disciplineOf({ type: 'relation', id: 5, tags: { route: 'mtb', name: 'Pętla' } }, [inside], [park]);
assert.strictEqual(`${route.code}/${route.by}`, 'xc/route'); // official routes are not "in" a park

// Areas from Overpass: a closed way, and a multipolygon made of two open halves with a hole
const g = pts => pts.map(([lon, lat]) => ({ lat, lon }));
const ring = sq(16.00, 50.50, 0.01);
const overpass = [
    { type: 'way', id: 1, tags: { leisure: 'sports_centre', name: 'Bike Park Over' }, geometry: g(sq(15.50, 50.80, 0.01)) },
    { type: 'relation', id: 2, tags: { type: 'multipolygon', landuse: 'recreation_ground', name: 'Enduro Park Rel' }, members: [
        { type: 'way', ref: 21, role: 'outer', geometry: g(ring.slice(0, 3)) },
        { type: 'way', ref: 22, role: 'outer', geometry: g(ring.slice(2).reverse()) }, // reversed on purpose
        { type: 'way', ref: 23, role: 'inner', geometry: g(sq(16.002, 50.502, 0.002)) }] },
    { type: 'way', id: 3, tags: { leisure: 'park', name: 'Trail Garden' }, geometry: g(sq(15.0, 50.0, 0.01)) }, // no discipline
    { type: 'way', id: 10, tags: { highway: 'path', 'mtb:scale': '1', name: 'Hopki' }, geometry: g(inside.map(([lat, lon]) => [lon, lat])) },
    { type: 'way', id: 11, tags: { highway: 'path', 'mtb:scale': '2', name: 'Las' },
      geometry: g(lineAt(50.506, 16.001, 8).map(([lat, lon]) => [lon, lat])) }
];
const split = ts.splitAreas(overpass);
assert.deepStrictEqual(split.areas.map(a => `${a.id}:${a.discipline}`), ['way/1:bikepark', 'relation/2:enduro']);
assert.deepStrictEqual(split.trails.map(e => e.id), [10, 11]);
assert.strictEqual(split.areas[1].shape.polygons[0].length, 2); // outer + hole
const found = ts.processElements(split.trails, 'all', split.areas);
const byId = Object.fromEntries(found.trails.map(t => [t.id, t.discipline && `${t.discipline.code}/${t.discipline.by}/${t.discipline.area}`]));
assert.deepStrictEqual(byId, { 'way/10': 'bikepark/area/Bike Park Over', 'way/11': 'enduro/area/Enduro Park Rel' });

// The build script's area output (test/fixtures/sample-areas.osm -> .ndjson) loads as expected
const sample = path.join(__dirname, 'fixtures', 'sample-areas.ndjson');
const docs = fs.readFileSync(sample, 'utf8').trim().split('\n').map(l => toAreaDoc(JSON.parse(l), 'test')).filter(Boolean);
assert.deepStrictEqual(docs.map(d => `${d._id}:${d.discipline}:${d.name}`),
    ['way/1:bikepark:Bike Park Testowy', 'relation/100:enduro:Enduro Trails Testowe', 'way/8:bikepark:null']);
assert.strictEqual(docs[1].geo.coordinates[0].length, 2); // the hole survived

console.log('Discipline tests passed');

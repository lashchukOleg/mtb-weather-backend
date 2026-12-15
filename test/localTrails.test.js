// Preloaded trails: storage format and reading back (no database needed)
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const ts = require('../trailSearch');
const local = require('../localTrails');
const { toDoc } = require('../scripts/import-trails');

const pt = (lat, lon) => ({ lat, lon });
const line = (lat, lon, n, step = 0.001) => Array.from({ length: n }, (_, i) => pt(lat + i * step, lon + i * step));
const box = { s: 50, w: 16, n: 51, e: 17 };

// clipLine keeps the inside part plus one point on each side
const clipped = local.clipLine([[15.9, 50.5], [16.1, 50.5], [16.2, 50.5], [17.5, 50.5], [16.5, 50.6], [16.6, 50.6]], box);
assert.deepStrictEqual(clipped, [
    [pt(50.5, 15.9), pt(50.5, 16.1), pt(50.5, 16.2), pt(50.5, 17.5)],
    [pt(50.5, 17.5), pt(50.6, 16.5), pt(50.6, 16.6)]
]);
assert.deepStrictEqual(local.clipLine([[10, 10], [11, 11]], box), []);

// Circle polygon is closed and roughly the right size
const c = local.circlePolygon(50, 16, 10).coordinates[0];
assert.deepStrictEqual(c[0], c[c.length - 1]);
assert.ok(Math.abs(c[0][0] - 16) > 0.13 && Math.abs(c[0][0] - 16) < 0.15);

// Elements -> stored docs -> elements gives the same trails as Overpass data would
const elements = [
    { type: 'relation', id: 1, group: 'official', tags: { route: 'mtb', name: 'Loop', 'mtb:scale': '1' },
      members: [{ type: 'way', ref: 10, geometry: line(50.5, 16.5, 20) }, { type: 'way', ref: 11, geometry: line(50.6, 16.6, 10) }] },
    { type: 'way', id: 10, group: 'official', tags: { highway: 'path', 'mtb:scale': '1' }, geometry: line(50.5, 16.5, 20) },
    { type: 'way', id: 20, group: 'official', tags: { highway: 'path', 'mtb:scale': '3', name: 'Rocky' }, geometry: line(50.7, 16.5, 5) },
    { type: 'way', id: 30, group: 'all', tags: { highway: 'track', bicycle: 'yes' }, geometry: line(50.8, 16.5, 9) }
];
const direct = ts.processElements(elements, 'all');
const docs = elements.map(e => toDoc(e, 'test'));
assert.strictEqual(docs[0]._id, 'relation/1');
assert.deepStrictEqual(docs[0].refs, [10, 11]);
assert.strictEqual(docs[0].geo.type, 'MultiLineString');
assert.deepStrictEqual(docs[1].geo.coordinates[0], [16.5, 50.5]);
const back = docs.flatMap(d => local.toElements(d, box));
const viaDb = ts.processElements(back, 'all');
assert.deepStrictEqual(viaDb.trails.map(t => [t.id, t.name, t.lengthKm]), direct.trails.map(t => [t.id, t.name, t.lengthKm]));

// A way leaving and re-entering the search box keeps both pieces
const wiggle = toDoc({ type: 'way', id: 40, group: 'official', tags: { highway: 'path', 'mtb:scale': '2', name: 'Border' },
    geometry: [pt(50.5, 16.9), pt(50.5, 16.95), pt(50.5, 17.3), pt(50.6, 16.95), pt(50.6, 16.9)] }, 'test');
const parts = local.toElements(wiggle, box);
assert.strictEqual(parts.length, 2);

// The build script's sample output matches what the importer expects
const sample = path.join(__dirname, 'fixtures', 'sample-trails.ndjson');
if (fs.existsSync(sample)) {
    const els = fs.readFileSync(sample, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    const r = ts.processElements(els.flatMap(e => local.toElements(toDoc(e, 'test'), { s: 50, w: 16, n: 51, e: 17 })), 'all');
    assert.deepStrictEqual(r.trails.map(t => t.id), ['relation/100', 'way/11']);
}

console.log('Local trail tests passed');

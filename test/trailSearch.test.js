// Run with: npm test  (no network needed)
const assert = require('assert');
const ts = require('../trailSearch');

const line = (lat, lon, n) => Array.from({ length: n }, (_, i) => ({ lat: lat + i * 0.001, lon: lon + i * 0.001 }));

const elements = [
    { type: 'relation', id: 1, tags: { route: 'mtb', name: 'Official loop', 'mtb:scale': '1' },
      members: [{ type: 'way', ref: 10, geometry: line(50, 15, 20) }] },
    { type: 'way', id: 10, tags: { highway: 'path', 'mtb:scale': '1' }, geometry: line(50, 15, 20) },          // part of relation
    { type: 'way', id: 20, tags: { highway: 'path', 'mtb:scale': '3', name: 'Rocky' }, geometry: line(50.1, 15, 5) },
    { type: 'way', id: 21, tags: { highway: 'path', 'mtb:scale': '3', name: 'Rocky' }, geometry: line(50.2, 15, 5) }, // same trail, split
    { type: 'way', id: 30, tags: { highway: 'path', 'mtb:scale': '2', bicycle: 'no' }, geometry: line(50.3, 15, 5) }, // forbidden
    { type: 'way', id: 31, tags: { highway: 'track', access: 'private' }, geometry: line(50.3, 15, 9) },              // private
    { type: 'way', id: 40, tags: { highway: 'track', bicycle: 'yes' }, geometry: line(50.4, 15, 2) },                 // too short
    { type: 'way', id: 41, tags: { highway: 'track', bicycle: 'designated' }, geometry: line(50.5, 15, 8) },
    { type: 'relation', id: 2, tags: { route: 'mtb', state: 'proposed', name: 'Planned' },
      members: [{ type: 'way', ref: 99, geometry: line(51, 15, 5) }] }                                                 // not built yet
];

const r = ts.processElements(elements, 'all');
const ids = r.trails.map(t => t.id);

assert.deepStrictEqual(ids, ['relation/1', 'way/20', 'way/41']);
assert.strictEqual(r.trails[0].kind, 'Official MTB route');
assert.strictEqual(r.trails[0].difficulty.level, 'medium');
assert.strictEqual(r.trails[1].lines.length, 2, 'split pieces of one named trail are merged');
assert.strictEqual(r.trails[2].name, 'Unnamed bike-allowed forest/field track #1');
assert.ok(r.trails[0].lengthKm > 2 && r.trails[0].lengthKm < 3);

assert.strictEqual(ts.bikeAllowed({ highway: 'path', access: 'no', bicycle: 'yes' }), true);
assert.strictEqual(ts.bikeAllowed({ highway: 'path', mtb: 'no' }), false);
assert.strictEqual(ts.difficultyOf({ 'mtb:scale': '2+' }).level, 'hard');
assert.strictEqual(ts.difficultyOf({ 'mtb:scale:imba': '0' }).level, 'easy');

const official = ts.processElements(elements, 'official');
assert.ok(official.trails.some(t => t.id === 'way/41'), 'mode only affects the query, not filtering of explicit paths');

console.log('All trail search tests passed');

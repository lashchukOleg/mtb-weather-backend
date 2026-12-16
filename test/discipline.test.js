// Discipline guess from OSM tags and names: run with `npm test`
const assert = require('assert');
const { disciplineOf } = require('../trailSearch');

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

console.log('Discipline tests passed');

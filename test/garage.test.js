// Bikes: what the server accepts (no database needed)
const assert = require('assert');
const { cleanBike } = require('../garage');

const ID = 'abcdef1234';
const good = { name: '  My   enduro ', frame: 'trek-slash', type: 'fs', rear: 170, fork: 'fox-38', travel: 170, shock: '', front: 'mx-assegai', back: 'any-gravity' };

assert.deepStrictEqual(cleanBike(ID, good), { id: ID, name: 'My enduro', frame: 'trek-slash', type: 'fs', rear: 170, fork: 'fox-38', travel: 170, shock: '', front: 'mx-assegai', back: 'any-gravity' });
// unknown fields are dropped, missing ones get a neutral value
assert.deepStrictEqual(cleanBike(ID, { frame: 'custom', admin: true, $set: 1, id: 'other' }), { id: ID, name: '', frame: 'custom', type: 'ht', fork: '', shock: '', front: '', back: '', rear: 0, travel: 0 });
assert.strictEqual(cleanBike(ID, { ...good, name: 'x'.repeat(500) }).name.length, 40);

for (const body of [null, 'text', {}, { frame: '' }, { frame: { $gt: '' } }, { frame: 'a b' }, { frame: '<b>' }, { ...good, fork: { $ne: 1 } }, { ...good, shock: 'X'.repeat(100) },
    { ...good, travel: '170' }, { ...good, travel: -1 }, { ...good, rear: 1e9 }, { ...good, rear: 1.5 }, { ...good, travel: NaN }]) {
    assert.strictEqual(cleanBike(ID, body), null, JSON.stringify(body));
}
for (const id of [undefined, '', 'short', 'has space 12', '$where12345', 'a'.repeat(33)]) assert.strictEqual(cleanBike(id, good), null, String(id));

console.log('garage: ok');

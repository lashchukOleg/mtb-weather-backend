// Nicknames, reviews and trails sent by riders: what the server accepts (no database needed)
const assert = require('assert');
const { cleanNick, cleanText, isModerator } = require('../people');
const { cleanReview, isTrailId, sumRatings } = require('../reviews');
const { cleanTrail, cleanLine, formatTrail, mergeTrails, LIMITS } = require('../userTrails');
const { processElements } = require('../trailSearch');

// ===== Nicknames =====
assert.strictEqual(cleanNick('  Łukasz   z Gór '), 'Łukasz z Gór');
assert.strictEqual(cleanNick('rider_77'), 'rider_77');
assert.strictEqual(cleanNick(''), '');
for (const bad of [undefined, null, 5, {}, 'a', 'x'.repeat(25), 'me@example.com', '<b>nick</b>', 'Admin', 'Moderator 2', 'MTB Weather', '-dash', '🚵🚵']) {
    assert.strictEqual(cleanNick(bad), null, String(bad));
}
process.env.MODERATORS = ' boss@example.com, Second@example.com ';
assert(isModerator({ email: 'boss@example.com', verified: true }) && isModerator({ email: 'second@example.com', verified: true }));
assert(!isModerator({ email: 'boss@example.com' }) && !isModerator({ email: 'boss@example.com', verified: false }), 'only a confirmed email');
assert(!isModerator({ email: 'other@example.com', verified: true }) && !isModerator(null) && !isModerator({}));
process.env.MODERATORS = '';
assert(!isModerator({ email: '', verified: true }) && !isModerator({ email: 'boss@example.com', verified: true }));

// ===== Reviews =====
assert.strictEqual(cleanText(' a \r\n\r\n\r\n\r\n  b\u202e\u0000c ', 500), 'a\n\nb c');
assert.deepStrictEqual(cleanReview({ stars: 4, text: ' Super  flow ', name: 'Trasa\n1', city: 'Karpacz', user: 'x', reports: [] }), { stars: 4, text: 'Super flow', trailName: 'Trasa 1', city: 'Karpacz' });
assert.strictEqual(cleanReview({ stars: 5, text: 'x'.repeat(900) }).text.length, 500);
assert.strictEqual(cleanReview({ stars: 3, text: { $ne: 1 } }).text, '');
for (const stars of [0, 6, 4.5, '5', null, undefined, NaN, { $gt: 0 }]) assert.strictEqual(cleanReview({ stars }), null, String(stars));
assert.strictEqual(cleanReview(null), null);
assert(isTrailId('way/12') && isTrailId('relation/9972917') && isTrailId('user/65a1b2c3d4e5f60718293a4b'));
for (const id of ['node/1', 'way/', 'way/1a', 'user/12', 'user/65A1B2C3D4E5F60718293A4B', '', undefined, 'way/1\n', { $ne: 1 }]) assert(!isTrailId(id), String(id));
const groups = new Map([['way/1', { count: 2, sum: 9 }], ['way/3', { count: 1, sum: 1 }]]);
assert.deepStrictEqual(sumRatings(['way/1', 'way/2', 'way/3', 'way/1'], groups), { avg: 3.3, count: 3 });
assert.strictEqual(sumRatings(['way/9'], groups), null);

// ===== Trails =====
const line = [[50.78, 15.75], [50.781, 15.752], [50.781, 15.752], [50.783, 15.756]];
const good = { name: ' Nowa  trasa ', town: 'Karpacz', access: 'signed', own: true, scale: 2, discipline: 'enduro', description: 'Opis', line };
const { trail } = cleanTrail(good);
assert.deepStrictEqual({ ...trail, geo: trail.geo.coordinates }, { name: 'Nowa trasa', town: 'Karpacz', access: 'signed', scale: 2, discipline: 'enduro', description: 'Opis', lengthKm: 0.5, geo: [[15.75, 50.78], [15.752, 50.781], [15.756, 50.783]] });
assert.strictEqual(cleanTrail({ ...good, scale: null, discipline: 'x', status: 'approved' }).trail.scale, undefined);
assert.strictEqual(cleanTrail({ ...good, status: 'approved' }).trail.status, undefined, 'a rider cannot approve');
for (const [change, error] of [[{ name: 'ab' }, 'TRAIL_FIELDS'], [{ town: '' }, 'TRAIL_FIELDS'], [{ access: 'x' }, 'TRAIL_FIELDS'], [{ own: 'true' }, 'TRAIL_FIELDS'], [{ scale: 6 }, 'TRAIL_FIELDS'],
    [{ line: null }, 'TRAIL_LINE'], [{ line: [[50, 15]] }, 'TRAIL_LINE'], [{ line: [[50, 15], [51, 15]] }, 'TRAIL_LINE'], [{ line: [[50.78, 15.75], [50.7801, 15.75]] }, 'TRAIL_LENGTH']]) {
    assert.strictEqual(cleanTrail({ ...good, ...change }).error, error, JSON.stringify(change));
}
assert.strictEqual(cleanTrail(null).error, 'TRAIL_FIELDS');
for (const bad of [[[NaN, 1], [1, 1]], [['50', 15], [50, 15.001]], [[91, 0], [91, 0.01]], [[1, 1], [1, 1]], [[1, 1, 1], [1, 1.001, 1]], new Array(LIMITS.points + 1).fill([1, 1]), 'x', { length: 3 }]) {
    assert.strictEqual(cleanLine(bad), null);
}

const doc = { ...trail, _id: '65a1b2c3d4e5f60718293a4b', author: 'secret' };
const shown = formatTrail(doc, 'Ola');
assert.strictEqual(shown.id, 'user/65a1b2c3d4e5f60718293a4b');
assert.strictEqual(shown.difficulty.scale, 'S2');
assert.deepStrictEqual(shown.discipline, { code: 'enduro', by: 'author' });
assert.deepStrictEqual(shown.lines[0][0], [50.78, 15.75]);
assert(!JSON.stringify(shown).includes('secret'), 'the author\'s id is not shown');
assert.strictEqual(formatTrail({ ...doc, scale: undefined, discipline: undefined, name: 'Zjazd DH' }).difficulty.level, 'unknown');
assert.deepStrictEqual(formatTrail({ ...doc, discipline: undefined, name: 'Zjazd DH' }).discipline, { code: 'downhill', by: 'name' });

const found = { total: 3, count: 2, trails: [{ id: 'relation/1', official: true }, { id: 'way/2', official: false }] };
const merged = mergeTrails(found, [shown]);
assert.deepStrictEqual(merged.trails.map(t => t.id), ['relation/1', shown.id, 'way/2']);
assert.deepStrictEqual([merged.total, merged.count, found.trails.length], [4, 3, 2], 'the cached result stays as it was');

// A trail made of several OSM ways lists all of them
const way = (id, lat) => ({ type: 'way', id, tags: { name: 'Długa', highway: 'path', 'mtb:scale': '1' }, geometry: [{ lat, lon: 15 }, { lat: lat + 0.01, lon: 15 }] });
const [long] = processElements([way(5, 50), way(6, 50.01), way(7, 50.02)], 'all').trails;
assert.deepStrictEqual([long.id, long.parts], ['way/5', ['way/5', 'way/6', 'way/7']]);

console.log('riders: ok');

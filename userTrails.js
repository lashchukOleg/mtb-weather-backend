// Trails sent in by riders. A new one waits ("pending") until a moderator approves it; only then it is
// shown on the map. They are kept apart from the OpenStreetMap trails, so an import never touches them.
const mongoose = require('mongoose');
const { cleanText, oneLine, handle, refuse, nicksOf } = require('./people');
const { difficultyOf, lengthOf, haversineKm } = require('./trailSearch');
const { disciplineOf } = require('./discipline');
const { circlePolygon } = require('./localTrails');

const DISCIPLINES = ['downhill', 'enduro', 'xc', 'bikepark'];
const ACCESS = ['signed', 'public', 'park', 'owner']; // why riding there is allowed
const REASONS = ['access', 'duplicate', 'inaccurate', 'other'];
const LIMITS = { points: 2000, minKm: 0.1, maxKm: 100, gapKm: 2, perDay: 5, pending: 10 };

const trailSchema = new mongoose.Schema({
    author: { type: mongoose.Schema.Types.ObjectId, required: true, index: true },
    name: { type: String, required: true },
    town: { type: String, required: true }, // nearest town: opens the trail on the map
    geo: { type: { type: String, enum: ['LineString'] }, coordinates: { type: [[Number]], default: undefined } },
    lengthKm: Number,
    scale: Number, // S0-S5, missing = the author does not know
    discipline: String,
    access: String,
    description: { type: String, default: '' },
    status: { type: String, enum: ['pending', 'approved', 'rejected'], default: 'pending', index: true },
    reason: String, // why it was rejected: one of REASONS and the moderator's own words
    note: String,
    createdAt: { type: Date, default: Date.now },
    decidedAt: Date
});
trailSchema.index({ geo: '2dsphere' });
const UserTrail = mongoose.model('UserTrail', trailSchema, 'user_trails');

const isObjectId = value => /^[0-9a-f]{24}$/.test(value);
const idOf = trailId => (/^user\/[0-9a-f]{24}$/.test(trailId) ? trailId.slice(5) : null);
const round = n => Math.round(n * 1e5) / 1e5;

// [[lat, lon], ...] -> clean line, or null
function cleanLine(value) {
    if (!Array.isArray(value) || value.length < 2 || value.length > LIMITS.points) return null;
    const line = [];
    for (const p of value) {
        if (!Array.isArray(p) || p.length !== 2 || !p.every(Number.isFinite) || Math.abs(p[0]) > 85 || Math.abs(p[1]) > 180) return null;
        const point = [round(p[0]), round(p[1])];
        const last = line[line.length - 1];
        if (last && last[0] === point[0] && last[1] === point[1]) continue;
        if (last && haversineKm(last, point) > LIMITS.gapKm) return null;
        line.push(point);
    }
    return line.length > 1 ? line : null;
}

// Returns { trail } or { error }
function cleanTrail(body) {
    const b = body && typeof body === 'object' ? body : {};
    const name = oneLine(b.name).slice(0, 80).trim();
    const town = oneLine(b.town).slice(0, 100).trim();
    if (name.length < 3 || town.length < 2 || !ACCESS.includes(b.access) || b.own !== true) return { error: 'TRAIL_FIELDS' };
    const line = cleanLine(b.line);
    if (!line) return { error: 'TRAIL_LINE' };
    const lengthKm = Math.round(lengthOf([line]) * 10) / 10;
    if (lengthKm < LIMITS.minKm || lengthKm > LIMITS.maxKm) return { error: 'TRAIL_LENGTH' };
    if (b.scale !== null && b.scale !== undefined && !(Number.isInteger(b.scale) && b.scale >= 0 && b.scale <= 5)) return { error: 'TRAIL_FIELDS' };
    return {
        trail: {
            name, town, lengthKm, access: b.access,
            scale: b.scale ?? undefined,
            discipline: DISCIPLINES.includes(b.discipline) ? b.discipline : undefined,
            description: cleanText(b.description, 500),
            geo: { type: 'LineString', coordinates: line.map(([lat, lon]) => [lon, lat]) }
        }
    };
}

const lineOf = doc => doc.geo.coordinates.map(([lon, lat]) => [lat, lon]);

// Stored document -> the same shape as the trails from OpenStreetMap
function formatTrail(doc, nick) {
    const line = lineOf(doc);
    return {
        id: `user/${doc._id}`,
        name: doc.name,
        kind: 'Added by a rider',
        kindCode: 'user',
        official: false,
        difficulty: difficultyOf({ 'mtb:scale': doc.scale }),
        discipline: doc.discipline ? { code: doc.discipline, by: 'author' } : disciplineOf({ type: 'way', tags: { name: doc.name } }, [line]),
        lengthKm: doc.lengthKm,
        surface: null, network: null, website: null, osmUrl: null,
        description: doc.description || null,
        author: nick || null,
        center: line[Math.floor(line.length / 2)],
        lines: [line]
    };
}

async function near(User, lat, lon, radiusKm) {
    const docs = await UserTrail.find({
        status: 'approved',
        geo: { $geoIntersects: { $geometry: circlePolygon(lat, lon, radiusKm) } }
    }).sort({ decidedAt: -1 }).limit(100).lean();
    if (!docs.length) return [];
    const nicks = await nicksOf(User, docs.map(d => d.author));
    return docs.map(d => formatTrail(d, nicks.get(String(d.author))));
}

// Riders' trails come after the official routes in the list
function mergeTrails(found, added) {
    if (!added.length) return found;
    const at = found.trails.filter(t => t.official).length;
    return {
        ...found,
        total: found.total + added.length,
        count: found.count + added.length,
        trails: [...found.trails.slice(0, at), ...added, ...found.trails.slice(at)]
    };
}

// The author's own trail cannot be reviewed, and neither can one that is not on the map
async function reviewable(trailId, userId) {
    if (!trailId.startsWith('user/')) return true;
    return !!await UserTrail.exists({ _id: idOf(trailId), status: 'approved', author: { $ne: userId } });
}

function addRoutes(app, { User, requireAuth, requireModerator, onRemoved }) {
    const summary = d => ({
        id: `user/${d._id}`, name: d.name, town: d.town, lengthKm: d.lengthKm, level: difficultyOf({ 'mtb:scale': d.scale }).level,
        scale: d.scale === undefined ? null : `S${d.scale}`, status: d.status, reason: d.reason || null, note: d.note || '', date: d.createdAt
    });

    app.get('/api/user-trails', requireAuth, handle(async (req, res) => {
        const docs = await UserTrail.find({ author: req.userId }).sort({ createdAt: -1 }).limit(200).select('-geo').lean();
        res.json(docs.map(summary));
    }));

    app.post('/api/user-trails', requireAuth, handle(async (req, res) => {
        const { trail, error } = cleanTrail(req.body);
        if (error) return refuse(res, 400, error, 'Invalid trail');
        const [today, waiting] = await Promise.all([
            UserTrail.countDocuments({ author: req.userId, createdAt: { $gt: new Date(Date.now() - 24 * 3600 * 1000) } }),
            UserTrail.countDocuments({ author: req.userId, status: 'pending' })
        ]);
        if (today >= LIMITS.perDay || waiting >= LIMITS.pending) return refuse(res, 429, 'TRAILS_TOO_MANY', 'Too many trails sent');
        const doc = await UserTrail.create({ ...trail, author: req.userId });
        res.status(201).json(summary(doc.toObject()));
    }));

    app.delete('/api/user-trails/:id', requireAuth, handle(async (req, res) => {
        if (!isObjectId(req.params.id)) return refuse(res, 400, 'TRAIL_FIELDS', 'Invalid trail');
        const done = await UserTrail.deleteOne({ _id: req.params.id, author: req.userId });
        if (done.deletedCount) await onRemoved(`user/${req.params.id}`);
        res.json({ ok: true });
    }));

    app.post('/api/moderation/trails/:id', requireModerator, handle(async (req, res) => {
        const { status, reason, note } = req.body || {};
        if (!isObjectId(req.params.id) || !['approved', 'rejected'].includes(status) || (status === 'rejected' && !REASONS.includes(reason))) {
            return refuse(res, 400, 'TRAIL_FIELDS', 'Invalid request');
        }
        const change = { $set: { status, decidedAt: new Date() } };
        if (status === 'approved') change.$unset = { reason: 1, note: 1 };
        else Object.assign(change.$set, { reason, note: cleanText(note, 200) });
        const done = await UserTrail.updateOne({ _id: req.params.id }, change);
        if (!done.matchedCount) return refuse(res, 404, 'TRAIL_GONE', 'The author has withdrawn this trail');
        res.json({ ok: true });
    }));
}

// For a rider who deletes the account. Without `published` the trails that are on the map stay there unsigned.
async function removeOfAuthor(author, published, onRemoved) {
    const docs = await UserTrail.find({ author, ...(published ? {} : { status: { $ne: 'approved' } }) }).select('_id').lean();
    await UserTrail.deleteMany({ _id: { $in: docs.map(d => d._id) } });
    for (const d of docs) await onRemoved(`user/${d._id}`);
}

const countPending = () => UserTrail.countDocuments({ status: 'pending' });

// For the moderator: the oldest waiting trails with their lines, and what is on the map now
async function listForModerator(User) {
    const [waiting, published] = await Promise.all([
        UserTrail.find({ status: 'pending' }).sort({ createdAt: 1 }).limit(10).lean(),
        UserTrail.find({ status: 'approved' }).sort({ decidedAt: -1 }).limit(100).select('-geo').lean()
    ]);
    const nicks = await nicksOf(User, [...waiting, ...published].map(d => d.author));
    const card = d => ({
        id: String(d._id), name: d.name, town: d.town, lengthKm: d.lengthKm, scale: d.scale ?? null, discipline: d.discipline || null,
        access: d.access, description: d.description, nick: nicks.get(String(d.author)) || '', date: d.createdAt
    });
    return { waiting: waiting.map(d => ({ ...card(d), line: lineOf(d) })), published: published.map(card) };
}

module.exports = { addRoutes, removeOfAuthor, near, mergeTrails, reviewable, cleanTrail, cleanLine, formatTrail, countPending, listForModerator, LIMITS };

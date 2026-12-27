// Reviews of trails: 1-5 stars and an optional text, one per rider and trail.
const mongoose = require('mongoose');
const { cleanText, oneLine, handle, refuse, cardsOf } = require('./people');

const TRAIL_ID = /^(?:(?:way|relation)\/\d{1,15}|user\/[0-9a-f]{24})$/;
const MAX_TEXT = 500;
const MAX_PER_DAY = 30;
const MAX_IDS = 60;

const reviewSchema = new mongoose.Schema({
    trail: { type: String, required: true }, // the trail's id in the search results
    trailName: String, // for the moderator, and to find the trail if its OSM id ever changes
    city: String,
    user: { type: mongoose.Schema.Types.ObjectId, required: true },
    stars: { type: Number, required: true },
    text: { type: String, default: '' },
    reports: { type: [mongoose.Schema.Types.ObjectId], default: [] }, // riders who reported it
    kept: { type: Boolean, default: false }, // the moderator has read the reported text and left it
    createdAt: { type: Date, default: Date.now },
    updatedAt: { type: Date, default: Date.now }
});
reviewSchema.index({ trail: 1, user: 1 }, { unique: true });
reviewSchema.index({ user: 1, createdAt: 1 });
const Review = mongoose.model('Review', reviewSchema, 'reviews');

const isTrailId = value => typeof value === 'string' && TRAIL_ID.test(value);
const isObjectId = value => /^[0-9a-f]{24}$/.test(value);

// Returns a clean review, or null when the data is not a review
function cleanReview(body) {
    const b = body && typeof body === 'object' ? body : {};
    if (!Number.isInteger(b.stars) || b.stars < 1 || b.stars > 5) return null;
    return { stars: b.stars, text: cleanText(b.text, MAX_TEXT), trailName: oneLine(b.name).slice(0, 200), city: oneLine(b.city).slice(0, 100) };
}

// A trail built from several OSM ways can be found under any of them, so its ratings are added up
function sumRatings(ids, groups) {
    let count = 0;
    let sum = 0;
    for (const id of new Set(ids)) {
        const g = groups.get(id);
        if (g) { count += g.count; sum += g.sum; }
    }
    return count ? { avg: Math.round(sum / count * 10) / 10, count } : null;
}

async function ratingGroups(ids) {
    const rows = await Review.aggregate([
        { $match: { trail: { $in: ids } } },
        { $group: { _id: '$trail', count: { $sum: 1 }, sum: { $sum: '$stars' } } }
    ]);
    return new Map(rows.map(r => [r._id, r]));
}

const idsOf = trail => [trail.id, ...(trail.parts || [])];

// Search results with `rating` added. The given trails are cached by the search, so they are copied.
async function withRatings(trails) {
    if (!trails.length) return trails;
    const groups = await ratingGroups([...new Set(trails.flatMap(idsOf))]);
    return trails.map(t => {
        const rating = sumRatings(idsOf(t), groups);
        return rating ? { ...t, rating } : t;
    });
}

// reviewable(trailId, userId) -> false when this rider may not review this trail (see userTrails.js)
function addRoutes(app, { User, requireAuth, optionalAuth, requireModerator, reviewable, removePhotos }) {
    async function sendReviews(res, ids, userId) {
        const [groups, latest, own] = await Promise.all([
            ratingGroups(ids),
            Review.find({ trail: { $in: ids } }).sort({ updatedAt: -1 }).limit(50).lean(),
            userId ? Review.findOne({ trail: { $in: ids }, user: userId }).sort({ updatedAt: -1 }).lean() : null
        ]);
        const others = latest.filter(r => String(r.user) !== String(userId));
        const card = await cardsOf(User, others.map(r => r.user));
        res.json({
            ...(sumRatings(ids, groups) || { avg: null, count: 0 }),
            mine: own ? { trail: own.trail, stars: own.stars, text: own.text, date: own.updatedAt } : null,
            canReview: userId ? (await Promise.all(ids.map(id => reviewable(id, userId)))).every(Boolean) : true,
            reviews: others.map(r => ({
                id: String(r._id), stars: r.stars, text: r.text, ...card(r.user), date: r.updatedAt,
                reported: !!userId && r.reports.some(id => String(id) === String(userId))
            }))
        });
    }

    // GET /api/reviews?trail=way/1,way/2 (all parts of one trail)
    app.get('/api/reviews', optionalAuth, handle(async (req, res) => {
        const ids = String(req.query.trail || '').split(',').slice(0, MAX_IDS);
        if (!ids.every(isTrailId)) return refuse(res, 400, 'BAD_REVIEW', 'Invalid trail');
        await sendReviews(res, ids, req.userId);
    }));

    app.put('/api/reviews/:type/:id', requireAuth, handle(async (req, res) => {
        const trail = `${req.params.type}/${req.params.id}`;
        const review = cleanReview(req.body);
        if (!isTrailId(trail) || !review) return refuse(res, 400, 'BAD_REVIEW', 'Invalid review');
        if (!await reviewable(trail, req.userId)) return refuse(res, 403, 'OWN_TRAIL', 'You cannot review this trail');

        const mine = { trail, user: req.userId };
        const before = await Review.findOne(mine).select('text').lean();
        if (!before) {
            const today = await Review.countDocuments({ user: req.userId, createdAt: { $gt: new Date(Date.now() - 24 * 3600 * 1000) } });
            if (today >= MAX_PER_DAY) return refuse(res, 429, 'TOO_MANY', 'Too many reviews today');
        }
        const set = { ...review, updatedAt: new Date() };
        if (before && before.text !== review.text) Object.assign(set, { reports: [], kept: false }); // a new text can be reported again
        const save = () => Review.updateOne(mine, { $set: set }, { upsert: true });
        // two clicks at once: the second insert meets the first one and becomes an update
        await save().catch(e => { if (e.code === 11000) return save(); throw e; });
        res.json({ ok: true });
    }));

    app.delete('/api/reviews/:type/:id', requireAuth, handle(async (req, res) => {
        const trail = `${req.params.type}/${req.params.id}`;
        if (!isTrailId(trail)) return refuse(res, 400, 'BAD_REVIEW', 'Invalid trail');
        await Review.deleteOne({ trail, user: req.userId });
        res.json({ ok: true });
    }));

    app.post('/api/reviews/:id/report', requireAuth, handle(async (req, res) => {
        if (!isObjectId(req.params.id)) return refuse(res, 400, 'BAD_REVIEW', 'Invalid review');
        await Review.updateOne({ _id: req.params.id, user: { $ne: req.userId }, kept: { $ne: true } }, { $addToSet: { reports: req.userId } });
        res.json({ ok: true });
    }));

    app.post('/api/moderation/reviews/:id', requireModerator, handle(async (req, res) => {
        const { action } = req.body || {};
        if (!isObjectId(req.params.id) || !['keep', 'remove', 'profile'].includes(action)) return refuse(res, 400, 'BAD_REVIEW', 'Invalid request');
        if (action === 'remove') await Review.deleteOne({ _id: req.params.id });
        else if (action === 'profile') { // clears what the author shows to others; the review itself still waits
            const review = await Review.findById(req.params.id).select('user').lean();
            if (review) {
                await User.updateOne({ _id: review.user }, { $unset: { nick: 1, nickKey: 1, photo: 1, about: 1 } });
                await removePhotos(review.user);
            }
        } else await Review.updateOne({ _id: req.params.id }, { $set: { reports: [], kept: true } });
        res.json({ ok: true });
    }));
}

const REPORTED = { 'reports.0': { $exists: true } };
const countReported = () => Review.countDocuments(REPORTED);

async function listReported(User) {
    const rows = await Review.find(REPORTED).sort({ updatedAt: 1 }).limit(50).lean();
    const card = await cardsOf(User, rows.map(r => r.user));
    return rows.map(r => ({
        id: String(r._id), trail: r.trail, name: r.trailName, city: r.city, stars: r.stars, text: r.text,
        ...card(r.user), date: r.updatedAt, reports: r.reports.length
    }));
}

const removeOfTrail = trail => Review.deleteMany({ trail });
const removeOfUser = userId => Review.deleteMany({ user: userId });
// A new nickname, photo or description can be reported again, even next to a review that was left once
const profileChanged = userId => Review.updateMany({ user: userId, kept: true }, { $set: { kept: false } });

module.exports = { addRoutes, removeOfUser, profileChanged, withRatings, sumRatings, cleanReview, isTrailId, countReported, listReported, removeOfTrail };

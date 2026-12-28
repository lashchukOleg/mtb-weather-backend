const express = require('express');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');
const cors = require('cors');
require('dotenv').config();

const trailSearch = require('./trailSearch');
const garage = require('./garage');
const people = require('./people');
const accounts = require('./accounts');
const photos = require('./photos');
const { checkMail } = require('./mailer');
const reviews = require('./reviews');
const userTrails = require('./userTrails');

const app = express();

app.use(cors()); // allows the frontend (Netlify) to call the backend
app.use(express.json());

// ===== Config =====
const dbURI = process.env.MONGODB_URI;
const JWT_SECRET = process.env.JWT_SECRET || 'default_secret_key';
if (!process.env.JWT_SECRET) {
    console.warn('WARNING: JWT_SECRET is not set. Set it in the Render environment, otherwise tokens can be forged.');
}

const connecting = mongoose.connect(dbURI)
    .then(() => console.log('Connected to MongoDB Atlas'))
    .catch(err => console.error('MongoDB connection error:', err.message));
// Render wakes the server up with a visitor already waiting. Without the database the search would
// miss the imported trails and ask Overpass, so it waits for the first connection, but not for long.
const databaseReady = Promise.race([connecting, new Promise(done => setTimeout(done, 10000).unref())]);

// ===== Models =====
const favoriteSchema = new mongoose.Schema({
    osmId: { type: String, required: true }, // e.g. "relation/123" or "way/456"
    name: { type: String, required: true },
    kind: String,
    kindCode: String,
    difficulty: String,
    level: String,
    lengthKm: Number,
    lat: Number,
    lon: Number,
    city: String,
    addedAt: { type: Date, default: Date.now }
}, { _id: false });

const userSchema = new mongoose.Schema({
    email: { type: String, required: true, unique: true },
    password: { type: String, required: true },
    verified: { type: Boolean, default: false }, // the email was confirmed with a code; without it nobody can sign in
    sessions: { type: Number, default: 0 }, // goes up with every new password, which ends the older sessions
    nick: String, // public name; missing in some older accounts
    nickKey: { type: String, unique: true, sparse: true }, // the nickname in lower case: two riders cannot share it
    photo: String, // public: id of the picture in photos.js
    about: String, // public
    city: String, // only for the rider: opens on the map
    favorites: { type: [favoriteSchema], default: [] },
    garage: { type: garage.garageSchema, default: () => ({}) }
});
userSchema.index({ email: 1 }, { name: 'email_any_case', collation: { locale: 'en', strength: 2 } });
const User = mongoose.model('User', userSchema);

// ===== Auth helpers =====
function signToken(user) {
    return jwt.sign({ userId: user._id, v: user.sessions || 0 }, JWT_SECRET, { expiresIn: '30d' });
}

// The signed-in rider's id, or null: no token, an old one, a changed password, a deleted or unconfirmed account
async function sessionOf(req) {
    const token = req.headers.authorization?.split(' ')[1];
    if (!token) return null;
    let session;
    try {
        session = jwt.verify(token, JWT_SECRET);
    } catch (e) {
        return null;
    }
    const user = await User.findById(session.userId).select('verified sessions').lean();
    return user && user.verified && (user.sessions || 0) === (session.v || 0) ? session.userId : null;
}

async function requireAuth(req, res, next) {
    try {
        req.userId = await sessionOf(req);
    } catch (e) {
        console.error('Session check error:', e.message);
        return res.status(500).json({ code: 'SERVER', message: 'Server error' });
    }
    if (!req.userId) return res.status(401).json({ message: 'Please log in' });
    next();
}

// For pages that anyone can read: req.userId is set only for a signed-in rider
async function optionalAuth(req, res, next) {
    req.userId = await sessionOf(req).catch(() => null) || undefined;
    next();
}

function requireModerator(req, res, next) {
    requireAuth(req, res, async () => {
        const user = await User.findById(req.userId).select('email verified').lean().catch(() => null);
        if (!people.isModerator(user)) return res.status(403).json({ message: 'Moderators only' });
        next();
    });
}

// ===== Health =====
app.get('/', (req, res) => res.json({ status: 'ok' }));

// ===== Trail search (OpenStreetMap) =====
// GET /api/trails/search?city=Zakopane&radius=10&mode=official|all&lang=en|pl
app.get('/api/trails/search', async (req, res) => {
    const city = String(req.query.city || '').trim();
    if (!city) return res.status(400).json({ code: 'CITY_REQUIRED', message: 'Enter a city name' });
    if (city.length > 100) return res.status(400).json({ message: 'City name is too long' });

    const radiusKm = Math.min(Math.max(Number(req.query.radius) || 10, 1), 25);
    const mode = req.query.mode === 'all' ? 'all' : 'official';
    const lang = req.query.lang === 'pl' ? 'pl' : 'en'; // language of place names

    try {
        await databaseReady;
        const result = await trailSearch.searchByCity(city, radiusKm, mode, lang);
        res.json(await withRiders(result));
    } catch (err) {
        console.error('Trail search error:', err.message);
        res.status(err.status || 502).json({
            code: err.code || 'TRAILS_FAILED',
            message: err.publicMessage || 'Trail search failed, please try again in a minute',
            detail: err.detail // which trail servers failed and why, for debugging
        });
    }
});

// Adds what riders have sent: approved trails and ratings. A problem here must not cost the search.
async function withRiders(found) {
    if (mongoose.connection.readyState !== 1) return found; // do not make the search wait for the database
    try {
        const added = await userTrails.near(User, found.place.lat, found.place.lon, found.radiusKm);
        const all = userTrails.mergeTrails(found, added);
        return { ...all, trails: await reviews.withRatings(all.trails) };
    } catch (e) {
        console.error('Riders\' trails and ratings not added:', e.message);
        return found;
    }
}

// ===== Users =====
app.get('/api/profile', requireAuth, async (req, res) => {
    try {
        const user = await User.findById(req.userId).select('-password -nickKey -sessions');
        if (!user) return res.status(404).json({ message: 'User not found' });
        const profile = user.toObject();
        if (people.isModerator(user)) {
            const [trails, reported] = await Promise.all([userTrails.countPending(), reviews.countReported()]);
            profile.moderation = { trails, reviews: reported };
        }
        res.json(profile);
    } catch (e) {
        res.status(500).json({ code: 'SERVER', message: 'Server error' });
    }
});

// ===== Favorite trails =====
app.get('/api/favorites', requireAuth, async (req, res) => {
    try {
        const user = await User.findById(req.userId).select('favorites');
        if (!user) return res.status(404).json({ message: 'User not found' });
        res.json(user.favorites);
    } catch (e) {
        res.status(500).json({ code: 'SERVER', message: 'Server error' });
    }
});

app.post('/api/favorites', requireAuth, async (req, res) => {
    const b = req.body || {};
    const osmId = String(b.osmId || '');
    if (!reviews.isTrailId(osmId) || !b.name) {
        return res.status(400).json({ message: 'Invalid trail' });
    }
    const fav = {
        osmId,
        name: String(b.name).slice(0, 200),
        kind: b.kind ? String(b.kind).slice(0, 50) : undefined,
        difficulty: b.difficulty ? String(b.difficulty).slice(0, 50) : undefined,
        kindCode: ['official', 'mtb', 'path', 'track', 'bridleway', 'cycleway', 'other', 'user'].includes(b.kindCode) ? b.kindCode : undefined,
        level: ['easy', 'medium', 'hard', 'expert', 'unknown'].includes(b.level) ? b.level : undefined,
        lengthKm: Number.isFinite(Number(b.lengthKm)) ? Number(b.lengthKm) : undefined,
        lat: Number.isFinite(Number(b.lat)) ? Number(b.lat) : undefined,
        lon: Number.isFinite(Number(b.lon)) ? Number(b.lon) : undefined,
        city: b.city ? String(b.city).slice(0, 100) : undefined
    };
    try {
        const user = await User.findById(req.userId);
        if (!user) return res.status(404).json({ message: 'User not found' });
        if (!user.favorites.some(f => f.osmId === osmId)) {
            if (user.favorites.length >= 200) return res.status(400).json({ message: 'Too many favorites (max 200)' });
            user.favorites.push(fav);
            await user.save();
        }
        res.status(201).json(user.favorites);
    } catch (e) {
        res.status(500).json({ code: 'SERVER', message: 'Server error' });
    }
});

app.delete('/api/favorites/:type/:id', requireAuth, async (req, res) => {
    const osmId = `${req.params.type}/${req.params.id}`;
    try {
        const user = await User.findById(req.userId);
        if (!user) return res.status(404).json({ message: 'User not found' });
        user.favorites = user.favorites.filter(f => f.osmId !== osmId);
        await user.save();
        res.json(user.favorites);
    } catch (e) {
        res.status(500).json({ code: 'SERVER', message: 'Server error' });
    }
});

// ===== Bikes =====
garage.addRoutes(app, User, requireAuth);

// ===== Riders: accounts, profiles, reviews, trails they send in =====
const parts = { User, requireAuth, optionalAuth, requireModerator, onProfileChanged: reviews.profileChanged };
accounts.addRoutes(app, {
    ...parts, signToken, secret: JWT_SECRET,
    remove: {
        reviews: reviews.removeOfUser,
        photos: photos.removeOfUser,
        trails: (userId, published) => userTrails.removeOfAuthor(userId, published, reviews.removeOfTrail)
    }
});
people.addRoutes(app, parts);
photos.addRoutes(app, parts);
reviews.addRoutes(app, { ...parts, reviewable: userTrails.reviewable, removePhotos: photos.removeOfUser });
userTrails.addRoutes(app, { ...parts, onRemoved: reviews.removeOfTrail });

app.get('/api/moderation', requireModerator, people.handle(async (req, res) => {
    const [trails, reported] = await Promise.all([userTrails.listForModerator(User), reviews.listReported(User)]);
    res.json({ ...trails, reviews: reported });
}));

const PORT = process.env.PORT || 10000;
app.listen(PORT, () => {
    console.log(`Server running on port ${PORT}`);
    checkMail();
});

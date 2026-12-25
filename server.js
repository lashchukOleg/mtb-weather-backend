const express = require('express');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');
const cors = require('cors');
require('dotenv').config();

const trailSearch = require('./trailSearch');
const garage = require('./garage');
const people = require('./people');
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

mongoose.connect(dbURI)
    .then(() => console.log('Connected to MongoDB Atlas'))
    .catch(err => console.error('MongoDB connection error:', err.message));

// ===== Models =====
const trailSchema = new mongoose.Schema({
    name: { type: String, required: true },
    level: { type: String, required: true },
    url: { type: String, required: true },
    createdAt: { type: Date, default: Date.now }
});
const Trail = mongoose.model('Trail', trailSchema);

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
    nick: String, // public name, may be missing
    nickKey: { type: String, unique: true, sparse: true }, // the nickname in lower case: two riders cannot share it
    favorites: { type: [favoriteSchema], default: [] },
    garage: { type: garage.garageSchema, default: () => ({}) }
});
const User = mongoose.model('User', userSchema);

// ===== Auth helpers =====
function signToken(user) {
    return jwt.sign({ userId: user._id }, JWT_SECRET, { expiresIn: '30d' });
}

function requireAuth(req, res, next) {
    const token = req.headers.authorization?.split(' ')[1];
    if (!token) return res.status(401).json({ message: 'You are not logged in' });
    try {
        req.userId = jwt.verify(token, JWT_SECRET).userId;
        next();
    } catch (e) {
        res.status(401).json({ message: 'Session expired, please log in again' });
    }
}

// For pages that anyone can read: req.userId is set only for a signed-in rider
function optionalAuth(req, res, next) {
    try {
        req.userId = jwt.verify(req.headers.authorization?.split(' ')[1], JWT_SECRET).userId;
    } catch (e) { /* a guest */ }
    next();
}

function requireModerator(req, res, next) {
    requireAuth(req, res, async () => {
        const user = await User.findById(req.userId).select('email').lean().catch(() => null);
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

// ===== Trails saved manually in the database (old feature) =====
app.get('/api/trails', async (req, res) => {
    try {
        const trails = await Trail.find().sort({ createdAt: -1 });
        res.json(trails);
    } catch (err) {
        res.status(500).json({ message: 'Failed to load trails' });
    }
});

app.post('/api/trails', requireAuth, async (req, res) => {
    try {
        const newTrail = new Trail({
            name: req.body.name,
            level: req.body.level,
            url: req.body.url
        });
        res.status(201).json(await newTrail.save());
    } catch (err) {
        res.status(400).json({ message: 'Failed to save trail' });
    }
});

// ===== Users =====
app.post('/api/register', async (req, res) => {
    const { email, password } = req.body || {};
    if (!email || !password) return res.status(400).json({ code: 'FIELDS_REQUIRED', message: 'Email and password are required' });
    if (String(password).length < 6) return res.status(400).json({ code: 'PASSWORD_SHORT', message: 'Password must be at least 6 characters' });
    try {
        const existingUser = await User.findOne({ email: String(email) });
        if (existingUser) return res.status(400).json({ code: 'EMAIL_TAKEN', message: 'This email is already registered' });

        const hashedPassword = await bcrypt.hash(String(password), 10);
        const user = await new User({ email: String(email), password: hashedPassword }).save();

        res.status(201).json({ message: 'Registration successful!', token: signToken(user) });
    } catch (e) {
        console.error('Register error:', e.message);
        res.status(500).json({ code: 'SERVER', message: 'Registration failed' });
    }
});

app.post('/api/login', async (req, res) => {
    const { email, password } = req.body || {};
    if (!email || !password) return res.status(400).json({ code: 'FIELDS_REQUIRED', message: 'Email and password are required' });
    try {
        const user = await User.findOne({ email: String(email) });
        if (!user || !(await bcrypt.compare(String(password), user.password))) {
            return res.status(400).json({ code: 'WRONG_CREDENTIALS', message: 'Wrong email or password' });
        }
        res.status(200).json({ message: 'Logged in!', token: signToken(user) });
    } catch (e) {
        res.status(500).json({ code: 'SERVER', message: 'Server error' });
    }
});

app.get('/api/profile', requireAuth, async (req, res) => {
    try {
        const user = await User.findById(req.userId).select('-password -nickKey');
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

// ===== Riders: nicknames, reviews, trails they send in =====
const parts = { User, requireAuth, optionalAuth, requireModerator };
people.addRoutes(app, parts);
reviews.addRoutes(app, { ...parts, reviewable: userTrails.reviewable });
userTrails.addRoutes(app, { ...parts, onRemoved: reviews.removeOfTrail });

app.get('/api/moderation', requireModerator, people.handle(async (req, res) => {
    const [trails, reported] = await Promise.all([userTrails.listForModerator(User), reviews.listReported(User)]);
    res.json({ ...trails, reviews: reported });
}));

const PORT = process.env.PORT || 10000;
app.listen(PORT, () => console.log(`Server running on port ${PORT}`));

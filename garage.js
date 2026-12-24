// Bikes of a signed-in rider. The catalog of frames and parts lives in the frontend (bike.js),
// so here a bike is only checked for shape: known fields, short ids, sane numbers.
const mongoose = require('mongoose');

const MAX_BIKES = 10;
const RIDERS = ['new', 'mid', 'pro'];
const PART_ID = /^[a-z0-9-]{1,60}$/;
const BIKE_ID = /^[a-z0-9]{8,32}$/;

const bikeSchema = new mongoose.Schema({
    id: { type: String, required: true }, // made by the browser
    name: { type: String, default: '' },  // the rider's own name for the bike, may be empty
    frame: { type: String, required: true },
    type: String,
    rear: Number,
    fork: String,
    travel: Number,
    shock: String,
    front: String,
    back: String
}, { _id: false });

const garageSchema = new mongoose.Schema({
    bikes: { type: [bikeSchema], default: [] },
    active: { type: String, default: '' }, // id of the bike used to match trails
    rider: { type: String, default: '' }   // the rider's level, '' = never set
}, { _id: false });

const isId = value => typeof value === 'string' && BIKE_ID.test(value);

// Returns a clean bike, or null when the data is not a bike
function cleanBike(id, body) {
    const b = body && typeof body === 'object' ? body : {};
    if (!isId(id) || typeof b.frame !== 'string' || !PART_ID.test(b.frame)) return null;
    const bike = { id, name: typeof b.name === 'string' ? b.name.replace(/\s+/g, ' ').trim().slice(0, 40) : '', frame: b.frame, type: b.type === 'fs' ? 'fs' : 'ht' };
    for (const key of ['fork', 'shock', 'front', 'back']) {
        const value = b[key] ?? '';
        if (value !== '' && !(typeof value === 'string' && PART_ID.test(value))) return null;
        bike[key] = value;
    }
    for (const key of ['rear', 'travel']) {
        const value = b[key] ?? 0;
        if (!Number.isInteger(value) || value < 0 || value > 300) return null;
        bike[key] = value;
    }
    return bike;
}

const plain = user => {
    const g = (user.garage && user.garage.toObject ? user.garage.toObject() : user.garage) || {};
    return { bikes: g.bikes || [], active: g.active || '', rider: g.rider || '' };
};

// Every change is one atomic update, so two devices cannot overwrite each other's bikes
function addRoutes(app, User, requireAuth) {
    const handle = work => async (req, res) => {
        try {
            await work(req, res);
        } catch (e) {
            console.error('Garage error:', e.message);
            res.status(500).json({ code: 'SERVER', message: 'Server error' });
        }
    };
    const invalid = res => res.status(400).json({ code: 'BAD_BIKE', message: 'Invalid bike' });
    async function reply(req, res) {
        const user = await User.findById(req.userId).select('garage');
        if (!user) return res.status(404).json({ message: 'User not found' });
        res.json(plain(user));
    }

    // Adds a bike or replaces the one with the same id
    app.put('/api/garage/bikes/:id', requireAuth, handle(async (req, res) => {
        const bike = cleanBike(req.params.id, req.body);
        if (!bike) return invalid(res);
        const replaced = await User.updateOne({ _id: req.userId, 'garage.bikes.id': bike.id }, { $set: { 'garage.bikes.$': bike } });
        if (!replaced.matchedCount) {
            const added = await User.updateOne(
                { _id: req.userId, 'garage.bikes.id': { $ne: bike.id }, [`garage.bikes.${MAX_BIKES - 1}`]: { $exists: false } },
                { $push: { 'garage.bikes': bike } }
            );
            if (!added.matchedCount && await User.exists({ _id: req.userId, [`garage.bikes.${MAX_BIKES - 1}`]: { $exists: true } })) {
                return res.status(400).json({ code: 'GARAGE_FULL', message: `Too many bikes (max ${MAX_BIKES})` });
            }
        }
        await reply(req, res);
    }));

    app.delete('/api/garage/bikes/:id', requireAuth, handle(async (req, res) => {
        if (!isId(req.params.id)) return invalid(res);
        await User.updateOne({ _id: req.userId }, { $pull: { 'garage.bikes': { id: req.params.id } } });
        await reply(req, res);
    }));

    // Which bike is used for trails, and the rider's level
    app.put('/api/garage', requireAuth, handle(async (req, res) => {
        const { active, rider } = req.body || {};
        const set = {};
        if (active !== undefined) {
            if (active !== '' && !isId(active)) return invalid(res);
            set['garage.active'] = active;
        }
        if (rider !== undefined) {
            if (!RIDERS.includes(rider)) return invalid(res);
            set['garage.rider'] = rider;
        }
        if (Object.keys(set).length) await User.updateOne({ _id: req.userId }, { $set: set });
        await reply(req, res);
    }));
}

module.exports = { garageSchema, cleanBike, addRoutes, MAX_BIKES };

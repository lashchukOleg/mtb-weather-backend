// Profile photos: small square JPEGs prepared by the browser, stored in the database.
// Each upload gets a new random id, so an address never shows a different picture later.
const crypto = require('crypto');
const mongoose = require('mongoose');
const { handle, refuse } = require('./people');

const MAX_BYTES = 70 * 1024;
const MAX_SIDE = 512;

const Photo = mongoose.model('Photo', new mongoose.Schema({
    _id: String,
    user: { type: mongoose.Schema.Types.ObjectId, required: true, index: true },
    data: { type: Buffer, required: true },
    createdAt: { type: Date, default: Date.now }
}), 'photos');

// { width, height } from the JPEG header, or null when this is not a JPEG
function jpegSize(buf) {
    if (buf.length < 4 || buf[0] !== 0xFF || buf[1] !== 0xD8) return null;
    let i = 2;
    while (i + 9 < buf.length) {
        if (buf[i] !== 0xFF) return null;
        const marker = buf[i + 1];
        if (marker === 0xFF) { i++; continue; } // padding
        if (marker >= 0xC0 && marker <= 0xCF && ![0xC4, 0xC8, 0xCC].includes(marker)) {
            return { height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) };
        }
        i += 2 + buf.readUInt16BE(i + 2);
    }
    return null;
}

// "data:image/jpeg;base64,..." -> Buffer, or null
function readPhoto(value) {
    const m = typeof value === 'string' && /^data:image\/jpeg;base64,([A-Za-z0-9+/]+={0,2})$/.exec(value);
    if (!m) return null;
    const data = Buffer.from(m[1], 'base64');
    const size = data.length <= MAX_BYTES && jpegSize(data);
    return size && size.width >= 32 && size.height >= 32 && size.width <= MAX_SIDE && size.height <= MAX_SIDE ? data : null;
}

const removeOfUser = userId => Photo.deleteMany({ user: userId });

function addRoutes(app, { User, requireAuth, onProfileChanged }) {
    app.put('/api/profile/photo', requireAuth, handle(async (req, res) => {
        const data = readPhoto((req.body || {}).image);
        if (!data) return refuse(res, 400, 'BAD_PHOTO', 'Invalid photo');
        const photo = crypto.randomBytes(12).toString('hex');
        await Photo.create({ _id: photo, user: req.userId, data });
        await User.updateOne({ _id: req.userId }, { $set: { photo } });
        await Photo.deleteMany({ user: req.userId, _id: { $ne: photo } });
        await onProfileChanged(req.userId);
        res.json({ photo });
    }));

    app.delete('/api/profile/photo', requireAuth, handle(async (req, res) => {
        await User.updateOne({ _id: req.userId }, { $unset: { photo: 1 } });
        await removeOfUser(req.userId);
        res.json({ photo: null });
    }));

    app.get('/api/photos/:id', handle(async (req, res) => {
        const photo = /^[0-9a-f]{24}$/.test(req.params.id) && await Photo.findById(req.params.id).select('data').lean();
        if (!photo) return res.status(404).json({ message: 'No such photo' });
        res.set({
            'Content-Type': 'image/jpeg',
            'Cache-Control': 'public, max-age=86400',
            'X-Content-Type-Options': 'nosniff',
            'Content-Security-Policy': "default-src 'none'"
        });
        res.send(photo.data.buffer ? Buffer.from(photo.data.buffer) : photo.data);
    }));
}

module.exports = { addRoutes, removeOfUser, readPhoto, jpegSize };

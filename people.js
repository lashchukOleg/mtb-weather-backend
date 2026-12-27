// Public names (nicknames) and moderators.
// The email is never shown to other riders: reviews and trails are signed with the nickname, or not at all.
const NICK = /^[\p{L}\p{N}][\p{L}\p{N} ._-]{1,23}$/u;
const RESERVED = /admin|moderator|mtb ?weather/i;

// Moderators are listed in the MODERATORS variable on Render: emails separated by commas.
// Only a confirmed email counts, otherwise anyone could register with the owner's address.
const moderators = () => String(process.env.MODERATORS || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
const isModerator = user => !!user && user.verified === true && moderators().includes(String(user.email).toLowerCase());

const oneLine = value => (typeof value === 'string' ? value.normalize('NFC').replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ').trim() : '');

// Text of a review or a description: keeps single line breaks
function cleanText(value, max) {
    if (typeof value !== 'string') return '';
    return value.normalize('NFC').split(/\r\n|\r|\n/).map(oneLine).join('\n').replace(/\n{3,}/g, '\n\n').trim().slice(0, max).trim();
}

// '' = no nickname, null = not allowed
function cleanNick(value) {
    const nick = oneLine(value);
    if (!nick) return typeof value === 'string' ? '' : null;
    return NICK.test(nick) && !RESERVED.test(nick) ? nick : null;
}

// Wraps a route: an unexpected error becomes a 500 answer
const handle = work => async (req, res) => {
    try {
        await work(req, res);
    } catch (e) {
        console.error(`${req.method} ${req.path} error:`, e.message);
        if (!res.headersSent) res.status(500).json({ code: 'SERVER', message: 'Server error' });
    }
};
const refuse = (res, status, code, message) => res.status(status).json({ code, message });

// What other riders see about the authors of a list: { user id: { nick, photo, about } }
async function cardsOf(User, ids) {
    const users = await User.find({ _id: { $in: ids } }).select('nick photo about').lean();
    const cards = new Map(users.map(u => [String(u._id), { nick: u.nick || '', photo: u.photo || null, about: u.about || '' }]));
    return id => cards.get(String(id)) || { nick: '', photo: null, about: '' }; // the author may have deleted the account
}

// { user id: nickname }
async function nicksOf(User, ids) {
    const users = await User.find({ _id: { $in: ids } }).select('nick').lean();
    return new Map(users.map(u => [String(u._id), u.nick || '']));
}

function addRoutes(app, { User, requireAuth, onProfileChanged }) {
    // Changes only the fields that were sent: nick (public), about (public), city (only for the rider)
    app.put('/api/profile', requireAuth, handle(async (req, res) => {
        const b = req.body || {};
        const set = {};
        if ('nick' in b) {
            const nick = cleanNick(b.nick);
            if (!nick) return refuse(res, 400, 'BAD_NICK', 'Invalid nickname');
            Object.assign(set, { nick, nickKey: nick.toLowerCase() });
        }
        if ('city' in b) set.city = oneLine(b.city).slice(0, 100).trim();
        if ('about' in b) set.about = cleanText(b.about, 300);
        try {
            if (Object.keys(set).length) await User.updateOne({ _id: req.userId }, { $set: set });
        } catch (e) {
            if (e.code === 11000) return refuse(res, 400, 'NICK_TAKEN', 'This nickname is taken');
            throw e;
        }
        if ('nick' in set || 'about' in set) await onProfileChanged(req.userId);
        delete set.nickKey;
        res.json(set);
    }));
}

module.exports = { addRoutes, cleanNick, cleanText, oneLine, handle, refuse, isModerator, nicksOf, cardsOf };

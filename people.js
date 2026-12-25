// Public names (nicknames) and moderators.
// The email is never shown to other riders: reviews and trails are signed with the nickname, or not at all.
const NICK = /^[\p{L}\p{N}][\p{L}\p{N} ._-]{1,23}$/u;
const RESERVED = /admin|moderator|mtb ?weather/i;

// Moderators are listed in the MODERATORS variable on Render: emails separated by commas, written exactly
// as in the account. Upper and lower case matter, because "A@x.pl" and "a@x.pl" can be two accounts.
const moderators = () => String(process.env.MODERATORS || '').split(',').map(s => s.trim()).filter(Boolean);
const isModerator = user => !!user && moderators().includes(user.email);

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

// { user id: nickname } for the authors of a list
async function nicksOf(User, ids) {
    const users = await User.find({ _id: { $in: ids } }).select('nick').lean();
    return new Map(users.map(u => [String(u._id), u.nick || '']));
}

function addRoutes(app, { User, requireAuth }) {
    app.put('/api/profile', requireAuth, handle(async (req, res) => {
        const nick = cleanNick((req.body || {}).nick);
        if (nick === null) return refuse(res, 400, 'BAD_NICK', 'Invalid nickname');
        try {
            const change = nick ? { $set: { nick, nickKey: nick.toLowerCase() } } : { $unset: { nick: 1, nickKey: 1 } };
            const done = await User.updateOne({ _id: req.userId }, change);
            if (!done.matchedCount) return res.status(404).json({ message: 'User not found' });
        } catch (e) {
            if (e.code === 11000) return refuse(res, 400, 'NICK_TAKEN', 'This nickname is taken');
            throw e;
        }
        res.json({ nick });
    }));
}

module.exports = { addRoutes, cleanNick, cleanText, oneLine, handle, refuse, isModerator, nicksOf };

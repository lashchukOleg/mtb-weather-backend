// Accounts: sign-up with a code sent by email, sign-in, forgotten password, and changes of
// the password or email. An account can be used only after its email has been confirmed.
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const mongoose = require('mongoose');
const { cleanNick, handle, refuse } = require('./people');
const { sendMail, codeLetter, movedLetter, MailError } = require('./mailer');

const CODE_MINUTES = 15;
const MAX_TRIES = 5; // wrong codes per letter
const RESEND_SECONDS = 30;
const LETTERS_PER_ADDRESS = 10; // in 24 hours
const LETTERS_TOTAL = 90; // in 24 hours; a free Gmail account can send to 100 recipients a day
const EMAIL = /^[a-z0-9._%+'-]+@(?:[a-z0-9-]+\.)+[a-z]{2,}$/;

// One document per started sign-up, confirmation, password reset or change of email. The browser keeps the
// ticket and the letter has the code, so a code works only for whoever asked for it.
const codeSchema = new mongoose.Schema({
    _id: String, // hash of the ticket
    purpose: { type: String, enum: ['signup', 'verify', 'reset', 'email'], required: true },
    email: { type: String, required: true, index: true },
    lang: String,
    user: { type: mongoose.Schema.Types.ObjectId, index: true }, // missing for a sign-up
    nick: String,
    password: String, // sign-up only: already hashed
    codeHash: String, // missing when nothing was sent: nobody has an account with this email
    tries: { type: Number, default: 0 },
    sent: { type: Number, default: 0 },
    sentAt: Date,
    expiresAt: Date,
    used: { type: Boolean, default: false },
    createdAt: { type: Date, default: Date.now, expires: 24 * 3600 }
});
const Code = mongoose.model('Code', codeSchema, 'codes');

const cleanEmail = value => {
    const email = typeof value === 'string' ? value.trim().toLowerCase() : '';
    return email.length <= 254 && EMAIL.test(email) ? email : null;
};

// Error code, or null when the password is good. The page shows the same rules (password.js).
function passwordProblem(value) {
    if (typeof value !== 'string' || [...value].length < 8) return 'PASSWORD_WEAK';
    if (!/\p{L}/u.test(value) || !/\p{N}/u.test(value) || !/[^\p{L}\p{N}\s]/u.test(value)) return 'PASSWORD_WEAK';
    return Buffer.byteLength(value) > 72 ? 'PASSWORD_LONG' : null; // bcrypt ignores everything after 72 bytes
}

const sha = value => crypto.createHash('sha256').update(value).digest('hex');
const isTicket = value => typeof value === 'string' && /^[0-9a-f]{48}$/.test(value);

// Counts attempts in memory: true when there were too many. Starts from zero when the server restarts.
const attempts = new Map();
function tooMany(key, max, minutes) {
    const now = Date.now();
    if (attempts.size > 5000) for (const [k, v] of attempts) if (v.until < now) attempts.delete(k);
    const entry = attempts.get(key);
    if (!entry || entry.until < now) {
        attempts.set(key, { n: 1, until: now + minutes * 60000 });
        return false;
    }
    entry.n++;
    return entry.n > max;
}
const isBlocked = (key, max) => { const entry = attempts.get(key); return !!entry && entry.n >= max && entry.until > Date.now(); };
// Cloudflare stands in front of Render and sets this header itself
const ipOf = req => String(req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();

// remove: { reviews(userId), trails(userId, alsoFromTheMap), photos(userId) }
function addRoutes(app, { User, requireAuth, signToken, secret, remove }) {
    const hashCode = (id, code) => crypto.createHmac('sha256', secret).update(`${id}:${code}`).digest('hex');
    const langOf = body => (body.lang === 'en' ? 'en' : 'pl');
    const anyCase = { locale: 'en', strength: 2 }; // older accounts may have capital letters in the email

    async function findByEmail(typed) {
        const email = String(typed).trim();
        return await User.findOne({ email }) || await User.findOne({ email: email.toLowerCase() }) || await User.findOne({ email }).collation(anyCase);
    }

    // Sends a new code for this document. Throws MailError when the letter did not leave.
    async function sendCode(doc) {
        const since = new Date(Date.now() - 24 * 3600 * 1000);
        const sum = async match => ((await Code.aggregate([{ $match: { ...match, createdAt: { $gt: since } } }, { $group: { _id: null, n: { $sum: '$sent' } } }]))[0] || { n: 0 }).n;
        const [toAddress, total] = await Promise.all([sum({ email: doc.email }), sum({})]);
        if (toAddress >= LETTERS_PER_ADDRESS) throw new MailError('CODE_TOO_MANY');
        if (total >= LETTERS_TOTAL) throw new MailError('MAIL_LIMIT', 'our own daily limit');
        const code = String(crypto.randomInt(1000000)).padStart(6, '0');
        const now = Date.now();
        await Code.updateOne({ _id: doc._id }, {
            $set: { codeHash: hashCode(doc._id, code), tries: 0, sentAt: new Date(now), expiresAt: new Date(now + CODE_MINUTES * 60000) },
            $inc: { sent: 1 }
        });
        try {
            await sendMail(codeLetter(doc.email, doc.purpose, code, CODE_MINUTES, doc.lang));
        } catch (e) {
            await Code.updateOne({ _id: doc._id }, { $inc: { sent: -1 }, $unset: { codeHash: 1 } });
            throw e;
        }
    }

    // Returns the ticket for the browser
    async function start(fields) {
        const ticket = crypto.randomBytes(24).toString('hex');
        const doc = await Code.create({ ...fields, _id: sha(ticket) });
        try {
            await sendCode(doc);
        } catch (e) {
            await Code.deleteOne({ _id: doc._id });
            throw e;
        }
        return ticket;
    }

    // { doc } when the code is right, { error } otherwise. Every call counts as one try.
    async function check(body, purposes, extra = {}) {
        if (!isTicket(body.ticket)) return { error: 'CODE_EXPIRED' };
        const code = String(body.code || '').replace(/\s/g, '');
        if (!/^\d{6}$/.test(code)) return { error: 'BAD_CODE' };
        const _id = sha(body.ticket);
        const doc = await Code.findOneAndUpdate(
            { ...extra, _id, purpose: { $in: purposes }, used: false, tries: { $lt: MAX_TRIES }, expiresAt: { $gt: new Date() } },
            { $inc: { tries: 1 } }, { new: true }
        ).lean();
        if (!doc) return { error: 'CODE_EXPIRED' };
        const right = doc.codeHash && crypto.timingSafeEqual(Buffer.from(doc.codeHash), Buffer.from(hashCode(_id, code)));
        if (right) return { doc };
        return { error: doc.tries >= MAX_TRIES ? 'CODE_EXPIRED' : 'BAD_CODE' };
    }
    const finish = doc => Code.updateOne({ _id: doc._id }, { $set: { used: true }, $unset: { codeHash: 1, password: 1, nick: 1 } });

    // Like handle(), and turns a letter that was not sent into an answer the page can explain
    const mailing = work => handle(async (req, res) => {
        try {
            await work(req, res);
        } catch (e) {
            if (!(e instanceof MailError)) throw e;
            if (e.code !== 'CODE_TOO_MANY') console.error('Letter not sent:', e.message);
            refuse(res, e.code === 'CODE_TOO_MANY' ? 429 : 503, e.code, 'The letter was not sent');
        }
    });
    const limited = (req, res, what, max, minutes = 60) => {
        if (!tooMany(`${what}:${ipOf(req)}`, max, minutes)) return false;
        refuse(res, 429, 'TRY_LATER', 'Too many attempts, please try again later');
        return true;
    };

    // ===== Sign-up =====
    app.post('/api/register', mailing(async (req, res) => {
        const b = req.body || {};
        const email = cleanEmail(b.email);
        if (!email) return refuse(res, 400, 'BAD_EMAIL', 'Invalid email');
        const nick = cleanNick(b.nick);
        if (!nick) return refuse(res, 400, 'BAD_NICK', 'Invalid nickname');
        const problem = passwordProblem(b.password);
        if (problem) return refuse(res, 400, problem, 'The password does not meet the rules');
        if (limited(req, res, 'register', 20)) return;
        if (await findByEmail(email)) return refuse(res, 400, 'EMAIL_TAKEN', 'This email is already registered');
        if (await User.exists({ nickKey: nick.toLowerCase() })) return refuse(res, 400, 'NICK_TAKEN', 'This nickname is taken');
        const ticket = await start({ purpose: 'signup', email, lang: langOf(b), nick, password: await bcrypt.hash(b.password, 10) });
        res.status(202).json({ ticket, email });
    }));

    // The code from the letter: creates the account, or confirms one made before codes were introduced
    app.post('/api/codes/confirm', handle(async (req, res) => {
        const { doc, error } = await check(req.body || {}, ['signup', 'verify']);
        if (error) return refuse(res, 400, error, 'Wrong or expired code');
        let user;
        if (doc.purpose === 'verify') {
            user = await User.findOneAndUpdate({ _id: doc.user }, { $set: { verified: true } }, { new: true });
            if (!user) return refuse(res, 400, 'CODE_EXPIRED', 'This account no longer exists');
        } else {
            try {
                user = await User.create({ email: doc.email, password: doc.password, nick: doc.nick, nickKey: doc.nick.toLowerCase(), verified: true });
            } catch (e) {
                if (e.code !== 11000) throw e;
                return e.keyPattern && e.keyPattern.nickKey
                    ? refuse(res, 400, 'NICK_TAKEN', 'This nickname is taken')
                    : refuse(res, 400, 'EMAIL_TAKEN', 'This email is already registered');
            }
        }
        await finish(doc);
        res.json({ token: signToken(user) });
    }));

    app.post('/api/codes/resend', mailing(async (req, res) => {
        const { ticket } = req.body || {};
        const doc = isTicket(ticket) && await Code.findOne({ _id: sha(ticket), used: false }).lean();
        if (!doc) return refuse(res, 400, 'CODE_EXPIRED', 'Please start again');
        if (doc.sentAt && Date.now() - doc.sentAt < RESEND_SECONDS * 1000) return refuse(res, 429, 'CODE_SOON', 'Please wait before asking for another code');
        if (doc.purpose === 'reset' && !doc.user) await Code.updateOne({ _id: doc._id }, { $set: { sentAt: new Date() } });
        else await sendCode(doc);
        res.json({ ok: true });
    }));

    // ===== Sign-in =====
    app.post('/api/login', mailing(async (req, res) => {
        const b = req.body || {};
        if (!b.email || !b.password) return refuse(res, 400, 'FIELDS_REQUIRED', 'Email and password are required');
        const who = `login:${ipOf(req)}:${String(b.email).trim().toLowerCase().slice(0, 254)}`;
        if (isBlocked(who, 10)) return refuse(res, 429, 'TRY_LATER', 'Too many attempts, please try again later');
        if (limited(req, res, 'login', 60, 15)) return;
        const user = await findByEmail(b.email);
        if (!user || !await bcrypt.compare(String(b.password), user.password)) {
            tooMany(who, 10, 15);
            return refuse(res, 400, 'WRONG_CREDENTIALS', 'Wrong email or password');
        }
        attempts.delete(who);
        if (!user.verified) {
            const ticket = await start({ purpose: 'verify', email: user.email, lang: langOf(b), user: user._id });
            return res.status(403).json({ code: 'VERIFY_EMAIL', message: 'Please confirm your email', ticket, email: user.email });
        }
        res.json({ token: signToken(user) });
    }));

    // ===== Forgotten password =====
    app.post('/api/password/forgot', mailing(async (req, res) => {
        const b = req.body || {};
        const email = cleanEmail(b.email);
        if (!email) return refuse(res, 400, 'BAD_EMAIL', 'Invalid email');
        if (limited(req, res, 'forgot', 20)) return;
        const user = await findByEmail(email);
        let ticket;
        if (user) {
            ticket = await start({ purpose: 'reset', email: user.email, lang: langOf(b), user: user._id });
        } else {
            // The same answer as for a real account, so that nobody can check who is registered here
            ticket = crypto.randomBytes(24).toString('hex');
            const now = Date.now();
            await Code.create({ _id: sha(ticket), purpose: 'reset', email, sentAt: new Date(now), expiresAt: new Date(now + CODE_MINUTES * 60000) });
        }
        res.status(202).json({ ticket, email });
    }));

    app.post('/api/password/reset', handle(async (req, res) => {
        const b = req.body || {};
        const problem = passwordProblem(b.password); // checked first: a weak password must not use up a try
        if (problem) return refuse(res, 400, problem, 'The password does not meet the rules');
        const { doc, error } = await check(b, ['reset']);
        if (error) return refuse(res, 400, error, 'Wrong or expired code');
        const user = await setPassword(doc.user, b.password, { verified: true }); // the code has proved the email as well
        if (!user) return refuse(res, 400, 'CODE_EXPIRED', 'This account no longer exists');
        res.json({ token: signToken(user) });
    }));

    // A new password signs out every other browser and cancels the codes sent earlier
    async function setPassword(userId, password, more = {}) {
        const user = await User.findOneAndUpdate({ _id: userId }, { $set: { ...more, password: await bcrypt.hash(password, 10) }, $inc: { sessions: 1 } }, { new: true });
        await cancelCodes(userId);
        return user;
    }
    // The documents stay for a day, because the letters are counted by them
    const cancelCodes = userId => Code.updateMany({ user: userId }, { $set: { used: true }, $unset: { codeHash: 1 } });

    // ===== Changes made by a signed-in rider: always with the password =====
    const withPassword = (field, work) => mailing(async (req, res) => {
        if (tooMany(`password:${req.userId}`, 10, 15)) return refuse(res, 429, 'TRY_LATER', 'Too many attempts, please try again later');
        const user = await User.findById(req.userId);
        if (!user || !await bcrypt.compare(String((req.body || {})[field] || ''), user.password)) return refuse(res, 400, 'WRONG_PASSWORD', 'Wrong password');
        attempts.delete(`password:${req.userId}`);
        await work(req, res, user);
    });

    app.post('/api/account/password', requireAuth, withPassword('current', async (req, res, user) => {
        const problem = passwordProblem(req.body.password);
        if (problem) return refuse(res, 400, problem, 'The password does not meet the rules');
        res.json({ token: signToken(await setPassword(user._id, req.body.password)) });
    }));

    app.post('/api/account/email', requireAuth, withPassword('password', async (req, res, user) => {
        const email = cleanEmail(req.body.email);
        if (!email) return refuse(res, 400, 'BAD_EMAIL', 'Invalid email');
        if (await findByEmail(email)) return refuse(res, 400, 'EMAIL_TAKEN', 'This email is already registered');
        const ticket = await start({ purpose: 'email', email, lang: langOf(req.body), user: user._id });
        res.status(202).json({ ticket, email });
    }));

    app.post('/api/account/email/confirm', requireAuth, handle(async (req, res) => {
        const { doc, error } = await check(req.body || {}, ['email'], { user: req.userId });
        if (error) return refuse(res, 400, error, 'Wrong or expired code');
        if (await findByEmail(doc.email)) return refuse(res, 400, 'EMAIL_TAKEN', 'This email is already registered');
        let before;
        try {
            before = await User.findOneAndUpdate({ _id: req.userId }, { $set: { email: doc.email } });
        } catch (e) {
            if (e.code === 11000) return refuse(res, 400, 'EMAIL_TAKEN', 'This email is already registered');
            throw e;
        }
        await finish(doc);
        await cancelCodes(req.userId);
        res.json({ email: doc.email });
        await sendMail(movedLetter(before.email, doc.lang)).catch(e => console.error('Letter not sent:', e.message));
    }));

    // Trails that are already on the map stay there unsigned, unless the rider wants them gone too
    app.post('/api/account/delete', requireAuth, withPassword('password', async (req, res, user) => {
        await remove.trails(user._id, req.body.trails === true);
        await remove.reviews(user._id);
        await remove.photos(user._id);
        await cancelCodes(user._id);
        await User.deleteOne({ _id: user._id });
        res.json({ ok: true });
    }));
}

module.exports = { addRoutes, cleanEmail, passwordProblem, tooMany };

// Accounts: password rules, emails, photos and letters (no database needed)
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const http = require('http');
const { cleanEmail, passwordProblem, tooMany } = require('../accounts');
const { readPhoto } = require('../photos');
const { sendMail, codeLetter, movedLetter } = require('../mailer');

// ===== Passwords and emails =====
for (const good of ['Rower-2026', 'zażółć9!', '12345678a!', 'długie hasło nr 7.']) assert.strictEqual(passwordProblem(good), null, good);
for (const weak of ['', 'aB1!', 'abcdefgh', 'abcdefg1', 'abcdefg!', '1234567!', 'abc def 1', undefined, null, 12345678, { length: 9 }]) assert.strictEqual(passwordProblem(weak), 'PASSWORD_WEAK', String(weak));
assert.strictEqual(passwordProblem('a1!' + 'x'.repeat(69)), null);
assert.strictEqual(passwordProblem('a1!' + 'x'.repeat(70)), 'PASSWORD_LONG');
assert.strictEqual(passwordProblem('a1!' + 'ż'.repeat(40)), 'PASSWORD_LONG', 'bytes, not letters');
assert.strictEqual(cleanEmail('  Jan.Kowalski+mtb@Gmail.com '), 'jan.kowalski+mtb@gmail.com');
for (const bad of ['', 'jan', 'jan@', 'jan@gmail', 'a@b.pl,c@d.pl', 'a@b.pl\nBcc: c@d.pl', '<a@b.pl>', 'a b@c.pl', `${'x'.repeat(250)}@a.pl`, { $ne: null }, undefined]) assert.strictEqual(cleanEmail(bad), null, String(bad));

assert.deepStrictEqual([1, 2, 3, 4].map(() => tooMany('test', 3, 1)), [false, false, false, true]);

// ===== Photos =====
const jpeg = (w, h, extra = 0) => Buffer.concat([Buffer.from([0xFF, 0xD8, 0xFF, 0xE0, 0, 4, 0, 0, 0xFF, 0xC0, 0, 11, 8, h >> 8, h & 255, w >> 8, w & 255, 1, 1, 0x11, 0]), Buffer.alloc(extra)]);
const url = (buf, type = 'jpeg') => `data:image/${type};base64,${buf.toString('base64')}`;
assert(readPhoto(url(jpeg(256, 256))).equals(jpeg(256, 256)));
for (const bad of [url(jpeg(256, 256), 'svg+xml'), url(jpeg(4000, 4000)), url(jpeg(8, 8)), url(jpeg(256, 256, 80000)), url(Buffer.from('<svg onload=alert(1)>')), url(Buffer.from([0xFF, 0xD8, 0xFF])), 'https://example.com/a.jpg', '', null, {}]) assert.strictEqual(readPhoto(bad), null, String(bad).slice(0, 60));

// ===== The script in Google: runs here with stand-ins for Google's services =====
const sent = [];
const store = {};
let quota = 100;
const google = vm.createContext({
    console: { log: () => {} },
    Utilities: { getUuid: () => '0f8fad5b-d9cb-469f-a165-70867728950e' },
    PropertiesService: { getScriptProperties: () => ({ getProperty: k => store[k] || null, setProperty: (k, v) => { store[k] = v; } }) },
    MailApp: { getRemainingDailyQuota: () => quota, sendEmail: mail => sent.push(mail) },
    ContentService: { MimeType: { JSON: 'json' }, createTextOutput: text => ({ setMimeType: () => text }) }
});
vm.runInContext(fs.readFileSync(path.join(__dirname, '../scripts/mail-apps-script.gs'), 'utf8'), google);
const post = body => JSON.parse(google.doPost({ postData: { contents: body } }));

(async () => {
    const letter = codeLetter('jan@example.com', 'signup', '012345', 15, 'pl');
    assert.strictEqual(post(JSON.stringify({ ...letter, secret: 'null' })).error, 'secret', 'nothing is sent before setup');
    google.setup();
    const secret = store.MAIL_SECRET;
    assert(secret.length === 64);
    google.setup();
    assert.strictEqual(store.MAIL_SECRET, secret, 'a second run keeps the secret');

    // Google answers a POST with a redirect to another address, and the server has to follow it
    let last = '';
    let mode = 'ok';
    const server = http.createServer((req, res) => {
        if (req.url === '/echo') return res.end(last);
        let body = '';
        req.on('data', d => { body += d; }).on('end', () => {
            if (mode === 'closed') return res.end('<html>Sign in</html>');
            last = JSON.stringify(post(body));
            res.writeHead(302, { Location: '/echo' }).end();
        });
    });
    await new Promise(done => server.listen(0, '127.0.0.1', done));
    const failsWith = code => assert.rejects(sendMail(letter), e => e.code === code, code);

    delete process.env.MAIL_URL;
    await failsWith('MAIL_OFF');
    process.env.MAIL_URL = `http://127.0.0.1:${server.address().port}/exec`;
    process.env.MAIL_SECRET = 'wrong';
    await failsWith('MAIL_FAILED');
    process.env.MAIL_SECRET = ` ${secret}\n`; // copied with a space
    assert.strictEqual((await sendMail({ ping: true })).left, 100);
    assert.strictEqual(sent.length, 0, 'a check sends nothing');
    await sendMail(letter);
    assert.strictEqual(sent.length, 1);
    assert(sent[0].to === 'jan@example.com' && sent[0].name === 'MTB Weather' && /012345/.test(sent[0].subject) && /012345/.test(sent[0].body) && /012345/.test(sent[0].htmlBody));
    await assert.rejects(sendMail({ ...letter, to: 'a@b.pl,c@d.pl' }), e => e.code === 'MAIL_FAILED');
    quota = 0;
    await failsWith('MAIL_LIMIT');
    mode = 'closed';
    await failsWith('MAIL_FAILED');
    assert.strictEqual(sent.length, 1);
    server.close();

    for (const lang of ['pl', 'en']) {
        for (const purpose of ['signup', 'verify', 'reset', 'email']) assert(!/undefined/.test(JSON.stringify(codeLetter('a@b.pl', purpose, '1', 15, lang))), purpose);
        assert(!/undefined/.test(JSON.stringify(movedLetter('a@b.pl', lang))));
    }
    console.log('accounts: ok');
})().catch(e => { console.error(e); process.exit(1); });

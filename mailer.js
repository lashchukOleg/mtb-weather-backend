// Sends letters through a small Google Apps Script web app (scripts/mail-apps-script.gs), because free
// services on Render cannot use SMTP. MAIL_URL is the address of the script, MAIL_SECRET its password.
class MailError extends Error {
    constructor(code, detail) {
        super(`${code}${detail ? `: ${detail}` : ''}`);
        this.code = code; // MAIL_OFF, MAIL_LIMIT or MAIL_FAILED
    }
}

// mail: { to, subject, text, html }. Returns the answer of the script
async function sendMail(mail) {
    const { MAIL_URL, MAIL_SECRET } = process.env;
    if (!MAIL_URL || !MAIL_SECRET) throw new MailError('MAIL_OFF', 'MAIL_URL or MAIL_SECRET is not set');
    let res;
    try {
        res = await fetch(MAIL_URL.trim(), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ secret: MAIL_SECRET.trim(), ...mail }),
            signal: AbortSignal.timeout(20000)
        });
    } catch (e) {
        throw new MailError('MAIL_FAILED', e.name);
    }
    // A script that is not open to everyone answers with a Google sign-in page instead of JSON
    const answer = await res.json().catch(() => ({ error: 'not JSON, is the script open to "Anyone"?' }));
    if (answer.ok) return answer;
    throw new MailError(answer.error === 'quota' ? 'MAIL_LIMIT' : 'MAIL_FAILED', `HTTP ${res.status}, ${String(answer.error).slice(0, 80)}`);
}

// Says in the server's log whether letters can be sent; nothing is sent
const checkMail = () => sendMail({ ping: true }).then(
    answer => console.log(`Mail script: ready, letters left today: ${answer.left}`),
    e => console.error('Mail script does not work, nobody can sign up:', e.message)
);

const TEXTS = {
    pl: {
        subject: code => `${code} to Twój kod MTB Weather`,
        signup: 'Aby założyć konto w MTB Weather, wpisz na stronie ten kod:',
        verify: 'Aby potwierdzić swój e-mail w MTB Weather, wpisz na stronie ten kod:',
        reset: 'Aby ustawić nowe hasło w MTB Weather, wpisz na stronie ten kod:',
        email: 'Aby przypisać ten adres do swojego konta w MTB Weather, wpisz na stronie ten kod:',
        note: minutes => `Kod jest ważny ${minutes} minut. Nikomu go nie podawaj. Jeśli to nie Ty, zignoruj tę wiadomość.`,
        movedSubject: 'Zmieniono e-mail Twojego konta MTB Weather',
        moved: 'Konto MTB Weather, które korzystało z tego adresu, ma teraz inny e-mail. Jeśli to nie Ty, napisz do nas: https://github.com/lashchukOleg/mtb-weather-frontend/issues'
    },
    en: {
        subject: code => `${code} is your MTB Weather code`,
        signup: 'To create your MTB Weather account, enter this code on the website:',
        verify: 'To confirm your email in MTB Weather, enter this code on the website:',
        reset: 'To set a new MTB Weather password, enter this code on the website:',
        email: 'To use this address for your MTB Weather account, enter this code on the website:',
        note: minutes => `The code works for ${minutes} minutes. Do not share it with anyone. If this was not you, ignore this message.`,
        movedSubject: 'The email of your MTB Weather account has changed',
        moved: 'The MTB Weather account that used this address now has a different email. If this was not you, write to us: https://github.com/lashchukOleg/mtb-weather-frontend/issues'
    }
};
const textsOf = lang => TEXTS[lang] || TEXTS.pl;
const page = body => `<div style="font-family:Arial,sans-serif;font-size:16px;line-height:1.5;color:#1b201b;max-width:480px">${body}</div>`;

// Nothing typed by the visitor (such as the nickname) goes into a letter: it may reach a stranger's mailbox
function codeLetter(to, purpose, code, minutes, lang) {
    const t = textsOf(lang);
    return {
        to,
        subject: t.subject(code),
        text: `${t[purpose]}\n\n${code}\n\n${t.note(minutes)}`,
        html: page(`<p>${t[purpose]}</p><p style="font-size:32px;font-weight:bold;letter-spacing:6px;margin:24px 0">${code}</p><p style="color:#5b635b;font-size:14px">${t.note(minutes)}</p>`)
    };
}

function movedLetter(to, lang) {
    const t = textsOf(lang);
    return { to, subject: t.movedSubject, text: t.moved, html: page(`<p>${t.moved}</p>`) };
}

module.exports = { sendMail, checkMail, codeLetter, movedLetter, MailError };

/**
 * MTB Weather: sends letters from this Gmail account. Paste it at https://script.google.com
 * 1. Run "setup" once: Google asks for permission, and the log shows MAIL_SECRET for Render.
 * 2. Deploy > New deployment > Web app, execute as "Me", access "Anyone". Its address is MAIL_URL for Render.
 */
function setup() {
  var store = PropertiesService.getScriptProperties();
  var secret = store.getProperty('MAIL_SECRET');
  if (!secret) {
    secret = (Utilities.getUuid() + Utilities.getUuid()).replace(/-/g, '');
    store.setProperty('MAIL_SECRET', secret);
  }
  console.log('MAIL_SECRET = ' + secret);
  console.log('Letters left today: ' + MailApp.getRemainingDailyQuota());
}

function doPost(e) {
  return ContentService.createTextOutput(JSON.stringify(send(e))).setMimeType(ContentService.MimeType.JSON);
}

function send(e) {
  try {
    var mail = JSON.parse(e.postData.contents);
    var secret = PropertiesService.getScriptProperties().getProperty('MAIL_SECRET');
    if (!secret || mail.secret !== secret) return { error: 'secret' };
    if (mail.ping) return { ok: true, left: MailApp.getRemainingDailyQuota() }; // the server checks the settings when it starts
    if (!/^[^\s@,;<>"]+@[^\s@,;<>"]+$/.test(mail.to)) return { error: 'address' }; // exactly one recipient
    if (MailApp.getRemainingDailyQuota() < 1) return { error: 'quota' };
    MailApp.sendEmail({ to: mail.to, subject: mail.subject, body: mail.text, htmlBody: mail.html, name: 'MTB Weather' });
    return { ok: true };
  } catch (err) {
    return { error: String(err.message || err) };
  }
}

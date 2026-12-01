/**
 * Villa inquiry relay: Rental Escapes → Gmail → wanderbywilson.com
 * ────────────────────────────────────────────────────────────────────
 * Runs in Google Apps Script under wilson@wanderbywilson.com, every 5 min.
 * Finds new "New inquiry from your villa site" emails from Rental Escapes,
 * reads the guest's details, and posts them to /api/inquire-hotel
 * (form_type "villa"), which sends the guest the villa receipt email and
 * creates the "Villa Inquiry" Asana task.
 *
 * Gmail labels it uses:
 *   villa-processed     done, never touched again
 *   villa-needs-review  couldn't read the email or the site said no; handle by hand
 *
 * One-time setup (script.google.com, signed in as wilson@wanderbywilson.com):
 *   1. New project, paste this file over Code.gs, save.
 *   2. Project Settings → Script Properties → add VILLA_INQUIRY_SECRET
 *      (same value as the Vercel env var).
 *   3. Run setup() once and approve Google's permission screen.
 *      It creates the labels and the 5-minute trigger.
 *
 * TEST_ONLY: while true, only inquiries whose guest email is in TEST_EMAILS
 * are processed. Real leads are left alone (no label), so they get picked up
 * as soon as TEST_ONLY is switched to false.
 *
 * The secret lives in Script Properties, never in this file (the repo is on GitHub).
 */

var ENDPOINT = 'https://www.wanderbywilson.com/api/inquire-hotel';
var SEARCH = 'from:reservations@rentalescapes.com subject:"New inquiry from your villa site" ' +
             '-label:villa-processed -label:villa-needs-review newer_than:14d';
var TEST_ONLY = true;
var TEST_EMAILS = ['wilsonwschubert@gmail.com', 'wilson@wanderbywilson.com'];

function setup() {
  ['villa-processed', 'villa-needs-review'].forEach(function (n) {
    if (!GmailApp.getUserLabelByName(n)) GmailApp.createLabel(n);
  });
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'processVillaInquiries') ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('processVillaInquiries').timeBased().everyMinutes(5).create();
  Logger.log('Labels + 5-minute trigger ready.');
}

function processVillaInquiries() {
  var secret = PropertiesService.getScriptProperties().getProperty('VILLA_INQUIRY_SECRET');
  if (!secret) throw new Error('Add VILLA_INQUIRY_SECRET in Project Settings → Script Properties.');
  var done = GmailApp.getUserLabelByName('villa-processed');
  var review = GmailApp.getUserLabelByName('villa-needs-review');

  GmailApp.search(SEARCH, 0, 20).forEach(function (thread) {
    var msg = thread.getMessages()[0];
    var data = parseVillaInquiry(msg.getBody(), msg.getSubject());

    if (!data || !data.email) {
      thread.addLabel(review);
      Logger.log('Could not read: ' + msg.getSubject());
      return;
    }
    if (TEST_ONLY && TEST_EMAILS.indexOf(data.email.toLowerCase()) === -1) {
      Logger.log('TEST_ONLY, skipping real lead: ' + msg.getSubject());
      return;
    }

    data.form_type = 'villa';
    var resp = UrlFetchApp.fetch(ENDPOINT, {
      method: 'post',
      contentType: 'application/json',
      headers: { 'X-Villa-Secret': secret },
      payload: JSON.stringify(data),
      muteHttpExceptions: true
    });
    var code = resp.getResponseCode();
    Logger.log(code + ' ' + msg.getSubject() + ' ' + resp.getContentText().slice(0, 300));

    if (code === 200) {
      thread.addLabel(done);
    } else if (code === 400 || code === 401 || code === 500) {
      // Won't fix itself on retry (bad data, wrong secret, missing env var).
      thread.addLabel(review);
    }
    // 502 (email provider hiccup): leave unlabeled so the next run retries.
  });
}

/**
 * Reads the Rental Escapes inquiry email (format as of 2026-12-01):
 * <th>Label</th><td>Value</td> rows for Name, Email, Phone, Property,
 * Location, Check-in, Check-out, Guests, Budget, then a MESSAGE block.
 * Matches by label, not position, so reordered rows still parse.
 * Pure function (no Apps Script APIs) so it can be tested in Node.
 */
function parseVillaInquiry(html, subject) {
  if (!html) return null;
  var rows = {};
  var rowRe = /<th[^>]*>\s*([\s\S]*?)\s*<\/th>\s*<td[^>]*>([\s\S]*?)<\/td>/gi;
  var m;
  while ((m = rowRe.exec(html)) !== null) {
    rows[cleanText_(m[1]).toLowerCase()] = m[2];
  }
  var name = cleanText_(rows['name'] || '');
  var parts = name.split(/\s+/).filter(Boolean);
  var propertyCell = rows['property'] || '';
  var hrefMatch = /href="([^"]+)"/i.exec(propertyCell);
  var msgMatch = /MESSAGE\s*<\/td>\s*<\/tr>\s*<tr[^>]*>\s*<td[^>]*>([\s\S]*?)<\/td>/i.exec(html);
  var idMatch = /property\s+(\d+)/i.exec(subject || '');

  var data = {
    first_name: parts[0] || '',
    last_name: parts.slice(1).join(' '),
    email: cleanText_(rows['email'] || '').toLowerCase(),
    phone: cleanText_(rows['phone'] || ''),
    villa: cleanText_(propertyCell),
    villa_url: hrefMatch ? decodeEntities_(hrefMatch[1]) : '',
    location: cleanText_(rows['location'] || ''),
    check_in: cleanText_(rows['check-in'] || rows['check in'] || ''),
    check_out: cleanText_(rows['check-out'] || rows['check out'] || ''),
    guests: cleanText_(rows['guests'] || ''),
    budget: cleanText_(rows['budget'] || ''),
    message: msgMatch ? cleanText_(msgMatch[1]) : '',
    property_id: idMatch ? idMatch[1] : ''
  };
  return data;
}

function cleanText_(s) {
  return decodeEntities_(String(s)
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n')
    .replace(/<[^>]+>/g, ''))
    .replace(/[ \t\r]+/g, ' ')
    .replace(/\n\s+/g, '\n')
    .trim();
}

function decodeEntities_(s) {
  return String(s)
    .replace(/&#(\d+);/g, function (_, n) { return String.fromCharCode(+n); })
    .replace(/&#x([0-9a-f]+);/gi, function (_, n) { return String.fromCharCode(parseInt(n, 16)); })
    .replace(/&nbsp;/g, ' ').replace(/&quot;/g, '"').replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>').replace(/&amp;/g, '&');
}

if (typeof module !== 'undefined') module.exports = { parseVillaInquiry: parseVillaInquiry };

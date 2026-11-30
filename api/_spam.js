// Shared bot filter for the three inquiry endpoints.
//
// Returns a reason string when a submission looks automated, or null when it
// looks like a real person. Callers answer bots with a normal 200 so the bot
// thinks it worked and doesn't adapt, and nothing is emailed or sent to Asana.
//
// Checks:
//  1. _gotcha honeypot: hidden field only bots fill in.
//  2. _ft (fill time): the form page's script records how many ms passed
//     between page load and submit. Missing = posted straight to the API
//     without loading the page; under MIN_FILL_MS = filled by a script.
//     No person fills name, email, phone and trip details in 3 seconds.
//  3. Placeholder names: the bot that started Nov 2026 submits "Test User".
//
// Every blocked submission is logged in full (Vercel function logs) so a real
// inquiry caught by mistake can still be recovered.

const MIN_FILL_MS = 3000;

function botReason(body) {
  if (body._gotcha) return 'honeypot';

  const ft = Number(body._ft);
  if (!body._ft || !Number.isFinite(ft)) return 'no-fill-time';
  if (ft < MIN_FILL_MS) return `too-fast-${Math.round(ft)}ms`;

  const first = String(body.first_name || '').trim().toLowerCase();
  const last = String(body.last_name || '').trim().toLowerCase();
  if (first === 'test' && (last === 'user' || last === 'test')) return 'test-name';

  return null;
}

function logBlocked(form, reason, body) {
  const copy = { ...body };
  delete copy._gotcha;
  console.warn(`[inquiry-blocked] form=${form} reason=${reason}`, JSON.stringify(copy).slice(0, 4000));
}

module.exports = { botReason, logBlocked };

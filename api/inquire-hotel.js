// POST /api/inquire-hotel — VIP hotel booking inquiry endpoint.
// Same pattern as inquire-trip but with hotel-specific labeling.

const crypto = require('crypto');
const { buildOwnerEmailHTML, buildClientReceiptHTML, sendBrevoEmail, escapeHtml } = require('./_brevo');
const { createEnquiryTask } = require('./_asana');
const { botReason, logBlocked } = require('./_spam');

module.exports = async (req, res) => {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const apiKey = process.env.BREVO_API_KEY;
  if (!apiKey) {
    return res.status(500).json({ error: 'BREVO_API_KEY not configured on the server' });
  }

  let body = req.body;
  if (typeof body === 'string') {
    try { body = JSON.parse(body); } catch (e) {
      const params = new URLSearchParams(body);
      body = Object.fromEntries(params.entries());
    }
  }
  body = body || {};

  // Villa inquiries from the Rental Escapes white-label site arrive here from
  // the Gmail Apps Script (scripts/villa-inquiry-gmail.gs), not a browser.
  // They are checked by a shared secret instead of the bot filter.
  if (body.form_type === 'villa') {
    return handleVillaInquiry(req, res, body, apiKey);
  }

  // Bot filter (honeypot, fill time, placeholder names). Bots get a normal
  // success response so they don't adapt; nothing is emailed or sent to Asana.
  const blocked = botReason(body);
  if (blocked) {
    logBlocked('hotel', blocked, body);
    return res.status(200).json({ ok: true });
  }

  const clientName = [body.first_name, body.last_name].filter(Boolean).join(' ').trim();
  const clientEmail = (body.email || '').trim();
  if (!clientEmail) {
    return res.status(400).json({ error: 'Email is required.' });
  }

  const ownerHtml = buildOwnerEmailHTML({
    formType: 'hotel_booking',
    fields: body,
    clientName,
    clientEmail
  });
  const clientHtml = buildClientReceiptHTML({
    formType: 'hotel_booking',
    fields: body,
    clientName
  });

  // 1) Notify Wilson (critical)
  const ownerResult = await sendBrevoEmail({
    apiKey,
    to: 'wilson@wanderbywilson.com',
    replyTo: { email: clientEmail, name: clientName || clientEmail },
    subject: `New VIP hotel booking inquiry — ${clientName || clientEmail}`,
    html: ownerHtml
  });

  if (!ownerResult.ok) {
    console.error('Brevo owner send failed:', ownerResult.error);
    return res.status(502).json({ error: 'Failed to send. Please try again or email wilson@wanderbywilson.com directly.' });
  }

  // 2) Client receipt (non-fatal)
  const clientResult = await sendBrevoEmail({
    apiKey,
    to: clientEmail,
    toName: clientName || clientEmail,
    sender: { name: 'Wilson Schubert', email: 'wilson@wanderbywilson.com' },
    replyTo: { email: 'wilson@wanderbywilson.com', name: 'Wilson Schubert' },
    subject: 'Thank you for your inquiry!',
    html: clientHtml
  });
  if (!clientResult.ok) {
    console.error('Brevo client receipt send failed (non-fatal):', clientResult.error);
  }

  // 3) Asana task (non-fatal)
  const asanaResult = await createEnquiryTask({
    formType: 'hotel_booking',
    fields: body,
    clientName,
    clientEmail
  });
  if (!asanaResult.ok) {
    console.error('Asana task creation failed (non-fatal):', asanaResult.error);
  }

  return res.status(200).json({ ok: true });
};

// ── Villa inquiries (Rental Escapes → Gmail → Apps Script → here) ─────────
// Wilson already gets Rental Escapes' own email, so there's no owner email.
// Steps: client receipt (quote-first villa copy) → Asana task tagged
// "Villa Inquiry". Receipt failure returns 502 so the script retries on its
// next run; nothing has been created at that point, so a retry can't
// double up. dry_run returns the rendered receipt without sending anything.

const VILLA_FIELDS = ['villa', 'location', 'check_in', 'check_out', 'guests', 'budget', 'phone', 'message'];

function secretOk(req) {
  const expected = process.env.VILLA_INQUIRY_SECRET || '';
  const got = String((req.headers && req.headers['x-villa-secret']) || '');
  if (!expected || got.length !== expected.length) return false;
  return crypto.timingSafeEqual(Buffer.from(got), Buffer.from(expected));
}

async function handleVillaInquiry(req, res, body, apiKey) {
  if (!process.env.VILLA_INQUIRY_SECRET) {
    return res.status(500).json({ error: 'VILLA_INQUIRY_SECRET not configured on the server' });
  }
  if (!secretOk(req)) return res.status(401).json({ error: 'Unauthorized' });

  const clientEmail = String(body.email || '').trim();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(clientEmail)) {
    return res.status(400).json({ error: 'A valid guest email is required.' });
  }
  const clientName = [body.first_name, body.last_name].filter(Boolean).join(' ').trim();

  // Receipt "For your records" rows: only the villa fields, in order, escaped.
  // _villa_name stays raw (the receipt body escapes it; '_' keys skip the rows).
  const receiptFields = { first_name: body.first_name || '', _villa_name: String(body.villa || '') };
  for (const k of VILLA_FIELDS) {
    if (body[k]) receiptFields[k] = escapeHtml(String(body[k]));
  }
  const clientHtml = buildClientReceiptHTML({ formType: 'villa', fields: receiptFields, clientName });

  // Asana gets everything, including the villa page link and property id.
  const asanaFields = {};
  for (const k of [...VILLA_FIELDS, 'villa_url', 'property_id']) {
    if (body[k]) asanaFields[k] = String(body[k]);
  }

  if (body.dry_run) {
    const { buildTaskTitle, buildTaskNotes, subtasksForFormType } = require('./_asana');
    return res.status(200).json({
      ok: true,
      dry_run: true,
      to: clientEmail,
      subject: 'Thank you for your inquiry!',
      html: clientHtml,
      asana: {
        title: buildTaskTitle({ clientName, fields: asanaFields }),
        notes: buildTaskNotes({ fields: asanaFields, formType: 'villa', clientEmail }),
        subtasks: subtasksForFormType('villa').map(s => s.name),
      },
    });
  }

  const clientResult = await sendBrevoEmail({
    apiKey,
    to: clientEmail,
    toName: clientName || clientEmail,
    sender: { name: 'Wilson Schubert', email: 'wilson@wanderbywilson.com' },
    replyTo: { email: 'wilson@wanderbywilson.com', name: 'Wilson Schubert' },
    subject: 'Thank you for your inquiry!',
    html: clientHtml
  });
  if (!clientResult.ok) {
    console.error('Villa receipt send failed:', clientResult.error);
    return res.status(502).json({ error: 'Receipt send failed', detail: clientResult.error });
  }

  const asanaResult = await createEnquiryTask({
    formType: 'villa',
    fields: asanaFields,
    clientName,
    clientEmail
  });
  if (!asanaResult.ok) {
    console.error('Villa Asana task failed (non-fatal):', asanaResult.error);
  }

  return res.status(200).json({ ok: true, receipt: true, asana: !!asanaResult.ok, taskGid: asanaResult.taskGid || null });
}

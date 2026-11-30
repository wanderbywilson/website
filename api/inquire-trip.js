// POST /api/inquire-trip — receives the trip inquiry form, sends a branded
// email to Wilson via Brevo. Reply-To is set to the client so Wilson can
// hit reply and continue the conversation in their inbox.

const { buildOwnerEmailHTML, buildClientReceiptHTML, sendBrevoEmail } = require('./_brevo');
const { createEnquiryTask } = require('./_asana');
const { botReason, logBlocked } = require('./_spam');

module.exports = async (req, res) => {
  // Basic CORS + method check (we only POST from our own forms)
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const apiKey = process.env.BREVO_API_KEY;
  if (!apiKey) {
    return res.status(500).json({ error: 'BREVO_API_KEY not configured on the server' });
  }

  // Parse body (Vercel parses JSON automatically; if form-encoded, parse manually)
  let body = req.body;
  if (typeof body === 'string') {
    try { body = JSON.parse(body); } catch (e) {
      const params = new URLSearchParams(body);
      body = Object.fromEntries(params.entries());
    }
  }
  body = body || {};

  // Bot filter (honeypot, fill time, placeholder names). Bots get a normal
  // success response so they don't adapt; nothing is emailed or sent to Asana.
  const blocked = botReason(body);
  if (blocked) {
    logBlocked('trip', blocked, body);
    return res.status(200).json({ ok: true });
  }

  // Required-ish fields
  const clientName = [body.first_name, body.last_name].filter(Boolean).join(' ').trim();
  const clientEmail = (body.email || '').trim();
  if (!clientEmail) {
    return res.status(400).json({ error: 'Email is required.' });
  }

  // Build both emails up front
  const ownerHtml = buildOwnerEmailHTML({
    formType: 'custom_trip',
    fields: body,
    clientName,
    clientEmail
  });
  const clientHtml = buildClientReceiptHTML({
    formType: 'custom_trip',
    fields: body,
    clientName
  });

  // 1) Notify Wilson (this is the critical send — if it fails, the form fails)
  const ownerResult = await sendBrevoEmail({
    apiKey,
    to: 'wilson@wanderbywilson.com',
    replyTo: { email: clientEmail, name: clientName || clientEmail },
    subject: `New trip inquiry — ${clientName || clientEmail}`,
    html: ownerHtml
  });

  if (!ownerResult.ok) {
    console.error('Brevo owner send failed:', ownerResult.error);
    return res.status(502).json({ error: 'Failed to send. Please try again or email wilson@wanderbywilson.com directly.' });
  }

  // 2) Send the client receipt — non-fatal: if this fails, the form
  //    submission is still considered successful since Wilson got the
  //    inquiry. We just log the error so it's visible in Vercel logs.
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

  // 3) Asana task (non-fatal). Lands in the project's Enquiries section,
  //    assigned to Wilson (the owner of the personal access token).
  const asanaResult = await createEnquiryTask({
    formType: 'custom_trip',
    fields: body,
    clientName,
    clientEmail
  });
  if (!asanaResult.ok) {
    console.error('Asana task creation failed (non-fatal):', asanaResult.error);
  }

  return res.status(200).json({ ok: true });
};

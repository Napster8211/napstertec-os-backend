// Sends email through the Resend HTTP API.
// No extra package is needed: the code uses fetch.
// Settings: RESEND_API_KEY and MAIL_FROM (a verified sender address).
const RESEND_ENDPOINT = 'https://api.resend.com/emails';

function createMailer(env = process.env, fetchImpl = fetch) {
  const apiKey = env.RESEND_API_KEY;
  const from = env.MAIL_FROM;
  const configured = Boolean(apiKey && from);

  function isConfigured() {
    return configured;
  }

  async function sendEmail({ to, subject, text }) {
    if (!configured) throw new Error('Email is not configured.');

    const response = await fetchImpl(RESEND_ENDPOINT, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        from,
        to: [to],
        subject,
        text
      })
    });

    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      throw new Error(`Email send failed (${response.status}): ${String(detail).slice(0, 200)}`);
    }
    return true;
  }

  async function sendCode({ to, code, expiresInMinutes }) {
    return sendEmail({
      to,
      subject: 'Your NapsterTec sign-in code',
      text: `Your sign-in code is ${code}. It expires in ${expiresInMinutes} minutes. `
        + 'If you did not try to sign in, change your password.'
    });
  }

  return { isConfigured, sendEmail, sendCode };
}

module.exports = { RESEND_ENDPOINT, createMailer };

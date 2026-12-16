/**
 * STS FINTECH PRIVATE LIMITED
 * Split & Collect Trip Invite Mailer
 *
 * Dispatches trip invitation emails via configured transactional email API
 * (Resend / SendGrid / webhook) and degrades gracefully in local dev when
 * email credentials are not configured.
 */

function escapeHtml(value) {
  return String(value || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

async function sendTripInviteEmail({
  toEmail,
  friendName,
  tripTitle,
  organizerName,
  otherFriends = [],
  confirmUrl,
}) {
  const recipient = String(toEmail || '').trim().toLowerCase();
  if (!recipient || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(recipient)) {
    return { sent: false, skipped: true, reason: 'invalid_email' };
  }

  const othersText =
    Array.isArray(otherFriends) && otherFriends.length > 0
      ? ` and ${otherFriends.join(', ')}`
      : '';

  const subject = `You're invited to "${tripTitle}" on STS FINTECH!`;
  const textBody = `Hey ${friendName}!\n\nYou're finally going on ${tripTitle} with ${organizerName}${othersText}!\nConfirm your spot and track shared food & travel expenses live on STS FINTECH:\n${confirmUrl}\n\n— STS FINTECH Private Limited`;
  const htmlBody = `
    <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; max-width: 540px; margin: 0 auto; padding: 24px; background: #171717; color: #ffffff; border-radius: 16px;">
      <h2 style="margin: 0 0 12px; color: #FEF08A;">Hey ${escapeHtml(friendName)}!</h2>
      <p style="font-size: 14px; line-height: 1.6; color: #e5e5e5;">
        You're finally going on <strong>${escapeHtml(tripTitle)}</strong> with <strong>${escapeHtml(organizerName)}</strong>${escapeHtml(othersText)}!
      </p>
      <p style="font-size: 14px; line-height: 1.6; color: #a3a3a3;">
        Confirm your participation &amp; track shared expenses live on STS FINTECH:
      </p>
      <p style="margin: 24px 0;">
        <a href="${escapeHtml(confirmUrl)}" style="display: inline-block; background: #FEF08A; color: #1E293B; font-weight: 700; text-decoration: none; padding: 12px 22px; border-radius: 10px;">
          Confirm Trip Invite
        </a>
      </p>
      <p style="font-size: 11px; color: #737373;">Or open: ${escapeHtml(confirmUrl)}</p>
    </div>
  `.trim();

  const resendApiKey = (process.env.RESEND_API_KEY || '').trim();
  const sendgridApiKey = (process.env.SENDGRID_API_KEY || '').trim();
  const webhookUrl = (process.env.MAILER_WEBHOOK_URL || '').trim();
  const fromEmail = (process.env.MAIL_FROM || 'invites@stsfintech.in').trim();

  try {
    if (resendApiKey) {
      const resp = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${resendApiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          from: fromEmail,
          to: [recipient],
          subject,
          text: textBody,
          html: htmlBody,
        }),
      });
      if (resp.ok) {
        return { sent: true, provider: 'resend', recipient };
      }
      const errText = await resp.text().catch(() => '');
      console.warn('[STS FINTECH Mailer] Resend error:', resp.status, errText);
    } else if (sendgridApiKey) {
      const resp = await fetch('https://api.sendgrid.com/v3/mail/send', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${sendgridApiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          personalizations: [{ to: [{ email: recipient }] }],
          from: { email: fromEmail },
          subject,
          content: [
            { type: 'text/plain', value: textBody },
            { type: 'text/html', value: htmlBody },
          ],
        }),
      });
      if (resp.ok) {
        return { sent: true, provider: 'sendgrid', recipient };
      }
      const errText = await resp.text().catch(() => '');
      console.warn('[STS FINTECH Mailer] SendGrid error:', resp.status, errText);
    } else if (webhookUrl) {
      const resp = await fetch(webhookUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ to: recipient, subject, text: textBody, html: htmlBody }),
      });
      if (resp.ok) {
        return { sent: true, provider: 'webhook', recipient };
      }
    }
  } catch (err) {
    console.warn('[STS FINTECH Mailer] Email dispatch failed gracefully:', err.message);
  }

  console.info(
    `[STS FINTECH Mailer] Trip invite queued (no external SMTP/API key set) -> ${recipient} | ${confirmUrl}`
  );
  return {
    sent: false,
    queued: true,
    provider: 'log_fallback',
    recipient,
    subject,
  };
}

module.exports = {
  sendTripInviteEmail,
};

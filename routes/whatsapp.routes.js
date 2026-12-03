const express = require('express');
const authenticate = require('../middleware/authenticate');

const router = express.Router();

const GRAPH_API_VERSION = 'v21.0';

const cleanWhatsAppPhone = (rawPhone) => {
  let digits = String(rawPhone || '').replace(/[^0-9]/g, '');
  if (digits.length === 10) {
    digits = `91${digits}`;
  }
  return digits;
};

/**
 * POST /api/whatsapp/send-qr
 * Sends a UPI QR PNG image + custom caption directly via Meta WhatsApp Cloud API
 * when configured, or returns { sent: false, mode: 'web_fallback' } cleanly.
 */
router.post('/send-qr', authenticate, async (req, res) => {
  try {
    const { phone, message, qrImageBase64 } = req.body || {};
    const cleanedPhone = cleanWhatsAppPhone(phone);

    const accessToken = (process.env.WHATSAPP_ACCESS_TOKEN || '').trim();
    const phoneNumberId = (process.env.WHATSAPP_PHONE_NUMBER_ID || '').trim();

    if (!accessToken || !phoneNumberId) {
      return res.status(200).json({
        success: true,
        sent: false,
        mode: 'web_fallback',
      });
    }

    if (!cleanedPhone || cleanedPhone.length < 10) {
      return res.status(200).json({
        success: false,
        sent: false,
        mode: 'web_fallback',
        reason: 'Recipient phone number is missing or invalid.',
      });
    }

    if (!qrImageBase64 || typeof qrImageBase64 !== 'string') {
      return res.status(200).json({
        success: false,
        sent: false,
        mode: 'web_fallback',
        reason: 'QR image payload is missing.',
      });
    }

    const base64Data = qrImageBase64.replace(/^data:image\/\w+;base64,/, '');
    const imageBuffer = Buffer.from(base64Data, 'base64');

    if (!imageBuffer || imageBuffer.length === 0) {
      return res.status(200).json({
        success: false,
        sent: false,
        mode: 'web_fallback',
        reason: 'Invalid QR image data.',
      });
    }

    // 1. Upload PNG buffer to Meta WhatsApp Cloud Media API
    const formData = new FormData();
    formData.append('messaging_product', 'whatsapp');
    formData.append('type', 'image/png');
    formData.append(
      'file',
      new Blob([imageBuffer], { type: 'image/png' }),
      'sts-upi-qr.png'
    );

    const mediaResponse = await fetch(
      `https://graph.facebook.com/${GRAPH_API_VERSION}/${encodeURIComponent(
        phoneNumberId
      )}/media`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
        },
        body: formData,
      }
    );

    const mediaData = await mediaResponse.json().catch(() => ({}));
    if (!mediaResponse.ok || !mediaData?.id) {
      console.warn(
        '[STS FINTECH WhatsApp] Media upload failed:',
        mediaData?.error?.message || mediaResponse.status
      );
      return res.status(200).json({
        success: false,
        sent: false,
        mode: 'web_fallback',
        reason: mediaData?.error?.message || 'WhatsApp media upload failed.',
      });
    }

    // 2. Send WhatsApp image message with custom reminder text as caption
    const msgResponse = await fetch(
      `https://graph.facebook.com/${GRAPH_API_VERSION}/${encodeURIComponent(
        phoneNumberId
      )}/messages`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          messaging_product: 'whatsapp',
          recipient_type: 'individual',
          to: cleanedPhone,
          type: 'image',
          image: {
            id: mediaData.id,
            caption: String(message || ''),
          },
        }),
      }
    );

    const msgData = await msgResponse.json().catch(() => ({}));
    if (!msgResponse.ok) {
      console.warn(
        '[STS FINTECH WhatsApp] Message send failed:',
        msgData?.error?.message || msgResponse.status
      );
      return res.status(200).json({
        success: false,
        sent: false,
        mode: 'web_fallback',
        reason: msgData?.error?.message || 'WhatsApp message send failed.',
      });
    }

    return res.status(200).json({
      success: true,
      sent: true,
      mode: 'cloud_api',
      messageId: msgData?.messages?.[0]?.id || null,
    });
  } catch (err) {
    console.warn('[STS FINTECH WhatsApp] Cloud API error:', err.message);
    return res.status(200).json({
      success: false,
      sent: false,
      mode: 'web_fallback',
      reason: err.message,
    });
  }
});

module.exports = router;

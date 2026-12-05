/**
 * WhatsApp Messaging Service for Akshaya Deluxe Hostel
 * Supports:
 * 1. Meta WhatsApp Business Cloud API (WHATSAPP_TOKEN, WHATSAPP_PHONE_NUMBER_ID)
 * 2. Twilio WhatsApp Messaging (TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_WHATSAPP_NUMBER)
 * 3. Generic WhatsApp Gateway / Webhook (WHATSAPP_API_URL, WHATSAPP_API_KEY)
 * 
 * Includes status tracking, phone normalization (+91), deduplication, and error resilience.
 */

const { getDb } = require('../config/db');

/**
 * Format phone number for WhatsApp with +91 country code
 * @param {string} rawPhone 
 * @returns {string} E.164 formatted number e.g. "919885297517"
 */
function normalizeWhatsAppPhone(rawPhone) {
  if (!rawPhone) return '';
  const digits = String(rawPhone).replace(/\D/g, '');
  if (!digits || /^(\d)\1+$/.test(digits)) return '';
  if (digits.length === 10) {
    return /^[6-9]\d{9}$/.test(digits) ? `91${digits}` : '';
  }
  if (digits.length === 11 && digits.startsWith('0')) {
    const sub = digits.slice(1);
    return /^[6-9]\d{9}$/.test(sub) ? `91${sub}` : '';
  }
  if (digits.length === 12 && digits.startsWith('91')) {
    return /^91[6-9]\d{9}$/.test(digits) ? digits : '';
  }
  if (digits.length >= 11 && digits.length <= 15) {
    return digits;
  }
  return '';
}

function getWhatsAppProviderStatus() {
  const metaToken = String(process.env.WHATSAPP_TOKEN || process.env.META_WHATSAPP_TOKEN || '').trim();
  const metaPhoneId = String(process.env.WHATSAPP_PHONE_NUMBER_ID || '').trim();
  const twilioSid = String(process.env.TWILIO_ACCOUNT_SID || '').trim();
  const twilioAuth = String(process.env.TWILIO_AUTH_TOKEN || '').trim();
  const genericUrl = String(process.env.WHATSAPP_API_URL || '').trim();

  if (metaToken && metaPhoneId) return { configured: true, provider: 'meta_cloud_api' };
  if (twilioSid && twilioAuth) return { configured: true, provider: 'twilio' };
  if (genericUrl) return { configured: true, provider: 'generic_gateway' };
  return { configured: false, provider: null };
}

/**
 * Send WhatsApp Welcome Message to an approved student
 * @param {object} student 
 * @returns {Promise<{ success: boolean, status: string, messageId?: string, error?: string }>}
 */
async function sendWelcomeWhatsApp(student) {
  if (!student || !student.id) {
    return { success: false, status: 'INVALID_STUDENT', error: 'Student record missing' };
  }

  const db = await getDb();
  const studentId = student.id;
  const rawPhone = student.phone || student.mobile;
  const phone = normalizeWhatsAppPhone(rawPhone);
  const studentName = student.studentName || student.studentname || student.name || 'Student';
  const appId = student.applicationId || student.applicationid || `AKS-APP-${studentId}`;

  if (!phone || phone.length < 10) {
    const errorMsg = 'Invalid phone number format for WhatsApp delivery.';
    await db.query(
      `UPDATE students SET whatsappStatus = 'FAILED', whatsappError = $1, updatedAt = CURRENT_TIMESTAMP WHERE id = $2`,
      [errorMsg, studentId]
    ).catch(() => {});
    return { success: false, status: 'FAILED', error: errorMsg };
  }

  // Idempotency check: verify welcome message hasn't already been sent
  const { rows: existingRows } = await db.query(
    `SELECT whatsappStatus FROM students WHERE id = $1`,
    [studentId]
  );
  if (existingRows.length > 0 && existingRows[0].whatsappstatus === 'SENT') {
    console.log(`[WhatsApp] Welcome message already sent to student #${studentId} (${phone}). Skipping duplicate.`);
    return { success: true, status: 'ALREADY_SENT', message: 'Welcome message already sent' };
  }

  const welcomeMessage = `Welcome to Akshaya Deluxe Hostel, ${studentName}! 🎉\n\nYour admission application (${appId}) has been APPROVED by the hostel administration.\n\nYou can now log in to the Student Portal using your registered mobile number (${rawPhone}) and password:\nhttps://akshayapg.onrender.com/student-login.html\n\nWe look forward to welcoming you! For queries, contact hostel support at +91 98852 97517.`;

  // Detect configured messaging provider
  const metaToken = process.env.WHATSAPP_TOKEN || process.env.META_WHATSAPP_TOKEN;
  const metaPhoneId = process.env.WHATSAPP_PHONE_NUMBER_ID;

  const twilioSid = process.env.TWILIO_ACCOUNT_SID;
  const twilioAuth = process.env.TWILIO_AUTH_TOKEN;
  const twilioFrom = process.env.TWILIO_WHATSAPP_NUMBER || 'whatsapp:+14155238886';

  const genericUrl = process.env.WHATSAPP_API_URL;
  const genericKey = process.env.WHATSAPP_API_KEY;

  let providerStatus = 'PENDING_PROVIDER_SETUP';
  let messageId = null;
  let deliveryError = null;

  try {
    if (metaToken && metaPhoneId) {
      // 1. Meta WhatsApp Cloud API
      const response = await fetch(`https://graph.facebook.com/v20.0/${metaPhoneId}/messages`, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${metaToken}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          messaging_product: 'whatsapp',
          recipient_type: 'individual',
          to: phone,
          type: 'text',
          text: { preview_url: true, body: welcomeMessage }
        })
      });

      const resData = await response.json();
      if (response.ok && resData.messages && resData.messages[0]) {
        providerStatus = 'SENT';
        messageId = resData.messages[0].id;
      } else {
        providerStatus = 'FAILED';
        deliveryError = (resData.error && resData.error.message) || JSON.stringify(resData);
      }
    } else if (twilioSid && twilioAuth) {
      // 2. Twilio WhatsApp API
      const twilioEndpoint = `https://api.twilio.com/2010-04-01/Accounts/${twilioSid}/Messages.json`;
      const formParams = new URLSearchParams();
      formParams.append('From', twilioFrom.startsWith('whatsapp:') ? twilioFrom : `whatsapp:${twilioFrom}`);
      formParams.append('To', `whatsapp:+${phone}`);
      formParams.append('Body', welcomeMessage);

      const response = await fetch(twilioEndpoint, {
        method: 'POST',
        headers: {
          'Authorization': 'Basic ' + Buffer.from(`${twilioSid}:${twilioAuth}`).toString('base64'),
          'Content-Type': 'application/x-www-form-urlencoded'
        },
        body: formParams.toString()
      });

      const resData = await response.json();
      if (response.ok && resData.sid) {
        providerStatus = 'SENT';
        messageId = resData.sid;
      } else {
        providerStatus = 'FAILED';
        deliveryError = resData.message || JSON.stringify(resData);
      }
    } else if (genericUrl) {
      // 3. Generic WhatsApp Gateway
      const response = await fetch(genericUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(genericKey ? { 'Authorization': `Bearer ${genericKey}` } : {})
        },
        body: JSON.stringify({
          phone: `+${phone}`,
          message: welcomeMessage
        })
      });

      const resData = await response.json().catch(() => ({}));
      if (response.ok) {
        providerStatus = 'SENT';
        messageId = resData.messageId || resData.id || `MSG-${Date.now()}`;
      } else {
        providerStatus = 'FAILED';
        deliveryError = resData.error || `HTTP ${response.status}`;
      }
    } else {
      // No external provider configured in environment
      providerStatus = 'PENDING_PROVIDER_SETUP';
      deliveryError = 'WhatsApp provider credentials not configured. Configure WHATSAPP_TOKEN & WHATSAPP_PHONE_NUMBER_ID or TWILIO credentials in environment.';
      console.log(`[WhatsApp Service] ${deliveryError}`);
    }
  } catch (err) {
    providerStatus = 'FAILED';
    deliveryError = err.message;
    console.error('[WhatsApp Service] Delivery Exception:', err);
  }

  // Record delivery status in database
  try {
    await db.query(
      `UPDATE students 
       SET whatsappStatus = $1, 
           whatsappSentAt = ${providerStatus === 'SENT' ? 'CURRENT_TIMESTAMP' : 'NULL'}, 
           whatsappMessageId = $2, 
           whatsappError = $3, 
           updatedAt = CURRENT_TIMESTAMP 
       WHERE id = $4`,
      [providerStatus, messageId, deliveryError, studentId]
    );

    // Record in reminders table for audit trail
    await db.query(
      `INSERT INTO reminders (studentId, title, message, channel, status)
       VALUES ($1, $2, $3, $4, $5)`,
      [
        studentId,
        'Welcome & Admission Approval',
        welcomeMessage,
        'whatsapp',
        providerStatus.toLowerCase()
      ]
    );
  } catch (dbErr) {
    console.error('[WhatsApp Service] Error recording status in database:', dbErr);
  }

  return {
    success: providerStatus === 'SENT',
    status: providerStatus,
    messageId,
    error: deliveryError
  };
}

/**
 * Send rent reminder via WhatsApp strictly to a parent/guardian phone number.
 * Never dispatches to student phone numbers.
 */
async function sendParentWhatsAppReminder({
  parentPhone,
  toPhone,
  messageText,
  templateName = '',
  templateParams = []
}) {
  const effectiveRawPhone = parentPhone || toPhone || '';
  const phone = normalizeWhatsAppPhone(effectiveRawPhone);
  if (!phone || phone.length < 10) {
    return {
      success: false,
      status: 'FAILED',
      error: 'Valid registered parent phone number is missing or invalid.'
    };
  }

  const metaToken = String(process.env.WHATSAPP_TOKEN || process.env.META_WHATSAPP_TOKEN || '').trim();
  const metaPhoneId = String(process.env.WHATSAPP_PHONE_NUMBER_ID || '').trim();

  const twilioSid = String(process.env.TWILIO_ACCOUNT_SID || '').trim();
  const twilioAuth = String(process.env.TWILIO_AUTH_TOKEN || '').trim();
  const twilioFrom = String(process.env.TWILIO_WHATSAPP_NUMBER || 'whatsapp:+14155238886').trim();

  const genericUrl = String(process.env.WHATSAPP_API_URL || '').trim();
  const genericKey = String(process.env.WHATSAPP_API_KEY || '').trim();

  const effectiveTemplate = String(templateName || process.env.WHATSAPP_RENT_TEMPLATE_NAME || '').trim();

  try {
    if (metaToken && metaPhoneId) {
      const payload = effectiveTemplate
        ? {
            messaging_product: 'whatsapp',
            recipient_type: 'individual',
            to: phone,
            type: 'template',
            template: {
              name: effectiveTemplate,
              language: { code: process.env.WHATSAPP_TEMPLATE_LANG || 'en' },
              ...(Array.isArray(templateParams) && templateParams.length > 0
                ? {
                    components: [
                      {
                        type: 'body',
                        parameters: templateParams.map(val => ({ type: 'text', text: String(val ?? '') }))
                      }
                    ]
                  }
                : {})
            }
          }
        : {
            messaging_product: 'whatsapp',
            recipient_type: 'individual',
            to: phone,
            type: 'text',
            text: { preview_url: false, body: messageText }
          };

      const response = await fetch(`https://graph.facebook.com/v20.0/${metaPhoneId}/messages`, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${metaToken}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(payload)
      });

      const resData = await response.json().catch(() => ({}));
      if (response.ok && resData.messages && resData.messages[0] && resData.messages[0].id) {
        return {
          success: true,
          status: 'SENT',
          deliveryStatus: resData.messages[0].message_status || 'accepted',
          messageId: resData.messages[0].id,
          providerResponse: JSON.stringify(resData)
        };
      }
      return {
        success: false,
        status: 'FAILED',
        deliveryStatus: 'failed',
        providerResponse: JSON.stringify(resData),
        error: (resData.error && resData.error.message) || `Meta WhatsApp API error (HTTP ${response.status})`
      };
    }

    if (twilioSid && twilioAuth) {
      const twilioEndpoint = `https://api.twilio.com/2010-04-01/Accounts/${twilioSid}/Messages.json`;
      const formParams = new URLSearchParams();
      formParams.append('From', twilioFrom.startsWith('whatsapp:') ? twilioFrom : `whatsapp:${twilioFrom}`);
      formParams.append('To', `whatsapp:+${phone}`);
      formParams.append('Body', messageText);

      const response = await fetch(twilioEndpoint, {
        method: 'POST',
        headers: {
          'Authorization': 'Basic ' + Buffer.from(`${twilioSid}:${twilioAuth}`).toString('base64'),
          'Content-Type': 'application/x-www-form-urlencoded'
        },
        body: formParams.toString()
      });

      const resData = await response.json().catch(() => ({}));
      if (response.ok && resData.sid) {
        return {
          success: true,
          status: 'SENT',
          deliveryStatus: resData.status || 'queued',
          messageId: resData.sid,
          providerResponse: JSON.stringify({ sid: resData.sid, status: resData.status })
        };
      }
      return {
        success: false,
        status: 'FAILED',
        deliveryStatus: 'failed',
        providerResponse: JSON.stringify(resData),
        error: resData.message || `Twilio WhatsApp API error (HTTP ${response.status})`
      };
    }

    if (genericUrl) {
      const response = await fetch(genericUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(genericKey ? { 'Authorization': `Bearer ${genericKey}` } : {})
        },
        body: JSON.stringify({
          phone: `+${phone}`,
          message: messageText,
          templateName: effectiveTemplate || undefined,
          templateParams
        })
      });

      const resData = await response.json().catch(() => ({}));
      const msgId = resData.messageId || resData.id || resData.sid || null;
      if (response.ok && msgId) {
        return {
          success: true,
          status: 'SENT',
          deliveryStatus: resData.status || 'accepted',
          messageId: msgId,
          providerResponse: JSON.stringify(resData)
        };
      }
      return {
        success: false,
        status: 'FAILED',
        deliveryStatus: 'failed',
        providerResponse: JSON.stringify(resData),
        error: resData.error || (response.ok ? 'Provider did not return a valid message acceptance ID.' : `WhatsApp Gateway HTTP ${response.status}`)
      };
    }

    return {
      success: false,
      status: 'FAILED',
      deliveryStatus: 'not_configured',
      error: 'WhatsApp provider credentials not configured. Set WHATSAPP_TOKEN & WHATSAPP_PHONE_NUMBER_ID (or Twilio/Gateway env vars).'
    };
  } catch (err) {
    return {
      success: false,
      status: 'FAILED',
      deliveryStatus: 'error',
      error: err.message
    };
  }
}

module.exports = {
  sendWelcomeWhatsApp,
  sendParentWhatsAppReminder,
  normalizeWhatsAppPhone,
  getWhatsAppProviderStatus
};

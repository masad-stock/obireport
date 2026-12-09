import { Resend } from 'resend';
import { escapeHtml, isSafeHttpsUrl } from '../utils/security.ts';

let resend: Resend | null = null;
let cachedKey: string | undefined;

function getResendClient(): Resend {
  const apiKey = process.env.RESEND_API_KEY?.trim();
  if (!apiKey) {
    throw new Error('RESEND_API_KEY not configured');
  }
  if (!resend || cachedKey !== apiKey) {
    resend = new Resend(apiKey);
    cachedKey = apiKey;
  }
  return resend;
}

export async function sendPaymentReceiptEmail(
  email: string,
  name: string | null,
  packageName: string,
  credits: number,
  amountKes: number,
  reference: string
): Promise<void> {
  if (!process.env.RESEND_API_KEY?.trim()) {
    return;
  }

  try {
    const client = getResendClient();
    const emailFrom = process.env.EMAIL_FROM?.trim() || 'ObiReport <noreply@obireport.app>';
    const rawAppUrl = process.env.APP_URL?.trim() || 'http://localhost:3000';
    const safeBaseUrl = isSafeHttpsUrl(rawAppUrl) || rawAppUrl.startsWith('http://localhost')
      ? rawAppUrl.replace(/\/+$/, '')
      : 'http://localhost:3000';

    const safeName = escapeHtml(name || 'there');
    const safePackage = escapeHtml(packageName);
    const safeReference = escapeHtml(reference);
    const safeDashboardUrl = escapeHtml(`${safeBaseUrl}/dashboard`);

    await client.emails.send({
      from: emailFrom,
      to: email,
      subject: `Your ObiReport Receipt - ${packageName.replace(/[\r\n]+/g, ' ')}`,
      html: `
        <div style="font-family: system-ui, sans-serif; max-width: 600px; margin: 0 auto; padding: 24px;">
          <h1 style="color: #1e293b; font-size: 24px;">Payment Receipt</h1>
          <p style="color: #475569; font-size: 16px; line-height: 1.6;">
            Hi ${safeName},<br><br>
            Thank you for your purchase! Your payment has been processed successfully.
          </p>
          <div style="background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 8px; padding: 20px; margin: 24px 0;">
            <table style="width: 100%; border-collapse: collapse;">
              <tr>
                <td style="padding: 8px 0; color: #64748b;">Package</td>
                <td style="padding: 8px 0; text-align: right; font-weight: 600;">${safePackage}</td>
              </tr>
              <tr>
                <td style="padding: 8px 0; color: #64748b;">Credits Added</td>
                <td style="padding: 8px 0; text-align: right; font-weight: 600;">${Number(credits)}</td>
              </tr>
              <tr>
                <td style="padding: 8px 0; color: #64748b;">Amount Paid</td>
                <td style="padding: 8px 0; text-align: right; font-weight: 600;">KES ${Number(amountKes).toLocaleString('en-KE')}</td>
              </tr>
              <tr>
                <td style="padding: 8px 0; color: #64748b;">Reference</td>
                <td style="padding: 8px 0; text-align: right; font-family: monospace; font-size: 12px;">${safeReference}</td>
              </tr>
            </table>
          </div>
          <p style="color: #475569; font-size: 16px; line-height: 1.6;">
            Your credits are now available in your <a href="${safeDashboardUrl}" style="color: #1d4ed8;">ObiReport dashboard</a>.
          </p>
          <hr style="border: none; border-top: 1px solid #e2e8f0; margin: 24px 0;">
          <p style="color: #94a3b8; font-size: 12px;">
            If you have any questions, contact support at support@obireport.app
          </p>
        </div>
      `,
    });

    console.log(`Payment receipt email sent to ${email}`);
  } catch (error) {
    console.error('Failed to send payment receipt email:', error);
  }
}

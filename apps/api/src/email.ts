import { config } from './config.js';

export const outbox: { to: string; subject: string; text: string }[] = []; // read by tests

/** Send an email. 'log' prints it (development); 'resend' uses the Resend HTTP API. */
export async function sendEmail(to: string, subject: string, text: string) {
  if (!config.isProd) { outbox.push({ to, subject, text }); if (outbox.length > 100) outbox.shift(); }
  if (config.email.provider === 'resend' && config.email.resendKey) {
    const r = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { authorization: `Bearer ${config.email.resendKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({ from: config.email.from, to, subject, text }),
    });
    if (!r.ok) throw new Error(`email failed: ${r.status} ${await r.text()}`);
    return;
  }
  // 'log' provider: print the email (development, or self-hosting without an email service yet)
  console.log(`\n[email] to=${to} subject=${subject}\n${text}\n`);
}

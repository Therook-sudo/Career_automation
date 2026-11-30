import crypto from 'crypto';
import http from 'http';
import { supabase } from '../lib/supabase';
import { cancelSequenceOnReply } from './emailOutreach';

interface OutreachWebhookPayload {
  type?: string;
  event?: string;
  contact_id?: string;
  contactId?: string;
  email?: string;
  email_id?: string;
  message_id?: string;
  data?: {
    email_id?: string;
    to?: string[];
    [key: string]: unknown;
  };
}

const MAX_BODY_BYTES = 1024 * 1024;

/** Constant-time comparison, so response timing does not leak the secret. */
function secretsMatch(provided: string, expected: string): boolean {
  const a = crypto.createHash('sha256').update(provided).digest();
  const b = crypto.createHash('sha256').update(expected).digest();
  return crypto.timingSafeEqual(a, b);
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let body = '';
    let size = 0;

    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error('Payload too large'));
        req.destroy();
        return;
      }
      body += chunk.toString('utf8');
    });
    req.on('end', () => resolve(body));
    req.on('error', reject);
  });
}

function sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(body)
  });
  res.end(body);
}

async function resolveContactId(payload: OutreachWebhookPayload): Promise<string | null> {
  const explicit = payload.contact_id || payload.contactId;
  if (explicit) return explicit;

  const email = payload.email || payload.data?.to?.[0];
  if (!email) return null;

  const { data, error } = await supabase
    .from('contacts')
    .select('id')
    .eq('email', email)
    .limit(1)
    .maybeSingle();

  if (error || !data) return null;
  return data.id;
}

async function handleReplied(payload: OutreachWebhookPayload): Promise<number> {
  const contactId = await resolveContactId(payload);
  if (!contactId) {
    console.warn('⚠️ Outreach webhook could not resolve a contact for reply event.');
    return 0;
  }

  await supabase
    .from('email_outreach')
    .update({ status: 'replied' })
    .eq('contact_id', contactId)
    .eq('status', 'sent');

  return cancelSequenceOnReply(contactId);
}

async function handleBounce(payload: OutreachWebhookPayload): Promise<number> {
  const providerMessageId =
    payload.data?.email_id || payload.email_id || payload.message_id || null;

  if (providerMessageId) {
    const { data, error } = await supabase
      .from('email_outreach')
      .update({ status: 'bounced' })
      .eq('provider_message_id', providerMessageId)
      .select('id');

    if (error) {
      console.error('⚠️ Could not mark bounced outreach:', error.message);
      return 0;
    }
    return data?.length || 0;
  }

  const contactId = await resolveContactId(payload);
  if (!contactId) return 0;

  const { data, error } = await supabase
    .from('email_outreach')
    .update({ status: 'bounced' })
    .eq('contact_id', contactId)
    .eq('status', 'sent')
    .select('id');

  if (error) return 0;
  return data?.length || 0;
}

/**
 * Minimal inbound webhook for reply/bounce notifications.
 *
 * Resend does not expose recipient replies directly, so this endpoint accepts
 * either:
 *   - a generic payload: { "type": "contact.replied", "contact_id": "..." } or
 *     { "type": "contact.replied", "email": "recruiter@example.com" }
 *   - a Resend-style event: { "type": "email.bounced", "data": { "email_id": "..." } }
 *
 * Protect it with OUTREACH_WEBHOOK_SECRET. Point your inbound-email provider
 * (or a forwarding rule) at POST /webhooks/outreach.
 *
 * The server always runs, because GET /health is what Docker's healthcheck
 * and the deploy script use to decide whether a new release is up. It is only
 * started once Telegram has authenticated the bot, so "healthy" means the bot
 * is really connected. Without OUTREACH_WEBHOOK_SECRET the webhook route
 * answers 404 and only /health is served.
 */
export function startOutreachWebhookServer(): http.Server {
  const secret = process.env.OUTREACH_WEBHOOK_SECRET || '';
  const port = Number(process.env.OUTREACH_WEBHOOK_PORT || 3001);
  const startedAt = Date.now();

  if (!secret) {
    console.log('ℹ️ OUTREACH_WEBHOOK_SECRET not set; reply/bounce webhook is disabled (health endpoint still served).');
  }

  const server = http.createServer(async (req, res) => {
    const requestUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);

    if (req.method === 'GET' && requestUrl.pathname === '/health') {
      return sendJson(res, 200, {
        ok: true,
        uptime_s: Math.round((Date.now() - startedAt) / 1000),
        webhook: Boolean(secret)
      });
    }

    if (!secret || req.method !== 'POST' || requestUrl.pathname !== '/webhooks/outreach') {
      return sendJson(res, 404, { error: 'Not found' });
    }

    // Header only: a secret in the query string ends up in proxy and access logs.
    const headerSecret = req.headers['x-webhook-secret'];
    if (typeof headerSecret !== 'string' || !secretsMatch(headerSecret, secret)) {
      return sendJson(res, 401, { error: 'Unauthorized' });
    }

    try {
      const raw = await readBody(req);
      const payload = JSON.parse(raw || '{}') as OutreachWebhookPayload;
      const eventType = String(payload.type || payload.event || '').toLowerCase();

      if (eventType.includes('repl') || eventType.includes('reply')) {
        const cancelled = await handleReplied(payload);
        return sendJson(res, 200, { ok: true, event: 'replied', cancelled });
      }

      if (eventType.includes('bounce') || eventType.includes('complain') || eventType.includes('fail')) {
        const updated = await handleBounce(payload);
        return sendJson(res, 200, { ok: true, event: 'bounced', updated });
      }

      return sendJson(res, 200, { ok: true, ignored: eventType || 'unknown' });
    } catch (error: any) {
      console.error('⚠️ Outreach webhook error:', error.message);
      return sendJson(res, 400, { error: 'Invalid payload' });
    }
  });

  server.listen(port, '0.0.0.0', () => {
    console.log(
      `🔔 HTTP server on port ${port}: GET /health${secret ? ', POST /webhooks/outreach' : ''}`
    );
  });

  return server;
}

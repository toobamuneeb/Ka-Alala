// POST /api/subscriptions/notifications
//
// Webhook for both stores - keeps public.subscriptions current even when the
// user never opens the app again (renewals, cancellations, expiry, refunds,
// billing problems).
//
// Apple:  App Store Connect > App > App Information > App Store Server
//         Notifications (Version 2), Production + Sandbox URL:
//         https://<admin domain>/api/subscriptions/notifications
// Google: Play Console > Monetize > Monetization setup > Real-time developer
//         notifications > a Pub/Sub topic whose push subscription points at:
//         https://<admin domain>/api/subscriptions/notifications?token=<RTDN_TOKEN>
import { NextResponse } from 'next/server';
import { decodeJwt } from 'jose';
import { fetchApple, fetchGoogle, saveSubscription } from '@/lib/subscriptions/stores';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

// https://developer.android.com/google/play/billing/rtdn-reference
const GOOGLE_EVENTS: Record<number, string> = {
  1: 'SUBSCRIPTION_RECOVERED',
  2: 'SUBSCRIPTION_RENEWED',
  3: 'SUBSCRIPTION_CANCELED',
  4: 'SUBSCRIPTION_PURCHASED',
  5: 'SUBSCRIPTION_ON_HOLD',
  6: 'SUBSCRIPTION_IN_GRACE_PERIOD',
  7: 'SUBSCRIPTION_RESTARTED',
  9: 'SUBSCRIPTION_DEFERRED',
  10: 'SUBSCRIPTION_PAUSED',
  12: 'SUBSCRIPTION_REVOKED',
  13: 'SUBSCRIPTION_EXPIRED',
  20: 'SUBSCRIPTION_PENDING_PURCHASE_CANCELED',
};

const ok = () => NextResponse.json({ ok: true });

export async function POST(req: Request) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let body: any;
  try {
    body = await req.json();
  } catch {
    return ok(); // nothing we can use; don't make the store retry
  }

  try {
    // ---- Apple (App Store Server Notifications V2) ----
    if (typeof body?.signedPayload === 'string') {
      // Only used to learn *which* subscription changed - its state is then
      // fetched from Apple, so a forged payload can't change anything.
      const payload = decodeJwt(body.signedPayload) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
      const signedTx = payload.data?.signedTransactionInfo;
      if (!signedTx) return ok(); // e.g. a TEST notification
      const tx = decodeJwt(signedTx) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

      const sub = await fetchApple(String(tx.transactionId ?? tx.originalTransactionId));
      if (!sub) return ok();
      const event = [payload.notificationType, payload.subtype].filter(Boolean).join(':');
      await saveSubscription(sub, sub.accountId, event);
      return ok();
    }

    // ---- Google (Real-time developer notifications via Pub/Sub push) ----
    if (body?.message?.data) {
      const expected = process.env.RTDN_TOKEN;
      if (!expected || new URL(req.url).searchParams.get('token') !== expected) {
        return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
      }
      const msg = JSON.parse(Buffer.from(body.message.data, 'base64').toString('utf8'));
      const n = msg.subscriptionNotification;
      if (!n?.purchaseToken) return ok(); // test / one-time product notification

      const sub = await fetchGoogle(n.purchaseToken);
      if (!sub) return ok();
      const event = GOOGLE_EVENTS[n.notificationType] ?? `TYPE_${n.notificationType}`;
      if (n.notificationType === 12) sub.storeStatus = 'revoked'; // refunded
      await saveSubscription(sub, sub.accountId, event);
      return ok();
    }

    return ok();
  } catch (e) {
    console.error('[subscriptions/notifications]', e);
    // Non-2xx makes Apple / Pub/Sub retry later.
    return NextResponse.json({ error: 'Failed' }, { status: 500 });
  }
}

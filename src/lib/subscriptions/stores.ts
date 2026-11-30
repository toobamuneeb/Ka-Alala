import 'server-only';
// Used by the /api/subscriptions/verify and /api/subscriptions/notifications
// routes.
//
// Nothing a phone or a webhook sends us is trusted as-is: we only take the
// transaction id / purchase token from it, then ask Apple or Google directly
// (over TLS, with our own credentials) what that subscription's state is.
// That answer is what gets saved.
import { decodeJwt, importPKCS8, SignJWT } from 'jose';
import { supabaseAdmin } from '@/lib/supabase/admin';

const env = (name: string) => {
  const v = process.env[name];
  if (!v) throw new Error(`Missing secret ${name}`);
  return v;
};

export interface StoreSubscription {
  platform: 'ios' | 'android';
  /** iOS originalTransactionId, Android purchase token. */
  storeId: string;
  productId: string;
  /** active | in_grace | billing_retry | on_hold | paused | pending | expired | revoked */
  storeStatus: string;
  isTrial: boolean;
  autoRenew: boolean | null;
  startedAt: string | null;
  expiresAt: string | null;
  environment: string | null;
  /** The app user id we attached at purchase (appAccountToken / obfuscatedAccountId). */
  accountId: string | null;
}

// Decoded store JWT claims - shapes documented by Apple, loosely typed here.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Claims = Record<string, any>;

const iso = (ms: unknown) => (ms ? new Date(Number(ms)).toISOString() : null);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const asUserId = (v: unknown) =>
  typeof v === 'string' && UUID.test(v) ? v.toLowerCase() : null;

// --- Apple: App Store Server API --------------------------------------------

const APPLE_HOSTS = {
  Production: 'https://api.storekit.itunes.apple.com',
  Sandbox: 'https://api.storekit-sandbox.itunes.apple.com',
} as const;

const APPLE_STATUS: Record<number, string> = {
  1: 'active',
  2: 'expired',
  3: 'billing_retry',
  4: 'in_grace',
  5: 'revoked',
};

async function appleToken() {
  const key = await importPKCS8(env('APPLE_PRIVATE_KEY').replace(/\\n/g, '\n'), 'ES256');
  return new SignJWT({ bid: env('APPLE_BUNDLE_ID') })
    .setProtectedHeader({ alg: 'ES256', kid: env('APPLE_KEY_ID'), typ: 'JWT' })
    .setIssuer(env('APPLE_ISSUER_ID'))
    .setIssuedAt()
    .setExpirationTime('10m')
    .setAudience('appstoreconnect-v1')
    .sign(key);
}

/** Any transaction id of the subscription works. Null if Apple doesn't know it. */
export async function fetchApple(transactionId: string): Promise<StoreSubscription | null> {
  const token = await appleToken();
  // Production first; TestFlight and Sandbox purchases live on the sandbox host.
  for (const host of [APPLE_HOSTS.Production, APPLE_HOSTS.Sandbox]) {
    const res = await fetch(`${host}/inApps/v1/subscriptions/${encodeURIComponent(transactionId)}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (res.status === 404) continue;
    if (!res.ok) throw new Error(`Apple ${res.status}: ${await res.text()}`);

    const body = await res.json();
    if (body.bundleId && body.bundleId !== env('APPLE_BUNDLE_ID')) return null;

    let best: StoreSubscription | null = null;
    for (const group of body.data ?? []) {
      for (const last of group.lastTransactions ?? []) {
        // Signed by Apple and fetched straight from Apple, so decoding is enough.
        const tx = decodeJwt(last.signedTransactionInfo) as Claims;
        const renewal = last.signedRenewalInfo
          ? (decodeJwt(last.signedRenewalInfo) as Claims)
          : null;
        const sub: StoreSubscription = {
          platform: 'ios',
          storeId: String(last.originalTransactionId ?? tx.originalTransactionId),
          productId: tx.productId,
          storeStatus: APPLE_STATUS[last.status] ?? 'expired',
          // offerType 1 = introductory offer; ours is the free trial.
          isTrial: tx.offerType === 1 || tx.offerDiscountType === 'FREE_TRIAL',
          autoRenew: renewal ? renewal.autoRenewStatus === 1 : null,
          startedAt: iso(tx.originalPurchaseDate),
          expiresAt: iso(tx.expiresDate),
          environment: tx.environment ?? body.environment ?? null,
          accountId: asUserId(tx.appAccountToken),
        };
        if (!best || (sub.expiresAt ?? '') > (best.expiresAt ?? '')) best = sub;
      }
    }
    return best;
  }
  return null;
}

// --- Google: Play Developer API -----------------------------------------------

async function googleToken() {
  const sa = JSON.parse(env('GOOGLE_SERVICE_ACCOUNT_JSON'));
  const key = await importPKCS8(sa.private_key, 'RS256');
  const assertion = await new SignJWT({ scope: 'https://www.googleapis.com/auth/androidpublisher' })
    .setProtectedHeader({ alg: 'RS256', typ: 'JWT' })
    .setIssuer(sa.client_email)
    .setAudience('https://oauth2.googleapis.com/token')
    .setIssuedAt()
    .setExpirationTime('1h')
    .sign(key);
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion,
    }),
  });
  if (!res.ok) throw new Error(`Google auth ${res.status}: ${await res.text()}`);
  return (await res.json()).access_token as string;
}

export async function fetchGoogle(purchaseToken: string): Promise<StoreSubscription | null> {
  const pkg = env('GOOGLE_PACKAGE_NAME');
  const res = await fetch(
    `https://androidpublisher.googleapis.com/androidpublisher/v3/applications/${pkg}` +
      `/purchases/subscriptionsv2/tokens/${encodeURIComponent(purchaseToken)}`,
    { headers: { Authorization: `Bearer ${await googleToken()}` } },
  );
  if (res.status === 404 || res.status === 410) return null;
  if (!res.ok) throw new Error(`Google ${res.status}: ${await res.text()}`);
  const body = await res.json();

  const line = [...(body.lineItems ?? [])].sort((a, b) =>
    String(b.expiryTime ?? '').localeCompare(String(a.expiryTime ?? '')),
  )[0];
  if (!line) return null;

  const expiresAt: string | null = line.expiryTime ?? null;
  const stillInPeriod = !!expiresAt && new Date(expiresAt) > new Date();
  const state: Record<string, string> = {
    SUBSCRIPTION_STATE_ACTIVE: 'active',
    SUBSCRIPTION_STATE_IN_GRACE_PERIOD: 'in_grace',
    SUBSCRIPTION_STATE_ON_HOLD: 'on_hold',
    SUBSCRIPTION_STATE_PAUSED: 'paused',
    SUBSCRIPTION_STATE_PENDING: 'pending',
    // Cancelled = won't renew, but paid-for time still runs to the expiry.
    SUBSCRIPTION_STATE_CANCELED: stillInPeriod ? 'active' : 'expired',
    SUBSCRIPTION_STATE_EXPIRED: 'expired',
    SUBSCRIPTION_STATE_PENDING_PURCHASE_CANCELED: 'expired',
  };

  return {
    platform: 'android',
    storeId: purchaseToken,
    productId: line.productId,
    storeStatus: state[body.subscriptionState] ?? 'expired',
    isTrial: /trial/i.test(line.offerDetails?.offerId ?? ''),
    autoRenew: line.autoRenewingPlan?.autoRenewEnabled ?? false,
    startedAt: body.startTime ?? null,
    expiresAt,
    environment: body.testPurchase ? 'Test' : 'Production',
    accountId: asUserId(body.externalAccountIdentifiers?.obfuscatedExternalAccountId),
  };
}

// --- saving -------------------------------------------------------------------

const ACCESS = new Set(['active', 'in_grace', 'billing_retry']);

/** The admin panel's plan/status vocabulary. */
function panelFields(sub: StoreSubscription) {
  const plan = /year|annual/i.test(sub.productId) ? 'yearly' : 'monthly';
  const status =
    sub.storeStatus === 'revoked'
      ? 'canceled'
      : !ACCESS.has(sub.storeStatus)
        ? 'expired'
        : sub.isTrial
          ? 'trial'
          : 'active';
  return { plan, status };
}

/**
 * Saves a verified subscription. With a user id it's attached to that user
 * (one row per user); without one, any rows already holding this store
 * subscription are updated - that's how renewals and cancellations arrive.
 */
export async function saveSubscription(sub: StoreSubscription, userId: string | null, event: string) {
  const row = {
    ...panelFields(sub),
    started_at: sub.startedAt ?? new Date().toISOString(),
    expires_at: sub.expiresAt,
    platform: sub.platform,
    store_id: sub.storeId,
    product_id: sub.productId,
    auto_renew: sub.autoRenew,
    store_status: sub.storeStatus,
    environment: sub.environment,
    last_event: event,
  };

  if (userId) {
    const { data: existing } = await supabaseAdmin()
      .from('subscriptions')
      .select('plan, store_id, store_status, expires_at')
      .eq('user_id', userId)
      .maybeSingle();

    // Don't let a store sync overwrite a plan an admin granted by hand, or a
    // live subscription with a stale/older one.
    if (existing?.plan === 'lifetime') return;
    if (
      existing?.store_id &&
      existing.store_id !== sub.storeId &&
      ACCESS.has(existing.store_status ?? '') &&
      (existing.expires_at ?? '') > (sub.expiresAt ?? '')
    ) {
      return;
    }

    const { error } = await supabaseAdmin()
      .from('subscriptions')
      .upsert({ user_id: userId, ...row }, { onConflict: 'user_id' });
    if (!error) return;
    console.error('upsert by user failed, falling back to store id', error.message);
  }

  const { error } = await supabaseAdmin()
    .from('subscriptions')
    .update(row)
    .eq('platform', sub.platform)
    .eq('store_id', sub.storeId);
  if (error) throw error;
}

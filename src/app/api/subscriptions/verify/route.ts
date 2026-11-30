// POST /api/subscriptions/verify
//
// Called by the mobile app (with the user's Supabase access token) after a
// purchase and when it opens, with the store's id for each active
// subscription. We check it with Apple / Google and record it against that
// user in public.subscriptions.
//
// Body: { platform: 'ios', transactionId } | { platform: 'android', purchaseToken }
import { NextResponse } from 'next/server';
import { supabaseAdmin } from '@/lib/supabase/admin';
import { fetchApple, fetchGoogle, saveSubscription } from '@/lib/subscriptions/stores';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(req: Request) {
  const jwt = req.headers.get('authorization')?.replace(/^Bearer\s+/i, '');
  const user = jwt ? (await supabaseAdmin().auth.getUser(jwt)).data.user : null;
  if (!user) return NextResponse.json({ error: 'Not signed in' }, { status: 401 });

  let body: { platform?: string; transactionId?: string; purchaseToken?: string };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'Bad JSON' }, { status: 400 });
  }

  try {
    const sub =
      body.platform === 'ios' && body.transactionId
        ? await fetchApple(body.transactionId)
        : body.platform === 'android' && body.purchaseToken
          ? await fetchGoogle(body.purchaseToken)
          : undefined;
    if (sub === undefined) {
      return NextResponse.json({ error: 'Missing platform / id' }, { status: 400 });
    }
    if (!sub) return NextResponse.json({ error: 'Unknown to the store' }, { status: 404 });

    // The purchase carries the id of the account that bought it. If that's a
    // different account (same Apple ID / Google account, other login), don't
    // move the record onto this one.
    if (sub.accountId && sub.accountId !== user.id) {
      return NextResponse.json({ linked: false, status: sub.storeStatus });
    }

    await saveSubscription(sub, user.id, 'APP_SYNC');
    return NextResponse.json({ linked: true, status: sub.storeStatus, expiresAt: sub.expiresAt });
  } catch (e) {
    console.error('[subscriptions/verify]', e);
    return NextResponse.json({ error: 'Store check failed' }, { status: 502 });
  }
}

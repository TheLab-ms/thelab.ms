// Stripe checkout, subscription webhooks, and the Discord member role.

import { pushFobs } from './edge.tsx';
import {
	currentMember,
	discord,
	grantsMembership,
	HttpError,
	isOngoingSubscription,
	isRecord,
	logError,
	loginRedirect,
	type DuesInterval,
	type Member,
	now,
	origin,
	ProviderError,
	redirect,
	type Subscription,
	selectCurrentSubscription,
	stripe,
	stripeList,
	verifyStripe,
	WALLET_MAX_CENTS,
} from './lib.ts';

interface Customer {
	id: string;
	name?: string | null;
	email?: string | null;
	deleted?: boolean;
}
interface Price {
	id: string;
	type: string;
	product: string | { id: string };
	recurring?: { interval: string; interval_count: number } | null;
}
interface Coupon {
	id: string;
	valid: boolean;
	metadata?: Record<string, string> | null;
	applies_to?: { products?: string[] } | null;
}
interface CheckoutSession {
	id: string;
	url: string;
	mode: string;
	status: string;
	customer: string | null;
	client_reference_id: string | null;
	metadata?: Record<string, string> | null;
}

export async function setDiscordRole(env: Env, discordUserID: string | null, granted: boolean) {
	if (!discordUserID) return;
	try {
		await discord(
			env,
			`/guilds/${env.DISCORD_GUILD_ID}/members/${discordUserID}/roles/${env.DISCORD_ROLE_ID}`,
			granted ? 'PUT' : 'DELETE',
		);
	} catch (error) {
		// A member who left the guild already lacks the role and can't be given it.
		// Skip rather than fail, so Stripe deliveries and admin syncs still succeed.
		// Discord code 10007 is Unknown Member; other 404s (e.g. a bad role ID) still fail.
		if (
			!(error instanceof ProviderError) ||
			error.providerStatus !== 404 ||
			(granted && error.providerCode !== 10007)
		)
			throw error;
		if (granted)
			console.warn(
				JSON.stringify({
					event: 'discord.role_skipped',
					discord_user_id: discordUserID,
					reason: 'not in guild',
				}),
			);
	}
}

// Discord requests can finish out of order, too. A late write repairs itself
// against current D1 state, including account transfers and member deletion.
export async function syncDiscordRole(env: Env, memberID: string) {
	const read = () =>
		env.DB.prepare('SELECT discord_user_id, stripe_subscription_state FROM members WHERE member_id = ?')
			.bind(memberID)
			.first<Pick<Member, 'discord_user_id' | 'stripe_subscription_state'>>();
	let member = await read();
	while (member) {
		const granted = grantsMembership(member.stripe_subscription_state);
		await setDiscordRole(env, member.discord_user_id, granted);
		const current = await read();
		if (!current || current.discord_user_id !== member.discord_user_id)
			await setDiscordRole(env, member.discord_user_id, false);
		if (
			!current ||
			(current.discord_user_id === member.discord_user_id &&
				grantsMembership(current.stripe_subscription_state) === granted)
		)
			return;
		member = current;
	}
}

export interface Dues {
	cents: number;
	interval: DuesInterval;
}

// Exact pre-tax recurring charge after subscription discounts, or null when
// the subscription's recurring prices cannot be represented by one interval.
export function subscriptionDues(subscription: Subscription | undefined): Dues | null {
	if (!subscription || !isOngoingSubscription(subscription.status)) return null;
	const items = isRecord(subscription.items) && Array.isArray(subscription.items.data) ? subscription.items.data : [];
	if (!items.length) return null;
	let total = 0,
		interval: DuesInterval | null = null;
	for (const item of items) {
		if (!isRecord(item)) return null;
		const quantity = item.quantity ?? 1;
		if (typeof quantity !== 'number' || !Number.isInteger(quantity) || quantity < 0) return null;
		const price = item.price;
		if (!isRecord(price) || price.currency !== 'usd') return null;
		const recurring = isRecord(price.recurring) ? price.recurring : null;
		const itemInterval =
			recurring?.interval_count === 1 && (recurring.interval === 'month' || recurring.interval === 'year')
				? recurring.interval
				: null;
		if (!itemInterval || (interval && interval !== itemInterval)) return null;
		interval = itemInterval;
		const unit = price.unit_amount;
		if (typeof unit !== 'number' || !Number.isInteger(unit) || unit < 0) return null;
		total += unit * quantity;
	}
	const rawDiscounts =
		Array.isArray(subscription.discounts) && subscription.discounts.length
			? subscription.discounts
			: subscription.discount == null
				? []
				: [subscription.discount];
	for (const discount of rawDiscounts) {
		if (!isRecord(discount)) return null;
		const coupon = discount.coupon;
		if (!isRecord(coupon)) return null;
		if (coupon.percent_off != null) {
			const percent = coupon.percent_off;
			if (typeof percent !== 'number' || !Number.isFinite(percent) || percent < 0 || percent > 100) return null;
			total = Math.round((total * (100 - percent)) / 100);
		} else if (coupon.amount_off != null) {
			const amount = coupon.amount_off;
			if (typeof amount !== 'number' || !Number.isInteger(amount) || amount < 0) return null;
			if (coupon.currency !== undefined && coupon.currency !== 'usd') return null;
			total = Math.max(0, total - amount);
		}
	}
	return interval ? { cents: total, interval } : null;
}

// Copies the customer's current subscription into D1 and applies the result.
export async function syncMember(
	env: Env,
	member: Pick<Member, 'member_id' | 'stripe_customer_id'>,
	{ applyAccess = true }: { applyAccess?: boolean } = {},
) {
	const customer = member.stripe_customer_id;
	const sync = await env.DB.prepare(`UPDATE members SET stripe_sync_version = stripe_sync_version + 1
    WHERE member_id = ? AND stripe_customer_id IS ? RETURNING stripe_sync_version`)
		.bind(member.member_id, customer)
		.first<Pick<Member, 'stripe_sync_version'>>();
	if (!sync) return;
	const [billing, subscriptions] = customer
		? await Promise.all([
				stripe<Customer>(env, `/customers/${customer}`),
				stripeList<Subscription>(env, '/subscriptions', { customer, status: 'all' }),
			])
		: [null, []];
	const current = selectCurrentSubscription(subscriptions);
	const dues = subscriptionDues(current);
	const updated = await env.DB.prepare(`UPDATE members SET stripe_subscription_id = ?, stripe_subscription_state = ?,
    billing_name = ?, billing_email = ?, dues_cents = ?, dues_interval = ?
    WHERE member_id = ? AND stripe_customer_id IS ? AND stripe_sync_version = ? RETURNING member_id`)
		.bind(
			current?.id || null,
			current?.status || null,
			billing?.name || '',
			billing?.email || '',
			dues?.cents ?? null,
			dues?.interval ?? null,
			member.member_id,
			customer,
			sync.stripe_sync_version,
		)
		.first();
	if (!updated) return; // Superseded by a newer sync, deletion, or customer change.
	if (!applyAccess) return;
	await pushFobs(env);
	await syncDiscordRole(env, member.member_id);
}

const DUES_BACKFILL_BATCH = 20;

export interface BackfillFailure {
	member_id: string;
	stripe_customer_id: string;
	message: string;
}

export interface BackfillResult {
	synced: number;
	next: string | null;
	done: boolean;
	retry: boolean;
	failures: BackfillFailure[];
}

const transientProviderFailure = (error: unknown) =>
	error instanceof ProviderError &&
	(error.providerStatus === undefined || error.providerStatus === 429 || error.providerStatus >= 500);

// A missing or invalid customer is specific to that member; auth, rate-limit,
// and Stripe/network failures should stop the batch so it can be retried.
const skippableProviderFailure = (error: unknown) =>
	error instanceof ProviderError &&
	error.providerStatus !== undefined &&
	error.providerStatus >= 400 &&
	error.providerStatus < 500 &&
	error.providerStatus !== 401 &&
	error.providerStatus !== 403 &&
	error.providerStatus !== 429;

function failureMessage(error: unknown) {
	if (error instanceof ProviderError) {
		if (error.providerStatus === undefined) {
			const cause = error.cause instanceof Error && error.cause.message ? `: ${error.cause.message}` : '';
			return `Stripe request failed${cause}`;
		}
		const code = typeof error.providerCode === 'string' && error.providerCode ? ` (${error.providerCode})` : '';
		return `Stripe returned HTTP ${error.providerStatus}${code}`;
	}
	return error instanceof HttpError ? error.message : 'Unexpected error';
}

async function syncBackfillMember(env: Env, member: Pick<Member, 'member_id' | 'stripe_customer_id'>) {
	for (let attempt = 0; ; attempt++) {
		try {
			await syncMember(env, member, { applyAccess: false });
			return;
		} catch (error) {
			if (attempt < 1 && transientProviderFailure(error)) {
				await new Promise(resolve => setTimeout(resolve, 250));
				continue;
			}
			throw error;
		}
	}
}

// Temporary one-time backfill: syncs Stripe billing fields without touching
// door access or Discord roles, in member_id batches for safe resumption.
export async function backfillMemberDues(env: Env, after = ''): Promise<BackfillResult> {
	const { results } = await env.DB.prepare(`SELECT member_id, stripe_customer_id FROM members
    WHERE stripe_customer_id IS NOT NULL AND member_id > ? ORDER BY member_id LIMIT ?`)
		.bind(after, DUES_BACKFILL_BATCH + 1)
		.all<Pick<Member, 'member_id'> & { stripe_customer_id: string }>();
	const members = results.slice(0, DUES_BACKFILL_BATCH);
	const failures: BackfillFailure[] = [];
	let synced = 0,
		next: string | null = null,
		stopped = false;
	for (const [index, member] of members.entries()) {
		try {
			await syncBackfillMember(env, member);
			synced++;
			next = member.member_id;
		} catch (error) {
			logError('admin.dues_backfill_failed', error, {
				member_id: member.member_id,
				stripe_customer_id: member.stripe_customer_id,
			});
			failures.push({
				member_id: member.member_id,
				stripe_customer_id: member.stripe_customer_id,
				message: failureMessage(error),
			});
			if (skippableProviderFailure(error)) {
				next = member.member_id;
				continue;
			}
			stopped = true;
			next = index === 0 ? after : (members[index - 1]?.member_id ?? after);
			break;
		}
	}
	const done = !stopped && results.length <= DUES_BACKFILL_BATCH;
	if (done) next = null;
	return { synced, next, done, retry: stopped, failures };
}

// Returns the Stripe customer whose members need a sync, and any statement to
// run before the lookup. Other events are acknowledged without action.
function webhookCustomer(env: Env, event: unknown): { customer?: string; link?: D1PreparedStatement } {
	if (!isRecord(event) || typeof event.type !== 'string') return {};
	const object = isRecord(event.data) && isRecord(event.data.object) ? event.data.object : {};
	const type = event.type;
	if (type === 'checkout.session.completed') {
		const customer = object.customer,
			reference = object.client_reference_id;
		if (typeof customer !== 'string') return {};
		// Also accept checkouts created before customers were linked up front.
		if (typeof reference !== 'string' || !/^[a-f0-9]{32}$/.test(reference)) return { customer };
		return {
			customer,
			link: env.DB.prepare(`UPDATE members SET stripe_customer_id = ?, metadata_version = metadata_version + 1
        WHERE member_id = ? AND stripe_customer_id IS NULL`).bind(customer, reference),
		};
	}
	const customer =
		type === 'customer.updated'
			? object.id
			: type.startsWith('customer.subscription.')
				? object.customer
				: undefined;
	return typeof customer === 'string' ? { customer } : {};
}

// A completed wallet top-up is credited once per Checkout session. Stripe
// reuses the session id on retries, so it is the ledger key.
function walletCredit(env: Env, event: unknown): D1PreparedStatement | null {
	if (
		!isRecord(event) ||
		(event.type !== 'checkout.session.completed' && event.type !== 'checkout.session.async_payment_succeeded')
	)
		return null;
	const object = isRecord(event.data) && isRecord(event.data.object) ? event.data.object : {};
	const metadata = isRecord(object.metadata) ? object.metadata : {};
	const amount =
		typeof metadata.thelab_wallet_amount === 'string' && /^[1-9]\d{0,5}$/.test(metadata.thelab_wallet_amount)
			? Number(metadata.thelab_wallet_amount)
			: 0;
	const memberID =
		typeof metadata.thelab_member_id === 'string' ? metadata.thelab_member_id : object.client_reference_id;
	if (object.mode !== 'payment' || object.payment_status !== 'paid' || !amount) return null;
	if (typeof object.id !== 'string' || !/^cs_[A-Za-z0-9_]+$/.test(object.id)) return null;
	if (typeof memberID !== 'string' || !/^[a-f0-9]{32}$/.test(memberID)) return null;
	return env.DB.prepare(`INSERT INTO wallet_entries (member_id, amount, item, key, details)
    SELECT ?1, ?2, '', ?3, ?4 WHERE EXISTS (SELECT 1 FROM members WHERE member_id = ?1)
    AND COALESCE((SELECT SUM(amount) FROM wallet_entries WHERE member_id = ?1), 0) + ?2 <= ?5
    AND NOT EXISTS (SELECT 1 FROM wallet_entries WHERE member_id = ?1 AND key = ?3)`).bind(
		memberID,
		amount,
		`stripe:${object.id}`,
		JSON.stringify({ source: 'stripe', session_id: object.id }),
		WALLET_MAX_CENTS,
	);
}

// Browser returns can arrive before Stripe's webhook. Apply the same guarded,
// idempotent ledger write after verifying the Checkout Session with Stripe.
export async function creditWalletSession(env: Env, session: unknown) {
	const credit = walletCredit(env, { type: 'checkout.session.completed', data: { object: session } });
	if (credit) await credit.run();
}

export async function stripeWebhook(request: Request, env: Env) {
	const text = await request.text();
	await verifyStripe(request, env, text);
	let event: unknown;
	try {
		event = JSON.parse(text);
	} catch {
		throw new HttpError(400, 'Invalid Stripe event.');
	}
	const credit = walletCredit(env, event);
	if (credit) await credit.run();
	const { customer, link } = webhookCustomer(env, event);
	if (!customer) return new Response(null, { status: 204 });
	// Unmapped customers (e.g. donors) are outside this app. Failures return an
	// error so Stripe retries the delivery.
	const lookup = env.DB.prepare('SELECT * FROM members WHERE stripe_customer_id = ?').bind(customer);
	const member = (await env.DB.batch<Member>(link ? [link, lookup] : [lookup])).at(-1)?.results[0];
	if (member) await syncMember(env, member);
	return new Response(null, { status: 204 });
}

// Prices rarely change, so each isolate reuses a lookup for a few minutes.
const prices = new Map<string, { price: Price; expires: number }>();
export const clearPriceCache = () => prices.clear();

async function membershipPrice(env: Env, annual: boolean) {
	const interval = annual ? 'year' : 'month';
	const cached = prices.get(interval);
	if (cached && cached.expires > Date.now()) return cached.price;
	const price = (
		await stripeList<Price>(env, '/prices', { active: 'true', 'lookup_keys[]': annual ? 'yearly' : 'monthly' })
	).find(
		item =>
			item.type === 'recurring' && item.recurring?.interval === interval && item.recurring.interval_count === 1,
	);
	if (price) prices.set(interval, { price, expires: Date.now() + 300000 });
	return price;
}

async function resolvePricing(env: Env, member: Member): Promise<{ price: Price; coupon?: Coupon }> {
	const price = await membershipPrice(env, Boolean(member.bill_annually));
	if (!price) throw new HttpError(503, 'Membership checkout is temporarily unavailable. Please contact leadership.');
	if (!member.discount_type) return { price };
	const discount = member.discount_type.toLowerCase();
	const product = typeof price.product === 'string' ? price.product : price.product.id;
	const coupon = (await stripeList<Coupon>(env, '/coupons')).find(
		item =>
			item.valid &&
			(item.metadata?.discountTypes || '').split(',').some(value => value.trim().toLowerCase() === discount) &&
			(!item.applies_to?.products || item.applies_to.products.includes(product)),
	);
	if (!coupon) throw new HttpError(503, 'We couldn’t apply your discount. Please contact leadership before paying.');
	return { price, coupon };
}

// Returns the member's Stripe customer, creating one up front when needed so
// checkouts can be reused and linked before payment completes. `known` is a
// customer recovered from a recent Checkout session.
export async function ensureCustomer<M extends Member>(
	env: Env,
	member: M,
	known?: string | undefined,
): Promise<{ customer: string; member: M }> {
	if (!known && member.stripe_customer_id) return { customer: member.stripe_customer_id, member };
	let customerID = known;
	if (!customerID) {
		const email = member.discord_email || member.email;
		customerID = (
			await stripe<Customer>(
				env,
				'/customers',
				{
					...(email ? { email } : {}),
					'metadata[thelab_member_id]': member.member_id,
				},
				`member-customer:${member.member_id}:${member.metadata_version}`,
			)
		).id;
	}
	const updated =
		(await env.DB.prepare(`UPDATE members SET stripe_customer_id = ?, metadata_version = metadata_version + 1
    WHERE member_id = ? AND stripe_customer_id IS NULL AND metadata_version = ? RETURNING *`)
			.bind(customerID, member.member_id, member.metadata_version)
			.first<Member>()) ??
		// A simultaneous request may have saved the same idempotent customer.
		(await env.DB.prepare(
			'SELECT * FROM members WHERE member_id = ? AND stripe_customer_id = ? AND metadata_version = ?',
		)
			.bind(member.member_id, customerID, member.metadata_version + 1)
			.first<Member>());
	if (!updated)
		throw new HttpError(409, 'Your membership changed while checkout was opening. Please reload and try again.');
	return { customer: customerID, member: { ...member, ...updated } };
}

// Returns the URL and any customer link saved to the member. Admin links can
// precede onboarding; all checkouts for a member share one Stripe customer.
export async function checkoutLink<M extends Member>(
	env: Env,
	member: M,
	{ shared = false } = {},
): Promise<{ url: string; member: M }> {
	let customer = member.stripe_customer_id,
		sessions: CheckoutSession[] = [];
	const existingCheckout = async (customer: string) => {
		// Read sessions before subscriptions: a completed session must not be
		// mistaken for permission to start another subscription during payment.
		sessions = (await stripeList<CheckoutSession>(env, '/checkout/sessions', { customer })).filter(
			session => session.mode === 'subscription' && session.client_reference_id === member.member_id,
		);
		const subscriptions = await stripeList<Subscription>(env, '/subscriptions', { customer, status: 'all' });
		if (subscriptions.some(sub => isOngoingSubscription(sub.status))) {
			if (shared)
				throw new HttpError(409, 'This member already has an ongoing subscription. Manage it in Stripe.');
			return (
				await stripe<{ url: string }>(env, '/billing_portal/sessions', { customer, return_url: origin(env) })
			).url;
		}
		return undefined;
	};
	const portal = customer && (await existingCheckout(customer));
	if (portal) return { url: portal, member };
	// Admin-shared links can precede the waiver; door access still requires it.
	if (!shared && !member.waiver_signed) return { url: `${origin(env)}/waiver`, member };
	let pricing: Awaited<ReturnType<typeof resolvePricing>> | undefined;
	if (!customer) {
		// Checkout links expire within 24 hours. Retire customerless links from
		// before upfront linking, and recover a customer whose webhook is delayed.
		const recent = (
			await stripeList<CheckoutSession>(env, '/checkout/sessions', { 'created[gte]': String(now() - 86400) })
		).filter(session => session.mode === 'subscription' && session.client_reference_id === member.member_id);
		const customers = [
			...new Set(
				recent.flatMap(session =>
					['open', 'complete'].includes(session.status) && typeof session.customer === 'string'
						? [session.customer]
						: [],
				),
			),
		];
		if (customers.length > 1)
			throw new HttpError(
				409,
				'We found multiple billing accounts for your membership. Please contact leadership before paying.',
			);
		const customerID = customers[0];
		if (!customerID) pricing = await resolvePricing(env, member);
		for (const session of recent) {
			if (session.status === 'open' && !session.customer)
				await stripe(
					env,
					`/checkout/sessions/${session.id}/expire`,
					{},
					`member-checkout-expire:${session.id}`,
				);
		}
		const ensured = await ensureCustomer(env, member, customerID);
		member = ensured.member;
		customer = ensured.customer;
		const portal = await existingCheckout(customer);
		if (portal) return { url: portal, member };
	}
	const { price, coupon } = pricing ?? (await resolvePricing(env, member));
	// Reuse a pending payment. Expire superseded pricing and duplicate links so
	// an older admin-shared URL cannot create a second subscription later.
	const pending = sessions.filter(session => session.status === 'open');
	const reusable = pending.find(
		session =>
			session.metadata?.thelab_price_id === price.id &&
			(session.metadata?.thelab_coupon_id || '') === (coupon?.id || ''),
	);
	for (const session of pending) {
		if (session !== reusable)
			await stripe(env, `/checkout/sessions/${session.id}/expire`, {}, `member-checkout-expire:${session.id}`);
	}
	if (reusable) return { url: reusable.url, member };
	// The count advances only after Stripe creates a session. Concurrent
	// requests use the same key, even if they request different pricing.
	const session = await stripe<CheckoutSession>(
		env,
		'/checkout/sessions',
		{
			mode: 'subscription',
			customer,
			'customer_update[name]': 'auto',
			client_reference_id: member.member_id,
			success_url: `${origin(env)}/welcome`,
			cancel_url: `${origin(env)}/#membership`,
			'line_items[0][price]': price.id,
			'line_items[0][quantity]': '1',
			'payment_method_types[0]': 'card',
			'metadata[thelab_member_id]': member.member_id,
			'metadata[thelab_price_id]': price.id,
			...(coupon ? { 'metadata[thelab_coupon_id]': coupon.id } : {}),
			'subscription_data[metadata][thelab_member_id]': member.member_id,
			...(coupon ? { 'discounts[0][coupon]': coupon.id } : {}),
		},
		`member-checkout:${member.member_id}:${customer}:${sessions.length}`,
	);
	return { url: session.url, member };
}

export async function checkout(request: Request, env: Env) {
	const member = await currentMember(request, env);
	if (!member) return loginRedirect('/checkout');
	return redirect((await checkoutLink(env, member)).url);
}

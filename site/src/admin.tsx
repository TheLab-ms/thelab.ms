// Admin pages for members and their history.
import { h, Fragment } from './html.ts';
import { page } from './page.tsx';
import {
	HttpError,
	discordID,
	discounts,
	fobEnabledSQL,
	formatDues,
	formatMoney,
	grantsMembership,
	isDiscount,
	isDuesInterval,
	logError,
	loginRedirect,
	memberName,
	memberPath,
	readForm,
	readSession,
	redirect,
	stripe,
	guildUsername,
	validEmail,
	type Discount,
	type Form,
	type Member,
	type MemberEvent,
} from './lib.ts';
import { backfillMemberDues, checkoutLink, setDiscordRole, syncDiscordRole, syncMember } from './billing.ts';
import { pushFobs } from './edge.tsx';
import { adjustWallet } from './wallet.tsx';
import { devAuth } from './dev.tsx';
import { metricsPage } from './metrics.tsx';
import { adminLoginLink } from './login-link.tsx';

const PAGE_SIZE = 25;
const labelDiscount = (value: Discount) =>
	value === ''
		? 'Standard rate'
		: value === 'firstResponder'
			? 'First responder'
			: value.charAt(0).toUpperCase() + value.slice(1);
const pageNumber = (params: URLSearchParams) => Math.max(1, Math.min(1e7, parseInt(params.get('page') ?? '', 10) || 1));
const hasKey = <T extends object>(object: T, key: unknown): key is keyof T =>
	typeof key === 'string' && Object.hasOwn(object, key);

// Leadership attention: failing payments, and Family discounts still in use
// without a linked primary whose own membership qualifies them.
const qualifiesSQL = (table: string) =>
	`(${table}.non_billable = 1 OR ${table}.legacy_billing = 1 OR ${table}.stripe_subscription_state IN ('active', 'trialing'))`;
const paymentFailingSQL = `members.stripe_subscription_state IN ('past_due', 'unpaid', 'incomplete')`;
const familyProblemSQL = `CASE WHEN members.discount_type = 'family' AND members.non_billable = 0
    AND (members.legacy_billing = 1 OR members.stripe_subscription_state IN ('active', 'trialing'))
  THEN CASE WHEN members.family_primary_id IS NULL THEN 'unlinked'
    WHEN NOT EXISTS (SELECT 1 FROM members AS p WHERE p.member_id = members.family_primary_id AND ${qualifiesSQL('p')})
    THEN 'inactive' END END`;
const attentionSQL = `(${paymentFailingSQL} OR (${familyProblemSQL}) IS NOT NULL)`;
const attentionColumns = `(${paymentFailingSQL}) AS payment_failing, (${familyProblemSQL}) AS family_problem`;

interface Attention {
	payment_failing: number;
	family_problem: 'unlinked' | 'inactive' | null;
}
const attentionReasons = (member: Attention) =>
	[
		member.payment_failing ? 'Payment failing' : '',
		member.family_problem === 'unlinked' ? 'No family primary linked' : '',
		member.family_problem === 'inactive' ? 'Family primary inactive' : '',
	].filter(Boolean);

// An admin-viewed member, with whether its fob currently opens doors, why it
// needs attention, and its family primary as entered in the form.
type AdminMember = Member & Attention & { fob_enabled: number; family_primary: string };

// Form values to display: a saved member, or a resubmitted draft.
interface Fields {
	name_override?: string | undefined;
	email?: string | null | undefined;
	notes?: string | undefined;
	family_primary?: string | undefined;
	discord_user_id?: string | null | undefined;
	stripe_customer_id?: string | null | undefined;
	fob_id?: string | number | null | undefined;
	non_billable?: string | number | undefined;
	legacy_billing?: string | number | undefined;
	billing?: string | undefined;
	discount_type?: string | undefined;
	metadata_version?: string | number | undefined;
}

// ────────────────────────────────────────────────────────────────────────
// Shared rendering
// ────────────────────────────────────────────────────────────────────────

const date = (value: number) =>
	value ? new Date(value * 1000).toISOString().replace('T', ' ').replace('.000Z', ' UTC') : 'Not recorded';

function statusBadge(member: Member) {
	const state = member.stripe_subscription_state;
	const tone = grantsMembership(state) ? 'active' : state ? 'inactive' : 'unknown';
	const text = state
		? state.charAt(0).toUpperCase() + state.slice(1).replaceAll('_', ' ')
		: member.stripe_subscription_id
			? 'Unknown (not yet synced)'
			: 'No subscription';
	return <span class={`admin-status admin-status--${tone}`}>{text}</span>;
}

function subscriptionLink(member: Member, env: Env) {
	if (!/^sub_[A-Za-z0-9]+$/.test(member.stripe_subscription_id || '')) return '';
	const mode = /^(sk|rk)_test_/.test(env.STRIPE_SECRET_KEY || '') ? 'test/' : '';
	return (
		<a
			href={`https://dashboard.stripe.com/${mode}subscriptions/${member.stripe_subscription_id}`}
			target="_blank"
			rel="noopener noreferrer"
		>
			View in Stripe <span aria-hidden="true">↗</span>
			<span class="sr-only"> (opens in a new tab)</span>
		</a>
	);
}

function input(
	name: string,
	label: string,
	value: string | number | null | undefined,
	max: number,
	help = '',
	type: 'text' | 'email' = 'text',
) {
	return (
		<div class="admin-field">
			<label for={name}>{label}</label>
			<input
				id={name}
				name={name}
				type={type}
				value={value ?? ''}
				maxlength={max}
				aria-describedby={help ? `${name}-help` : undefined}
			/>
			{help && (
				<p class="admin-help" id={`${name}-help`}>
					{help}
				</p>
			)}
		</div>
	);
}

type Choices = readonly (readonly [string, string])[];
const options = (choices: Choices, value: string | undefined) =>
	choices.map(([key, text]) => (
		<option value={key} selected={key === value}>
			{text}
		</option>
	));

function select(name: string, label: string, value: string | undefined, choices: Choices) {
	return (
		<div class="admin-field">
			<label for={name}>{label}</label>
			<select id={name} name={name}>
				{options(choices, value)}
			</select>
		</div>
	);
}

function checkbox(name: string, label: string, value: string | number | undefined) {
	return (
		<div class="admin-field">
			<label class="admin-checkbox" for={name}>
				<input id={name} name={name} type="checkbox" checked={value === 1 || value === 'on'} />
				{label}
			</label>
		</div>
	);
}

const notice = (message: string, error: boolean) =>
	message ? (
		<p class={`admin-notice${error ? ' admin-notice--error' : ''}`} role={error ? 'alert' : 'status'}>
			{message}
		</p>
	) : null;
const billingSelects = (f: Fields) => (
	<>
		<div class="admin-field-grid">
			{select('billing', 'Billing cycle', f.billing, [
				['monthly', 'Monthly'],
				['yearly', 'Yearly'],
			])}
			{select(
				'discount_type',
				'Discount category',
				f.discount_type,
				discounts.map(key => [key, labelDiscount(key)] as const),
			)}
		</div>
		{input(
			'family_primary',
			'Family primary member',
			f.family_primary,
			254,
			'For the Family discount: the email or Discord username of the member whose membership qualifies them.',
		)}
	</>
);

function pagination(label: string, current: number, pages: number, url: (page: number) => string) {
	return (
		<nav class="admin-pagination" aria-label={label}>
			{current > 1 && (
				<a class="btn btn-outline" href={url(current - 1)}>
					Previous
				</a>
			)}
			<span>
				Page {current} of {pages}
			</span>
			{current < pages && (
				<a class="btn btn-outline" href={url(current + 1)}>
					Next
				</a>
			)}
		</nav>
	);
}

// ────────────────────────────────────────────────────────────────────────
// Member list
// ────────────────────────────────────────────────────────────────────────

// The default must be one of the filter's choices.
const filter = <const Name extends string, const Key extends string>(value: {
	name: Name;
	label: string;
	defaultValue: NoInfer<Key>;
	choices: readonly (readonly [Key, string])[];
}) => value;

const filters = [
	filter({
		name: 'waiver',
		label: 'Waiver status',
		defaultValue: 'signed',
		choices: [
			['all', 'Any waiver'],
			['signed', 'Waiver signed'],
			['unsigned', 'No waiver'],
		],
	}),
	filter({
		name: 'discord',
		label: 'Discord status',
		defaultValue: 'linked',
		choices: [
			['all', 'Any Discord'],
			['linked', 'Discord linked'],
			['unlinked', 'No Discord'],
		],
	}),
	filter({
		name: 'payment',
		label: 'Payment status',
		defaultValue: 'all',
		choices: [
			['all', 'Any payment'],
			['stripe_active', 'Stripe active'],
			['legacy_billing', 'Legacy billing'],
			['non_billable', 'Non-billable'],
			['inactive', 'Inactive'],
		],
	}),
] as const;
type Filter = (typeof filters)[number];
type FilterValues = { [F in Filter as F['name']]: F['defaultValue'] };

const chosen = <Key extends string>(
	filter: { name: string; defaultValue: Key; choices: readonly (readonly [Key, string])[] },
	params: URLSearchParams,
) => filter.choices.find(([key]) => key === params.get(filter.name))?.[0] ?? filter.defaultValue;

// Filters apply on change (see static/admin.js).
const filterSelect = ({ name, label, choices }: Filter, value: string, disabled = false) => (
	<div class="admin-filter">
		<label for={name}>{label}</label>
		<select id={name} name={name} disabled={disabled} data-autosubmit>
			{options(choices, value)}
		</select>
	</div>
);

function listURL(current: number, query: string, values: FilterValues, attention = false) {
	const params = new URLSearchParams({ page: String(current) });
	if (attention) params.set('view', 'attention');
	else {
		if (query) params.set('q', query);
		for (const { name, defaultValue } of filters) if (values[name] !== defaultValue) params.set(name, values[name]);
	}
	return `/admin?${params}`;
}

// Searches cover all members; filters apply only when not searching. The
// attention view ignores both.
async function memberList(url: URL, env: Env) {
	const params = url.searchParams;
	const attention = params.get('view') === 'attention';
	const query = attention ? '' : (params.get('q') || '').trim().slice(0, 254);
	const [waiver, discord, payment] = filters;
	const values: FilterValues = {
		waiver: chosen(waiver, params),
		discord: chosen(discord, params),
		payment: chosen(payment, params),
	};
	const columns = [
		'discord_user_id',
		'discord_username',
		'discord_email',
		'billing_name',
		'billing_email',
		'name_override',
		'email',
		'waiver_name',
		'fob_id',
	] satisfies (keyof Member)[];
	const conditions: string[] = [],
		bindings: string[] = [];
	if (attention) {
		conditions.push(attentionSQL);
	} else if (query) {
		conditions.push(`(${columns.map(column => `${column} LIKE ? ESCAPE '\\'`).join(' OR ')})`);
		bindings.push(...columns.map(() => `%${query.replace(/[\\%_]/g, '\\$&')}%`));
	} else {
		if (values.waiver !== 'all') conditions.push(`waiver_signed = ${values.waiver === 'signed' ? 1 : 0}`);
		if (values.discord !== 'all')
			conditions.push(`discord_user_id IS ${values.discord === 'linked' ? 'NOT ' : ''}NULL`);
		if (values.payment !== 'all') {
			conditions.push(`(CASE WHEN non_billable = 1 THEN 'non_billable' WHEN legacy_billing = 1 THEN 'legacy_billing'
        WHEN stripe_subscription_state IN ('active', 'trialing') THEN 'stripe_active' ELSE 'inactive' END) = ?`);
			bindings.push(values.payment);
		}
	}
	const where = conditions.length ? ` WHERE ${conditions.join(' AND ')}` : '';
	const current = pageNumber(params);
	const [count, rows, attentionCount] = await env.DB.batch([
		env.DB.prepare(`SELECT COUNT(*) AS total FROM members${where}`).bind(...bindings),
		env.DB.prepare(`SELECT members.*, ${attentionColumns} FROM members${where}
      ORDER BY created DESC, discord_user_id DESC, member_id DESC LIMIT ? OFFSET ?`).bind(
			...bindings,
			PAGE_SIZE,
			(current - 1) * PAGE_SIZE,
		),
		env.DB.prepare(`SELECT COUNT(*) AS total FROM members WHERE ${attentionSQL}`),
	]);
	const total = (count?.results[0] as { total: number } | undefined)?.total ?? 0,
		pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
	const needed = (attentionCount?.results[0] as { total: number } | undefined)?.total ?? 0;
	if (current > pages) return redirect(listURL(pages, query, values, attention));
	const filtered = query || filters.some(({ name }) => values[name] !== 'all');
	const changed = attention || query || filters.some(({ name, defaultValue }) => values[name] !== defaultValue);
	const tableRows = ((rows?.results ?? []) as (Member & Attention)[]).map(m => (
		<tr>
			<th scope="row">
				<a class="admin-member-name" href={memberPath(m)}>
					{memberName(m)}
				</a>
				<small>{m.discord_email || m.email || 'No email'}</small>
				{m.non_billable ? <small>Non-billable</small> : null}
				{m.legacy_billing ? <small>Legacy billing</small> : null}
				{attentionReasons(m).map(reason => (
					<small class="admin-attention-reason">{reason}</small>
				))}
			</th>
			<td>
				{statusBadge(m)}
				<small>{subscriptionLink(m, env)}</small>
			</td>
		</tr>
	));
	const summary = attention ? (
		<strong>
			{total} member{total === 1 ? ' needs' : 's need'} attention
		</strong>
	) : (
		<strong>
			{total} {filtered ? 'matching' : 'registered'} member{total === 1 ? '' : 's'}
		</strong>
	);
	return page(
		attention ? 'Members needing attention' : 'Registered members',
		<>
			<search>
				<form method="get" action="/admin" class="admin-form admin-search-panel">
					<div class="admin-search-row">
						<label for="member-search">Search members</label>
						<input
							id="member-search"
							type="search"
							name="q"
							value={query}
							maxlength="254"
							placeholder="Search name, email, Discord, or fob ID"
							data-search
						/>
						<button class="btn btn-primary" type="submit">
							Search
						</button>
						<a class="btn btn-accent-outline" href="/admin/members/new">
							New member
						</a>
						<a
							class="btn btn-outline admin-attention"
							href="/admin?view=attention"
							aria-current={attention ? 'page' : undefined}
						>
							Needs attention
							{needed > 0 && (
								<span class="admin-count">
									{needed}
									<span class="sr-only"> member{needed === 1 ? '' : 's'}</span>
								</span>
							)}
						</a>
					</div>
					<div class="admin-filter-row">
						{filters.map(filter => filterSelect(filter, values[filter.name], !!query || attention))}
						{changed && <a href="/admin">Clear</a>}
					</div>
				</form>
			</search>
			<div class="admin-list-summary">
				<p>
					{summary}
					{query ? ` for “${query}”` : ''}
				</p>
				<p class="admin-help">
					{attention
						? 'Failing payments, and Family discounts without an active primary member'
						: query
							? 'Searching all members; filters are ignored'
							: 'Newest first'}
				</p>
			</div>
			<section class="admin-table" aria-label="Registered members" tabindex="0">
				<table class="admin-member-table">
					<thead>
						<tr>
							<th scope="col">Member</th>
							<th scope="col">Subscription</th>
						</tr>
					</thead>
					<tbody>
						{tableRows.length ? (
							tableRows
						) : (
							<tr>
								<td colspan="2" class="admin-empty">
									{attention
										? 'No members need attention.'
										: filtered
											? 'No members match your search and filters.'
											: 'No members have registered yet.'}
								</td>
							</tr>
						)}
					</tbody>
				</table>
			</section>
			{pagination('Member pages', current, pages, n => listURL(n, query, values, attention))}
		</>,
		{ admin: true, dev: devAuth(env) },
	);
}

// ────────────────────────────────────────────────────────────────────────
// Member history
// ────────────────────────────────────────────────────────────────────────

const eventTypes = {
	ConwayEvent: 'Conway event',
	FobChanged: 'Fob assignment changed',
	NonBillableChanged: 'Non-billable changed',
	LegacyBillingChanged: 'Legacy billing changed',
	FobSwipe: 'Fob swipe',
	MemberRegistered: 'Member registered',
	WaiverSigned: 'Waiver signed',
	DiscordAccountChanged: 'Discord account changed',
	DiscordUsernameChanged: 'Discord username changed',
	DiscordEmailChanged: 'Discord email changed',
	BillingNameChanged: 'Billing name changed',
	BillingEmailChanged: 'Billing email changed',
	NameOverrideChanged: 'Name override changed',
	NotesUpdated: 'Notes updated',
	BillingCycleChanged: 'Billing cycle changed',
	DiscountTypeModified: 'Discount changed',
	FamilyPrimaryChanged: 'Family primary changed',
	StripeCustomerChanged: 'Stripe customer changed',
	StripeSubscriptionChanged: 'Stripe subscription changed',
	SubscriptionStatusChanged: 'Subscription status changed',
	DuesChanged: 'Membership dues changed',
	WalletTopUp: 'Wallet top-up',
	WalletCharge: 'Wallet charge',
} as const;
type EventType = keyof typeof eventTypes;

// History rows carry the member's display-name columns, when it still exists.
type HistoryEvent = MemberEvent &
	Partial<Pick<Member, 'discord_username' | 'billing_name' | 'name_override' | 'email' | 'waiver_name'>>;

function eventDetails(event: MemberEvent) {
	const type = event.event_type;
	if (type === 'MemberRegistered') return 'Membership registered.';
	if (type === 'NotesUpdated') return 'Internal notes updated.';
	if (type === 'LoginLinkCreated') return 'One-time sign-in link generated.';
	if (type === 'LoginLinkUsed') return 'Signed in with a one-time link.';
	const details: Partial<Record<string, unknown>> = JSON.parse(event.details);
	if (type === 'ConwayEvent') return `${details.event}: ${details.details}`;
	if (type === 'FobSwipe')
		return `Fob ${details.fob} · ${details.allowed ? 'Allowed' : 'Denied'} · Controller ${details.controller} · ${details.time}`;
	if (type === 'WaiverSigned') return `Signature #${details.waiver_id}.`;
	if (type === 'FamilyPrimaryChanged') {
		// Names are captured by the trigger; a primary deleted before the change has none.
		const side = (id: unknown, name: unknown) =>
			typeof id !== 'string' ? (
				'Not set'
			) : typeof name === 'string' && name ? (
				<a href={memberPath({ member_id: id })}>{name}</a>
			) : (
				'Deleted member'
			);
		return (
			<>
				{side(details.from, details.from_name)} → {side(details.to, details.to_name)}
			</>
		);
	}
	if (type === 'DuesChanged') {
		const dues = (cents: unknown, interval: unknown) =>
			typeof cents === 'number' && isDuesInterval(interval) ? formatDues(cents, interval) : 'Not tracked';
		return `${dues(details.from_cents, details.from_interval)} → ${dues(details.to_cents, details.to_interval)}`;
	}
	if (type === 'WalletTopUp' || type === 'WalletCharge') {
		const item = typeof details.item === 'string' && details.item ? `${details.item} · ` : '';
		const note = typeof details.note === 'string' && details.note ? ` · ${details.note}` : '';
		return `${item}${formatMoney(Number(details.amount) || 0)}${note}`;
	}
	const value = (item: unknown) => {
		if (item === null) return 'Not set';
		if (type === 'BillingCycleChanged') return item ? 'Yearly' : 'Monthly';
		if (type === 'NonBillableChanged' || type === 'LegacyBillingChanged') return item ? 'Enabled' : 'Disabled';
		if (type === 'DiscountTypeModified' && item === '') return 'Standard rate';
		return item === '' ? '(blank)' : String(item);
	};
	return `${value(details.from)} → ${value(details.to)}`;
}

function eventTable(events: readonly HistoryEvent[], showMember = true) {
	const rows = events.map(event => {
		const member = event.member_id ? (
			<a href={memberPath({ member_id: event.member_id })}>{memberName(event)}</a>
		) : (
			'Unknown or deleted member'
		);
		return (
			<tr>
				<td>{date(event.created)}</td>
				<td>{hasKey(eventTypes, event.event_type) ? eventTypes[event.event_type] : event.event_type}</td>
				{showMember && <td>{member}</td>}
				<td>{eventDetails(event)}</td>
			</tr>
		);
	});
	return (
		<section class="admin-table" aria-label="Member history" tabindex="0">
			<table>
				<thead>
					<tr>
						<th scope="col">Timestamp</th>
						<th scope="col">Event</th>
						{showMember && <th scope="col">Member</th>}
						<th scope="col">Details</th>
					</tr>
				</thead>
				<tbody>
					{rows.length ? (
						rows
					) : (
						<tr>
							<td colspan={showMember ? 4 : 3}>No member history found.</td>
						</tr>
					)}
				</tbody>
			</table>
		</section>
	);
}

async function history(url: URL, env: Env, member?: Member) {
	const requested = url.searchParams.get('event_type');
	const type: EventType | '' = hasKey(eventTypes, requested) ? requested : '';
	const current = pageNumber(url.searchParams);
	const clauses: string[] = [],
		values: string[] = [];
	if (member) {
		clauses.push('e.member_id = ?');
		values.push(member.member_id);
	}
	if (type) {
		clauses.push('e.event_type = ?');
		values.push(type);
	}
	const where = clauses.length ? ` WHERE ${clauses.join(' AND ')}` : '';
	const [count, rows] = await env.DB.batch([
		env.DB.prepare(`SELECT COUNT(*) AS total FROM member_events e${where}`).bind(...values),
		env.DB.prepare(`SELECT e.*, m.discord_username, m.billing_name, m.name_override, m.email, m.waiver_name
      FROM member_events e LEFT JOIN members m ON m.member_id = e.member_id${where}
      ORDER BY e.created DESC, e.id DESC LIMIT ? OFFSET ?`).bind(...values, PAGE_SIZE, (current - 1) * PAGE_SIZE),
	]);
	const total = (count?.results[0] as { total: number } | undefined)?.total ?? 0,
		pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
	const pageURL = (n: number) =>
		`${url.pathname}?${new URLSearchParams({ page: String(n), ...(type ? { event_type: type } : {}) })}`;
	if (current > pages) return redirect(pageURL(pages));
	return page(
		member ? `History for ${memberName(member)}` : 'Member activity',
		<>
			{member && (
				<p>
					<a href={memberPath(member)}>← Back to member</a>
				</p>
			)}
			<p>Member changes are retained indefinitely. Timestamps are UTC.</p>
			<form method="get" action={url.pathname} class="admin-form admin-toolbar">
				<label for="event-type">Event type</label>
				<select id="event-type" name="event_type" data-autosubmit>
					{options([['', 'All event types'], ...Object.entries(eventTypes)], type)}
				</select>
				<button class="btn btn-primary" type="submit">
					Filter
				</button>
				{type && <a href={url.pathname}>Clear</a>}
			</form>
			<p>
				{total} event{total === 1 ? '' : 's'}.
			</p>
			{eventTable((rows?.results ?? []) as HistoryEvent[], !member)}
			{pagination('History pages', current, pages, pageURL)}
		</>,
		{ admin: true, adminSection: member ? 'members' : 'logs', dev: devAuth(env) },
	);
}

// ────────────────────────────────────────────────────────────────────────
// Member create, edit, and delete
// ────────────────────────────────────────────────────────────────────────

function billingFields(form: Form) {
	const discount_type = form.discount_type ?? '';
	if (!isDiscount(discount_type)) throw new HttpError(400, 'Choose standard rate or a valid discount category.');
	return { bill_annually: form.billing === 'yearly' ? 1 : 0, discount_type } as const;
}

function text(form: Form, key: string, label: string, max: number) {
	const value = (form[key] ?? '').trim();
	if (value.length > max) throw new HttpError(400, `${label} must be at most ${max} characters.`);
	return value;
}

// Finds the member whose membership qualifies a Family discount, by member
// email, Discord email, or Discord username. A member email match wins, since
// it is unique. An unchanged entry keeps the saved link. Other discounts have none.
async function familyPrimary(env: Env, form: Form, discount: Discount, member?: AdminMember) {
	const value = text(form, 'family_primary', 'Family primary member', 254);
	if (discount !== 'family' || !value) return null;
	if (member?.family_primary_id && value === member.family_primary) return member.family_primary_id;
	const { results } =
		await env.DB.prepare(`SELECT member_id, discount_type, COALESCE(email = ?1, 0) AS exact FROM members
    WHERE member_id IS NOT ?2 AND (member_id = ?1 OR email = ?1 OR lower(discord_email) = ?1 OR lower(discord_username) = ?1)
    ORDER BY exact DESC LIMIT 2`)
			.bind(value.replace(/^@/, '').toLowerCase(), member?.member_id ?? null)
			.all<{ member_id: string; discount_type: Discount; exact: number }>();
	const [match, other] = results;
	if (!match) throw new HttpError(400, 'No other member has that email or Discord username.');
	if (other && !match.exact)
		throw new HttpError(400, 'More than one member matches that family primary. Enter their member email instead.');
	if (match.discount_type === 'family')
		throw new HttpError(
			400,
			'That member has a Family discount too. Link the member whose membership qualifies it.',
		);
	if (
		member &&
		(await env.DB.prepare('SELECT 1 FROM members WHERE family_primary_id = ?').bind(member.member_id).first())
	)
		throw new HttpError(400, 'This member is a family primary, so it can’t be linked to another primary.');
	return match.member_id;
}

// Fields shared by the create and edit forms, in the order they are reported.
function validateCommon(form: Form) {
	const value = {
		name_override: text(form, 'name_override', 'Name', 160),
		notes: text(form, 'notes', 'Notes', 5000),
		discord_user_id: text(form, 'discord_user_id', 'Discord ID', 20) || null,
	};
	if (value.discord_user_id && !discordID.test(value.discord_user_id))
		throw new HttpError(400, 'Enter a valid Discord ID.');
	return { ...value, ...billingFields(form) };
}

function validateNew(form: Form) {
	const value = { ...validateCommon(form), email: text(form, 'email', 'Email', 254).toLowerCase() };
	if (!validEmail(value.email)) throw new HttpError(400, 'Enter a valid email address.');
	return value;
}

function validateEdit(form: Form) {
	const common = validateCommon(form);
	const stripe_customer_id = text(form, 'stripe_customer_id', 'Stripe customer ID', 255) || null;
	if (stripe_customer_id && !/^cus_[A-Za-z0-9]+$/.test(stripe_customer_id))
		throw new HttpError(400, 'Enter a valid Stripe customer ID.');
	const fob = text(form, 'fob_id', 'Fob ID', 10);
	if (fob && (!/^[1-9]\d{0,9}$/.test(fob) || Number(fob) > 4294967295))
		throw new HttpError(400, 'Enter a fob ID from 1 through 4294967295, or leave blank.');
	return {
		...common,
		stripe_customer_id,
		fob_id: fob ? Number(fob) : null,
		non_billable: form.non_billable === 'on' ? 1 : 0,
		legacy_billing: form.legacy_billing === 'on' ? 1 : 0,
		metadata_version: Number(form.metadata_version),
	};
}

const conflict = (error: unknown) => {
	for (const [column, message] of [
		['fob_id', 'That fob already belongs to another member.'],
		['discord_user_id', 'That Discord account already belongs to another member.'],
		['stripe_customer_id', 'That Stripe customer already belongs to another member.'],
		['email', 'That email already belongs to another member.'],
	] as const) {
		if (String(error).includes(`members.${column}`)) return new HttpError(409, message);
	}
	// The only foreign key these writes set is the family primary.
	if (String(error).includes('FOREIGN KEY constraint failed'))
		return new HttpError(409, 'That family primary member was just deleted. Choose another.');
	return error;
};

function newMemberForm(env: Env, fields?: Fields, message = '', status = 200) {
	const f = fields || { billing: 'monthly', discount_type: '' };
	return page(
		'New member',
		<>
			<p class="admin-back">
				<a href="/admin">← All members</a>
			</p>
			{notice(message, true)}
			<form method="post" action="/admin/members/new" class="admin-form admin-section">
				{input('name_override', 'Member name', f.name_override, 160)}
				{input(
					'email',
					'Member email',
					f.email,
					254,
					'Use the member’s Discord email so their account and waiver link when they sign in.',
					'email',
				)}
				{input(
					'discord_user_id',
					'Discord ID (optional)',
					f.discord_user_id,
					20,
					'Leave blank if the member has not joined Discord yet.',
				)}
				{billingSelects(f)}
				<div class="admin-field">
					<label for="notes">Internal notes</label>
					<textarea id="notes" name="notes" maxlength="5000" rows="4">
						{f.notes}
					</textarea>
				</div>
				<div class="admin-actions">
					<button class="btn btn-primary" type="submit">
						Create member
					</button>
					<a href="/admin">Cancel</a>
				</div>
			</form>
		</>,
		{ status, admin: true, dev: devAuth(env) },
	);
}

async function createMember(env: Env, form: Form) {
	const value = validateNew(form);
	const family_primary_id = await familyPrimary(env, form, value.discount_type);
	const username = value.discord_user_id ? await guildUsername(env, value.discord_user_id) : '';
	let member: Member | null;
	try {
		member =
			await env.DB.prepare(`INSERT INTO members (email, name_override, notes, discord_user_id, discord_username, bill_annually, discount_type, family_primary_id)
      SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8 WHERE NOT EXISTS (SELECT 1 FROM members WHERE discord_email = ?1) RETURNING *`)
				.bind(
					value.email,
					value.name_override,
					value.notes,
					value.discord_user_id,
					username,
					value.bill_annually,
					value.discount_type,
					family_primary_id,
				)
				.first<Member>();
	} catch (error) {
		throw conflict(error);
	}
	if (!member) throw new HttpError(409, 'That email already belongs to another member.');
	return member;
}

const staleForm = () =>
	new HttpError(409, 'This member was changed after you opened the form. Reload the member and reapply your edits.');

async function updateMember(env: Env, member: AdminMember, form: Form) {
	const value = validateEdit(form);
	if (member.metadata_version !== value.metadata_version) throw staleForm();
	if (member.discord_user_id && !value.discord_user_id)
		throw new HttpError(400, 'A linked Discord account can be transferred to another account, but not removed.');
	const family_primary_id = await familyPrimary(env, form, value.discount_type, member);
	const discordChanged = member.discord_user_id !== value.discord_user_id;
	const customerChanged = member.stripe_customer_id !== value.stripe_customer_id;
	const username =
		discordChanged && value.discord_user_id
			? await guildUsername(env, value.discord_user_id)
			: member.discord_username;
	if (
		customerChanged &&
		value.stripe_customer_id &&
		(await stripe<{ deleted?: boolean }>(env, `/customers/${value.stripe_customer_id}`)).deleted
	) {
		throw new HttpError(400, 'This Stripe customer has been deleted.');
	}
	let updated: Member | null;
	try {
		updated =
			await env.DB.prepare(`UPDATE members SET discord_user_id = ?, ${discordChanged ? "discord_username = ?, discord_email = ''," : ''}
      name_override = ?, notes = ?, bill_annually = ?, discount_type = ?, family_primary_id = ?, fob_id = ?, non_billable = ?, legacy_billing = ?,
      stripe_customer_id = ?, ${customerChanged ? "stripe_subscription_id = NULL, stripe_subscription_state = NULL, dues_cents = NULL, dues_interval = NULL, billing_name = '', billing_email = ''," : ''}
      metadata_version = metadata_version + 1 WHERE member_id = ? AND metadata_version = ? RETURNING *`)
				.bind(
					value.discord_user_id,
					...(discordChanged ? [username] : []),
					value.name_override,
					value.notes,
					value.bill_annually,
					value.discount_type,
					family_primary_id,
					value.fob_id,
					value.non_billable,
					value.legacy_billing,
					value.stripe_customer_id,
					member.member_id,
					value.metadata_version,
				)
				.first<Member>();
	} catch (error) {
		throw conflict(error);
	}
	if (!updated) throw staleForm();
	await pushFobs(env);
	return async () => {
		if (discordChanged) await setDiscordRole(env, member.discord_user_id, false);
		if (customerChanged) await syncMember(env, updated);
		else if (discordChanged) await syncDiscordRole(env, updated.member_id);
	};
}

const notices = {
	saved: 'Member saved.',
	created: 'Member created. Open Billing info to generate a checkout link.',
	synced: 'Stripe and Discord synchronized.',
	sync_failed: 'Saved, but Stripe or Discord synchronization failed. Use Sync with Stripe to retry.',
	wallet: 'Wallet adjusted.',
} as const;

interface EditorOptions {
	fields?: Fields | undefined;
	message?: string | undefined;
	status?: number | undefined;
	checkout?: string | undefined;
}

async function editor(
	env: Env,
	member: AdminMember,
	{ fields, message = '', status = 200, checkout = '' }: EditorOptions = {},
) {
	const f: Fields = fields || { ...member, billing: member.bill_annually ? 'yearly' : 'monthly' };
	const [history, wallet, family] = await env.DB.batch([
		env.DB.prepare('SELECT * FROM member_events WHERE member_id = ? ORDER BY created DESC, id DESC LIMIT 10').bind(
			member.member_id,
		),
		env.DB.prepare('SELECT COALESCE(SUM(amount), 0) AS balance FROM wallet_entries WHERE member_id = ?').bind(
			member.member_id,
		),
		env.DB.prepare(`SELECT *, ${qualifiesSQL('members')} AS qualifies FROM members
      WHERE member_id = ? OR family_primary_id = ? ORDER BY created, member_id`).bind(
			member.family_primary_id,
			member.member_id,
		),
	]);
	const events = (history?.results ?? []) as MemberEvent[];
	const balance = (wallet?.results[0] as { balance: number } | undefined)?.balance ?? 0;
	const relatives = (family?.results ?? []) as (Member & { qualifies: number })[];
	const primary = relatives.find(relative => relative.member_id === member.family_primary_id);
	const dependents = relatives.filter(relative => relative.family_primary_id === member.member_id);
	const account = [
		['Member email', member.email],
		['Waiver name', member.waiver_name],
		['Discord username', member.discord_username],
		['Discord email', member.discord_email],
		['Billing name (Stripe)', member.billing_name],
		['Billing email (Stripe)', member.billing_email],
		['Membership dues', formatDues(member.dues_cents, member.dues_interval)],
		['Wallet balance', formatMoney(balance)],
	] as const;
	const path = memberPath(member);
	return page(
		`Edit ${memberName(member)}`,
		<>
			<p class="admin-back">
				<a href="/admin">← All members</a>
			</p>
			{notice(message, status >= 400)}
			<section class="admin-member-summary" aria-label="Subscription summary">
				<div class="admin-summary-line">
					{statusBadge(member)}
					{attentionReasons(member).map(reason => (
						<span class="admin-status admin-status--alert">{reason}</span>
					))}
					{subscriptionLink(member, env)}
				</div>
			</section>
			<div class="admin-editor-layout">
				<form method="post" action={path} class="admin-form admin-editor">
					<button class="sr-only" type="submit" tabindex="-1">
						Save changes
					</button>
					<input type="hidden" name="metadata_version" value={f.metadata_version ?? ''} />
					<section class="admin-section" aria-labelledby="member-settings">
						<h2 id="member-settings">Member settings</h2>
						{input('name_override', 'Name override', f.name_override, 160)}
						<section class="admin-field" aria-label="Saved fob status">
							<span class={`admin-status admin-status--${member.fob_enabled ? 'active' : 'inactive'}`}>
								Fob {member.fob_enabled ? 'enabled' : 'disabled'}
							</span>
						</section>
						{input('fob_id', 'Fob ID', f.fob_id, 10)}
						{checkbox('non_billable', 'Non-billable', f.non_billable)}
						{checkbox('legacy_billing', 'Legacy billing', f.legacy_billing)}
						<details
							class="admin-billing admin-linked-accounts"
							open={!!checkout || status >= 400 || !!member.family_problem}
						>
							<summary>Billing info</summary>
							<p class="admin-help">
								Used for new checkouts only. Generating a link saves these choices. Manage existing
								subscriptions in Stripe.
							</p>
							{billingSelects(f)}
							<div class="admin-actions">
								<button class="btn btn-outline" type="submit" formaction={`${path}/checkout`}>
									Generate checkout link
								</button>
							</div>
							<p class="admin-help">
								Share this Stripe link with the member, even before they link Discord. A signed waiver
								is still required for door access.
							</p>
							{checkout && (
								<div class="admin-field">
									<label for="checkout-url">Shareable Stripe checkout URL</label>
									<input id="checkout-url" type="url" readonly value={checkout} />
								</div>
							)}
						</details>
						<div class="admin-field">
							<label for="notes">Internal notes</label>
							<textarea id="notes" name="notes" maxlength="5000" rows="4">
								{f.notes}
							</textarea>
						</div>
					</section>
					<details class="admin-section admin-linked-accounts" open={status >= 400}>
						<summary>
							Linked accounts <span>Edit Discord and Stripe IDs</span>
						</summary>
						<div class="admin-linked-fields">
							{input(
								'discord_user_id',
								'Discord ID',
								f.discord_user_id,
								20,
								'Changing this ID transfers membership to that Discord account.',
							)}
							{input(
								'stripe_customer_id',
								'Stripe customer ID',
								f.stripe_customer_id,
								255,
								'The current subscription is read from this customer.',
							)}
						</div>
					</details>
					<div class="admin-actions">
						<button class="btn btn-primary" type="submit">
							Save changes
						</button>
						<a href={path}>Reload member</a>
						<button class="btn btn-outline" type="submit" form="sync-member">
							Sync with Stripe
						</button>
						<button class="btn btn-outline admin-delete" type="submit" form="delete-member" disabled>
							Delete member
						</button>
					</div>
				</form>
				<aside class="admin-section admin-account" aria-labelledby="account-details">
					<h2 id="account-details">Account details</h2>
					<dl class="admin-account-fields">
						{account.map(([label, value]) => (
							<div>
								<dt>{label}</dt>
								<dd>{value || 'Not set'}</dd>
							</div>
						))}
						<div>
							<dt>Registered</dt>
							<dd>{date(member.created)}</dd>
						</div>
						{(primary || member.discount_type === 'family') && (
							<div>
								<dt>Family primary</dt>
								<dd>
									{primary ? (
										<>
											<a href={memberPath(primary)}>{memberName(primary)}</a>
											{primary.qualifies ? '' : ' (inactive)'}
										</>
									) : (
										'Not linked'
									)}
								</dd>
							</div>
						)}
						{dependents.length > 0 && (
							<div>
								<dt>Family members</dt>
								<dd>
									{dependents.map((dependent, i) => (
										<>
											{i ? ', ' : ''}
											<a href={memberPath(dependent)}>{memberName(dependent)}</a>
										</>
									))}
								</dd>
							</div>
						)}
					</dl>
				</aside>
			</div>
			<form id="sync-member" method="post" action={`${path}/sync`} />
			<form
				id="delete-member"
				method="post"
				action={`${path}/delete`}
				data-confirm={`Delete ${memberName(member)}? This cannot be undone. Cancel any Stripe subscription separately.${
					dependents.length
						? ` ${dependents.length} family member${dependents.length === 1 ? '' : 's'} will be unlinked.`
						: ''
				}`}
			/>
			<noscript>
				<p class="admin-help">Enable JavaScript to delete a member with confirmation.</p>
			</noscript>
			<section class="card admin-section" aria-labelledby="member-sign-in">
				<h2 id="member-sign-in">Member sign-in</h2>
				{member.discord_user_id ? (
					<>
						<p>
							Generate a short-lived link and QR code so this member can sign in without their Discord
							credentials.
						</p>
						<form method="post" action={`${path}/login-link`} class="admin-form">
							<div class="admin-actions">
								<button class="btn btn-outline" type="submit">
									Generate login link
								</button>
							</div>
						</form>
						<p class="admin-help">
							The link works once for 15 minutes. It signs the member into the website only and does not
							grant admin access.
						</p>
					</>
				) : (
					<p class="admin-help">Link a Discord account before generating a sign-in link.</p>
				)}
			</section>
			<section class="card admin-section" aria-labelledby="wallet-admin">
				<h2 id="wallet-admin">Wallet</h2>
				<p>
					Balance: <strong>{formatMoney(balance)}</strong>
				</p>
				<form method="post" action={`${path}/wallet`} class="admin-form">
					<div class="admin-field-grid">
						<div class="admin-field">
							<label for="wallet-adjust-amount">Adjustment (dollars)</label>
							<input
								id="wallet-adjust-amount"
								name="amount"
								type="text"
								maxlength="10"
								placeholder="10 or -2.50"
							/>
						</div>
						<div class="admin-field">
							<label for="wallet-adjust-note">Reason (required)</label>
							<input id="wallet-adjust-note" name="note" type="text" maxlength="500" />
						</div>
					</div>
					<div class="admin-actions">
						<button class="btn btn-outline" type="submit">
							Apply adjustment
						</button>
					</div>
					<p class="admin-help">
						Use this for cash top-ups, refunds, and corrections. Every adjustment is recorded in member
						history with your note.
					</p>
				</form>
			</section>
			<section class="card admin-section">
				<h2>Recent member history</h2>
				{eventTable(events, false)}
				<p>
					<a href={`${path}/events`}>View full member history</a>
				</p>
			</section>
		</>,
		{ status, admin: true, dev: devAuth(env) },
	);
}

// Temporary one-time backfill page. Remove after running it once in production.
function backfillStartPage() {
	return page(
		'Backfill membership dues',
		<>
			<p>
				Syncs membership dues from Stripe for every member with a linked Stripe customer, in batches, without
				changing Discord roles or door access.
			</p>
			<form method="post" action="/admin/backfill-dues" class="admin-form">
				<div class="admin-actions">
					<button class="btn btn-primary" type="submit">
						Start backfill
					</button>
				</div>
			</form>
		</>,
		{ admin: true, adminSection: 'members' },
	);
}

async function backfillDuesPage(env: Env, after: string) {
	const result = await backfillMemberDues(env, after);
	const failures = result.failures.length ? (
		<div class="admin-notice admin-notice--error" role="alert">
			<p>
				{result.retry
					? 'Stripe could not complete this batch.'
					: 'Some members could not be read from Stripe and were skipped.'}
			</p>
			{result.failures.map(failure => (
				<p>
					<a href={memberPath({ member_id: failure.member_id })}>{failure.member_id}</a> (
					{failure.stripe_customer_id}): {failure.message}
				</p>
			))}
		</div>
	) : null;
	return page(
		'Backfill membership dues',
		<>
			<p>
				Synced {result.synced} member{result.synced === 1 ? '' : 's'}.
				{result.done
					? ' Membership dues backfill complete.'
					: failures
						? ' Review the issue below before continuing.'
						: ' Continuing automatically…'}
			</p>
			{failures}
			{!result.done && (
				<form
					method="post"
					action="/admin/backfill-dues"
					data-backfill={result.failures.length ? undefined : ''}
				>
					<input type="hidden" name="after" value={result.next ?? ''} />
					<button class="btn btn-primary" type="submit">
						{result.retry ? 'Retry batch' : 'Continue'}
					</button>
				</form>
			)}
			{result.done ? (
				<p>
					<a href="/admin">Back to members</a>
				</p>
			) : result.failures.length ? (
				<p>
					<a href="/admin/backfill-dues">Restart from the beginning</a>
				</p>
			) : null}
		</>,
		{ admin: true, adminSection: 'members' },
	);
}

// ────────────────────────────────────────────────────────────────────────
// Routing
// ────────────────────────────────────────────────────────────────────────

export async function adminRequest(request: Request, env: Env) {
	const url = new URL(request.url);
	const session = await readSession(request, env);
	if (!session) {
		if (request.method === 'GET') return loginRedirect(url.pathname + url.search);
		throw new HttpError(401, 'Your session expired. Sign in again.');
	}
	if (!session.admin) throw new HttpError(403, 'Admin access is required to view this page.');
	const path = url.pathname.replace(/\/$/, '');
	const route = `${request.method} ${path}`;
	if (route === 'GET /admin') return memberList(url, env);
	if (route === 'GET /admin/backfill-dues') return backfillStartPage();
	if (route === 'POST /admin/backfill-dues') {
		const form = await readForm(request);
		return backfillDuesPage(env, form.after ?? '');
	}
	if (route === 'GET /admin/metrics') return metricsPage(env);
	if (route === 'GET /admin/events') return history(url, env);
	if (route === 'GET /admin/members/new') return newMemberForm(env);
	if (route === 'POST /admin/members/new') {
		const form = await readForm(request);
		try {
			return redirect(`${memberPath(await createMember(env, form))}?notice=created`);
		} catch (error) {
			if (!(error instanceof HttpError)) throw error;
			return newMemberForm(env, form, error.message, error.status);
		}
	}
	const match = path.match(
		/^\/admin\/members\/([a-f0-9]{32})(\/events|\/checkout|\/sync|\/delete|\/wallet|\/login-link)?$/,
	);
	if (!match) throw new HttpError(404, 'Admin page not found.');
	// The family primary is shown by an identifier familyPrimary() resolves, preferring the unique member email.
	const member = await env.DB.prepare(
		`SELECT members.*, COALESCE(${fobEnabledSQL}, 0) AS fob_enabled, ${attentionColumns},
      COALESCE((SELECT COALESCE(p.email, NULLIF(p.discord_email, ''), p.member_id) FROM members AS p
        WHERE p.member_id = members.family_primary_id), '') AS family_primary
    FROM members WHERE member_id = ?`,
	)
		.bind(match[1])
		.first<AdminMember>();
	if (!member) throw new HttpError(404, 'Member not found.');
	const action = `${request.method} ${match[2] || ''}`;
	if (action === 'GET ') {
		const key = url.searchParams.get('notice');
		return editor(env, member, { message: hasKey(notices, key) ? notices[key] : '' });
	}
	if (action === 'GET /events') return history(url, env, member);
	if (action === 'POST ') {
		const form = await readForm(request);
		let sideEffects: Awaited<ReturnType<typeof updateMember>>;
		try {
			sideEffects = await updateMember(env, member, form);
		} catch (error) {
			if (!(error instanceof HttpError)) throw error;
			return editor(env, member, { fields: form, message: error.message, status: error.status });
		}
		try {
			await sideEffects();
		} catch (error) {
			logError('admin.sync_failed', error, { member_id: member.member_id });
			return redirect(`${memberPath(member)}?notice=sync_failed`);
		}
		return redirect(`${memberPath(member)}?notice=saved`);
	}
	if (action === 'POST /sync') {
		await syncMember(env, member);
		return redirect(`${memberPath(member)}?notice=synced`);
	}
	if (action === 'POST /checkout') {
		// Submitted with the editor form: save the billing choices the link uses and
		// keep the admin's other unsaved edits in the redisplayed form.
		const form = await readForm(request);
		let current = member,
			fields: Fields = form;
		const redisplay = (options: EditorOptions) => editor(env, current, { ...options, fields });
		try {
			if (Number(form.metadata_version) !== member.metadata_version) throw staleForm();
			const billing = billingFields(form);
			const family_primary_id = await familyPrimary(env, form, billing.discount_type, member);
			if (
				billing.bill_annually !== member.bill_annually ||
				billing.discount_type !== member.discount_type ||
				family_primary_id !== member.family_primary_id
			) {
				let updated: Member | null;
				try {
					updated =
						await env.DB.prepare(`UPDATE members SET bill_annually = ?, discount_type = ?, family_primary_id = ?,
            metadata_version = metadata_version + 1 WHERE member_id = ? AND metadata_version = ? RETURNING *`)
							.bind(
								billing.bill_annually,
								billing.discount_type,
								family_primary_id,
								member.member_id,
								Number(form.metadata_version),
							)
							.first<Member>();
				} catch (error) {
					throw conflict(error);
				}
				if (!updated) throw staleForm();
				current = { ...member, ...updated };
				fields = { ...form, metadata_version: updated.metadata_version };
			}
			const checkout = await checkoutLink(env, current, { shared: true });
			fields = {
				...fields,
				metadata_version: checkout.member.metadata_version,
				...(fields.stripe_customer_id === (current.stripe_customer_id || '')
					? { stripe_customer_id: checkout.member.stripe_customer_id || '' }
					: {}),
			};
			current = checkout.member;
			return redisplay({ checkout: checkout.url, message: 'Checkout link ready to share.' });
		} catch (error) {
			if (!(error instanceof HttpError)) throw error;
			return redisplay({ message: error.message, status: error.status });
		}
	}
	if (action === 'POST /login-link') return adminLoginLink(env, member, session.sub);
	if (action === 'POST /wallet') {
		const form = await readForm(request);
		try {
			await adjustWallet(env, member.member_id, session.sub, form);
		} catch (error) {
			if (!(error instanceof HttpError)) throw error;
			return editor(env, member, { message: error.message, status: error.status });
		}
		return redirect(`${memberPath(member)}?notice=wallet`);
	}
	if (action === 'POST /delete') {
		await setDiscordRole(env, member.discord_user_id, false);
		// Foreign keys retain waivers and history; triggers close fob assignments.
		await env.DB.prepare('DELETE FROM members WHERE member_id = ?').bind(member.member_id).run();
		await pushFobs(env);
		return redirect('/admin');
	}
	throw new HttpError(405, 'Method not allowed.');
}

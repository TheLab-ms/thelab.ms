// Signed, anonymous membership attestations. The public URL verifies without
// auth or a database lookup; only /me without query parameters issues one.
import { Temporal } from '@js-temporal/polyfill';
import { Fragment, h } from './html.ts';
import {
	HttpError,
	base64url,
	currentMember,
	grantsMembership,
	hex,
	loginRedirect,
	type Member,
	now,
	origin,
	readSession,
} from './lib.ts';
import { page } from './page.tsx';
import { EVENT_ZONE } from './recurrence.ts';

const encoder = new TextEncoder();
const PARAMS = ['expires', 'last_visit', 'member', 'sig', 'since'];

type Entitlement = Pick<Member, 'legacy_billing' | 'non_billable' | 'stripe_subscription_state'>;
const entitled = (member: Entitlement) =>
	member.non_billable === 1 || member.legacy_billing === 1 || grantsMembership(member.stripe_subscription_state);

// Central wall time with an explicit offset: readable and unambiguous in both CST and CDT.
export function centralTimestamp(seconds: number) {
	const zoned = Temporal.Instant.fromEpochMilliseconds(seconds * 1000).toZonedDateTimeISO(EVENT_ZONE);
	return `${zoned.toPlainDateTime().toString({ smallestUnit: 'second' })}${zoned.offset}`;
}

const timestampPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$/;

function timestampSeconds(value: string) {
	if (!timestampPattern.test(value)) return null;
	try {
		const seconds = Math.floor(Temporal.Instant.from(value).epochMilliseconds / 1000);
		return centralTimestamp(seconds) === value ? seconds : null;
	} catch {
		return null;
	}
}

async function attestationKey(env: Env) {
	if (typeof env.ATTESTATION_SECRET !== 'string' || env.ATTESTATION_SECRET.length < 32)
		throw new HttpError(503, 'Attestations are temporarily unavailable. Please contact leadership.');
	return crypto.subtle.importKey(
		'raw',
		encoder.encode(env.ATTESTATION_SECRET),
		{ name: 'HMAC', hash: 'SHA-256' },
		false,
		['sign', 'verify'],
	);
}

const signedText = (member: string, since: string, lastVisit: string, expires: string) =>
	`thelab-attestation-v2\n${member}\n${since}\n${lastVisit}\n${expires}`;

async function sign(env: Env, member: string, since: string, lastVisit: string, expires: string) {
	const key = await attestationKey(env);
	return base64url(
		await crypto.subtle.sign('HMAC', key, encoder.encode(signedText(member, since, lastVisit, expires))),
	);
}

const decodeSignature = (value: string) =>
	Uint8Array.from(atob(`${value.replaceAll('-', '+').replaceAll('_', '/')}=`), c => c.charCodeAt(0));

export async function verifyAttestation(env: Env, params: URLSearchParams, at = now()) {
	// Exactly these fields, once each. Nothing unsigned may be added.
	if ([...params.keys()].sort().join(',') !== PARAMS.join(',')) return false;
	const member = params.get('member') || '';
	const since = params.get('since') || '';
	const lastVisit = params.get('last_visit') || '';
	const expires = params.get('expires') || '';
	const signature = params.get('sig') || '';
	const expiresAt = timestampSeconds(expires);
	if (
		!/^[a-f0-9]{32}$/.test(member) ||
		timestampSeconds(since) === null ||
		(lastVisit !== 'never' && timestampSeconds(lastVisit) === null) ||
		expiresAt === null ||
		expiresAt <= at ||
		!/^[A-Za-z0-9_-]{43}$/.test(signature)
	)
		return false;
	try {
		const key = await attestationKey(env);
		return await crypto.subtle.verify(
			'HMAC',
			key,
			decodeSignature(signature),
			encoder.encode(signedText(member, since, lastVisit, expires)),
		);
	} catch {
		return false;
	}
}

interface EntitlementEvent {
	created: number;
	event_type: string;
	details: string;
}

interface EntitlementChange {
	field: keyof Entitlement;
	from: Entitlement[keyof Entitlement];
	to: Entitlement[keyof Entitlement];
}

function entitlementChange(event: EntitlementEvent): EntitlementChange | null {
	if (event.event_type === 'SubscriptionStatusChanged') {
		const details: unknown = JSON.parse(event.details);
		if (typeof details !== 'object' || details === null || Array.isArray(details)) return null;
		const { from, to } = details as Record<string, unknown>;
		if (
			(from !== null && typeof from !== 'string') ||
			(to !== null && typeof to !== 'string') ||
			(from !== null && from !== undefined && !from) ||
			(to !== null && to !== undefined && !to)
		)
			return null;
		return {
			field: 'stripe_subscription_state',
			from: from ?? null,
			to: to ?? null,
		};
	}
	const field = event.event_type === 'NonBillableChanged' ? 'non_billable' : 'legacy_billing';
	if (event.event_type !== 'NonBillableChanged' && event.event_type !== 'LegacyBillingChanged') return null;
	const details: unknown = JSON.parse(event.details);
	if (typeof details !== 'object' || details === null || Array.isArray(details)) return null;
	const { from, to } = details as Record<string, unknown>;
	if ((from !== 0 && from !== 1) || (to !== 0 && to !== 1)) return null;
	return { field, from, to };
}

// The start of the current continuous entitlement period, found by undoing
// recorded changes from the current row. Incomplete history falls back to registration.
async function memberSince(env: Env, member: Member) {
	let state: Entitlement = {
		legacy_billing: member.legacy_billing,
		non_billable: member.non_billable,
		stripe_subscription_state: member.stripe_subscription_state,
	};
	let since = member.created;
	const events = await env.DB.prepare(`SELECT created, event_type, details FROM member_events
    WHERE member_id = ? AND event_type IN ('SubscriptionStatusChanged', 'NonBillableChanged', 'LegacyBillingChanged')
    ORDER BY created DESC, id DESC`)
		.bind(member.member_id)
		.all<EntitlementEvent>();
	for (const event of events.results) {
		let change: EntitlementChange | null;
		try {
			change = entitlementChange(event);
		} catch {
			change = null;
		}
		if (!change || state[change.field] !== change.to) return member.created;
		const before = { ...state, [change.field]: change.from };
		if (!entitled(before)) {
			since = event.created;
			break;
		}
		state = before;
	}
	return since;
}

async function lastVisit(env: Env, memberID: string, at: number) {
	const dayStart = Math.floor(
		Temporal.Instant.fromEpochMilliseconds(at * 1000)
			.toZonedDateTimeISO(EVENT_ZONE)
			.startOfDay()
			.toInstant().epochMilliseconds / 1000,
	);
	const row = await env.DB.prepare(`SELECT MAX(unixepoch(json_extract(details, '$.time'), 'subsec')) AS time
    FROM member_events
    WHERE member_id = ? AND event_type = 'FobSwipe'
      AND json_extract(details, '$.allowed') = 1
      AND unixepoch(json_extract(details, '$.time'), 'subsec') < ?`)
		.bind(memberID, dayStart)
		.first<{ time: number | null }>();
	return row?.time == null ? null : Math.floor(row.time);
}

async function pseudonym(memberID: string) {
	const digest = await crypto.subtle.digest('SHA-256', encoder.encode(memberID));
	return hex(digest.slice(0, 16));
}

function verifyPage(valid: boolean) {
	const text = valid ? 'OK' : 'Not OK';
	return page(text, <p role="status">{text}</p>, { status: valid ? 200 : 400 });
}

async function issuePage(env: Env, member: Member) {
	if (!entitled(member))
		return page(
			'Membership attestation',
			<p>Your membership is not currently active, so there is no attestation to show.</p>,
		);
	const at = now();
	const id = await pseudonym(member.member_id);
	const since = centralTimestamp(await memberSince(env, member));
	const visit = await lastVisit(env, member.member_id, at);
	const last = visit === null ? 'never' : centralTimestamp(visit);
	const expires = centralTimestamp(at + 86400);
	const sig = await sign(env, id, since, last, expires);
	// Values are restricted to URL-safe characters; keep timestamps' colons readable.
	const link = `${origin(env)}/me?member=${id}&since=${since}&last_visit=${last}&expires=${expires}&sig=${sig}`;
	return page(
		'Membership attestation',
		<>
			<p>
				<a href={link}>{link}</a>
			</p>
			<p class="card-desc">
				This link encodes the time you joined the makerspace, the last time you visited, and an anonymized
				identifier unique to you. It's mostly useful for voting in elections.
			</p>
		</>,
	);
}

export async function memberPage(request: Request, env: Env) {
	const url = new URL(request.url);
	if ([...url.searchParams.keys()].length) return verifyPage(await verifyAttestation(env, url.searchParams));
	const session = await readSession(request, env);
	if (!session) return loginRedirect('/me');
	const member = await currentMember(request, env);
	if (!member) throw new HttpError(403, 'No membership is linked to your account.');
	return issuePage(env, member);
}

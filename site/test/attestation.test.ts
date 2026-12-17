import { env } from 'cloudflare:workers';
import { Temporal } from '@js-temporal/polyfill';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { centralTimestamp, verifyAttestation } from '../src/attestation.tsx';
import { call, insertMember, resetDB, session } from './helpers.ts';

const discordID = '555555555555555555';
const zone = 'America/Chicago';
const dayStart = Math.floor(
	Temporal.Now.instant().toZonedDateTimeISO(zone).startOfDay().toInstant().epochMilliseconds / 1000,
);
const linkFrom = (html: string) => {
	const match = html.match(/href="(https:\/\/thelab\.example\/me\?[^"]+)"/);
	if (!match?.[1]) throw new Error('Attestation link was not rendered.');
	return match[1].replaceAll('&amp;', '&');
};

const addSwipe = (memberID: string, id: string, time: string, allowed: 0 | 1) =>
	env.DB.prepare(`INSERT INTO member_events(member_id, event_type, details, source_event_id)
    VALUES (?, 'FobSwipe', ?, ?)`)
		.bind(memberID, JSON.stringify({ id, time, controller: 'door', fob: 1, allowed }), id)
		.run();

const verify = (link: string) => {
	const url = new URL(link);
	return call(`${url.pathname}${url.search}`);
};

describe('Membership attestation', () => {
	beforeEach(resetDB);
	afterEach(() => vi.restoreAllMocks());

	it('requires sign-in to issue a link and verifies it without auth', async () => {
		const created = Date.UTC(2026, 0, 15, 18, 0, 0) / 1000;
		const member = await insertMember({
			created,
			discord_user_id: discordID,
			stripe_subscription_state: 'active',
			fob_id: 123,
		});
		await addSwipe(member.member_id, 'yesterday', new Date((dayStart - 60) * 1000).toISOString(), 1);
		await addSwipe(member.member_id, 'today', new Date((dayStart + 60) * 1000).toISOString(), 1);
		await addSwipe(member.member_id, 'denied', new Date((dayStart - 30) * 1000).toISOString(), 0);

		const anonymous = await call('/me');
		expect(anonymous.status).toBe(303);
		expect(anonymous.headers.get('Location')).toBe('/login?next=%2Fme');
		const login = await call(anonymous.headers.get('Location') || '');
		expect(login.status).toBe(303);
		const oauth = new URL(login.headers.get('Location') || '');
		expect(oauth.origin + oauth.pathname).toBe('https://discord.com/oauth2/authorize');
		const cookie = login.headers.getSetCookie()[0]?.split(';')[0] || '';
		const saved = JSON.parse(decodeURIComponent(cookie.slice('thelab_oauth='.length)));
		expect(saved.next).toBe('/me');

		const response = await call('/me', { headers: { Cookie: await session(discordID) } });
		expect(response.status).toBe(200);
		const html = await response.text();
		expect(html).toContain(
			'This link encodes the time you joined the makerspace, the last time you visited, and an anonymized identifier unique to you. It&#39;s mostly useful for voting in elections.',
		);
		const link = linkFrom(html);
		const url = new URL(link);
		expect(url.pathname).toBe('/me');
		expect(url.searchParams.get('member')).toMatch(/^[a-f0-9]{32}$/);
		expect(url.searchParams.get('since')).toBe('2026-01-15T12:00:00-06:00');
		expect(url.searchParams.get('last_visit')).toBe(centralTimestamp(dayStart - 60));
		const expires = url.searchParams.get('expires') || '';
		const expiresAt = Date.parse(expires) / 1000;
		expect(expiresAt).toBeGreaterThanOrEqual(Math.floor(Date.now() / 1000) + 86400 - 5);
		expect(expiresAt).toBeLessThanOrEqual(Math.floor(Date.now() / 1000) + 86400 + 5);
		expect(await verifyAttestation(env, url.searchParams, expiresAt - 1)).toBe(true);
		expect(await verifyAttestation(env, url.searchParams, expiresAt)).toBe(false);
		expect(url.searchParams.get('sig')).toMatch(/^[A-Za-z0-9_-]{43}$/);
		// Timestamps stay readable instead of being percent-encoded.
		expect(link).toContain('since=2026-01-15T12:00:00-06:00&');

		const verified = await call(`${url.pathname}${url.search}`);
		expect(verified.status).toBe(200);
		expect(await verified.text()).toContain('>OK<');

		url.searchParams.set('since', '2026-01-15T11:00:00-06:00');
		const tampered = await verify(url.href);
		expect(tampered.status).toBe(400);
		expect(await tampered.text()).toContain('>Not OK<');
		url.searchParams.set('since', '2026-01-15T12:00:00-06:00');
		url.searchParams.append('since', '2026-01-15T12:00:00-06:00');
		const duplicated = await verify(url.href);
		expect(duplicated.status).toBe(400);
		expect(await duplicated.text()).toContain('>Not OK<');
	});

	it('uses never when there is no earlier visit and accepts central daylight time', async () => {
		const created = Date.UTC(2026, 6, 1, 17, 0, 0) / 1000;
		const member = await insertMember({
			created,
			discord_user_id: discordID,
			stripe_subscription_state: 'trialing',
		});
		await addSwipe(member.member_id, 'today', new Date((dayStart + 60) * 1000).toISOString(), 1);

		const response = await call('/me', { headers: { Cookie: await session(discordID) } });
		const link = linkFrom(await response.text());
		const url = new URL(link);
		expect(url.searchParams.get('since')).toBe('2026-07-01T12:00:00-05:00');
		expect(url.searchParams.get('last_visit')).toBe('never');
		const valid = await verify(link);
		expect(valid.status).toBe(200);
		expect(await valid.text()).toContain('>OK<');
	});

	it('starts membership when billing entitlement was last regained, not when the fob changed', async () => {
		const created = Date.UTC(2025, 0, 1, 18, 0, 0) / 1000;
		const regained = Date.UTC(2026, 2, 2, 18, 0, 0) / 1000;
		const member = await insertMember({
			created,
			discord_user_id: discordID,
			stripe_subscription_state: 'active',
		});
		await env.DB.prepare("UPDATE members SET stripe_subscription_state = 'canceled' WHERE member_id = ?")
			.bind(member.member_id)
			.run();
		await env.DB.prepare("UPDATE members SET stripe_subscription_state = 'active' WHERE member_id = ?")
			.bind(member.member_id)
			.run();
		const events = await env.DB.prepare(
			"SELECT id FROM member_events WHERE member_id = ? AND event_type = 'SubscriptionStatusChanged' ORDER BY id DESC LIMIT 2",
		)
			.bind(member.member_id)
			.all<{ id: number }>();
		await env.DB.prepare('UPDATE member_events SET created = ? WHERE id = ?')
			.bind(regained, events.results[0]?.id)
			.run();
		await env.DB.prepare('UPDATE member_events SET created = ? WHERE id = ?')
			.bind(regained - 100, events.results[1]?.id)
			.run();
		await env.DB.prepare('UPDATE members SET fob_id = 456 WHERE member_id = ?').bind(member.member_id).run();

		const response = await call('/me', { headers: { Cookie: await session(discordID) } });
		expect(new URL(linkFrom(await response.text())).searchParams.get('since')).toBe('2026-03-02T12:00:00-06:00');
	});

	it('does not issue a link for an inactive membership', async () => {
		await insertMember({ discord_user_id: discordID, stripe_subscription_state: 'canceled' });
		const response = await call('/me', { headers: { Cookie: await session(discordID) } });
		expect(response.status).toBe(200);
		const html = await response.text();
		expect(html).toContain('not currently active');
		expect(html).not.toContain('href="https://thelab.example/me?');
	});
});

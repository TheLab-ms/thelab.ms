import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { call, count, insertMember, post, quiet, resetDB, session } from './helpers.ts';

const adminID = '444444444444444444';
const memberDiscordID = '333333333333333333';

describe('Member login links', () => {
	let cookie: string;
	const generate = async (memberID: string) => {
		const response = await call(`/admin/members/${memberID}/login-link`, post({}, { Cookie: cookie }));
		const html = await response.text();
		return { response, html, token: html.match(/token=([a-f0-9]{64})/)?.[1] ?? '' };
	};

	beforeEach(async () => {
		await resetDB();
		cookie = await session(adminID, true);
	});
	afterEach(() => vi.restoreAllMocks());

	it('renders a QR link and signs in once straight to checkout without admin access', async () => {
		const member = await insertMember({
			discord_user_id: memberDiscordID,
			name_override: 'Maker <One>',
		});
		const { response, html, token } = await generate(member.member_id);
		expect(response.status).toBe(200);
		expect(response.headers.get('Cache-Control')).toBe('no-store');
		expect(html).toContain('<title>Sign-in link for Maker &lt;One&gt; | TheLab</title>');
		expect(html).toContain('aria-label="QR code for the member sign-in link"');
		expect(html).toContain(`${env.SITE_URL}/login/link?token=${token}`);
		expect(token).toMatch(/^[a-f0-9]{64}$/);
		expect(await count('SELECT COUNT(*) AS n FROM member_login_links')).toBe(1);
		expect(
			await env.DB.prepare(
				'SELECT token_hash, member_id, discord_user_id, created_by, used_at FROM member_login_links',
			).first(),
		).toMatchObject({
			member_id: member.member_id,
			discord_user_id: memberDiscordID,
			created_by: adminID,
			used_at: null,
		});
		expect(
			await env.DB.prepare('SELECT token_hash FROM member_login_links').first<{ token_hash: string }>(),
		).not.toEqual({ token_hash: token });

		const signIn = await call(`/login/link?token=${token}`);
		expect(signIn.status).toBe(303);
		expect(signIn.headers.get('Location')).toBe('/checkout');
		const cookies = signIn.headers.getSetCookie();
		expect(cookies).toHaveLength(1);
		expect(cookies[0]).toMatch(/^thelab_session=.*; Path=\/; HttpOnly; SameSite=Lax; Max-Age=86400; Secure$/);
		const memberCookie = cookies[0]!.split(';')[0]!;
		expect(await count('SELECT COUNT(*) AS n FROM member_login_links WHERE used_at IS NULL')).toBe(0);
		expect((await call(`/admin/members/${member.member_id}`, { headers: { Cookie: memberCookie } })).status).toBe(
			403,
		);
		expect((await call('/me', { headers: { Cookie: memberCookie } })).status).toBe(200);
		expect(await count("SELECT COUNT(*) AS n FROM member_events WHERE event_type = 'LoginLinkCreated'")).toBe(1);
		expect(await count("SELECT COUNT(*) AS n FROM member_events WHERE event_type = 'LoginLinkUsed'")).toBe(1);

		quiet();
		const reused = await call(`/login/link?token=${token}`);
		expect(reused.status).toBe(400);
		expect(reused.headers.getSetCookie()).toEqual([]);
	});

	it('revokes the previous link when another is generated and rejects expired links', async () => {
		const member = await insertMember({ discord_user_id: memberDiscordID });
		const first = await generate(member.member_id);
		const second = await generate(member.member_id);
		quiet();
		expect((await call(`/login/link?token=${first.token}`)).status).toBe(400);
		expect((await call(`/login/link?token=${second.token}`)).status).toBe(303);
		await env.DB.prepare('UPDATE member_login_links SET expires = unixepoch() - 1 WHERE member_id = ?')
			.bind(member.member_id)
			.run();
		expect((await call(`/login/link?token=${second.token}`)).status).toBe(400);
	});

	it('rejects links after the Discord account changes or the member is deleted', async () => {
		const member = await insertMember({ discord_user_id: memberDiscordID });
		const changed = await generate(member.member_id);
		await env.DB.prepare('UPDATE members SET discord_user_id = ? WHERE member_id = ?')
			.bind('555555555555555555', member.member_id)
			.run();
		quiet();
		expect((await call(`/login/link?token=${changed.token}`)).status).toBe(400);

		const deleted = await insertMember({ discord_user_id: '666666666666666666' });
		const link = await generate(deleted.member_id);
		await env.DB.prepare('DELETE FROM members WHERE member_id = ?').bind(deleted.member_id).run();
		expect(
			await count(`SELECT COUNT(*) AS n FROM member_login_links WHERE member_id = '${deleted.member_id}'`),
		).toBe(0);
		expect((await call(`/login/link?token=${link.token}`)).status).toBe(400);
	});

	it('requires an admin, a linked Discord account, and a same-origin form', async () => {
		const member = await insertMember();
		quiet();
		expect((await call(`/admin/members/${member.member_id}/login-link`, post({}))).status).toBe(401);
		expect(
			(await call(`/admin/members/${member.member_id}/login-link`, post({}, { Cookie: await session(adminID) })))
				.status,
		).toBe(403);
		expect(
			(
				await call(
					`/admin/members/${member.member_id}/login-link`,
					post({}, { Cookie: cookie, Origin: 'https://evil.example' }),
				)
			).status,
		).toBe(403);
		expect(
			await (await call(`/admin/members/${member.member_id}`, { headers: { Cookie: cookie } })).text(),
		).not.toContain('Generate login link');
		expect((await call(`/admin/members/${member.member_id}/login-link`, post({}, { Cookie: cookie }))).status).toBe(
			400,
		);
		expect(await count('SELECT COUNT(*) AS n FROM member_login_links')).toBe(0);
	});
});

import { describe, expect, it } from 'vitest';
// biome-ignore lint/correctness/noUnusedImports: The custom JSX renderer requires h and Fragment, including in tests.
import { h, Fragment, render } from '../src/html.ts';
import { page } from '../src/page.tsx';

describe('HTML rendering', () => {
	it('escapes text and attribute values without escaping nested markup', () => {
		const value = `"><script>alert('x')</script>&`;
		const escaped = '&quot;&gt;&lt;script&gt;alert(&#39;x&#39;)&lt;/script&gt;&amp;';
		expect(
			render(
				<div title={value}>
					{value}
					<span>{value}</span>
				</div>,
			),
		).toBe(`<div title="${escaped}">${escaped}<span>${escaped}</span></div>`);
		expect(render(<p>Fish &amp; Chips</p>)).toBe('<p>Fish &amp; Chips</p>');
	});

	it('renders fragments, nested arrays, and zero while omitting empty and boolean children', () => {
		expect(
			render(
				<>
					{null}
					{undefined}
					{false}
					{true}
					{0}
					{['a', [<span>b</span>, false]]}
				</>,
			),
		).toBe('0a<span>b</span>');
	});

	it('renders boolean attributes and omits empty optional ones', () => {
		expect(
			render(
				<label class="field" for="name">
					<input
						id="name"
						checked
						disabled={false}
						readonly
						value=""
						maxlength={0}
						title={null}
						aria-describedby={undefined}
					/>
				</label>,
			),
		).toBe('<label class="field" for="name"><input id="name" checked readonly value="" maxlength="0"></label>');
		expect(
			render(
				<select name="s">
					<option value="a" selected>
						A
					</option>
					<option value="b" selected={false}>
						B
					</option>
				</select>,
			),
		).toBe('<select name="s"><option value="a" selected>A</option><option value="b">B</option></select>');
	});

	it('keeps boolean ARIA and data values as strings', () => {
		expect(render(<button type="button" aria-expanded={false} data-enabled={true} data-hidden={false} />)).toBe(
			'<button type="button" aria-expanded="false" data-enabled="true" data-hidden="false"></button>',
		);
	});

	it('omits closing tags only for void elements', () => {
		expect(
			render(
				<>
					<meta charset="utf-8" />
					<img src="/icon.svg" alt="" />
					<input />
					<form method="post" action="/" />
					<script src="/admin.js" defer />
				</>,
			),
		).toBe(
			'<meta charset="utf-8"><img src="/icon.svg" alt=""><input><form method="post" action="/"></form><script src="/admin.js" defer></script>',
		);
	});
});

describe('Page layout', () => {
	it('preserves response status and security headers, and escapes titles and plain string bodies', async () => {
		const response = page('<Maker & Co>', '<p>Not markup</p>', { status: 409 });
		expect(response.status).toBe(409);
		expect(response.headers.get('Content-Type')).toBe('text/html; charset=utf-8');
		expect(response.headers.get('Cache-Control')).toBe('no-store');
		expect(response.headers.get('Referrer-Policy')).toBe('same-origin');
		expect(response.headers.get('X-Content-Type-Options')).toBe('nosniff');
		expect(response.headers.get('Content-Security-Policy')).toBe(
			"default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
		);
		const html = await response.text();
		expect(html).toMatch(/^<!doctype html><html lang="en">/);
		expect(html).toContain('<title>&lt;Maker &amp; Co&gt; | TheLab</title>');
		expect(html).toContain(
			'<section class="card membership-message"><h1>&lt;Maker &amp; Co&gt;</h1>&lt;p&gt;Not markup&lt;/p&gt;</section>',
		);
		expect(html).not.toContain('/admin.js');
		expect(html).not.toContain('admin-header');
	});

	it('renders the admin layout and nested JSX body', async () => {
		const html = await page('Members', <p>{'<Maker>'}</p>, { admin: true }).text();
		expect(html).toContain('<script src="/admin.js" defer></script>');
		expect(html).toContain(
			'<body class="membership-page admin-page"><a class="skip-link" href="#main">Skip to content</a><main id="main" class="container membership-main admin-main">',
		);
		expect(html).toContain(
			'<nav aria-label="Admin navigation"><a href="/admin" aria-current="page">Members</a><a href="/admin/metrics">Metrics</a><a href="/admin/events">Logs</a><a href="/events/new">Add event</a><a href="http://edge.thelab.ms/">Edge proxy</a></nav>',
		);
		expect(html).toContain('<form method="post" action="/logout">');
		expect(html).toContain('<h1>Members</h1><p>&lt;Maker&gt;</p>');
	});

	it('marks logs as the current admin destination without marking members', async () => {
		const html = await page('Member activity', <p>History</p>, { admin: true, adminSection: 'logs' }).text();
		expect(html).toContain('<a href="/admin">Members</a>');
		expect(html).toContain('<a href="/admin/events" aria-current="page">Logs</a>');

		const metrics = await page('Metrics', <p>Trends</p>, { admin: true, adminSection: 'metrics' }).text();
		expect(metrics).toContain('<a href="/admin">Members</a>');
		expect(metrics).toContain('<a href="/admin/metrics" aria-current="page">Metrics</a>');
	});
});

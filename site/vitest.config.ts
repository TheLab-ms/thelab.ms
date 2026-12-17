import { cloudflareTest, readD1Migrations } from '@cloudflare/vitest-pool-workers';
import { defineConfig } from 'vitest/config';

export default defineConfig(async () => ({
	oxc: { jsx: { runtime: 'classic' as const, pragma: 'h', pragmaFrag: 'Fragment', development: false } },
	plugins: [
		cloudflareTest({
			wrangler: { configPath: './wrangler.jsonc' },
			miniflare: {
				// The test pool's bundled runtime trails Wrangler's; keep this within its supported range.
				compatibilityDate: '2026-08-15',
				bindings: {
					SITE_URL: 'https://thelab.example',
					// Development sign-in is opted into per test.
					DEV_AUTH: '',
					// Edge tests supply their own URL and signing key; other tests stay offline.
					EDGE_URL: '',
					EDGE_LAN_URL: '',
					AUTH_SECRET: 'test-only-auth-secret-at-least-32-bytes',
					ATTESTATION_SECRET: 'test-only-attestation-secret-32-bytes',
					DISCORD_CLIENT_ID: 'test-client',
					DISCORD_CLIENT_SECRET: 'test-secret',
					DISCORD_BOT_TOKEN: 'test-bot',
					DISCORD_GUILD_ID: '111111111111111111',
					DISCORD_ROLE_ID: '222222222222222222',
					DISCORD_ADMIN_ROLE_ID: '444444444444444444',
					STRIPE_SECRET_KEY: 'sk_test_fake',
					STRIPE_WEBHOOK_SECRET: 'whsec_fake',
					TURNSTILE_SECRET_KEY: 'test-turnstile-secret',
					TEST_MIGRATIONS: await readD1Migrations('./migrations'),
				},
			},
		}),
	],
	test: { include: ['test/*.test.{ts,tsx}'], fileParallelism: false },
}));

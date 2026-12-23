// Admin metrics: door visits and paying membership over the recent past.
import { Temporal } from '@js-temporal/polyfill';
import { Fragment, h } from './html.ts';
import { grantsMembership, isRecord, memberName, memberPath, now, type Member, type MemberEvent } from './lib.ts';
import { page } from './page.tsx';
import { devAuth } from './dev.tsx';
import { EVENT_ZONE } from './recurrence.ts';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const VISITOR_SQL = `SELECT COUNT(DISTINCT member_id) AS total FROM member_events
  WHERE event_type = 'FobSwipe' AND created >= ? AND created < ?
    AND member_id IS NOT NULL AND json_extract(details, '$.allowed') = 1`;

interface Bucket {
	start: number;
	end: number;
	label: string;
	fullLabel: string;
}

interface Point {
	label: string;
	fullLabel: string;
	value: number;
}

const epochSeconds = (zoned: Temporal.ZonedDateTime) => Math.floor(zoned.toInstant().epochMilliseconds / 1000);

function dayBuckets(at: number) {
	const today = Temporal.Instant.fromEpochMilliseconds(at * 1000)
		.toZonedDateTimeISO(EVENT_ZONE)
		.startOfDay();
	const buckets: Bucket[] = [];
	for (let offset = 29; offset >= 0; offset--) {
		const start = today.subtract({ days: offset });
		const end = start.add({ days: 1 });
		const date = start.toPlainDate();
		buckets.push({
			start: epochSeconds(start),
			end: epochSeconds(end),
			label: `${MONTHS[date.month - 1]} ${date.day}`,
			fullLabel: date.toString(),
		});
	}
	return buckets;
}

function monthBuckets(at: number) {
	const thisMonth = Temporal.Instant.fromEpochMilliseconds(at * 1000)
		.toZonedDateTimeISO(EVENT_ZONE)
		.with({ day: 1 })
		.startOfDay();
	const buckets: Bucket[] = [];
	for (let offset = 11; offset >= 0; offset--) {
		const start = thisMonth.subtract({ months: offset });
		const end = start.add({ months: 1 });
		const date = start.toPlainDate();
		buckets.push({
			start: epochSeconds(start),
			end: epochSeconds(end),
			label: `${MONTHS[date.month - 1]} ${date.year}`,
			fullLabel: `${date.year}-${String(date.month).padStart(2, '0')}`,
		});
	}
	return buckets;
}

const localDateTime = (seconds: number) =>
	Temporal.Instant.fromEpochMilliseconds(seconds * 1000)
		.toZonedDateTimeISO(EVENT_ZONE)
		.toPlainDateTime()
		.toString({ smallestUnit: 'minute' })
		.replace('T', ' ');

type StateField = 'non_billable' | 'legacy_billing' | 'stripe_subscription_state';
type PayState = Pick<Member, 'non_billable' | 'legacy_billing' | 'stripe_subscription_state'>;
type MembershipEvent = Pick<MemberEvent, 'id' | 'created' | 'member_id' | 'event_type' | 'details'>;
type JoinedRow = Partial<
	Pick<Member, 'discord_username' | 'billing_name' | 'name_override' | 'email' | 'waiver_name'>
> & {
	created: number;
	member_id: string | null;
};

interface Change {
	id: number;
	created: number;
	member_id: string;
	event_type: string;
	field: StateField;
	from: string | number | null;
	to: string | number | null;
}

// Active paying means a real billing relationship, including legacy billing.
const pays = (state: PayState) =>
	state.non_billable === 0 && (state.legacy_billing === 1 || grantsMembership(state.stripe_subscription_state));

function readChange(event: MembershipEvent): Change | null {
	const field: StateField | null =
		event.event_type === 'SubscriptionStatusChanged'
			? 'stripe_subscription_state'
			: event.event_type === 'NonBillableChanged'
				? 'non_billable'
				: event.event_type === 'LegacyBillingChanged'
					? 'legacy_billing'
					: null;
	if (!field || !event.member_id) return null;
	let value: unknown;
	try {
		value = JSON.parse(event.details);
	} catch {
		return null;
	}
	if (!isRecord(value)) return null;
	const { from, to } = value;
	if (field === 'stripe_subscription_state') {
		if ((from !== null && typeof from !== 'string') || (to !== null && typeof to !== 'string')) return null;
		return {
			id: event.id,
			created: event.created,
			member_id: event.member_id,
			event_type: event.event_type,
			field,
			from,
			to,
		};
	}
	if ((from !== 0 && from !== 1) || (to !== 0 && to !== 1)) return null;
	return {
		id: event.id,
		created: event.created,
		member_id: event.member_id,
		event_type: event.event_type,
		field,
		from,
		to,
	};
}

const fieldValue = (state: PayState, field: StateField): string | number | null => state[field];

function setField(state: PayState, field: StateField, value: string | number | null) {
	if (field === 'stripe_subscription_state') {
		state.stripe_subscription_state = typeof value === 'string' ? value : null;
	} else if (value === 0 || value === 1) {
		if (field === 'non_billable') state.non_billable = value;
		else state.legacy_billing = value;
	}
}

const statusLabel = (value: string | null) =>
	value ? value.charAt(0).toUpperCase() + value.slice(1).replaceAll('_', ' ') : 'None';

function dropReason(change: Change) {
	if (change.field === 'stripe_subscription_state') {
		return `Subscription ${statusLabel(typeof change.from === 'string' ? change.from : null)} → ${statusLabel(typeof change.to === 'string' ? change.to : null)}`;
	}
	if (change.field === 'legacy_billing') return change.to === 1 ? 'Legacy billing enabled' : 'Legacy billing removed';
	return change.to === 1 ? 'Marked non-billable' : 'Non-billable removed';
}

interface Entry {
	created: number;
	kind: 'Joined' | 'Dropped';
	member_id: string | null;
	member: string;
	details: string;
}

function niceMax(points: readonly Point[]) {
	return Math.max(2, Math.ceil(Math.max(0, ...points.map(point => point.value)) / 2) * 2);
}

const chartGeometry = { width: 640, height: 180, left: 32, right: 8, top: 12, bottom: 26 } as const;

function chartGrid(points: readonly Point[]) {
	const max = niceMax(points);
	const { width, left, right, top, height, bottom } = chartGeometry;
	const baseline = top + (height - top - bottom);
	return (
		<>
			{[1, 0.5, 0].map(ratio => {
				const y = baseline - (height - top - bottom) * ratio;
				return (
					<>
						<line class="admin-chart-grid" x1={left} y1={y} x2={width - right} y2={y} />
						<text class="admin-chart-axis" x={left - 6} y={y + 3} text-anchor="end">
							{max * ratio}
						</text>
					</>
				);
			})}
		</>
	);
}

function chartLabels(points: readonly Point[]) {
	const { width, left, right, height } = chartGeometry;
	const step = Math.max(1, Math.ceil(points.length / 5));
	const slot = (width - left - right) / Math.max(1, points.length);
	return points.map((point, index) =>
		index % step === 0 || index === points.length - 1 ? (
			<text class="admin-chart-axis" x={left + slot * (index + 0.5)} y={height - 6} text-anchor="middle">
				{point.label}
			</text>
		) : null,
	);
}

function barChart(points: readonly Point[], label: string) {
	const { width, height, left, right, top, bottom } = chartGeometry;
	const max = niceMax(points);
	const plotWidth = width - left - right;
	const plotHeight = height - top - bottom;
	const baseline = top + plotHeight;
	const slot = plotWidth / Math.max(1, points.length);
	const barWidth = Math.max(2, slot * 0.68);
	return (
		<svg viewBox={`0 0 ${width} ${height}`} class="admin-chart" role="img" aria-label={label}>
			{chartGrid(points)}
			{points.map((point, index) => {
				const barHeight = point.value === 0 ? 0 : Math.max(1, (point.value / max) * plotHeight);
				return (
					<rect
						class="admin-chart-bar"
						x={left + slot * index + (slot - barWidth) / 2}
						y={baseline - barHeight}
						width={barWidth}
						height={barHeight}
						rx={1}
					>
						<title>{`${point.fullLabel}: ${point.value}`}</title>
					</rect>
				);
			})}
			{chartLabels(points)}
		</svg>
	);
}

function lineChart(points: readonly Point[], label: string) {
	const { width, height, left, right, top, bottom } = chartGeometry;
	const max = niceMax(points);
	const plotWidth = width - left - right;
	const plotHeight = height - top - bottom;
	const baseline = top + plotHeight;
	const x = (index: number) =>
		left + (points.length <= 1 ? plotWidth / 2 : (plotWidth * index) / (points.length - 1));
	const y = (value: number) => baseline - (value / max) * plotHeight;
	return (
		<svg viewBox={`0 0 ${width} ${height}`} class="admin-chart" role="img" aria-label={label}>
			{chartGrid(points)}
			<polyline
				class="admin-chart-line"
				points={points.map((point, index) => `${x(index)},${y(point.value)}`).join(' ')}
			/>
			{points.map((point, index) => (
				<circle class="admin-chart-point" cx={x(index)} cy={y(point.value)} r={2.5}>
					<title>{`${point.fullLabel}: ${point.value}`}</title>
				</circle>
			))}
			{chartLabels(points)}
		</svg>
	);
}

function dataTable(label: string, valueTitle: string, points: readonly Point[]) {
	return (
		<details class="admin-metrics-data">
			<summary>Show exact numbers</summary>
			<section class="admin-table admin-metrics-data-table" aria-label={label} tabindex="0">
				<table>
					<thead>
						<tr>
							<th scope="col">Date</th>
							<th scope="col">{valueTitle}</th>
						</tr>
					</thead>
					<tbody>
						{points.toReversed().map(point => (
							<tr>
								<th scope="row">{point.fullLabel}</th>
								<td>{point.value}</td>
							</tr>
						))}
					</tbody>
				</table>
			</section>
		</details>
	);
}

function metricCard(label: string, value: string | number, hint: string) {
	return (
		<div class="admin-metric-card">
			<span class="admin-metric-label">{label}</span>
			<strong class="admin-metric-value">{value}</strong>
			<small>{hint}</small>
		</div>
	);
}

export async function metricsPage(env: Env) {
	const at = now();
	const days = dayBuckets(at);
	const months = monthBuckets(at);
	const dayEnd = days.at(-1)?.end ?? at;
	const visitorStatements = [...days, ...months].map(bucket =>
		env.DB.prepare(VISITOR_SQL).bind(bucket.start, bucket.end),
	);
	const results = await env.DB.batch([
		...visitorStatements,
		env.DB.prepare('SELECT * FROM members'),
		env.DB.prepare(`SELECT id, created, member_id, event_type, details FROM member_events
      WHERE created >= ? AND created < ?
        AND event_type IN ('SubscriptionStatusChanged', 'NonBillableChanged', 'LegacyBillingChanged')
      ORDER BY created, id`).bind(days[0]?.start ?? at, dayEnd),
		env.DB.prepare(`SELECT e.created, e.member_id, m.discord_username, m.billing_name, m.name_override, m.email, m.waiver_name
      FROM member_events e LEFT JOIN members m ON m.member_id = e.member_id
      WHERE e.event_type = 'MemberRegistered' AND e.created >= ? AND e.created < ?
      ORDER BY e.created DESC, e.id DESC`).bind(days[0]?.start ?? at, dayEnd),
	]);
	const countAt = (index: number) => {
		const row = results[index]?.results[0] as { total?: unknown } | undefined;
		return Number(row?.total) || 0;
	};
	const dailyPoints: Point[] = days.map((bucket, index) => ({
		label: bucket.label,
		fullLabel: bucket.fullLabel,
		value: countAt(index),
	}));
	const monthlyPoints: Point[] = months.map((bucket, index) => ({
		label: bucket.label,
		fullLabel: bucket.fullLabel,
		value: countAt(days.length + index),
	}));
	const members = (results[days.length + months.length]?.results ?? []) as Member[];
	const events = (results[days.length + months.length + 1]?.results ?? []) as MembershipEvent[];
	const joined = (results[days.length + months.length + 2]?.results ?? []) as JoinedRow[];

	const states = new Map<string, PayState>();
	for (const member of members) {
		states.set(member.member_id, {
			non_billable: member.non_billable,
			legacy_billing: member.legacy_billing,
			stripe_subscription_state: member.stripe_subscription_state,
		});
	}
	const changes = events
		.map(readChange)
		.filter((change): change is Change => change !== null && states.has(change.member_id));
	// Undo recorded changes to get each current member's state before the window.
	for (let index = changes.length - 1; index >= 0; index--) {
		const change = changes[index];
		if (!change) continue;
		const state = states.get(change.member_id);
		if (!state) continue;
		if (fieldValue(state, change.field) === change.to) setField(state, change.field, change.from);
	}
	const dropped: Change[] = [];
	let changeIndex = 0;
	const activePoints: Point[] = [];
	for (const day of days) {
		while (changeIndex < changes.length && (changes[changeIndex]?.created ?? Infinity) < day.end) {
			const change = changes[changeIndex];
			changeIndex++;
			if (!change) continue;
			const state = states.get(change.member_id);
			if (!state) continue;
			const wasPaying = pays(state);
			setField(state, change.field, change.to);
			if (wasPaying && !pays(state)) dropped.push(change);
		}
		let active = 0;
		for (const member of members) {
			const state = states.get(member.member_id);
			if (member.created < day.end && state && pays(state)) active++;
		}
		activePoints.push({ label: day.label, fullLabel: day.fullLabel, value: active });
	}

	const entries: Entry[] = [
		...joined.map(row => ({
			created: row.created,
			kind: 'Joined' as const,
			member_id: row.member_id,
			member: row.member_id ? memberName(row) : 'Deleted member',
			details: 'Membership registered.',
		})),
		...dropped.flatMap(change => {
			const member = members.find(candidate => candidate.member_id === change.member_id);
			return member
				? [
						{
							created: change.created,
							kind: 'Dropped' as const,
							member_id: change.member_id,
							member: memberName(member),
							details: dropReason(change),
						},
					]
				: [];
		}),
	].toSorted((a, b) => b.created - a.created);
	const joinedCount = entries.filter(entry => entry.kind === 'Joined').length;
	const droppedCount = entries.length - joinedCount;
	const todayVisitors = dailyPoints.at(-1)?.value ?? 0;
	const monthVisitors = monthlyPoints.at(-1)?.value ?? 0;
	const activeCount = activePoints.at(-1)?.value ?? 0;

	return page(
		'Metrics',
		<>
			<p class="admin-help">
				Door visits and paying membership. Days and months use Central time (America/Chicago).
			</p>
			<div class="admin-metrics-cards">
				{metricCard('Visitors today', todayVisitors, dailyPoints.at(-1)?.label ?? 'No visits yet')}
				{metricCard('Visitors this month', monthVisitors, monthlyPoints.at(-1)?.label ?? 'No visits yet')}
				{metricCard(
					'Active paying members',
					activeCount,
					'Not non-billable; Stripe active/trialing or legacy billing',
				)}
				{metricCard('Joined / dropped', `${joinedCount} / ${droppedCount}`, 'Last 30 days')}
			</div>
			<section class="admin-section" aria-labelledby="daily-visitors">
				<h2 id="daily-visitors">Unique visitors per day</h2>
				<p class="admin-help">Distinct members with an allowed fob swipe · last 30 days</p>
				{barChart(dailyPoints, 'Unique visitors per day for the last 30 days')}
				{dataTable('Daily unique visitors', 'Visitors', dailyPoints)}
			</section>
			<section class="admin-section" aria-labelledby="monthly-visitors">
				<h2 id="monthly-visitors">Unique visitors per month</h2>
				<p class="admin-help">Distinct members with an allowed fob swipe · last 12 months</p>
				{barChart(monthlyPoints, 'Unique visitors per month for the last 12 months')}
				{dataTable('Monthly unique visitors', 'Visitors', monthlyPoints)}
			</section>
			<section class="admin-section" aria-labelledby="active-paying">
				<h2 id="active-paying">Active paying members</h2>
				<p class="admin-help">Last 30 days · includes legacy billing and excludes non-billable members</p>
				{lineChart(activePoints, 'Active paying members over the last 30 days')}
				{dataTable('Active paying members', 'Active paying members', activePoints)}
			</section>
			<section class="admin-section" aria-labelledby="joined-dropped">
				<h2 id="joined-dropped">Joined and dropped members</h2>
				<p class="admin-help">Last 30 days · times shown in Central time</p>
				<section class="admin-table" aria-label="Joined and dropped members" tabindex="0">
					<table>
						<thead>
							<tr>
								<th scope="col">Date</th>
								<th scope="col">Type</th>
								<th scope="col">Member</th>
								<th scope="col">Details</th>
							</tr>
						</thead>
						<tbody>
							{entries.length ? (
								entries.map(entry => (
									<tr>
										<td>{localDateTime(entry.created)}</td>
										<td>
											<span
												class={`admin-status ${entry.kind === 'Joined' ? 'admin-status--active' : 'admin-status--alert'}`}
											>
												{entry.kind}
											</span>
										</td>
										<td>
											{entry.member_id ? (
												<a href={memberPath({ member_id: entry.member_id })}>{entry.member}</a>
											) : (
												entry.member
											)}
										</td>
										<td>{entry.details}</td>
									</tr>
								))
							) : (
								<tr>
									<td colspan="4" class="admin-empty">
										No members joined or dropped in the last 30 days.
									</td>
								</tr>
							)}
						</tbody>
					</table>
				</section>
			</section>
		</>,
		{ admin: true, adminSection: 'metrics', dev: devAuth(env) },
	);
}

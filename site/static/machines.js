// Member sessions stay on the Worker. Short-lived member tokens authorize direct
// edge fetches and print cancellation; neither tokens nor image bytes pass through image URLs.
/** @typedef {{ edge: string, token: string, expires: number, renew: number }} Access */
/** @typedef {{ controller: AbortController, timeout?: ReturnType<typeof setTimeout> }} Operation */
/** @typedef {{ Name: string, Status: string, Remaining: string, Updated: string, Image: string, Unavailable: boolean }} Card */
/** @typedef {{ id: number, printer: string, file: string, status: string, preheat: string, stop_reason: string, cancelled_by_id: string, cancelled_by_discord: string, started_at: string, ended_at: string | null }} Job */

const statusLine = /** @type {HTMLElement} */ (document.getElementById('refresh-status'));
const printers = /** @type {HTMLElement} */ (document.getElementById('printers'));
const jobs = /** @type {HTMLElement} */ (document.getElementById('print-jobs'));
const cancelDialog = /** @type {HTMLDialogElement} */ (document.getElementById('cancel-dialog'));
const cancelForm = /** @type {HTMLFormElement} */ (document.getElementById('cancel-form'));
const cancelDetail = /** @type {HTMLElement} */ (document.getElementById('cancel-detail'));
const cancelReason = /** @type {HTMLTextAreaElement} */ (document.getElementById('cancel-reason'));
const cancelError = /** @type {HTMLElement} */ (document.getElementById('cancel-error'));
const cancelDismiss = /** @type {HTMLButtonElement} */ (document.getElementById('cancel-dismiss'));
const cancelSubmit = /** @type {HTMLButtonElement} */ (document.getElementById('cancel-submit'));
let stopped = false,
	suspended = false,
	cancelling = false;
/** @type {Job | undefined} */
let cancelJob;
/** @type {Operation | undefined} */
let current;
/** @type {ReturnType<typeof setInterval> | undefined} */
let interval;
/** @type {ReturnType<typeof setTimeout> | undefined} */
let expiryTimer;
/** @type {Access | undefined} */
let access;
/** @type {Set<string>} */
const blobs = new Set();

function clearImages() {
	for (const image of printers.querySelectorAll('img')) {
		image.hidden = true;
		image.removeAttribute('src');
	}
	for (const url of blobs) URL.revokeObjectURL(url);
	blobs.clear();
}

function denyAccess() {
	stopped = true;
	access = undefined;
	if (cancelDialog.open) closeCancel();
	pause();
	statusLine.textContent = 'Printer access ended. Sign in again or check your membership eligibility.';
	/** @type {HTMLElement} */ (document.getElementById('access-help')).hidden = false;
}

function clearDashboard() {
	clearImages();
	printers.replaceChildren();
	jobs.replaceChildren();
}

function cancelRefresh() {
	current?.controller.abort();
	clearTimeout(current?.timeout);
	current = undefined;
}

function pause() {
	clearInterval(interval);
	interval = undefined;
	clearTimeout(expiryTimer);
	cancelRefresh();
	clearDashboard();
}

function expire() {
	access = undefined;
	cancelRefresh();
	clearDashboard();
	statusLine.textContent = 'Checking printer access…';
	refresh();
}

function resume() {
	if (document.hidden || suspended || stopped) return;
	if (interval === undefined) interval = setInterval(refresh, 5000);
	clearTimeout(expiryTimer);
	if (access && Date.now() >= access.expires) access = undefined;
	if (access) expiryTimer = setTimeout(expire, access.expires - Date.now());
	refresh();
}

/** @param {string} message */
function setCancelError(message) {
	cancelError.textContent = message;
	cancelError.hidden = !message;
}

function closeCancel() {
	cancelJob = undefined;
	setCancelError('');
	if (cancelDialog.open) cancelDialog.close();
	else cancelDialog.open = false;
}

/** @param {Job} job */
function openCancel(job) {
	if (stopped || suspended || cancelling) return;
	cancelJob = job;
	cancelDetail.textContent = `Cancel ${job.file || 'this print'} on ${job.printer}?`;
	cancelReason.value = '';
	setCancelError('');
	if (typeof cancelDialog.showModal === 'function') cancelDialog.showModal();
	else cancelDialog.open = true;
	cancelReason.focus();
}

async function fetchAccess() {
	const started = Date.now();
	const response = await fetch('/machines/data', {
		credentials: 'same-origin',
		cache: 'no-store',
		redirect: 'error',
	});
	if ([401, 403].includes(response.status)) return undefined;
	if (!response.ok) throw new Error('Access check unavailable');
	return credentials(await response.json(), started);
}

/**
 * @param {Access} creds
 * @param {Job} job
 * @param {string} reason
 */
async function sendCancel(creds, job, reason) {
	const controller = new AbortController();
	const timeout = setTimeout(() => controller.abort(), 10000);
	try {
		return await fetch(new URL(`/api/print-jobs/${job.id}/cancel`, creds.edge), {
			method: 'POST',
			headers: { Authorization: `Bearer ${creds.token}`, 'Content-Type': 'application/json' },
			body: JSON.stringify({ reason }),
			credentials: 'omit',
			mode: 'cors',
			cache: 'no-store',
			redirect: 'error',
			signal: controller.signal,
		});
	} finally {
		clearTimeout(timeout);
	}
}

/** @param {Response} response */
function cancelFailure(response) {
	switch (response.status) {
		case 400:
			return 'Enter a reason between 1 and 500 characters.';
		case 404:
			return 'This print job no longer exists.';
		case 409:
			return 'This print is already stopping or has ended.';
		default:
			return 'Could not cancel this print. Please try again.';
	}
}

/** @param {Event} event */
async function submitCancel(event) {
	event.preventDefault();
	if (cancelling || !cancelJob) return;
	const job = cancelJob;
	const reason = cancelReason.value.trim();
	if (!reason) {
		setCancelError('Enter a reason for canceling this print.');
		cancelReason.focus();
		return;
	}
	if (Array.from(reason).length > 500) {
		setCancelError('Keep the reason to 500 characters or fewer.');
		cancelReason.focus();
		return;
	}
	cancelling = true;
	cancelSubmit.disabled = true;
	cancelDismiss.disabled = true;
	cancelSubmit.textContent = 'Canceling…';
	setCancelError('');
	try {
		let creds = access && Date.now() < access.renew ? access : await fetchAccess();
		if (!creds) {
			closeCancel();
			denyAccess();
			return;
		}
		let response = await sendCancel(creds, job, reason);
		if (response.status === 401) {
			creds = await fetchAccess();
			if (!creds) {
				closeCancel();
				denyAccess();
				return;
			}
			response = await sendCancel(creds, job, reason);
		}
		if ([401, 403].includes(response.status)) {
			closeCancel();
			denyAccess();
			return;
		}
		if (!response.ok) {
			setCancelError(cancelFailure(response));
			return;
		}
		closeCancel();
		statusLine.textContent = `Cancellation requested for ${job.file || 'the print'} on ${job.printer}.`;
	} catch {
		setCancelError('Cancellation unavailable. Please try again.');
	} finally {
		cancelling = false;
		cancelSubmit.disabled = false;
		cancelDismiss.disabled = false;
		cancelSubmit.textContent = 'Cancel print';
	}
}

/**
 * @param {unknown} data
 * @param {number} started
 * @returns {Access}
 */
function credentials(data, started) {
	if (
		typeof data !== 'object' ||
		data === null ||
		!('token' in data) ||
		!('edge' in data) ||
		typeof data.token !== 'string' ||
		data.token.length > 4096 ||
		typeof data.edge !== 'string' ||
		new URL(data.edge).protocol !== 'https:' ||
		new URL(data.edge).origin !== data.edge
	)
		throw new Error('Invalid credentials');
	// The edge verifies the signature. Decode only to bound local reuse/display.
	/** @type {Partial<Record<string, unknown>>} */
	const claims = JSON.parse(atob((data.token.split('.')[1] ?? '').replaceAll('-', '+').replaceAll('_', '/')));
	if (
		claims.scope !== 'printers:read' ||
		claims.aud !== data.edge ||
		typeof claims.iat !== 'number' ||
		!Number.isInteger(claims.iat) ||
		typeof claims.exp !== 'number' ||
		!Number.isInteger(claims.exp) ||
		claims.exp <= claims.iat ||
		claims.exp - claims.iat > 60
	)
		throw new Error('Invalid token lifetime');
	const expires = Math.min(claims.exp * 1000, started + 60000);
	if (expires <= Date.now()) throw new Error('Expired credentials');
	return { edge: data.edge, token: data.token, expires, renew: expires - 15000 };
}

/**
 * @param {unknown} card
 * @returns {card is Card}
 */
function isCard(card) {
	if (typeof card !== 'object' || card === null) return false;
	const fields = /** @type {Partial<Record<string, unknown>>} */ (card);
	return (
		['Name', 'Status', 'Remaining', 'Updated', 'Image'].every(key => typeof fields[key] === 'string') &&
		typeof fields.Unavailable === 'boolean'
	);
}

/**
 * @param {unknown} cards
 * @param {string} edge
 */
function validateCards(cards, edge) {
	if (
		!Array.isArray(cards) ||
		cards.length > 32 ||
		!cards.every(isCard) ||
		cards.some(
			card =>
				!/^\/machines\/images\/[^/?#\\\s]+\.jpg$/.test(card.Image) ||
				new URL(card.Image, edge).origin !== edge ||
				new URL(card.Image, edge).pathname !== card.Image,
		) ||
		new Set(cards.map(card => card.Image)).size !== cards.length
	)
		throw new Error('Invalid printer status');
	return cards;
}

/**
 * @param {unknown} job
 * @returns {job is Job}
 */
function isJob(job) {
	if (typeof job !== 'object' || job === null) return false;
	const fields = /** @type {Partial<Record<string, unknown>>} */ (job);
	return (
		typeof fields.id === 'number' &&
		Number.isInteger(fields.id) &&
		typeof fields.printer === 'string' &&
		typeof fields.file === 'string' &&
		typeof fields.status === 'string' &&
		['printing', 'completed', 'failed', 'stopped', 'interrupted'].includes(fields.status) &&
		typeof fields.preheat === 'string' &&
		typeof fields.stop_reason === 'string' &&
		typeof fields.cancelled_by_id === 'string' &&
		typeof fields.cancelled_by_discord === 'string' &&
		typeof fields.started_at === 'string' &&
		!Number.isNaN(Date.parse(fields.started_at)) &&
		(fields.ended_at === null ||
			(typeof fields.ended_at === 'string' && !Number.isNaN(Date.parse(fields.ended_at))))
	);
}

/**
 * @param {unknown} value
 * @returns {Job[]}
 */
function validateJobs(value) {
	if (!Array.isArray(value) || value.length > 50 || !value.every(isJob)) throw new Error('Invalid print jobs');
	return value;
}

/** @param {string | null} value */
function formatTime(value) {
	return value === null ? '—' : new Date(value).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
}

/** @param {Job[]} recent */
function renderJobs(recent) {
	jobs.replaceChildren();
	if (!recent.length) {
		jobs.append(element('p', 'No print jobs recorded yet.', 'jobs-empty'));
		return;
	}
	const table = element('table', undefined, 'jobs-table');
	const head = element('thead');
	const headRow = element('tr');
	for (const label of ['Printer', 'Status', 'File', 'Started', 'Ended', 'Cancelled by', 'Note', 'Actions']) {
		headRow.append(element('th', label));
	}
	head.append(headRow);
	const body = element('tbody');
	/** @type {Record<string, string>} */
	const labels = {
		printing: 'Printing',
		completed: 'Completed',
		failed: 'Failed',
		stopped: 'Stopped',
		interrupted: 'Interrupted',
	};
	for (const job of recent) {
		const row = element('tr');
		const actor = job.cancelled_by_discord ? `@${job.cancelled_by_discord}` : job.cancelled_by_id || '—';
		const action = element('td', undefined, 'machines-job-actions');
		if (job.status === 'printing' && job.ended_at === null && !job.stop_reason) {
			const button = element('button', 'Cancel', 'btn btn-outline');
			button.type = 'button';
			button.addEventListener('click', () => openCancel(job));
			action.append(button);
		} else {
			action.textContent = '—';
		}
		row.append(
			element('td', job.printer),
			element('td', labels[job.status]),
			element('td', job.file || '—'),
			element('td', formatTime(job.started_at)),
			element('td', formatTime(job.ended_at)),
			element('td', actor),
			element('td', job.stop_reason || '—'),
			action,
		);
		body.append(row);
	}
	table.append(head, body);
	jobs.append(table);
}

/**
 * @template {keyof HTMLElementTagNameMap} K
 * @param {K} tag
 * @param {string} [text]
 * @param {string} [className]
 * @returns {HTMLElementTagNameMap[K]}
 */
function element(tag, text, className) {
	const node = document.createElement(tag);
	if (text !== undefined) node.textContent = text;
	if (className) node.className = className;
	return node;
}

async function refresh() {
	if (current || stopped || suspended || document.hidden) return;
	/** @type {Operation} */
	const operation = { controller: new AbortController() };
	current = operation;
	const { signal } = operation.controller;
	operation.timeout = setTimeout(() => operation.controller.abort(), 10000);
	const active = () => current === operation && !stopped && !suspended && !document.hidden;
	const usable = () => active() && !signal.aborted && access && Date.now() < access.expires;
	try {
		if (!access || Date.now() >= access.renew) {
			const started = Date.now();
			const response = await fetch('/machines/data', {
				credentials: 'same-origin',
				cache: 'no-store',
				redirect: 'error',
				signal,
			});
			if (!active() || signal.aborted) return;
			if ([401, 403].includes(response.status)) {
				denyAccess();
				return;
			}
			if (!response.ok) throw new Error('Access check unavailable');
			const data = await response.json();
			if (!active() || signal.aborted) return;
			access = credentials(data, started);
			clearTimeout(expiryTimer);
			expiryTimer = setTimeout(expire, access.expires - Date.now());
		}
		if (!usable() || !access) return;
		const { edge, token } = access;
		/** @type {RequestInit} */
		const options = {
			headers: { Authorization: `Bearer ${token}` },
			credentials: 'omit',
			mode: 'cors',
			cache: 'no-store',
			redirect: 'error',
			signal,
		};
		const [printerResponse, jobsResponse] = await Promise.all([
			fetch(new URL('/api/printers', edge), options),
			fetch(new URL('/api/print-jobs', edge), options),
		]);
		if (!usable()) return;
		if ([401, 403].includes(printerResponse.status) || [401, 403].includes(jobsResponse.status)) {
			denyAccess();
			return;
		}
		if (!printerResponse.ok || !jobsResponse.ok) throw new Error('Status unavailable');
		const cards = validateCards(await printerResponse.json(), edge);
		const recentJobs = validateJobs(await jobsResponse.json());
		if (!usable()) return;
		clearDashboard();
		/** @type {{ image: HTMLImageElement, path: string }[]} */
		const images = [];
		for (const card of cards) {
			const article = element('article', undefined, 'card');
			const details = element('div', undefined, 'details');
			const times = element('dl');
			times.append(element('dt', 'Remaining print time'), element('dd', card.Remaining));
			details.append(
				element('h2', card.Name),
				element('p', card.Status, `status${card.Unavailable ? ' unavailable' : ''}`),
				times,
			);
			const camera = element('div', undefined, 'camera');
			const image = element('img');
			image.alt = `Current camera image of ${card.Name}`;
			image.hidden = true;
			image.addEventListener('load', () => {
				if (
					!stopped &&
					!suspended &&
					!document.hidden &&
					!signal.aborted &&
					access &&
					Date.now() < access.expires &&
					blobs.has(image.src)
				)
					image.hidden = false;
			});
			image.addEventListener('error', () => {
				image.hidden = true;
				image.removeAttribute('src');
			});
			camera.append(element('p', 'Camera unavailable — retrying automatically.'), image);
			article.append(details, camera);
			printers.append(article);
			images.push({ image, path: card.Image });
		}
		if (!cards.length) printers.append(element('p', 'No printers are configured yet.'));
		renderJobs(recentJobs);
		statusLine.textContent = '';
		await Promise.all(
			images.map(async ({ image, path }) => {
				try {
					const response = await fetch(new URL(path, edge), options);
					if (!usable()) return;
					if ([401, 403].includes(response.status)) {
						denyAccess();
						return;
					}
					if (!response.ok || response.headers.get('Content-Type') !== 'image/jpeg')
						throw new Error('Camera unavailable');
					const blob = await response.blob();
					if (!usable()) return;
					const url = URL.createObjectURL(blob);
					blobs.add(url);
					image.src = url;
				} catch {
					image.hidden = true;
				}
			}),
		);
	} catch {
		if (active()) {
			clearDashboard();
			statusLine.textContent = 'Connection lost — printer status unavailable. Retrying every 5 seconds.';
		}
	} finally {
		clearTimeout(operation.timeout);
		if (current === operation) current = undefined;
	}
}

cancelForm.addEventListener('submit', submitCancel);
cancelDismiss.addEventListener('click', () => {
	if (!cancelling) closeCancel();
});
cancelDialog.addEventListener('cancel', event => {
	if (cancelling) event.preventDefault();
});
cancelDialog.addEventListener('close', () => {
	cancelJob = undefined;
	setCancelError('');
});

document.addEventListener('visibilitychange', () => {
	if (document.hidden) {
		pause();
		if (!stopped) statusLine.textContent = 'Refresh paused while this page is hidden.';
	} else resume();
});
window.addEventListener('pagehide', () => {
	suspended = true;
	access = undefined;
	if (cancelDialog.open) closeCancel();
	pause();
});
window.addEventListener('pageshow', () => {
	suspended = false;
	resume();
});
resume();

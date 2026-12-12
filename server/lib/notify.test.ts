import type { NotifyEventSchema } from '@ihunt/lib/schemas';

import { DAY } from '@ihunt/lib/formats';
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebPushError } from 'web-push';

import type { SubscriptionSchema } from './schema';

const mocks = vi.hoisted(() => ({
	config: {
		vapidPrivKey: 'private-key',
		vapidPubKey: 'public-key',
		vapidSubject: 'mailto:push@example.com',
	},
	isHuntsDisabled: vi.fn(),
	hunter: { findUniqueOrThrow: vi.fn() },
	notification: { create: vi.fn() },
	user: { findUniqueOrThrow: vi.fn() },
	userVapid: {
		findMany: vi.fn(),
		deleteMany: vi.fn(),
		findUnique: vi.fn(),
		create: vi.fn(),
	},
	setVapidDetails: vi.fn(),
	sendNotification: vi.fn(),
}));

vi.mock('./config', () => ({ config: mocks.config }));
vi.mock('./db', () => ({
	db: {
		hunter: mocks.hunter,
		notification: mocks.notification,
		user: mocks.user,
		userVapid: mocks.userVapid,
	},
}));
vi.mock('./hunt', () => ({ isHuntsDisabled: mocks.isHuntsDisabled }));
vi.mock('./photo', () => ({ mediaRoot: () => 'https://example.com/media' }));
vi.mock('web-push', () => ({
	default: {
		setVapidDetails: mocks.setVapidDetails,
		sendNotification: mocks.sendNotification,
	},
	WebPushError: class WebPushError extends Error {
		constructor(
			message: string,
			public statusCode: number,
		) {
			super(message);
		}
	},
}));

import {
	ee,
	notifyHunter,
	notifyHunters,
	notifyHuntsReload,
	notifyUser,
	saveSubscription,
} from './notify';
import { hunterFactory } from './tests';

const now = new Date('2026-03-15T12:00:00Z');
const event = {
	type: 'hunt-complete',
	title: 'Finished',
	huntId: 10,
} satisfies NotifyEventSchema;
const subscription = {
	endpoint: 'https://push.example.com/subscription',
	expirationTime: null,
	keys: { auth: 'auth', p256dh: 'public' },
} satisfies SubscriptionSchema;

function endpoint(id: string, expirationTime: Date | null = null) {
	return { id, expirationTime, payload: JSON.stringify(subscription) };
}

beforeEach(() => {
	vi.useFakeTimers();
	vi.setSystemTime(now);
	vi.resetAllMocks();
	Object.assign(mocks.config, {
		vapidPrivKey: 'private-key',
		vapidPubKey: 'public-key',
		vapidSubject: 'mailto:push@example.com',
	});
	mocks.isHuntsDisabled.mockReturnValue(false);
	mocks.user.findUniqueOrThrow.mockResolvedValue({ settings: null });
	mocks.userVapid.findMany.mockResolvedValue([]);
	mocks.sendNotification.mockResolvedValue({ statusCode: 201 });
});

afterEach(() => {
	ee.removeAllListeners();
	vi.useRealTimers();
});

describe('live notifications', () => {
	it('broadcasts reloads to async subscribers and forces the reload type', async () => {
		const iterator = ee.toIterable('notify')[Symbol.asyncIterator]();
		const next = iterator.next();
		notifyHuntsReload({ type: 'message', title: 'Refresh' });
		await expect(next).resolves.toEqual({
			value: [null, { type: 'hunt-update', title: 'Refresh' }],
			done: false,
		});
		await iterator.return?.();
	});
});

describe('notifyHunter and notifyHunters', () => {
	it('does nothing when hunts are disabled', async () => {
		mocks.isHuntsDisabled.mockReturnValue(true);
		expect(await notifyHunter({ hunterId: 1, event })).toBe(false);
		expect(mocks.hunter.findUniqueOrThrow).not.toHaveBeenCalled();
		expect(mocks.notification.create).not.toHaveBeenCalled();
	});

	it('stores the event without its type even when the hunter has no user', async () => {
		mocks.hunter.findUniqueOrThrow.mockResolvedValue(
			hunterFactory({ userId: null }),
		);
		expect(await notifyHunter({ hunterId: 1, event })).toBe(false);
		expect(mocks.hunter.findUniqueOrThrow).toHaveBeenCalledWith({
			where: { id: 1 },
		});
		expect(mocks.notification.create).toHaveBeenCalledWith({
			data: {
				hunterId: 1,
				type: 'hunt-complete',
				event: { title: 'Finished', huntId: 10 },
			},
		});
		expect(event).toEqual({
			type: 'hunt-complete',
			title: 'Finished',
			huntId: 10,
		});
		expect(mocks.user.findUniqueOrThrow).not.toHaveBeenCalled();
	});

	it('uses a supplied hunter and records the notification before delivering it', async () => {
		const order: string[] = [];
		mocks.notification.create.mockImplementation(() => {
			order.push('stored');
			return Promise.resolve();
		});
		ee.on('notify', () => order.push('emitted'));
		expect(await notifyHunter({ hunter: hunterFactory(), event })).toBe(
			false,
		);
		expect(order).toEqual(['stored', 'emitted']);
		expect(mocks.hunter.findUniqueOrThrow).not.toHaveBeenCalled();
		expect(mocks.user.findUniqueOrThrow).toHaveBeenCalledWith({
			where: { id: 42 },
		});
	});

	it('propagates persistence errors without delivering a live notification', async () => {
		const error = new Error('write failed');
		const listener = vi.fn();
		ee.on('notify', listener);
		mocks.notification.create.mockRejectedValue(error);
		await expect(
			notifyHunter({ hunter: hunterFactory(), event }),
		).rejects.toBe(error);
		expect(listener).not.toHaveBeenCalled();
	});

	it('starts all hunter deliveries before awaiting their completion', async () => {
		let release: () => void = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		mocks.hunter.findUniqueOrThrow.mockImplementation(
			async ({ where }: { where: { id: number } }) => {
				await gate;
				return hunterFactory({ id: where.id, userId: null });
			},
		);
		const pending = notifyHunters({ hunterIds: [1, 2], event });
		expect(mocks.hunter.findUniqueOrThrow).toHaveBeenCalledTimes(2);
		release();
		await expect(pending).resolves.toEqual([false, false]);
		expect(mocks.notification.create).toHaveBeenCalledTimes(2);
	});

	it('supports hunter objects and an empty recipient list', async () => {
		expect(await notifyHunters({ hunters: [], event })).toEqual([]);
		expect(
			await notifyHunters({
				hunters: [hunterFactory({ userId: null })],
				event,
			}),
		).toEqual([false]);
		expect(mocks.hunter.findUniqueOrThrow).not.toHaveBeenCalled();
	});
});

describe('notifyUser', () => {
	it('emits live before checking disabled push preferences, even with force', async () => {
		const listener = vi.fn();
		ee.on('notify', listener);
		mocks.user.findUniqueOrThrow.mockResolvedValue({
			settings: {
				hideMoney: false,
				notifications: { 'hunt-complete': false },
			},
		});
		mocks.config.vapidPrivKey = '';
		expect(await notifyUser({ userId: 42, event, force: true })).toBe(
			false,
		);
		expect(listener).toHaveBeenCalledWith(42, {
			icon: 'https://example.com/media/ihunt-logo.png',
			...event,
		});
		expect(mocks.setVapidDetails).not.toHaveBeenCalled();
		expect(mocks.userVapid.findMany).not.toHaveBeenCalled();
	});

	it.each(['vapidPrivKey', 'vapidPubKey', 'vapidSubject'] as const)(
		'rejects missing %s after emitting live',
		async (missing) => {
			const listener = vi.fn();
			ee.on('notify', listener);
			mocks.config[missing] = '';
			await expect(notifyUser({ userId: 42, event })).rejects.toThrow(
				'Missing configs for VAPID',
			);
			expect(listener).toHaveBeenCalledOnce();
			expect(mocks.userVapid.findMany).not.toHaveBeenCalled();
		},
	);

	it('returns false when there are no subscriptions', async () => {
		expect(await notifyUser({ userId: 42, event })).toBe(false);
		expect(mocks.setVapidDetails).toHaveBeenCalledWith(
			'mailto:push@example.com',
			'public-key',
			'private-key',
		);
		expect(mocks.userVapid.findMany).toHaveBeenCalledWith({
			where: { userId: 42 },
		});
		expect(mocks.userVapid.deleteMany).not.toHaveBeenCalled();
	});

	it('sends the payload and prunes expired, gone, and unsuccessful endpoints', async () => {
		mocks.userVapid.findMany.mockResolvedValue([
			endpoint('expired', new Date(now.getTime() - 1)),
			endpoint('at-boundary', now),
			endpoint('gone'),
			endpoint('empty-result'),
			endpoint('success'),
		]);
		mocks.sendNotification
			.mockResolvedValueOnce({ statusCode: 201 })
			.mockRejectedValueOnce(
				new WebPushError('gone', 410, {}, '', subscription.endpoint),
			)
			.mockResolvedValueOnce(null)
			.mockResolvedValueOnce({ statusCode: 201 });

		expect(await notifyUser({ userId: 42, event, force: true })).toBe(true);
		expect(mocks.sendNotification).toHaveBeenCalledTimes(4);
		expect(mocks.sendNotification).toHaveBeenNthCalledWith(
			1,
			subscription,
			JSON.stringify({
				badge: 'https://example.com/media/ihunt-badge.svg',
				force: true,
				icon: 'https://example.com/media/ihunt-logo.png',
				timestamp: now.getTime(),
				...event,
			}),
		);
		expect(mocks.userVapid.deleteMany).toHaveBeenCalledWith({
			where: { id: { in: ['expired', 'gone', 'empty-result'] } },
		});
	});

	it('returns false and prunes when all endpoints are expired or gone', async () => {
		mocks.userVapid.findMany.mockResolvedValue([
			endpoint('expired', new Date(now.getTime() - 1)),
			endpoint('gone'),
		]);
		mocks.sendNotification.mockRejectedValue(
			new WebPushError('gone', 410, {}, '', subscription.endpoint),
		);
		expect(await notifyUser({ userId: 42, event })).toBe(false);
		expect(mocks.userVapid.deleteMany).toHaveBeenCalledWith({
			where: { id: { in: ['expired', 'gone'] } },
		});
	});

	it('propagates unexpected push errors without treating them as expired', async () => {
		const error = new WebPushError(
			'server error',
			500,
			{},
			'',
			subscription.endpoint,
		);
		mocks.userVapid.findMany.mockResolvedValue([endpoint('failed')]);
		mocks.sendNotification.mockRejectedValue(error);
		await expect(notifyUser({ userId: 42, event })).rejects.toBe(error);
		expect(mocks.userVapid.deleteMany).not.toHaveBeenCalled();
	});

	it.each([
		['invalid JSON', '{'],
		['invalid subscription', JSON.stringify({ endpoint: 'not-a-url' })],
	])('rejects %s instead of sending it', async (_label, payload) => {
		mocks.userVapid.findMany.mockResolvedValue([
			{ id: 'bad', expirationTime: null, payload },
		]);
		await expect(notifyUser({ userId: 42, event })).rejects.toThrow();
		expect(mocks.sendNotification).not.toHaveBeenCalled();
		expect(mocks.userVapid.deleteMany).not.toHaveBeenCalled();
	});

	it('propagates invalid stored settings before reading push endpoints', async () => {
		mocks.user.findUniqueOrThrow.mockResolvedValue({
			settings: { notifications: {} },
		});
		await expect(notifyUser({ userId: 42, event })).rejects.toThrow();
		expect(mocks.userVapid.findMany).not.toHaveBeenCalled();
	});
});

describe('saveSubscription', () => {
	it('stores a deterministic payload hash and default expiration', async () => {
		const payload = JSON.stringify(subscription);
		const id = createHash('md5').update(payload).digest('base64');
		mocks.userVapid.findUnique.mockResolvedValue(null);
		mocks.userVapid.create.mockResolvedValue({ id });
		expect(await saveSubscription({ subscription, userId: 42 })).toEqual({
			id,
		});
		expect(mocks.userVapid.findUnique).toHaveBeenCalledWith({
			where: { id },
		});
		expect(mocks.userVapid.create).toHaveBeenCalledWith({
			data: {
				id,
				payload,
				userId: 42,
				expirationTime: new Date(now.getTime() + 7 * DAY),
			},
		});
	});

	it('preserves a supplied expiration time', async () => {
		const expirationTime = now.getTime() + DAY;
		const supplied = { ...subscription, expirationTime };
		mocks.userVapid.findUnique.mockResolvedValue(null);
		await saveSubscription({ subscription: supplied, userId: 42 });
		expect(mocks.userVapid.create).toHaveBeenCalledWith({
			data: {
				id: createHash('md5')
					.update(JSON.stringify(supplied))
					.digest('base64'),
				payload: JSON.stringify(supplied),
				userId: 42,
				expirationTime: new Date(expirationTime),
			},
		});
	});

	it('does not insert an existing subscription', async () => {
		mocks.userVapid.findUnique.mockResolvedValue({ id: 'existing' });
		expect(await saveSubscription({ subscription, userId: 42 })).toBeNull();
		expect(mocks.userVapid.create).not.toHaveBeenCalled();
	});

	it('propagates a unique conflict when concurrent saves both observe no subscription', async () => {
		const error = new Error('unique constraint');
		let releaseReads: () => void = () => {};
		const bothRead = new Promise<void>((resolve) => {
			releaseReads = resolve;
		});
		let reads = 0;
		let inserted = false;
		mocks.userVapid.findUnique.mockImplementation(async () => {
			reads++;
			if (reads === 2) releaseReads();
			await bothRead;
			return null;
		});
		mocks.userVapid.create.mockImplementation(() => {
			if (inserted) return Promise.reject(error);
			inserted = true;
			return Promise.resolve({ id: 'created' });
		});
		const results = await Promise.allSettled([
			saveSubscription({ subscription, userId: 42 }),
			saveSubscription({ subscription, userId: 42 }),
		]);
		expect(reads).toBe(2);
		expect(mocks.userVapid.create).toHaveBeenCalledTimes(2);
		expect(results).toEqual([
			{ status: 'fulfilled', value: { id: 'created' } },
			{ status: 'rejected', reason: error },
		]);
	});
});

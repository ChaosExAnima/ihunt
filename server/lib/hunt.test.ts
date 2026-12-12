import {
	HUNT_ACTIVE_END_MINUTES,
	HUNT_LOCKDOWN_MINUTES,
	HuntStatus,
	SpotStatus,
} from '@ihunt/lib/constants';
import { MINUTE } from '@ihunt/lib/formats';
import Fastify from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Hunt, Hunter } from './db';

const mocks = vi.hoisted(() => ({
	config: { huntsDisabled: false },
	isCodeNPC: vi.fn(),
	hunt: {
		findMany: vi.fn(),
		updateManyAndReturn: vi.fn(),
		findUniqueOrThrow: vi.fn(),
		update: vi.fn(),
	},
	huntSpot: {
		findMany: vi.fn(),
		updateMany: vi.fn(),
		updateManyAndReturn: vi.fn(),
		update: vi.fn(),
	},
	hunter: { findMany: vi.fn(), update: vi.fn() },
	notification: { findMany: vi.fn() },
	hunterIdsByHunt: vi.fn(),
	syncSpotsForHunt: vi.fn(),
	notifyHunter: vi.fn(),
	notifyHunters: vi.fn(),
	notifyHuntsReload: vi.fn(),
	huntAvailableEvent: vi.fn(),
	huntStartingEvent: vi.fn(),
	huntCompleteEvent: vi.fn(),
	ratingHigh: vi.fn(),
	ratingLow: vi.fn(),
}));

vi.mock('./config', () => ({ config: mocks.config }));
vi.mock('./db', () => ({
	db: {
		hunt: mocks.hunt,
		huntSpot: mocks.huntSpot,
		hunter: mocks.hunter,
		notification: mocks.notification,
	},
}));
vi.mock('./hunter', () => ({ isCodeNPC: mocks.isCodeNPC }));
vi.mock('./spot', () => ({
	hunterIdsByHunt: mocks.hunterIdsByHunt,
	syncSpotsForHunt: mocks.syncSpotsForHunt,
}));
vi.mock('./notify', () => ({
	huntAvailableEvent: mocks.huntAvailableEvent,
	huntStartingEvent: mocks.huntStartingEvent,
	huntCompleteEvent: mocks.huntCompleteEvent,
	notifyHunter: mocks.notifyHunter,
	notifyHunters: mocks.notifyHunters,
	notifyHuntsReload: mocks.notifyHuntsReload,
	ratingHigh: mocks.ratingHigh,
	ratingLow: mocks.ratingLow,
}));

import {
	assertHuntsEnabled,
	calculateNewRating,
	completeHunt,
	huntInLockdown,
	isHuntsDisabled,
	onHuntInterval,
	updateHunt,
} from './hunt';

const now = new Date('2026-03-15T12:00:00Z');
const logger = Fastify().log;

function hunt(overrides: Partial<Hunt> = {}): Hunt {
	return {
		id: 10,
		code: 'A1',
		createdAt: now,
		scheduledAt: now,
		completedAt: null,
		name: 'Hunt',
		description: '',
		place: null,
		warnings: null,
		status: HuntStatus.Available,
		danger: 1,
		maxHunters: 2,
		minRating: 0,
		rating: null,
		comment: null,
		payment: 0,
		...overrides,
	};
}

function hunter(overrides: Partial<Hunter> = {}): Hunter {
	return {
		id: 1,
		name: 'Hunter',
		handle: 'hunter',
		alive: true,
		avatarId: null,
		money: 0,
		userId: null,
		groupId: null,
		bio: null,
		pronouns: null,
		type: null,
		rating: 3,
		...overrides,
	};
}

beforeEach(() => {
	vi.useFakeTimers();
	vi.setSystemTime(now);
	vi.resetAllMocks();
	mocks.config.huntsDisabled = false;
	mocks.hunt.findMany.mockResolvedValue([]);
	mocks.hunt.updateManyAndReturn.mockResolvedValue([]);
	mocks.huntSpot.findMany.mockResolvedValue([]);
	mocks.notification.findMany.mockResolvedValue([]);
	mocks.hunt.findUniqueOrThrow.mockResolvedValue(hunt());
	mocks.hunterIdsByHunt.mockResolvedValue([]);
	mocks.huntAvailableEvent.mockReturnValue({ type: 'available' });
	mocks.huntStartingEvent.mockReturnValue({ type: 'starting' });
	mocks.huntCompleteEvent.mockReturnValue({ type: 'complete' });
	mocks.ratingHigh.mockReturnValue({ type: 'high' });
	mocks.ratingLow.mockReturnValue({ type: 'low' });
});

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

describe('hunt access and lockdown', () => {
	it('blocks ordinary users when disabled but allows admins and NPCs', () => {
		mocks.config.huntsDisabled = true;
		mocks.isCodeNPC.mockImplementation((code: string) => code === 'NPC');
		expect(isHuntsDisabled()).toBe(true);
		expect(isHuntsDisabled('user')).toBe(true);
		expect(isHuntsDisabled('NPC')).toBe(false);
		expect(isHuntsDisabled('user', true)).toBe(false);
		expect(() => assertHuntsEnabled('user')).toThrowError(
			expect.objectContaining({
				code: 'FORBIDDEN',
				message: 'Hunts are disabled',
			}),
		);
		expect(() => assertHuntsEnabled('NPC')).not.toThrow();
		expect(() => assertHuntsEnabled(undefined, true)).not.toThrow();
		mocks.config.huntsDisabled = false;
		expect(() => assertHuntsEnabled()).not.toThrow();
	});

	it.each([
		[HuntStatus.Available, 0, true],
		[HuntStatus.Active, 0, true],
		[HuntStatus.Available, 1, false],
		[HuntStatus.Pending, 0, false],
		[HuntStatus.Complete, 0, false],
	])(
		'checks lockdown at the boundary for %s and offset %i',
		(status, offset, expected) => {
			const scheduledAt = new Date(
				now.getTime() + HUNT_LOCKDOWN_MINUTES * MINUTE + offset,
			);
			expect(huntInLockdown(hunt({ status, scheduledAt }))).toBe(
				expected,
			);
		},
	);

	it('does not lock down an unscheduled hunt', () => {
		expect(huntInLockdown(hunt({ scheduledAt: null }))).toBe(false);
	});

	it.each([
		[2, 3, 2.5],
		[-4, 0, 0],
		[8, 8, 5],
	])(
		'averages and clamps ratings %i and %i',
		(hunterRating, huntRating, expected) => {
			expect(calculateNewRating({ hunterRating, huntRating })).toBe(
				expected,
			);
		},
	);
});

describe('onHuntInterval', () => {
	it('does no work while hunts are disabled', async () => {
		mocks.config.huntsDisabled = true;
		await onHuntInterval(logger);
		expect(mocks.hunt.findMany).not.toHaveBeenCalled();
		expect(mocks.hunt.updateManyAndReturn).not.toHaveBeenCalled();
	});

	it('queries the lockdown and ending thresholds even when no hunts need lockdown', async () => {
		await onHuntInterval(logger);
		expect(mocks.hunt.findMany).toHaveBeenCalledWith({
			where: {
				scheduledAt: {
					lte: new Date(
						now.getTime() + HUNT_LOCKDOWN_MINUTES * MINUTE,
					),
				},
				status: HuntStatus.Available,
			},
		});
		expect(mocks.huntSpot.updateMany).not.toHaveBeenCalled();
		expect(mocks.hunt.updateManyAndReturn).toHaveBeenCalledWith({
			select: { id: true },
			data: { status: HuntStatus.Reviewing },
			where: {
				scheduledAt: {
					lte: new Date(
						now.getTime() - HUNT_ACTIVE_END_MINUTES * MINUTE,
					),
				},
				status: HuntStatus.Active,
			},
		});
	});

	it('locks unassigned spots and only notifies hunters without a matching stored event', async () => {
		const first = hunt();
		const second = hunt({ id: 11 });
		const alice = hunter({ id: 1 });
		const bob = hunter({ id: 2 });
		const carol = hunter({ id: 3 });
		mocks.hunt.findMany.mockResolvedValue([first, second]);
		mocks.huntSpot.findMany.mockResolvedValue([
			{ huntId: 10, hunter: alice },
			{ huntId: 10, hunter: bob },
			{ huntId: 10, hunter: null },
			{ huntId: 11, hunter: carol },
		]);
		mocks.notification.findMany
			.mockResolvedValueOnce([
				{ event: null },
				{ event: 'old' },
				{ event: { huntId: 11 } },
			])
			.mockResolvedValueOnce([{ event: { huntId: 10 } }])
			.mockResolvedValueOnce([{ event: { huntId: 10 } }]);

		await onHuntInterval(logger);

		expect(mocks.huntSpot.updateMany).toHaveBeenCalledWith({
			where: { huntId: { in: [10, 11] }, hunterId: null },
			data: { status: SpotStatus.Locked },
		});
		expect(mocks.huntSpot.findMany).toHaveBeenCalledWith({
			where: { huntId: { in: [10, 11] }, status: SpotStatus.Taken },
			include: { hunter: true },
		});
		expect(mocks.notification.findMany.mock.calls).toEqual([
			[{ where: { type: 'hunt-starting', hunterId: 1 } }],
			[{ where: { type: 'hunt-starting', hunterId: 2 } }],
			[{ where: { type: 'hunt-starting', hunterId: 3 } }],
		]);
		expect(mocks.huntStartingEvent.mock.calls).toEqual([
			[{ hunt: first }],
			[{ hunt: second }],
		]);
		expect(mocks.notifyHunter.mock.calls).toEqual([
			[{ event: { type: 'starting' }, hunter: alice, logger }],
			[{ event: { type: 'starting' }, hunter: carol, logger }],
		]);
	});

	it('continues with later hunts and ends active hunts after a notification failure', async () => {
		const error = new Error('notification failed');
		const logError = vi.spyOn(logger, 'error');
		const first = hunt();
		const second = hunt({ id: 11 });
		mocks.hunt.findMany.mockResolvedValue([first, second]);
		mocks.huntSpot.findMany.mockResolvedValue([
			{ huntId: 10, hunter: hunter({ id: 1 }) },
			{ huntId: 11, hunter: hunter({ id: 2 }) },
		]);
		mocks.notifyHunter
			.mockRejectedValueOnce(error)
			.mockResolvedValueOnce(undefined);

		await onHuntInterval(logger);

		expect(logError).toHaveBeenCalledWith(
			error,
			'Error notifying hunters for hunt 10',
		);
		expect(mocks.notifyHunter).toHaveBeenCalledTimes(2);
		expect(mocks.hunt.updateManyAndReturn).toHaveBeenCalledOnce();
	});

	it('propagates lockdown database failures instead of ending hunts', async () => {
		const error = new Error('database unavailable');
		mocks.hunt.findMany.mockRejectedValue(error);
		await expect(onHuntInterval(logger)).rejects.toBe(error);
		expect(mocks.hunt.updateManyAndReturn).not.toHaveBeenCalled();
	});
});

describe('updateHunt', () => {
	it.each([undefined, []])(
		'syncs spots and reloads without replacing hunters for %s',
		async (hunterIds) => {
			const current = hunt();
			await updateHunt({ hunt: current, hunterIds, logger });
			expect(mocks.syncSpotsForHunt).toHaveBeenCalledWith(
				current,
				logger,
			);
			expect(mocks.huntSpot.updateManyAndReturn).not.toHaveBeenCalled();
			expect(mocks.notifyHuntsReload).toHaveBeenCalledOnce();
			expect(mocks.notifyHunters).not.toHaveBeenCalled();
		},
	);

	it('clears old assignments, assigns hunters in reverse order, and announces availability', async () => {
		const current = hunt();
		const hunterIds = [1, 2, 3];
		mocks.huntSpot.updateManyAndReturn.mockResolvedValue([
			{ id: 21 },
			{ id: 22 },
		]);
		await updateHunt({ hunt: current, hunterIds, logger });

		expect(hunterIds).toEqual([1, 2, 3]);
		expect(mocks.huntSpot.updateManyAndReturn).toHaveBeenCalledWith({
			where: { huntId: 10 },
			data: {
				hunterId: null,
				status: SpotStatus.Empty,
				fromHunterId: null,
			},
		});
		expect(mocks.huntSpot.update.mock.calls).toEqual([
			[
				{
					where: { id: 21 },
					data: { hunterId: 3, status: SpotStatus.Taken },
				},
			],
			[
				{
					where: { id: 22 },
					data: { hunterId: 2, status: SpotStatus.Taken },
				},
			],
		]);
		expect(mocks.notifyHunters).toHaveBeenCalledWith({
			event: { type: 'available' },
			hunterIds: [1, 2, 3],
		});
		expect(mocks.notifyHuntsReload).not.toHaveBeenCalled();
	});

	it('stops assigning once the hunter list is exhausted and announces an active hunt without a time', async () => {
		const current = hunt({ status: HuntStatus.Active });
		mocks.huntSpot.updateManyAndReturn.mockResolvedValue([
			{ id: 21 },
			{ id: 22 },
		]);
		await updateHunt({ hunt: current, hunterIds: [1] });
		expect(mocks.huntSpot.update).toHaveBeenCalledOnce();
		expect(mocks.huntStartingEvent).toHaveBeenCalledWith({
			hunt: current,
			noTime: true,
		});
		expect(mocks.notifyHunters).toHaveBeenCalledWith({
			event: { type: 'starting' },
			hunterIds: [1],
		});
	});

	it('reloads instead of notifying hunters for other statuses', async () => {
		mocks.huntSpot.updateManyAndReturn.mockResolvedValue([{ id: 21 }]);
		await updateHunt({
			hunt: hunt({ status: HuntStatus.Pending }),
			hunterIds: [1],
		});
		expect(mocks.notifyHunters).not.toHaveBeenCalled();
		expect(mocks.notifyHuntsReload).toHaveBeenCalledOnce();
	});

	it('propagates assignment failures and does not announce success', async () => {
		const error = new Error('assignment failed');
		mocks.huntSpot.updateManyAndReturn.mockResolvedValue([{ id: 21 }]);
		mocks.huntSpot.update.mockRejectedValue(error);
		await expect(updateHunt({ hunt: hunt(), hunterIds: [1] })).rejects.toBe(
			error,
		);
		expect(mocks.notifyHunters).not.toHaveBeenCalled();
		expect(mocks.notifyHuntsReload).not.toHaveBeenCalled();
	});
});

describe('completeHunt', () => {
	const options = {
		huntId: 10,
		payment: 101,
		huntRating: 4,
		comment: 'Done',
		logger,
	};

	it('does nothing when there are no assigned hunters', async () => {
		await completeHunt(options);
		expect(mocks.hunter.findMany).not.toHaveBeenCalled();
		expect(mocks.hunt.update).not.toHaveBeenCalled();
	});

	it('does not pay or notify hunters for an already complete hunt', async () => {
		mocks.hunterIdsByHunt.mockResolvedValue([1]);
		mocks.hunt.findUniqueOrThrow.mockResolvedValue(
			hunt({ status: HuntStatus.Complete }),
		);
		await completeHunt(options);
		expect(mocks.hunter.findMany).not.toHaveBeenCalled();
		expect(mocks.hunt.update).not.toHaveBeenCalled();
		expect(mocks.notifyHunter).not.toHaveBeenCalled();
	});

	it('splits payment among living hunters, rounds ratings, and preserves completion time', async () => {
		const completedAt = new Date('2026-03-14T12:00:00Z');
		const current = hunt({ completedAt });
		const alice = hunter({ id: 1, rating: 3.25 });
		const bob = hunter({ id: 2, rating: 2.24 });
		mocks.hunterIdsByHunt.mockResolvedValue([1, 2, 3]);
		mocks.hunt.findUniqueOrThrow.mockResolvedValue(current);
		mocks.hunter.findMany.mockResolvedValue([alice, bob]);
		await completeHunt(options);

		expect(mocks.hunter.findMany).toHaveBeenCalledWith({
			where: { id: { in: [1, 2, 3] }, alive: true },
		});
		expect(mocks.hunt.update).toHaveBeenCalledWith({
			where: { id: 10 },
			data: {
				comment: 'Done',
				payment: 101,
				rating: 4,
				status: HuntStatus.Complete,
				completedAt,
			},
		});
		expect(mocks.huntSpot.updateMany).toHaveBeenCalledWith({
			where: { huntId: 10, hunterId: { not: null } },
			data: { paid: 50 },
		});
		expect(mocks.hunter.update.mock.calls).toEqual([
			[
				{
					where: { id: 1 },
					data: { money: { increment: 50 }, rating: { set: 3.6 } },
				},
			],
			[
				{
					where: { id: 2 },
					data: { money: { increment: 50 }, rating: { set: 3.1 } },
				},
			],
		]);
		expect(mocks.huntCompleteEvent).toHaveBeenCalledWith({ hunt: current });
		expect(mocks.notifyHunter).toHaveBeenCalledTimes(2);
	});

	it('sets the completion time when absent and clamps ratings to the hunter range', async () => {
		mocks.hunterIdsByHunt.mockResolvedValue([1, 2]);
		mocks.hunter.findMany.mockResolvedValue([
			hunter({ id: 1, rating: -10 }),
			hunter({ id: 2, rating: 20 }),
		]);
		await completeHunt(options);
		expect(mocks.hunt.update).toHaveBeenCalledWith(
			expect.objectContaining({
				data: expect.objectContaining({ completedAt: now }),
			}),
		);
		expect(mocks.hunter.update).toHaveBeenNthCalledWith(1, {
			where: { id: 1 },
			data: { money: { increment: 50 }, rating: { set: 1 } },
		});
		expect(mocks.hunter.update).toHaveBeenNthCalledWith(2, {
			where: { id: 2 },
			data: { money: { increment: 50 }, rating: { set: 5 } },
		});
	});

	it.each([
		[4, 5, 'high'],
		[4.49, 4.5, 'high'],
		[4.5, 5, undefined],
		[3, 1, 'low'],
		[2, 1, undefined],
	])(
		'notifies only on rating threshold crossings from %s with hunt rating %s',
		async (oldRating, huntRating, notification) => {
			const participant = hunter({ rating: oldRating });
			mocks.hunterIdsByHunt.mockResolvedValue([1]);
			mocks.hunter.findMany.mockResolvedValue([participant]);
			await completeHunt({ ...options, huntRating });
			expect(mocks.notifyHunter).toHaveBeenCalledTimes(
				notification ? 2 : 1,
			);
			expect(mocks.ratingHigh).toHaveBeenCalledTimes(
				notification === 'high' ? 1 : 0,
			);
			expect(mocks.ratingLow).toHaveBeenCalledTimes(
				notification === 'low' ? 1 : 0,
			);
			if (notification) {
				expect(mocks.notifyHunter).toHaveBeenLastCalledWith({
					event: { type: notification },
					hunter: participant,
					logger,
				});
			}
		},
	);

	it('propagates a payment update failure without sending a completion notification', async () => {
		const error = new Error('payment failed');
		mocks.hunterIdsByHunt.mockResolvedValue([1]);
		mocks.hunter.findMany.mockResolvedValue([hunter()]);
		mocks.hunter.update.mockRejectedValue(error);
		await expect(completeHunt(options)).rejects.toBe(error);
		expect(mocks.notifyHunter).not.toHaveBeenCalled();
	});
});

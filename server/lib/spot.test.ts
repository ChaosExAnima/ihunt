import {
	HUNT_INVITE_MINUTES,
	HUNT_MAX_PER_DAY,
	HuntStatus,
	SpotStatus,
} from '@ihunt/lib/constants';
import { MINUTE } from '@ihunt/lib/formats';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Hunt, HuntSpot } from './db';

const mocks = vi.hoisted(() => ({
	hunt: { findUniqueOrThrow: vi.fn(), count: vi.fn() },
	huntSpot: {
		findMany: vi.fn(),
		findFirst: vi.fn(),
		updateMany: vi.fn(),
		deleteMany: vi.fn(),
		createMany: vi.fn(),
	},
	hunter: { updateMany: vi.fn() },
	notifyHuntsReload: vi.fn(),
}));

vi.mock('./db', () => ({
	db: { hunt: mocks.hunt, huntSpot: mocks.huntSpot, hunter: mocks.hunter },
}));
vi.mock('./notify', () => ({ notifyHuntsReload: mocks.notifyHuntsReload }));

import {
	assertCanJoinHunt,
	canJoinNewHunt,
	clearHuntSpot,
	hunterIdsByHunt,
	hunterIdsToInvite,
	inviteHuntersToSpots,
	onSpotInterval,
	spotByHunter,
	spotsByHunter,
	spotsFromHunter,
	syncSpotsForHunt,
} from './spot';

const now = new Date('2026-03-15T12:00:00Z');

function spot(overrides: Partial<HuntSpot> = {}): HuntSpot {
	return {
		id: 1,
		huntId: 10,
		hunterId: null,
		fromHunterId: null,
		status: SpotStatus.Empty,
		createdAt: now,
		updatedAt: now,
		paid: null,
		...overrides,
	};
}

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

beforeEach(() => {
	vi.useFakeTimers();
	vi.setSystemTime(now);
	vi.resetAllMocks();
	mocks.hunt.findUniqueOrThrow.mockResolvedValue(hunt());
	mocks.hunt.count.mockResolvedValue(0);
	mocks.huntSpot.findMany.mockResolvedValue([]);
	mocks.hunter.updateMany.mockResolvedValue({ count: 1 });
});

afterEach(() => {
	vi.useRealTimers();
});

describe('spot lookups', () => {
	it('filters by hunter and status, defaulting to locked', async () => {
		await spotsByHunter(7);
		await spotsFromHunter(8);
		await spotByHunter({ hunterId: 7, huntId: 10 });

		expect(mocks.huntSpot.findMany).toHaveBeenNthCalledWith(1, {
			where: { hunterId: 7, status: SpotStatus.Locked },
		});
		expect(mocks.huntSpot.findMany).toHaveBeenNthCalledWith(2, {
			where: { fromHunterId: 8, status: SpotStatus.Locked },
		});
		expect(mocks.huntSpot.findFirst).toHaveBeenCalledWith({
			where: { huntId: 10, hunterId: 7 },
		});
	});

	it('returns assigned hunter IDs in spot order', async () => {
		mocks.huntSpot.findMany.mockResolvedValue([
			spot({ hunterId: 3 }),
			spot({ id: 2 }),
			spot({ id: 3, hunterId: 4 }),
		]);

		expect(await hunterIdsByHunt(10)).toEqual([3, 4]);
		expect(mocks.huntSpot.findMany).toHaveBeenCalledWith({
			where: { huntId: 10 },
			orderBy: { id: 'asc' },
		});
	});
});

describe('assertCanJoinHunt', () => {
	it('prefers the hunter’s valid invitation over an earlier empty spot', async () => {
		const invitation = spot({
			id: 2,
			hunterId: 7,
			status: SpotStatus.Locked,
		});
		mocks.huntSpot.findMany.mockResolvedValue([spot(), invitation]);

		expect(await assertCanJoinHunt({ huntId: 10, hunterId: 7 })).toEqual(
			invitation,
		);
	});

	it.each([
		[HuntStatus.Pending, 'Hunt is not available'],
		[HuntStatus.Active, 'Hunt is not available'],
		[HuntStatus.Cancelled, 'Hunt is not available'],
	])('rejects a hunt with status %s', async (status, message) => {
		mocks.hunt.findUniqueOrThrow.mockResolvedValue(hunt({ status }));
		await expect(
			assertCanJoinHunt({ huntId: 10, hunterId: 7 }),
		).rejects.toMatchObject({
			code: 'FORBIDDEN',
			message,
		});
		expect(mocks.huntSpot.findMany).not.toHaveBeenCalled();
	});

	it('rejects an existing participant, even when an empty spot is available', async () => {
		mocks.huntSpot.findMany.mockResolvedValue([
			spot(),
			spot({ id: 2, hunterId: 7, status: SpotStatus.Taken }),
		]);
		await expect(
			assertCanJoinHunt({ huntId: 10, hunterId: 7 }),
		).rejects.toMatchObject({
			code: 'BAD_REQUEST',
			message: 'Hunter already part of hunt',
		});
	});

	it('rejects an expired invitation even when another spot is empty', async () => {
		mocks.huntSpot.findMany.mockResolvedValue([
			spot(),
			spot({
				id: 2,
				hunterId: 7,
				status: SpotStatus.Locked,
				updatedAt: new Date(
					now.getTime() - HUNT_INVITE_MINUTES * MINUTE - 1,
				),
			}),
		]);
		await expect(
			assertCanJoinHunt({ huntId: 10, hunterId: 7 }),
		).rejects.toMatchObject({
			code: 'FORBIDDEN',
			message: 'Invite has expired',
		});
	});

	it('accepts an invitation exactly at the expiry threshold', async () => {
		const invitation = spot({
			hunterId: 7,
			status: SpotStatus.Locked,
			updatedAt: new Date(now.getTime() - HUNT_INVITE_MINUTES * MINUTE),
		});
		mocks.huntSpot.findMany.mockResolvedValue([invitation]);
		expect(await assertCanJoinHunt({ huntId: 10, hunterId: 7 })).toEqual(
			invitation,
		);
	});

	it('rejects a full hunt without counting other hunts', async () => {
		mocks.huntSpot.findMany.mockResolvedValue([
			spot({ hunterId: 8, status: SpotStatus.Locked }),
		]);
		await expect(
			assertCanJoinHunt({ huntId: 10, hunterId: 7 }),
		).rejects.toMatchObject({
			code: 'FORBIDDEN',
			message: 'Hunt is already full',
		});
		expect(mocks.hunt.count).not.toHaveBeenCalled();
	});

	it('rejects hunters with another active or available hunt', async () => {
		mocks.huntSpot.findMany.mockResolvedValue([spot()]);
		mocks.hunt.count.mockResolvedValue(1);
		await expect(
			assertCanJoinHunt({ huntId: 10, hunterId: 7 }),
		).rejects.toMatchObject({
			code: 'FORBIDDEN',
			message: 'Cannot join more than one hunt at a time',
		});
		expect(mocks.hunt.count).toHaveBeenCalledTimes(1);
		expect(mocks.hunt.count).toHaveBeenCalledWith({
			where: {
				id: { not: 10 },
				status: { in: [HuntStatus.Active, HuntStatus.Available] },
				spots: {
					some: {
						hunterId: 7,
						status: { in: [SpotStatus.Locked, SpotStatus.Taken] },
					},
				},
			},
		});
	});

	it.each([HUNT_MAX_PER_DAY, HUNT_MAX_PER_DAY + 1])(
		'rejects a daily count of %i',
		async (count) => {
			mocks.huntSpot.findMany.mockResolvedValue([spot()]);
			mocks.hunt.count
				.mockResolvedValueOnce(0)
				.mockResolvedValueOnce(count);
			await expect(
				assertCanJoinHunt({ huntId: 10, hunterId: 7 }),
			).rejects.toMatchObject({
				code: 'FORBIDDEN',
				message: 'Exceeded max hunts per day',
			});
		},
	);

	it.each([true, false])(
		'counts the scheduled day or fallback day (scheduled: %s)',
		async (scheduled) => {
			const date = new Date(2026, 2, 20, 15, 30);
			const fallback = new Date(2026, 2, 25, 16, 0);
			mocks.hunt.findUniqueOrThrow.mockResolvedValue(
				hunt({ scheduledAt: scheduled ? date : null }),
			);
			mocks.huntSpot.findMany.mockResolvedValue([spot()]);
			mocks.hunt.count
				.mockResolvedValueOnce(0)
				.mockResolvedValueOnce(HUNT_MAX_PER_DAY - 1);
			const start = new Date(scheduled ? date : fallback);
			start.setHours(0, 0, 0, 0);
			const end = new Date(start);
			end.setDate(end.getDate() + 1);

			expect(
				await assertCanJoinHunt({
					huntId: 10,
					hunterId: 7,
					date: fallback,
				}),
			).toEqual(spot());
			expect(mocks.hunt.count).toHaveBeenNthCalledWith(2, {
				where: {
					id: { not: 10 },
					scheduledAt: { gte: start, lt: end },
					status: {
						notIn: [HuntStatus.Pending, HuntStatus.Cancelled],
					},
					spots: { some: { hunterId: 7, status: SpotStatus.Taken } },
				},
			});
		},
	);
});

describe('invitations', () => {
	it('only permits joining when no conflicting hunt exists', async () => {
		mocks.hunt.count.mockResolvedValueOnce(0).mockResolvedValueOnce(1);
		expect(await canJoinNewHunt({ hunterId: 7 })).toBe(true);
		expect(await canJoinNewHunt({ hunterId: 7 })).toBe(false);
	});

	it('deduplicates candidates, skips existing and busy hunters, and limits invitations to empty spots', async () => {
		mocks.huntSpot.findMany.mockResolvedValue([
			spot({ hunterId: 2, status: SpotStatus.Taken }),
			spot({ id: 2 }),
			spot({ id: 3 }),
		]);
		mocks.hunt.count.mockResolvedValueOnce(1).mockResolvedValue(0);

		expect(
			await hunterIdsToInvite({
				huntId: 10,
				hunterIds: [2, 3, 3, 4, 5, 6],
			}),
		).toEqual([4, 5]);
		expect(mocks.hunt.count).toHaveBeenCalledTimes(3);
	});

	it('does not check candidates when no empty spots exist', async () => {
		mocks.huntSpot.findMany.mockResolvedValue([
			spot({ hunterId: 2, status: SpotStatus.Taken }),
		]);
		expect(await hunterIdsToInvite({ huntId: 10, hunterIds: [3] })).toEqual(
			[],
		);
		expect(mocks.hunt.count).not.toHaveBeenCalled();
	});

	it('does not check candidates who are already on the hunt', async () => {
		mocks.huntSpot.findMany.mockResolvedValue([
			spot(),
			spot({ id: 2, hunterId: 3, status: SpotStatus.Locked }),
		]);
		expect(
			await hunterIdsToInvite({ huntId: 10, hunterIds: [3, 3] }),
		).toEqual([]);
		expect(mocks.hunt.count).not.toHaveBeenCalled();
	});

	it('locks distinct candidates in sorted order, excludes the inviter, and preserves candidate order', async () => {
		mocks.huntSpot.findMany.mockResolvedValue([spot(), spot({ id: 2 })]);
		mocks.huntSpot.findFirst
			.mockResolvedValueOnce(spot())
			.mockResolvedValueOnce(spot({ id: 2 }));
		mocks.huntSpot.updateMany.mockResolvedValue({ count: 1 });

		const result = await inviteHuntersToSpots({
			huntId: 10,
			hunterIds: [5, 3, 5, 7],
			fromHunterId: 7,
		});

		expect(mocks.hunter.updateMany.mock.calls).toEqual([
			[{ where: { id: 3 }, data: { id: 3 } }],
			[{ where: { id: 5 }, data: { id: 5 } }],
		]);
		expect(result).toEqual([
			spot({ hunterId: 5, status: SpotStatus.Locked, fromHunterId: 7 }),
			spot({
				id: 2,
				hunterId: 3,
				status: SpotStatus.Locked,
				fromHunterId: 7,
			}),
		]);
		expect(mocks.huntSpot.updateMany).toHaveBeenNthCalledWith(1, {
			where: { id: 1, hunterId: null, status: SpotStatus.Empty },
			data: { hunterId: 5, status: SpotStatus.Locked, fromHunterId: 7 },
		});
	});

	it('stops when a selected spot disappears or its conditional claim loses', async () => {
		mocks.huntSpot.findMany.mockResolvedValue([spot(), spot({ id: 2 })]);
		mocks.huntSpot.findFirst
			.mockResolvedValueOnce(spot())
			.mockResolvedValueOnce(spot({ id: 2 }));
		mocks.huntSpot.updateMany
			.mockResolvedValueOnce({ count: 1 })
			.mockResolvedValueOnce({ count: 0 });

		expect(
			await inviteHuntersToSpots({ huntId: 10, hunterIds: [3, 4] }),
		).toEqual([spot({ hunterId: 3, status: SpotStatus.Locked })]);
		expect(mocks.huntSpot.updateMany).toHaveBeenCalledTimes(2);
	});

	it('returns no invitation when a spot disappears before it is selected', async () => {
		mocks.huntSpot.findMany.mockResolvedValue([spot()]);
		mocks.huntSpot.findFirst.mockResolvedValue(null);
		expect(
			await inviteHuntersToSpots({ huntId: 10, hunterIds: [3] }),
		).toEqual([]);
		expect(mocks.huntSpot.updateMany).not.toHaveBeenCalled();
	});

	it('does not overwrite a concurrent claim after both callers read the same empty spot', async () => {
		let releaseReads: () => void = () => {};
		const bothRead = new Promise<void>((resolve) => {
			releaseReads = resolve;
		});
		let reads = 0;
		let owner: number | null = null;
		mocks.huntSpot.findMany.mockResolvedValue([spot()]);
		mocks.huntSpot.findFirst.mockImplementation(async () => {
			reads++;
			if (reads === 2) releaseReads();
			await bothRead;
			return spot();
		});
		mocks.huntSpot.updateMany.mockImplementation(
			({
				where,
				data,
			}: {
				where: { id: number; hunterId: number | null; status: string };
				data: { hunterId: number; status: string };
			}) => {
				if (
					where.id !== 1 ||
					where.hunterId !== null ||
					where.status !== SpotStatus.Empty ||
					owner !== null
				) {
					return Promise.resolve({ count: 0 });
				}
				owner = data.hunterId;
				return Promise.resolve({ count: 1 });
			},
		);

		const results = await Promise.all([
			inviteHuntersToSpots({ huntId: 10, hunterIds: [3] }),
			inviteHuntersToSpots({ huntId: 10, hunterIds: [4] }),
		]);
		expect(reads).toBe(2);
		expect(results.flat()).toHaveLength(1);
		expect(results.flat()[0].hunterId).toBe(owner);
		expect([3, 4]).toContain(owner);
		expect(mocks.huntSpot.updateMany).toHaveBeenCalledTimes(2);
	});
});

describe('spot maintenance', () => {
	it('clears only a spot still owned by the expected hunter', async () => {
		mocks.huntSpot.updateMany
			.mockResolvedValueOnce({ count: 0 })
			.mockResolvedValueOnce({ count: 1 });
		expect(await clearHuntSpot({ id: 1, hunterId: 3 })).toBe(0);
		expect(await clearHuntSpot({ id: 1, hunterId: 4 })).toBe(1);
		expect(mocks.huntSpot.updateMany).toHaveBeenNthCalledWith(1, {
			where: { id: 1, hunterId: 3 },
			data: {
				status: SpotStatus.Empty,
				hunterId: null,
				fromHunterId: null,
			},
		});
	});

	it('unlocks only expired assigned invitations and notifies when any were unlocked', async () => {
		mocks.huntSpot.updateMany.mockResolvedValue({ count: 2 });
		await onSpotInterval();
		expect(mocks.huntSpot.updateMany).toHaveBeenCalledWith({
			where: {
				status: SpotStatus.Locked,
				hunterId: { not: null },
				updatedAt: {
					lte: new Date(now.getTime() - HUNT_INVITE_MINUTES * MINUTE),
				},
			},
			data: {
				status: SpotStatus.Empty,
				hunterId: null,
				fromHunterId: null,
			},
		});
		expect(mocks.notifyHuntsReload).toHaveBeenCalledOnce();
	});

	it('does not notify when no invitations were unlocked', async () => {
		mocks.huntSpot.updateMany.mockResolvedValue({ count: 0 });
		await onSpotInterval();
		expect(mocks.notifyHuntsReload).not.toHaveBeenCalled();
	});

	it('propagates unlock failures without sending a reload notification', async () => {
		const error = new Error('database unavailable');
		mocks.huntSpot.updateMany.mockRejectedValue(error);
		await expect(onSpotInterval()).rejects.toBe(error);
		expect(mocks.notifyHuntsReload).not.toHaveBeenCalled();
	});

	it('does nothing when the spot count is already in sync', async () => {
		mocks.huntSpot.findMany.mockResolvedValue([spot(), spot({ id: 2 })]);
		await syncSpotsForHunt(hunt());
		expect(mocks.huntSpot.deleteMany).not.toHaveBeenCalled();
		expect(mocks.huntSpot.createMany).not.toHaveBeenCalled();
	});

	it('creates only missing spots', async () => {
		mocks.huntSpot.findMany.mockResolvedValue([spot()]);
		mocks.huntSpot.createMany.mockResolvedValue({ count: 2 });
		await syncSpotsForHunt(hunt({ maxHunters: 3 }));
		expect(mocks.huntSpot.createMany).toHaveBeenCalledWith({
			data: [{ huntId: 10 }, { huntId: 10 }],
		});
		expect(mocks.huntSpot.deleteMany).not.toHaveBeenCalled();
	});

	it('prunes the spots above the limit, including when the limit is zero', async () => {
		mocks.huntSpot.findMany.mockResolvedValue([
			spot(),
			spot({ id: 2 }),
			spot({ id: 3 }),
		]);
		mocks.huntSpot.deleteMany.mockResolvedValue({ count: 2 });
		await syncSpotsForHunt(hunt({ maxHunters: 1 }));
		expect(mocks.huntSpot.deleteMany).toHaveBeenLastCalledWith({
			where: { id: { in: [2, 3] } },
		});
		await syncSpotsForHunt(hunt({ maxHunters: 0 }));
		expect(mocks.huntSpot.deleteMany).toHaveBeenLastCalledWith({
			where: { id: { in: [1, 2, 3] } },
		});
		expect(mocks.huntSpot.createMany).not.toHaveBeenCalled();
	});
});

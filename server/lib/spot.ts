import {
	HUNT_INVITE_MINUTES,
	HUNT_MAX_PER_DAY,
	HuntStatus,
	SpotStatus,
} from '@ihunt/lib/constants';
import { MINUTE, todayStart } from '@ihunt/lib/formats';
import { extractIds } from '@ihunt/lib/utils';
import { TRPCError } from '@trpc/server';
import { FastifyBaseLogger } from 'fastify';

import { db, Hunt, Prisma } from './db';
import { notifyHuntsReload } from './notify';

async function spotsByHunt({
	huntId,
	trx = db,
}: {
	huntId: number;
	trx?: Prisma.TransactionClient;
}) {
	return trx.huntSpot.findMany({
		where: { huntId },
		orderBy: { id: 'asc' },
	});
}

export async function spotsByHunter(
	hunterId: number,
	status = SpotStatus.Locked,
) {
	return await db.huntSpot.findMany({ where: { hunterId, status } });
}

export async function spotsFromHunter(
	fromHunterId: number,
	status = SpotStatus.Locked,
) {
	return await db.huntSpot.findMany({ where: { fromHunterId, status } });
}

export async function hunterIdsByHunt(huntId: number) {
	const spots = await spotsByHunt({ huntId });
	const hunterIds = spots
		.map(({ hunterId }) => hunterId)
		.filter((hunterId): hunterId is number => !!hunterId);

	return hunterIds;
}

export async function spotByHunter({
	hunterId,
	huntId,
	trx = db,
}: {
	hunterId: number;
	huntId?: number;
	trx?: Prisma.TransactionClient;
}) {
	const spot = await trx.huntSpot.findFirst({
		where: { huntId, hunterId },
	});
	return spot;
}

async function dailyHuntCount({
	hunterId,
	date = new Date(todayStart()),
	omitHuntId,
	trx = db,
}: {
	hunterId: number;
	date?: Date;
	omitHuntId?: number;
	trx?: Prisma.TransactionClient;
}) {
	const dayEnd = new Date(date);
	dayEnd.setDate(dayEnd.getDate() + 1);

	const count = await trx.hunt.count({
		where: {
			id: { not: omitHuntId },
			scheduledAt: { gte: date, lt: dayEnd },
			status: { notIn: [HuntStatus.Pending, HuntStatus.Cancelled] },
			spots: { some: { hunterId, status: SpotStatus.Taken } },
		},
	});

	return count;
}

export async function assertCanJoinHunt({
	huntId,
	hunterId,
	date = new Date(todayStart()),
	trx = db,
}: {
	huntId: number;
	hunterId: number;
	date?: Date;
	trx?: Prisma.TransactionClient;
}) {
	// Validate the hunt first.
	const hunt = await trx.hunt.findUniqueOrThrow({ where: { id: huntId } });
	if (hunt.status !== HuntStatus.Available) {
		throw new TRPCError({
			code: 'FORBIDDEN',
			message: 'Hunt is not available',
		});
	}

	// Check the hunter isn't already part of the hunt.
	const spots = await spotsByHunt({ huntId, trx });
	let availableSpot = null;
	for (const spot of spots) {
		if (spot.hunterId === hunterId) {
			if (spot.status === SpotStatus.Taken) {
				throw new TRPCError({
					code: 'BAD_REQUEST',
					message: 'Hunter already part of hunt',
				});
			} else if (spot.status === SpotStatus.Locked) {
				const inviteExpiry = Date.now() - HUNT_INVITE_MINUTES * MINUTE;
				if (spot.updatedAt.getTime() < inviteExpiry) {
					throw new TRPCError({
						code: 'FORBIDDEN',
						message: 'Invite has expired',
					});
				}
				availableSpot = spot;
			}
		} else if (
			!spot.hunterId &&
			spot.status === SpotStatus.Empty &&
			!availableSpot
		) {
			availableSpot = spot;
		}
	}

	if (!availableSpot) {
		throw new TRPCError({
			code: 'FORBIDDEN',
			message: 'Hunt is already full',
		});
	}

	// Only one active or available hunt at a time.
	if (!(await canJoinNewHunt({ hunterId, omitHuntId: huntId, trx }))) {
		throw new TRPCError({
			code: 'FORBIDDEN',
			message: 'Cannot join more than one hunt at a time',
		});
	}

	// Validate the hunter hasn't taken two spots on the hunt's day already.
	const dayStart = new Date(hunt.scheduledAt ?? date);
	dayStart.setHours(0, 0, 0, 0);
	const dailyCount = await dailyHuntCount({
		hunterId,
		date: dayStart,
		omitHuntId: huntId,
		trx,
	});
	if (dailyCount >= HUNT_MAX_PER_DAY) {
		throw new TRPCError({
			code: 'FORBIDDEN',
			message: 'Exceeded max hunts per day',
		});
	}

	return availableSpot;
}

export async function canJoinNewHunt({
	hunterId,
	omitHuntId,
	trx = db,
}: {
	hunterId: number;
	omitHuntId?: number;
	trx?: Prisma.TransactionClient;
}) {
	const count = await trx.hunt.count({
		where: {
			id: { not: omitHuntId },
			status: { in: [HuntStatus.Active, HuntStatus.Available] },
			spots: {
				some: {
					hunterId,
					status: { in: [SpotStatus.Locked, SpotStatus.Taken] },
				},
			},
		},
	});

	return count === 0;
}

export async function hunterIdsToInvite({
	huntId,
	hunterIds,
	trx = db,
}: {
	huntId: number;
	hunterIds: number[];
	trx?: Prisma.TransactionClient;
}) {
	const spots = await spotsByHunt({ huntId, trx });
	const huntersToCheck = new Set(hunterIds);
	let spotsAvailable = 0;
	for (const spot of spots) {
		if (spot.hunterId) {
			huntersToCheck.delete(spot.hunterId);
		} else if (spot.status === SpotStatus.Empty) {
			spotsAvailable++;
		}
	}

	if (spotsAvailable === 0 || huntersToCheck.size === 0) {
		return [];
	}

	const huntersToInvite = [];
	for (const hunterId of huntersToCheck) {
		if (await canJoinNewHunt({ hunterId, trx })) {
			huntersToInvite.push(hunterId);
			if (huntersToInvite.length >= spotsAvailable) {
				break;
			}
		}
	}

	return huntersToInvite;
}

export async function syncSpotsForHunt(hunt: Hunt, logger?: FastifyBaseLogger) {
	const huntId = hunt.id;
	const existingSpots = await spotsByHunt({ huntId });
	const spotCount = hunt.maxHunters;

	if (existingSpots.length === spotCount) {
		// Exit if we match already.
		logger?.info(`Spots for hunt ${hunt.id} are in sync`);
		return;
	} else if (existingSpots.length > spotCount) {
		// Prune all spots above the limit.
		const spotsToDelete = existingSpots.slice(spotCount);
		const result = await db.huntSpot.deleteMany({
			where: {
				id: {
					in: extractIds(spotsToDelete),
				},
			},
		});
		logger?.info(`Pruned ${result.count} spots for hunt ${hunt.id}`);
	} else if (existingSpots.length < spotCount) {
		const spotCountMissing = spotCount - existingSpots.length;
		const result = await db.huntSpot.createMany({
			data: Array(spotCountMissing).fill({
				huntId,
			} satisfies Prisma.HuntSpotCreateManyInput),
		});
		logger?.info(`Added ${result.count} spots for hunt ${hunt.id}`);
	}
}

export async function inviteHuntersToSpots({
	huntId,
	hunterIds,
	fromHunterId,
	trx = db,
}: {
	huntId: number;
	hunterIds: number[];
	fromHunterId?: number;
	trx?: Prisma.TransactionClient;
}) {
	const candidateIds = hunterIds.filter((id) => id !== fromHunterId);

	// Lock invitees in a consistent order so they can't join elsewhere mid-invite.
	for (const id of [...new Set(candidateIds)].sort((a, b) => a - b)) {
		await trx.hunter.updateMany({ where: { id }, data: { id } });
	}

	const huntersToInvite = await hunterIdsToInvite({
		huntId,
		hunterIds: candidateIds,
		trx,
	});
	if (!huntersToInvite.length) {
		return [];
	}

	const lockedSpots = [];
	for (const hunterId of huntersToInvite) {
		const slot = await lockHuntSpot({
			huntId,
			hunterId,
			fromHunterId,
			trx,
		});
		if (!slot) {
			break;
		}
		lockedSpots.push(slot);
	}

	return lockedSpots;
}

export async function onSpotInterval(logger?: FastifyBaseLogger) {
	const unlocked = await unlockHuntSpots();
	if (unlocked > 0) {
		logger?.info(`Unlocked ${unlocked.toString()} hunt spots`);
		notifyHuntsReload();
	}
}

async function unlockHuntSpots() {
	const before = new Date(Date.now() - HUNT_INVITE_MINUTES * MINUTE);
	const updated = await db.huntSpot.updateMany({
		where: {
			status: SpotStatus.Locked,
			hunterId: { not: null },
			updatedAt: { lte: before },
		},
		data: { status: SpotStatus.Empty, hunterId: null, fromHunterId: null },
	});
	return updated.count;
}

async function lockHuntSpot({
	huntId,
	hunterId,
	fromHunterId,
	trx = db,
}: {
	huntId: number;
	hunterId: number;
	fromHunterId?: number;
	trx?: Prisma.TransactionClient;
}) {
	const spot = await trx.huntSpot.findFirst({
		where: { huntId, hunterId: null, status: SpotStatus.Empty },
	});
	if (!spot) {
		return null;
	}

	// Conditional write so a concurrent claim isn't overwritten.
	const result = await trx.huntSpot.updateMany({
		where: { id: spot.id, hunterId: null, status: SpotStatus.Empty },
		data: { hunterId, status: SpotStatus.Locked, fromHunterId },
	});
	if (result.count !== 1) {
		return null;
	}
	return {
		...spot,
		hunterId,
		status: SpotStatus.Locked,
		fromHunterId: fromHunterId ?? null,
	};
}

/**
 * Clears a spot. The expected hunter is required so a stale request can't
 * clear a spot that has since been given to someone else.
 */
export async function clearHuntSpot({
	id,
	hunterId,
	trx = db,
}: {
	id: number;
	hunterId: number;
	trx?: Prisma.TransactionClient;
}) {
	const result = await trx.huntSpot.updateMany({
		where: { id, hunterId },
		data: { status: SpotStatus.Empty, hunterId: null, fromHunterId: null },
	});
	return result.count;
}

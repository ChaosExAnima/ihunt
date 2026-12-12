import {
	HUNT_INVITE_MINUTES,
	HUNT_MAX_PER_DAY,
	HuntStatus,
	SpotStatus,
} from '@ihunt/lib/constants';
import { MINUTE, todayStart } from '@ihunt/lib/formats';
import { extractIds } from '@ihunt/lib/utils';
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
	const count = await trx.hunt.count({
		where: {
			id: { not: omitHuntId },
			scheduledAt: { gte: date },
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
		throw new Error('Hunt is not available');
	}

	// Check the hunter isn't already part of the hunt.
	const spots = await spotsByHunt({ huntId, trx });
	let availableSpot = null;
	for (const spot of spots) {
		if (spot.hunterId === hunterId) {
			if (spot.status === SpotStatus.Taken) {
				throw new Error('Hunter already part of hunt');
			} else if (spot.status === SpotStatus.Locked) {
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
		throw new Error('No available spots');
	}

	// Validate the hunter hasn't taken two spots already today.
	const dailyCount = await dailyHuntCount({
		hunterId,
		date,
		omitHuntId: huntId,
		trx,
	});
	if (dailyCount >= HUNT_MAX_PER_DAY) {
		throw new Error('Exceeded max hunts per day');
	}

	return availableSpot;
}

export async function canJoinNewHunt({
	hunterId,
	date = new Date(todayStart()),
	trx = db,
}: {
	hunterId: number;
	date?: Date;
	trx?: Prisma.TransactionClient;
}) {
	const spots = await trx.huntSpot.findMany({
		where: {
			hunterId,
			updatedAt: { gte: date },
		},
	});

	for (const spot of spots) {
		const hunt = await trx.hunt.findUniqueOrThrow({
			where: { id: spot.huntId },
		});

		if (
			hunt.status !== HuntStatus.Active &&
			hunt.status !== HuntStatus.Available
		) {
			continue;
		}

		if (spot.status === SpotStatus.Locked || spot.status === SpotStatus.Taken) {
			return false;
		}
	}

	return true;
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
	const huntersToInvite = await hunterIdsToInvite({
		huntId,
		hunterIds: hunterIds.filter((id) => id !== fromHunterId),
		trx,
	});
	if (!huntersToInvite.length) {
		return [];
	}

	const lockedSpots = [];
	for (const hunterId of huntersToInvite) {
		const slot = await lockHuntSpot({ huntId, hunterId, fromHunterId, trx });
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

	const result = await trx.huntSpot.update({
		where: { id: spot.id, hunterId: null, status: SpotStatus.Empty },
		data: { hunterId, status: SpotStatus.Locked, fromHunterId },
	});
	return result;
}

export async function clearHuntSpot(id: number) {
	await db.huntSpot.update({
		where: { id },
		data: { status: SpotStatus.Empty, hunterId: null, fromHunterId: null },
	});
}

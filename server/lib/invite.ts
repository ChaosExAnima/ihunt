import { HuntStatus, SpotStatus } from '@ihunt/lib/constants';
import { TRPCError } from '@trpc/server';

import { db, Hunter } from './db';
import { huntInLockdown } from './hunt';
import { inviteSendEvent, notifyHunter } from './notify';
import { inviteHuntersToSpots, spotByHunter } from './spot';

export async function inviteHunters(
	huntId: number,
	hunterIds: number[],
	fromHunter: Hunter,
) {
	// Prevent creating invites when hunt is locked down or unavailable.
	const hunt = await db.hunt.findUniqueOrThrow({
		where: { id: huntId },
	});
	if (hunt.status !== HuntStatus.Available || huntInLockdown(hunt)) {
		throw new TRPCError({
			code: 'FORBIDDEN',
			message: 'Hunt cannot have invites',
		});
	}

	const spots = await db.$transaction(async (trx) => {
		const fromHunterSpot = await spotByHunter({
			hunterId: fromHunter.id,
			huntId,
			trx,
		});
		if (fromHunterSpot?.status !== SpotStatus.Taken) {
			throw new TRPCError({
				code: 'FORBIDDEN',
				message: 'You cannot invite for a hunt you are not part of',
			});
		}

		return await inviteHuntersToSpots({
			huntId,
			hunterIds,
			fromHunterId: fromHunter.id,
			trx,
		});
	});

	if (!spots.length) {
		throw new TRPCError({
			code: 'NOT_FOUND',
			message: 'Nobody left to invite today',
		});
	}

	const event = inviteSendEvent({
		fromHunter,
		hunt,
	});
	for (const spot of spots) {
		if (!spot.hunterId) {
			continue;
		}
		await notifyHunter({
			event,
			hunterId: spot.hunterId,
		});
	}

	return spots;
}

import { HuntStatus, SpotStatus } from '@ihunt/lib/constants';
import { huntStatus, idSchemaCoerce } from '@ihunt/lib/schemas';
import { extractIds } from '@ihunt/lib/utils';
import { TRPCError } from '@trpc/server';
import * as z from 'zod';

import { db } from '../lib/db';
import {
	assertHuntsEnabled,
	huntDisplayInclude,
	isHuntsDisabled,
} from '../lib/hunt';
import { huntInLockdown } from '../lib/hunt';
import { huntersFromGroupId } from '../lib/hunter';
import {
	inviteResponseEvent,
	notifyHunter,
	notifyHuntsReload,
} from '../lib/notify';
import { photosFromHunter, uploadPhoto } from '../lib/photo';
import { outputHuntSchema } from '../lib/schema';
import {
	clearHuntSpot,
	hunterIdsByHunt,
	spotByHunter,
	hunterIdsToInvite,
	canJoinNewHunt,
	assertCanJoinHunt,
} from '../lib/spot';
import { router, userProcedure } from '../lib/trpc';

export const huntRouter = router({
	getHuntsBy: userProcedure
		.input(z.object({ status: huntStatus }))
		.output(outputHuntSchema.array())
		.query(
			async ({
				input: { status },
				ctx: {
					hunter: { id: hunterId },
					user: { code },
					admin,
				},
			}) => {
				if (
					!admin &&
					(status === 'cancelled' || status === 'pending')
				) {
					throw new TRPCError({ code: 'FORBIDDEN' });
				}

				if (isHuntsDisabled(code, admin) && status !== 'complete') {
					return [];
				}

				const hunts = await db.hunt.findMany({
					where: {
						status,
						spots:
							status !== 'available'
								? { some: { hunterId } }
								: undefined,
					},
					include: huntDisplayInclude,
					orderBy: { scheduledAt: 'desc' },
				});

				return hunts.map(({ photos, ...hunt }) => ({
					...hunt,
					photos: photosFromHunter(photos, hunterId),
				}));
			},
		),

	canJoinHunts: userProcedure
		.input(z.object({ huntId: idSchemaCoerce.optional() }).optional())
		.query(
			async ({
				ctx: {
					hunter,
					user: { code },
					admin,
				},
				input,
			}) => {
				if (isHuntsDisabled(code, admin)) {
					return false;
				}

				return await canJoinNewHunt({
					hunterId: hunter.id,
					omitHuntId: input?.huntId,
				});
			},
		),

	getOne: userProcedure
		.input(
			z.object({
				huntId: idSchemaCoerce,
			}),
		)
		.output(outputHuntSchema)
		.query(async ({ input: { huntId }, ctx: { hunter } }) => {
			const { photos, ...hunt } = await db.hunt.findUniqueOrThrow({
				where: { id: huntId },
				include: huntDisplayInclude,
			});

			if (
				hunt.status === HuntStatus.Cancelled ||
				hunt.status === HuntStatus.Pending
			) {
				throw new TRPCError({ code: 'NOT_FOUND' });
			}

			const hunterIdsInHunt = await hunterIdsByHunt(huntId);

			// If not available, check if the hunter is part of the hunt.
			if (
				hunt.status !== HuntStatus.Available &&
				!hunterIdsInHunt.includes(hunter.id)
			) {
				throw new TRPCError({ code: 'NOT_FOUND' });
			}

			const hunters = await db.hunter.findMany({
				where: { id: { in: hunterIdsInHunt } },
				include: { avatar: true },
			});

			return {
				...hunt,
				hunters,
				photos: photosFromHunter(photos, hunter.id),
			};
		}),

	join: userProcedure.input(z.object({ huntId: idSchemaCoerce })).mutation(
		async ({
			ctx: {
				hunter: currentHunter,
				user: { code },
				admin,
				req: { log },
			},
			input: { huntId },
		}) => {
			assertHuntsEnabled(code, admin);

			const hunterId = currentHunter.id;

			const spot = await db.$transaction(async (trx) => {
				// Takes a row lock on the hunter until the transaction ends.
				await trx.hunter.update({
					where: { id: hunterId },
					data: { id: hunterId },
				});

				const spot = await assertCanJoinHunt({ huntId, hunterId, trx });
				const result = await trx.huntSpot.updateMany({
					where: {
						id: spot.id,
						OR: [
							{ hunterId: null, status: SpotStatus.Empty },
							{ hunterId, status: SpotStatus.Locked },
						],
					},
					data: { hunterId, status: SpotStatus.Taken },
				});
				if (result.count !== 1) {
					throw new TRPCError({
						code: 'CONFLICT',
						message: 'Spot is no longer available',
					});
				}

				return spot;
			});

			log.info(`${currentHunter.name} accepted hunt with ID ${huntId}`);

			notifyHuntsReload();

			// Notify the inviter.
			if (spot.fromHunterId) {
				const inviter = await db.hunter.findUnique({
					where: { id: spot.fromHunterId },
				});
				if (inviter) {
					const hunt = await db.hunt.findUniqueOrThrow({
						where: { id: huntId },
					});
					await notifyHunter({
						event: inviteResponseEvent({
							fromHunter: currentHunter,
							hunt,
							response: 'accept',
						}),
						hunter: inviter,
					});
				}
			}

			// Get group hunter IDs that can be invited to the hunt.
			let invitees: number[] = [];
			if (currentHunter.groupId) {
				const groupHunters = await huntersFromGroupId(
					currentHunter.groupId,
				);
				const groupHunterIds = extractIds(groupHunters);

				invitees = await hunterIdsToInvite({
					huntId,
					hunterIds: groupHunterIds,
				});
			}

			return {
				accepted: true,
				huntId,
				invitees,
			};
		},
	),

	leave: userProcedure.input(z.object({ huntId: idSchemaCoerce })).mutation(
		async ({
			ctx: {
				hunter,
				user: { code },
				admin,
				req: { log },
			},
			input: { huntId },
		}) => {
			assertHuntsEnabled(code, admin);
			const hunt = await db.hunt.findUniqueOrThrow({
				where: { id: huntId },
			});

			// Handles both leaving a hunt and declining an invite.
			await db.$transaction(async (trx) => {
				// Takes a row lock on the hunter until the transaction ends.
				await trx.hunter.update({
					where: { id: hunter.id },
					data: { id: hunter.id },
				});

				const existingSpot = await spotByHunter({
					hunterId: hunter.id,
					huntId,
					trx,
				});
				if (!existingSpot) {
					throw new TRPCError({
						code: 'BAD_REQUEST',
						message: 'Hunter not part of hunt',
					});
				}

				// Declining an invite is always allowed, leaving is not.
				if (
					existingSpot.status === SpotStatus.Taken &&
					(hunt.status !== HuntStatus.Available ||
						huntInLockdown(hunt))
				) {
					throw new TRPCError({
						code: 'FORBIDDEN',
						message: 'Cannot leave hunt',
					});
				}

				const cleared = await clearHuntSpot({
					id: existingSpot.id,
					hunterId: hunter.id,
					trx,
				});
				if (cleared !== 1) {
					throw new TRPCError({
						code: 'CONFLICT',
						message: 'Spot has changed',
					});
				}
			});

			log.info(`${hunt.name} canceled hunt with ID ${huntId}`);
			notifyHuntsReload();
			return { accepted: false, huntId };
		},
	),

	uploadPhoto: userProcedure
		.input(
			z.instanceof(FormData).transform((fd) =>
				z
					.object({
						huntId: idSchemaCoerce.optional(),
						name: z.string().min(1).optional(),
						photo: z.instanceof(File),
					})
					.parse(Object.fromEntries(fd.entries())),
			),
		)
		.mutation(
			async ({
				ctx: {
					hunter,
					user: { code },
					admin,
				},
				input,
			}) => {
				assertHuntsEnabled(code, admin);

				const { huntId, name, photo } = input;
				const bytes = await photo.bytes();
				const result = await uploadPhoto({
					buffer: bytes,
					hunterId: hunter.id,
					huntId,
					name,
				});

				return { id: result.id };
			},
		),
});

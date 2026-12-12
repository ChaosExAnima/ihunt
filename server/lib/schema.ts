import {
	huntSchema,
	huntStatus,
	idSchema,
	notifyTypeSchema,
	photoHuntSchema,
	spotSchema,
} from '@ihunt/lib/schemas';
import * as z from 'zod';

export const outputSpotSchema = z
	.object({
		status: z.string(),
		updatedAt: z.date(),
		hunterId: idSchema.nullable(),
		fromHunterId: idSchema.nullable(),
	})
	.transform(({ status, updatedAt, hunterId, fromHunterId }) =>
		spotSchema.parse({ state: status, updatedAt, hunterId, fromHunterId }),
	);

export const outputHuntSchema = huntSchema.extend({
	photos: photoHuntSchema.array(),
	spots: outputSpotSchema.array(),
	rating: z.coerce.number().min(0).max(5).default(0),
	status: z.string().transform((status) => huntStatus.parse(status)),
});

export const outputHuntSpotsSchema = outputSpotSchema
	.and(z.object({ huntId: idSchema }))
	.array();

export const subscriptionSchema = z.object({
	endpoint: z.url(),
	expirationTime: z.int().positive().nullish(),
	keys: z.object({
		auth: z.string(),
		p256dh: z.string(),
	}),
});
export type SubscriptionSchema = z.infer<typeof subscriptionSchema>;

export const userSettingsSchema = z.object({
	hideMoney: z.boolean(),
	notifications: z.partialRecord(notifyTypeSchema, z.boolean()),
});

export const userSettingsDatabaseSchema = userSettingsSchema
	.nullable()
	.transform((arg) => arg ?? undefined)
	.default({
		hideMoney: false,
		notifications: {},
	});

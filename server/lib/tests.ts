import { HuntStatus, SpotStatus } from '@ihunt/lib/constants';

import { Hunt, Hunter, HuntSpot } from './db';

export const now = new Date('2026-03-15T12:00:00Z');

export function huntFactory(overrides: Partial<Hunt> = {}): Hunt {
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

export function hunterFactory(overrides: Partial<Hunter> = {}): Hunter {
	return {
		id: 1,
		name: 'Hunter',
		handle: 'hunter',
		alive: true,
		avatarId: null,
		money: 0,
		userId: 42,
		groupId: null,
		bio: null,
		pronouns: null,
		type: null,
		rating: 3,
		...overrides,
	};
}

export function spotFactory(overrides: Partial<HuntSpot> = {}): HuntSpot {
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

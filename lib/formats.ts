import { Currency, HUNT_LOCKDOWN_MINUTES, Locale } from './constants';

// Dates and times
export const SECOND = 1000;
export const MINUTE = SECOND * 60;
export const HOUR = MINUTE * 60;
export const DAY = HOUR * 24;
export const OLD = DAY * 7;

// Lockdown starts before the scheduled time of a hunt.
export function isScheduleLockedDown(scheduledAt?: Date | null) {
	return (
		!!scheduledAt &&
		scheduledAt.getTime() <= Date.now() + HUNT_LOCKDOWN_MINUTES * MINUTE
	);
}

export const currencyFormatter = new Intl.NumberFormat(Locale, {
	currency: Currency,
	maximumFractionDigits: 0,
	style: 'currency',
});

export function dateFormat(date: Date, showMinutes = false) {
	const rt = new Intl.RelativeTimeFormat('en');

	const now = Date.now();
	const diff = now - date.getTime();
	if (diff >= OLD) {
		return 'a while ago';
	} else if (diff >= DAY) {
		return rt.format(-Math.floor(diff / DAY), 'days');
	} else if (diff >= HOUR) {
		return rt.format(-Math.floor(diff / HOUR), 'hours');
	} else if (showMinutes && diff >= MINUTE * 2) {
		return rt.format(-Math.floor(diff / MINUTE), 'minutes');
	}
	return 'recently';
}

export function roundToHalves(input: number) {
	return Math.floor(input * 2) / 2;
}

export function todayStart() {
	return new Date().setHours(0, 0, 0, 0);
}

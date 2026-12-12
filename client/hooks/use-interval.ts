import { SECOND } from '@ihunt/lib/formats';
import { useCallback, useEffect, useState } from 'react';

export function useInterval({
	cb,
	interval = SECOND,
}: {
	cb: () => void;
	interval?: number;
}) {
	useEffect(() => {
		const id = setInterval(cb, interval);
		return () => {
			clearInterval(id);
		};
	}, [cb, interval]);
}

export function useTimeInterval({
	cb,
	interval = SECOND,
}: {
	cb: () => number;
	interval?: number;
}): number {
	const [remainingTime, setRemainingTime] = useState(cb);
	const updateRemainingTime = useCallback(() => {
		setRemainingTime(cb());
	}, [cb]);
	useInterval({ interval, cb: updateRemainingTime });

	return remainingTime;
}

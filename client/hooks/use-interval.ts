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

export function useIntervalState<TValue>(args: {
	cb: () => TValue;
	initial: TValue;
	interval?: number;
}): TValue;
export function useIntervalState<TValue>(args: {
	cb: () => TValue;
	initial?: undefined;
	interval?: number;
}): TValue | null;
export function useIntervalState<TValue>({
	cb,
	initial,
	interval = SECOND,
}: {
	cb: () => TValue;
	initial?: TValue;
	interval?: number;
}) {
	const [value, setValue] = useState<TValue | null>(initial ?? null);
	const updateValue = useCallback(() => {
		setValue(cb());
	}, [cb]);
	useInterval({ cb: updateValue, interval });

	return value;
}

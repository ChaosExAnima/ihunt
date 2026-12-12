import { Entity } from './types';

export function arrayOfLength(length: number): number[] {
	if (length <= 0) {
		return [];
	}
	return [...Array(length).keys()];
}

export function clamp({
	input,
	max,
	min = 0,
}: {
	input: number;
	max: number;
	min?: number;
}) {
	return Math.min(max, Math.max(min, input));
}

export function extractIds<T extends Entity>(obj: T[]): number[] {
	return extractKey(obj, 'id');
}

export function extractKey<
	T extends Record<string, unknown>,
	K extends keyof T = keyof T,
>(obj: T[], key: K) {
	return obj.map(({ [key]: value }) => value);
}

export function idsToEntities(ids?: number[]): Entity[] | undefined {
	if (!ids) {
		return undefined;
	}
	return ids.map((id) => ({ id }));
}

export function entitiesToIdMap<
	TEntity extends Entity,
	TKey extends keyof TEntity,
>(objects: TEntity[], key: TKey) {
	return new Map(objects.map((object) => [object[key], object.id]));
}

export function isDev() {
	if (typeof process !== 'undefined') {
		return process.env.NODE_ENV === 'development';
	}
	return (import.meta as { env?: { DEV?: boolean } }).env?.DEV ?? false;
}

export function isPlainObject(value: unknown): value is object {
	if (typeof value !== 'object' || value === null) return false;

	if (Object.prototype.toString.call(value) !== '[object Object]')
		return false;

	const proto = Object.getPrototypeOf(value) as null | object;
	if (proto === null) return true;

	const Ctor =
		Object.prototype.hasOwnProperty.call(proto, 'constructor') &&
		proto.constructor;
	return (
		typeof Ctor === 'function' &&
		Ctor instanceof Ctor &&
		Function.prototype.call(Ctor) === Function.prototype.call(value)
	);
}

/**
 * Deep merge two objects.
 * @param target
 * @param ...sources
 */
export function mergeDeep<TShape extends Record<string, unknown>>(
	target: TShape,
	...sources: TShape[]
) {
	if (!sources.length) return target;
	const source = sources.shift();

	if (isPlainObject(target) && isPlainObject(source)) {
		for (const key in source) {
			if (isPlainObject(source[key])) {
				if (!target[key]) Object.assign(target, { [key]: {} });
				if (isPlainObject(target[key])) {
					mergeDeep(
						target[key] as Record<string, unknown>,
						source[key] as Record<string, unknown>,
					);
				}
			} else {
				Object.assign(target, { [key]: source[key] });
			}
		}
	}

	return mergeDeep(target, ...sources);
}

export function omit<T extends object, K extends keyof T>(
	obj: T,
	...keys: K[]
): Omit<T, K> {
	const _ = { ...obj };
	keys.forEach((key) => delete _[key]);
	return _;
}

export function toArray<T>(input: T | T[]): T[] {
	return Array.isArray(input) ? input : [input];
}

export const API_BASE_URL: string =
  import.meta.env.VITE_API_BASE_URL ?? 'http://localhost:8000';

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null;
export const isString = (value: unknown): value is string => typeof value === 'string';
export const isNumber = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value);
export const orNull = <T>(value: unknown, is: (v: unknown) => v is T): value is T | null =>
  value === null || is(value);
export const listOf = <T>(value: unknown, is: (v: unknown) => v is T): value is T[] =>
  Array.isArray(value) && value.every(is);

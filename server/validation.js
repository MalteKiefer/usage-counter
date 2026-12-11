export const DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}Z?$/;

export const isNumber = (value) => typeof value === 'number' && Number.isFinite(value);
export const isOptionalNumber = (value) => value == null || isNumber(value);
export const isId = (value) => Number.isSafeInteger(value) && value > 0;

// Date rolls 2026-02-30 over to March, so compare the formatted result with the input.
export function isRealDateTime(value) {
  const wall = value.endsWith('Z') ? value.slice(0, -1) : value;
  const ms = Date.parse(`${wall}:00Z`);
  return !Number.isNaN(ms) && new Date(ms).toISOString().slice(0, 16) === wall;
}

const MINUTE = 60_000;
const MINUTE_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/;
const formatters = new Map();
const offsetsByDay = new Map();

function formatter(timeZone) {
  if (!formatters.has(timeZone)) {
    const value = new Intl.DateTimeFormat('en-CA', {
      timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    });
    if (formatters.size >= 256) formatters.clear();
    formatters.set(timeZone, value);
  }
  return formatters.get(timeZone);
}

export function validTimeZone(value) {
  if (typeof value !== 'string' || value.length > 100 || !/^[A-Za-z][A-Za-z0-9_+/-]*$/.test(value)) return false;
  try {
    formatter(value);
    return true;
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    return false;
  }
}

export function wallNow(timeZone, date = new Date()) {
  const values = {};
  for (const { type, value } of formatter(timeZone).formatToParts(date)) values[type] = value;
  return `${values.year.padStart(4, '0')}-${values.month}-${values.day}T${values.hour}:${values.minute}`;
}

export function formatObservation(value, timeZone) {
  if (!value.endsWith('Z')) return value;
  return timeZone ? wallNow(timeZone, new Date(value)) : value.slice(0, -1);
}

// Sample both sides of possible UTC offset changes, then check every candidate against the wall-clock input.
export function observationChoices(wall, timeZone) {
  if (!MINUTE_PATTERN.test(wall)) return [];
  const apparent = Date.parse(`${wall}Z`);
  if (!Number.isFinite(apparent) || new Date(apparent).toISOString().slice(0, 16) !== wall) return [];
  if (!timeZone) return [`${wall}Z`];
  const key = `${timeZone}:${wall.slice(0, 10)}`;
  let offsets = offsetsByDay.get(key);
  if (!offsets) {
    offsets = new Set();
    const day = Date.parse(`${wall.slice(0, 10)}T12:00Z`);
    for (const hours of [-36, 0, 36]) {
      const sample = day + hours * 60 * MINUTE;
      offsets.add(Date.parse(wallNow(timeZone, new Date(sample)) + 'Z') - sample);
    }
    if (offsetsByDay.size >= 4096) offsetsByDay.clear();
    offsetsByDay.set(key, offsets);
  }
  return [...offsets]
    .map((offset) => apparent - offset)
    .filter((candidate) => wallNow(timeZone, new Date(candidate)) === wall)
    .sort((a, b) => a - b)
    .map((candidate) => new Date(candidate).toISOString().slice(0, 16) + 'Z');
}

// Legacy rows keep the recorded wall time. When a property zone is known, use the earlier
// candidate only for ordering at a repeated time and keep impossible legacy wall times intact.
export function chronologyKey(value, timeZone) {
  if (value.endsWith('Z')) return Date.parse(value);
  if (!timeZone) return Date.parse(value + 'Z');
  return Date.parse(observationChoices(value, timeZone)[0] ?? (value + 'Z'));
}

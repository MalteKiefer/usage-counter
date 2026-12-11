import { localWallMs, wallMs } from '../src/lib/derive.js';
import { observationChoices } from '../src/lib/time.js';
import { CURRENCIES } from '../src/lib/locale.js';
import { DENSITY_RANGE, isTankMeter, SERIAL_KINDS, supportsUtilityTariff, TANK_UNITS } from '../src/lib/meters.js';
import { isNumber, isOptionalNumber, isRealDateTime, DATE_TIME } from './validation.js';

export const MAX_VALUE = 100_000;
const FUTURE_TOLERANCE_MS = 5 * 60_000;
const SERIAL_PATTERN = /^[A-Za-z0-9 ./-]+$/;

// A validation problem: a stable code the client translates, plus the values its message needs.
export const problem = (code, params) => ({ code, params });

// Measure the current minute in the browser's zone using the server's clock.
export function readingWallNow(timeZone, now = new Date()) {
  if (timeZone) {
    try {
      const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
      }).formatToParts(now);
      const { year, month, day, hour, minute } = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
      return wallMs(`${year}-${month}-${day}T${hour}:${minute}`);
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
    }
  }
  return localWallMs(now);
}

// Shared by the API and the restore, so both accept exactly the same data. Each check returns a problem or null.

export function observationInput(value, timeZone) {
  if (!timeZone || typeof value !== 'string' || value.endsWith('Z') || !isRealDateTime(value)) return { value };
  const choices = observationChoices(value, timeZone);
  if (!choices.length) return { error: problem('date.gap') };
  if (choices.length > 1) return { error: problem('date.ambiguous') };
  return { value: choices[0] };
}

export function dateTimeError(value, nowWall = localWallMs()) {
  if (typeof value !== 'string' || !DATE_TIME.test(value) || !isRealDateTime(value)) {
    return problem('date.invalid');
  }
  const cutoff = value.endsWith('Z') ? Date.now() : nowWall;
  if (wallMs(value) > cutoff + FUTURE_TOLERANCE_MS) {
    return problem('date.future');
  }
  return null;
}

export function noteError(note) {
  if (note !== undefined && (typeof note !== 'string' || note.length > 200)) {
    return problem('note.tooLong', { max: 200 });
  }
  return null;
}

export function nameError(name) {
  if (typeof name !== 'string' || name.includes('\0') || name.trim().length < 1 || name.length > 100) {
    return problem('name.invalid', { min: 1, max: 100 });
  }
  return null;
}

export function tankSizeError(size) {
  if (size != null && (!isNumber(size) || size <= 0 || size > MAX_VALUE)) {
    return problem('tankSize.range', { max: MAX_VALUE });
  }
  return null;
}

// Meter numbers are shown and printed, so only plain characters are accepted.
export function serialError(serial, kind) {
  if (serial == null) return null;
  if (typeof serial !== 'string' || serial.trim().length > 50) return problem('serial.tooLong', { max: 50 });
  const value = serial.trim();
  if (value === '') return null;
  if (!SERIAL_PATTERN.test(value)) return problem('serial.chars');
  if (!SERIAL_KINDS.includes(kind)) return problem('serial.kind');
  return null;
}

export function tankError(size, kind) {
  if (size == null) return null;
  if (kind !== 'oil' && kind !== 'gas') return problem('tank.kind');
  return tankSizeError(size);
}

// Oil tanks are always litres. Gas tanks can be litres or kilograms.
export function tankUnitError(unit, kind) {
  if (unit === undefined || unit === null) return null;
  if (!TANK_UNITS.includes(unit)) return problem('tankUnit.invalid');
  if (unit !== 'l' && kind !== 'gas') return problem('tankUnit.gasOnly');
  return null;
}

// Kilograms per litre of LPG. Only gas tanks have one; it converts between litres and kilograms.
export function densityError(density, kind) {
  if (density === undefined || density === null) return null;
  if (kind !== 'gas') return problem('density.gasOnly');
  if (!isNumber(density) || density < DENSITY_RANGE.min || density > DENSITY_RANGE.max) {
    return problem('density.range', DENSITY_RANGE);
  }
  return null;
}

const gasTariffFields = {
  pricePerKwh: [0, 100],
  annualBasePrice: [0, MAX_VALUE],
  calorificValue: [1, 25],
  conditionNumber: [0.1, 2],
};

function validTariffDate(value) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && isRealDateTime(`${value}T00:00`);
}

export function gasTariffError(tariff, meter) {
  if (tariff === null) return null;
  if (meter.kind !== 'gas' || isTankMeter(meter)) return problem('gasTariff.meter');
  if (typeof tariff !== 'object' || !tariff || Array.isArray(tariff) ||
    Object.keys(tariff).length !== Object.keys(gasTariffFields).length + 1 ||
    !validTariffDate(tariff.validFrom)) {
    return problem('gasTariff.invalid');
  }
  for (const [field, [min, max]] of Object.entries(gasTariffFields)) {
    const value = tariff[field];
    if (!isNumber(value) || value < min || value > max) return problem('gasTariff.invalid');
  }
  return null;
}

const utilityPriceFields = ['pricePerUnit', 'annualBasePrice'];
const wastewaterPriceFields = ['wastewaterPricePerM3', 'wastewaterAnnualBasePrice'];
const utilityTariffFields = [...utilityPriceFields, ...wastewaterPriceFields, 'validFrom'];

export function utilityTariffError(tariff, meter) {
  if (tariff === null) return null;
  if (!supportsUtilityTariff(meter)) return problem('utilityTariff.meter');
  if (!tariff || typeof tariff !== 'object' || Array.isArray(tariff) ||
    Object.keys(tariff).some((field) => !utilityTariffFields.includes(field)) || !validTariffDate(tariff.validFrom)) {
    return problem('utilityTariff.invalid');
  }
  for (const field of utilityPriceFields) {
    if (!isNumber(tariff[field]) || tariff[field] < 0 || tariff[field] > MAX_VALUE) {
      return problem('utilityTariff.invalid');
    }
  }
  const wastewaterLimit = meter.kind === 'water' ? MAX_VALUE : 0;
  for (const field of wastewaterPriceFields) {
    if (Object.hasOwn(tariff, field) && (!isNumber(tariff[field]) || tariff[field] < 0 || tariff[field] > wastewaterLimit)) {
      return problem('utilityTariff.invalid');
    }
  }
  return null;
}

export function serializeUtilityTariff(tariff) {
  if (tariff == null) return null;
  return JSON.stringify({ wastewaterPricePerM3: 0, wastewaterAnnualBasePrice: 0, ...tariff });
}

export function validateReading({ read_at, meter, tank_level, note }, meterRow, nowWall) {
  const dateError = dateTimeError(read_at, nowWall);
  if (dateError) return dateError;
  if (!isNumber(meter) || meter < 0) return problem('reading.meterInvalid');
  if (tank_level != null) {
    if (!isTankMeter(meterRow)) return problem('reading.gaugeNeedsTank');
    const tankSize = meterRow.tank_size;
    if (!isNumber(tank_level) || tank_level < 0 || (tankSize != null && tank_level > tankSize)) {
      return problem('reading.gaugeInvalid');
    }
  }
  return noteError(note);
}

export function validateTankLevel({ read_at, level, note }, tankSize, nowWall) {
  const dateError = dateTimeError(read_at, nowWall);
  if (dateError) return dateError;
  if (!isNumber(level) || level < 0 || (tankSize != null && level > tankSize)) {
    return problem('tankLevel.invalid');
  }
  return noteError(note);
}

export function validateRefill({ filled_at, meter, liters, total_eur, currency, level_after, note }, tankSize, nowWall) {
  const dateError = dateTimeError(filled_at, nowWall);
  if (dateError) return dateError;
  if (!isOptionalNumber(meter) || (meter ?? 0) < 0) return problem('refill.meterInvalid');
  if (!isNumber(liters) || liters <= 0 || liters > MAX_VALUE) {
    return problem('refill.amount', { max: MAX_VALUE });
  }
  if (!isOptionalNumber(total_eur) || (total_eur ?? 0) < 0) return problem('refill.price');
  if (currency != null && !CURRENCIES.includes(currency)) return problem('refill.currency');
  if (!isOptionalNumber(level_after) || (level_after ?? 0) < 0) return problem('refill.level');
  if (level_after != null && tankSize != null && level_after > tankSize) {
    return problem('refill.levelAboveTank');
  }
  return noteError(note);
}

// Counter only goes up: a value must fit between the readings before and after it.
export function neighbourError(prev, next, meter) {
  if (prev && meter < prev.meter) return problem('reading.belowPrevious', { previous: prev.meter });
  if (next && meter > next.meter) return problem('reading.aboveNext', { next: next.meter });
  return null;
}

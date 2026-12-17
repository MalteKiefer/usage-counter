export const isWoodFuel = (kind) => kind === 'pellets' || kind === 'firewood';

// Stocks and tanks both accept deliveries and observed levels. Only LPG requires a capacity.
export function isTankMeter(meter) {
  return meter.kind === 'oil' || isWoodFuel(meter.kind) || (meter.kind === 'gas' && meter.tank_size != null);
}

export const METER_KINDS = ['oil', 'water', 'power', 'gas', 'pellets', 'firewood'];

export function supportsUtilityTariff(meter) {
  return meter.sub_of == null && ['power', 'water', 'pellets', 'firewood'].includes(meter.kind);
}

// Meter kinds that carry a serial number and kinds that can have a tank.
export const SERIAL_KINDS = ['water', 'power', 'gas'];
export const TANK_KINDS = ['oil', 'gas', 'pellets', 'firewood'];
export const TANK_UNITS = ['l', 'kg', 'rm'];

export function storageUnit(kind, gasUnit = 'l') {
  if (kind === 'pellets') return 'kg';
  if (kind === 'firewood') return 'rm';
  return kind === 'gas' ? gasUnit : 'l';
}

// Density of LPG in kilograms per litre, used when a gas tank has none of its own. Propane and butane mixes are about 0.5 to 0.55.
export const DEFAULT_LPG_DENSITY = 0.54;
export const DENSITY_RANGE = { min: 0.3, max: 1 };

// Converts a tank size between litres and kilograms with a density in kg per litre.
export function convertTank(size, fromUnit, density) {
  return fromUnit === 'kg' ? size / density : size * density;
}

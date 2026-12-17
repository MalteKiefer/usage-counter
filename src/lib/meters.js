export const isWoodFuel = (kind) => kind === 'pellets' || kind === 'firewood';

// Stocks and tanks both accept deliveries and observed levels. Only LPG requires a capacity.
export function isTankMeter(meter) {
  return meter.kind === 'oil' || isWoodFuel(meter.kind) || (meter.kind === 'gas' && meter.tank_size != null);
}

// Each kWh register is cumulative. Grid, generation and output readings must stay separate.
export const KWH_KINDS = ['power', 'pv', 'feedin', 'heatpump', 'heat_output', 'solarthermal'];
export const METER_KINDS = ['oil', 'water', ...KWH_KINDS, 'gas', 'pellets', 'firewood'];

export function meterFlow(kind) {
  if (kind === 'power') return 'import';
  if (kind === 'feedin') return 'export';
  if (kind === 'pv' || kind === 'heat_output' || kind === 'solarthermal') return 'yield';
  return 'usage';
}

export const flowLabel = (kind) => 'col.' + meterFlow(kind);

export function companionRegisters(meter, meters) {
  if (!KWH_KINDS.includes(meter.kind)) return [];
  return meters.filter((item) => item.id !== meter.id && item.object_id === meter.object_id && KWH_KINDS.includes(item.kind));
}

export function supportsUtilityTariff(meter) {
  return meter.sub_of == null && (KWH_KINDS.includes(meter.kind) || meter.kind === 'water' || isWoodFuel(meter.kind));
}

// Meter kinds that carry a serial number and kinds that can have a tank.
export const SERIAL_KINDS = ['water', ...KWH_KINDS, 'gas'];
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

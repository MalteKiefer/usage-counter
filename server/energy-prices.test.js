import { test } from 'node:test';
import assert from 'node:assert/strict';
import { crc32 } from 'node:zlib';
import { createEnergyPriceReader } from './energy-prices.js';

const DAY = 86_400_000;
const MINUTE = 60_000;
const NS = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const NOW = Date.parse('2026-12-11T12:00:00Z');

function archive(files) {
  const members = [];
  const directory = [];
  let offset = 0;
  for (const [file, text] of Object.entries(files)) {
    const name = Buffer.from(file);
    const contents = Buffer.from(text);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(crc32(contents), 14);
    local.writeUInt32LE(contents.length, 18);
    local.writeUInt32LE(contents.length, 22);
    local.writeUInt16LE(name.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    local.copy(central, 6, 4, 28);
    central.writeUInt32LE(offset, 42);
    members.push(local, name, contents);
    directory.push(central, name);
    offset += local.length + name.length + contents.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(members.length / 3, 8);
  end.writeUInt16LE(members.length / 3, 10);
  end.writeUInt32LE(Buffer.concat(directory).length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...members, ...directory, end]);
}

function bulletin({ serial = 46363, price = 1592.90, unit = '1000 l', prefix = '' } = {}) {
  const strings = ['in EUR', 'Heating gas oil Heizöl', unit, 'Austria', 'Germany'];
  return archive({
    'xl/workbook.xml': `<workbook xmlns="${NS}"><sheets><sheet name="Sheet1"/></sheets></workbook>`,
    'xl/sharedStrings.xml': `${prefix}<sst xmlns="${NS}">${strings.map((text) => `<si><t>${text}</t></si>`).join('')}</sst>`,
    'xl/worksheets/sheet1.xml': `<worksheet xmlns="${NS}"><sheetData>
      <row r="1"><c r="A1" t="s"><v>0</v></c><c r="C1" t="s"><v>1</v></c></row>
      <row r="2"><c r="A2"><v>${serial}</v></c><c r="C2" t="s"><v>2</v></c></row>
      <row r="3"><c r="A3" t="s"><v>3</v></c><c r="C3"><v>1600</v></c></row>
      <row r="4"><c r="A4" t="s"><v>4</v></c><c r="C4"><v>${price}</v></c><c r="D4"><v>2101</v></c></row>
    </sheetData></worksheet>`,
  });
}

function eurostat() {
  const codes = { freq: 'S', siec: 'G3000', nrg_cons: 'GJ20-199', unit: 'KWH', tax: 'I_TAX', currency: 'EUR', geo: 'DE' };
  const id = [...Object.keys(codes), 'time'];
  const dimension = Object.fromEntries(Object.entries(codes).map(([field, value]) => [field, { category: { index: { [value]: 0 } } }]));
  dimension.time = { category: { index: { '2025-S1': 0, '2026-S1': 1, '2026-S2': 2 } } };
  return { id, dimension, size: [1, 1, 1, 1, 1, 1, 1, 3], value: { 0: 0.1216, 1: 0.1156, 2: 99 } };
}

function fixture({ oil = () => bulletin(), gas = eurostat } = {}) {
  let time = NOW;
  const calls = [];
  const read = createEnergyPriceReader({
    now: () => time,
    fetcher: async (target, options) => {
      const url = new URL(target);
      calls.push(url.hostname);
      assert.equal(options.redirect, 'error');
      assert.ok(options.signal instanceof AbortSignal);
      if (url.hostname === 'energy.ec.europa.eu') return new Response(oil());
      assert.equal(url.hostname, 'ec.europa.eu');
      for (const [field, value] of Object.entries({ geo: 'DE', tax: 'I_TAX', unit: 'KWH', currency: 'EUR', nrg_cons: 'GJ20-199' })) {
        assert.equal(url.searchParams.get(field), value);
      }
      return Response.json(gas());
    },
  });
  return { read, advance: (elapsed) => { time += elapsed; }, calls };
}

test('reads the German oil row and the latest complete Eurostat period', async () => {
  const { read, calls } = fixture();
  const prices = await read();
  assert.deepEqual(prices, {
    oil: {
      price: 1.5929, unit: 'l', period: '2026-12-07', stale: false,
      source: 'European Commission · Weekly Oil Bulletin',
      sourceUrl: 'https://energy.ec.europa.eu/data-and-analysis/weekly-oil-bulletin_en',
    },
    gas: {
      price: 0.1156, unit: 'kWh', period: '2026-S1', stale: false, source: 'Eurostat',
      sourceUrl: 'https://ec.europa.eu/eurostat/databrowser/view/NRG_PC_202/default/table?lang=en',
    },
  });
  await read();
  assert.deepEqual(calls, ['energy.ec.europa.eu', 'ec.europa.eu']);
});

test('coalesces requests, retains the last quote on errors and retries after backoff', async () => {
  let offline = false;
  const { read, calls, advance } = fixture({ oil: () => {
    if (offline) throw new Error('Maintenance');
    return bulletin();
  } });
  await Promise.all([read(), read(), read()]);
  assert.equal(calls.length, 2);
  offline = true;
  advance(6 * 60 * MINUTE);
  const stale = await read();
  assert.equal(stale.oil.price, 1.5929);
  assert.equal(stale.oil.stale, true);
  assert.equal(stale.gas.stale, false);
  assert.equal(calls.length, 4);
  await read();
  assert.equal(calls.length, 4);
  advance(15 * MINUTE);
  offline = false;
  assert.equal((await read()).oil.stale, false);
  assert.equal(calls.length, 5);
});

test('labels older valid publication dates as stale even when upstream responds', async () => {
  const { read } = fixture({ oil: () => bulletin({ serial: 46363 - 30 }) });
  assert.equal((await read()).oil.stale, true);
});

test('backs off on an invalid bulletin and keeps the separate gas comparison', async () => {
  for (const oil of [
    () => bulletin({ unit: '1 l' }),
    () => bulletin({ serial: 46363 + 20 }),
    () => bulletin({ prefix: '<!DOCTYPE sst []>' }),
    () => Buffer.alloc(129 * 1024),
  ]) {
    const { read, calls } = fixture({ oil });
    assert.equal((await read()).oil, null);
    assert.equal((await read()).gas.price, 0.1156);
    assert.equal(calls.length, 2);
  }
});

test('ignores a newer missing Eurostat observation and rejects the wrong consumption band', async () => {
  const missing = eurostat();
  delete missing.value[1];
  assert.equal((await fixture({ gas: () => missing }).read()).gas.period, '2025-S1');
  const wrongBand = eurostat();
  wrongBand.dimension.nrg_cons.category.index = { GJ_LT20: 0 };
  assert.equal((await fixture({ gas: () => wrongBand }).read()).gas, null);
});

test('does not replace a more recent price with an older publication', async () => {
  let serial = 46363;
  const { read, advance } = fixture({ oil: () => bulletin({ serial }) });
  await read();
  serial -= 7;
  advance(DAY);
  const quote = (await read()).oil;
  assert.equal(quote.period, '2026-12-07');
  assert.equal(quote.stale, true);
});

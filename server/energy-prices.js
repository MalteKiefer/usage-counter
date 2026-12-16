import { DOMParser } from '@xmldom/xmldom';
import yauzl from 'yauzl';

const DAY = 86_400_000;
const REFRESH_INTERVAL = 6 * 60 * 60 * 1000;
const RETRY_INTERVAL = 15 * 60 * 1000;
const REQUEST_TIMEOUT = 5000;
const MAX_DOWNLOAD = 128 * 1024;
const MAX_XML = 256 * 1024;
const XLSX_NS = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const OIL_SOURCE = 'https://energy.ec.europa.eu/data-and-analysis/weekly-oil-bulletin_en';
// The Commission replaces the file at this document ID on each weekly publication.
const OIL_DOWNLOAD = 'https://energy.ec.europa.eu/document/download/264c2d0f-f161-4ea3-a777-78faae59bea0_en';
const GAS_FILTERS = { freq: 'S', siec: 'G3000', nrg_cons: 'GJ20-199', unit: 'KWH', tax: 'I_TAX', currency: 'EUR', geo: 'DE' };
const GAS_DOWNLOAD = `https://ec.europa.eu/eurostat/api/dissemination/statistics/1.0/data/nrg_pc_202?${new URLSearchParams({ ...GAS_FILTERS, lang: 'en', lastTimePeriod: '4' })}`;
const GAS_SOURCE = 'https://ec.europa.eu/eurostat/databrowser/view/NRG_PC_202/default/table?lang=en';

async function readBytes(stream, limit) {
  const chunks = [];
  let length = 0;
  for await (const chunk of stream) {
    length += chunk.byteLength;
    if (length > limit) throw new Error('Public price feed exceeded its size limit.');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, length);
}

async function download(fetcher, url) {
  const response = await fetcher(url, { signal: AbortSignal.timeout(REQUEST_TIMEOUT), redirect: 'error' });
  if (!response.ok || !response.body || Number(response.headers.get('content-length')) > MAX_DOWNLOAD) {
    await response.body?.cancel();
    throw new Error('Public price feed was unavailable or exceeded its size limit.');
  }
  return readBytes(response.body, MAX_DOWNLOAD);
}

function elements(node, name) {
  return Array.from(node?.getElementsByTagNameNS(XLSX_NS, name) ?? []);
}

function parseXml(bytes, documentType) {
  const xml = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  if (/<!\s*(?:DOCTYPE|ENTITY)/i.test(xml)) throw new Error('Unexpected XML declaration in oil bulletin.');
  const document = new DOMParser({ errorHandler: () => { throw new Error('Invalid oil bulletin XML.'); } })
    .parseFromString(xml, 'application/xml').documentElement;
  if (document?.namespaceURI !== XLSX_NS || document.localName !== documentType) {
    throw new Error('Unexpected oil bulletin workbook format.');
  }
  return document;
}

async function worksheets(bytes) {
  const zip = await yauzl.fromBufferPromise(bytes, { validateEntrySizes: true, strictFileNames: true });
  const selected = new Map([
    ['xl/workbook.xml', 'workbook'],
    ['xl/sharedStrings.xml', 'sst'],
    ['xl/worksheets/sheet1.xml', 'worksheet'],
  ]);
  const documents = {};
  try {
    if (zip.entryCount > 64) throw new Error('Unexpected oil bulletin archive.');
    for await (const entry of zip.eachEntry()) {
      const type = selected.get(entry.fileName);
      if (!type) continue;
      if (documents[type] || entry.uncompressedSize > MAX_XML) throw new Error('Unexpected oil bulletin archive entry.');
      const stream = await zip.openReadStreamPromise(entry);
      documents[type] = parseXml(await readBytes(stream, MAX_XML), type);
    }
  } finally {
    zip.close();
  }
  if (!documents.worksheet || !documents.workbook) throw new Error('Oil bulletin workbook is incomplete.');
  return documents;
}

function cellValue(cell, strings) {
  const type = cell.getAttribute('t');
  if (type === 'inlineStr') return elements(cell, 't').map((part) => part.textContent).join('').trim();
  const raw = elements(cell, 'v')[0]?.textContent.trim();
  if (type === 's') return /^\d+$/.test(raw) ? strings[Number(raw)] : undefined;
  if (raw && (!type || type === 'n')) return Number(raw);
}

async function oilPrice(fetcher, now) {
  const { worksheet, workbook, sst } = await worksheets(await download(fetcher, OIL_DOWNLOAD));
  if (elements(workbook, 'sheet').length !== 1) throw new Error('Unexpected oil bulletin worksheet count.');
  const strings = elements(sst, 'si').map((cell) => elements(cell, 't').map((part) => part.textContent).join('').trim());
  const cells = new Map(elements(worksheet, 'c').map((cell) => [cell.getAttribute('r'), cellValue(cell, strings)]));
  const headings = [...cells].filter(([ref, value]) => /^[A-Z]+1$/.test(ref) && typeof value === 'string' && /\bHeating gas oil\b/i.test(value));
  const countryRows = [...cells].filter(([ref, value]) => /^A\d+$/.test(ref) && value === 'Germany');
  if (cells.get('A1') !== 'in EUR' || headings.length !== 1 || countryRows.length !== 1) {
    throw new Error('Oil bulletin price series was not found.');
  }
  const column = headings[0][0].slice(0, -1);
  const row = countryRows[0][0].slice(1);
  const price = cells.get(column + row) / 1000;
  const serial = cells.get('A2');
  const date1904 = elements(workbook, 'workbookPr')[0]?.getAttribute('date1904');
  const epoch = date1904 === '1' || date1904 === 'true' ? Date.UTC(1904, 0, 1) : Date.UTC(1899, 11, 30);
  const day = epoch + serial * DAY;
  if (cells.get(column + '2') !== '1000 l' || !Number.isFinite(price) || price <= 0 ||
      !Number.isSafeInteger(serial) || day < Date.UTC(2000, 0, 1) || day > now()) {
    throw new Error('Oil bulletin has no valid German consumer price.');
  }
  return {
    price,
    unit: 'l',
    period: new Date(day).toISOString().slice(0, 10),
    source: 'European Commission · Weekly Oil Bulletin',
    sourceUrl: OIL_SOURCE,
    staleAt: day + 21 * DAY,
  };
}

async function gasPrice(fetcher, now) {
  const data = JSON.parse((await download(fetcher, GAS_DOWNLOAD)).toString('utf8'));
  const dimensions = [...Object.keys(GAS_FILTERS), 'time'];
  const times = data?.dimension?.time?.category?.index;
  const timeSize = data?.size?.[dimensions.length - 1];
  if (!times || !Number.isInteger(timeSize) || timeSize < 1 ||
      !dimensions.every((name, index) => data.id?.[index] === name) ||
      !Object.entries(GAS_FILTERS).every(([name, value], index) =>
        data.size?.[index] === 1 && data.dimension?.[name]?.category?.index?.[value] === 0)) {
    throw new Error('Unexpected Eurostat gas price series.');
  }
  // With every other dimension fixed, JSON-stat indices are the time indices.
  for (const [period, index] of Object.entries(times).sort(([a], [b]) => b.localeCompare(a))) {
    if (!/^20\d{2}-S[12]$/.test(period) || !Number.isInteger(index) || index < 0 || index >= timeSize) continue;
    const end = Date.UTC(Number(period.slice(0, 4)), period.endsWith('1') ? 6 : 12, 1);
    const price = data.value?.[index];
    if (end > now() || !Number.isFinite(price) || price <= 0) continue;
    return {
      price,
      unit: 'kWh',
      period,
      source: 'Eurostat',
      sourceUrl: GAS_SOURCE,
      staleAt: end + 365 * DAY,
    };
  }
  throw new Error('Eurostat has no valid German gas price.');
}

function cachedPrice(source, load, now) {
  let lastSuccess = null;
  let quote = null;
  let nextAttempt = 0;
  let failed = false;
  let pending;
  return async function currentPrice() {
    if (now() >= nextAttempt) {
      pending ??= load().then((result) => {
        if (quote && result.period < quote.period) throw new Error('Public price feed returned an older period.');
        quote = result;
        failed = false;
        lastSuccess = now();
        nextAttempt = lastSuccess + REFRESH_INTERVAL;
      }).catch(() => {
        failed = true;
        nextAttempt = now() + RETRY_INTERVAL;
      }).finally(() => {
        pending = null;
        const stale = failed || now() >= quote.staleAt;
        console.log(JSON.stringify({ event: 'prices.refresh', source, period: quote?.period ?? null,
          lastSuccess, stale, failed, level: stale ? 'warn' : 'info' }));
      });
      await pending;
    }
    if (!quote) return null;
    const { staleAt, ...fields } = quote;
    return { ...fields, stale: failed || now() >= staleAt };
  };
}

export function createEnergyPriceReader({ fetcher = globalThis.fetch, now = Date.now } = {}) {
  const oil = cachedPrice('oil', () => oilPrice(fetcher, now), now);
  const gas = cachedPrice('gas', () => gasPrice(fetcher, now), now);
  return async function readEnergyPrices() {
    const [oilQuote, gasQuote] = await Promise.all([oil(), gas()]);
    return { oil: oilQuote, gas: gasQuote };
  };
}

export const getEnergyPrices = createEnergyPriceReader();

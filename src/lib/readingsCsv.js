const HEADERS = 'meter_id,read_at,meter,note';
const NUMBER = /^\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i;
const FORMULA_START = /^\s*['=+\-@＝＋－＠]/u;

export async function readCsvFile(file) {
  if (file.size > 250 * 1024) throw new Error('csv.limit');
  const rows = parseReadingCsv(await file.text());
  if (new TextEncoder().encode(JSON.stringify({ rows })).length > 500 * 1024) throw new Error('csv.limit');
  return rows;
}

export function parseReadingCsv(input) {
  const csv = input.replace(/^\uFEFF/, '');
  const firstLine = csv.indexOf('\n');
  const header = csv.slice(0, firstLine).trimEnd();
  const quotedHeader = HEADERS.split(',').map((field) => `"${field}"`).join(',');
  if (firstLine < 0 || ![HEADERS, quotedHeader].includes(header)) {
    throw new Error('csv.header');
  }

  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  let closedQuote = false;

  function endField() {
    row.push(field);
    field = '';
    closedQuote = false;
  }

  function endRow() {
    endField();
    if (row.length === 1 && row[0] === '') {
      row = [];
      return;
    }
    const [id, readAt, value, note] = row;
    if (row.length !== 4 || !/^\d+$/.test(id) || !NUMBER.test(value)
      || !Number.isSafeInteger(Number(id)) || !Number.isFinite(Number(value))) {
      throw new Error('csv.format');
    }
    const text = note.startsWith("'") && FORMULA_START.test(note.slice(1)) ? note.slice(1) : note;
    rows.push({ meter_id: Number(id), read_at: readAt, meter: Number(value), note: text });
    if (rows.length > 500) throw new Error('csv.limit');
    row = [];
  }

  for (let index = firstLine + 1; index < csv.length; index += 1) {
    const char = csv[index];
    if (quoted) {
      if (char === '"' && csv[index + 1] === '"') {
        field += '"';
        index += 1;
      } else if (char === '"') {
        quoted = false;
        closedQuote = true;
      } else {
        field += char;
      }
    } else if (char === ',') {
      endField();
    } else if (char === '\n' || char === '\r') {
      endRow();
      if (char === '\r' && csv[index + 1] === '\n') index += 1;
    } else if (char === '"' && field === '' && !closedQuote) {
      quoted = true;
    } else if (char === '"' || closedQuote) {
      throw new Error('csv.format');
    } else {
      field += char;
    }
  }
  if (quoted) throw new Error('csv.format');
  endRow();
  if (rows.length === 0) throw new Error('csv.empty');
  return rows;
}

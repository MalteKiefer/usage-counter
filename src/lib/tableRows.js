function searchText(value, locale) {
  return String(value ?? '').normalize('NFKC').toLocaleLowerCase(locale)
    .normalize('NFD').replace(/\p{M}/gu, '').replaceAll('ß', 'ss');
}

function missing(value) {
  return value == null || value === '' || (typeof value === 'number' && !Number.isFinite(value));
}

export function prepareTableRows(rows, columns, { filters = {}, sort, locale } = {}) {
  const criteria = columns.flatMap((column) => {
    const query = filters[column.key]?.trim();
    return query ? [{ column, query: searchText(query, locale) }] : [];
  });
  const matching = criteria.length ? rows.filter((row) => criteria.every(({ column, query }) => {
    const value = column.value(row);
    const display = column.text ? column.text(row) : value;
    return searchText(display, locale).includes(query) ||
      (column.key !== 'date' && typeof value === 'number' && String(value).includes(query));
  })) : rows;

  const column = sort && columns.find(({ key }) => key === sort.key);
  if (!column) return matching;

  const collator = new Intl.Collator(locale, { numeric: true, sensitivity: 'base' });
  const direction = sort.direction === 'desc' ? -1 : 1;
  return matching.map((row) => ({ row, value: column.value(row) })).sort((a, b) => {
    if (missing(a.value)) return missing(b.value) ? 0 : 1;
    if (missing(b.value)) return -1;
    const comparison = column.compare ? column.compare(a.value, b.value, collator)
      : typeof a.value === 'number' && typeof b.value === 'number' ? a.value - b.value
      : collator.compare(String(a.value), String(b.value));
    return direction * comparison;
  }).map(({ row }) => row);
}

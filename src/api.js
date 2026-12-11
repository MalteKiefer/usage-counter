// An error the server answered with: a code and the values for its message.
export class ApiError extends Error {
  constructor(code, params) {
    super(code);
    this.code = code;
    this.params = params;
  }
}

let dataGeneration;
const DATA_GENERATION = 'X-Data-Generation';

async function request(url, options, read = (res) => res.json()) {
  const dataRequest = !['/api/session', '/api/me/preferences', '/auth/logout'].includes(url);
  const headers = new Headers(options?.headers);
  if (dataRequest && dataGeneration) headers.set(DATA_GENERATION, dataGeneration);
  const res = await fetch(url, { ...options, headers });
  const generation = res.headers.get(DATA_GENERATION);
  // A page must keep its original data identity. An unrelated refresh cannot authorize stale IDs.
  if (url === '/api/objects' && !options?.method && res.ok && !dataGeneration) dataGeneration = generation;
  const replacingGeneration = url === '/api/restore?confirm=replace' ||
    (url === '/api/water-migration' && options?.method === 'POST' && res.ok);
  if (dataRequest && !replacingGeneration && generation && dataGeneration && generation !== dataGeneration) {
    window.dispatchEvent(new Event('usage-data-stale'));
    throw new ApiError('data.stale');
  }
  if (res.status === 204) return null;
  if (!res.ok) {
    const body = await res.json().catch(() => null);
    if (body?.error === 'data.stale') window.dispatchEvent(new Event('usage-data-stale'));
    throw new ApiError(body?.error ?? 'http.status', { status: res.status, ...body?.params });
  }
  return read(res);
}

// Message text for an error, translated. Nested causes (for example a row in a backup) are translated too.
export function errorText(err, t) {
  if (!(err instanceof ApiError)) return err.message;
  return translateCode(err.code, err.params, t);
}

function translateCode(code, params = {}, t) {
  const cause = params.cause ? translateCode(params.cause.code, params.cause.params, t) : undefined;
  return t(`err.${code}`, { ...params, cause });
}

const jsonHeaders = () => ({
  'Content-Type': 'application/json',
  'Time-Zone': Intl.DateTimeFormat().resolvedOptions().timeZone,
});

const json = (method, body) => ({
  method,
  headers: jsonHeaders(),
  body: JSON.stringify(body),
});

export const fetchObjects = () => request('/api/objects');
export const createObject = (object) => request('/api/objects', json('POST', object));
export const updateObject = (id, object) => request(`/api/objects/${id}`, json('PUT', object));
export const deleteObject = (id) => request(`/api/objects/${id}`, { method: 'DELETE' });

export const fetchMeters = (objectId) => request(`/api/objects/${objectId}/meters`);
export const createMeter = (objectId, meter) => request(`/api/objects/${objectId}/meters`, json('POST', meter));
export const updateMeter = (id, meter) => request(`/api/meters/${id}`, json('PUT', meter));
const tariffBody = (tariff, ocrRevision) => ocrRevision === undefined ? { tariff } : { tariff, ocrRevision };
export const updateGasTariff = (id, tariff, ocrRevision) =>
  request(`/api/meters/${id}/gas-tariff`, json('PUT', tariffBody(tariff, ocrRevision)));
export const updateUtilityTariff = (id, tariff, ocrRevision) =>
  request(`/api/meters/${id}/utility-tariff`, json('PUT', tariffBody(tariff, ocrRevision)));
const contractRoute = (id) => `/api/meters/${id}/contract-document`;
export const fetchContractStatus = (id) => request(contractRoute(id) + '/status');
export const fetchContractOcr = (id, signal) => request(contractRoute(id) + '/ocr', { signal });
export const startContractOcr = (id) => request(contractRoute(id) + '/ocr', { method: 'POST' });
export const fetchContractDocument = (id) => request(contractRoute(id), undefined, (res) => res.blob());
export const uploadContractDocument = (id, file) => request(contractRoute(id), {
  method: 'PUT', headers: { 'Content-Type': 'application/pdf' }, body: file,
});
export const deleteContractDocument = (id) => request(contractRoute(id), { method: 'DELETE' });
export const deleteMeter = (id) => request(`/api/meters/${id}`, { method: 'DELETE' });

export const fetchReadings = (objectId) => request(`/api/objects/${objectId}/readings`);
export const createReadings = (readings) => request('/api/readings', json('POST', readings));
export const correctReading = (id, reading) => request(`/api/readings/${id}`, json('PUT', reading));
export const deleteReading = (id) => request(`/api/readings/${id}`, { method: 'DELETE' });

export const fetchRefills = (objectId) => request(`/api/objects/${objectId}/refills`);
export const createRefill = (meterId, refill) => request(`/api/meters/${meterId}/refills`, json('POST', refill));
export const deleteRefill = (id) => request(`/api/refills/${id}`, { method: 'DELETE' });

export const fetchTankLevels = (objectId) => request(`/api/objects/${objectId}/tank-levels`);
export const createTankLevel = (meterId, entry) => request(`/api/meters/${meterId}/tank-levels`, json('POST', entry));
export const deleteTankLevel = (id) => request(`/api/tank-levels/${id}`, { method: 'DELETE' });

export const fetchBackup = (recovery = false) => request(recovery ? '/api/backup/recovery' : '/api/backup', undefined, (res) => res.blob());

export const previewBackup = (text) =>
  request('/api/restore/preview', { method: 'POST', headers: jsonHeaders(), body: text });

export const restoreBackup = (text) =>
  request('/api/restore?confirm=replace', { method: 'POST', headers: jsonHeaders(), body: text });

export const fetchSession = () => request('/api/session');
export const savePreferences = (prefs) => request('/api/me/preferences', json('PUT', prefs));
export const logout = () => request('/auth/logout', { method: 'POST' });

export const fetchAccess = () => request('/api/admin/access');
export const revokeSessions = (id) => request(`/api/admin/users/${id}/revoke-sessions`, { method: 'POST' });
export const setAccountDisabled = (id, disabled) => request(`/api/admin/users/${id}/disabled`, json('PUT', { disabled }));
export const setObjectAccess = (objectId, userId, role) => request(
  `/api/admin/access/${objectId}/${userId}`,
  role ? json('PUT', { role }) : { method: 'DELETE' },
);

export const exportReadingCsv = (id) => request(`/api/objects/${id}/readings.csv`, undefined, (res) => res.blob());
export const previewReadingCsv = (id, rows) => request(`/api/objects/${id}/readings/import/preview`, json('POST', { rows }));
export const mergeReadingCsv = (id, rows, preview) => request(`/api/objects/${id}/readings/import`, json('POST', {
  rows, confirm: 'merge', previewId: preview.previewId,
}));

export const fetchEnergyPrices = () => request('/api/energy-prices');

export const fetchWaterMigration = () => request('/api/water-migration');
export const applyWaterMigration = (plan) => request('/api/water-migration', json('POST', { plan }));

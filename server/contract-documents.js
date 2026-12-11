import express from 'express';
import rateLimit from 'express-rate-limit';
import { accessTransaction, requireObjectAccess } from './access.js';
import { loadUser, requireLogin } from './auth.js';
import { config } from './config.js';
import { db } from './db.js';
import { isId } from './validation.js';

const MIB = 1024 * 1024;
const FILE_LIMIT = 2 * MIB;
const STORAGE_LIMIT = 8 * MIB;
const uploadQuota = Math.min(config.backupLimitMb * MIB / 2, STORAGE_LIMIT);
const MAX_BASE64_LENGTH = Math.ceil(FILE_LIMIT / 3) * 4;

db.exec(`
  CREATE TABLE IF NOT EXISTS contract_documents (
    meter_id INTEGER PRIMARY KEY REFERENCES meters(id) ON DELETE CASCADE,
    uploaded_at TEXT NOT NULL CHECK (length(uploaded_at) = 24),
    pdf BLOB NOT NULL CHECK (typeof(pdf) = 'blob' AND length(pdf) BETWEEN 1 AND ${FILE_LIMIT})
  )
`);

const meter = db.prepare('SELECT sub_of FROM meters WHERE id = ?');
const metadata = db.prepare('SELECT length(pdf) AS size, uploaded_at AS uploadedAt FROM contract_documents WHERE meter_id = ?');
const attachment = db.prepare('SELECT pdf FROM contract_documents WHERE meter_id = ?');
const remaining = db.prepare('SELECT COALESCE(SUM(length(pdf)), 0) AS bytes FROM contract_documents WHERE meter_id != ?');
const put = db.prepare(`
  INSERT INTO contract_documents (meter_id, uploaded_at, pdf) VALUES (?, ?, ?)
  ON CONFLICT (meter_id) DO UPDATE SET uploaded_at = excluded.uploaded_at, pdf = excluded.pdf
`);
const remove = db.prepare('DELETE FROM contract_documents WHERE meter_id = ?');
const exported = db.prepare('SELECT meter_id, uploaded_at, pdf FROM contract_documents ORDER BY meter_id');

function isPdf(pdf) {
  return Buffer.isBuffer(pdf) && pdf.length > 14 && pdf.length <= FILE_LIMIT &&
    /^%PDF-(?:1\.[0-7]|2\.0)[\r\n]/.test(pdf.subarray(0, 9).toString('latin1')) &&
    /%%EOF[\0\t\n\f\r ]*$/.test(pdf.subarray(-1024).toString('latin1'));
}

export function* exportContractDocuments() {
  for (const { pdf, ...row } of exported.iterate()) {
    yield { ...row, pdf_base64: Buffer.from(pdf).toString('base64') };
  }
}

// Check the same bounds and PDF signature as the upload route, including the total document budget.
export function validateContractDocuments(rows, meters, invalid) {
  const seen = new Set();
  let total = 0;
  for (const row of rows) {
    const target = meters.get(row.meter_id);
    if (!target || target.sub_of != null || seen.has(row.meter_id) ||
        typeof row.uploaded_at !== 'string' || row.uploaded_at.length !== 24 ||
        typeof row.pdf_base64 !== 'string' || row.pdf_base64.length > MAX_BASE64_LENGTH) invalid();
    const date = Date.parse(row.uploaded_at);
    if (!Number.isFinite(date) || new Date(date).toISOString() !== row.uploaded_at) invalid();
    const pdf = Buffer.from(row.pdf_base64, 'base64');
    total += pdf.length;
    if (total > STORAGE_LIMIT || !isPdf(pdf) || pdf.toString('base64') !== row.pdf_base64) invalid();
    seen.add(row.meter_id);
  }
}

export function restoreContractDocuments(rows) {
  for (const row of rows) put.run(row.meter_id, row.uploaded_at, Buffer.from(row.pdf_base64, 'base64'));
}

function requirePrimaryMeter(req, res, next) {
  const id = Number(req.params.id);
  const row = isId(id) ? meter.get(id) : null;
  if (!row || row.sub_of != null) return res.status(404).json({ error: 'not_found' });
  req.contractMeterId = id;
  return next();
}

export function contractDocumentRouter(requireGeneration) {
  const router = express.Router();
  const route = '/api/meters/:id/contract-document';
  const guards = [requireLogin, requireGeneration, requireObjectAccess('meter', 'manager'), requirePrimaryMeter];
  const limitUploads = rateLimit({
    limit: 12, windowMs: 60_000, standardHeaders: 'draft-8', legacyHeaders: false,
    handler: (_req, res) => res.status(429).json({ error: 'contractDocument.busy' }),
  });
  const parsePdf = express.raw({ type: 'application/pdf', inflate: false, limit: Math.min(FILE_LIMIT, uploadQuota) });
  let uploading = 0;

  function admitUpload(req, res, next) {
    if (!req.is('application/pdf')) return res.status(415).json({ error: 'contractDocument.invalid' });
    if (uploading >= 3) return res.status(429).json({ error: 'contractDocument.busy' });
    uploading++;
    const deadline = setTimeout(() => req.destroy(), 30_000);
    function release() {
      clearTimeout(deadline);
      uploading--;
      res.off('finish', release);
      res.off('close', release);
    }
    res.once('finish', release);
    res.once('close', release);
    return parsePdf(req, res, (error) => {
      if (error?.status >= 400 && error.status < 500) {
        return res.status(error.status).json({ error: 'contractDocument.invalid' });
      }
      return next(error);
    });
  }

  router.get(route + '/status', ...guards, (req, res) => {
    res.json({ document: metadata.get(req.contractMeterId) ?? null });
  });
  router.put(route, ...guards, limitUploads, admitUpload, loadUser, ...guards, (req, res) => {
    if (!isPdf(req.body)) return res.status(422).json({ error: 'contractDocument.invalid' });
    const stored = accessTransaction(() => {
      const id = req.contractMeterId;
      if (remaining.get(id).bytes + req.body.length > uploadQuota) return null;
      put.run(id, new Date().toISOString(), req.body);
      return metadata.get(id);
    });
    if (!stored) return res.status(413).json({ error: 'contractDocument.capacity' });
    return res.json({ document: stored });
  });
  router.get(route, ...guards, (req, res) => {
    const row = attachment.get(req.contractMeterId);
    if (!row) return res.status(404).json({ error: 'not_found' });
    res.set({
      'Content-Type': 'application/pdf',
      'Content-Disposition': 'attachment; filename="contract.pdf"',
      'Content-Security-Policy': "sandbox; default-src 'none'; frame-ancestors 'none'",
      'Content-Length': String(row.pdf.byteLength),
    });
    return res.end(row.pdf);
  });
  router.delete(route, ...guards, (req, res) => {
    remove.run(req.contractMeterId);
    res.status(204).end();
  });
  return router;
}

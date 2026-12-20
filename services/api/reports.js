import { safeCell } from './csv-safe.js';
// Reports and exports (PDF section 10, slice R3.1 and R3.2). Reports are built only from published data.
// Every export carries report date, scope, sources (dataset versions and hashes), methodology and caveats.
// Renderers: CSV, JSON, PDF and XLSX, all written without dependencies (zlib for the zip container).
import zlib from 'node:zlib';
import { createHash } from 'node:crypto';
import * as geography from './geography.js';

export class ReportError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ReportError';
  }
}

const CLASS_ORDER = ['public', 'synthetic', 'historical', 'internal', 'restricted', 'sensitive'];
// Phase 0 may export only public, synthetic and historical data (PDF section 1 operating modes).
const EXPORTABLE = ['public', 'synthetic', 'historical'];

const METHODOLOGY = {
  GRAM_SUCHNA: 'Village profile: indicator values, completeness, verification and freshness against the dataset SLA.',
  JALVAYU_ANUMAN: 'Projected change in hazard days from a downscaled ensemble: minimum, median and maximum with spread.',
  SHAHR_SAANS: 'Urban heat against a rural reference, waterlogging from Sentinel-1 flood extent, and PM2.5 with station uncertainty.',
  BHUMI_NETRA: 'Crop-health anomaly from Sentinel-2 NDVI and EVI against the unit\'s own history, and land-use change between landcover versions.',
  VARSHA_DRISHTI: '24-hour rainfall and stage against thresholds. Thresholds are placeholders until approved.',
  BHUSKHALAN_NIGRANI: 'Slope and 72-hour rainfall classes. Not a forecast. Thresholds are placeholders until approved.',
  SUCHAKANK: 'Six-component composite. Published only when at least four of six components meet coverage. Weights are versioned.',
};

/** Builds the report model from published state. Nothing here reads unpublished versions. */
export function buildReport(data, { scopeUnitId = null, requestedBy = null, at = new Date().toISOString() } = {}) {
  let scope = null;
  let unitIds = null;
  if (scopeUnitId) {
    const u = data.geography?.units?.[scopeUnitId];
    if (!u) throw new ReportError('scope unit does not exist');
    scope = { id: u.id, name: u.name, level: u.level, code: u.code, codeSystem: u.codeSystem };
    unitIds = geography.unitsWithin(data, scopeUnitId);
  }
  const sources = data.datasetVersions
    .filter((v) => v.status === 'published')
    .map((v) => {
      const ds = data.datasets[v.datasetId] ?? {};
      return {
        datasetId: v.datasetId, version: v.number, contentHash: v.contentHash, schemaVersion: ds.schemaVersion ?? null,
        publishedBy: v.publishedBy ?? null, publishedAt: v.publishedAt ?? null, classification: ds.classification ?? 'unknown', licence: ds.licence ?? null,
      };
    });
  let classification = 'public';
  for (const s of sources) if (CLASS_ORDER.indexOf(s.classification) > CLASS_ORDER.indexOf(classification)) classification = s.classification;
  if (!EXPORTABLE.includes(classification)) {
    throw new ReportError(`a source is classed ${classification}; Phase 0 exports only public, synthetic and historical data`);
  }
  const units = Object.values(data.units ?? {})
    .filter((u) => !unitIds || unitIds.has(u.unit_id))
    .sort((a, b) => a.unit_id.localeCompare(b.unit_id))
    .map((u) => {
      const ind = data.indicators?.[u.unit_id] ?? {};
      const indicators = Object.entries(ind).map(([subsystem, out]) => ({
        subsystem,
        status: out?.status ?? 'available',
        validated: out?.validated ?? null,
        thresholdsApproved: out?.thresholdsApproved ?? null,
        missing: Array.isArray(out?.missing) ? out.missing.join('; ') : '',
      }));
      return { unitId: u.unit_id, name: u.name, kind: u.kind ?? '', indicators };
    });
  const used = [...new Set(units.flatMap((u) => u.indicators.map((i) => i.subsystem)))].sort();
  const methodology = used.filter((k) => METHODOLOGY[k]).map((k) => ({ subsystem: k, note: METHODOLOGY[k] }));
  const caveats = [
    'Phase 0 shadow mode: no alert is dispatched and nothing here is an official warning.',
    'Thresholds and models are not validated unless the indicator says so; placeholders are labelled.',
    'Insufficient or stale inputs are shown as such; no value is filled in for missing data.',
    sources.some((s) => /confirm/i.test(s.licence ?? '')) ? 'Some source licences are marked "confirm before first real use".' : null,
  ].filter(Boolean);
  const body = { scope, sources, methodology, units, caveats };
  const digest = createHash('sha256').update(JSON.stringify(body)).digest('hex');
  return {
    meta: {
      title: 'NIRAPAD report', generatedAt: at, requestedBy, phase: '0', shadowMode: true, classification,
      scope, sourceCount: sources.length, unitCount: units.length, contentSha256: digest,
    },
    ...body,
  };
}

/** Plain text lines shared by the PDF renderer and the summary sheet. */
export function summaryLines(r) {
  const lines = [
    r.meta.title,
    `Generated: ${r.meta.generatedAt}`,
    `Scope: ${r.scope ? `${r.scope.name} (${r.scope.level}, ${r.scope.codeSystem} ${r.scope.code})` : 'all units'}`,
    `Classification: ${r.meta.classification}. Phase ${r.meta.phase}, shadow mode ${r.meta.shadowMode ? 'on' : 'off'}.`,
    `Units: ${r.meta.unitCount}. Sources: ${r.meta.sourceCount}. Content SHA-256: ${r.meta.contentSha256}`,
    '',
    'Sources (published dataset versions):',
    ...(r.sources.length ? r.sources.map((s) => `  ${s.datasetId} v${s.version}, ${s.classification}, schema ${s.schemaVersion ?? 'none'}, sha256 ${String(s.contentHash ?? '').slice(0, 16)}, published ${s.publishedAt ?? '?'}`) : ['  none published']),
    '',
    'Methodology:',
    ...(r.methodology.length ? r.methodology.map((m) => `  ${m.subsystem}: ${m.note}`) : ['  no analytical outputs in scope']),
    '',
    'Caveats:',
    ...r.caveats.map((c) => `  ${c}`),
  ];
  return lines;
}

const csvCell = safeCell;

export function renderCsv(r) {
  const meta = summaryLines(r).map((l) => `# ${l}`);
  const head = ['unit_id', 'name', 'kind', 'subsystem', 'status', 'validated', 'thresholds_approved', 'missing'];
  const rows = [];
  for (const u of r.units) {
    if (!u.indicators.length) rows.push([u.unitId, u.name, u.kind, '', 'no outputs', '', '', '']);
    for (const i of u.indicators) rows.push([u.unitId, u.name, u.kind, i.subsystem, i.status, i.validated, i.thresholdsApproved, i.missing]);
  }
  return [...meta, head.join(','), ...rows.map((x) => x.map(csvCell).join(','))].join('\n') + '\n';
}

export function renderJson(r) {
  return JSON.stringify(r, null, 2) + '\n';
}

// ---- PDF: a minimal, valid PDF 1.4 with Helvetica text on A4 pages ----
const pdfEsc = (s) => String(s).replace(/[^\x20-\x7e]/g, '?').replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');

export function renderPdf(r) {
  const lines = [...summaryLines(r), '', 'Units and outputs:'];
  for (const u of r.units) {
    lines.push(`  ${u.unitId} (${u.name})`);
    if (!u.indicators.length) lines.push('      no outputs');
    for (const i of u.indicators) lines.push(`      ${i.subsystem}: ${i.status}${i.validated === false ? ', not validated' : ''}${i.missing ? `, missing: ${i.missing}` : ''}`);
  }
  const perPage = 52;
  const pages = [];
  for (let i = 0; i < lines.length; i += perPage) pages.push(lines.slice(i, i + perPage));
  if (!pages.length) pages.push(['(empty report)']);
  const objs = []; // object bodies, index 0 = object 1
  const add = (body) => { objs.push(body); return objs.length; };
  const fontId = add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  const pagesId = add(null); // placeholder, filled below
  const pageIds = [];
  for (const pageLines of pages) {
    let stream = 'BT /F1 9 Tf 11 TL 40 800 Td\n';
    for (const l of pageLines) stream += `(${pdfEsc(l).slice(0, 140)}) Tj T*\n`;
    stream += 'ET';
    const cId = add(`<< /Length ${Buffer.byteLength(stream, 'latin1')} >>\nstream\n${stream}\nendstream`);
    const pId = add(`<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 ${fontId} 0 R >> >> /Contents ${cId} 0 R >>`);
    pageIds.push(pId);
  }
  objs[pagesId - 1] = `<< /Type /Pages /Kids [${pageIds.map((i) => `${i} 0 R`).join(' ')}] /Count ${pageIds.length} >>`;
  const catId = add(`<< /Type /Catalog /Pages ${pagesId} 0 R >>`);
  let out = '%PDF-1.4\n%\u00e2\u00e3\u00cf\u00d3\n';
  const offsets = [];
  objs.forEach((body, i) => {
    offsets.push(Buffer.byteLength(out, 'latin1'));
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = Buffer.byteLength(out, 'latin1');
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (const o of offsets) out += `${String(o).padStart(10, '0')} 00000 n \n`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root ${catId} 0 R /Info << /Title (NIRAPAD report) /Producer (NIRAPAD) >> >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

// ---- XLSX: a minimal workbook with three sheets, written as a deflated zip ----
const xmlEsc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[c]));
const colName = (i) => { let s = ''; let n = i + 1; while (n > 0) { const m = (n - 1) % 26; s = String.fromCharCode(65 + m) + s; n = Math.floor((n - 1) / 26); } return s; };

function sheetXml(rows) {
  const data = rows.map((row, ri) => {
    const cells = row.map((v, ci) => `<c r="${colName(ci)}${ri + 1}" t="inlineStr"><is><t xml:space="preserve">${xmlEsc(v)}</t></is></c>`).join('');
    return `<row r="${ri + 1}">${cells}</row>`;
  }).join('');
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${data}</sheetData></worksheet>`;
}

function zipStore(entries) {
  const locals = []; const centrals = []; let offset = 0;
  for (const [name, text] of entries) {
    const data = Buffer.from(text, 'utf8');
    const comp = zlib.deflateRawSync(data);
    const crc = zlib.crc32 ? zlib.crc32(data) : 0;
    const nb = Buffer.from(name, 'utf8');
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(8, 8);
    lh.writeUInt32LE(crc >>> 0, 14); lh.writeUInt32LE(comp.length, 18); lh.writeUInt32LE(data.length, 22); lh.writeUInt16LE(nb.length, 26);
    locals.push(lh, nb, comp);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(8, 10);
    ch.writeUInt32LE(crc >>> 0, 16); ch.writeUInt32LE(comp.length, 20); ch.writeUInt32LE(data.length, 24); ch.writeUInt16LE(nb.length, 28); ch.writeUInt32LE(offset, 42);
    centrals.push(ch, nb);
    offset += 30 + nb.length + comp.length;
  }
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(entries.length, 8); eocd.writeUInt16LE(entries.length, 10); eocd.writeUInt32LE(cd.length, 12); eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, eocd]);
}

export function renderXlsx(r) {
  const summary = [['Field', 'Value'], ...summaryLines(r).filter((l) => l.trim()).map((l) => ['note', l])];
  const sources = [['dataset', 'version', 'classification', 'schema_version', 'content_sha256', 'published_by', 'published_at', 'licence'],
    ...r.sources.map((s) => [s.datasetId, s.version, s.classification, s.schemaVersion, s.contentHash, s.publishedBy, s.publishedAt, s.licence])];
  const units = [['unit_id', 'name', 'kind', 'subsystem', 'status', 'validated', 'thresholds_approved', 'missing'],
    ...r.units.flatMap((u) => (u.indicators.length ? u.indicators.map((i) => [u.unitId, u.name, u.kind, i.subsystem, i.status, i.validated, i.thresholdsApproved, i.missing]) : [[u.unitId, u.name, u.kind, '', 'no outputs', '', '', '']]))];
  const names = ['Summary', 'Sources', 'Units'];
  const sheets = [summary, sources, units];
  const entries = [
    ['[Content_Types].xml', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' + sheets.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('') + '</Types>'],
    ['_rels/.rels', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>'],
    ['xl/workbook.xml', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>' + names.map((n, i) => `<sheet name="${n}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('') + '</sheets></workbook>'],
    ['xl/_rels/workbook.xml.rels', '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' + sheets.map((_, i) => `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('') + '</Relationships>'],
    ...sheets.map((rows, i) => [`xl/worksheets/sheet${i + 1}.xml`, sheetXml(rows)]),
  ];
  return zipStore(entries);
}

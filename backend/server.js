import dotenv from 'dotenv';
dotenv.config();

import express from 'express';
import fs from 'fs';
import path from 'path';
import cors from 'cors';
import multer from 'multer';
import axios from 'axios';
import crypto from 'crypto';
import { fileURLToPath } from 'url';
import {
  isGoogleDriveConfigured,
  getDriveConfigSummary,
  ensureAvpassRootFolder,
  uploadBufferToDrive,
  uploadBase64ToDrive,
  getDriveFileMetadata,
  getDriveFileStream,
  findFileInAvpassPath,
} from './googleDrive.js';

// Recreate __dirname for ES Modules
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Initialize Google Drive storage summary
const driveSummary = getDriveConfigSummary();
if (driveSummary.configured) {
  console.log(`[GDrive] Configured (root=${driveSummary.rootFolderName}, app=${driveSummary.appFolderName}, user=${driveSummary.storageUser})`);
} else {
  console.log('[GDrive] Client NOT initialized (credentials missing — set GOOGLE_DRIVE_CREDENTIALS_JSON or backend/config/google-service-account.json)');
}

const app = express();
const PORT = process.env.PORT || 3000;

const DATA_PATH = path.join(__dirname, 'data');
const IMAGES_PATH = path.join(__dirname, 'data', 'images');
const DB_FILE = path.join(DATA_PATH, 'database.json');
const EMPLOYEES_FILE = path.join(DATA_PATH, 'employees.json');
const RECORDS_FILE = path.join(DATA_PATH, 'records.json');
const TEMPLATES_FILE = path.join(DATA_PATH, 'templates.json');
const USERS_FILE = path.join(DATA_PATH, 'users.json');

// ── Employee ID Hashing ──
// Set HASH_SECRET in your .env file. Keep this secret — changing it invalidates all existing QR codes.
const HASH_SECRET = process.env.HASH_SECRET || 'avpass-default-secret-change-me';

function hashEmpCode(empCode) {
  return crypto.createHmac('sha256', HASH_SECRET)
    .update(empCode.toLowerCase())
    .digest('hex');
}

// Cache: hash → employee_id, cleared every 10 minutes so status changes reflect quickly
const hashCache = new Map();
const HASH_CACHE_TTL = 10 * 60 * 1000;

function getCachedEmpCode(hash) {
  const entry = hashCache.get(hash);
  if (!entry) return null;
  if (Date.now() - entry.cachedAt > HASH_CACHE_TTL) { hashCache.delete(hash); return null; }
  return entry.empCode;
}
function setCachedEmpCode(hash, empCode) {
  hashCache.set(hash, { empCode, cachedAt: Date.now() });
}

// ── Local employee store (manual sync only — no auto-refresh) ──
function loadLocalEmployeeStore() {
  if (fs.existsSync(EMPLOYEES_FILE)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(EMPLOYEES_FILE, 'utf8'));
      if (Array.isArray(parsed)) {
        return { lastSyncedAt: null, totalCount: parsed.length, apiCount: parsed.length, partial: false, employees: parsed };
      }
      if (parsed && Array.isArray(parsed.employees)) {
        return {
          lastSyncedAt: parsed.lastSyncedAt || null,
          totalCount: parsed.totalCount ?? parsed.employees.length,
          apiCount: parsed.apiCount ?? parsed.employees.length,
          partial: Boolean(parsed.partial),
          employees: parsed.employees,
        };
      }
    } catch (err) {
      console.error('[EMP-STORE] Failed to read employees.json:', err.message);
    }
  }
  return { lastSyncedAt: null, totalCount: 0, apiCount: 0, partial: false, employees: [] };
}

let localEmployeeStore = loadLocalEmployeeStore();
let syncInProgress = null;

function saveLocalEmployeeStore(employees, meta = {}) {
  if (!fs.existsSync(DATA_PATH)) fs.mkdirSync(DATA_PATH, { recursive: true });
  const payload = {
    lastSyncedAt: meta.lastSyncedAt || new Date().toISOString(),
    totalCount: employees.length,
    apiCount: meta.apiCount ?? employees.length,
    partial: Boolean(meta.partial),
    employees,
  };
  fs.writeFileSync(EMPLOYEES_FILE, JSON.stringify(payload, null, 2));
  localEmployeeStore = payload;
  return payload;
}

async function syncEmployeesFromHris() {
  if (syncInProgress) return syncInProgress;
  syncInProgress = (async () => {
    if (!process.env.HRIS_API_KEY) {
      throw new Error('HRIS_API_KEY is not configured');
    }
    const all = [];
    const seen = new Set();
    let page = 0;
    let apiCount = null;
    let partial = false;
    let lastPageError = null;

    while (true) {
      const url = new URL('https://api.avegabros.org/website/id-employees');
      url.searchParams.append('key', process.env.HRIS_API_KEY);
      url.searchParams.append('status', 'Active');
      url.searchParams.append('limit', '500');
      url.searchParams.append('page', String(page));
      url.searchParams.append('order', 'asc');
      url.searchParams.append('sort', 'id');

      try {
        const r = await axios.get(url.toString(), { timeout: 20000 });
        if (apiCount === null && r.data && typeof r.data === 'object' && !Array.isArray(r.data)) {
          apiCount = r.data.count ?? r.data.total ?? null;
        }
        const list = Array.isArray(r.data) ? r.data : (r.data?.data ?? []);
        if (list.length === 0) break;

        for (const emp of list) {
          const dedupeKey = String(emp.employee_id || emp.id || all.length);
          if (!seen.has(dedupeKey)) {
            seen.add(dedupeKey);
            all.push(emp);
          }
        }

        console.log(`[EMP-SYNC] page=${page} +${list.length} total=${all.length}`);
        if (list.length < 500) break;
        page++;
      } catch (pageErr) {
        lastPageError = pageErr;
        console.log(`[EMP-SYNC] page=${page} failed: ${pageErr.message} — stopping`);
        if (page === 0) {
          throw new Error(`HRIS sync failed: ${pageErr.message}`);
        }
        partial = true;
        break;
      }
    }

    if (all.length === 0) {
      throw new Error(lastPageError ? `HRIS sync failed: ${lastPageError.message}` : 'HRIS returned 0 employees');
    }

    hashCache.clear();
    const saved = saveLocalEmployeeStore(all, { apiCount: apiCount ?? all.length, partial });
    console.log(`[EMP-SYNC] saved ${saved.totalCount} employees locally (partial=${saved.partial})`);
    return saved;
  })();

  try {
    return await syncInProgress;
  } finally {
    syncInProgress = null;
  }
}

function getEmployeeList() {
  return localEmployeeStore.employees || [];
}

function findLocalEmployeeByCode(empCode) {
  if (!empCode) return null;
  const target = String(empCode).trim().toLowerCase();
  return getEmployeeList().find(e => String(e.employee_id || '').trim().toLowerCase() === target) || null;
}

[DATA_PATH, IMAGES_PATH].forEach(dir => {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
});

app.use(cors());
app.use(express.json({ limit: '50mb' })); 

// ── Smart Image Proxy ──
// Serves locally if cached, otherwise fetches from avegabros.net and caches
app.get(/^\/images\/(.*)/, async (req, res) => {
  const relativePath = req.params[0];

  res.setHeader('Access-Control-Allow-Origin', '*');

  if (!relativePath || ['null', 'undefined', ''].includes(relativePath)) {
    return res.status(404).send('No image specified');
  }

  const localPath = path.join(IMAGES_PATH, relativePath);

  // 1. Serve locally if already cached
  if (fs.existsSync(localPath)) {
    const ext = path.extname(relativePath).toLowerCase();
    const mime = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' };
    if (mime[ext]) res.setHeader('Content-Type', mime[ext]);
    return res.sendFile(localPath);
  }

  // Ensure local subdirectory exists
  fs.mkdirSync(path.dirname(localPath), { recursive: true });

  // 1.5. Try fetching from Google Drive (/ABAS/avpass) first
  if (isGoogleDriveConfigured()) {
    const isFlatFile = !relativePath.includes('/');
    const keysToCheck = isFlatFile ? [
      relativePath,
      `uploads/${relativePath}`,
      `raw/${relativePath}`,
    ] : [relativePath];

    let foundInDrive = false;
    for (const driveKey of keysToCheck) {
      try {
        const fileMeta = await findFileInAvpassPath(driveKey);
        if (!fileMeta?.id) continue;

        const stream = await getDriveFileStream(fileMeta.id);
        if (!stream) continue;

        const ext = path.extname(relativePath).toLowerCase();
        const mime = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.pdf': 'application/pdf' };
        res.setHeader('Content-Type', fileMeta.mimeType || mime[ext] || 'application/octet-stream');

        const writer = fs.createWriteStream(localPath);
        stream.pipe(writer);
        await new Promise((resolve, reject) => {
          writer.on('finish', resolve);
          writer.on('error', reject);
        });
        console.log(`[PROXY] Cached from Google Drive: ${relativePath} (via ${driveKey})`);
        foundInDrive = true;
        break;
      } catch (driveErr) {
        console.log(`[PROXY] GDrive check failed for ${driveKey}: ${driveErr.message}`);
      }
    }
    if (foundInDrive) {
      return res.sendFile(localPath);
    }
  }

  // 2. Fetch from remote if it's a flat filename
  if (!relativePath.includes('/')) {
    const filename = relativePath;
    const BASES = [
      'https://api.avegabros.org/',
      'https://abas.avegabros.org/',
      'https://abas-staging.avegabros.net/'
    ];
    const remotePaths = [
      `signatures/${filename}`,
      `assets/uploads/hr/avatar/${filename}`,
      `assets/uploads/hr/employee_pictures/${filename}`,
      `assets/uploads/users/signatures/${filename}`,
      `assets/uploads/signatures/${filename}`,
      `assets/uploads/hr/avatar/${filename}.png`,
      `assets/uploads/hr/avatar/${filename}.jpg`,
      `assets/uploads/hr/avatar/${filename}.jpeg`,
      `assets/uploads/users/signatures/${filename}.png`,
    ];

    for (const base of BASES) {
      let baseSuccess = false;
      for (const remotePath of remotePaths) {
        const remoteUrl = base + remotePath;
        try {
          console.log(`[PROXY] Fetching: ${remoteUrl}`);
          const response = await axios({ url: remoteUrl, method: 'GET', responseType: 'stream', timeout: 8000 });

          const contentType = response.headers['content-type'] || '';
          if (!contentType.startsWith('image/')) {
            console.log(`[PROXY] Skipping non-image response (${contentType}): ${remoteUrl}`);
            response.data.destroy(); // close stream
            continue;
          }

          res.setHeader('Content-Type', contentType);
          const writer = fs.createWriteStream(localPath);
          response.data.pipe(writer);
          await new Promise((resolve) => {
            writer.on('finish', () => { console.log(`[PROXY] Cached remote image: ${filename}`); res.sendFile(localPath); resolve(undefined); });
            writer.on('error', (err) => { console.error('[PROXY] Write error:', err); res.status(500).send('Storage error'); resolve(undefined); });
          });
          baseSuccess = true;
          break;
        } catch { continue; }
      }
      if (baseSuccess) return;
    }
  }

  console.error(`[PROXY 404] Not found: ${relativePath}`);
  res.status(404).send('Image not found');
});

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, IMAGES_PATH),
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname) || '.png';
    cb(null, `temp_${Date.now()}${ext}`);
  }
});
const upload = multer({ storage });

app.use((req, res, next) => {
  console.log(`[${new Date().toISOString()}] ${req.method} ${req.url}`);
  next();
});

// ── Google Drive Storage Proxy & Folder Initialization ──
app.get('/api/drive/status', async (req, res) => {
  const summary = getDriveConfigSummary();
  if (req.query.verify === 'true' && summary.configured) {
    try {
      const folders = await ensureAvpassRootFolder();
      return res.json({ ...getDriveConfigSummary(), connected: true, folders });
    } catch (err) {
      return res.status(502).json({ ...getDriveConfigSummary(), connected: false, error: err.message });
    }
  }
  res.json(summary);
});

app.post('/api/drive/init', async (req, res) => {
  if (!isGoogleDriveConfigured()) {
    return res.status(400).json({
      error: 'Google Drive credentials are not configured. Set GOOGLE_DRIVE_CREDENTIALS_JSON or place backend/config/google-service-account.json.',
    });
  }
  try {
    const folders = await ensureAvpassRootFolder();
    res.json({ success: true, ...folders });
  } catch (err) {
    console.error('[GDrive] Folder initialization failed:', err.message);
    res.status(502).json({ error: err.message || 'Failed to initialize Google Drive folders' });
  }
});

app.get(['/api/drive/files/:fileId', '/api/drive/files/:fileId/:filename'], async (req, res) => {
  const { fileId } = req.params;
  if (!fileId) return res.status(400).send('Missing file ID');
  if (!isGoogleDriveConfigured()) return res.status(503).send('Google Drive not configured');

  res.setHeader('Access-Control-Allow-Origin', '*');
  try {
    const meta = await getDriveFileMetadata(fileId);
    if (!meta || meta.trashed) {
      return res.status(404).send('File not found in Google Drive');
    }
    const stream = await getDriveFileStream(fileId);
    if (!stream) {
      return res.status(404).send('File stream unavailable');
    }

    const fileName = req.params.filename || meta.name || 'file';
    res.setHeader('Content-Type', meta.mimeType || 'application/octet-stream');
    res.setHeader('Content-Disposition', `inline; filename="${String(fileName).replace(/"/g, '')}"`);
    res.setHeader('Cache-Control', 'private, max-age=3600');
    if (meta.size) res.setHeader('Content-Length', meta.size);

    stream.on('error', (err) => {
      console.error(`[GDrive] Stream error for ${fileId}:`, err.message);
      if (!res.headersSent) res.status(500).send('Google Drive stream error');
    });
    stream.pipe(res);
  } catch (err) {
    const status = err?.code === 404 || err?.response?.status === 404 ? 404 : 502;
    console.error(`[GDrive] Proxy error for ${fileId}:`, err.message);
    if (!res.headersSent) res.status(status).send(status === 404 ? 'File not found' : 'Failed to fetch file from Google Drive');
  }
});

// Image Upload
app.post('/api/upload', upload.single('file'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No file received' });
  const employeeName = (req.body.employeeName || 'unknown')
    .toLowerCase()
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '') // remove accents (ñ → n, é → e)
    .replace(/[^a-z0-9_\-]/g, '_')                   // replace special chars with underscore
    .replace(/_+/g, '_')                              // collapse multiple underscores
    .replace(/^_|_$/g, '');                           // trim leading/trailing underscores
  const fileType = req.body.fileType || 'photo';
  const ext = path.extname(req.file.originalname) || '.png';
  const newFilename = fileType === 'signature' ? `${employeeName}_sig${ext}` : `${employeeName}${ext}`;
  const newPath = path.join(IMAGES_PATH, newFilename);
  fs.renameSync(req.file.path, newPath);
  console.log(`[IMAGE SAVED] ${newFilename}`);

  if (isGoogleDriveConfigured()) {
    try {
      const buffer = fs.readFileSync(newPath);
      const uploaded = await uploadBufferToDrive(buffer, ['uploads'], newFilename, req.file.mimetype || 'image/png');
      if (uploaded?.proxyUrl) {
        return res.json({ url: uploaded.proxyUrl, localUrl: `/images/${newFilename}`, fileId: uploaded.fileId });
      }
    } catch (driveErr) {
      console.error('[IMAGE UPLOAD] Google Drive upload failed, using local fallback:', driveErr.message);
    }
  }

  res.json({ url: `/images/${newFilename}` });
});

async function saveRequestAsset(file, folderSegments, fileName, fallbackExt) {
  const ext = path.extname(file.originalname).toLowerCase() || fallbackExt;
  const fullFileName = `${fileName}${ext}`;
  const contentType = file.mimetype || (ext === '.pdf' ? 'application/pdf' : 'image/png');
  const buffer = fs.readFileSync(file.path);

  if (isGoogleDriveConfigured()) {
    try {
      const uploaded = await uploadBufferToDrive(buffer, folderSegments, fullFileName, contentType);
      fs.unlinkSync(file.path);
      return uploaded?.proxyUrl || null;
    } catch (err) {
      fs.unlinkSync(file.path);
      throw err;
    }
  }

  // Fallback to local storage when Google Drive is not configured
  const relDir = path.join(...folderSegments);
  const targetDir = path.join(IMAGES_PATH, relDir);
  fs.mkdirSync(targetDir, { recursive: true });
  const targetPath = path.join(targetDir, fullFileName);
  fs.renameSync(file.path, targetPath);
  return `/images/${folderSegments.join('/')}/${fullFileName}`;
}

app.post('/api/id-requests/upload', upload.fields([
  { name: 'picture', maxCount: 1 },
  { name: 'signature', maxCount: 1 },
  { name: 'supportingDoc', maxCount: 1 }
]), async (req, res) => {
  try {
    const employeeName = req.body.employeeName || 'unknown';
    const cleanedName = employeeName
      .toLowerCase()
      .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-z0-9_\-]/g, '_')
      .replace(/_+/g, '_')
      .replace(/^_|_$/g, '');

    const urls = {
      pictureUrl: null,
      signatureUrl: null,
      supportingDocUrl: null
    };

    const files = req.files || {};
    const folderSegments = ['raw', cleanedName];

    if (files.picture && files.picture[0]) {
      urls.pictureUrl = await saveRequestAsset(files.picture[0], folderSegments, 'picture', '.png');
    }

    if (files.signature && files.signature[0]) {
      urls.signatureUrl = await saveRequestAsset(files.signature[0], folderSegments, 'signature', '.png');
    }

    if (files.supportingDoc && files.supportingDoc[0]) {
      urls.supportingDocUrl = await saveRequestAsset(files.supportingDoc[0], folderSegments, 'employee-docs', '.pdf');
    }

    res.json(urls);
  } catch (err) {
    console.error('[UPLOAD-REQUEST-DOCS] Error:', err);
    res.status(500).json({ error: 'Failed to upload files', details: err.message });
  }
});

function deleteImageFile(url) {
  if (!url || url.startsWith('data:')) return;
  const filePath = path.join(__dirname, url);
  if (fs.existsSync(filePath)) { fs.unlinkSync(filePath); console.log(`[IMAGE DELETED] ${url}`); }
}

// ==========================================
// LOCAL EMPLOYEE STORE & MANUAL HRIS SYNC
// ==========================================

app.get('/api/employees/status', (req, res) => {
  res.json({
    count: localEmployeeStore.employees.length,
    totalCount: localEmployeeStore.employees.length,
    apiCount: localEmployeeStore.apiCount ?? localEmployeeStore.employees.length,
    lastSyncedAt: localEmployeeStore.lastSyncedAt,
    partial: Boolean(localEmployeeStore.partial),
    isSynced: localEmployeeStore.lastSyncedAt !== null,
    syncing: Boolean(syncInProgress),
  });
});

app.post('/api/employees/sync', async (req, res) => {
  try {
    const saved = await syncEmployeesFromHris();
    res.json({
      success: true,
      count: saved.totalCount,
      totalCount: saved.totalCount,
      apiCount: saved.apiCount,
      partial: saved.partial,
      lastSyncedAt: saved.lastSyncedAt,
    });
  } catch (error) {
    console.error('[EMP-SYNC] Error:', error.message);
    res.status(502).json({ error: error.message || 'Failed to sync employees from HRIS' });
  }
});

app.get('/api/employees', (req, res) => {
  const { search = '', page = '0', limit = '50', company = '', sort = 'id', order = 'asc' } = req.query;
  const all = getEmployeeList();
  let filtered = all;

  if (typeof search === 'string' && search.trim()) {
    const q = search.trim().toLowerCase();
    filtered = filtered.filter(e => {
      const fields = [
        e.employee_id,
        e.full_name,
        e.first_name,
        e.firstname,
        e.last_name,
        e.lastname,
        e.middle_name,
        e.middlename,
        e.position,
        e.department,
        e.company,
      ];
      return fields.some(v => v && String(v).toLowerCase().includes(q));
    });
  }

  if (typeof company === 'string' && company.trim()) {
    const companyLower = company.trim().toLowerCase();
    filtered = filtered.filter(e => (e.company || '').toLowerCase().includes(companyLower));
  }

  const sortField = typeof sort === 'string' && sort ? sort : 'id';
  const dir = String(order).toLowerCase() === 'desc' ? -1 : 1;
  const sorted = [...filtered].sort((a, b) => {
    const va = a?.[sortField] ?? '';
    const vb = b?.[sortField] ?? '';
    const na = Number(va);
    const nb = Number(vb);
    if (va !== '' && vb !== '' && !Number.isNaN(na) && !Number.isNaN(nb)) {
      return (na - nb) * dir;
    }
    return String(va).localeCompare(String(vb)) * dir;
  });

  const total = sorted.length;
  const isAll = String(limit).toLowerCase() === 'all';
  const limitNum = isAll ? total : Math.max(1, parseInt(String(limit), 10) || 50);
  const pageNum = Math.max(0, parseInt(String(page), 10) || 0);
  const start = isAll ? 0 : pageNum * limitNum;
  const data = isAll ? sorted : sorted.slice(start, start + limitNum);

  res.json({
    status: 1,
    source: 'local',
    isSynced: localEmployeeStore.lastSyncedAt !== null,
    lastSyncedAt: localEmployeeStore.lastSyncedAt,
    localTotal: all.length,
    total,
    count: total,
    data,
  });
});
// ==========================================

// ── Employee Verification (Public) ──
// ── Generate a hash for an employee code (used when printing/generating QR codes) ──
app.get('/api/hash/:empCode', (req, res) => {
  const { empCode } = req.params;
  if (!empCode) return res.status(400).json({ error: 'Employee code required' });
  const hash = hashEmpCode(empCode);
  res.json({ empCode, hash, url: `https://avpass.abas.ph/verify/${hash}` });
});

app.get('/api/verify/:token', async (req, res) => {
  const { token: tokenParam } = req.params;
  if (!tokenParam) return res.status(400).json({ error: 'Token required' });

  const isHash = /^[0-9a-f]{63,64}$/i.test(tokenParam);
  console.log(`[VERIFY] token=${tokenParam} isHash=${isHash}`);

  const ACTIVE_STATUSES = ['probationary', 'regular', 'casual', 'fixed term', 'part-time', 'project-based'];
  const BADGE_VALID = 'VALID';
  const BADGE_VALID_LABEL = 'Active Employee';
  const BADGE_INVALID = 'INVALID';
  const BADGE_INVALID_LABEL = 'No Longer Employed';

  const buildResponse = (emp) => {
    const isActive = ACTIVE_STATUSES.includes((emp.employee_status ?? '').toString().trim().toLowerCase());
    
    let first = (emp.first_name || emp.firstname || '').trim();
    const last = (emp.last_name || emp.lastname || '').trim();
    const middle = (emp.middle_name || emp.middlename || '').trim();
    let suffix = (emp.suffix || emp.suffix_name || '').trim();
    
    let formattedName = emp.full_name || '';
    if (first || last) {
      const suffixRegex = /\s+(JR\.?|SR\.?|I{2,3}|IV)$/i;
      const match = first.match(suffixRegex);
      if (match) {
        first = first.replace(suffixRegex, '').trim();
        if (!suffix) {
          suffix = match[0].toUpperCase();
          if (!suffix.endsWith('.') && (suffix === 'JR' || suffix === 'SR')) {
            suffix += '.';
          }
        }
      }
      const mi = middle.trim() ? `${middle.trim().charAt(0).toUpperCase()}.` : '';
      formattedName = [first.toUpperCase(), mi, last.toUpperCase(), suffix.toUpperCase()].filter(Boolean).join(' ');
    }
    
    return { found: true, empCode: emp.employee_id, name: formattedName, position: emp.position, company: emp.company || '', photo: emp.picture || null, emergencyPerson: emp.emergency_contact_person || '', emergencyNum: emp.emergency_contact_num || '', employmentStatus: emp.employee_status || '', status: isActive ? BADGE_VALID : BADGE_INVALID, statusLabel: isActive ? BADGE_VALID_LABEL : BADGE_INVALID_LABEL, isActive };
  };

  const hrisSearch = async (search) => {
    const url = new URL('https://api.avegabros.org/website/id-employees');
    url.searchParams.append('key', process.env.HRIS_API_KEY);
    url.searchParams.append('status', 'Active');
    url.searchParams.append('search', search);
    url.searchParams.append('limit', '10');
    const r = await axios.get(url.toString(), { timeout: 15000 });
    return Array.isArray(r.data) ? r.data : (r.data?.data ?? []);
  };

  const hrisPage = async (order) => {
    const url = new URL('https://api.avegabros.org/website/id-employees');
    url.searchParams.append('key', process.env.HRIS_API_KEY);
    url.searchParams.append('status', 'Active');
    url.searchParams.append('limit', '100');
    url.searchParams.append('page', '0');
    url.searchParams.append('order', order);
    url.searchParams.append('sort', 'id');
    const r = await axios.get(url.toString(), { timeout: 15000 });
    return Array.isArray(r.data) ? r.data : (r.data?.data ?? []);
  };

  try {
    // ── Step 1: Local saved_ids lookup (fastest — no HRIS scan needed) ──
    if (isHash) {
      const savedIds = readSavedIds();
      const localMatch = savedIds.find(e => e.hash && e.hash.toLowerCase() === tokenParam.toLowerCase() && e.active !== false) ||
                         savedIds.find(e => e.hash && e.hash.toLowerCase() === tokenParam.toLowerCase());
      if (localMatch && localMatch.empCode) {
        console.log(`[VERIFY] local match: empCode=${localMatch.empCode}`);
        try {
          const list = await hrisSearch(localMatch.empCode);
          const emp = list.find(e => (e.employee_id || '').toLowerCase() === localMatch.empCode.toLowerCase());
          if (emp) {
            console.log(`[VERIFY] success via local+hris: ${emp.employee_id}`);
            return res.json(buildResponse(emp));
          }
        } catch (hrisErr) {
          console.log(`[VERIFY] HRIS unreachable, checking local employee store: ${hrisErr.message}`);
        }
        const localEmp = findLocalEmployeeByCode(localMatch.empCode);
        if (localEmp) {
          console.log(`[VERIFY] success via local employee store: ${localEmp.employee_id}`);
          return res.json(buildResponse(localEmp));
        }
        return res.json({ found: true, empCode: localMatch.empCode, name: localMatch.employeeName, position: localMatch.position || '', company: localMatch.company || '', photo: null, emergencyPerson: '', emergencyNum: '', employmentStatus: '', status: BADGE_VALID, statusLabel: BADGE_VALID_LABEL, isActive: true });
      }
    }

    // ── Step 2: In-memory hash cache ──
    if (isHash) {
      const cachedEmpCode = getCachedEmpCode(tokenParam.toLowerCase());
      if (cachedEmpCode) {
        console.log(`[VERIFY] cache hit: empCode=${cachedEmpCode}`);
        try {
          const list = await hrisSearch(cachedEmpCode);
          const emp = list.find(e => (e.employee_id || '').toLowerCase() === cachedEmpCode.toLowerCase());
          if (emp) {
            console.log(`[VERIFY] success via cache: ${emp.employee_id}`);
            return res.json(buildResponse(emp));
          }
        } catch (hrisErr) {
          console.log(`[VERIFY] HRIS unreachable on cache hit: ${hrisErr.message}`);
        }
        const localEmp = findLocalEmployeeByCode(cachedEmpCode);
        if (localEmp) {
          console.log(`[VERIFY] success via cache+local store: ${localEmp.employee_id}`);
          return res.json(buildResponse(localEmp));
        }
      }
    }

    // ── Step 3: Local employee store — hash match ──
    let emp;

    if (isHash) {
      const allEmployees = getEmployeeList();
      console.log(`[VERIFY] scanning local store of ${allEmployees.length} employees`);
      emp = allEmployees.find(e => hashEmpCode(e.employee_id || '') === tokenParam.toLowerCase());
      if (emp) {
        setCachedEmpCode(tokenParam.toLowerCase(), emp.employee_id);
        // Fetch fresh status from HRIS using direct search
        try {
          const list = await hrisSearch(emp.employee_id);
          const fresh = list.find(e => (e.employee_id || '').toLowerCase() === emp.employee_id.toLowerCase());
          if (fresh) emp = fresh;
        } catch (e) { /* use local synced version */ }
      }
    } else {
      // Legacy: direct employee_id search
      try {
        const list = await hrisSearch(tokenParam);
        console.log(`[VERIFY] legacy list=${list.length}`);
        emp = list.find(e => (e.employee_id || '').toLowerCase() === tokenParam.toLowerCase()) || list[0];
      } catch (e) {
        emp = findLocalEmployeeByCode(tokenParam);
      }
      if (!emp) {
        emp = findLocalEmployeeByCode(tokenParam);
      }
    }

    console.log(`[VERIFY] final emp=${emp?.employee_id ?? 'NOT FOUND'}`);
    if (!emp) return res.status(404).json({ found: false, status: 'NOT FOUND' });

    return res.json(buildResponse(emp));

  } catch (error) {
    if (error.response?.status === 401) {
      hrisToken = null;
      return res.status(503).json({ error: 'Auth error, please retry' });
    }
    console.error('[VERIFY] Error:', error.message);
    res.status(500).json({ error: 'Verification failed' });
  }
});

// ── Company Logo ──
app.get('/api/company-logo', async (req, res) => {
  const localLogo = path.join(IMAGES_PATH, 'company-logo', 'av.png');
  if (fs.existsSync(localLogo)) {
    return res.sendFile(localLogo);
  }
  if (isGoogleDriveConfigured()) {
    try {
      const driveLogo = await findFileInAvpassPath('company-logo/av.png');
      if (driveLogo?.id) {
        const stream = await getDriveFileStream(driveLogo.id);
        if (stream) {
          res.setHeader('Content-Type', driveLogo.mimeType || 'image/png');
          return stream.pipe(res);
        }
      }
    } catch (err) {
      console.log('[LOGO] Google Drive lookup failed:', err.message);
    }
  }
  res.redirect(process.env.COMPANY_LOGO_URL || 'https://abas.avegabros.org/assets/images/logo.png');
});

// ── Verification Page (served at /verify/:token) ──
app.get('/verify/:token', (req, res) => {
  const { token: tokenParam } = req.params;
  res.send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8"/>
  <meta name="viewport" content="width=device-width, initial-scale=1.0"/>
  <title>ID Verification — AVPass</title>
  <style>
    *{box-sizing:border-box;margin:0;padding:0}
    body{min-height:100vh;display:flex;align-items:center;justify-content:center;
      background:linear-gradient(135deg,#667eea 0%,#764ba2 50%,#ec4899 100%);
      font-family:'Segoe UI',system-ui,sans-serif;padding:24px}
    .card{background:#fff;border-radius:24px;padding:40px 32px;max-width:400px;width:100%;
      box-shadow:0 24px 64px rgba(0,0,0,0.2);text-align:center;animation:pop 0.4s cubic-bezier(0.34,1.56,0.64,1)}
    @keyframes pop{from{opacity:0;transform:scale(0.85)}to{opacity:1;transform:scale(1)}}
    .logo{width:80px;height:80px;display:flex;align-items:center;justify-content:center;
      margin:0 auto 16px}
    .logo img{max-width:80px;max-height:80px;object-fit:contain;border-radius:8px}
    .logo-fallback{background:linear-gradient(135deg,#667eea,#764ba2);border-radius:16px;
      width:56px;height:56px;display:flex;align-items:center;justify-content:center;
      box-shadow:0 8px 24px rgba(102,126,234,0.4);font-size:24px}
    .brand{font-size:11px;font-weight:700;letter-spacing:3px;color:#94a3b8;
      text-transform:uppercase;margin-bottom:24px}
    .photo{width:88px;height:88px;border-radius:50%;object-fit:cover;
      border:4px solid #f1f5f9;margin:0 auto 16px;display:block;
      box-shadow:0 4px 16px rgba(0,0,0,0.1)}
    .photo-placeholder{width:88px;height:88px;border-radius:50%;background:#e2e8f0;
      display:flex;align-items:center;justify-content:center;margin:0 auto 16px;
      font-size:32px;font-weight:700;color:#94a3b8}
    .name{font-size:20px;font-weight:800;color:#0f172a;margin-bottom:4px}
    .emp-code{font-size:12px;font-weight:700;color:#667eea;font-family:monospace;margin-bottom:6px;letter-spacing:0.5px}
    .position{font-size:13px;color:#64748b;margin-bottom:4px}
    .company{font-size:12px;color:#94a3b8;margin-bottom:24px}
    .badge{display:inline-flex;flex-direction:column;align-items:center;justify-content:center;gap:4px;padding:12px 26px;
      border-radius:16px;margin-bottom:16px}
    .badge-main{display:inline-flex;align-items:center;gap:8px;font-size:18px;font-weight:800;letter-spacing:1.2px;line-height:1.1}
    .badge-sub{font-size:12px;font-weight:600;letter-spacing:0.3px;opacity:0.9}
    .badge.active{background:#ecfdf5;color:#059669;border:2px solid #a7f3d0}
    .badge.inactive{background:#fef2f2;color:#dc2626;border:2px solid #fecaca}
    .badge .dot{width:11px;height:11px;border-radius:50%;flex-shrink:0}
    .badge.active .dot{background:#10b981;box-shadow:0 0 0 3px #a7f3d055}
    .badge.inactive .dot{background:#ef4444;box-shadow:0 0 0 3px #fecaca55}
    .status-note{font-size:12px;color:#b91c1c;background:#fef2f2;border:1px solid #fecaca;
      border-radius:10px;padding:10px 14px;margin-bottom:16px;line-height:1.4}
    .footer{font-size:11px;color:#cbd5e1;margin-top:8px}
    .loading{color:#94a3b8;font-size:14px;margin:24px 0}
    .error{background:#fef2f2;color:#dc2626;padding:16px;border-radius:12px;
      font-size:13px;margin:16px 0;border:1px solid #fecaca}
    .spinner{width:32px;height:32px;border:3px solid #e2e8f0;border-top-color:#667eea;
      border-radius:50%;animation:spin 0.8s linear infinite;margin:16px auto}
    @keyframes spin{to{transform:rotate(360deg)}}
  </style>
</head>
<body>
  <div class="card" id="card">
    <div class="logo" id="logo-wrap">
      <img src="/api/company-logo" id="company-logo-img" alt="" style="max-width:80px;max-height:80px;object-fit:contain;border-radius:8px"/>
      <div id="logo-fallback" class="logo-fallback" style="display:none">🛡</div>
    </div>
    <div class="brand">AVPass ID Verification</div>
    <div class="spinner"></div>
    <div class="loading">Verifying employee ID...</div>
  </div>
  <script>
    // Handle logo fallback safely — no innerHTML needed
    var logoImg = document.getElementById('company-logo-img');
    var logoFallback = document.getElementById('logo-fallback');
    if (logoImg) {
      logoImg.onerror = function() {
        logoImg.style.display = 'none';
        logoFallback.style.display = 'flex';
      };
    }

    function makeLogo() {
      var wrap = document.createElement('div');
      wrap.className = 'logo';
      var img = document.createElement('img');
      img.id = 'company-logo-img';
      img.src = '/api/company-logo';
      img.style.cssText = 'max-width:80px;max-height:80px;object-fit:contain;border-radius:8px';
      var fb = document.createElement('div');
      fb.className = 'logo-fallback';
      fb.style.display = 'none';
      fb.textContent = '🛡';
      img.onerror = function() { img.style.display = 'none'; fb.style.display = 'flex'; };
      wrap.appendChild(img);
      wrap.appendChild(fb);
      return wrap.outerHTML;
    }

    (async () => {
      const tokenParam = ${JSON.stringify(tokenParam)};
      const card = document.getElementById('card');
      const LOGO = makeLogo();

      function setCard(html) {
        card.innerHTML = LOGO + html;
      }

      try {
        const res = await fetch('/api/verify/' + encodeURIComponent(tokenParam));
        const data = await res.json();

        if (!data.found) {
          setCard(
            '<div class="brand">AVPass ID Verification</div>' +
            '<div class="error">⚠ Employee not found. This ID card may be invalid or not registered in the system.</div>' +
            '<div class="footer">If you believe this is an error, please contact HR.</div>'
          );
          return;
        }

        const initial = (data.name || '?').charAt(0);
        const photoFilename = data.photo ? data.photo.split('/').pop() : '';
        const photoUrl = photoFilename ? '/images/' + photoFilename : '';

        let photoHtml = '<div class="photo-placeholder">' + initial + '</div>';
        if (photoUrl) {
          photoHtml = '<img class="photo" id="emp-photo" src="' + photoUrl + '" crossorigin="anonymous"/>' +
                      '<div class="photo-placeholder" id="emp-initial" style="display:none">' + initial + '</div>';
        }

        const badgeClass = data.isActive ? 'active' : 'inactive';
        const badgeLabel = data.statusLabel || (data.isActive ? 'Active Employee' : 'No Longer Employed');
        const empCodeHtml = data.empCode ? '<div class="emp-code">' + data.empCode + '</div>' : '';
        const companyHtml = data.company ? '<div class="company">' + data.company + '</div>' : '';
        const statusNoteHtml = data.isActive
          ? ''
          : '<div class="status-note">This employee is no longer active in company records. Please do not honor this ID and contact HR if presented.</div>';

        setCard(
          '<div class="brand">AVPass ID Verification</div>' +
          photoHtml +
          '<div class="name">' + (data.name || '—') + '</div>' +
          empCodeHtml +
          '<div class="position">' + (data.position || '') + '</div>' +
          companyHtml +
          '<div class="badge ' + badgeClass + '">' +
            '<div class="badge-main"><div class="dot"></div><span>' + data.status + '</span></div>' +
            '<div class="badge-sub">' + badgeLabel + '</div>' +
          '</div>' +
          statusNoteHtml +
          '<div class="footer">Verified · ' + new Date().toLocaleString() + '</div>'
        );

        // Re-attach logo fallback handler after innerHTML reset
        var newLogoImg = card.querySelector('img[id="company-logo-img"]');
        var newFb = card.querySelector('.logo-fallback');
        if (newLogoImg && newFb) {
          newLogoImg.onerror = function() { newLogoImg.style.display = 'none'; newFb.style.display = 'flex'; };
        }

        // Handle employee photo error
        const imgEl = document.getElementById('emp-photo');
        const initEl = document.getElementById('emp-initial');
        if (imgEl && initEl) {
          imgEl.onerror = function() { imgEl.style.display = 'none'; initEl.style.display = 'flex'; };
        }

      } catch(e) {
        setCard(
          '<div class="brand">AVPass ID Verification</div>' +
          '<div class="error">⚠ Could not connect to verification server. Please try again.</div>'
        );
      }
    })();
  </script>
</body>
</html>`);
});

// ==========================================

// ==========================================
// AUTH — persisted to data/users.json
// ==========================================

function hashPassword(password) {
  return crypto.createHash('sha256').update(password).digest('hex');
}

function loadUsers() {
  if (fs.existsSync(USERS_FILE)) {
    try { return JSON.parse(fs.readFileSync(USERS_FILE, 'utf8')); } catch {}
  }
  // First-run: seed a default admin account so you can always log in
  const defaultUsers = [
    { id: 1, username: 'admin', passwordHash: hashPassword('admin123'), role: 'admin', createdAt: new Date().toISOString() }
  ];
  fs.writeFileSync(USERS_FILE, JSON.stringify(defaultUsers, null, 2));
  console.log('[AUTH] Created default admin account (admin / admin123)');
  return defaultUsers;
}

function saveUsers(users) {
  fs.writeFileSync(USERS_FILE, JSON.stringify(users, null, 2));
}

function generateToken(user) {
  // Simple signed token: base64(payload).base64(signature)
  const payload = Buffer.from(JSON.stringify({ id: user.id, username: user.username, role: user.role })).toString('base64');
  const secret = process.env.JWT_SECRET || 'avpass-secret-key';
  const sig = crypto.createHmac('sha256', secret).update(payload).digest('hex');
  return `${payload}.${sig}`;
}

function verifyToken(token) {
  try {
    const [payload, sig] = token.split('.');
    const secret = process.env.JWT_SECRET || 'avpass-secret-key';
    const expected = crypto.createHmac('sha256', secret).update(payload).digest('hex');
    if (sig !== expected) return null;
    return JSON.parse(Buffer.from(payload, 'base64').toString('utf8'));
  } catch { return null; }
}

// POST /api/auth/login
app.post('/api/auth/login', (req, res) => {
  const { username, password } = req.body || {};
  if (!username || !password) return res.status(400).json({ message: 'Username and password required' });
  const users = loadUsers();
  const user = users.find(u => u.username.toLowerCase() === username.toLowerCase());
  if (!user || user.passwordHash !== hashPassword(password)) {
    return res.status(401).json({ message: 'Invalid username or password' });
  }
  const token = generateToken(user);
  console.log(`[AUTH] Login: ${user.username} (${user.role})`);
  res.json({ token, username: user.username, role: user.role });
});

// GET /api/auth/users — list all accounts (no passwords)
app.get('/api/auth/users', (req, res) => {
  const users = loadUsers().map(({ passwordHash, ...u }) => u);
  res.json(users);
});

// POST /api/auth/users — create new account
app.post('/api/auth/users', (req, res) => {
  const { username, password, role } = req.body || {};
  if (!username || !password) return res.status(400).json({ message: 'Username and password required' });
  if (password.length < 6) return res.status(400).json({ message: 'Password must be at least 6 characters' });
  const users = loadUsers();
  if (users.find(u => u.username.toLowerCase() === username.toLowerCase())) {
    return res.status(409).json({ message: 'Username already exists' });
  }
  const newUser = {
    id: Date.now(),
    username: username.trim(),
    passwordHash: hashPassword(password),
    role: role === 'admin' ? 'admin' : 'user',
    createdAt: new Date().toISOString(),
  };
  users.push(newUser);
  saveUsers(users);
  console.log(`[AUTH] Created user: ${newUser.username} (${newUser.role})`);
  const { passwordHash, ...safe } = newUser;
  res.status(201).json(safe);
});

// DELETE /api/auth/users/:id
app.delete('/api/auth/users/:id', (req, res) => {
  const users = loadUsers();
  const idx = users.findIndex(u => String(u.id) === String(req.params.id));
  if (idx === -1) return res.status(404).json({ message: 'User not found' });
  const removed = users.splice(idx, 1)[0];
  saveUsers(users);
  console.log(`[AUTH] Deleted user: ${removed.username}`);
  res.sendStatus(200);
});

// PATCH /api/auth/users/:id/password
app.patch('/api/auth/users/:id/password', (req, res) => {
  const { password } = req.body || {};
  if (!password || password.length < 6) return res.status(400).json({ message: 'Password must be at least 6 characters' });
  const users = loadUsers();
  const user = users.find(u => String(u.id) === String(req.params.id));
  if (!user) return res.status(404).json({ message: 'User not found' });
  user.passwordHash = hashPassword(password);
  saveUsers(users);
  console.log(`[AUTH] Password changed for: ${user.username}`);
  res.sendStatus(200);
});

// ==========================================

// Database
app.get('/api/database', (req, res) => {
  res.json(fs.existsSync(DB_FILE) ? JSON.parse(fs.readFileSync(DB_FILE, 'utf8')) : []);
});
app.post('/api/database', (req, res) => {
  fs.writeFileSync(DB_FILE, JSON.stringify(req.body, null, 2));
  console.log(`[SUCCESS] database.json saved (${req.body.length} items)`);
  res.sendStatus(200);
});

// Records
app.get('/api/records', (req, res) => {
  res.json(fs.existsSync(RECORDS_FILE) ? JSON.parse(fs.readFileSync(RECORDS_FILE, 'utf8')) : []);
});
app.post('/api/records', (req, res) => {
  fs.writeFileSync(RECORDS_FILE, JSON.stringify(req.body, null, 2));
  console.log(`[SUCCESS] records.json saved (${req.body.length} items)`);
  res.sendStatus(200);
});
app.delete('/api/records/:id', (req, res) => {
  if (!fs.existsSync(RECORDS_FILE)) return res.sendStatus(404);
  const records = JSON.parse(fs.readFileSync(RECORDS_FILE, 'utf8'));
  const target = records.find(r => String(r.id) === req.params.id);
  if (target) { deleteImageFile(target.signature); deleteImageFile(target.photo); }
  fs.writeFileSync(RECORDS_FILE, JSON.stringify(records.filter(r => String(r.id) !== req.params.id), null, 2));
  res.sendStatus(200);
});

// Templates — saves full front/back layout including background images as base64
app.get('/api/templates', (req, res) => {
  res.json(fs.existsSync(TEMPLATES_FILE) ? JSON.parse(fs.readFileSync(TEMPLATES_FILE, 'utf8')) : []);
});
app.post('/api/templates', (req, res) => {
  fs.writeFileSync(TEMPLATES_FILE, JSON.stringify(req.body, null, 2));
  console.log(`[SUCCESS] templates.json saved (${req.body.length} templates)`);
  res.sendStatus(200);
});

// Health check endpoint
app.get(['/health', '/api/health'], (req, res) => {
  res.json({ status: 'UP', timestamp: new Date().toISOString() });
});

// Saved IDs — stores rendered front+back PNG as base64 per employee
const IDS_FILE = path.join(DATA_PATH, 'saved_ids.json');

const readSavedIds = () => fs.existsSync(IDS_FILE) ? JSON.parse(fs.readFileSync(IDS_FILE, 'utf8')) : [];

app.get('/api/saved-ids', (req, res) => {
  let data = readSavedIds();
  if (req.query.empCode) {
    const code = req.query.empCode.toLowerCase();
    data = data.filter(e => (e.empCode || '').toLowerCase() === code);
  }
  res.json(data);
});
app.post('/api/saved-ids', async (req, res) => {
  const existing = readSavedIds();
  const newEntry = req.body; // { id, employeeName, empCode, company, frontImg, backImg, avatarImg, signatureImg, savedAt, abasRequestId, abasEmployeeId }
  // Auto-generate hash from empCode if provided
  if (newEntry.empCode && !newEntry.hash) {
    newEntry.hash = hashEmpCode(newEntry.empCode);
  }
  
  newEntry.abasRequestId = newEntry.abasRequestId || null;
  newEntry.abasEmployeeId = newEntry.abasEmployeeId || null;
  newEntry.active = true;

  // Upload to Google Drive under /ABAS/avpass/employees/<employee-id>
  const empIdFolder = newEntry.empCode || newEntry.abasEmployeeId || newEntry.employeeName || 'unknown';
  const cleanedEmpId = String(empIdFolder)
    .toLowerCase()
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9_\-]/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_|_$/g, '');

  const timestamp = Date.now();
  const empFolderSegments = ['employees', cleanedEmpId];

  if (newEntry.frontImg && newEntry.frontImg.startsWith('data:')) {
    newEntry.frontImg = await uploadBase64ToDrive(newEntry.frontImg, empFolderSegments, `company_id_front_${timestamp}.png`, 'image/png');
  }
  if (newEntry.backImg && newEntry.backImg.startsWith('data:')) {
    newEntry.backImg = await uploadBase64ToDrive(newEntry.backImg, empFolderSegments, `company_id_back_${timestamp}.png`, 'image/png');
  }
  if (newEntry.avatarImg && newEntry.avatarImg.startsWith('data:')) {
    newEntry.avatarImg = await uploadBase64ToDrive(newEntry.avatarImg, empFolderSegments, `avatar_${timestamp}.png`, 'image/png');
  }
  if (newEntry.signatureImg && newEntry.signatureImg.startsWith('data:')) {
    newEntry.signatureImg = await uploadBase64ToDrive(newEntry.signatureImg, empFolderSegments, `signature_${timestamp}.png`, 'image/png');
  }

  // Deactivate previous active saved IDs for the same employee
  const updated = existing.map(e => {
    const isSameEmp = (e.empCode && newEntry.empCode && String(e.empCode).toLowerCase() === String(newEntry.empCode).toLowerCase()) ||
                      (e.employeeName === newEntry.employeeName && e.company === newEntry.company);
    if (isSameEmp && e.active !== false) {
      return { ...e, active: false };
    }
    return e;
  });

  updated.push(newEntry);
  fs.writeFileSync(IDS_FILE, JSON.stringify(updated, null, 2));
  console.log(`[SUCCESS] ID saved for ${newEntry.employeeName} (empCode=${newEntry.empCode} hash=${newEntry.hash})`);
  res.sendStatus(200);
});
app.delete('/api/saved-ids/:id', (req, res) => {
  if (!fs.existsSync(IDS_FILE)) return res.sendStatus(404);
  const updated = JSON.parse(fs.readFileSync(IDS_FILE, 'utf8')).filter(e => e.id !== req.params.id);
  fs.writeFileSync(IDS_FILE, JSON.stringify(updated, null, 2));
  res.sendStatus(200);
});
app.patch('/api/saved-ids/:id', async (req, res) => {
  try {
    const data = JSON.parse(fs.readFileSync(IDS_FILE, 'utf8'));
    const idx = data.findIndex(e => String(e.id) === String(req.params.id));
    if (idx === -1) return res.status(404).json({ error: 'Not found' });
    
    const updates = req.body;
    const empIdFolder = updates.empCode || data[idx].empCode || updates.abasEmployeeId || data[idx].abasEmployeeId || updates.employeeName || data[idx].employeeName || 'unknown';
    const cleanedEmpId = String(empIdFolder)
      .toLowerCase()
      .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-z0-9_\-]/g, '_')
      .replace(/_+/g, '_')
      .replace(/^_|_$/g, '');

    const timestamp = Date.now();
    const empFolderSegments = ['employees', cleanedEmpId];

    if (updates.frontImg && updates.frontImg.startsWith('data:')) {
      updates.frontImg = await uploadBase64ToDrive(updates.frontImg, empFolderSegments, `company_id_front_${timestamp}.png`, 'image/png');
    }
    if (updates.backImg && updates.backImg.startsWith('data:')) {
      updates.backImg = await uploadBase64ToDrive(updates.backImg, empFolderSegments, `company_id_back_${timestamp}.png`, 'image/png');
    }
    if (updates.avatarImg && updates.avatarImg.startsWith('data:')) {
      updates.avatarImg = await uploadBase64ToDrive(updates.avatarImg, empFolderSegments, `avatar_${timestamp}.png`, 'image/png');
    }
    if (updates.signatureImg && updates.signatureImg.startsWith('data:')) {
      updates.signatureImg = await uploadBase64ToDrive(updates.signatureImg, empFolderSegments, `signature_${timestamp}.png`, 'image/png');
    }

    data[idx] = { ...data[idx], ...updates };
    fs.writeFileSync(IDS_FILE, JSON.stringify(data, null, 2));
    res.json(data[idx]);
  } catch (e) {
    console.error('[PATCH saved-ids] Error:', e.message);
    res.status(500).json({ error: 'Server error' });
  }
});

// ── ID Requests ──
const ID_REQUESTS_FILE = path.join(DATA_PATH, 'id_requests.json');

const readRequests = () => fs.existsSync(ID_REQUESTS_FILE) ? JSON.parse(fs.readFileSync(ID_REQUESTS_FILE, 'utf8')) : [];
const writeRequests = (data) => fs.writeFileSync(ID_REQUESTS_FILE, JSON.stringify(data, null, 2));

// GET all requests
app.get('/api/id-requests', (req, res) => {
  res.json(readRequests());
});

// POST create new request
app.post('/api/id-requests', (req, res) => {
  const requests = readRequests();
  const now = new Date().toISOString();
  const newReq = {
    id: `REQ-${Date.now()}`,
    employeeName: req.body.employeeName || '',
    empCode:      req.body.empCode      || '',
    company:      req.body.company      || '',
    department:   req.body.department   || '',
    position:     req.body.position     || '',
    purpose:      req.body.purpose      || '',
    requestedBy:  req.body.requestedBy  || 'unknown',
    status: 'pending',
    statusHistory: [{ status: 'pending', note: 'Request submitted', changedAt: now }],
    createdAt: now,
    updatedAt: now,
    abasRequestId: req.body.abasRequestId || null,
    abasEmployeeId: req.body.abasEmployeeId || null,
    iraafId:       req.body.iraafId       || null,
    pictureUrl:    req.body.pictureUrl    || null,
    signatureUrl:  req.body.signatureUrl  || null,
    supportingDocUrl: req.body.supportingDocUrl || null,
    verifierName:  req.body.verifierName  || null,
    approverName:  req.body.approverName  || null,
  };
  requests.unshift(newReq);
  writeRequests(requests);
  console.log(`[ID REQUEST] Created ${newReq.id} for ${newReq.employeeName}`);
  res.status(201).json(newReq);
});

// Helper to determine the correct ABAS URL fallback
function getAbasUrl(req) {
  if (process.env.ABAS_URL) {
    return process.env.ABAS_URL;
  }
  const host = req?.headers?.host || '';
  if (host.includes('staging') || host.includes('dev') || process.env.NODE_ENV === 'staging' || process.env.NODE_ENV === 'development') {
    return 'https://abas-staging.avegabros.net';
  }
  return 'https://abas.avegabros.org';
}

// POST /api/notify-abas  — called by fluffy frontend when ID is saved & ready
app.post('/api/notify-abas', express.json(), async (req, res) => {
  const { abasRequestId, savedIdId } = req.body;
  if (!abasRequestId || !savedIdId) {
    return res.status(400).json({ error: 'abasRequestId and savedIdId required' });
  }

  const ABAS_URL = getAbasUrl(req);
  const ABAS_API_KEY = process.env.ABAS_API_KEY || '';

  try {
    const savedIds = readSavedIds();
    const entry = savedIds.find(e => String(e.id) === String(savedIdId));
    if (!entry) return res.status(404).json({ error: 'Saved ID not found' });

    const payload = {
      abasRequestId,
      savedIdId: entry.id,
      empCode: entry.empCode,
      employeeName: entry.employeeName,
      frontImgFilename: entry.frontImg ? entry.frontImg.split('/').pop() : null,
      backImgFilename: entry.backImg ? entry.backImg.split('/').pop() : null,
      savedAt: entry.savedAt,
    };

    const response = await axios.post(
      `${ABAS_URL.replace(/\/$/, '')}/Corporate_Services/id_ready_webhook`,
      payload,
      {
        headers: {
          'Content-Type': 'application/json',
          'X-Abas-Api-Key': ABAS_API_KEY,
        },
        timeout: 10000,
      }
    );

    console.log(`[NOTIFY-ABAS] Notified ABAS for request ${abasRequestId}:`, response.status);
    res.json({ success: true, status: response.status });
  } catch (err) {
    console.error('[NOTIFY-ABAS] Failed to notify ABAS:', err.message);
    res.status(500).json({ error: 'Failed to notify ABAS', detail: err.message });
  }
});

// GET /api/test-abas-connection — Test connection to ABAS webhook
app.get('/api/test-abas-connection', async (req, res) => {
  const ABAS_URL = getAbasUrl(req);
  const ABAS_API_KEY = process.env.ABAS_API_KEY || '';

  try {
    const response = await axios.post(
      `${ABAS_URL.replace(/\/$/, '')}/Corporate_Services/webhook_handshake`,
      {},
      {
        headers: {
          'Content-Type': 'application/json',
          'X-Abas-Api-Key': ABAS_API_KEY,
        },
        timeout: 5000,
      }
    );
    res.json({ success: true, message: 'Handshake successful!', data: response.data });
  } catch (err) {
    res.status(500).json({ success: false, error: 'Handshake failed', detail: err.message });
  }
});

// Webhook helper to notify ABAS of status changes
async function notifyAbasOfStatus(abasRequestId, status, details = {}, req = null) {
  if (!abasRequestId) return;
  const ABAS_URL = getAbasUrl(req);
  const ABAS_API_KEY = process.env.ABAS_API_KEY || '';

  try {
    const payload = {
      abasRequestId,
      status,
      ...details
    };
    
    const response = await axios.post(
      `${ABAS_URL.replace(/\/$/, '')}/Corporate_Services/id_status_webhook`,
      payload,
      {
        headers: {
          'Content-Type': 'application/json',
          'X-Abas-Api-Key': ABAS_API_KEY,
        },
        timeout: 10000,
      }
    );
    console.log(`[NOTIFY-ABAS-STATUS] Status updated for request ${abasRequestId} to ${status}:`, response.status);
    return true;
  } catch (err) {
    console.error(`[NOTIFY-ABAS-STATUS] Failed to update ABAS status for request ${abasRequestId}:`, err.message);
    return false;
  }
}

// POST update request status by abasRequestId (called by ABAS sync)
app.post('/api/id-requests/abas/:abasRequestId', express.json(), async (req, res) => {
  const requests = readRequests();
  const abasId = req.params.abasRequestId;
  let idx = requests.findIndex(r => r.abasRequestId && String(r.abasRequestId) === String(abasId));
  
  if (idx === -1) {
    const ABAS_URL = getAbasUrl(req);
    const ABAS_API_KEY = process.env.ABAS_API_KEY || '';
    try {
      console.log(`[ID REQUEST Sync] Request not found locally. Fetching request ${abasId} from ABAS...`);
      const response = await axios.get(
        `${ABAS_URL.replace(/\/$/, '')}/Corporate_Services/get_id_request_api/${abasId}`,
        {
          headers: {
            'X-Abas-Api-Key': ABAS_API_KEY,
          },
          timeout: 8000,
        }
      );
      
      if (response.data && response.data.id) {
        const now = new Date().toISOString();
        const newReq = {
          id: `REQ-${Date.now()}`,
          employeeName: response.data.employeeName || '',
          empCode:      response.data.empCode      || '',
          company:      response.data.company      || '',
          department:   response.data.department   || '',
          position:     response.data.position     || '',
          purpose:      response.data.purpose      || '',
          requestedBy:  response.data.requestedBy  || 'ABAS-HR',
          status:       ((s) => {
            const raw = (s || 'pending').toString().trim().toLowerCase();
            if (raw === 'id_ready' || raw === 'id ready' || raw === 'ready') return 'for releasing';
            if (raw === 'claimed') return 'claimed';
            return raw;
          })(response.data.status),
          statusHistory: [{ status: ((s) => {
            const raw = (s || 'pending').toString().trim().toLowerCase();
            if (raw === 'id_ready' || raw === 'id ready' || raw === 'ready') return 'for releasing';
            if (raw === 'claimed') return 'claimed';
            return raw;
          })(response.data.status), note: 'Synced from ABAS', changedAt: now }],
          createdAt:    now,
          updatedAt:    now,
          abasRequestId: response.data.abasRequestId || null,
          abasEmployeeId: response.data.abasEmployeeId || null,
          iraafId:       response.data.iraafId       || null,
          pictureUrl:    response.data.pictureUrl    || null,
          signatureUrl:  response.data.signatureUrl  || null,
          supportingDocUrl: response.data.supportingDocUrl || null,
          verifierName:  response.data.verifierName  || null,
          approverName:  response.data.approverName  || null,
        };
        requests.unshift(newReq);
        writeRequests(requests);
        console.log(`[ID REQUEST Sync] Successfully fetched and created request ${newReq.id} for ${newReq.employeeName}`);
        idx = 0;
      }
    } catch (err) {
      console.error(`[ID REQUEST Sync] Failed to fetch request from ABAS:`, err.message);
    }
  }

  if (idx === -1) return res.status(404).json({ error: 'Request not found' });

  const existing = requests[idx];
  const now = new Date().toISOString();
  const { status, note, iraafNo } = req.body;
  let changed = false;

  if (iraafNo && existing.iraafId !== iraafNo) {
    existing.iraafId = iraafNo;
    changed = true;
  }

  if (status) {
    const rawStatus = status.trim().toLowerCase();
    let mappedStatus = rawStatus;
    if (rawStatus === 'id_ready' || rawStatus === 'id ready' || rawStatus === 'ready') {
      mappedStatus = 'for releasing';
    } else if (rawStatus === 'claimed') {
      mappedStatus = 'claimed';
    }

    if (mappedStatus !== existing.status) {
      existing.status = mappedStatus;
      existing.statusHistory = [
        ...(existing.statusHistory || []),
        { status: mappedStatus, note: note || 'Updated from ABAS IT Helpdesk', changedAt: now }
      ];
      existing.updatedAt = now;
      changed = true;
    }
  }

  if (changed) {
    requests[idx] = existing;
    writeRequests(requests);
    console.log(`[ID REQUEST Webhook] Updated ${existing.id} → status: ${existing.status}, iraafId: ${existing.iraafId} via ABAS sync`);
  }
  res.json(existing);
});

// PATCH update request (fields or status)
app.patch('/api/id-requests/:id', async (req, res) => {
  const requests = readRequests();
  const idx = requests.findIndex(r => r.id === req.params.id);
  if (idx === -1) return res.status(404).json({ error: 'Not found' });

  const existing = requests[idx];
  const now = new Date().toISOString();
  const { status, note, ...fields } = req.body;

  // Merge editable fields
  const updated = { ...existing, ...fields, updatedAt: now };

  // If status is being changed, push to history
  if (status && status !== existing.status) {
    updated.status = status;
    updated.statusHistory = [
      ...(existing.statusHistory || []),
      { status, note: note || '', changedAt: now },
    ];

    // Trigger ABAS notification of status change
    if (updated.abasRequestId) {
      await notifyAbasOfStatus(updated.abasRequestId, status, {
        requestId: updated.id,
        employeeName: updated.employeeName,
        empCode: updated.empCode,
        iraafId: updated.iraafId,
        note: note || ''
      }, req);
    }
  }

  requests[idx] = updated;
  writeRequests(requests);
  console.log(`[ID REQUEST] Updated ${req.params.id} → status: ${updated.status}`);
  res.json(updated);
});

// DELETE request
app.delete('/api/id-requests/:id', (req, res) => {
  const requests = readRequests();
  const target = requests.find(r => r.id === req.params.id);
  if (!target) return res.status(404).json({ error: 'Not found' });
  writeRequests(requests.filter(r => r.id !== req.params.id));
  console.log(`[ID REQUEST] Deleted ${req.params.id}`);
  res.sendStatus(200);
});

// ── Serve built frontend from dist/ ──
const DIST_PATH = path.join(__dirname, '..', 'dist');
if (fs.existsSync(DIST_PATH)) {
  app.use(express.static(DIST_PATH));
  // Catch-all: return index.html for any non-API route (React Router support)
  app.get('/{*path}', (req, res) => {
    res.sendFile(path.join(DIST_PATH, 'index.html'));
  });
  console.log(`[STATIC] Serving frontend from: ${DIST_PATH}`);
} else {
  console.warn(`[STATIC] No dist/ folder found. Run 'npm run build' first.`);
}

app.listen(PORT, '0.0.0.0', () => {
  console.log(`-----------------------------------------`);
  console.log(`Server is LIVE on port ${PORT}`);
  console.log(`Open: http://localhost:${PORT}`);
  console.log(`Images saved to: ${IMAGES_PATH}`);
  console.log(`-----------------------------------------`);
});
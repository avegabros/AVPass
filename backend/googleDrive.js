import fs from 'fs';
import path from 'path';
import { Readable } from 'stream';
import { fileURLToPath } from 'url';
import { google } from 'googleapis';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const DRIVE_SCOPES = ['https://www.googleapis.com/auth/drive'];
const DEFAULT_CREDENTIALS_PATH = path.join(__dirname, 'config', 'google-service-account.json');

const folderCache = new Map();
const folderLocks = new Map();

let cachedCredentials = undefined;
let cachedDriveClient = null;
let cachedAuthMode = null;

function parseCredentialsFromEnv(raw) {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    try {
      const decoded = Buffer.from(trimmed, 'base64').toString('utf8');
      return JSON.parse(decoded);
    } catch {
      return null;
    }
  }
}

export function loadServiceAccountCredentials() {
  if (cachedCredentials !== undefined) return cachedCredentials;

  const envJson = parseCredentialsFromEnv(process.env.GOOGLE_DRIVE_CREDENTIALS_JSON);
  if (envJson?.client_email && envJson?.private_key) {
    cachedCredentials = envJson;
    return cachedCredentials;
  }

  const configuredPath = process.env.GOOGLE_DRIVE_CREDENTIALS_PATH
    ? path.resolve(process.cwd(), process.env.GOOGLE_DRIVE_CREDENTIALS_PATH)
    : DEFAULT_CREDENTIALS_PATH;

  if (fs.existsSync(configuredPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(configuredPath, 'utf8'));
      if (parsed?.client_email && parsed?.private_key) {
        cachedCredentials = parsed;
        return cachedCredentials;
      }
    } catch (err) {
      console.error(`[GDrive] Failed to parse credentials at ${configuredPath}:`, err.message);
    }
  }

  cachedCredentials = null;
  return null;
}

export function isGoogleDriveConfigured() {
  return loadServiceAccountCredentials() !== null;
}

export function getDriveConfigSummary() {
  const creds = loadServiceAccountCredentials();
  return {
    configured: creds !== null,
    clientEmail: creds?.client_email || null,
    storageUser: process.env.GOOGLE_DRIVE_STORAGE_USER || 'it@avegabros.org',
    rootFolderName: process.env.GOOGLE_DRIVE_ROOT_FOLDER || 'ABAS',
    appFolderName: process.env.GOOGLE_DRIVE_APP_FOLDER || 'avpass',
    authMode: cachedAuthMode,
  };
}

async function getDriveClient() {
  const creds = loadServiceAccountCredentials();
  if (!creds) return null;

  if (cachedDriveClient) return cachedDriveClient;

  const impersonatedUser = process.env.GOOGLE_DRIVE_STORAGE_USER || 'it@avegabros.org';

  // Primary: Domain-Wide Delegation impersonating GOOGLE_DRIVE_STORAGE_USER (matching ABAS-V2)
  if (impersonatedUser) {
    try {
      const delegatedAuth = new google.auth.JWT({
        email: creds.client_email,
        key: creds.private_key,
        scopes: DRIVE_SCOPES,
        subject: impersonatedUser,
      });
      await delegatedAuth.authorize();
      cachedAuthMode = `delegated:${impersonatedUser}`;
      cachedDriveClient = google.drive({ version: 'v3', auth: delegatedAuth });
      console.log(`[GDrive] Authenticated via Domain-Wide Delegation as ${impersonatedUser}`);
      return cachedDriveClient;
    } catch (err) {
      console.warn(`[GDrive] Impersonation for ${impersonatedUser} failed (${err.message}); falling back to service account.`);
    }
  }

  // Fallback: authenticate directly as the service account
  const saAuth = new google.auth.JWT({
    email: creds.client_email,
    key: creds.private_key,
    scopes: DRIVE_SCOPES,
  });
  await saAuth.authorize();
  cachedAuthMode = `service_account:${creds.client_email}`;
  cachedDriveClient = google.drive({ version: 'v3', auth: saAuth });
  console.log(`[GDrive] Authenticated directly as service account ${creds.client_email}`);
  return cachedDriveClient;
}

function escapeDriveQuery(val) {
  return String(val).replace(/\\/g, '\\\\').replace(/'/g, "\\'");
}

export async function findFolder(folderName, parentId = null) {
  const drive = await getDriveClient();
  if (!drive) return null;

  let q = `mimeType='application/vnd.google-apps.folder' and name='${escapeDriveQuery(folderName)}' and trashed=false`;
  if (parentId) {
    q += ` and '${escapeDriveQuery(parentId)}' in parents`;
  }

  const resp = await drive.files.list({
    q,
    fields: 'files(id, name, parents)',
    spaces: 'drive',
    supportsAllDrives: true,
    includeItemsFromAllDrives: true,
    pageSize: 10,
  });

  const files = resp.data?.files || [];
  return files[0]?.id || null;
}

export async function getOrCreateFolder(folderName, parentId = null) {
  const cacheKey = `${parentId || 'root'}::${folderName}`;
  if (folderCache.has(cacheKey)) {
    return folderCache.get(cacheKey);
  }
  if (folderLocks.has(cacheKey)) {
    return folderLocks.get(cacheKey);
  }

  const promise = (async () => {
    const drive = await getDriveClient();
    if (!drive) return null;

    const existingId = await findFolder(folderName, parentId);
    if (existingId) {
      folderCache.set(cacheKey, existingId);
      return existingId;
    }

    const requestBody = {
      name: folderName,
      mimeType: 'application/vnd.google-apps.folder',
    };
    if (parentId) {
      requestBody.parents = [parentId];
    }

    const created = await drive.files.create({
      requestBody,
      fields: 'id, name',
      supportsAllDrives: true,
    });

    const folderId = created.data?.id || null;
    if (folderId) {
      folderCache.set(cacheKey, folderId);
      console.log(`[GDrive] Created folder "${folderName}" (id=${folderId}${parentId ? `, parent=${parentId}` : ''})`);
    }
    return folderId;
  })();

  folderLocks.set(cacheKey, promise);
  try {
    return await promise;
  } finally {
    folderLocks.delete(cacheKey);
  }
}

/**
 * Ensures /ABAS/avpass exists in Google Drive and returns both folder IDs.
 */
export async function ensureAvpassRootFolder() {
  const rootName = process.env.GOOGLE_DRIVE_ROOT_FOLDER || 'ABAS';
  const appName = process.env.GOOGLE_DRIVE_APP_FOLDER || 'avpass';

  const rootFolderId = await getOrCreateFolder(rootName, null);
  if (!rootFolderId) {
    throw new Error(`Unable to find or create root folder "${rootName}" in Google Drive`);
  }

  const avpassFolderId = await getOrCreateFolder(appName, rootFolderId);
  if (!avpassFolderId) {
    throw new Error(`Unable to find or create "${appName}" folder under "${rootName}" in Google Drive`);
  }

  return { rootFolderId, avpassFolderId, rootName, appName };
}

/**
 * Resolves/creates nested folder segments under /ABAS/avpass.
 */
export async function ensureFolderPath(segments = []) {
  const { avpassFolderId } = await ensureAvpassRootFolder();
  let currentId = avpassFolderId;
  for (const rawSeg of segments) {
    const seg = String(rawSeg || '').trim();
    if (!seg) continue;
    currentId = await getOrCreateFolder(seg, currentId);
    if (!currentId) {
      throw new Error(`Failed to provision Google Drive folder "${seg}"`);
    }
  }
  return currentId;
}

export function buildDriveProxyUrl(fileId, fileName = 'file') {
  return `/api/drive/files/${encodeURIComponent(fileId)}/${encodeURIComponent(fileName)}`;
}

export async function uploadBufferToDrive(buffer, folderSegments, fileName, contentType = 'application/octet-stream') {
  const drive = await getDriveClient();
  if (!drive) return null;

  const folderId = await ensureFolderPath(folderSegments);
  const resp = await drive.files.create({
    requestBody: {
      name: fileName,
      parents: [folderId],
    },
    media: {
      mimeType: contentType,
      body: Readable.from(buffer),
    },
    fields: 'id, name, mimeType, size',
    supportsAllDrives: true,
  });

  const fileId = resp.data?.id;
  if (!fileId) {
    throw new Error('Google Drive upload succeeded but returned no file ID');
  }

  const proxyUrl = buildDriveProxyUrl(fileId, fileName);
  const folderPathLabel = [
    process.env.GOOGLE_DRIVE_ROOT_FOLDER || 'ABAS',
    process.env.GOOGLE_DRIVE_APP_FOLDER || 'avpass',
    ...folderSegments,
  ].join('/');
  console.log(`[GDrive] Uploaded /${folderPathLabel}/${fileName} (id=${fileId})`);
  return {
    fileId,
    name: fileName,
    mimeType: resp.data?.mimeType || contentType,
    folderId,
    proxyUrl,
  };
}

export async function uploadBase64ToDrive(base64Str, folderSegments, fileName, contentType) {
  if (!isGoogleDriveConfigured() || !base64Str) return base64Str;
  try {
    const matches = base64Str.match(/^data:([A-Za-z-+\/]+);base64,(.+)$/);
    if (!matches || matches.length !== 3) {
      return base64Str;
    }
    const actualContentType = contentType || matches[1];
    const buffer = Buffer.from(matches[2], 'base64');
    const uploaded = await uploadBufferToDrive(buffer, folderSegments, fileName, actualContentType);
    return uploaded?.proxyUrl || base64Str;
  } catch (err) {
    console.error('[GDrive] Base64 upload failed:', err.message);
    return base64Str;
  }
}

export async function getDriveFileMetadata(fileId) {
  const drive = await getDriveClient();
  if (!drive) return null;

  const resp = await drive.files.get({
    fileId,
    fields: 'id, name, mimeType, size, trashed',
    supportsAllDrives: true,
  });
  return resp.data || null;
}

export async function getDriveFileStream(fileId) {
  const drive = await getDriveClient();
  if (!drive) return null;

  const resp = await drive.files.get(
    { fileId, alt: 'media', supportsAllDrives: true },
    { responseType: 'stream' }
  );
  return resp.data;
}

/**
 * Looks up a file by relative path under /ABAS/avpass (e.g. "employees/abc/avatar_123.png").
 */
export async function findFileInAvpassPath(relativePath) {
  const drive = await getDriveClient();
  if (!drive || !relativePath) return null;

  const cleanRel = String(relativePath).replace(/^\/+/, '');
  const parts = cleanRel.split('/').filter(Boolean);
  if (parts.length === 0) return null;

  const fileName = parts.pop();
  const { avpassFolderId } = await ensureAvpassRootFolder();
  let folderId = avpassFolderId;

  for (const seg of parts) {
    folderId = await findFolder(seg, folderId);
    if (!folderId) return null;
  }

  const q = `name='${escapeDriveQuery(fileName)}' and '${escapeDriveQuery(folderId)}' in parents and trashed=false`;
  const resp = await drive.files.list({
    q,
    fields: 'files(id, name, mimeType, size)',
    spaces: 'drive',
    supportsAllDrives: true,
    includeItemsFromAllDrives: true,
    pageSize: 1,
  });
  return resp.data?.files?.[0] || null;
}

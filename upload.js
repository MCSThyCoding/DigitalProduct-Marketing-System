const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const multer = require('multer');

const ROOT_DIR = __dirname;
const UPLOAD_DIR = path.join(ROOT_DIR, 'storage', 'uploads');
fs.mkdirSync(UPLOAD_DIR, { recursive: true });

const USE_BLOB = Boolean(process.env.BLOB_READ_WRITE_TOKEN);

const ALLOWED_EXTENSIONS = new Set([
  '.pdf', '.zip', '.txt', '.md', '.csv', '.json', '.doc', '.docx',
  '.ppt', '.pptx', '.xls', '.xlsx', '.fig', '.sketch', '.ai',
  '.js', '.jsx', '.ts', '.tsx', '.html', '.css'
]);

const storage = USE_BLOB
  ? multer.memoryStorage()
  : multer.diskStorage({
      destination: (_req, _file, cb) => cb(null, UPLOAD_DIR),
      filename: (_req, file, cb) => {
        const extension = path.extname(file.originalname || '').toLowerCase();
        cb(null, `${crypto.randomUUID()}${extension}`);
      }
    });

const upload = multer({
  storage,
  limits: { fileSize: 25 * 1024 * 1024 }
});

function removeUploadedFile(file) {
  if (!file || !file.path) return;
  fs.promises.unlink(file.path).catch(() => {});
}

async function storeFile(file) {
  const extension = path.extname(file.originalname || '').toLowerCase();
  if (USE_BLOB) {
    const { put } = require('@vercel/blob');
    const blob = await put(`products/${crypto.randomUUID()}${extension}`, file.buffer, {
      access: 'public',
      token: process.env.BLOB_READ_WRITE_TOKEN,
      contentType: file.mimetype || undefined
    });
    return {
      filePath: blob.url,
      originalFilename: file.originalname,
      fileSize: file.size,
      mimeType: file.mimetype || null
    };
  }
  return {
    filePath: path.join('storage', 'uploads', path.basename(file.path)),
    originalFilename: file.originalname,
    fileSize: file.size,
    mimeType: file.mimetype || null
  };
}

async function deleteStoredFile(filePath) {
  if (!filePath) return;
  if (/^https?:\/\//.test(filePath)) {
    try {
      const { del } = require('@vercel/blob');
      await del(filePath, { token: process.env.BLOB_READ_WRITE_TOKEN });
    } catch (_error) {}
    return;
  }
  const resolved = path.resolve(ROOT_DIR, filePath);
  const uploadRoot = path.resolve(UPLOAD_DIR);
  if (resolved.startsWith(uploadRoot + path.sep)) {
    await fs.promises.unlink(resolved).catch(() => {});
  }
}

function storedFilePathsForUserPaths(rows) {
  const uploadRoot = path.resolve(UPLOAD_DIR);
  return (rows || [])
    .map((row) => row.file_path)
    .filter((filePath) => filePath && !/^https?:\/\//.test(filePath))
    .map((filePath) => path.resolve(ROOT_DIR, filePath))
    .filter((filePath) => filePath.startsWith(uploadRoot + path.sep));
}

function validateUploadedFile(req, _res, next) {
  if (!req.file) return next();
  const extension = path.extname(req.file.originalname || '').toLowerCase();
  if (!ALLOWED_EXTENSIONS.has(extension)) {
    removeUploadedFile(req.file);
    req.fileValidationError = `File type ${extension || '(none)'} is not supported.`;
    req.file = undefined;
  }
  next();
}

module.exports = { upload, validateUploadedFile, removeUploadedFile, storeFile, deleteStoredFile, storedFilePathsForUserPaths, UPLOAD_DIR, USE_BLOB, ALLOWED_EXTENSIONS };

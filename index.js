import express from 'express';
import multer from 'multer';
import sharp from 'sharp';
import { fileTypeFromFile } from 'file-type';
import { imageSizeFromFile } from 'image-size/fromFile';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const port = process.env.PORT || 3000;

// Defaults to the project folder. Set STORAGE_DIR to a persistent disk path
// on hosts where the app directory is read-only or ephemeral.
const STORAGE_DIR = process.env.STORAGE_DIR
  ? path.resolve(process.env.STORAGE_DIR)
  : __dirname;
const UPLOAD_DIR = path.join(STORAGE_DIR, 'uploads');
const DATA_DIR = path.join(STORAGE_DIR, 'data');
const DATA_FILE = path.join(DATA_DIR, 'library.json');
const PUBLIC_DIR = path.join(__dirname, 'public');

const MAX_FILE_SIZE = 20 * 1024 * 1024; // 20 MB per file
const MAX_FILES = 1; // one image at a time

const execFileAsync = promisify(execFile);
const EXEC_DIR = path.join(__dirname, 'exec');
const ASCII_WIDTH = Number(process.env.ASCII_WIDTH) || 80;

async function generateAscii(filePath, format) {
  let inputPath = filePath;
  let tempPng = null;

  // The converter hangs on GIF input, so convert the first frame to PNG first.
  if (format === 'GIF') {
    tempPng = path.join(os.tmpdir(), `img-to-ascii-${crypto.randomUUID()}.png`);
    await sharp(filePath, { page: 0 }).png().toFile(tempPng);
    inputPath = tempPng;
  }

  try {
    const { stdout } = await execFileAsync(
      './ascii-image-converter',
      ['-W', String(ASCII_WIDTH), inputPath],
      {
        cwd: EXEC_DIR,
        timeout: 20000,
        killSignal: 'SIGKILL',
        maxBuffer: 10 * 1024 * 1024,
      },
    );
    return stdout.replace(/\s+$/, '');
  } finally {
    if (tempPng) await fs.rm(tempPng, { force: true }).catch(() => {});
  }
}

// Supported formats, keyed by extension. `ext` is the canonical extension.
const FORMATS = {
  jpg: { ext: 'jpg', format: 'JPEG', mime: 'image/jpeg' },
  jpeg: { ext: 'jpg', format: 'JPEG', mime: 'image/jpeg' },
  png: { ext: 'png', format: 'PNG', mime: 'image/png' },
  bmp: { ext: 'bmp', format: 'BMP', mime: 'image/bmp' },
  webp: { ext: 'webp', format: 'WEBP', mime: 'image/webp' },
  tif: { ext: 'tif', format: 'TIFF', mime: 'image/tiff' },
  tiff: { ext: 'tiff', format: 'TIFF', mime: 'image/tiff' },
  gif: { ext: 'gif', format: 'GIF', mime: 'image/gif' },
};

await fs.mkdir(UPLOAD_DIR, { recursive: true });
await fs.mkdir(DATA_DIR, { recursive: true });

/** @type {Array<object>} */
const images = [];

async function loadLibrary() {
  try {
    const raw = await fs.readFile(DATA_FILE, 'utf8');
    const stored = JSON.parse(raw);
    if (!Array.isArray(stored)) return;
    for (const image of stored) {
      try {
        await fs.access(path.join(UPLOAD_DIR, path.basename(image.url)));
        images.push(image);
      } catch {
        // Skip entries whose files are gone.
      }
    }
    images.sort((a, b) => new Date(b.uploadedAt) - new Date(a.uploadedAt));

    // Generate ASCII for images saved before ASCII conversion existed.
    let changed = false;
    for (const image of images) {
      if (typeof image.ascii === 'string' && image.ascii.length > 0) continue;
      try {
        const filePath = path.join(UPLOAD_DIR, path.basename(image.url));
        image.ascii = await generateAscii(filePath, image.format);
        changed = true;
      } catch (error) {
        console.error(`ASCII conversion failed for ${image.name}:`, error.message);
      }
    }
    if (changed) await saveLibrary();
  } catch (error) {
    if (error.code !== 'ENOENT') {
      console.error('Could not load saved library:', error.message);
    }
  }
}

let saveQueue = Promise.resolve();
function saveLibrary() {
  const snapshot = JSON.stringify(images, null, 2);
  saveQueue = saveQueue
    .then(async () => {
      await fs.mkdir(DATA_DIR, { recursive: true });
      await fs.writeFile(DATA_FILE, snapshot);
    })
    .catch((error) => console.error('Could not save library:', error.message));
  return saveQueue;
}

// Browsers send multipart filenames as UTF-8 bytes, which busboy may decode as
// latin1. Repair the common mojibake case while leaving plain ASCII untouched.
function decodeFileName(name) {
  if (!/[\u0080-\u00ff]/.test(name)) return name;
  const decoded = Buffer.from(name, 'latin1').toString('utf8');
  return decoded.includes('\ufffd') ? name : decoded;
}

const upload = multer({
  storage: multer.diskStorage({
    destination: UPLOAD_DIR,
    filename: (req, file, cb) => cb(null, `tmp-${crypto.randomUUID()}`),
  }),
  limits: { fileSize: MAX_FILE_SIZE, files: MAX_FILES },
});

async function removeStoredFiles(image) {
  const names = new Set();
  for (const value of [image.url, image.previewUrl]) {
    if (typeof value === 'string' && value.startsWith('/uploads/')) {
      names.add(path.basename(value));
    }
  }
  for (const name of names) {
    await fs.rm(path.join(UPLOAD_DIR, name), { force: true }).catch(() => {});
  }
}

async function processUpload(file) {
  const tmpPath = file.path;
  const originalName = decodeFileName(path.basename(file.originalname));
  const discard = () => fs.rm(tmpPath, { force: true }).catch(() => {});

  const declaredExt = path.extname(originalName).slice(1).toLowerCase();
  if (!FORMATS[declaredExt]) {
    await discard();
    return {
      error: `${originalName}: unsupported format. Allowed: JPG, JPEG, PNG, BMP, WEBP, TIF, TIFF, GIF.`,
    };
  }

  const detected = await fileTypeFromFile(tmpPath).catch(() => null);
  if (!detected || !FORMATS[detected.ext]) {
    await discard();
    return { error: `${originalName}: the file content is not a supported image.` };
  }

  const declared = FORMATS[declaredExt];
  const actual = FORMATS[detected.ext];
  if (declared.format !== actual.format) {
    await discard();
    return {
      error: `${originalName}: the content is ${actual.format}, which does not match the .${declaredExt} extension.`,
    };
  }

  let width;
  let height;
  try {
    const dimensions = await imageSizeFromFile(tmpPath);
    if (!Number.isFinite(dimensions.width) || !Number.isFinite(dimensions.height)) {
      throw new Error('Missing image dimensions');
    }
    width = dimensions.width;
    height = dimensions.height;
  } catch {
    await discard();
    return { error: `${originalName}: the file appears to be corrupted or unreadable.` };
  }

  const { size } = await fs.stat(tmpPath);
  const id = crypto.randomUUID();
  const storedName = `${id}.${actual.ext}`;
  const finalPath = path.join(UPLOAD_DIR, storedName);
  await fs.rename(tmpPath, finalPath);

  const url = `/uploads/${storedName}`;
  let previewUrl = url;

  // Most browsers cannot render TIFF, so make a PNG preview of the first page.
  if (actual.format === 'TIFF') {
    try {
      const previewName = `${id}.png`;
      await sharp(finalPath, { page: 0 })
        .png()
        .toFile(path.join(UPLOAD_DIR, previewName));
      previewUrl = `/uploads/${previewName}`;
    } catch (error) {
      console.error(`TIFF preview failed for ${storedName}:`, error.message);
    }
  }

  let ascii = null;
  try {
    ascii = await generateAscii(finalPath, actual.format);
  } catch (error) {
    console.error(`ASCII conversion failed for ${storedName}:`, error.message);
  }

  return {
    image: {
      id,
      name: originalName,
      format: actual.format,
      ext: actual.ext,
      mime: actual.mime,
      size,
      width,
      height,
      url,
      previewUrl,
      ascii,
      uploadedAt: new Date().toISOString(),
    },
  };
}

app.use(express.static(PUBLIC_DIR));
app.use(
  '/uploads',
  express.static(UPLOAD_DIR, {
    index: false,
    dotfiles: 'deny',
    setHeaders: (res) => {
      res.setHeader('X-Content-Type-Options', 'nosniff');
    },
  }),
);

app.get('/api/images', (req, res) => {
  res.json({ images });
});

app.post('/api/upload', upload.array('images', MAX_FILES), async (req, res) => {
  const files = req.files ?? [];
  if (files.length === 0) {
    return res.status(400).json({ error: 'No files were selected.' });
  }

  const created = [];
  const errors = [];

  for (const file of files) {
    try {
      const result = await processUpload(file);
      if (result.error) {
        errors.push(result.error);
      } else {
        created.push(result.image);
      }
    } catch (error) {
      console.error(`Failed to process ${file.originalname}:`, error);
      await fs.rm(file.path, { force: true }).catch(() => {});
      errors.push(`${file.originalname}: the file could not be processed.`);
    }
  }

  if (created.length > 0) {
    images.unshift(...created);
    await saveLibrary();
  }

  if (created.length === 0) {
    return res.status(400).json({
      error: errors[0] ?? 'No valid image files were uploaded.',
      errors,
    });
  }

  res.status(201).json({ images: created, errors });
});

app.delete('/api/images/:id', async (req, res) => {
  const index = images.findIndex((image) => image.id === req.params.id);
  if (index === -1) {
    return res.status(404).json({ error: 'Image not found.' });
  }
  const [image] = images.splice(index, 1);
  await removeStoredFiles(image);
  await saveLibrary();
  res.status(204).end();
});

app.use('/api', (req, res) => {
  res.status(404).json({ error: 'Not found.' });
});

app.use((error, req, res, next) => {
  if (Array.isArray(req.files)) {
    for (const file of req.files) {
      fs.rm(file.path, { force: true }).catch(() => {});
    }
  }

  if (error instanceof multer.MulterError) {
    const messages = {
      LIMIT_FILE_SIZE: `The image must be ${MAX_FILE_SIZE / (1024 * 1024)} MB or smaller.`,
      LIMIT_FILE_COUNT: 'Please upload one image at a time.',
      LIMIT_UNEXPECTED_FILE: 'Unexpected file field. Use the "images" field.',
    };
    const status = error.code === 'LIMIT_FILE_SIZE' ? 413 : 400;
    return res.status(status).json({ error: messages[error.code] ?? error.message });
  }

  console.error(error);
  res.status(500).json({ error: 'Something went wrong on the server.' });
});

await loadLibrary();

app.listen(port, () => {
  console.log(`Image upload app listening on http://localhost:${port}`);
  console.log(`Storage: ${UPLOAD_DIR}`);
  console.log(`Library: ${DATA_FILE}, STORAGE_DIR: ${process.env.STORAGE_DIR}`);
});

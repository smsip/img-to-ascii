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
const SESSION_SECRET_FILE = path.join(DATA_DIR, 'session-secret');
const COOKIE_NAME = 'img_to_ascii_uid';
const COOKIE_MAX_AGE = 60 * 60 * 24 * 365;
const PUBLIC_DIR = path.join(__dirname, 'public');

const MAX_FILE_SIZE = 20 * 1024 * 1024; // 20 MB per file
const MAX_FILES = 1; // one image at a time

const execFileAsync = promisify(execFile);
const EXEC_DIR = path.join(__dirname, 'exec');
const ASCII_WIDTH = Number(process.env.ASCII_WIDTH) || 80;
const ASCII_OPTIONS = {
  braille: '-b',
  grayscale: '-g',
  negative: '-n',
  complex: '-c',
};

function parseAsciiOptions(body) {
  const value = body && typeof body === 'object' ? body : {};
  return Object.keys(ASCII_OPTIONS).filter((name) => {
    const raw = value[name];
    return raw === true || raw === '1' || raw === 'true' || raw === 'on';
  });
}

function normalizeOptions(options) {
  if (!Array.isArray(options)) return null;
  return Object.keys(ASCII_OPTIONS).filter((name) => options.includes(name));
}

function optionFlags(options) {
  if (!Array.isArray(options)) return [];
  return options.filter((name) => Object.hasOwn(ASCII_OPTIONS, name)).map((name) => ASCII_OPTIONS[name]);
}

// Grayscale output uses ANSI truecolor sequences, so opt into color support
// and ignore NO_COLOR from the parent environment.
const CONVERTER_ENV = {
  ...process.env,
  TERM: 'xterm-256color',
  COLORTERM: 'truecolor',
};
delete CONVERTER_ENV.NO_COLOR;

function runConverter(args) {
  return execFileAsync('./ascii-image-converter', args, {
    cwd: EXEC_DIR,
    timeout: 20000,
    killSignal: 'SIGKILL',
    maxBuffer: 10 * 1024 * 1024,
    // Grayscale conversion fails when the converter sees a dumb terminal.
    env: CONVERTER_ENV,
  });
}

async function withConverterInput(filePath, format, run) {
  let inputPath = filePath;
  let tempPng = null;

  // The converter hangs on GIF input and cannot decode every TIFF variant,
  // so convert the first frame/page to PNG first.
  if (format === 'GIF' || format === 'TIFF') {
    tempPng = path.join(os.tmpdir(), `img-to-ascii-${crypto.randomUUID()}.png`);
    await sharp(filePath, { page: 0 }).png().toFile(tempPng);
    inputPath = tempPng;
  }

  try {
    return await run(inputPath);
  } finally {
    if (tempPng) await fs.rm(tempPng, { force: true }).catch(() => {});
  }
}

async function generateAscii(filePath, format, options = []) {
  return withConverterInput(filePath, format, async (inputPath) => {
    const { stdout } = await runConverter([
      ...optionFlags(options),
      '-W',
      String(ASCII_WIDTH),
      inputPath,
    ]);
    return stdout.replace(/\s+$/, '');
  });
}

async function generateAsciiPng(filePath, format, options = []) {
  return withConverterInput(filePath, format, async (inputPath) => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'img-to-ascii-png-'));
    try {
      await runConverter([
        ...optionFlags(options),
        '-W',
        String(ASCII_WIDTH),
        inputPath,
        '--only-save',
        '-s',
        tempDir,
      ]);
      const files = await fs.readdir(tempDir);
      const pngName = files.find((name) => name.toLowerCase().endsWith('.png'));
      if (!pngName) {
        throw new Error('Converter did not create a PNG file.');
      }
      return await fs.readFile(path.join(tempDir, pngName));
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }
  });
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

// Keep anonymous browser identities stable across restarts. Prefer an explicit
// SESSION_SECRET on hosted deployments; otherwise persist a generated secret.
async function loadSessionSecret() {
  try {
    const stored = (await fs.readFile(SESSION_SECRET_FILE, 'utf8')).trim();
    if (stored) return stored;
  } catch (error) {
    if (error.code !== 'ENOENT') {
      console.error('Could not read session secret:', error.message);
    }
  }

  const generated = crypto.randomBytes(32).toString('hex');
  try {
    await fs.writeFile(SESSION_SECRET_FILE, generated, { mode: 0o600, flag: 'wx' });
    return generated;
  } catch (error) {
    if (error.code === 'EEXIST') {
      const stored = (await fs.readFile(SESSION_SECRET_FILE, 'utf8')).trim();
      if (stored) return stored;
    }
    console.error('Could not save session secret:', error.message);
    return generated;
  }
}

const SESSION_SECRET = process.env.SESSION_SECRET?.trim() || (await loadSessionSecret());
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function signUserId(userId) {
  return crypto.createHmac('sha256', SESSION_SECRET).update(userId).digest('base64url');
}

function verifyUserId(value) {
  const dot = value.lastIndexOf('.');
  if (dot <= 0 || dot === value.length - 1) return null;
  const userId = value.slice(0, dot);
  if (!UUID_RE.test(userId)) return null;
  const provided = Buffer.from(value.slice(dot + 1));
  const expected = Buffer.from(signUserId(userId));
  if (provided.length !== expected.length || !crypto.timingSafeEqual(provided, expected)) {
    return null;
  }
  return userId;
}

function readCookie(req, name) {
  const header = req.headers.cookie;
  if (!header) return null;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() !== name) continue;
    const raw = part.slice(eq + 1).trim();
    try {
      return decodeURIComponent(raw);
    } catch {
      return raw;
    }
  }
  return null;
}

function assignSession(req, res, next) {
  const cookieValue = readCookie(req, COOKIE_NAME);
  const existing = cookieValue ? verifyUserId(cookieValue) : null;
  if (existing) {
    req.userId = existing;
    return next();
  }

  const userId = crypto.randomUUID();
  const value = `${userId}.${signUserId(userId)}`;
  const secure = req.secure || req.get('x-forwarded-proto') === 'https';
  const attributes = [
    `${COOKIE_NAME}=${value}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${COOKIE_MAX_AGE}`,
  ];
  if (secure) attributes.push('Secure');
  res.append('Set-Cookie', attributes.join('; '));
  req.userId = userId;
  next();
}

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
        image.ascii = await generateAscii(filePath, image.format, image.options);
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

async function processUpload(file, ownerId, options = []) {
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
    ascii = await generateAscii(finalPath, actual.format, options);
  } catch (error) {
    console.error(`ASCII conversion failed for ${storedName}:`, error.message);
  }

  return {
    image: {
      id,
      ownerId,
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
      options: [...options],
      uploadedAt: new Date().toISOString(),
    },
  };
}

app.use(assignSession);
app.use(express.static(PUBLIC_DIR));
app.use('/api', (req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  next();
});

function publicImage(image) {
  return {
    id: image.id,
    ownerId: image.ownerId,
    name: image.name,
    format: image.format,
    ext: image.ext,
    mime: image.mime,
    size: image.size,
    width: image.width,
    height: image.height,
    ascii: image.ascii,
    options: Array.isArray(image.options) ? image.options : [],
    uploadedAt: image.uploadedAt,
    url: `/api/images/${encodeURIComponent(image.id)}/original`,
    previewUrl: `/api/images/${encodeURIComponent(image.id)}/preview`,
  };
}

app.get('/api/images', (req, res) => {
  const owned = images.filter((image) => image.ownerId === req.userId);
  res.json({ viewerId: req.userId, images: owned.map(publicImage) });
});

app.get('/api/images/:id/ascii.png', async (req, res) => {
  const image = images.find(
    (entry) => entry.id === req.params.id && entry.ownerId === req.userId,
  );
  if (!image) {
    return res.status(404).json({ error: 'Image not found.' });
  }

  const storedPath = image.url;
  if (typeof storedPath !== 'string' || !storedPath.startsWith('/uploads/')) {
    return res.status(404).json({ error: 'Image not found.' });
  }
  const filePath = path.join(UPLOAD_DIR, path.basename(storedPath));
  try {
    await fs.access(filePath);
  } catch {
    return res.status(404).json({ error: 'Image not found.' });
  }

  let png;
  try {
    png = await generateAsciiPng(filePath, image.format, image.options);
  } catch (error) {
    console.error(`PNG export failed for ${image.name}:`, error.message);
    return res.status(500).json({ error: 'Could not create PNG image.' });
  }

  const baseName = image.name.replace(/\.[^.]+$/, '') || 'image';
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.type('image/png');
  res.attachment(`${baseName}-ascii.png`);
  res.send(png);
});

app.get('/api/images/:id/:variant', async (req, res) => {
  const { id, variant } = req.params;
  if (variant !== 'original' && variant !== 'preview') {
    return res.status(404).json({ error: 'Image not found.' });
  }

  const image = images.find(
    (entry) => entry.id === id && entry.ownerId === req.userId,
  );
  if (!image) {
    return res.status(404).json({ error: 'Image not found.' });
  }

  const storedPath = variant === 'preview' ? image.previewUrl : image.url;
  if (typeof storedPath !== 'string' || !storedPath.startsWith('/uploads/')) {
    return res.status(404).json({ error: 'Image not found.' });
  }
  const filePath = path.join(UPLOAD_DIR, path.basename(storedPath));
  try {
    await fs.access(filePath);
  } catch {
    return res.status(404).json({ error: 'Image not found.' });
  }

  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (variant === 'preview' && storedPath !== image.url) {
    res.type('image/png');
  } else {
    res.type(image.mime);
  }
  res.sendFile(filePath);
});

app.patch('/api/images/:id', express.json({ limit: '16kb' }), async (req, res) => {
  const options = normalizeOptions(req.body?.options);
  if (!options) {
    return res.status(400).json({ error: 'Invalid ASCII options.' });
  }

  const image = images.find(
    (entry) => entry.id === req.params.id && entry.ownerId === req.userId,
  );
  if (!image) {
    return res.status(404).json({ error: 'Image not found.' });
  }

  const storedPath = image.url;
  if (typeof storedPath !== 'string' || !storedPath.startsWith('/uploads/')) {
    return res.status(404).json({ error: 'Image not found.' });
  }
  const filePath = path.join(UPLOAD_DIR, path.basename(storedPath));
  try {
    await fs.access(filePath);
  } catch {
    return res.status(404).json({ error: 'Image not found.' });
  }

  let ascii;
  try {
    ascii = await generateAscii(filePath, image.format, options);
  } catch (error) {
    console.error(`ASCII conversion failed for ${image.name}:`, error.message);
    return res.status(500).json({ error: 'Could not update ASCII preview.' });
  }

  image.ascii = ascii;
  image.options = options;
  await saveLibrary();
  res.json({ image: publicImage(image) });
});

app.post('/api/upload', upload.array('images', MAX_FILES), async (req, res) => {
  const files = req.files ?? [];
  if (files.length === 0) {
    return res.status(400).json({ error: 'No files were selected.' });
  }

  const options = parseAsciiOptions(req.body);
  const created = [];
  const errors = [];

  for (const file of files) {
    try {
      const result = await processUpload(file, req.userId, options);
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

  res.status(201).json({
    viewerId: req.userId,
    images: created.map(publicImage),
    errors,
  });
});

app.delete('/api/images/:id', async (req, res) => {
  const index = images.findIndex(
    (image) => image.id === req.params.id && image.ownerId === req.userId,
  );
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

  if (error?.type === 'entity.parse.failed') {
    return res.status(400).json({ error: 'Invalid JSON body.' });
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
  console.log(
    `Session secret: ${process.env.SESSION_SECRET ? 'SESSION_SECRET env' : SESSION_SECRET_FILE}`,
  );
});

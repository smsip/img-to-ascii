const ALLOWED_EXTENSIONS = ['jpg', 'jpeg', 'png', 'bmp', 'webp', 'tif', 'tiff', 'gif'];
const MAX_FILE_SIZE = 20 * 1024 * 1024;
const MAX_FILES = 1;

const dropzone = document.getElementById('dropzone');
const fileInput = document.getElementById('file-input');
const statusEl = document.getElementById('status');
const gallery = document.getElementById('gallery');
const emptyEl = document.getElementById('empty');
const countEl = document.getElementById('count');
const cardTemplate = document.getElementById('card-template');
const optionInputs = document.querySelectorAll('.ascii-option input');
const imagesById = new Map();
const cardsById = new Map();
const cardUpdaters = new Map();

let uploading = false;
let imageCount = 0;
let renderLoopRunning = false;
let renderPending = false;
let lastRenderedOptionsKey = selectedAsciiOptions().join(',');

function setStatus(message, type = 'info') {
  statusEl.textContent = message;
  statusEl.className = message ? `status is-${type}` : 'status';
}

function updateCount(delta) {
  imageCount = Math.max(0, imageCount + delta);
  countEl.textContent = String(imageCount);
  emptyEl.hidden = imageCount > 0;
}

// Keep a browser-local copy of each user's uploads so their images stay
// visible even if the server restarts or loses its writable storage.
const LOCAL_DB_NAME = 'img-to-ascii';
const LOCAL_DB_VERSION = 1;
const LOCAL_STORE = 'images';
let localDbPromise = null;

function openLocalDb() {
  if (!('indexedDB' in window)) return Promise.resolve(null);
  if (!localDbPromise) {
    localDbPromise = new Promise((resolve) => {
      try {
        const request = indexedDB.open(LOCAL_DB_NAME, LOCAL_DB_VERSION);
        request.onupgradeneeded = () => {
          const db = request.result;
          if (!db.objectStoreNames.contains(LOCAL_STORE)) {
            db.createObjectStore(LOCAL_STORE, { keyPath: 'id' });
          }
        };
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
  }
  return localDbPromise;
}

async function localRequest(mode, action) {
  const db = await openLocalDb();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(LOCAL_STORE, mode);
      const request = action(tx.objectStore(LOCAL_STORE));
      let result = null;
      request.onsuccess = () => {
        result = request.result;
      };
      request.onerror = () => {
        result = null;
      };
      tx.oncomplete = () => resolve(result);
      tx.onerror = () => resolve(null);
      tx.onabort = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

function saveLocalImage(record) {
  return localRequest('readwrite', (store) => store.put(record));
}

function deleteLocalImage(id) {
  return localRequest('readwrite', (store) => store.delete(id));
}

async function getLocalImages() {
  const result = await localRequest('readonly', (store) => store.getAll());
  return Array.isArray(result) ? result : [];
}

async function getPreviewBlob(image, file) {
  if (image.format === 'TIFF' && image.previewUrl && image.previewUrl !== image.url) {
    try {
      const response = await fetch(image.previewUrl);
      if (response.ok) return await response.blob();
    } catch {
      // Fall back to the original file below.
    }
  }
  return file;
}

async function storeImageLocally(image, previewBlob) {
  try {
    await saveLocalImage({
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
      imageBlob: previewBlob,
    });
  } catch {
    // Local cache is best-effort; server storage still works.
  }
}

async function updateLocalImageAscii(image) {
  try {
    const record = await localRequest('readonly', (store) => store.get(image.id));
    if (!record) return;
    await saveLocalImage({
      ...record,
      ascii: image.ascii,
      options: Array.isArray(image.options) ? image.options : [],
    });
  } catch {
    // Local cache is best-effort; server storage still works.
  }
}

function downloadAsciiPng(image) {
  if (typeof image.ascii !== 'string' || image.ascii.length === 0) return;

  const lines = image.ascii.split('\n');
  const padding = 24;
  let fontSize = 16;

  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    setStatus('Could not create PNG on this browser.', 'error');
    return;
  }

  const measure = () => {
    const font = `${fontSize}px ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace`;
    const lineHeight = Math.round(fontSize * 1.15);
    ctx.font = font;
    let textWidth = 0;
    for (const line of lines) {
      textWidth = Math.max(textWidth, ctx.measureText(line).width);
    }
    return { font, lineHeight, textWidth };
  };

  let metrics = measure();
  let height = Math.ceil(lines.length * metrics.lineHeight + padding * 2);
  const maxCanvasHeight = 16000;
  if (height > maxCanvasHeight) {
    fontSize = Math.max(6, Math.floor((fontSize * maxCanvasHeight) / height));
    metrics = measure();
    height = Math.ceil(lines.length * metrics.lineHeight + padding * 2);
  }

  canvas.width = Math.ceil(metrics.textWidth + padding * 2);
  canvas.height = height;

  ctx.fillStyle = '#0d1220';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.font = metrics.font;
  ctx.fillStyle = '#dfe7ff';
  ctx.textBaseline = 'top';

  lines.forEach((line, index) => {
    ctx.fillText(line, padding, padding + index * metrics.lineHeight);
  });

  canvas.toBlob((blob) => {
    if (!blob) {
      setStatus('Could not create PNG.', 'error');
      return;
    }
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    const baseName = image.name.replace(/\.[^.]+$/, '') || 'image';
    link.href = url;
    link.download = `${baseName}-ascii.png`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }, 'image/png');
}

function createCard(image) {
  const card = cardTemplate.content.firstElementChild.cloneNode(true);
  card.dataset.id = image.id;

  const thumb = card.querySelector('.thumb');
  const broken = card.querySelector('.broken');
  const asciiEl = card.querySelector('.ascii');
  const asciiErrorEl = card.querySelector('.ascii-error');
  const downloadBtn = card.querySelector('.download-png');
  const remove = card.querySelector('.remove');

  const updateAscii = () => {
    if (typeof image.ascii === 'string' && image.ascii.length > 0) {
      asciiEl.textContent = image.ascii;
      asciiEl.hidden = false;
      asciiErrorEl.hidden = true;
      downloadBtn.hidden = false;
    } else {
      asciiEl.hidden = true;
      asciiErrorEl.hidden = false;
      downloadBtn.hidden = true;
    }
  };
  updateAscii();
  downloadBtn.addEventListener('click', () => downloadAsciiPng(image));

  thumb.src = image.previewUrl || image.url;
  thumb.alt = `${image.format} image: ${image.name}`;
  if (image.format === 'TIFF' && image.previewUrl && image.previewUrl !== image.url) {
    thumb.title = 'Preview converted to PNG (browsers cannot display TIFF directly)';
  }
  thumb.addEventListener('error', () => {
    thumb.hidden = true;
    broken.hidden = false;
  });

  remove.setAttribute('aria-label', `Remove ${image.name}`);
  remove.addEventListener('click', () => deleteImage(image, card));

  return { card, updateAscii };
}

function addImages(newImages, { prepend = true } = {}) {
  for (const image of newImages) {
    const { card, updateAscii } = createCard(image);
    imagesById.set(image.id, image);
    cardsById.set(image.id, card);
    cardUpdaters.set(image.id, updateAscii);
    if (prepend) {
      gallery.prepend(card);
    } else {
      gallery.append(card);
    }
    updateCount(1);
  }
}

async function deleteImage(image, card) {
  card.classList.add('removing');
  try {
    const response = await fetch(`/api/images/${encodeURIComponent(image.id)}`, {
      method: 'DELETE',
    });
    if (!response.ok && response.status !== 404) {
      let message = 'Could not remove the image.';
      try {
        const body = await response.json();
        if (body?.error) message = body.error;
      } catch {
        // Keep the default message.
      }
      throw new Error(message);
    }
    await deleteLocalImage(image.id);
    imagesById.delete(image.id);
    cardsById.delete(image.id);
    cardUpdaters.delete(image.id);
    card.remove();
    updateCount(-1);
    setStatus(`Removed "${image.name}".`, 'info');
  } catch (error) {
    card.classList.remove('removing');
    setStatus(error.message, 'error');
  }
}

function selectedAsciiOptions() {
  return Array.from(optionInputs)
    .filter((input) => input.checked)
    .map((input) => input.name);
}

async function renderAsciiForGallery() {
  renderPending = true;
  if (renderLoopRunning) return;
  renderLoopRunning = true;
  try {
    while (renderPending) {
      renderPending = false;
      const options = selectedAsciiOptions();
      const key = options.join(',');
      if (key === lastRenderedOptionsKey) continue;

      const entries = Array.from(cardsById.keys())
        .map((id) => ({
          id,
          image: imagesById.get(id),
          update: cardUpdaters.get(id),
        }))
        .filter((entry) => entry.image && entry.update);
      if (entries.length === 0) {
        lastRenderedOptionsKey = key;
        continue;
      }

      lastRenderedOptionsKey = null;
      let interrupted = false;
      let failed = false;
      setStatus('Updating ASCII preview…', 'info');

      for (const entry of entries) {
        if (renderPending) {
          interrupted = true;
          break;
        }
        try {
          const response = await fetch(`/api/images/${encodeURIComponent(entry.id)}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ options }),
          });
          let body = null;
          try {
            body = await response.json();
          } catch {
            body = null;
          }
          if (!response.ok || !body?.image) {
            failed = true;
            continue;
          }
          if (!imagesById.has(entry.id)) continue;
          Object.assign(entry.image, body.image);
          entry.update();
          void updateLocalImageAscii(entry.image);
        } catch {
          failed = true;
        }
      }

      if (interrupted) continue;
      lastRenderedOptionsKey = key;
      if (failed) {
        setStatus('Could not update some ASCII previews.', 'error');
      } else {
        setStatus('Updated ASCII preview.', 'success');
      }
    }
  } finally {
    renderLoopRunning = false;
    if (renderPending) void renderAsciiForGallery();
  }
}

function extensionOf(name) {
  const dot = name.lastIndexOf('.');
  return dot === -1 ? '' : name.slice(dot + 1).toLowerCase();
}

function validateFiles(fileList) {
  const files = Array.from(fileList);
  const accepted = [];
  const errors = [];

  if (files.length > MAX_FILES) {
    errors.push('Please upload one image at a time.');
    return { accepted, errors };
  }

  for (const file of files) {
    if (!ALLOWED_EXTENSIONS.includes(extensionOf(file.name))) {
      errors.push(`${file.name}: unsupported format.`);
    } else if (file.size > MAX_FILE_SIZE) {
      errors.push(`${file.name}: larger than 20 MB.`);
    } else if (file.size === 0) {
      errors.push(`${file.name}: file is empty.`);
    } else {
      accepted.push(file);
    }
  }

  return { accepted, errors };
}

async function uploadFiles(fileList) {
  if (uploading) {
    setStatus('An upload is already in progress. Please wait a moment.', 'info');
    return;
  }

  const { accepted, errors } = validateFiles(fileList);
  if (accepted.length === 0) {
    setStatus(errors.join('\n') || 'No files were selected.', 'error');
    return;
  }

  const asciiOptions = selectedAsciiOptions();
  const formData = new FormData();
  for (const option of asciiOptions) {
    formData.append(option, '1');
  }
  for (const file of accepted) {
    formData.append('images', file);
  }

  uploading = true;
  dropzone.classList.add('busy');
  dropzone.setAttribute('aria-busy', 'true');
  setStatus(`Uploading "${accepted[0].name}"…`, 'info');

  try {
    const response = await fetch('/api/upload', { method: 'POST', body: formData });
    let body = null;
    try {
      body = await response.json();
    } catch {
      body = null;
    }

    if (!response.ok) {
      const messages = [];
      if (body?.error) messages.push(body.error);
      if (Array.isArray(body?.errors)) {
        for (const message of body.errors) {
          if (!messages.includes(message)) messages.push(message);
        }
      }
      for (const message of errors) {
        if (!messages.includes(message)) messages.push(message);
      }
      setStatus(messages.join('\n') || 'Upload failed. Please try again.', 'error');
      return;
    }

    const uploaded = body.images ?? [];
    if (uploaded.length > 0) {
      const previewBlob = await getPreviewBlob(uploaded[0], accepted[0]);
      const localUrl = URL.createObjectURL(previewBlob);
      addImages(uploaded.map((image, index) => (index === 0 ? { ...image, previewUrl: localUrl } : image)));
      gallery.firstElementChild?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      void storeImageLocally(uploaded[0], previewBlob);
    }

    const allErrors = [...errors, ...(body.errors ?? [])];
    if (allErrors.length > 0) {
      const successNote =
        uploaded.length === 1
          ? `Uploaded "${uploaded[0].name}".`
          : `Uploaded ${uploaded.length} images.`;
      setStatus(`${successNote}\n${allErrors.join('\n')}`, 'error');
    } else if (uploaded.length === 1) {
      setStatus(`Uploaded "${uploaded[0].name}" (${uploaded[0].format}).`, 'success');
    } else {
      setStatus(`Uploaded ${uploaded.length} images.`, 'success');
    }
  } catch {
    setStatus('Network error: could not reach the server. Please try again.', 'error');
  } finally {
    uploading = false;
    dropzone.classList.remove('busy');
    dropzone.removeAttribute('aria-busy');
  }
}

async function loadGallery() {
  let serverImages = [];
  let viewerId = null;
  let serverFailed = false;
  try {
    const response = await fetch('/api/images');
    if (!response.ok) throw new Error('Request failed');
    const body = await response.json();
    viewerId = typeof body.viewerId === 'string' ? body.viewerId : null;
    serverImages = Array.isArray(body.images) ? body.images : [];
  } catch {
    serverFailed = true;
  }

  const localRecords = await getLocalImages();
  const ownRecords = viewerId
    ? localRecords.filter(
        (record) => record && record.id && record.imageBlob && record.ownerId === viewerId,
      )
    : [];
  const localById = new Map();
  for (const record of ownRecords) {
    localById.set(record.id, record);
  }

  const merged = [];
  const seen = new Set();

  for (const image of serverImages) {
    seen.add(image.id);
    const local = localById.get(image.id);
    if (local) {
      const localUrl = URL.createObjectURL(local.imageBlob);
      merged.push({ ...image, previewUrl: localUrl, url: image.url || localUrl });
    } else {
      merged.push(image);
    }
  }

  for (const record of ownRecords) {
    if (seen.has(record.id)) continue;
    seen.add(record.id);
    const localUrl = URL.createObjectURL(record.imageBlob);
    merged.push({ ...record, previewUrl: localUrl, url: localUrl });
  }

  merged.sort((a, b) => new Date(b.uploadedAt) - new Date(a.uploadedAt));

  gallery.textContent = '';
  imagesById.clear();
  cardsById.clear();
  cardUpdaters.clear();
  imageCount = 0;
  addImages(merged, { prepend: false });

  if (serverFailed && merged.length === 0) {
    setStatus('Could not load previously uploaded images.', 'error');
  }
}

// Click / keyboard opens the file picker.
dropzone.addEventListener('click', (event) => {
  // Ignore the bubbling click from the programmatic fileInput.click().
  if (event.target === fileInput) return;
  if (!uploading) fileInput.click();
});
dropzone.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' || event.key === ' ') {
    event.preventDefault();
    if (!uploading) fileInput.click();
  }
});

fileInput.addEventListener('change', () => {
  if (fileInput.files?.length) {
    uploadFiles(fileInput.files);
  }
  fileInput.value = '';
});

for (const input of optionInputs) {
  input.addEventListener('change', () => {
    void renderAsciiForGallery();
  });
}

let dragDepth = 0;
dropzone.addEventListener('dragenter', (event) => {
  event.preventDefault();
  dragDepth += 1;
  dropzone.classList.add('dragover');
});
dropzone.addEventListener('dragover', (event) => {
  event.preventDefault();
  event.dataTransfer.dropEffect = 'copy';
});
dropzone.addEventListener('dragleave', (event) => {
  event.preventDefault();
  dragDepth = Math.max(0, dragDepth - 1);
  if (dragDepth === 0) dropzone.classList.remove('dragover');
});
dropzone.addEventListener('drop', (event) => {
  event.preventDefault();
  dragDepth = 0;
  dropzone.classList.remove('dragover');
  const files = event.dataTransfer?.files;
  if (files?.length) uploadFiles(files);
});

// Prevent the browser from navigating when files are dropped outside the zone.
window.addEventListener('dragover', (event) => event.preventDefault());
window.addEventListener('drop', (event) => event.preventDefault());

loadGallery();

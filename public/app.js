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

async function downloadAsciiPng(image) {
  if (typeof image.ascii !== 'string' || image.ascii.length === 0) return;
  const baseName = image.name.replace(/\.[^.]+$/, '') || 'image';
  setStatus('Creating PNG image…', 'info');
  try {
    const response = await fetch(`/api/images/${encodeURIComponent(image.id)}/ascii.png`);
    if (!response.ok) {
      let message = 'Could not create PNG image.';
      try {
        const body = await response.json();
        if (body?.error) message = body.error;
      } catch {
        // Keep the default message.
      }
      throw new Error(message);
    }
    const blob = await response.blob();
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `${baseName}-ascii.png`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    setStatus(`Created "${baseName}-ascii.png".`, 'success');
  } catch (error) {
    setStatus(error.message, 'error');
  }
}

function ansi256Color(index) {
  const base = [
    [0, 0, 0], [205, 0, 0], [0, 205, 0], [205, 205, 0],
    [0, 0, 238], [205, 0, 205], [0, 205, 205], [229, 229, 229],
    [127, 127, 127], [255, 0, 0], [0, 255, 0], [255, 255, 0],
    [92, 92, 255], [255, 0, 255], [0, 255, 255], [255, 255, 255],
  ];
  const value = Math.max(0, Math.min(255, Math.trunc(index)));
  if (value < 16) {
    const [r, g, b] = base[value];
    return `rgb(${r}, ${g}, ${b})`;
  }
  if (value < 232) {
    const n = value - 16;
    const r = Math.floor(n / 36) * 51;
    const g = Math.floor((n % 36) / 6) * 51;
    const b = (n % 6) * 51;
    return `rgb(${r}, ${g}, ${b})`;
  }
  const gray = (value - 232) * 10 + 8;
  return `rgb(${gray}, ${gray}, ${gray})`;
}

function applyAnsiSgr(state, paramsText) {
  const params = paramsText === '' ? [0] : paramsText.split(';').map((part) => Number(part));
  for (let i = 0; i < params.length; i += 1) {
    const code = Number.isFinite(params[i]) ? params[i] : 0;
    if (code === 0 || code === 39) {
      state.color = '';
    } else if (code >= 30 && code <= 37) {
      state.color = ansi256Color(code - 30);
    } else if (code >= 90 && code <= 97) {
      state.color = ansi256Color(code - 90 + 8);
    } else if (code === 38) {
      const mode = params[i + 1];
      if (mode === 2 && i + 4 < params.length) {
        const channels = params.slice(i + 2, i + 5).map((v) => Math.max(0, Math.min(255, Math.trunc(v || 0))));
        state.color = `rgb(${channels[0]}, ${channels[1]}, ${channels[2]})`;
        i += 4;
      } else if (mode === 5 && i + 2 < params.length) {
        state.color = ansi256Color(params[i + 2]);
        i += 2;
      } else {
        break;
      }
    }
  }
}

// Render converter output as DOM text, converting ANSI SGR color sequences
// into inline styles instead of showing the escape codes as visible text.
function renderAscii(el, text) {
  const fragment = document.createDocumentFragment();
  const escape = /\x1b\[([0-9;]*)([A-Za-z])/g;
  const state = { color: '' };
  let lastIndex = 0;
  let match;

  const appendText = (value) => {
    if (!value) return;
    if (!state.color) {
      fragment.appendChild(document.createTextNode(value));
      return;
    }
    const span = document.createElement('span');
    span.style.color = state.color;
    span.textContent = value;
    fragment.appendChild(span);
  };

  while ((match = escape.exec(text))) {
    appendText(text.slice(lastIndex, match.index));
    if (match[2] === 'm') applyAnsiSgr(state, match[1]);
    lastIndex = escape.lastIndex;
  }
  appendText(text.slice(lastIndex));
  el.replaceChildren(fragment);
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
      renderAscii(asciiEl, image.ascii);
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

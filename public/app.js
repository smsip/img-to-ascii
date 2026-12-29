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

let uploading = false;
let imageCount = 0;

function setStatus(message, type = 'info') {
  statusEl.textContent = message;
  statusEl.className = message ? `status is-${type}` : 'status';
}

function updateCount(delta) {
  imageCount = Math.max(0, imageCount + delta);
  countEl.textContent = String(imageCount);
  emptyEl.hidden = imageCount > 0;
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

  if (typeof image.ascii === 'string' && image.ascii.length > 0) {
    asciiEl.textContent = image.ascii;
    downloadBtn.addEventListener('click', () => downloadAsciiPng(image));
  } else {
    asciiEl.hidden = true;
    asciiErrorEl.hidden = false;
    downloadBtn.hidden = true;
  }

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

  return card;
}

function addImages(newImages, { prepend = true } = {}) {
  for (const image of newImages) {
    const card = createCard(image);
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
    card.remove();
    updateCount(-1);
    setStatus(`Removed "${image.name}".`, 'info');
  } catch (error) {
    card.classList.remove('removing');
    setStatus(error.message, 'error');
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

  const formData = new FormData();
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
    addImages(uploaded);
    if (uploaded.length > 0) {
      gallery.firstElementChild?.scrollIntoView({ behavior: 'smooth', block: 'start' });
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
  try {
    const response = await fetch('/api/images');
    if (!response.ok) throw new Error('Request failed');
    const body = await response.json();
    const images = Array.isArray(body.images) ? body.images : [];
    gallery.textContent = '';
    imageCount = 0;
    addImages(images, { prepend: false });
  } catch {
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

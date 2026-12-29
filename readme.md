Formats:
- JPEG/JPG
- PNG
- BMP
- WEBP
- TIFF/TIF
- GIF

## Run

```bash
pnpm install
pnpm dev
```

Open http://localhost:3000 and drag & drop or browse an image to upload and preview it.

- One image per upload, 20 MB max.
- Files are validated by extension and actual content (mismatched or corrupted files are rejected).
- TIFF/TIF files get an automatic PNG preview because browsers cannot render TIFF natively.
- Each upload runs through `exec/ascii-image-converter` (`-W 80`) and shows the original on the left, ASCII result on the right.
- Optional Braille (`-b`), grayscale (`-g`), negative (`-n`), and complex (`-c`) checkboxes re-render visible ASCII previews on click and add those flags to the next upload.
- Download PNG runs `exec/ascii-image-converter` with `--only-save -s` in a temp directory using the image's current options, then returns the generated PNG.
- GIF input is converted to a PNG frame first because the converter hangs on GIF files.
- Uploaded files are stored in `uploads/`; gallery metadata is stored in `data/library.json`.
- Each browser gets an anonymous signed cookie. Images are visible only to the browser that uploaded them; list, media, and delete requests are ownership-checked on the server.
- Each browser also keeps a local copy of its own uploads in IndexedDB, so the uploader still sees their images after a server restart or storage reset.
- Set `SESSION_SECRET` on hosted deployments to keep browser identities stable across restarts. Without it, a generated secret is saved as `data/session-secret` inside `STORAGE_DIR`.
- On hosted deployments set `STORAGE_DIR` to a persistent disk mount so uploads survive restarts, e.g. `STORAGE_DIR=/var/data SESSION_SECRET=change-me pnpm start`.
- Clearing browser cookies loses access to that browser's server-side images. Existing ownerless images from older versions are hidden.

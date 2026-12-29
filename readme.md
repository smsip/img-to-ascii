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
- GIF input is converted to a PNG frame first because the converter hangs on GIF files.
- Uploaded files are stored in `uploads/`; gallery metadata is stored in `data/library.json`.
- Each browser also keeps a local copy of its own uploads in IndexedDB, so the uploader still sees their images after a server restart or storage reset.
- On hosted deployments set `STORAGE_DIR` to a persistent disk mount so uploads survive restarts for every visitor, e.g. `STORAGE_DIR=/var/data pnpm start`.

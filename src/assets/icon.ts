import zlib from "node:zlib";

export const ICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="64" height="64">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#2563EB"/>
      <stop offset="100%" stop-color="#4F46E5"/>
    </linearGradient>
  </defs>
  <rect width="64" height="64" rx="14" fill="url(#bg)"/>
  <rect x="11" y="13" width="42" height="28" rx="4" fill="#0F172A" stroke="#E0E7FF" stroke-width="2.5"/>
  <rect x="15" y="17" width="34" height="20" rx="1.5" fill="#1E293B"/>
  <path d="M26 41 L24 49 L40 49 L38 41 Z" fill="#E0E7FF"/>
  <rect x="20" y="48" width="24" height="3.5" rx="1.75" fill="#E0E7FF"/>
  <path d="M27 21 L27 33 L30.8 29.8 L33.5 35 L35.8 33.8 L33.1 28.6 L37.5 28.6 Z" fill="#38BDF8" stroke="#FFFFFF" stroke-width="1.2" stroke-linejoin="round"/>
</svg>
`;

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const typeBuf = Buffer.from(type, "ascii");
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function renderIconPng(size: number): Buffer {
  const raw = Buffer.alloc((size * 4 + 1) * size);
  const radius = size * 0.22;

  const insideRoundedRect = (x: number, y: number, rx0: number, ry0: number, rx1: number, ry1: number, r: number) => {
    if (x < rx0 || x > rx1 || y < ry0 || y > ry1) return false;
    const cx = x < rx0 + r ? rx0 + r : x > rx1 - r ? rx1 - r : x;
    const cy = y < ry0 + r ? ry0 + r : y > ry1 - r ? ry1 - r : y;
    const dx = x - cx;
    const dy = y - cy;
    return dx * dx + dy * dy <= r * r;
  };

  for (let y = 0; y < size; y++) {
    const rowStart = y * (size * 4 + 1);
    raw[rowStart] = 0; // filter type 0 (None)
    const ny = (y + 0.5) / size;
    for (let x = 0; x < size; x++) {
      const nx = (x + 0.5) / size;
      const off = rowStart + 1 + x * 4;

      if (!insideRoundedRect(x + 0.5, y + 0.5, 0, 0, size, size, radius)) {
        raw[off] = 0;
        raw[off + 1] = 0;
        raw[off + 2] = 0;
        raw[off + 3] = 0;
        continue;
      }

      // Blue -> Indigo gradient background
      const t = (nx + ny) * 0.5;
      let r = Math.round(37 + (79 - 37) * t);
      let g = Math.round(99 + (70 - 99) * t);
      let b = Math.round(235 + (229 - 235) * t);

      // Monitor outer bezel (white/lavender)
      if (nx >= 0.16 && nx <= 0.84 && ny >= 0.19 && ny <= 0.66) {
        r = 224;
        g = 231;
        b = 255;
      }
      // Monitor inner screen (dark slate)
      if (nx >= 0.21 && nx <= 0.79 && ny >= 0.24 && ny <= 0.61) {
        r = 15;
        g = 23;
        b = 42;
      }
      // Stand neck & base
      if ((nx >= 0.42 && nx <= 0.58 && ny >= 0.66 && ny <= 0.76) ||
          (nx >= 0.30 && nx <= 0.70 && ny >= 0.74 && ny <= 0.81)) {
        r = 224;
        g = 231;
        b = 255;
      }
      // Pointer triangle inside screen (sky blue)
      if (nx >= 0.42 && nx <= 0.60 && ny >= 0.32 && ny <= 0.54) {
        const px = nx - 0.42;
        const py = ny - 0.32;
        if (px >= 0 && py >= px * 0.65 && py <= 0.20 - px * 0.25) {
          r = 56;
          g = 189;
          b = 248;
        }
      }

      raw[off] = r;
      raw[off + 1] = g;
      raw[off + 2] = b;
      raw[off + 3] = 255;
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const idat = zlib.deflateSync(raw, { level: 9 });
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([
    sig,
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", idat),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

function wrapPngAsIco(png: Buffer, size: number): Buffer {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // type = ICO
  header.writeUInt16LE(1, 4); // count = 1

  const entry = Buffer.alloc(16);
  entry[0] = size >= 256 ? 0 : size;
  entry[1] = size >= 256 ? 0 : size;
  entry[2] = 0; // palette
  entry[3] = 0; // reserved
  entry.writeUInt16LE(1, 4); // planes
  entry.writeUInt16LE(32, 6); // bpp
  entry.writeUInt32LE(png.length, 8);
  entry.writeUInt32LE(22, 12); // offset = 6 + 16

  return Buffer.concat([header, entry, png]);
}

export const ICON_PNG_64 = renderIconPng(64);
export const ICON_PNG_32 = renderIconPng(32);
export const ICON_ICO = wrapPngAsIco(ICON_PNG_32, 32);
export const ICON_SVG_BUF = Buffer.from(ICON_SVG, "utf8");

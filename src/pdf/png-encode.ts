import { PDFContext, PDFName, PDFNumber, PDFRawStream, decodePDFRawStream } from 'pdf-lib';

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (const byte of bytes) {
    c = CRC_TABLE[(c ^ byte) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) {
    out[4 + i] = type.charCodeAt(i);
  }
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}

/** zlib-compress synchronously with the deflate pdf-lib already bundles. */
function zlib(raw: Uint8Array): Uint8Array {
  return PDFContext.create().flateStream(raw).getContents();
}

function plain(stream: PDFRawStream): Uint8Array | undefined {
  const filter = stream.dict.get(PDFName.of('Filter'))?.toString();
  if (stream.dict.has(PDFName.of('DecodeParms')) || (filter && filter !== '/FlateDecode')) {
    return undefined;
  }
  return filter ? decodePDFRawStream(stream).decode() : stream.contents;
}

function size(stream: PDFRawStream, key: string): number | undefined {
  const value = stream.dict.lookup(PDFName.of(key));
  return value instanceof PDFNumber ? value.asNumber() : undefined;
}

/**
 * A copy of an image stream (and its soft mask) in a scratch context, so a picture
 * kept for later does not keep its whole parsed PDF in memory.
 */
export function detachImage(image: PDFRawStream): PDFRawStream {
  const context = PDFContext.create();
  const copy = (stream: PDFRawStream): PDFRawStream => {
    const dict = context.obj({});
    for (const key of [
      'Filter',
      'DecodeParms',
      'Width',
      'Height',
      'ColorSpace',
      'BitsPerComponent',
    ]) {
      const value = stream.dict.lookup(PDFName.of(key));
      if (value instanceof PDFName || value instanceof PDFNumber) {
        dict.set(PDFName.of(key), value);
      } else if (value !== undefined) {
        // Arrays or dictionaries (e.g. predictors, indexed colour) are not rebuilt.
        dict.set(PDFName.of(key), PDFName.of('Unsupported'));
      }
    }
    return PDFRawStream.of(dict, stream.contents);
  };
  const detached = copy(image);
  const mask = image.dict.lookup(PDFName.of('SMask'));
  if (mask instanceof PDFRawStream) {
    detached.dict.set(PDFName.of('SMask'), context.register(copy(mask)));
  } else if (mask !== undefined) {
    detached.dict.set(PDFName.of('SMask'), PDFName.of('Unsupported'));
  }
  return detached;
}

/**
 * Rebuild a PNG from an 8-bit RGB or gray image XObject with an optional soft mask,
 * as pdf-lib embeds PNGs. Returns undefined for any other layout.
 */
export function pngFromImage(image: PDFRawStream): Uint8Array | undefined {
  const width = size(image, 'Width');
  const height = size(image, 'Height');
  const space = image.dict.get(PDFName.of('ColorSpace'))?.toString();
  if (
    !width ||
    !height ||
    size(image, 'BitsPerComponent') !== 8 ||
    (space !== '/DeviceRGB' && space !== '/DeviceGray')
  ) {
    return undefined;
  }
  const colour = space === '/DeviceRGB' ? 3 : 1;
  const pixels = plain(image);
  if (pixels?.length !== width * height * colour) {
    return undefined;
  }
  const mask = image.dict.lookup(PDFName.of('SMask'));
  let alpha: Uint8Array | undefined;
  if (mask !== undefined && !(mask instanceof PDFRawStream)) {
    return undefined;
  }
  if (mask instanceof PDFRawStream) {
    alpha = plain(mask);
    if (
      alpha?.length !== width * height ||
      size(mask, 'Width') !== width ||
      size(mask, 'Height') !== height
    ) {
      return undefined;
    }
  }
  const channels = colour + (alpha ? 1 : 0);
  const row = 1 + width * channels;
  const raw = new Uint8Array(row * height);
  for (let y = 0; y < height; y++) {
    let out = y * row + 1;
    for (let x = 0; x < width; x++) {
      const pixel = y * width + x;
      for (let c = 0; c < colour; c++) {
        raw[out++] = pixels[pixel * colour + c]!;
      }
      if (alpha) {
        raw[out++] = alpha[pixel]!;
      }
    }
  }
  const header = new Uint8Array(13);
  const view = new DataView(header.buffer);
  view.setUint32(0, width);
  view.setUint32(4, height);
  // Bit depth 8; colour type 2 RGB, 6 RGBA, 0 gray, 4 gray + alpha.
  header.set([8, colour === 3 ? (alpha ? 6 : 2) : alpha ? 4 : 0, 0, 0, 0], 8);
  const parts = [
    new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', zlib(raw)),
    chunk('IEND', new Uint8Array(0)),
  ];
  const png = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    png.set(part, offset);
    offset += part.length;
  }
  return png;
}

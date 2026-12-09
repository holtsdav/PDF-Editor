import {
  PDFArray,
  PDFContext,
  PDFDict,
  PDFDocument,
  PDFHeader,
  PDFName,
  PDFNull,
  PDFNumber,
  PDFObjectParser,
  PDFRawStream,
  PDFRef,
  PDFStream,
  decodePDFRawStream,
} from 'pdf-lib';
import type { PDFObject, SaveOptions } from 'pdf-lib';
import { referencedObjects } from './object-references.ts';

const MAX_OBJECT_COUNT = 1_000_000;
const MAX_GENERATION = 65535;
const MAX_HEADER_PREFIX_SCAN = 4096;
// A generous lower bound keeps malformed subsection counts from driving large loops.
const MIN_INDEX_ENTRY_BYTES = 10;

const classicSerialization = new WeakSet<PDFDocument>();
const decoder = new TextDecoder('latin1');
const YIELD_BUDGET_MS = 12;

function scheduleYield(): Promise<void> {
  if (typeof MessageChannel === 'function') {
    return new Promise<void>((resolve) => {
      const channel = new MessageChannel();
      channel.port1.onmessage = () => {
        channel.port1.close();
        channel.port2.close();
        resolve();
      };
      channel.port2.postMessage(undefined);
    });
  }
  return new Promise<void>((resolve) => window.setTimeout(resolve, 0));
}

/** Yield to the event loop only once at least `budgetMs` of CPU work has elapsed. */
export function createYielder(budgetMs = YIELD_BUDGET_MS): () => Promise<void> | undefined {
  let lastYield = performance.now();
  return () => {
    const now = performance.now();
    if (now - lastYield < budgetMs) {
      return undefined;
    }
    lastYield = now;
    return scheduleYield().then(() => {
      lastYield = performance.now();
    });
  };
}

type IndexEntry =
  | { kind: 'free'; generation: number }
  | { kind: 'uncompressed'; offset: number; generation: number }
  | { kind: 'compressed'; streamNumber: number; index: number };

interface ClassicSection {
  entries: Map<number, IndexEntry>;
  trailer: PDFDict;
}

interface StreamSection {
  entries: Map<number, IndexEntry>;
  trailer: PDFDict;
  objectCount: number;
  streamObjectNumber: number;
  streamGeneration: number;
  start: number;
}

interface RepairedIndex {
  sections: Map<number, PDFDict | undefined>;
  streams: Map<number, PDFRawStream>;
}

interface PdfIndex {
  entries: Map<number, IndexEntry>;
  trailers: PDFDict[];
  objectCount: number;
  missingSize: boolean;
  activeXRefStreams: Set<string>;
}

interface PdfFileHeader {
  major: number;
  minor: number;
  offset: number;
}

interface LoadedIndexState {
  missing: Set<number>;
  mismatched: Set<number>;
  parseErrors: Map<number, unknown>;
}

interface LineCommentCursor {
  pos: number;
  parenDepth: number;
  escaped: boolean;
  commented: boolean;
  blockedAt: number;
  commentVerified: boolean;
  safeAnchor: number;
}

interface ObjectStreamMember {
  number: number;
  offset: number;
  endOffset: number;
}

function isPdfWhitespace(byte: number | undefined): boolean {
  // PDF whitespace: NUL, tab, line feed, form feed, carriage return and space.
  return byte === 0 || byte === 9 || byte === 10 || byte === 12 || byte === 13 || byte === 32;
}

function isPdfDelimiter(byte: number | undefined): boolean {
  // PDF delimiters (ISO 32000-1 7.2.2): % ( ) / < > [ ] { }
  return (
    byte === 37 ||
    byte === 40 ||
    byte === 41 ||
    byte === 47 ||
    byte === 60 ||
    byte === 62 ||
    byte === 91 ||
    byte === 93 ||
    byte === 123 ||
    byte === 125
  );
}

function isPdfTokenBoundary(byte: number | undefined): boolean {
  return byte === undefined || isPdfWhitespace(byte) || isPdfDelimiter(byte);
}

function findEndOfStream(bytes: Uint8Array, dataStart: number): number {
  let firstBare = -1;
  for (let pos = dataStart; pos <= bytes.length - 9; pos++) {
    if (matchesAscii(bytes, pos, 'endstream') && isPdfTokenBoundary(bytes[pos + 9])) {
      if (firstBare < 0) {
        firstBare = pos + 9;
      }
      const after = skipPdfSpaceAndComments(bytes, pos + 9, bytes.length - (pos + 9));
      if (
        after >= 0 &&
        ((matchesAscii(bytes, after, 'endobj') && isPdfTokenBoundary(bytes[after + 6])) ||
          isTopLevelPdfBoundary(bytes, after))
      ) {
        return pos + 9;
      }
    }
  }
  return firstBare;
}

function streamDataStart(bytes: Uint8Array, kwPos: number, allowBare = false): number {
  if (
    kwPos + 6 > bytes.length ||
    !matchesAscii(bytes, kwPos, 'stream') ||
    !isPdfTokenBoundary(bytes[kwPos + 6])
  ) {
    return -1;
  }
  let p = kwPos + 6;
  while (p < bytes.length) {
    const byte = bytes[p];
    if (byte === 32 || byte === 9 || byte === 0 || byte === 12) {
      p++;
      continue;
    }
    if (byte === 37) {
      p++;
      while (p < bytes.length && bytes[p] !== 10 && bytes[p] !== 13) {
        p++;
      }
      continue;
    }
    if (byte === 13) {
      return bytes[p + 1] === 10 ? p + 2 : p + 1;
    }
    if (byte === 10) {
      return p + 1;
    }
    break;
  }
  return allowBare ? kwPos + 6 : -1;
}

function isTopLevelPdfBoundary(bytes: Uint8Array, offset: number): boolean {
  if (offset >= bytes.length) {
    return true;
  }
  const byte = bytes[offset];
  if (byte !== undefined && byte >= 48 && byte <= 57) {
    const objectNumber = readAsciiDigits(bytes, offset);
    if (!objectNumber || objectNumber.value >= MAX_OBJECT_COUNT) {
      return false;
    }
    const genStart = skipPdfSpaceAndComments(
      bytes,
      objectNumber.end,
      bytes.length - objectNumber.end,
    );
    if (genStart < 0 || genStart === objectNumber.end) {
      return false;
    }
    const generation = readAsciiDigits(bytes, genStart);
    if (!generation || generation.value > MAX_GENERATION) {
      return false;
    }
    const kwStart = skipPdfSpaceAndComments(bytes, generation.end, bytes.length - generation.end);
    return (
      kwStart >= 0 &&
      kwStart > generation.end &&
      matchesAscii(bytes, kwStart, 'obj') &&
      isPdfTokenBoundary(bytes[kwStart + 3])
    );
  }
  return (
    (matchesAscii(bytes, offset, 'xref') && isPdfTokenBoundary(bytes[offset + 4])) ||
    (matchesAscii(bytes, offset, 'trailer') && isPdfTokenBoundary(bytes[offset + 7])) ||
    (matchesAscii(bytes, offset, 'startxref') && isPdfTokenBoundary(bytes[offset + 9]))
  );
}

function sliceVerifiedStreamWithEnd(
  bytes: Uint8Array,
  dataStart: number,
  length: number,
): { contents: Uint8Array; endPos: number } | undefined {
  if (!Number.isSafeInteger(length) || length < 0 || dataStart + length > bytes.length) {
    return undefined;
  }
  let afterData = dataStart + length;
  while (afterData < bytes.length && isPdfWhitespace(bytes[afterData])) {
    afterData++;
  }
  if (!matchesAscii(bytes, afterData, 'endstream') || !isPdfTokenBoundary(bytes[afterData + 9])) {
    return undefined;
  }
  const afterEndstream = skipPdfSpaceAndComments(
    bytes,
    afterData + 9,
    bytes.length - (afterData + 9),
  );
  if (
    afterEndstream < 0 ||
    !matchesAscii(bytes, afterEndstream, 'endobj') ||
    !isPdfTokenBoundary(bytes[afterEndstream + 6])
  ) {
    return undefined;
  }
  const afterObj = skipPdfSpaceAndComments(
    bytes,
    afterEndstream + 6,
    bytes.length - (afterEndstream + 6),
  );
  if (afterObj < 0 || !isTopLevelPdfBoundary(bytes, afterObj)) {
    return undefined;
  }
  return { contents: bytes.subarray(dataStart, dataStart + length), endPos: afterData + 9 };
}

function sliceVerifiedStream(
  bytes: Uint8Array,
  dataStart: number,
  length: number,
): Uint8Array | undefined {
  return sliceVerifiedStreamWithEnd(bytes, dataStart, length)?.contents;
}

/**
 * Recover a stream whose dictionary omits the required `/Length`. Accept it only when the
 * first `endstream endobj` ends exactly at the next indexed object (or a final section
 * keyword/EOF), so an embedded terminator cannot silently truncate the payload.
 */
function sliceUnlengthedStream(
  bytes: Uint8Array,
  dataStart: number,
  nextIndexedOffset: number | undefined,
): Uint8Array | undefined {
  let pos = dataStart;
  while (pos <= bytes.length - 9) {
    if (
      matchesAscii(bytes, pos, 'endstream') &&
      isPdfTokenBoundary(bytes[pos - 1]) &&
      isPdfTokenBoundary(bytes[pos + 9])
    ) {
      break;
    }
    pos++;
  }
  if (pos > bytes.length - 9) {
    return undefined;
  }
  const afterEndstream = skipPdfSpaceAndComments(bytes, pos + 9, bytes.length - (pos + 9));
  if (
    afterEndstream < 0 ||
    !matchesAscii(bytes, afterEndstream, 'endobj') ||
    !isPdfTokenBoundary(bytes[afterEndstream + 6])
  ) {
    return undefined;
  }
  const afterObj = skipPdfSpaceAndComments(
    bytes,
    afterEndstream + 6,
    bytes.length - (afterEndstream + 6),
  );
  const boundaryOk =
    nextIndexedOffset === undefined
      ? afterObj >= 0 &&
        isTopLevelPdfBoundary(bytes, afterObj) &&
        !isIndirectObjectAt(bytes, afterObj)
      : afterObj === nextIndexedOffset;
  if (!boundaryOk) {
    return undefined;
  }
  // The end-of-line marker before `endstream` is not part of the data (ISO 32000-1 7.3.8.1).
  let dataEnd = pos;
  if (dataEnd > dataStart && bytes[dataEnd - 1] === 10) {
    dataEnd--;
  }
  if (dataEnd > dataStart && bytes[dataEnd - 1] === 13) {
    dataEnd--;
  }
  return bytes.slice(dataStart, dataEnd);
}

function isIndirectObjectAt(bytes: Uint8Array, offset: number): boolean {
  const byte = bytes[offset];
  return byte !== undefined && byte >= 48 && byte <= 57;
}

function findDictEnd(bytes: Uint8Array, dictStart: number): number {
  let dictDepth = 1;
  let i = dictStart + 2;
  while (i < bytes.length) {
    const byte = bytes[i];
    if (byte === 40) {
      let depth = 1;
      i++;
      while (i < bytes.length && depth > 0) {
        if (bytes[i] === 92) {
          if (i + 1 >= bytes.length) {
            return -1;
          }
          i += 2;
          continue;
        }
        if (bytes[i] === 40) {
          depth++;
        } else if (bytes[i] === 41) {
          depth--;
        }
        i++;
      }
      if (depth > 0) {
        return -1;
      }
      continue;
    }
    if (byte === 37) {
      i++;
      while (i < bytes.length && bytes[i] !== 10 && bytes[i] !== 13) {
        i++;
      }
      continue;
    }
    if (byte === 60) {
      if (i + 1 < bytes.length && bytes[i + 1] === 60) {
        dictDepth++;
        i += 2;
        continue;
      }
      i++;
      while (i < bytes.length && bytes[i] !== 62) {
        i++;
      }
      if (i >= bytes.length) {
        return -1;
      }
      i++;
      continue;
    }
    if (byte === 62 && i + 1 < bytes.length && bytes[i + 1] === 62) {
      dictDepth--;
      i += 2;
      if (dictDepth === 0) {
        return i;
      }
      continue;
    }
    i++;
  }
  return -1;
}

function skipParenString(bytes: Uint8Array, start: number, limit: number): number {
  let parenDepth = 1;
  let i = start + 1;
  while (i < limit && parenDepth > 0) {
    if (bytes[i] === 92) {
      if (i + 1 >= limit) {
        return -1;
      }
      i += 2;
      continue;
    }
    if (bytes[i] === 40) {
      parenDepth++;
    } else if (bytes[i] === 41) {
      parenDepth--;
    }
    i++;
  }
  return parenDepth === 0 && i <= limit ? i : -1;
}

function findPdfValueEnd(bytes: Uint8Array, start: number, limit: number, obj: PDFObject): number {
  if (start < 0 || start >= limit) {
    return -1;
  }
  if (obj instanceof PDFDict) {
    const end = findDictEnd(bytes, start);
    return end >= 0 && end <= limit ? end : -1;
  }
  if (obj instanceof PDFArray) {
    if (bytes[start] !== 91) {
      return -1;
    }
    let arrayDepth = 1;
    let i = start + 1;
    while (i < limit) {
      const byte = bytes[i];
      if (byte === 40) {
        const strEnd = skipParenString(bytes, i, limit);
        if (strEnd < 0) {
          return -1;
        }
        i = strEnd;
        continue;
      }
      if (byte === 37) {
        i++;
        while (i < limit && bytes[i] !== 10 && bytes[i] !== 13) {
          i++;
        }
        continue;
      }
      if (byte === 60) {
        if (i + 1 < limit && bytes[i + 1] === 60) {
          i += 2;
          continue;
        }
        i++;
        while (i < limit && bytes[i] !== 62) {
          i++;
        }
        if (i >= limit) {
          return -1;
        }
        i++;
        continue;
      }
      if (byte === 91) {
        arrayDepth++;
        i++;
        continue;
      }
      if (byte === 93) {
        arrayDepth--;
        i++;
        if (arrayDepth === 0) {
          return i;
        }
        continue;
      }
      if (byte === 47) {
        i++;
        while (i < limit && !isPdfTokenBoundary(bytes[i])) {
          i++;
        }
        continue;
      }
      i++;
    }
    return -1;
  }
  if (bytes[start] === 40) {
    return skipParenString(bytes, start, limit);
  }
  if (bytes[start] === 60) {
    let i = start + 1;
    while (i < limit && bytes[i] !== 62) {
      i++;
    }
    return i < limit ? i + 1 : -1;
  }
  if (obj instanceof PDFRef) {
    let i = start;
    while (i < limit && !isPdfTokenBoundary(bytes[i])) {
      i++;
    }
    const genStart = skipPdfSpaceAndComments(bytes, i, limit - i);
    if (genStart < 0 || genStart >= limit) {
      return -1;
    }
    i = genStart;
    while (i < limit && !isPdfTokenBoundary(bytes[i])) {
      i++;
    }
    const rStart = skipPdfSpaceAndComments(bytes, i, limit - i);
    if (rStart < 0 || rStart >= limit || bytes[rStart] !== 82) {
      return -1;
    }
    return rStart + 1;
  }
  if (bytes[start] === 47) {
    let i = start + 1;
    while (i < limit && !isPdfTokenBoundary(bytes[i])) {
      i++;
    }
    return i;
  }
  let i = start;
  while (i < limit && !isPdfTokenBoundary(bytes[i])) {
    i++;
  }
  return i > start ? i : -1;
}

function findStreamHeader(
  bytes: Uint8Array,
  bodyOffset: number,
): { dictStart: number; dictEnd: number; dataStart: number } | undefined {
  const dictStart = skipPdfSpaceAndComments(bytes, bodyOffset, bytes.length - bodyOffset);
  if (dictStart < 0 || bytes[dictStart] !== 60 || bytes[dictStart + 1] !== 60) {
    return undefined;
  }
  const dictEnd = findDictEnd(bytes, dictStart);
  if (dictEnd < 0) {
    return undefined;
  }
  const kwPos = skipPdfSpaceAndComments(bytes, dictEnd, bytes.length - dictEnd);
  if (kwPos < 0) {
    return undefined;
  }
  const dataStart = streamDataStart(bytes, kwPos, true);
  if (dataStart < 0) {
    return undefined;
  }
  return { dictStart, dictEnd, dataStart };
}

function matchIndirectObjectHeaderAt(
  bytes: Uint8Array,
  offset: number,
): { number: number; generation: number; bodyOffset: number } | undefined {
  const firstByte = bytes[offset];
  if (firstByte === undefined || firstByte < 48 || firstByte > 57) {
    return undefined;
  }
  const objectNumber = readAsciiDigits(bytes, offset);
  if (!objectNumber || objectNumber.value < 1 || objectNumber.value >= MAX_OBJECT_COUNT) {
    return undefined;
  }
  const generationStart = skipPdfSpaceAndComments(
    bytes,
    objectNumber.end,
    bytes.length - objectNumber.end,
  );
  if (generationStart < 0 || generationStart === objectNumber.end) {
    return undefined;
  }
  const generation = readAsciiDigits(bytes, generationStart);
  if (!generation || generation.value > MAX_GENERATION) {
    return undefined;
  }
  const keywordStart = skipPdfSpaceAndComments(
    bytes,
    generation.end,
    bytes.length - generation.end,
  );
  if (keywordStart < 0 || keywordStart === generation.end) {
    return undefined;
  }
  if (!matchesAscii(bytes, keywordStart, 'obj') || !isPdfTokenBoundary(bytes[keywordStart + 3])) {
    return undefined;
  }
  return {
    number: objectNumber.value,
    generation: generation.value,
    bodyOffset: keywordStart + 3,
  };
}

function findObjectBodyEnd(
  bytes: Uint8Array,
  bodyOffset: number,
): { bodyEnd: number; nextPos: number; unclosed: boolean } {
  let dictDepth = 0;
  let arrayDepth = 0;
  let parenDepth = 0;
  let unclosedHex = false;
  const isEmbeddedEndobj = (offset: number): boolean => {
    if (
      bytes[offset] !== 101 ||
      (offset > bodyOffset && !isPdfTokenBoundary(bytes[offset - 1])) ||
      !matchesAscii(bytes, offset, 'endobj') ||
      !isPdfTokenBoundary(bytes[offset + 6])
    ) {
      return false;
    }
    const afterEndobj = skipPdfSpaceAndComments(bytes, offset + 6, bytes.length - (offset + 6));
    return afterEndobj >= 0 && isTopLevelPdfBoundary(bytes, afterEndobj);
  };
  let i = bodyOffset;
  while (i < bytes.length) {
    const byte = bytes[i]!;
    if (parenDepth > 0) {
      if (byte === 92) {
        if (i + 1 >= bytes.length) {
          break;
        }
        i += 2;
        continue;
      }
      if (byte === 40) {
        parenDepth++;
        i++;
        continue;
      }
      if (byte === 41) {
        parenDepth--;
        i++;
        continue;
      }
      i++;
      continue;
    }
    if (byte === 40) {
      parenDepth = 1;
      i++;
      continue;
    }
    if (byte === 37) {
      i++;
      while (i < bytes.length && bytes[i] !== 10 && bytes[i] !== 13) {
        i++;
      }
      continue;
    }
    if (byte === 60) {
      if (i + 1 < bytes.length && bytes[i + 1] === 60) {
        dictDepth++;
        i += 2;
        continue;
      }
      i++;
      while (i < bytes.length && bytes[i] !== 62) {
        if (isEmbeddedEndobj(i)) {
          return { bodyEnd: bytes.length, nextPos: bytes.length, unclosed: true };
        }
        i++;
      }
      if (i < bytes.length) {
        i++;
      } else {
        unclosedHex = true;
      }
      continue;
    }
    if (byte === 62) {
      if (i + 1 < bytes.length && bytes[i + 1] === 62) {
        if (dictDepth > 0) {
          dictDepth--;
        }
        i += 2;
        continue;
      }
      i++;
      continue;
    }
    if (byte === 91) {
      arrayDepth++;
      i++;
      continue;
    }
    if (byte === 93) {
      if (arrayDepth > 0) {
        arrayDepth--;
      }
      i++;
      continue;
    }
    if (byte === 47) {
      i++;
      while (i < bytes.length && !isPdfTokenBoundary(bytes[i])) {
        i++;
      }
      continue;
    }
    if ((dictDepth > 0 || arrayDepth > 0) && isEmbeddedEndobj(i)) {
      return { bodyEnd: bytes.length, nextPos: bytes.length, unclosed: true };
    }
    if (
      dictDepth === 0 &&
      arrayDepth === 0 &&
      parenDepth === 0 &&
      (i === bodyOffset || isPdfTokenBoundary(bytes[i - 1]))
    ) {
      if (matchesAscii(bytes, i, 'endobj') && isPdfTokenBoundary(bytes[i + 6])) {
        return { bodyEnd: i, nextPos: i + 6, unclosed: false };
      }
      if (
        (matchesAscii(bytes, i, 'xref') && isPdfTokenBoundary(bytes[i + 4])) ||
        (matchesAscii(bytes, i, 'trailer') && isPdfTokenBoundary(bytes[i + 7])) ||
        (matchesAscii(bytes, i, 'startxref') && isPdfTokenBoundary(bytes[i + 9])) ||
        (matchesAscii(bytes, i, 'endstream') && isPdfTokenBoundary(bytes[i + 9])) ||
        (byte >= 48 && byte <= 57 && matchIndirectObjectHeaderAt(bytes, i) !== undefined)
      ) {
        return { bodyEnd: i, nextPos: i, unclosed: false };
      }
    }
    i++;
  }
  return {
    bodyEnd: bytes.length,
    nextPos: bytes.length,
    unclosed: dictDepth > 0 || arrayDepth > 0 || parenDepth > 0 || unclosedHex,
  };
}

function trySkipStream(
  bytes: Uint8Array,
  streamKeywordPos: number,
  lastDictStart: number,
): { isStream: false } | { isStream: true; endPos: number } {
  const dataStart = streamDataStart(bytes, streamKeywordPos, false);
  if (dataStart < 0) {
    return { isStream: false };
  }

  let endPos = -1;
  if (lastDictStart >= 0) {
    try {
      const parsed = PDFObjectParser.forBytes(
        bytes.subarray(lastDictStart, streamKeywordPos),
        PDFContext.create(),
      ).parseObject();
      const lenObj = parsed instanceof PDFDict ? parsed.get(PDFName.of('Length'), true) : undefined;
      const len = lenObj instanceof PDFNumber ? lenObj.asNumber() : undefined;
      if (len !== undefined) {
        const verified = sliceVerifiedStreamWithEnd(bytes, dataStart, len);
        if (verified) {
          endPos = verified.endPos;
        }
      }
    } catch {
      endPos = -1;
    }
  }
  if (endPos < 0) {
    endPos = findEndOfStream(bytes, dataStart);
  }
  return { isStream: true, endPos };
}

function scanTopLevelState(
  bytes: Uint8Array,
  from: number,
  to: number,
): { commented: boolean; parenDepth: number; escaped: boolean; blockedAt: number } {
  let parenDepth = 0;
  let openParenPos = -1;
  let dictDepth = 0;
  let topDictStart = -1;
  let lastDictStart = -1;

  for (let i = from; i < to; i++) {
    const byte = bytes[i];
    if (parenDepth > 0) {
      if (byte === 92) {
        if (i + 1 >= to) {
          return { commented: false, parenDepth, escaped: true, blockedAt: openParenPos };
        }
        i++;
      } else if (byte === 40) {
        parenDepth++;
      } else if (byte === 41) {
        parenDepth--;
        if (parenDepth === 0) {
          openParenPos = -1;
        }
      }
      continue;
    }

    if (byte === 37) {
      const pctPos = i;
      i++;
      while (i < to && bytes[i] !== 10 && bytes[i] !== 13) {
        i++;
      }
      if (i >= to) {
        return { commented: true, parenDepth: 0, escaped: false, blockedAt: pctPos };
      }
      continue;
    }

    if (byte === 40) {
      parenDepth = 1;
      openParenPos = i;
      continue;
    }

    if (byte === 60) {
      if (i + 1 < to && bytes[i + 1] === 60) {
        if (dictDepth === 0) {
          topDictStart = i;
        }
        dictDepth++;
        i++;
        continue;
      }
      const hexStart = i;
      i++;
      while (i < to && bytes[i] !== 62) {
        i++;
      }
      if (i >= to) {
        return { commented: true, parenDepth: 0, escaped: false, blockedAt: hexStart };
      }
      continue;
    }

    if (byte === 62) {
      if (i + 1 < to && bytes[i + 1] === 62) {
        if (dictDepth > 0) {
          dictDepth--;
          if (dictDepth === 0 && topDictStart >= 0) {
            lastDictStart = topDictStart;
            topDictStart = -1;
          }
        }
        i++;
      }
      continue;
    }

    if (
      byte === 115 &&
      dictDepth === 0 &&
      (i === from || isPdfWhitespace(bytes[i - 1]) || bytes[i - 1] === 62) &&
      matchesAscii(bytes, i, 'stream')
    ) {
      const skipped = trySkipStream(bytes, i, lastDictStart);
      if (skipped.isStream) {
        if (skipped.endPos < 0 || skipped.endPos > to) {
          return { commented: true, parenDepth: 0, escaped: false, blockedAt: i };
        }
        i = skipped.endPos - 1;
        lastDictStart = -1;
      }
    }
  }

  return parenDepth > 0
    ? { commented: false, parenDepth, escaped: false, blockedAt: openParenPos }
    : { commented: false, parenDepth: 0, escaped: false, blockedAt: -1 };
}

function findCommentOrStringStart(
  bytes: Uint8Array,
  offset: number,
  cache?: LineCommentCursor,
): number {
  const useCache = cache !== undefined && offset >= cache.pos;
  const stopAt = useCache ? cache.pos : 0;
  let lineStart = -1;
  for (let i = offset - 1; i >= stopAt; i--) {
    const byte = bytes[i];
    if (byte === 10 || byte === 13) {
      lineStart = i + 1;
      break;
    }
  }

  let parenDepth: number;
  let escaped: boolean;
  let commented: boolean;
  let blockedAt: number;
  let commentVerified: boolean;
  let scanFrom: number;
  if (lineStart >= 0) {
    parenDepth = 0;
    escaped = false;
    commented = false;
    blockedAt = -1;
    commentVerified = false;
    scanFrom = lineStart;
  } else if (useCache) {
    parenDepth = cache.parenDepth;
    escaped = cache.escaped;
    commented = cache.commented;
    blockedAt = cache.blockedAt;
    commentVerified = cache.commentVerified;
    scanFrom = cache.pos;
  } else {
    parenDepth = 0;
    escaped = false;
    commented = false;
    blockedAt = -1;
    commentVerified = false;
    scanFrom = 0;
  }

  if (!commented) {
    for (let i = scanFrom; i < offset; i++) {
      const byte = bytes[i];
      if (escaped) {
        escaped = false;
        continue;
      }
      if (parenDepth > 0) {
        if (byte === 92) {
          escaped = true;
        } else if (byte === 40) {
          parenDepth++;
        } else if (byte === 41) {
          parenDepth--;
          if (parenDepth === 0) {
            blockedAt = -1;
          }
        }
        continue;
      }
      if (byte === 40) {
        parenDepth = 1;
        blockedAt = i;
      } else if (byte === 37) {
        commented = true;
        blockedAt = i;
        break;
      }
    }
  }

  const hasCloseParen =
    commented && !commentVerified && bytes.subarray(blockedAt + 1, offset).indexOf(41) >= 0;
  if (hasCloseParen || parenDepth > 0) {
    const pdfStart = findPdfHeader(bytes)?.offset ?? 0;
    const anchor =
      cache && cache.safeAnchor <= offset ? cache.safeAnchor : pdfStart <= offset ? pdfStart : 0;
    const exact = scanTopLevelState(bytes, anchor, offset);
    commented = exact.commented;
    parenDepth = exact.parenDepth;
    escaped = exact.escaped;
    blockedAt = exact.blockedAt;
    commentVerified = exact.commented;
  }

  if (useCache) {
    cache.pos = offset;
    cache.parenDepth = parenDepth;
    cache.escaped = escaped;
    cache.commented = commented;
    cache.blockedAt = blockedAt;
    cache.commentVerified = commentVerified;
  }
  return commented || parenDepth > 0 ? blockedAt : -1;
}

function isPrecededByCommentOnLine(
  bytes: Uint8Array,
  offset: number,
  cache?: LineCommentCursor,
): boolean {
  return findCommentOrStringStart(bytes, offset, cache) >= 0;
}

function hasValidLeadingBoundary(
  bytes: Uint8Array,
  offset: number,
  tokenStart: number,
  cache?: LineCommentCursor,
): boolean {
  if (tokenStart > 0) {
    const prev = bytes[tokenStart - 1];
    if (!isPdfWhitespace(prev) && prev !== 41 && prev !== 62 && prev !== 93 && prev !== 125) {
      return false;
    }
  }
  return !isPrecededByCommentOnLine(bytes, offset, cache);
}

function tryParseFooterAt(bytes: Uint8Array, sxPos: number, eofPos: number): number | undefined {
  if (!matchesAscii(bytes, sxPos, 'startxref')) {
    return undefined;
  }
  let cursor = sxPos + 9;
  if (!isPdfWhitespace(bytes[cursor])) {
    return undefined;
  }
  while (cursor < bytes.length && isPdfWhitespace(bytes[cursor])) {
    cursor++;
  }
  if (bytes[cursor] === 43) {
    cursor++;
  }
  const digits = readAsciiDigits(bytes, cursor);
  if (!digits || digits.value >= bytes.length) {
    return undefined;
  }
  cursor = digits.end;
  if (!isPdfWhitespace(bytes[cursor])) {
    return undefined;
  }
  while (cursor < bytes.length && isPdfWhitespace(bytes[cursor])) {
    cursor++;
  }
  return cursor === eofPos && (eofPos + 5 === bytes.length || isPdfWhitespace(bytes[eofPos + 5]))
    ? digits.value
    : undefined;
}

function findLastTopLevelFooter(
  bytes: Uint8Array,
  from: number,
): { lastEof: number; lastStartXrefBeforeEof: number } {
  let parenDepth = 0;
  let dictDepth = 0;
  let topDictStart = -1;
  let lastDictStart = -1;
  let lastStartXref = -1;
  let lastEof = -1;
  let lastStartXrefBeforeEof = -1;

  for (let i = from; i < bytes.length; i++) {
    const byte = bytes[i];
    if (parenDepth > 0) {
      if (byte === 92) {
        if (i + 1 >= bytes.length) {
          break;
        }
        i++;
      } else if (byte === 40) {
        parenDepth++;
      } else if (byte === 41) {
        parenDepth--;
      }
      continue;
    }

    if (byte === 37) {
      if (matchesAscii(bytes, i, '%%EOF')) {
        lastEof = i;
        lastStartXrefBeforeEof = lastStartXref;
      }
      i++;
      while (i < bytes.length && bytes[i] !== 10 && bytes[i] !== 13) {
        i++;
      }
      continue;
    }

    if (byte === 40) {
      parenDepth = 1;
      continue;
    }

    if (byte === 60) {
      if (i + 1 < bytes.length && bytes[i + 1] === 60) {
        if (dictDepth === 0) {
          topDictStart = i;
        }
        dictDepth++;
        i++;
        continue;
      }
      i++;
      while (i < bytes.length && bytes[i] !== 62) {
        i++;
      }
      if (i >= bytes.length) {
        break;
      }
      continue;
    }

    if (byte === 62) {
      if (i + 1 < bytes.length && bytes[i + 1] === 62) {
        if (dictDepth > 0) {
          dictDepth--;
          if (dictDepth === 0 && topDictStart >= 0) {
            lastDictStart = topDictStart;
            topDictStart = -1;
          }
        }
        i++;
      }
      continue;
    }

    if (byte === 115) {
      const hasLead =
        i === from ||
        isPdfWhitespace(bytes[i - 1]) ||
        bytes[i - 1] === 41 ||
        bytes[i - 1] === 62 ||
        bytes[i - 1] === 93 ||
        bytes[i - 1] === 125;
      if (
        dictDepth === 0 &&
        (i === from || isPdfWhitespace(bytes[i - 1]) || bytes[i - 1] === 62) &&
        matchesAscii(bytes, i, 'stream')
      ) {
        const skipped = trySkipStream(bytes, i, lastDictStart);
        if (skipped.isStream) {
          if (skipped.endPos < 0) {
            break;
          }
          i = skipped.endPos - 1;
          lastDictStart = -1;
          continue;
        }
      }
      if (hasLead && matchesAscii(bytes, i, 'startxref') && isPdfTokenBoundary(bytes[i + 9])) {
        lastStartXref = i;
        i += 8;
      }
    }
  }

  return { lastEof, lastStartXrefBeforeEof };
}

function readTrailingFooter(
  bytes: Uint8Array,
): { kind: 'offset'; offset: number } | { kind: 'invalid' } | { kind: 'none' } {
  let eofEnd = bytes.length;
  while (eofEnd > 0 && isPdfWhitespace(bytes[eofEnd - 1])) {
    eofEnd--;
  }
  if (eofEnd < 5 || !matchesAscii(bytes, eofEnd - 5, '%%EOF')) {
    return { kind: 'none' };
  }
  const eofPos = eofEnd - 5;

  let digitsEnd = eofPos;
  while (digitsEnd > 0 && isPdfWhitespace(bytes[digitsEnd - 1])) {
    digitsEnd--;
  }
  if (digitsEnd === eofPos) {
    return { kind: 'none' };
  }

  let digitsStart = digitsEnd;
  while (digitsStart > 0 && bytes[digitsStart - 1]! >= 48 && bytes[digitsStart - 1]! <= 57) {
    digitsStart--;
    if (digitsEnd - digitsStart > 32) {
      return { kind: 'invalid' };
    }
  }
  if (digitsStart === digitsEnd) {
    return { kind: 'none' };
  }
  let tokenStart = digitsStart;
  if (tokenStart > 0 && bytes[tokenStart - 1] === 43) {
    tokenStart--;
  }

  let sxEnd = tokenStart;
  while (sxEnd > 0 && isPdfWhitespace(bytes[sxEnd - 1])) {
    sxEnd--;
  }
  if (sxEnd === tokenStart || sxEnd < 9 || !matchesAscii(bytes, sxEnd - 9, 'startxref')) {
    return { kind: 'none' };
  }
  const sxPos = sxEnd - 9;

  const hasLead =
    sxPos === 0 ||
    isPdfWhitespace(bytes[sxPos - 1]) ||
    bytes[sxPos - 1] === 41 ||
    bytes[sxPos - 1] === 62 ||
    bytes[sxPos - 1] === 93 ||
    bytes[sxPos - 1] === 125;
  if (
    !hasLead ||
    isPrecededByCommentOnLine(bytes, sxPos) ||
    isPrecededByCommentOnLine(bytes, eofPos)
  ) {
    return { kind: 'none' };
  }

  const offset = Number(decoder.decode(bytes.subarray(digitsStart, digitsEnd)));
  if (!Number.isSafeInteger(offset) || offset < 1 || offset >= bytes.length) {
    return { kind: 'invalid' };
  }
  return { kind: 'offset', offset };
}

/** Distinguish a terminal footer from an earlier revision's footer. */
function readPdfFooter(
  bytes: Uint8Array,
): { offset: number } | { repairAfter?: number; earlierOffset?: number; structuredTail?: true } {
  const trailing = readTrailingFooter(bytes);
  if (trailing.kind === 'offset') {
    return { offset: trailing.offset };
  }
  if (trailing.kind === 'invalid') {
    throw new Error('Invalid PDF cross-reference offset.');
  }

  const { lastEof, lastStartXrefBeforeEof } = findLastTopLevelFooter(
    bytes,
    findPdfHeader(bytes)?.offset ?? 0,
  );
  if (lastEof < 0 || lastStartXrefBeforeEof < 0) {
    return {};
  }
  const offset = tryParseFooterAt(bytes, lastStartXrefBeforeEof, lastEof);
  if (offset === undefined) {
    throw new Error('Invalid PDF cross-reference offset.');
  }
  let after = lastEof + 5;
  while (after < bytes.length && isPdfWhitespace(bytes[after])) {
    after++;
  }
  if (after < bytes.length) {
    // Repair must find an actual index in the later segment. The old footer
    // alone does not establish that bytes after it are an incremental update.
    // Plain junk after the last footer may fall back to that footer; a later update may not.
    const tail = decoder.decode(bytes.subarray(after)).replace(/%[^\r\n]*/g, '');
    const plainTail = !/\b(?:\d+\s+\d+\s+obj|xref|trailer)\b/.test(tail);
    if (!plainTail) {
      return { repairAfter: lastEof, structuredTail: true };
    }
    return { repairAfter: lastEof, ...(offset >= 1 ? { earlierOffset: offset } : {}) };
  }
  if (offset < 1) {
    throw new Error('Invalid PDF cross-reference offset.');
  }
  return { offset };
}

function skipPdfSpaceAndComments(
  bytes: Uint8Array,
  start: number,
  maxBytes = MAX_HEADER_PREFIX_SCAN,
): number {
  if (start < 0) {
    return -1;
  }
  const limit = Math.min(bytes.length, start + maxBytes);
  let cursor = start;
  while (cursor < limit) {
    if (isPdfWhitespace(bytes[cursor])) {
      cursor++;
      continue;
    }
    if (bytes[cursor] === 37) {
      while (cursor < limit && bytes[cursor] !== 13 && bytes[cursor] !== 10) {
        cursor++;
      }
      if (cursor >= limit && cursor < bytes.length) {
        return -1;
      }
      continue;
    }
    return cursor;
  }
  return cursor < bytes.length ? -1 : cursor;
}

function matchesAscii(bytes: Uint8Array, offset: number, text: string): boolean {
  if (offset < 0 || offset + text.length > bytes.length) {
    return false;
  }
  for (let i = 0; i < text.length; i++) {
    if (bytes[offset + i] !== text.charCodeAt(i)) {
      return false;
    }
  }
  return true;
}

function readAsciiDigits(
  bytes: Uint8Array,
  start: number,
): { value: number; end: number } | undefined {
  let cursor = start;
  while (cursor < bytes.length && bytes[cursor]! >= 48 && bytes[cursor]! <= 57) {
    cursor++;
    if (cursor - start > 32) {
      return undefined;
    }
  }
  if (cursor === start) {
    return undefined;
  }
  const value = Number(decoder.decode(bytes.subarray(start, cursor)));
  if (!Number.isSafeInteger(value)) {
    return undefined;
  }
  return { value, end: cursor };
}

function findPdfHeader(bytes: Uint8Array): PdfFileHeader | undefined {
  const header = /%PDF-(\d+)\.(\d+)/.exec(decoder.decode(bytes.subarray(0, 1024)));
  if (!header || header.index === undefined) {
    return undefined;
  }
  return { major: Number(header[1]), minor: Number(header[2]), offset: header.index };
}

function findClassicIndexStart(bytes: Uint8Array, offset: number): number | undefined {
  const cursor = skipPdfSpaceAndComments(bytes, offset);
  if (
    cursor < 0 ||
    !hasValidLeadingBoundary(bytes, offset, cursor) ||
    !matchesAscii(bytes, cursor, 'xref') ||
    !isPdfTokenBoundary(bytes[cursor + 4])
  ) {
    return undefined;
  }
  return cursor + 4;
}

function parseIndirectObjectHeader(
  bytes: Uint8Array,
  offset: number,
  cache?: LineCommentCursor,
): { number: number; generation: number; bodyOffset: number } | undefined {
  const numberStart = skipPdfSpaceAndComments(bytes, offset);
  if (numberStart < 0 || !hasValidLeadingBoundary(bytes, offset, numberStart, cache)) {
    return undefined;
  }
  const objectNumber = readAsciiDigits(bytes, numberStart);
  if (!objectNumber) {
    return undefined;
  }
  const generationStart = skipPdfSpaceAndComments(bytes, objectNumber.end);
  if (generationStart < 0 || generationStart === objectNumber.end) {
    return undefined;
  }
  const generation = readAsciiDigits(bytes, generationStart);
  if (!generation || generation.value > MAX_GENERATION) {
    return undefined;
  }
  const keywordStart = skipPdfSpaceAndComments(bytes, generation.end);
  if (keywordStart < 0 || keywordStart === generation.end) {
    return undefined;
  }
  if (!matchesAscii(bytes, keywordStart, 'obj') || !isPdfTokenBoundary(bytes[keywordStart + 3])) {
    return undefined;
  }
  return {
    number: objectNumber.value,
    generation: generation.value,
    bodyOffset: keywordStart + 3,
  };
}

function hasEmptyObjectBody(bytes: Uint8Array, bodyOffset: number): boolean {
  const cursor = skipPdfSpaceAndComments(bytes, bodyOffset, bytes.length - bodyOffset);
  return (
    cursor >= 0 && matchesAscii(bytes, cursor, 'endobj') && isPdfTokenBoundary(bytes[cursor + 6])
  );
}

function parseXRefStreamAt(
  bytes: Uint8Array,
  offset: number,
  context: PDFContext,
  repairedStreams?: ReadonlyMap<number, PDFRawStream>,
):
  | { header: { number: number; generation: number; bodyOffset: number }; stream: PDFRawStream }
  | undefined {
  const header = parseIndirectObjectHeader(bytes, offset);
  if (!header || header.number < 1) {
    return undefined;
  }
  const repaired = repairedStreams?.get(header.bodyOffset);
  if (repaired) {
    return { header, stream: repaired };
  }
  const streamLoc = findStreamHeader(bytes, header.bodyOffset);
  if (!streamLoc) {
    return undefined;
  }
  try {
    const dict = PDFObjectParser.forBytes(
      bytes.subarray(streamLoc.dictStart, streamLoc.dictEnd),
      context,
    ).parseObject();
    if (!(dict instanceof PDFDict) || dict.get(PDFName.of('Type')) !== PDFName.of('XRef')) {
      return undefined;
    }
    const lengthObj = dict.get(PDFName.of('Length'), true);
    if (!(lengthObj instanceof PDFNumber)) {
      return undefined;
    }
    const contents = sliceVerifiedStream(bytes, streamLoc.dataStart, lengthObj.asNumber());
    if (!contents) {
      return undefined;
    }
    return { header, stream: PDFRawStream.of(dict, contents) };
  } catch {
    return undefined;
  }
}

function readIndexInteger(token: string): number {
  const value = Number(token);
  if (!/^\d+$/.test(token) || !Number.isSafeInteger(value)) {
    throw new Error('Invalid PDF object index.');
  }
  return value;
}

function readUintBE(bytes: Uint8Array, offset: number, width: number): number | undefined {
  let value = 0;
  for (let i = 0; i < width; i++) {
    value = value * 256 + bytes[offset + i]!;
    if (!Number.isSafeInteger(value)) {
      return undefined;
    }
  }
  return value;
}

function resolveDictEntry(
  dict: PDFDict,
  key: string,
  resolveIndirect: boolean,
): { present: boolean; value: PDFObject | undefined } {
  const raw = dict.get(PDFName.of(key), true);
  if (raw === undefined || raw === PDFNull) {
    return { present: false, value: undefined };
  }
  if (raw instanceof PDFRef) {
    if (!resolveIndirect) {
      throw new Error('Invalid PDF stream parameter.');
    }
    const resolved = dict.context.lookup(raw);
    if (resolved === PDFNull) {
      return { present: false, value: undefined };
    }
    if (resolved === undefined || resolved instanceof PDFRef) {
      throw new Error('Invalid PDF stream parameter.');
    }
    return { present: true, value: resolved };
  }
  return { present: true, value: raw };
}

function resolveArrayElement(
  array: PDFArray,
  index: number,
  context: PDFContext,
  resolveIndirect: boolean,
): PDFObject | undefined {
  const raw = array.get(index);
  if (raw instanceof PDFRef) {
    if (!resolveIndirect) {
      throw new Error('Invalid PDF stream parameter.');
    }
    const resolved = context.lookup(raw);
    if (resolved === undefined || resolved instanceof PDFRef) {
      throw new Error('Invalid PDF stream parameter.');
    }
    return resolved;
  }
  return raw;
}

function readPredictorInt(
  dict: PDFDict,
  key: string,
  defaultValue: number,
  min: number,
  max: number,
  resolveIndirect: boolean,
): number {
  const entry = resolveDictEntry(dict, key, resolveIndirect);
  if (!entry.present) {
    return defaultValue;
  }
  const num = entry.value instanceof PDFNumber ? entry.value.asNumber() : undefined;
  if (num === undefined || !Number.isSafeInteger(num) || num < min || num > max) {
    throw new Error('Invalid PDF stream predictor.');
  }
  return num;
}

function unpredictStream(data: Uint8Array, parms: PDFDict, resolveIndirect: boolean): Uint8Array {
  const predictor = readPredictorInt(parms, 'Predictor', 1, 1, 15, resolveIndirect);
  if (predictor === 1) {
    return data;
  }
  if (predictor !== 2 && (predictor < 10 || predictor > 15)) {
    throw new Error('Unsupported PDF stream predictor.');
  }

  const columns = readPredictorInt(parms, 'Columns', 1, 1, MAX_OBJECT_COUNT, resolveIndirect);
  const colors = readPredictorInt(parms, 'Colors', 1, 1, 64, resolveIndirect);
  const bitsPerComponent = readPredictorInt(parms, 'BitsPerComponent', 8, 1, 16, resolveIndirect);
  if (![1, 2, 4, 8, 16].includes(bitsPerComponent)) {
    throw new Error('Invalid PDF stream predictor.');
  }

  const bpp = Math.ceil((colors * bitsPerComponent) / 8);
  const rowBytes = Math.ceil((columns * colors * bitsPerComponent) / 8);

  if (predictor === 2) {
    if (data.length === 0) {
      return new Uint8Array(0);
    }
    if (data.length % rowBytes !== 0) {
      throw new Error('Invalid PDF stream predictor data.');
    }
    if (bitsPerComponent === 8) {
      const output = new Uint8Array(data);
      for (let rowStart = 0; rowStart < output.length; rowStart += rowBytes) {
        for (let col = bpp; col < rowBytes; col++) {
          output[rowStart + col] = (output[rowStart + col]! + output[rowStart + col - bpp]!) & 0xff;
        }
      }
      return output;
    }
    if (bitsPerComponent === 16) {
      const output = new Uint8Array(data);
      const bytesPerPixel = colors * 2;
      for (let rowStart = 0; rowStart < output.length; rowStart += rowBytes) {
        for (let col = bytesPerPixel; col < rowBytes; col += 2) {
          const prev =
            (output[rowStart + col - bytesPerPixel]! << 8) |
            output[rowStart + col - bytesPerPixel + 1]!;
          const cur = (output[rowStart + col]! << 8) | output[rowStart + col + 1]!;
          const sum = (cur + prev) & 0xffff;
          output[rowStart + col] = (sum >> 8) & 0xff;
          output[rowStart + col + 1] = sum & 0xff;
        }
      }
      return output;
    }

    const bitMask = (1 << bitsPerComponent) - 1;
    const comp = new Uint8Array(colors);
    const rowCount = data.length / rowBytes;
    const output = new Uint8Array(data.length);
    for (let row = 0; row < rowCount; row++) {
      comp.fill(0);
      const rowStart = row * rowBytes;
      let inPos = rowStart;
      let outPos = rowStart;
      let inbuf = 0;
      let inbits = 0;
      let outbuf = 0;
      let outbits = 0;
      for (let col = 0; col < columns; col++) {
        for (let c = 0; c < colors; c++) {
          if (inbits < bitsPerComponent) {
            inbuf = (inbuf << 8) | data[inPos++]!;
            inbits += 8;
          }
          comp[c] = (comp[c]! + ((inbuf >> (inbits - bitsPerComponent)) & bitMask)) & bitMask;
          inbits -= bitsPerComponent;
          outbuf = (outbuf << bitsPerComponent) | comp[c]!;
          outbits += bitsPerComponent;
          if (outbits >= 8) {
            output[outPos++] = (outbuf >> (outbits - 8)) & 0xff;
            outbits -= 8;
          }
        }
      }
      if (outbits > 0) {
        output[outPos] = ((outbuf << (8 - outbits)) & 0xff) | (inbuf & ((1 << (8 - outbits)) - 1));
      }
    }
    return output;
  }

  if (data.length === 0) {
    return new Uint8Array(0);
  }
  const stride = rowBytes + 1;
  if (data.length % stride !== 0) {
    throw new Error('Invalid PDF stream predictor data.');
  }
  const rowCount = data.length / stride;
  const output = new Uint8Array(rowCount * rowBytes);

  for (let row = 0; row < rowCount; row++) {
    const inOffset = row * stride;
    const outOffset = row * rowBytes;
    const prevRowOffset = outOffset - rowBytes;
    const filterType = data[inOffset];

    if (filterType === 0) {
      output.set(data.subarray(inOffset + 1, inOffset + stride), outOffset);
    } else if (filterType === 1) {
      for (let i = 0; i < rowBytes; i++) {
        const left = i >= bpp ? output[outOffset + i - bpp]! : 0;
        output[outOffset + i] = (data[inOffset + 1 + i]! + left) & 0xff;
      }
    } else if (filterType === 2) {
      for (let i = 0; i < rowBytes; i++) {
        const up = row > 0 ? output[prevRowOffset + i]! : 0;
        output[outOffset + i] = (data[inOffset + 1 + i]! + up) & 0xff;
      }
    } else if (filterType === 3) {
      for (let i = 0; i < rowBytes; i++) {
        const left = i >= bpp ? output[outOffset + i - bpp]! : 0;
        const up = row > 0 ? output[prevRowOffset + i]! : 0;
        output[outOffset + i] = (data[inOffset + 1 + i]! + ((left + up) >> 1)) & 0xff;
      }
    } else if (filterType === 4) {
      for (let i = 0; i < rowBytes; i++) {
        const left = i >= bpp ? output[outOffset + i - bpp]! : 0;
        const up = row > 0 ? output[prevRowOffset + i]! : 0;
        const upLeft = row > 0 && i >= bpp ? output[prevRowOffset + i - bpp]! : 0;
        const p = left + up - upLeft;
        const pa = Math.abs(p - left);
        const pb = Math.abs(p - up);
        const pc = Math.abs(p - upLeft);
        const pr = pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft;
        output[outOffset + i] = (data[inOffset + 1 + i]! + pr) & 0xff;
      }
    } else {
      throw new Error('Invalid PDF stream predictor data.');
    }
  }
  return output;
}

function decodePdfStream(stream: PDFRawStream, resolveIndirect: boolean): Uint8Array {
  const filterEntry = resolveDictEntry(stream.dict, 'Filter', resolveIndirect);
  if (!filterEntry.present) {
    return stream.contents;
  }

  const filterObj = filterEntry.value;
  const filters: PDFName[] = [];
  if (filterObj instanceof PDFName) {
    filters.push(filterObj);
  } else if (filterObj instanceof PDFArray) {
    for (let i = 0; i < filterObj.size(); i++) {
      const item = resolveArrayElement(filterObj, i, stream.dict.context, resolveIndirect);
      if (!(item instanceof PDFName)) {
        throw new Error('Invalid PDF stream filter.');
      }
      filters.push(item);
    }
  } else {
    throw new Error('Invalid PDF stream filter.');
  }

  if (filters.length === 0) {
    return stream.contents;
  }

  const usesDecodeParms = filters.some(
    (filter) => filter === PDFName.of('FlateDecode') || filter === PDFName.of('LZWDecode'),
  );
  const parmsList: (PDFDict | undefined)[] = [];
  if (!usesDecodeParms) {
    for (let i = 0; i < filters.length; i++) {
      parmsList.push(undefined);
    }
  } else {
    const dpEntry = resolveDictEntry(stream.dict, 'DecodeParms', resolveIndirect);
    if (!dpEntry.present) {
      for (let i = 0; i < filters.length; i++) {
        parmsList.push(undefined);
      }
    } else if (dpEntry.value instanceof PDFDict) {
      if (filters.length !== 1) {
        throw new Error('Invalid PDF decode parameters.');
      }
      parmsList.push(dpEntry.value);
    } else if (dpEntry.value instanceof PDFArray) {
      if (dpEntry.value.size() !== filters.length) {
        throw new Error('Invalid PDF decode parameters.');
      }
      for (let i = 0; i < dpEntry.value.size(); i++) {
        const filter = filters[i];
        if (filter !== PDFName.of('FlateDecode') && filter !== PDFName.of('LZWDecode')) {
          parmsList.push(undefined);
          continue;
        }
        const item = resolveArrayElement(dpEntry.value, i, stream.dict.context, resolveIndirect);
        if (item === undefined || item === PDFNull) {
          parmsList.push(undefined);
        } else if (item instanceof PDFDict) {
          parmsList.push(item);
        } else {
          throw new Error('Invalid PDF decode parameters.');
        }
      }
    } else {
      throw new Error('Invalid PDF decode parameters.');
    }
  }

  let current = stream.contents;
  for (let i = 0; i < filters.length; i++) {
    const filter = filters[i]!;
    const parms = parmsList[i];
    const stepDict = PDFDict.withContext(stream.dict.context);
    stepDict.set(PDFName.of('Filter'), filter);
    if (parms) {
      stepDict.set(PDFName.of('DecodeParms'), parms);
    }
    current = decodePDFRawStream(PDFRawStream.of(stepDict, current)).decode();
    if (parms && (filter === PDFName.of('FlateDecode') || filter === PDFName.of('LZWDecode'))) {
      current = unpredictStream(current, parms, resolveIndirect);
    }
  }
  return current;
}

function readStreamSection(
  bytes: Uint8Array,
  offset: number,
  baseOffset: number,
  context: PDFContext,
  missingMessage: string,
  repairedStreams?: ReadonlyMap<number, PDFRawStream>,
): StreamSection {
  const parsed = parseXRefStreamAt(bytes, offset, context, repairedStreams);
  if (!parsed) {
    throw new Error(missingMessage);
  }
  const { header, stream } = parsed;
  const mayResolveIndirect = repairedStreams?.get(header.bodyOffset) === stream;
  const indexValue = (key: string) =>
    mayResolveIndirect
      ? resolveDictEntry(stream.dict, key, true).value
      : stream.dict.get(PDFName.of(key), true);
  const sizeObj = indexValue('Size');
  const size = sizeObj instanceof PDFNumber ? sizeObj.asNumber() : undefined;
  if (size === undefined || !Number.isSafeInteger(size) || size < 1 || size > MAX_OBJECT_COUNT) {
    throw new Error('Invalid PDF object index size.');
  }

  const widthsObj = indexValue('W');
  if (!(widthsObj instanceof PDFArray) || widthsObj.size() !== 3) {
    throw new Error('Invalid PDF object index.');
  }
  const widths: number[] = [];
  for (let i = 0; i < 3; i++) {
    const wObj = widthsObj.lookup(i);
    const w = wObj instanceof PDFNumber ? wObj.asNumber() : undefined;
    if (w === undefined || !Number.isSafeInteger(w) || w < 0) {
      throw new Error('Invalid PDF object index.');
    }
    widths.push(w);
  }
  const [w0, w1, w2] = widths as [number, number, number];
  const entryWidth = w0 + w1 + w2;
  if (entryWidth === 0 || !Number.isSafeInteger(entryWidth)) {
    throw new Error('Invalid PDF object index.');
  }

  const subsections: [number, number][] = [];
  const indexObj = indexValue('Index');
  let totalEntries = 0;
  if (indexObj !== undefined) {
    if (!(indexObj instanceof PDFArray) || indexObj.size() % 2 !== 0) {
      throw new Error('Invalid PDF object index.');
    }
    for (let i = 0; i < indexObj.size(); i += 2) {
      const firstObj = indexObj.lookup(i);
      const countObj = indexObj.lookup(i + 1);
      const first = firstObj instanceof PDFNumber ? firstObj.asNumber() : undefined;
      const count = countObj instanceof PDFNumber ? countObj.asNumber() : undefined;
      if (
        first === undefined ||
        count === undefined ||
        !Number.isSafeInteger(first) ||
        !Number.isSafeInteger(count) ||
        first < 0 ||
        count < 0 ||
        first + count > size
      ) {
        throw new Error('Invalid PDF object index size.');
      }
      totalEntries += count;
      if (totalEntries > MAX_OBJECT_COUNT) {
        throw new Error('Unsupported PDF object index size.');
      }
      subsections.push([first, count]);
    }
  } else {
    totalEntries = size;
    subsections.push([0, size]);
  }

  let decoded: Uint8Array;
  try {
    decoded = decodePdfStream(stream, mayResolveIndirect);
  } catch {
    throw new Error('Invalid PDF object index.');
  }
  if (
    !Number.isSafeInteger(totalEntries * entryWidth) ||
    totalEntries * entryWidth > decoded.length
  ) {
    throw new Error('Invalid PDF object index.');
  }

  const entries = new Map<number, IndexEntry>();
  let pos = 0;
  for (const [first, count] of subsections) {
    for (let number = first; number < first + count; number++) {
      if (entries.has(number)) {
        throw new Error('Invalid PDF object index entry.');
      }
      const f0 = w0 === 0 ? 1 : readUintBE(decoded, pos, w0);
      const f1 = w1 === 0 ? 0 : readUintBE(decoded, pos + w0, w1);
      const f2 = w2 === 0 ? 0 : readUintBE(decoded, pos + w0 + w1, w2);
      pos += entryWidth;
      if (f0 === 0) {
        if (f2 === undefined || f2 > MAX_GENERATION) {
          throw new Error('Invalid PDF object index entry.');
        }
        entries.set(number, { kind: 'free', generation: f2 });
      } else if (f0 === 1) {
        if (
          f1 === undefined ||
          f2 === undefined ||
          f2 > MAX_GENERATION ||
          (number === 0 && f1 !== 0) ||
          (f1 !== 0 && f1 + baseOffset >= bytes.length)
        ) {
          throw new Error('Invalid PDF object index entry.');
        }
        entries.set(
          number,
          number === 0 && f1 === 0
            ? { kind: 'free', generation: f2 }
            : { kind: 'uncompressed', offset: f1, generation: f2 },
        );
      } else if (f0 === 2) {
        if (number === 0 || f1 === undefined || f2 === undefined || f1 < 1 || f1 >= size) {
          throw new Error('Invalid PDF object index entry.');
        }
        entries.set(number, { kind: 'compressed', streamNumber: f1, index: f2 });
      } else {
        entries.set(number, { kind: 'free', generation: 0 });
      }
    }
  }

  return {
    entries,
    trailer: stream.dict,
    objectCount: size,
    streamObjectNumber: header.number,
    streamGeneration: header.generation,
    start: header.bodyOffset,
  };
}

/** Read one section without decoding unrelated binary streams or expanding object streams. */
function readClassicSection(
  bytes: Uint8Array,
  offset: number,
  baseOffset: number,
  context: PDFContext,
): ClassicSection {
  const start = findClassicIndexStart(bytes, offset);
  if (start === undefined) {
    throw new Error('Invalid PDF cross-reference offset.');
  }
  let cursor = start;
  const readToken = (): string => {
    for (;;) {
      while (cursor < bytes.length && isPdfWhitespace(bytes[cursor])) {
        cursor++;
      }
      if (bytes[cursor] !== 37) {
        break;
      }
      // Skip percent-prefixed PDF comments, retaining the existing tolerant reading policy.
      while (cursor < bytes.length && bytes[cursor] !== 13 && bytes[cursor] !== 10) {
        cursor++;
      }
    }
    const tokenStart = cursor;
    while (
      cursor < bytes.length &&
      !isPdfWhitespace(bytes[cursor]) &&
      !isPdfDelimiter(bytes[cursor])
    ) {
      cursor++;
    }
    return decoder.decode(bytes.subarray(tokenStart, cursor));
  };

  const entries = new Map<number, IndexEntry>();
  for (;;) {
    const firstToken = readToken();
    if (firstToken === 'trailer') {
      break;
    }

    const firstObject = readIndexInteger(firstToken);
    const entryCount = readIndexInteger(readToken());
    // Zero entries are legal: hybrid and trailer-only updates can use `xref 0 0`.
    if (
      firstObject + entryCount > MAX_OBJECT_COUNT ||
      entryCount > (bytes.length - cursor) / MIN_INDEX_ENTRY_BYTES
    ) {
      throw new Error('Unsupported PDF object index size.');
    }

    for (let number = firstObject; number < firstObject + entryCount; number++) {
      const objectOffset = readIndexInteger(readToken());
      const generation = readIndexInteger(readToken());
      const state = readToken();
      if (
        entries.has(number) ||
        generation > MAX_GENERATION ||
        !['n', 'f'].includes(state) ||
        (state === 'n' && number === 0 && objectOffset !== 0) ||
        (state === 'n' && objectOffset !== 0 && objectOffset + baseOffset >= bytes.length)
      ) {
        throw new Error('Invalid PDF object index entry.');
      }
      entries.set(
        number,
        state === 'n' && number !== 0
          ? { kind: 'uncompressed', offset: objectOffset, generation }
          : { kind: 'free', generation },
      );
    }
  }

  const trailer = PDFObjectParser.forBytes(bytes.subarray(cursor), context).parseObject();
  if (!(trailer instanceof PDFDict)) {
    throw new Error('Invalid PDF trailer.');
  }
  return { entries, trailer };
}

function validateEntryRange(entries: Map<number, IndexEntry>, objectCount: number): void {
  for (const number of entries.keys()) {
    if (number >= objectCount) {
      throw new Error('Invalid PDF object index size.');
    }
  }
}

function readObjectCount(section: ClassicSection): number | undefined {
  const size = section.trailer.get(PDFName.of('Size'), true);
  if (size === undefined) {
    return undefined;
  }
  const count = size instanceof PDFNumber ? size.asNumber() : undefined;
  if (
    count === undefined ||
    !Number.isSafeInteger(count) ||
    count < 1 ||
    count > MAX_OBJECT_COUNT
  ) {
    throw new Error('Invalid PDF object index size.');
  }
  validateEntryRange(section.entries, count);
  return count;
}

function xrefStreamKey(number: number, generation: number, bodyOffset: number): string {
  return `${number}:${generation}:${bodyOffset}`;
}

/** Collect newest entries first across classic, hybrid `/XRefStm`, and `/XRef` stream chains. */
function readIndexChain(
  bytes: Uint8Array,
  firstOffset: number,
  baseOffset: number,
  context: PDFContext,
  repairedStreams?: ReadonlyMap<number, PDFRawStream>,
): PdfIndex {
  const entries = new Map<number, IndexEntry>();
  const trailers: PDFDict[] = [];
  const visited = new Set<number>();
  const activeXRefStreams = new Set<string>();
  let offset = firstOffset;
  let objectCount = 0;
  let missingSize = false;

  for (;;) {
    const physicalOffset = offset + baseOffset;
    const missingMessage =
      trailers.length === 0
        ? 'Invalid PDF cross-reference offset.'
        : 'Invalid PDF previous cross-reference offset.';
    const classicStart = findClassicIndexStart(bytes, physicalOffset);
    let currentTrailer: PDFDict;

    if (classicStart !== undefined) {
      if (visited.has(classicStart)) {
        throw new Error(missingMessage);
      }
      visited.add(classicStart);
      const section = readClassicSection(bytes, physicalOffset, baseOffset, context);
      const sectionCount = readObjectCount(section);
      if (trailers.length === 0) {
        if (sectionCount === undefined) {
          missingSize = true;
        } else {
          objectCount = sectionCount;
        }
      }
      trailers.push(section.trailer);
      currentTrailer = section.trailer;

      // ISO 32000-1 7.5.8.4: consult `/XRefStm` only for objects omitted from this table.
      for (const [number, entry] of section.entries) {
        if (!entries.has(number)) {
          entries.set(number, entry);
        }
      }

      const xrefStm = section.trailer.get(PDFName.of('XRefStm'), true);
      if (xrefStm !== undefined) {
        const stmOffset = xrefStm instanceof PDFNumber ? xrefStm.asNumber() : undefined;
        if (
          stmOffset === undefined ||
          !Number.isSafeInteger(stmOffset) ||
          stmOffset < 1 ||
          stmOffset + baseOffset >= bytes.length
        ) {
          throw new Error('Invalid PDF cross-reference offset.');
        }
        const stmSection = readStreamSection(
          bytes,
          stmOffset + baseOffset,
          baseOffset,
          context,
          'Invalid PDF cross-reference offset.',
          repairedStreams,
        );
        if (visited.has(stmSection.start)) {
          throw new Error('Invalid PDF cross-reference offset.');
        }
        visited.add(stmSection.start);
        activeXRefStreams.add(
          xrefStreamKey(
            stmSection.streamObjectNumber,
            stmSection.streamGeneration,
            stmSection.start,
          ),
        );
        trailers.push(stmSection.trailer);
        for (const [number, entry] of stmSection.entries) {
          if (!entries.has(number)) {
            entries.set(number, entry);
          }
        }
      }
    } else {
      const streamSection = readStreamSection(
        bytes,
        physicalOffset,
        baseOffset,
        context,
        missingMessage,
        repairedStreams,
      );
      if (visited.has(streamSection.start)) {
        throw new Error(missingMessage);
      }
      visited.add(streamSection.start);
      activeXRefStreams.add(
        xrefStreamKey(
          streamSection.streamObjectNumber,
          streamSection.streamGeneration,
          streamSection.start,
        ),
      );
      if (trailers.length === 0) {
        objectCount = streamSection.objectCount;
      }
      trailers.push(streamSection.trailer);
      currentTrailer = streamSection.trailer;
      for (const [number, entry] of streamSection.entries) {
        if (!entries.has(number)) {
          entries.set(number, entry);
        }
      }
    }

    const previous = currentTrailer.get(PDFName.of('Prev'), true);
    if (previous === undefined) {
      break;
    }
    const previousOffset = previous instanceof PDFNumber ? previous.asNumber() : undefined;
    // Linearized layouts can link forward. Detect cycles without imposing physical ordering.
    if (
      previousOffset === undefined ||
      !Number.isSafeInteger(previousOffset) ||
      previousOffset < 1 ||
      previousOffset + baseOffset >= bytes.length
    ) {
      throw new Error('Invalid PDF previous cross-reference offset.');
    }
    offset = previousOffset;
  }

  if (missingSize) {
    let maxEntry = -1;
    for (const number of entries.keys()) {
      if (number > maxEntry) {
        maxEntry = number;
      }
    }
    objectCount = maxEntry + 1;
  } else {
    validateEntryRange(entries, objectCount);
  }
  return { entries, trailers, objectCount, missingSize, activeXRefStreams };
}

function inheritedTrailerValue(trailers: PDFDict[], key: string): PDFObject | undefined {
  const name = PDFName.of(key);
  for (const trailer of trailers) {
    const value = trailer.get(name, true);
    if (value !== undefined) {
      return value;
    }
  }
  return undefined;
}

function parseObjectStreamEntries(
  decoded: Uint8Array,
  count: number,
  first: number,
): ObjectStreamMember[] | undefined {
  if (first < 0 || first > decoded.length || count < 0 || count > MAX_OBJECT_COUNT) {
    return undefined;
  }
  const headerBytes = decoded.subarray(0, first);
  const members: ObjectStreamMember[] = [];
  let cursor = 0;
  let prevRelOff = -1;
  for (let i = 0; i < count; i++) {
    const numStart = skipPdfSpaceAndComments(headerBytes, cursor, headerBytes.length);
    if (numStart < 0 || (i > 0 && numStart === cursor) || numStart >= headerBytes.length) {
      return undefined;
    }
    const objNum = readAsciiDigits(headerBytes, numStart);
    if (!objNum || objNum.value < 1) {
      return undefined;
    }
    const offStart = skipPdfSpaceAndComments(headerBytes, objNum.end, headerBytes.length);
    if (offStart < 0 || offStart === objNum.end || offStart >= headerBytes.length) {
      return undefined;
    }
    const relOff = readAsciiDigits(headerBytes, offStart);
    if (!relOff || relOff.value <= prevRelOff || first + relOff.value >= decoded.length) {
      return undefined;
    }
    prevRelOff = relOff.value;
    members.push({ number: objNum.value, offset: first + relOff.value, endOffset: decoded.length });
    cursor = relOff.end;
  }
  if (skipPdfSpaceAndComments(headerBytes, cursor, headerBytes.length) !== headerBytes.length) {
    return undefined;
  }
  for (let i = 0; i + 1 < members.length; i++) {
    members[i]!.endOffset = members[i + 1]!.offset;
  }
  return members;
}

function throwForInvalidObject(number: number, loaded: LoadedIndexState): void {
  if (loaded.mismatched.has(number)) {
    throw new Error('PDF object index does not match the referenced object.');
  }
  if (loaded.parseErrors.has(number)) {
    throw loaded.parseErrors.get(number);
  }
  if (loaded.missing.has(number)) {
    throw new Error('The PDF index points to a missing object that is still in use.');
  }
}

/** Build active objects from the resolved index chain; keep unexpanded streams opaque. */
async function loadIndexedObjects(
  pdf: PDFDocument,
  bytes: Uint8Array,
  index: PdfIndex,
  header: PdfFileHeader,
  baseOffset: number,
): Promise<LoadedIndexState> {
  const context = pdf.context;
  for (const [ref] of context.enumerateIndirectObjects()) {
    context.delete(ref);
  }
  context.header = PDFHeader.forVersion(header.major, header.minor);

  const uncompressed: [number, { offset: number; generation: number }][] = [];
  const compressedByStream = new Map<number, { number: number; index: number }[]>();
  for (const [number, entry] of index.entries) {
    if (entry.kind === 'uncompressed') {
      uncompressed.push([number, entry]);
    } else if (entry.kind === 'compressed') {
      let bucket = compressedByStream.get(entry.streamNumber);
      if (!bucket) {
        bucket = [];
        compressedByStream.set(entry.streamNumber, bucket);
      }
      bucket.push({ number, index: entry.index });
    }
  }
  uncompressed.sort((a, b) => a[1].offset - b[1].offset);

  const loaded: LoadedIndexState = {
    missing: new Set<number>(),
    mismatched: new Set<number>(),
    parseErrors: new Map<number, unknown>(),
  };
  const lineCache: LineCommentCursor = {
    pos: header.offset,
    parenDepth: 0,
    escaped: false,
    commented: false,
    blockedAt: -1,
    commentVerified: false,
    safeAnchor: header.offset,
  };
  let processed = 0;
  const maybeYield = createYielder();

  const deferredStreams: {
    number: number;
    generation: number;
    dict: PDFDict;
    dataStart: number;
    lengthRef: PDFRef;
  }[] = [];

  for (const [position, [number, entry]] of uncompressed.entries()) {
    if (processed > 0 && processed % 100 === 0) {
      const pause = maybeYield();
      if (pause) {
        await pause;
      }
    }
    processed++;
    // Some writers mark unused slots as in use at byte zero. Keep the newest entry
    // authoritative so an older object with that number stays superseded.
    if (entry.offset === 0) {
      loaded.missing.add(number);
      continue;
    }
    const parsedHeader = parseIndirectObjectHeader(bytes, entry.offset + baseOffset, lineCache);
    if (
      !parsedHeader ||
      parsedHeader.number !== number ||
      parsedHeader.generation !== entry.generation
    ) {
      loaded.mismatched.add(number);
      continue;
    }
    lineCache.safeAnchor = entry.offset + baseOffset;
    if (
      index.activeXRefStreams.has(xrefStreamKey(number, entry.generation, parsedHeader.bodyOffset))
    ) {
      continue;
    }
    try {
      if (hasEmptyObjectBody(bytes, parsedHeader.bodyOffset)) {
        context.assign(PDFRef.of(number, entry.generation), PDFNull);
        continue;
      }
      const streamLoc = findStreamHeader(bytes, parsedHeader.bodyOffset);
      if (streamLoc) {
        const dict = PDFObjectParser.forBytes(
          bytes.subarray(streamLoc.dictStart, streamLoc.dictEnd),
          context,
        ).parseObject();
        if (dict instanceof PDFDict) {
          const lengthObj = dict.get(PDFName.of('Length'), true);
          if (lengthObj instanceof PDFRef) {
            deferredStreams.push({
              number,
              generation: entry.generation,
              dict,
              dataStart: streamLoc.dataStart,
              lengthRef: lengthObj,
            });
            continue;
          }
          if (lengthObj instanceof PDFNumber) {
            const contents = sliceVerifiedStream(bytes, streamLoc.dataStart, lengthObj.asNumber());
            if (!contents) {
              loaded.parseErrors.set(number, new Error('Invalid PDF stream length.'));
              continue;
            }
            context.assign(PDFRef.of(number, entry.generation), PDFRawStream.of(dict, contents));
            continue;
          }
          if (lengthObj === undefined) {
            const following = uncompressed[position + 1]?.[1].offset;
            const contents = sliceUnlengthedStream(
              bytes,
              streamLoc.dataStart,
              following === undefined ? undefined : following + baseOffset,
            );
            if (contents) {
              context.assign(PDFRef.of(number, entry.generation), PDFRawStream.of(dict, contents));
              continue;
            }
          }
          loaded.parseErrors.set(number, new Error('Invalid PDF stream length.'));
          continue;
        }
      }
      const object = PDFObjectParser.forBytes(
        bytes.subarray(parsedHeader.bodyOffset),
        context,
      ).parseObject();
      if (object instanceof PDFStream) {
        loaded.parseErrors.set(number, new Error('Invalid PDF stream length.'));
        continue;
      }
      context.assign(PDFRef.of(number, entry.generation), object);
    } catch (error) {
      loaded.parseErrors.set(number, error);
    }
  }

  const resolveDeferredStream = (item: (typeof deferredStreams)[number]): void => {
    const resolvedLen = context.lookup(item.lengthRef);
    if (resolvedLen instanceof PDFNumber) {
      const contents = sliceVerifiedStream(bytes, item.dataStart, resolvedLen.asNumber());
      if (contents) {
        context.assign(
          PDFRef.of(item.number, item.generation),
          PDFRawStream.of(item.dict, contents),
        );
        return;
      }
    }
    loaded.parseErrors.set(item.number, new Error('Invalid PDF stream length.'));
  };

  const postObjStmDeferred: typeof deferredStreams = [];
  for (const item of deferredStreams) {
    const lenEntry = index.entries.get(item.lengthRef.objectNumber);
    if (lenEntry?.kind === 'compressed' && item.lengthRef.generationNumber === 0) {
      postObjStmDeferred.push(item);
    } else {
      resolveDeferredStream(item);
    }
  }

  const loadedStreams = new Set<number>();
  const loadingStreams = new Set<number>();
  const ensureRef = async (raw: PDFObject | undefined): Promise<PDFObject | undefined> => {
    if (!(raw instanceof PDFRef)) {
      return raw;
    }
    const depEntry = index.entries.get(raw.objectNumber);
    if (
      depEntry?.kind === 'compressed' &&
      raw.generationNumber === 0 &&
      !loadedStreams.has(depEntry.streamNumber)
    ) {
      await loadObjectStream(depEntry.streamNumber);
    }
    return context.lookup(raw);
  };

  const ensureRequiredStreamDeps = async (stmObj: PDFRawStream): Promise<void> => {
    const typeObj = await ensureRef(stmObj.dict.get(PDFName.of('Type'), true));
    if (typeObj !== PDFName.of('ObjStm')) {
      return;
    }
    await ensureRef(stmObj.dict.get(PDFName.of('N'), true));
    await ensureRef(stmObj.dict.get(PDFName.of('First'), true));

    const filterObj = await ensureRef(stmObj.dict.get(PDFName.of('Filter'), true));
    const filters: PDFName[] = [];
    if (filterObj instanceof PDFName) {
      filters.push(filterObj);
    } else if (filterObj instanceof PDFArray) {
      for (let i = 0; i < filterObj.size(); i++) {
        const item = await ensureRef(filterObj.get(i));
        if (item instanceof PDFName) {
          filters.push(item);
        }
      }
    }
    if (filters.length === 0) {
      return;
    }

    const usesDecodeParms = filters.some(
      (filter) => filter === PDFName.of('FlateDecode') || filter === PDFName.of('LZWDecode'),
    );
    if (!usesDecodeParms) {
      return;
    }

    const dpObj = await ensureRef(stmObj.dict.get(PDFName.of('DecodeParms'), true));
    if (!(dpObj instanceof PDFDict) && !(dpObj instanceof PDFArray)) {
      return;
    }
    for (let i = 0; i < filters.length; i++) {
      const filter = filters[i];
      if (filter !== PDFName.of('FlateDecode') && filter !== PDFName.of('LZWDecode')) {
        continue;
      }
      let parms: PDFObject | undefined;
      if (dpObj instanceof PDFDict) {
        if (filters.length !== 1) {
          continue;
        }
        parms = dpObj;
      } else if (i < dpObj.size()) {
        parms = await ensureRef(dpObj.get(i));
      }
      if (!(parms instanceof PDFDict)) {
        continue;
      }
      if (filter === PDFName.of('LZWDecode')) {
        await ensureRef(parms.get(PDFName.of('EarlyChange'), true));
      }
      const predObj = await ensureRef(parms.get(PDFName.of('Predictor'), true));
      const predictor = predObj instanceof PDFNumber ? predObj.asNumber() : 1;
      if (predictor !== 1) {
        for (const key of ['Columns', 'Colors', 'BitsPerComponent']) {
          await ensureRef(parms.get(PDFName.of(key), true));
        }
      }
    }
  };

  const loadObjectStream = async (streamNumber: number): Promise<void> => {
    if (loadedStreams.has(streamNumber) || loadingStreams.has(streamNumber)) {
      return;
    }
    const members = compressedByStream.get(streamNumber);
    if (!members) {
      return;
    }
    loadingStreams.add(streamNumber);
    try {
      const stmRef = PDFRef.of(streamNumber, 0);
      const stmObj = context.lookup(stmRef);
      if (stmObj instanceof PDFRawStream) {
        await ensureRequiredStreamDeps(stmObj);
      }

      let stmType: PDFObject | undefined;
      if (stmObj instanceof PDFRawStream) {
        try {
          stmType = resolveDictEntry(stmObj.dict, 'Type', true).value;
        } catch {
          stmType = undefined;
        }
      }
      if (!(stmObj instanceof PDFRawStream) || stmType !== PDFName.of('ObjStm')) {
        for (const { number } of members) {
          if (loaded.missing.has(streamNumber) || !index.entries.has(streamNumber)) {
            loaded.missing.add(number);
          } else if (loaded.parseErrors.has(streamNumber)) {
            loaded.parseErrors.set(number, loaded.parseErrors.get(streamNumber));
          } else {
            loaded.mismatched.add(number);
          }
        }
        return;
      }

      let decoded: Uint8Array | undefined;
      let memberEntries: ObjectStreamMember[] | undefined;
      try {
        const count = readPredictorInt(stmObj.dict, 'N', -1, 0, MAX_OBJECT_COUNT, true);
        const first = readPredictorInt(stmObj.dict, 'First', -1, 0, MAX_OBJECT_COUNT, true);
        if (count >= 0 && first >= 0) {
          decoded = decodePdfStream(stmObj, true);
          memberEntries = parseObjectStreamEntries(decoded, count, first);
        }
      } catch {
        decoded = undefined;
        memberEntries = undefined;
      }
      if (!decoded || !memberEntries) {
        for (const { number } of members) {
          loaded.mismatched.add(number);
        }
        return;
      }

      for (const { number, index: slotIndex } of members) {
        if (processed > 0 && processed % 100 === 0) {
          const pause = maybeYield();
          if (pause) {
            await pause;
          }
        }
        processed++;
        const slot = memberEntries[slotIndex];
        if (!slot || slot.number !== number) {
          loaded.mismatched.add(number);
          continue;
        }
        const bodyStart = skipPdfSpaceAndComments(
          decoded,
          slot.offset,
          slot.endOffset - slot.offset,
        );
        if (bodyStart < 0 || bodyStart >= slot.endOffset) {
          loaded.mismatched.add(number);
          continue;
        }
        try {
          const object = PDFObjectParser.forBytes(
            decoded.subarray(slot.offset, slot.endOffset),
            context,
          ).parseObject();
          if (object instanceof PDFStream) {
            loaded.mismatched.add(number);
            continue;
          }
          context.assign(PDFRef.of(number, 0), object);
        } catch (error) {
          loaded.parseErrors.set(number, error);
        }
      }
      context.delete(stmRef);
    } finally {
      loadingStreams.delete(streamNumber);
      loadedStreams.add(streamNumber);
    }
  };

  for (const streamNumber of compressedByStream.keys()) {
    await loadObjectStream(streamNumber);
  }
  for (const item of postObjStmDeferred) {
    resolveDeferredStream(item);
  }

  for (const [, object] of context.enumerateIndirectObjects()) {
    if (
      object instanceof PDFStream &&
      ['ObjStm', 'XRef'].includes(object.dict.get(PDFName.of('Type'))?.toString().slice(1) ?? '')
    ) {
      classicSerialization.add(pdf);
      break;
    }
  }

  context.largestObjectNumber = Math.max(context.largestObjectNumber, index.objectCount - 1);
  context.trailerInfo = {
    Root: inheritedTrailerValue(index.trailers, 'Root'),
    Info: inheritedTrailerValue(index.trailers, 'Info'),
    ID: inheritedTrailerValue(index.trailers, 'ID'),
  };
  return loaded;
}

function populateCatalog(pdf: PDFDocument): void {
  const context = pdf.context;
  const root = context.lookup(context.trailerInfo.Root);
  if (
    !(root instanceof PDFDict) ||
    root.get(PDFName.of('Type')) !== PDFName.of('Catalog') ||
    !(context.trailerInfo.Root instanceof PDFRef)
  ) {
    throw new Error('Invalid active PDF catalog.');
  }
  // The new document's empty page/form caches must use the active catalog before traversal.
  for (const key of pdf.catalog.keys()) {
    pdf.catalog.delete(key);
  }
  for (const [key, value] of root.entries()) {
    pdf.catalog.set(key, value);
  }
  context.assign(context.trailerInfo.Root, pdf.catalog);
}

async function tryLoadWithBase(
  bytes: Uint8Array,
  rawOffset: number,
  header: PdfFileHeader | undefined,
  baseOffset: number,
  repairedStreams?: ReadonlyMap<number, PDFRawStream>,
): Promise<PDFDocument> {
  const physicalOffset = rawOffset + baseOffset;
  if (physicalOffset < 1 || physicalOffset >= bytes.length) {
    throw new Error('Invalid PDF cross-reference offset.');
  }
  if (!header) {
    throw new Error('Invalid PDF header.');
  }

  const pdf = await PDFDocument.create({ updateMetadata: false });
  const index = readIndexChain(bytes, rawOffset, baseOffset, pdf.context, repairedStreams);
  const encryption = inheritedTrailerValue(index.trailers, 'Encrypt');
  if (encryption !== undefined && encryption !== PDFNull) {
    throw new Error('Encrypted PDFs are read only in this version.');
  }

  const loaded = await loadIndexedObjects(pdf, bytes, index, header, baseOffset);
  if (pdf.context.trailerInfo.Root instanceof PDFRef) {
    throwForInvalidObject(pdf.context.trailerInfo.Root.objectNumber, loaded);
  }
  populateCatalog(pdf);
  if (loaded.missing.size > 0 || loaded.mismatched.size > 0 || loaded.parseErrors.size > 0) {
    const trailer = pdf.context.trailerInfo;
    const reachable = referencedObjects(pdf, [pdf.catalog, trailer.Root, trailer.Info, trailer.ID]);
    for (const ref of reachable) {
      throwForInvalidObject(ref.objectNumber, loaded);
    }
  }
  return pdf;
}

async function collectLaterLengthCandidates(
  bytes: Uint8Array,
  neededKeys: Set<string>,
  startOffset: number,
  context: PDFContext,
): Promise<Map<string, { offset: number; value: number }[]>> {
  const candidates = new Map<string, { offset: number; value: number }[]>();
  if (neededKeys.size === 0 || startOffset >= bytes.length) {
    return candidates;
  }
  const addCandidate = (key: string, offset: number, value: number): void => {
    let list = candidates.get(key);
    if (!list) {
      list = [];
      candidates.set(key, list);
    }
    list.push({ offset, value });
  };
  let lastYield = startOffset;
  const maybeYield = createYielder();
  const limit = bytes.length - 3;
  for (let i = Math.max(1, startOffset); i <= limit; i++) {
    if (i - lastYield >= 262_144) {
      lastYield = i;
      const pause = maybeYield();
      if (pause) {
        await pause;
      }
    }
    if (
      bytes[i] !== 111 ||
      bytes[i + 1] !== 98 ||
      bytes[i + 2] !== 106 ||
      !isPdfTokenBoundary(bytes[i + 3]) ||
      !isPdfTokenBoundary(bytes[i - 1])
    ) {
      continue;
    }
    let p = i - 1;
    while (p >= 0 && isPdfWhitespace(bytes[p])) {
      p--;
    }
    const genEnd = p + 1;
    while (p >= 0 && bytes[p]! >= 48 && bytes[p]! <= 57) {
      p--;
    }
    const genStart = p + 1;
    if (genStart >= genEnd || genEnd - genStart > 10 || p < 0 || !isPdfWhitespace(bytes[p])) {
      continue;
    }
    while (p >= 0 && isPdfWhitespace(bytes[p])) {
      p--;
    }
    const numEnd = p + 1;
    while (p >= 0 && bytes[p]! >= 48 && bytes[p]! <= 57) {
      p--;
    }
    const numStart = p + 1;
    if (
      numStart >= numEnd ||
      numEnd - numStart > 10 ||
      (numStart > 0 && !isPdfTokenBoundary(bytes[numStart - 1]))
    ) {
      continue;
    }
    const objNum = Number(decoder.decode(bytes.subarray(numStart, numEnd)));
    const genNum = Number(decoder.decode(bytes.subarray(genStart, genEnd)));
    if (objNum < 1 || objNum >= MAX_OBJECT_COUNT || genNum > MAX_GENERATION) {
      continue;
    }
    const key = `${objNum}:${genNum}`;
    if (!neededKeys.has(key)) {
      continue;
    }
    const bodyOffset = i + 3;
    const valStart = skipPdfSpaceAndComments(bytes, bodyOffset, bytes.length - bodyOffset);
    if (valStart < 0 || valStart >= bytes.length) {
      continue;
    }
    const firstByte = bytes[valStart]!;
    if (firstByte >= 48 && firstByte <= 57) {
      const digits = readAsciiDigits(bytes, valStart);
      if (digits) {
        const afterVal = skipPdfSpaceAndComments(bytes, digits.end, bytes.length - digits.end);
        if (
          afterVal >= 0 &&
          ((matchesAscii(bytes, afterVal, 'endobj') && isPdfTokenBoundary(bytes[afterVal + 6])) ||
            isTopLevelPdfBoundary(bytes, afterVal))
        ) {
          addCandidate(key, numStart, digits.value);
          continue;
        }
      }
    }
    const body = findObjectBodyEnd(bytes, bodyOffset);
    if (body.unclosed) {
      continue;
    }
    try {
      const parsed = PDFObjectParser.forBytes(
        bytes.subarray(bodyOffset, body.bodyEnd),
        context,
      ).parseObject();
      if (parsed instanceof PDFNumber) {
        addCandidate(key, numStart, parsed.asNumber());
      }
    } catch {
      // Ignore non-integer candidates.
    }
  }
  return candidates;
}

/** Repair footerless PDFs while verifying stream lengths and unpacking object streams cleanly. */
async function loadRepairDocument(bytes: Uint8Array, repairAfter = -1): Promise<PDFDocument> {
  const header = findPdfHeader(bytes);
  if (!header) {
    throw new Error('Invalid PDF header.');
  }

  const knownStreamEnds = new Map<number, number>();
  const maybeYield = createYielder();
  const refKey = (number: number, generation: number) => `${number}:${generation}`;
  const isObjStmDict = (dict: PDFDict): boolean => {
    try {
      return resolveDictEntry(dict, 'Type', true).value === PDFName.of('ObjStm');
    } catch {
      return false;
    }
  };
  const resolveDictType = (dict: PDFDict): PDFObject | undefined => {
    try {
      return resolveDictEntry(dict, 'Type', true).value;
    } catch {
      return undefined;
    }
  };
  const isXRefDict = (dict: PDFDict): boolean => resolveDictType(dict) === PDFName.of('XRef');
  const advanceAfterStream = (endStreamEnd: number): number => {
    if (endStreamEnd < 0) {
      return bytes.length;
    }
    const after = skipPdfSpaceAndComments(bytes, endStreamEnd, bytes.length - endStreamEnd);
    if (
      after >= 0 &&
      matchesAscii(bytes, after, 'endobj') &&
      isPdfTokenBoundary(bytes[after + 6])
    ) {
      return after + 6;
    }
    return endStreamEnd;
  };

  for (let attempt = 0; attempt < 64; attempt++) {
    const pdf = await PDFDocument.create({ updateMetadata: false });
    const context = pdf.context;
    for (const [ref] of context.enumerateIndirectObjects()) {
      context.delete(ref);
    }
    context.header = PDFHeader.forVersion(header.major, header.minor);

    const latestOffsetByRef = new Map<string, number>();
    const trailers: { offset: number; dict: PDFDict }[] = [];
    const repairedIndex: RepairedIndex = { sections: new Map(), streams: new Map() };
    let classicOffset: number | undefined;
    const parseErrors = new Map<string, unknown>();
    const failedObjStms = new Set<string>();
    const failedStreamDicts = new Map<string, PDFDict>();
    const verifiedStreamEnds = new Map<string, number>();
    const allIntegerCandidates = new Map<string, { offset: number; value: number }[]>();
    let maxStrayOffset = -1;
    let pendingStrayOffset = -1;
    let hasSeenAnyObject = false;
    let unclosedCount = 0;
    const allProvisionalStreams: {
      key: string;
      offset: number;
      dataStart: number;
      lengthRef: PDFRef;
      pass1End: number;
    }[] = [];
    const deferredStreams = new Map<
      string,
      {
        number: number;
        generation: number;
        offset: number;
        dict: PDFDict;
        dataStart: number;
        lengthRef: PDFRef;
        pass1End: number;
      }
    >();
    let maxObjectNumber = 0;
    let processed = 0;
    const failedXRefStreams = new Set<string>();
    let hasMalformedTrailer = false;
    let hasCorruptIndexStreamDict = false;
    const recordLatest = (key: string, offset: number): void => {
      latestOffsetByRef.set(key, offset);
      parseErrors.delete(key);
      failedObjStms.delete(key);
      failedXRefStreams.delete(key);
      failedStreamDicts.delete(key);
      deferredStreams.delete(key);
      verifiedStreamEnds.delete(key);
    };

    let pos = header.offset;
    while (pos < bytes.length && bytes[pos] !== 10 && bytes[pos] !== 13) {
      pos++;
    }

    while (pos < bytes.length) {
      const next = skipPdfSpaceAndComments(bytes, pos, bytes.length - pos);
      if (next < 0 || next >= bytes.length) {
        break;
      }
      pos = next;
      const atBoundary = pos === header.offset || isPdfTokenBoundary(bytes[pos - 1]);
      if (
        pendingStrayOffset >= 0 &&
        atBoundary &&
        isTopLevelPdfBoundary(bytes, pos) &&
        !matchesAscii(bytes, pos, 'startxref')
      ) {
        maxStrayOffset = Math.max(maxStrayOffset, pendingStrayOffset);
        pendingStrayOffset = -1;
      }

      if (atBoundary && matchesAscii(bytes, pos, 'xref') && isPdfTokenBoundary(bytes[pos + 4])) {
        hasSeenAnyObject = true;
        if (processed > 0 && processed % 100 === 0) {
          const pause = maybeYield();
          if (pause) {
            await pause;
          }
        }
        processed++;
        classicOffset = pos;
        repairedIndex.sections.set(pos, undefined);
        pos += 4;
        for (;;) {
          const entryStart = skipPdfSpaceAndComments(bytes, pos, bytes.length - pos);
          if (entryStart < 0 || entryStart >= bytes.length) {
            pos = bytes.length;
            break;
          }
          const b = bytes[entryStart]!;
          if (b < 48 || b > 57 || matchIndirectObjectHeaderAt(bytes, entryStart) !== undefined) {
            pos = entryStart;
            break;
          }
          const first = readAsciiDigits(bytes, entryStart);
          if (!first) {
            pos = entryStart;
            break;
          }
          const secondStart = skipPdfSpaceAndComments(bytes, first.end, bytes.length - first.end);
          if (secondStart < 0 || secondStart === first.end || secondStart >= bytes.length) {
            pos = entryStart;
            break;
          }
          const second = readAsciiDigits(bytes, secondStart);
          if (!second) {
            pos = entryStart;
            break;
          }
          pos = second.end;
          const flag = skipPdfSpaceAndComments(bytes, pos, bytes.length - pos);
          if (
            flag > pos &&
            (bytes[flag] === 110 || bytes[flag] === 102) &&
            isPdfTokenBoundary(bytes[flag + 1])
          ) {
            pos = flag + 1;
          }
        }
        continue;
      }

      if (atBoundary && matchesAscii(bytes, pos, 'trailer') && isPdfTokenBoundary(bytes[pos + 7])) {
        hasSeenAnyObject = true;
        if (processed > 0 && processed % 100 === 0) {
          const pause = maybeYield();
          if (pause) {
            await pause;
          }
        }
        processed++;
        const trailerOffset = pos;
        const dictStart = skipPdfSpaceAndComments(bytes, pos + 7, bytes.length - (pos + 7));
        let parsedTrailer: PDFDict | undefined;
        let trailerEnd = -1;
        if (
          dictStart >= 0 &&
          dictStart + 1 < bytes.length &&
          bytes[dictStart] === 60 &&
          bytes[dictStart + 1] === 60
        ) {
          trailerEnd = findDictEnd(bytes, dictStart);
          if (trailerEnd >= 0) {
            try {
              const parsed = PDFObjectParser.forBytes(
                bytes.subarray(dictStart, trailerEnd),
                context,
              ).parseObject();
              if (parsed instanceof PDFDict) {
                parsedTrailer = parsed;
              }
            } catch {
              parsedTrailer = undefined;
            }
          }
        }
        if (parsedTrailer) {
          if (classicOffset === undefined) {
            trailers.push({ offset: trailerOffset, dict: parsedTrailer });
          } else {
            repairedIndex.sections.set(classicOffset, parsedTrailer);
          }
        } else {
          // A newer trailer that cannot be read must not let an older catalog take over.
          hasMalformedTrailer = true;
          maxStrayOffset = Math.max(maxStrayOffset, trailerOffset);
        }
        classicOffset = undefined;
        pos = trailerEnd >= 0 ? trailerEnd : pos + 7;
        continue;
      }

      classicOffset = undefined;
      if (
        atBoundary &&
        matchesAscii(bytes, pos, 'startxref') &&
        isPdfTokenBoundary(bytes[pos + 9])
      ) {
        hasSeenAnyObject = true;
        pos += 9;
        const offStart = skipPdfSpaceAndComments(bytes, pos, bytes.length - pos);
        if (offStart < 0 || offStart >= bytes.length) {
          break;
        }
        // The footer value is ignored while repairing, so a malformed one is not stray content.
        pos = offStart;
        while (pos < bytes.length && !isPdfWhitespace(bytes[pos]) && bytes[pos] !== 37) {
          pos++;
        }
        const eofStart = skipPdfSpaceAndComments(bytes, pos, bytes.length - pos);
        if (eofStart >= 0 && matchesAscii(bytes, eofStart, '%%EOF')) {
          pos = eofStart + 5;
        }
        continue;
      }

      const objHeader = atBoundary ? matchIndirectObjectHeaderAt(bytes, pos) : undefined;
      if (objHeader) {
        hasSeenAnyObject = true;
        if (processed > 0 && processed % 100 === 0) {
          const pause = maybeYield();
          if (pause) {
            await pause;
          }
        }
        processed++;
        const objOffset = pos;
        const key = refKey(objHeader.number, objHeader.generation);
        const ref = PDFRef.of(objHeader.number, objHeader.generation);
        maxObjectNumber = Math.max(maxObjectNumber, objHeader.number);

        const emptyCursor = skipPdfSpaceAndComments(
          bytes,
          objHeader.bodyOffset,
          bytes.length - objHeader.bodyOffset,
        );
        if (
          emptyCursor >= 0 &&
          matchesAscii(bytes, emptyCursor, 'endobj') &&
          isPdfTokenBoundary(bytes[emptyCursor + 6])
        ) {
          recordLatest(key, objOffset);
          context.assign(ref, PDFNull);
          pos = emptyCursor + 6;
          continue;
        }

        const streamLoc = findStreamHeader(bytes, objHeader.bodyOffset);
        if (streamLoc) {
          recordLatest(key, objOffset);
          let dict: PDFObject;
          try {
            dict = PDFObjectParser.forBytes(
              bytes.subarray(streamLoc.dictStart, streamLoc.dictEnd),
              context,
            ).parseObject();
          } catch (error) {
            context.delete(ref);
            parseErrors.set(key, error);
            maxStrayOffset = Math.max(maxStrayOffset, objOffset);
            if (
              /\/(?:XRef|ObjStm)\b/.test(
                decoder.decode(bytes.subarray(streamLoc.dictStart, streamLoc.dictEnd)),
              )
            ) {
              hasCorruptIndexStreamDict = true;
            }
            pos = advanceAfterStream(findEndOfStream(bytes, streamLoc.dataStart));
            continue;
          }
          if (dict instanceof PDFDict) {
            const lengthObj = dict.get(PDFName.of('Length'), true);
            if (lengthObj instanceof PDFNumber) {
              const verified = sliceVerifiedStreamWithEnd(
                bytes,
                streamLoc.dataStart,
                lengthObj.asNumber(),
              );
              if (verified) {
                context.assign(ref, PDFRawStream.of(dict, verified.contents));
                verifiedStreamEnds.set(key, verified.endPos);
                pos = advanceAfterStream(verified.endPos);
              } else {
                context.delete(ref);
                parseErrors.set(key, new Error('Invalid PDF stream length.'));
                failedStreamDicts.set(key, dict);
                if (dict.get(PDFName.of('Type'), true) === PDFName.of('ObjStm')) {
                  failedObjStms.add(key);
                }
                if (dict.get(PDFName.of('Type'), true) === PDFName.of('XRef')) {
                  failedXRefStreams.add(key);
                }
                pos = advanceAfterStream(findEndOfStream(bytes, streamLoc.dataStart));
              }
              continue;
            }
            if (lengthObj instanceof PDFRef) {
              context.delete(ref);
              let pass1End = knownStreamEnds.get(objOffset);
              if (pass1End === undefined) {
                const currentLen = context.lookup(lengthObj);
                if (currentLen instanceof PDFNumber) {
                  pass1End = sliceVerifiedStreamWithEnd(
                    bytes,
                    streamLoc.dataStart,
                    currentLen.asNumber(),
                  )?.endPos;
                }
              }
              if (pass1End === undefined) {
                pass1End = findEndOfStream(bytes, streamLoc.dataStart);
              }
              allProvisionalStreams.push({
                key,
                offset: objOffset,
                dataStart: streamLoc.dataStart,
                lengthRef: lengthObj,
                pass1End,
              });
              deferredStreams.set(key, {
                number: objHeader.number,
                generation: objHeader.generation,
                offset: objOffset,
                dict,
                dataStart: streamLoc.dataStart,
                lengthRef: lengthObj,
                pass1End,
              });
              pos = advanceAfterStream(pass1End);
              continue;
            }
            context.delete(ref);
            parseErrors.set(key, new Error('Invalid PDF stream length.'));
            failedStreamDicts.set(key, dict);
            if (dict.get(PDFName.of('Type'), true) === PDFName.of('ObjStm')) {
              failedObjStms.add(key);
            }
            if (dict.get(PDFName.of('Type'), true) === PDFName.of('XRef')) {
              failedXRefStreams.add(key);
            }
            pos = advanceAfterStream(findEndOfStream(bytes, streamLoc.dataStart));
            continue;
          }
          context.delete(ref);
          parseErrors.set(key, new Error('Invalid PDF stream length.'));
          pos = advanceAfterStream(findEndOfStream(bytes, streamLoc.dataStart));
          continue;
        }

        const { bodyEnd, nextPos, unclosed } = findObjectBodyEnd(bytes, objHeader.bodyOffset);
        if (unclosed) {
          recordLatest(key, objOffset);
          context.delete(ref);
          parseErrors.set(key, new Error('Malformed PDF object.'));
          maxStrayOffset = Math.max(maxStrayOffset, objOffset);
          unclosedCount++;
          if (unclosedCount > 64) {
            throw new Error('Malformed PDF object.');
          }
          pos = objHeader.bodyOffset;
          continue;
        }
        const contentStart = skipPdfSpaceAndComments(
          bytes,
          objHeader.bodyOffset,
          bodyEnd - objHeader.bodyOffset,
        );
        recordLatest(key, objOffset);
        if (contentStart < 0 || contentStart >= bodyEnd) {
          context.assign(ref, PDFNull);
        } else {
          try {
            const obj = PDFObjectParser.forBytes(
              bytes.subarray(objHeader.bodyOffset, bodyEnd),
              context,
            ).parseObject();
            if (obj instanceof PDFStream) {
              context.delete(ref);
              parseErrors.set(key, new Error('Invalid PDF stream length.'));
            } else {
              context.assign(ref, obj);
              const valueEnd = findPdfValueEnd(bytes, contentStart, bodyEnd, obj);
              if (valueEnd >= 0 && valueEnd < bodyEnd) {
                const afterValue = skipPdfSpaceAndComments(bytes, valueEnd, bodyEnd - valueEnd);
                if (afterValue >= 0 && afterValue < bodyEnd) {
                  maxStrayOffset = Math.max(maxStrayOffset, afterValue);
                }
              }
              if (obj instanceof PDFNumber) {
                let list = allIntegerCandidates.get(key);
                if (!list) {
                  list = [];
                  allIntegerCandidates.set(key, list);
                }
                list.push({ offset: objOffset, value: obj.asNumber() });
              }
            }
          } catch (error) {
            context.delete(ref);
            parseErrors.set(key, error);
            maxStrayOffset = Math.max(maxStrayOffset, objOffset);
          }
        }
        pos = nextPos;
        continue;
      }

      if (hasSeenAnyObject) {
        // Junk after the final structure (e.g. bytes appended past %%EOF) cannot hide an object.
        // Count it once later structure follows, or when it carries stream/object terminators.
        if (
          (matchesAscii(bytes, pos, 'endstream') || matchesAscii(bytes, pos, 'endobj')) &&
          atBoundary
        ) {
          maxStrayOffset = Math.max(maxStrayOffset, pos);
        } else {
          pendingStrayOffset = Math.max(pendingStrayOffset, pos);
        }
      }
      pos++;
    }

    const neededKeys = new Set<string>();
    let minPass1End = bytes.length;
    for (const item of allProvisionalStreams) {
      if (knownStreamEnds.has(item.offset)) {
        continue;
      }
      neededKeys.add(refKey(item.lengthRef.objectNumber, item.lengthRef.generationNumber));
      minPass1End = Math.min(minPass1End, item.pass1End < 0 ? item.dataStart : item.pass1End);
    }
    const laterCandidates = await collectLaterLengthCandidates(
      bytes,
      neededKeys,
      minPass1End,
      context,
    );

    const provisionalByLengthKey = new Map<string, typeof allProvisionalStreams>();
    for (const item of allProvisionalStreams) {
      if (knownStreamEnds.has(item.offset)) {
        continue;
      }
      const lenKey = refKey(item.lengthRef.objectNumber, item.lengthRef.generationNumber);
      let list = provisionalByLengthKey.get(lenKey);
      if (!list) {
        list = [];
        provisionalByLengthKey.set(lenKey, list);
      }
      list.push(item);
    }

    let upgraded = false;
    for (;;) {
      let progress = false;
      for (const item of allProvisionalStreams) {
        if (knownStreamEnds.has(item.offset)) {
          continue;
        }
        const lenKey = refKey(item.lengthRef.objectNumber, item.lengthRef.generationNumber);
        const latestOff = latestOffsetByRef.get(item.key);
        const tried = new Set<number>();
        let bestEnd: number | undefined;
        const tryLength = (val: number): void => {
          if (tried.has(val)) {
            return;
          }
          tried.add(val);
          const verified = sliceVerifiedStreamWithEnd(bytes, item.dataStart, val);
          if (!verified || verified.endPos <= item.pass1End) {
            return;
          }
          if (
            latestOff === item.offset ||
            (latestOff !== undefined && latestOff > item.offset && latestOff < verified.endPos)
          ) {
            bestEnd = bestEnd === undefined ? verified.endPos : Math.max(bestEnd, verified.endPos);
          }
        };
        const resolvedLen = context.lookup(item.lengthRef);
        if (resolvedLen instanceof PDFNumber) {
          tryLength(resolvedLen.asNumber());
        }
        const parsedCandidates = allIntegerCandidates.get(lenKey);
        if (parsedCandidates) {
          for (const cand of parsedCandidates) {
            tryLength(cand.value);
          }
        }
        const scannedCandidates = laterCandidates.get(lenKey);
        if (scannedCandidates) {
          for (const cand of scannedCandidates) {
            if (cand.offset >= item.pass1End) {
              tryLength(cand.value);
            }
          }
        }
        if (bestEnd !== undefined) {
          knownStreamEnds.set(item.offset, bestEnd);
          upgraded = true;
        }
      }
      for (const [key, item] of deferredStreams) {
        if (latestOffsetByRef.get(key) !== item.offset) {
          deferredStreams.delete(key);
          continue;
        }
        const resolvedLen = context.lookup(item.lengthRef);
        if (resolvedLen === undefined) {
          continue;
        }
        deferredStreams.delete(key);
        if (resolvedLen instanceof PDFNumber) {
          const verified = sliceVerifiedStreamWithEnd(
            bytes,
            item.dataStart,
            resolvedLen.asNumber(),
          );
          if (verified) {
            if (
              verified.endPos > item.pass1End &&
              knownStreamEnds.get(item.offset) !== verified.endPos
            ) {
              knownStreamEnds.set(item.offset, verified.endPos);
              upgraded = true;
            }
            context.assign(
              PDFRef.of(item.number, item.generation),
              PDFRawStream.of(item.dict, verified.contents),
            );
            verifiedStreamEnds.set(key, verified.endPos);
            progress = true;
            continue;
          }
        }
        parseErrors.set(key, new Error('Invalid PDF stream length.'));
        failedStreamDicts.set(key, item.dict);
        if (isObjStmDict(item.dict)) {
          failedObjStms.add(key);
        }
      }

      const candidates: { ref: PDFRef; obj: PDFRawStream; offset: number }[] = [];
      for (const [ref, obj] of context.enumerateIndirectObjects()) {
        if (obj instanceof PDFRawStream) {
          candidates.push({
            ref,
            obj,
            offset: latestOffsetByRef.get(refKey(ref.objectNumber, ref.generationNumber)) ?? -1,
          });
        }
      }
      candidates.sort((a, b) => a.offset - b.offset);

      for (const { ref, obj, offset } of candidates) {
        const stmType = resolveDictType(obj.dict);
        if (stmType === PDFName.of('XRef')) {
          const parsed = parseIndirectObjectHeader(bytes, offset);
          if (!parsed) {
            throw new Error('Invalid PDF object index.');
          }
          repairedIndex.sections.set(offset, obj.dict);
          repairedIndex.streams.set(parsed.bodyOffset, obj);
          context.delete(ref);
          progress = true;
          continue;
        }
        if (stmType !== PDFName.of('ObjStm')) {
          continue;
        }
        const objStmStreamEnd = verifiedStreamEnds.get(
          refKey(ref.objectNumber, ref.generationNumber),
        );
        let memberEntries: ObjectStreamMember[] | undefined;
        let decoded: Uint8Array | undefined;
        try {
          const count = readPredictorInt(obj.dict, 'N', -1, 0, MAX_OBJECT_COUNT, true);
          const first = readPredictorInt(obj.dict, 'First', -1, 0, MAX_OBJECT_COUNT, true);
          if (count >= 0 && first >= 0) {
            decoded = decodePdfStream(obj, true);
            memberEntries = parseObjectStreamEntries(decoded, count, first);
          }
        } catch {
          decoded = undefined;
          memberEntries = undefined;
        }
        if (!decoded || !memberEntries) {
          continue;
        }
        for (let slotIndex = 0; slotIndex < memberEntries.length; slotIndex++) {
          if (slotIndex > 0 && slotIndex % 200 === 0) {
            const pause = maybeYield();
            if (pause) {
              await pause;
            }
          }
          const slot = memberEntries[slotIndex]!;
          if (slot.number < 1 || slot.number >= MAX_OBJECT_COUNT) {
            continue;
          }
          const slotKey = refKey(slot.number, 0);
          const matchingStreams = provisionalByLengthKey.get(slotKey);
          if (matchingStreams !== undefined) {
            let lenVal: number | undefined;
            try {
              const parsedNum = PDFObjectParser.forBytes(
                decoded.subarray(slot.offset, slot.endOffset),
                context,
              ).parseObject();
              if (parsedNum instanceof PDFNumber) {
                lenVal = parsedNum.asNumber();
              }
            } catch {
              // Ignore malformed candidates when checking provisional stream lengths.
            }
            if (lenVal !== undefined) {
              for (const item of matchingStreams) {
                if (knownStreamEnds.has(item.offset)) {
                  continue;
                }
                const verified = sliceVerifiedStreamWithEnd(bytes, item.dataStart, lenVal);
                if (verified && verified.endPos > item.pass1End) {
                  const lenOff = latestOffsetByRef.get(slotKey);
                  if (lenOff !== undefined && lenOff > item.dataStart && lenOff < verified.endPos) {
                    knownStreamEnds.set(item.offset, verified.endPos);
                    upgraded = true;
                  }
                }
              }
            }
          }
          if (offset <= (latestOffsetByRef.get(slotKey) ?? -1)) {
            continue;
          }
          maxObjectNumber = Math.max(maxObjectNumber, slot.number);
          const slotRef = PDFRef.of(slot.number, 0);
          const bodyStart = skipPdfSpaceAndComments(
            decoded,
            slot.offset,
            slot.endOffset - slot.offset,
          );
          if (bodyStart < 0 || bodyStart >= slot.endOffset) {
            recordLatest(slotKey, offset);
            context.delete(slotRef);
            parseErrors.set(slotKey, new Error('Invalid PDF object stream.'));
            continue;
          }
          try {
            const memberObj = PDFObjectParser.forBytes(
              decoded.subarray(slot.offset, slot.endOffset),
              context,
            ).parseObject();
            if (memberObj instanceof PDFStream) {
              recordLatest(slotKey, offset);
              context.delete(slotRef);
              parseErrors.set(slotKey, new Error('Invalid PDF object stream.'));
              continue;
            }
            recordLatest(slotKey, offset);
            context.assign(slotRef, memberObj);
            if (objStmStreamEnd !== undefined) {
              verifiedStreamEnds.set(slotKey, objStmStreamEnd);
            }
          } catch (error) {
            recordLatest(slotKey, offset);
            context.delete(slotRef);
            parseErrors.set(slotKey, error);
          }
        }
        context.delete(ref);
        progress = true;
      }

      if (!progress) {
        break;
      }
    }

    if (upgraded) {
      continue;
    }

    for (const [key, item] of deferredStreams) {
      parseErrors.set(key, new Error('Invalid PDF stream length.'));
      failedStreamDicts.set(key, item.dict);
      if (isObjStmDict(item.dict)) {
        failedObjStms.add(key);
      }
      if (isXRefDict(item.dict)) {
        failedXRefStreams.add(key);
      }
    }
    for (const [key, dict] of failedStreamDicts) {
      if (isObjStmDict(dict)) {
        failedObjStms.add(key);
      }
      if (isXRefDict(dict)) {
        failedXRefStreams.add(key);
      }
    }
    if (failedObjStms.size > 0 || failedXRefStreams.size > 0) {
      throw new Error('Invalid PDF stream length.');
    }
    if (hasCorruptIndexStreamDict) {
      throw new Error('Invalid PDF object index.');
    }
    for (const [, obj] of context.enumerateIndirectObjects()) {
      if (obj instanceof PDFRawStream && isObjStmDict(obj.dict)) {
        throw new Error('Invalid PDF object stream.');
      }
      if (obj instanceof PDFRawStream && isXRefDict(obj.dict)) {
        throw new Error('Invalid PDF object index.');
      }
    }
    if (hasMalformedTrailer) {
      throw new Error('Invalid PDF trailer.');
    }

    let latestSection = -1;
    for (const offset of repairedIndex.sections.keys()) {
      latestSection = Math.max(latestSection, offset);
    }
    if (repairAfter >= 0 && latestSection <= repairAfter) {
      throw new Error('Invalid PDF cross-reference offset.');
    }
    if (latestSection >= 0) {
      // A missing footer does not invalidate the index. Use its entries and revision chain
      // instead of the provisional objects collected while locating the index.
      if (maxStrayOffset >= 0) {
        throw new Error('Invalid PDF stream length.');
      }
      if (trailers.some(({ offset }) => offset > latestSection)) {
        throw new Error('Invalid PDF trailer.');
      }
      return loadDeclaredIndex(bytes, latestSection, header, repairedIndex);
    }

    trailers.sort((a, b) => a.offset - b.offset);
    let root: PDFObject | undefined;
    let encrypt: PDFObject | undefined;
    let info: PDFObject | undefined;
    let id: PDFObject | undefined;
    for (const trailer of trailers) {
      if (
        trailer.dict.get(PDFName.of('XRefStm'), true) !== undefined ||
        trailer.dict.get(PDFName.of('Prev'), true) !== undefined
      ) {
        throw new Error('Invalid PDF cross-reference offset.');
      }
      const nextRoot = trailer.dict.get(PDFName.of('Root'), true);
      if (nextRoot !== undefined) {
        root = nextRoot;
      }
      const nextEncrypt = trailer.dict.get(PDFName.of('Encrypt'), true);
      if (nextEncrypt !== undefined) {
        encrypt = nextEncrypt;
      }
      const nextInfo = trailer.dict.get(PDFName.of('Info'), true);
      if (nextInfo !== undefined) {
        info = nextInfo;
      }
      const nextId = trailer.dict.get(PDFName.of('ID'), true);
      if (nextId !== undefined) {
        id = nextId;
      }
    }
    if (encrypt !== undefined && encrypt !== PDFNull) {
      throw new Error('Encrypted PDFs are read only in this version.');
    }

    if (root === undefined) {
      let bestCatalogOffset = -1;
      let bestCatalogRef: PDFRef | undefined;
      for (const [ref, obj] of context.enumerateIndirectObjects()) {
        if (obj instanceof PDFDict && resolveDictType(obj) === PDFName.of('Catalog')) {
          const objOff =
            latestOffsetByRef.get(refKey(ref.objectNumber, ref.generationNumber)) ?? -1;
          if (objOff >= bestCatalogOffset) {
            bestCatalogOffset = objOff;
            bestCatalogRef = ref;
          }
        }
      }
      if (bestCatalogRef) {
        root = bestCatalogRef;
      }
    }
    if (root instanceof PDFRef) {
      const rootKey = refKey(root.objectNumber, root.generationNumber);
      const rootError = parseErrors.get(rootKey);
      if (rootError !== undefined) {
        throw rootError instanceof Error ? rootError : new Error('Invalid PDF object.');
      }
      if (!latestOffsetByRef.has(rootKey)) {
        throw new Error('The PDF index points to a missing object that is still in use.');
      }
    }

    context.trailerInfo = {
      Root: root,
      Info: info,
      ID: id,
    };
    populateCatalog(pdf);
    context.largestObjectNumber = Math.max(context.largestObjectNumber, maxObjectNumber);

    const reachable = referencedObjects(pdf, [
      pdf.catalog,
      context.trailerInfo.Root,
      context.trailerInfo.Info,
      context.trailerInfo.ID,
    ]);
    for (const ref of reachable) {
      const key = refKey(ref.objectNumber, ref.generationNumber);
      const error = parseErrors.get(key);
      if (error !== undefined) {
        throw error instanceof Error ? error : new Error('Invalid PDF object.');
      }
      if (!latestOffsetByRef.has(key)) {
        throw new Error('The PDF index points to a missing object that is still in use.');
      }
      const streamEnd = verifiedStreamEnds.get(key);
      if (streamEnd !== undefined && maxStrayOffset >= streamEnd) {
        throw new Error('Invalid PDF stream length.');
      }
    }

    for (const [, object] of context.enumerateIndirectObjects()) {
      if (
        object instanceof PDFStream &&
        ['ObjStm', 'XRef'].includes(object.dict.get(PDFName.of('Type'))?.toString().slice(1) ?? '')
      ) {
        classicSerialization.add(pdf);
        break;
      }
    }
    return pdf;
  }

  throw new Error('Invalid PDF stream length.');
}

/** Follow incoming index links to recover the chain head when the footer is missing. */
function findRepairedIndexHead(
  bytes: Uint8Array,
  latestSection: number,
  index: RepairedIndex,
  baseOffset: number,
): number {
  const pointerToSection = (dict: PDFDict, key: string): number | undefined => {
    const value = dict.get(PDFName.of(key), true);
    const raw = value instanceof PDFNumber ? value.asNumber() : -1;
    if (!Number.isSafeInteger(raw) || raw < 1 || raw + baseOffset >= bytes.length) {
      return undefined;
    }
    const offset = raw + baseOffset;
    const start = skipPdfSpaceAndComments(bytes, offset);
    return index.sections.has(start) && hasValidLeadingBoundary(bytes, offset, start)
      ? start
      : undefined;
  };
  const incoming = new Map<number, Set<number>>();
  const link = (target: number, from: number): void => {
    const parents = incoming.get(target) ?? new Set<number>();
    parents.add(from);
    incoming.set(target, parents);
  };

  const supplements = new Set<number>();
  for (const [offset, trailer] of index.sections) {
    if (!trailer || findClassicIndexStart(bytes, offset) === undefined) {
      continue;
    }
    const target = pointerToSection(trailer, 'XRefStm');
    const header = target === undefined ? undefined : parseIndirectObjectHeader(bytes, target);
    if (target !== undefined && header && index.streams.has(header.bodyOffset)) {
      supplements.add(target);
      link(target, offset);
    }
  }
  for (const [offset, trailer] of index.sections) {
    if (trailer && !supplements.has(offset)) {
      const previous = pointerToSection(trailer, 'Prev');
      if (previous !== undefined) {
        link(previous, offset);
      }
    }
  }

  const visited = new Set<number>();
  let head = latestSection;
  for (;;) {
    const parents = incoming.get(head);
    if (!parents) {
      return head;
    }
    if (parents.size !== 1 || visited.has(head)) {
      throw new Error('Invalid PDF cross-reference offset.');
    }
    visited.add(head);
    head = parents.values().next().value!;
  }
}

async function loadDeclaredIndex(
  bytes: Uint8Array,
  offset: number,
  header: PdfFileHeader | undefined,
  repairedIndex?: RepairedIndex,
): Promise<PDFDocument> {
  const docs: PDFDocument[] = [];
  const errors: unknown[] = [];
  const bases = header?.offset ? [0, header.offset] : [0];
  for (const baseOffset of bases) {
    try {
      const rawOffset = repairedIndex
        ? findRepairedIndexHead(bytes, offset, repairedIndex, baseOffset) - baseOffset
        : offset;
      docs.push(
        await tryLoadWithBase(bytes, rawOffset, header, baseOffset, repairedIndex?.streams),
      );
    } catch (error) {
      errors.push(error);
    }
  }
  if (docs.length === 0) {
    const nonOffsetError = errors.find(
      (error) =>
        !(error instanceof Error) || error.message !== 'Invalid PDF cross-reference offset.',
    );
    throw nonOffsetError ?? errors[0];
  }
  if (docs.length === 1) {
    return docs[0]!;
  }
  throw new Error('Invalid PDF cross-reference offset.');
}

function isRecoverableStructureError(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }
  return !/Encrypted|read only|Invalid PDF header/.test(error.message);
}

/**
 * Honor declared PDF indexes so obsolete objects and stale offsets cannot resurface. When the
 * footer or declared index is unusable, fall back like other readers: first to the last
 * well-formed footer before trailing bytes, then to an index rebuilt from the object bodies.
 * The repair scan keeps its own rejections for ambiguous streams and unplaceable content.
 */
export async function loadPdfDocument(bytes: Uint8Array): Promise<PDFDocument> {
  const header = findPdfHeader(bytes);
  const attempts: (() => Promise<PDFDocument>)[] = [];
  let firstError: unknown;
  let structuredTail = false;
  try {
    const footer = readPdfFooter(bytes);
    structuredTail = 'structuredTail' in footer;
    if ('offset' in footer) {
      attempts.push(() => loadDeclaredIndex(bytes, footer.offset, header));
    } else if (footer.repairAfter !== undefined) {
      attempts.push(() => loadRepairDocument(bytes, footer.repairAfter));
      if (footer.earlierOffset !== undefined) {
        const earlier = footer.earlierOffset;
        attempts.push(() => loadDeclaredIndex(bytes, earlier, header));
      }
    }
  } catch (error) {
    firstError = error;
  }
  // Objects appended after the last footer must come from that segment, never an older index.
  if (!structuredTail) {
    attempts.push(() => loadRepairDocument(bytes));
  }
  for (const attempt of attempts) {
    try {
      return await attempt();
    } catch (error) {
      if (!isRecoverableStructureError(error)) {
        throw error;
      }
      firstError ??= error;
    }
  }
  throw firstError;
}

/** Keep obsolete compressed payloads opaque on later saves without changing their bytes. */
export function pdfSaveOptions(pdf: PDFDocument): SaveOptions {
  return {
    updateFieldAppearances: false,
    objectsPerTick: 2000,
    ...(classicSerialization.has(pdf) ? { useObjectStreams: false } : {}),
  };
}

/** Ephemeral display copy handed to PDF.js: skip object-stream compression and 50-object timer ticks. */
export function displaySaveOptions(): SaveOptions {
  return {
    updateFieldAppearances: false,
    useObjectStreams: false,
    objectsPerTick: Infinity,
  };
}

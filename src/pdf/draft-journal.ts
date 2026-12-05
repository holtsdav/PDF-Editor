import { hash } from './recovery.ts';
import { equalBytes } from './text-session.ts';
import type { PdfDraft } from './text-session.ts';

export interface JournalStore {
  exists(path: string): Promise<boolean>;
  read(path: string): Promise<string>;
  write(path: string, text: string): Promise<void>;
  remove(path: string): Promise<void>;
  readBinary?(path: string): Promise<ArrayBuffer>;
  writeBinary?(path: string, data: ArrayBuffer): Promise<void>;
}
interface Entry {
  path: string;
  sequence: number;
  draft: PdfDraft;
}
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();
const DRAFT_PREFIX_BYTES = textEncoder.encode('PFS-DRAFT-2\n');
const MAX_HEADER_BYTES = 65_536;

function encodeBase64(bytes: Uint8Array): string {
  const chunks: string[] = [];
  for (let i = 0; i < bytes.length; i += 8192) {
    chunks.push(String.fromCharCode(...bytes.subarray(i, i + 8192)));
  }
  return btoa(chunks.join(''));
}

function decodeBase64(text: string): Uint8Array {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function hasBinaryPrefix(raw: Uint8Array): boolean {
  if (raw.length <= DRAFT_PREFIX_BYTES.length) {
    return false;
  }
  for (let i = 0; i < DRAFT_PREFIX_BYTES.length; i++) {
    if (raw[i] !== DRAFT_PREFIX_BYTES[i]) {
      return false;
    }
  }
  return true;
}

/** Alternating slots: never rewrite the newest verified journal to make a backup. */
export class DraftJournal {
  private store: JournalStore;
  constructor(store: JournalStore) {
    this.store = store;
  }

  private async parseLegacy(path: string, text: string): Promise<Entry> {
    const value: unknown = JSON.parse(text);
    if (
      !value ||
      typeof value !== 'object' ||
      !('baselineHash' in value) ||
      typeof value.baselineHash !== 'string' ||
      !/^[a-f0-9]{64}$/.test(value.baselineHash) ||
      !('pdf' in value) ||
      typeof value.pdf !== 'string' ||
      !('pdfHash' in value) ||
      typeof value.pdfHash !== 'string'
    ) {
      throw new Error('Invalid pending PDF draft.');
    }
    const sequence = 'sequence' in value ? value.sequence : 0;
    if (typeof sequence !== 'number' || !Number.isSafeInteger(sequence) || sequence < 0) {
      throw new Error('Invalid pending PDF draft sequence.');
    }
    const bytes = decodeBase64(value.pdf);
    if ((await hash(bytes)) !== value.pdfHash) {
      throw new Error('The pending PDF draft failed verification.');
    }
    return { path, sequence, draft: { bytes, baselineHash: value.baselineHash } };
  }

  private async parseBinary(path: string, raw: Uint8Array, copyBytes: boolean): Promise<Entry> {
    if (!hasBinaryPrefix(raw)) {
      return this.parseLegacy(path, textDecoder.decode(raw));
    }
    const start = DRAFT_PREFIX_BYTES.length;
    const limit = Math.min(raw.length, start + MAX_HEADER_BYTES);
    let headerEnd = -1;
    for (let i = start; i < limit; i++) {
      if (raw[i] === 0x0a) {
        headerEnd = i;
        break;
      }
    }
    if (headerEnd < 0) {
      throw new Error('Invalid pending PDF draft.');
    }
    const value: unknown = JSON.parse(textDecoder.decode(raw.subarray(start, headerEnd)));
    if (
      !value ||
      typeof value !== 'object' ||
      !('baselineHash' in value) ||
      typeof value.baselineHash !== 'string' ||
      !/^[a-f0-9]{64}$/.test(value.baselineHash) ||
      !('pdfHash' in value) ||
      typeof value.pdfHash !== 'string' ||
      !/^[a-f0-9]{64}$/.test(value.pdfHash) ||
      !('byteLength' in value) ||
      typeof value.byteLength !== 'number' ||
      !Number.isSafeInteger(value.byteLength) ||
      value.byteLength < 0
    ) {
      throw new Error('Invalid pending PDF draft.');
    }
    const sequence = 'sequence' in value ? value.sequence : 0;
    if (typeof sequence !== 'number' || !Number.isSafeInteger(sequence) || sequence < 0) {
      throw new Error('Invalid pending PDF draft sequence.');
    }
    const payload = raw.subarray(headerEnd + 1);
    if (payload.byteLength !== value.byteLength) {
      throw new Error('Invalid pending PDF draft.');
    }
    if ((await hash(payload)) !== value.pdfHash) {
      throw new Error('The pending PDF draft failed verification.');
    }
    return {
      path,
      sequence,
      draft: {
        bytes: copyBytes ? payload.slice() : payload,
        baselineHash: value.baselineHash,
      },
    };
  }

  private async entries(base: string, copyBytes = true): Promise<Entry[]> {
    const entries: Entry[] = [];
    let failure: Error | undefined;
    for (const path of [base, base + '.previous']) {
      if (!(await this.store.exists(path))) {
        continue;
      }
      try {
        const entry = this.store.readBinary
          ? await this.parseBinary(
              path,
              new Uint8Array(await this.store.readBinary(path)),
              copyBytes,
            )
          : await this.parseLegacy(path, await this.store.read(path));
        entries.push(entry);
      } catch (error) {
        failure =
          error instanceof Error
            ? error
            : new Error('Unable to read the pending PDF draft.', { cause: error });
      }
    }
    if (!entries.length && failure) {
      throw failure;
    }
    return entries.sort((a, b) => b.sequence - a.sequence);
  }

  async read(base: string): Promise<PdfDraft | null> {
    return (await this.entries(base))[0]?.draft ?? null;
  }

  async write(base: string, source: string, draft: PdfDraft): Promise<void> {
    const latest = (await this.entries(base, false))[0];
    const target = latest?.path === base ? base + '.previous' : base;
    const sequence = (latest?.sequence ?? 0) + 1;
    if (!Number.isSafeInteger(sequence)) {
      throw new Error('The pending PDF draft sequence is exhausted.');
    }
    const pdfHash = await hash(draft.bytes);
    if (this.store.writeBinary && this.store.readBinary) {
      const header = textEncoder.encode(
        JSON.stringify({
          source,
          sequence,
          baselineHash: draft.baselineHash,
          pdfHash,
          byteLength: draft.bytes.byteLength,
        }) + '\n',
      );
      const envelope = new Uint8Array(
        DRAFT_PREFIX_BYTES.length + header.length + draft.bytes.byteLength,
      );
      envelope.set(DRAFT_PREFIX_BYTES, 0);
      envelope.set(header, DRAFT_PREFIX_BYTES.length);
      envelope.set(draft.bytes, DRAFT_PREFIX_BYTES.length + header.length);
      await this.store.writeBinary(target, envelope.buffer);
      const readBack = new Uint8Array(await this.store.readBinary(target));
      if (!equalBytes(readBack, envelope)) {
        throw new Error('Pending PDF recovery verification failed.');
      }
      return;
    }
    const saved = JSON.stringify({
      source,
      sequence,
      baselineHash: draft.baselineHash,
      pdfHash,
      pdf: encodeBase64(draft.bytes),
    });
    await this.store.write(target, saved);
    if ((await this.store.read(target)) !== saved) {
      throw new Error('Pending PDF recovery verification failed.');
    }
  }

  async clear(base: string): Promise<void> {
    const present: string[] = [];
    for (const path of [base, base + '.previous']) {
      if (await this.store.exists(path)) {
        present.push(path);
      }
    }
    if (present.length > 1) {
      // Clear the older slot first so interruption cannot resurrect an old draft
      // after the latest committed draft has already been removed.
      const latest = (await this.entries(base, false).catch(() => []))[0]?.path;
      present.sort((a, b) => Number(a === latest) - Number(b === latest));
    }
    for (const path of present) {
      await this.store.remove(path);
    }
  }
}

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { deflateSync } from 'node:zlib';
import { PDFDocument, PDFName } from 'pdf-lib';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { loadPdfDocument } from '../src/pdf/pdf-load.ts';
import { TextSession } from '../src/pdf/text-session.ts';
import { previewForms, ownedName } from './fixtures/preview-forms.ts';

const font = new Uint8Array(
  await readFile(new URL('../assets/fonts/NotoSans-Regular.ttf', import.meta.url)),
);
const standardFontDataUrl = new URL('../node_modules/pdfjs-dist/standard_fonts/', import.meta.url)
  .pathname;
const encoder = new TextEncoder();
const decoder = new TextDecoder('latin1');

/** Append an anonymous update without shifting any indexed object bytes. */
function append(bytes: Uint8Array, text: string): Uint8Array {
  const suffix = encoder.encode(text);
  const combined = new Uint8Array(bytes.length + suffix.length);
  combined.set(bytes);
  combined.set(suffix, bytes.length);
  return combined;
}
function xrefOffset(bytes: Uint8Array): number {
  return Number(/startxref\s+(\d+)\s+%%EOF\s*$/.exec(decoder.decode(bytes))![1]);
}
function memory(seed: Uint8Array) {
  let bytes = seed.slice();
  let writes = 0;
  const originals: Uint8Array[] = [];
  return {
    store: {
      read: async () => bytes.slice(),
      write: async (value: Uint8Array) => {
        bytes = value.slice();
        writes++;
      },
      backup: async (value: Uint8Array) => {
        originals.push(value.slice());
        return 'original.pdf';
      },
    },
    bytes: () => bytes,
    writes: () => writes,
    originals,
  };
}

/** Legal empty classic sections with earlier table or stream indexes, including a hybrid update. */
async function emptyIndex(
  kind: 'incremental' | 'compressed' | 'hybrid' | 'mixed',
  subsection = '0 0',
) {
  const pdf = await PDFDocument.create();
  const page = pdf.addPage([600, 800]);
  pdf.addPage([600, 800]);
  page.drawText('Anonymous indexed content', { x: 30, y: 740 });
  const field = pdf.getForm().createTextField('Index answer');
  field.setText('Original answer');
  field.addToPage(page, { x: 30, y: 600, width: 180, height: 30 });
  let bytes = await pdf.save({ useObjectStreams: kind === 'compressed' || kind === 'mixed' });
  const previous = xrefOffset(bytes);
  const originalSize = Number(/\/Size\s+(\d+)/.exec(decoder.decode(bytes.subarray(previous)))![1]);
  let pointers = kind === 'compressed' ? `/XRefStm ${previous}` : `/Prev ${previous}`;
  if (kind === 'hybrid') {
    // A real cross-reference stream alongside the original classic table.
    const number = pdf.context.largestObjectNumber + 1;
    const offset = bytes.length + 1;
    const entry = new Uint8Array(7);
    entry[0] = 1;
    new DataView(entry.buffer).setUint32(1, offset);
    bytes = append(
      bytes,
      `\n${number} 0 obj\n<< /Type /XRef /Size ${number + 1} /W [1 4 2] /Index [${number} 1] /Length 7 >>\nstream\n`,
    );
    const combined = new Uint8Array(bytes.length + entry.length);
    combined.set(bytes);
    combined.set(entry, bytes.length);
    bytes = append(combined, '\nendstream\nendobj\n');
    pointers += ` /XRefStm ${offset}`;
  }
  const size = originalSize + (kind === 'hybrid' ? 1 : 0);
  return append(
    bytes,
    `\nxref\n${subsection}\ntrailer\n<< /Size ${size} /Root ${pdf.context.trailerInfo.Root!.toString()} ${pointers} >>\nstartxref\n${bytes.length + 1}\n%%EOF\n`,
  );
}

test('empty classic subsections load earlier incremental and hybrid indexes without writes, then preserve edits on save/reopen', async () => {
  for (const kind of ['incremental', 'compressed', 'hybrid'] as const) {
    for (const subsection of ['0 0', '0 0\n5 0\n0 0']) {
      const seed = await emptyIndex(kind, subsection);
      const file = memory(seed);
      const task = getDocument({ data: seed.slice(), standardFontDataUrl });
      try {
        const independent = await task.promise;
        assert.equal(independent.numPages, 2);
        assert(
          (await (await independent.getPage(1)).getAnnotations()).some(
            (a) => a.fieldName === 'Index answer' && a.fieldValue === 'Original answer',
          ),
        );
      } finally {
        await task.destroy();
      }
      const session = await TextSession.open(file.store, font);
      assert.equal(session.snapshot.pages.length, 2);
      assert.equal(session.snapshot.fields[0]!.value, 'Original answer');
      await session.renderBytes();
      await session.saveWhenIdle();
      assert.equal(file.writes(), 0);
      assert.deepEqual(file.bytes(), seed);
      assert.deepEqual(file.originals, []);
      session.setValue('Index answer', 'Changed answer');
      await session.save();
      const box = session.add(2, [30, 500, 220, 535], 14, true);
      session.setValue(box.name, 'Added answer');
      session.addStroke(
        2,
        'scribble',
        [
          [30, 450],
          [100, 460],
        ],
        2,
        [0, 0, 1],
      );
      await session.save();
      const reopened = await TextSession.open(file.store, font);
      assert.equal(
        reopened.snapshot.fields.find((f) => f.name === 'Index answer')!.value,
        'Changed answer',
      );
      assert.equal(
        reopened.snapshot.fields.find((f) => f.name === box.name)!.value,
        'Added answer',
      );
      assert.equal(reopened.snapshot.strokes.length, 1);
      assert.deepEqual(file.originals[0], seed);
      const saved = getDocument({ data: file.bytes().slice(), standardFontDataUrl });
      try {
        const independent = await saved.promise;
        assert.equal(independent.numPages, 2);
        const first = await independent.getPage(1);
        const second = await independent.getPage(2);
        assert(
          (await first.getAnnotations()).some(
            (a) =>
              a.fieldName === 'Index answer' &&
              a.fieldValue === 'Changed answer' &&
              a.hasAppearance,
          ),
        );
        assert(
          (await first.getTextContent()).items.some(
            (item) => 'str' in item && item.str === 'Anonymous indexed content',
          ),
        );
        const annotations = await second.getAnnotations();
        assert(
          annotations.some(
            (a) => a.fieldName === box.name && a.fieldValue === 'Added answer' && a.hasAppearance,
          ),
        );
        assert(annotations.some((a) => a.subtype === 'Ink' && a.hasAppearance));
      } finally {
        await saved.destroy();
      }
    }
  }
});

test('an empty classic update over a previous stream index retains mixed-index loading', async () => {
  const seed = await emptyIndex('mixed');
  const file = memory(seed);
  const session = await TextSession.open(file.store, font);
  assert.equal(session.snapshot.pages.length, 2);
  assert.equal(session.snapshot.fields[0]!.value, 'Original answer');
  session.setValue('Index answer', 'Mixed-index edit');
  await session.save();
  const task = getDocument({ data: file.bytes().slice(), standardFontDataUrl });
  try {
    const pdf = await task.promise;
    assert.equal(pdf.numPages, 2);
    assert(
      (await (await pdf.getPage(1)).getAnnotations()).some(
        (a) => a.fieldName === 'Index answer' && a.fieldValue === 'Mixed-index edit',
      ),
    );
  } finally {
    await task.destroy();
  }
});

test('empty subsections in a standalone table keep active Preview objects authoritative', async () => {
  const sample = await previewForms();
  const offset = xrefOffset(sample.bytes);
  const section = decoder.decode(sample.bytes.subarray(offset));
  const suffix = encoder.encode(
    section.replace(/^xref\n/, 'xref\n0 0\n').replace('\ntrailer', '\n5 0\ntrailer'),
  );
  const bytes = new Uint8Array(offset + suffix.length);
  bytes.set(sample.bytes.subarray(0, offset));
  bytes.set(suffix, offset);
  const pdf = await loadPdfDocument(bytes);
  assert.equal(pdf.getPageCount(), 2);
  assert.equal(pdf.getForm().getTextField(ownedName).getText(), 'Existing box');
  const file = memory(bytes);
  const session = await TextSession.open(file.store, font);
  assert.equal(session.snapshot.fields.length, 2);
  assert.equal(file.writes(), 0);
  session.setValue(ownedName, 'Updated active box');
  await session.save();
  assert.equal(
    (await loadPdfDocument(file.bytes())).getForm().getTextField(ownedName).getText(),
    'Updated active box',
  );
});

test('allowing empty subsections does not accept malformed counts, truncated entries or unindexed standalone catalogs', async () => {
  for (const subsection of [
    '0 -1',
    '0 1.5',
    '0 invalid',
    '0 9007199254740992',
    '999999 2',
    '0 1000001',
    '0 10000',
    '0 1\ntrailer',
    '0 0\n0 1\n0000000000 65536 f',
  ]) {
    const file = memory(await emptyIndex('incremental', subsection));
    await assert.rejects(TextSession.open(file.store, font), /PDF object index/);
    assert.equal(file.writes(), 0);
    assert.deepEqual(file.originals, []);
  }
  const seed = await emptyIndex('incremental');
  const offset = xrefOffset(seed);
  const section = decoder.decode(seed.subarray(offset));
  const bytes = append(seed.subarray(0, offset), section.replace(/\/Prev \d+/, ''));
  const file = memory(bytes);
  await assert.rejects(TextSession.open(file.store, font), /active PDF catalog/);
  assert.equal(file.writes(), 0);
  assert.deepEqual(file.originals, []);
  const hybrid = await emptyIndex('hybrid');
  const hybridOffset = xrefOffset(hybrid);
  const hybridSection = decoder.decode(hybrid.subarray(hybridOffset));
  for (const size of ['0', '-1', '1.5', '1000001', 'null']) {
    const invalid = memory(
      append(
        hybrid.subarray(0, hybridOffset),
        hybridSection.replace(/\/Size \d+/, '/Size ' + size),
      ),
    );
    await assert.rejects(TextSession.open(invalid.store, font), /object index size/);
    assert.equal(invalid.writes(), 0);
    assert.deepEqual(invalid.originals, []);
  }
});

test('classic index chains reject invalid previous pointers and preserve newest free entries', async () => {
  const seed = await emptyIndex('incremental');
  const offset = xrefOffset(seed);
  const section = decoder.decode(seed.subarray(offset));
  for (const value of [
    '-1',
    '0',
    '1.5',
    'null',
    '(invalid)',
    String(offset),
    String(offset + 1),
    '9007199254740992',
  ]) {
    const file = memory(
      append(seed.subarray(0, offset), section.replace(/\/Prev \d+/, '/Prev ' + value)),
    );
    await assert.rejects(TextSession.open(file.store, font), /previous cross-reference offset/);
    assert.equal(file.writes(), 0);
    assert.deepEqual(file.originals, []);
  }
  const pdf = await loadPdfDocument(seed);
  const root = pdf.context.trailerInfo.Root!;
  const number = Number(root.toString().split(' ')[0]);
  const freed = append(
    seed,
    `\nxref\n${number} 1\n0000000000 00001 f \ntrailer\n<< /Size ${pdf.context.largestObjectNumber + 1} /Root ${root.toString()} /Prev ${offset} >>\nstartxref\n${seed.length + 1}\n%%EOF\n`,
  );
  const file = memory(freed);
  await assert.rejects(TextSession.open(file.store, font), /active PDF catalog/);
  assert.equal(file.writes(), 0);
  assert.deepEqual(file.originals, []);
});

test('a first-page classic table can index later objects and follow a forward Prev link as in linearized layouts', async () => {
  const pdf = await PDFDocument.create();
  const page = pdf.addPage([600, 800]);
  pdf.addPage([600, 800]);
  page.drawText('Forward-index content');
  const field = pdf.getForm().createTextField('Forward answer');
  field.setText('Original');
  field.addToPage(page, { x: 30, y: 600, width: 180, height: 30 });
  const seed = await pdf.save({ useObjectStreams: false });
  const offset = xrefOffset(seed);
  const source = decoder.decode(seed);
  const headerEnd = source.indexOf('1 0 obj');
  const root = pdf.context.trailerInfo.Root!.toString();
  assert(headerEnd > 0);
  const rootNumber = Number(root.split(' ')[0]);
  const rootOffset = source.indexOf(root.replace(' R', ' obj'));
  const size = pdf.context.largestObjectNumber + 1;
  const early = (objectOffset: number, previous: number) =>
    `xref\n${rootNumber} 1\n${String(objectOffset).padStart(10, '0')} 00000 n \ntrailer\n<< /Size ${size} /Root ${root} /Prev ${String(previous).padStart(10, '0')} >>\nstartxref\n+0\n%%EOF\n`;
  const length = encoder.encode(early(0, 0)).length;
  const prefix = encoder.encode(early(rootOffset + length, offset + length));
  const table = source
    .slice(offset)
    .replace(
      /^(\d{10}) (\d{5}) n /gm,
      (_, position: string, generation: string) =>
        `${String(Number(position) + length).padStart(10, '0')} ${generation} n `,
    )
    .replace(`/Root ${root}`, '')
    .replace(/startxref\s+\d+/, 'startxref\n' + headerEnd);
  const suffix = encoder.encode(table);
  const bytes = new Uint8Array(offset + length + suffix.length);
  bytes.set(seed.subarray(0, headerEnd));
  bytes.set(prefix, headerEnd);
  bytes.set(seed.subarray(headerEnd, offset), headerEnd + length);
  bytes.set(suffix, offset + length);
  const stripFooter = (value: Uint8Array) =>
    value.subarray(0, decoder.decode(value).lastIndexOf('startxref'));
  const indexed = await loadPdfDocument(bytes);
  assert.equal(indexed.getPageCount(), 2);
  const file = memory(stripFooter(bytes));
  const session = await TextSession.open(file.store, font);
  assert.equal(session.snapshot.pages.length, 2);
  assert.equal(session.snapshot.fields[0]!.value, 'Original');
  assert.equal(file.writes(), 0);
  const original = getDocument({ data: bytes.slice(), standardFontDataUrl });
  try {
    assert.equal((await original.promise).numPages, 2);
  } finally {
    await original.destroy();
  }
  session.setValue('Forward answer', 'Saved forward-index answer');
  await session.save();
  const saved = getDocument({ data: file.bytes().slice(), standardFontDataUrl });
  try {
    const doc = await saved.promise;
    assert.equal(doc.numPages, 2);
    assert(
      (await (await doc.getPage(1)).getAnnotations()).some(
        (a) =>
          a.fieldName === 'Forward answer' &&
          a.fieldValue === 'Saved forward-index answer' &&
          a.hasAppearance,
      ),
    );
  } finally {
    await saved.destroy();
  }
  const main = decoder.decode(bytes.subarray(offset + length));
  const cyclic = append(
    bytes.subarray(0, offset + length),
    main.replace('trailer\n<<', 'trailer\n<< /Prev ' + headerEnd),
  );
  const invalid = memory(cyclic);
  await assert.rejects(TextSession.open(invalid.store, font), /previous cross-reference offset/);
  assert.equal(invalid.writes(), 0);
  assert.deepEqual(invalid.originals, []);
  const footerlessCycle = memory(stripFooter(cyclic));
  await assert.rejects(TextSession.open(footerlessCycle.store, font), /cross-reference offset/);
  assert.equal(footerlessCycle.writes(), 0);
});

test('zero-offset placeholders allow safe edits without resurrecting retired objects, and fail when reachable', async () => {
  const pdf = await PDFDocument.create();
  const page = pdf.addPage([600, 800]);
  const contents = pdf.context.register(pdf.context.flateStream(''));
  page.node.addContentStream(contents);
  page.drawText('Anonymous page content', { x: 30, y: 740 });
  const field = pdf.getForm().createTextField('Index answer');
  field.setText('Original answer');
  field.addToPage(page, { x: 30, y: 600, width: 180, height: 30 });
  const retired = pdf.context.register(pdf.context.obj({ Retired: true }));
  const unused = pdf.context.nextRef();
  pdf.context.register(pdf.context.obj({ DeadRef: unused }));
  const original = await pdf.save({ useObjectStreams: false });
  const rootRef = pdf.context.trailerInfo.Root!.toString();
  const rootNumber = Number(rootRef.split(' ')[0]);
  const updateIndex = (
    numbers: number[],
    options?: { generation?: number; includeZeroActive?: boolean },
  ) => {
    const generation = String(options?.generation ?? 1).padStart(5, '0');
    const zeroEntry = options?.includeZeroActive ? '0 1\n0000000000 00000 n \n' : '';
    const entries = numbers.map((number) => `${number} 1\n0000000000 ${generation} n \n`).join('');
    return append(
      original,
      `\nxref\n${zeroEntry}${entries}trailer\n<< /Size ${pdf.context.largestObjectNumber + 1} /Root ${rootRef} /Prev ${xrefOffset(original)} >>\nstartxref\n${original.length + 1}\n%%EOF\n`,
    );
  };

  const seed = updateIndex([retired.objectNumber, unused.objectNumber], {
    includeZeroActive: true,
  });
  const file = memory(seed);
  const session = await TextSession.open(file.store, font);
  assert.equal(session.snapshot.fields[0]!.value, 'Original answer');
  await session.saveWhenIdle();
  assert.equal(file.writes(), 0);
  assert.deepEqual(file.bytes(), seed);
  session.setValue('Index answer', 'Changed answer');
  await session.save();
  assert.deepEqual(file.originals[0], seed);
  const reopened = await TextSession.open(file.store, font);
  assert.equal(reopened.snapshot.fields[0]!.value, 'Changed answer');
  assert.equal((await loadPdfDocument(file.bytes())).context.lookup(retired), undefined);
  const task = getDocument({ data: file.bytes().slice(), standardFontDataUrl });
  try {
    const first = await (await task.promise).getPage(1);
    assert(
      (await first.getTextContent()).items.some(
        (item) => 'str' in item && item.str === 'Anonymous page content',
      ),
    );
    assert(
      (await first.getAnnotations()).some(
        (item) =>
          item.fieldName === 'Index answer' &&
          item.fieldValue === 'Changed answer' &&
          item.hasAppearance,
      ),
    );
  } finally {
    await task.destroy();
  }

  for (const reachableNumber of [contents.objectNumber, rootNumber]) {
    const invalid = memory(updateIndex([reachableNumber]));
    await assert.rejects(
      TextSession.open(invalid.store, font),
      /missing object that is still in use/,
    );
    assert.equal(invalid.writes(), 0);
    assert.deepEqual(invalid.originals, []);
  }
});

test('classic tables tolerate PDF whitespace, comments, empty objects, preamble offsets and unreferenced stale entries without weakening reachable checks', async () => {
  const pdf = await PDFDocument.create();
  const page = pdf.addPage([600, 800]);
  const contents = pdf.context.register(pdf.context.flateStream(''));
  page.node.addContentStream(contents);
  page.drawText('Tolerant content', { x: 30, y: 740 });
  const field = pdf.getForm().createTextField('Tolerant field');
  field.setText('Initial');
  field.addToPage(page, { x: 30, y: 600, width: 180, height: 30 });
  const emptyRef = pdf.context.register(pdf.context.obj({ Placeholder: true }));
  const staleRef = pdf.context.register(pdf.context.obj({ Stale: true }));
  const infoRef = pdf.context.register(pdf.context.obj({ CustomEmpty: emptyRef }));
  pdf.context.trailerInfo.Info = infoRef;
  const base = await pdf.save({ useObjectStreams: false });
  const rootRef = pdf.context.trailerInfo.Root!.toString();
  const baseOffset = xrefOffset(base);
  const size = pdf.context.largestObjectNumber + 1;

  // Verify %PDF- preamble offset resolution on an otherwise unmodified relative-offset PDF.
  const preambled = (() => {
    const prefix = encoder.encode('%PREAMBLE-01\n');
    const combined = new Uint8Array(prefix.length + base.length);
    combined.set(prefix);
    combined.set(base, prefix.length);
    return combined;
  })();
  const preambleFile = memory(preambled);
  const preambleSession = await TextSession.open(preambleFile.store, font);
  assert.equal(preambleSession.snapshot.fields[0]!.value, 'Initial');
  assert.equal(preambleFile.writes(), 0);
  preambleSession.setValue('Tolerant field', 'Saved preamble');
  await preambleSession.save();
  assert.equal(
    (await TextSession.open(preambleFile.store, font)).snapshot.fields[0]!.value,
    'Saved preamble',
  );

  // Build an incremental update with leading comments/whitespace, inline header comments,
  // an empty reachable indirect object, a dead mismatched offset, and `trailer<<`.
  let seed = append(base, '\n');
  const staleOffset = seed.length;
  seed = append(seed, '%stale-payload\n9999 0 obj\n<< /Bad true >>\nendobj\n');
  const emptyOffset = seed.length;
  seed = append(
    seed,
    `\r\n%leading-obj-comment\n${emptyRef.objectNumber}%num\n0%gen\nobj%body\n\nendobj\n`,
  );
  const firstXrefStart = seed.length;
  const firstSection =
    `\r\n%leading-xref-comment\nxref\n` +
    `${emptyRef.objectNumber} 1\n${String(emptyOffset).padStart(10, '0')} 00000 n \n` +
    `${staleRef.objectNumber} 1\n${String(staleOffset).padStart(10, '0')} 00000 n \n` +
    `trailer<< /Size ${size} /Root ${rootRef} /Info ${infoRef.toString()} /Prev ${baseOffset} >>\n`;
  seed = append(seed, firstSection);
  const secondXrefStart = seed.length;
  seed = append(
    seed,
    `xref\n0 0\ntrailer<< /Size ${size} /Root ${rootRef} /Prev ${firstXrefStart} >>\nstartxref\n${secondXrefStart}\n%%EOF\n`,
  );

  const file = memory(seed);
  const session = await TextSession.open(file.store, font);
  assert.equal(session.snapshot.fields[0]!.value, 'Initial');
  await session.saveWhenIdle();
  assert.equal(file.writes(), 0);
  assert.deepEqual(file.bytes(), seed);
  session.setValue('Tolerant field', 'Saved tolerant');
  await session.save();
  assert.deepEqual(file.originals[0], seed);
  const reopened = await TextSession.open(file.store, font);
  assert.equal(reopened.snapshot.fields[0]!.value, 'Saved tolerant');
  const task = getDocument({ data: file.bytes().slice(), standardFontDataUrl });
  try {
    const first = await (await task.promise).getPage(1);
    assert(
      (await first.getTextContent()).items.some(
        (item) => 'str' in item && item.str === 'Tolerant content',
      ),
    );
    assert(
      (await first.getAnnotations()).some(
        (item) =>
          item.fieldName === 'Tolerant field' &&
          item.fieldValue === 'Saved tolerant' &&
          item.hasAppearance,
      ),
    );
  } finally {
    await task.destroy();
  }

  // A mismatched non-zero offset for a reachable object still rejects cleanly.
  const broken = memory(
    append(
      seed,
      `\nxref\n${contents.objectNumber} 1\n${String(staleOffset).padStart(10, '0')} 00000 n \ntrailer\n<< /Size ${size} /Root ${rootRef} /Prev ${secondXrefStart} >>\nstartxref\n${seed.length + 1}\n%%EOF\n`,
    ),
  );
  await assert.rejects(TextSession.open(broken.store, font), /object index does not match/);
  assert.equal(broken.writes(), 0);
  assert.deepEqual(broken.originals, []);

  // A whitespace-shifted Prev cycle (pointing to the leading newline before an already visited xref) rejects.
  const tailOffset = seed.length;
  const cyclic = append(
    seed,
    `\nxref\n0 0\ntrailer\n<< /Size ${size} /Root ${rootRef} /Prev ${tailOffset} >>\nstartxref\n${tailOffset + 1}\n%%EOF\n`,
  );
  const cyclicFile = memory(cyclic);
  await assert.rejects(TextSession.open(cyclicFile.store, font), /previous cross-reference offset/);
  assert.equal(cyclicFile.writes(), 0);
  assert.deepEqual(cyclicFile.originals, []);

  // A relative-offset preamble where `rawOffset` falls inside `header.offset` bytes of
  // whitespace/comments before `xref` still resolves to `baseOffset = header.offset`.
  const preambleComment = '%pad-before-xref!\n';
  const bodyPrefix = base.subarray(0, baseOffset);
  const tailSection = base.subarray(baseOffset);
  const paddedRelativeBase = new Uint8Array(
    preambleComment.length + bodyPrefix.length + preambleComment.length + tailSection.length,
  );
  let cursor = 0;
  paddedRelativeBase.set(encoder.encode(preambleComment), cursor);
  cursor += preambleComment.length;
  paddedRelativeBase.set(bodyPrefix, cursor);
  cursor += bodyPrefix.length;
  const adjustedXrefRel = bodyPrefix.length + preambleComment.length;
  const patchedTail = decoder
    .decode(tailSection)
    .replace(/startxref\s+\d+/, `startxref\n${adjustedXrefRel}`);
  paddedRelativeBase.set(encoder.encode(preambleComment), cursor);
  cursor += preambleComment.length;
  paddedRelativeBase.set(encoder.encode(patchedTail), cursor);
  const paddedFile = memory(paddedRelativeBase);
  const paddedSession = await TextSession.open(paddedFile.store, font);
  assert.equal(paddedSession.snapshot.fields[0]!.value, 'Initial');
  paddedSession.setValue('Tolerant field', 'Saved padded preamble');
  await paddedSession.save();
  assert.equal(
    (await TextSession.open(paddedFile.store, font)).snapshot.fields[0]!.value,
    'Saved padded preamble',
  );

  // A valid absolute-offset preamble PDF where `rawOffset + header.offset` lands on the `xref`
  // suffix of `startxref` still loads unambiguously with `baseOffset = 0`.
  const sxPos = decoder.decode(base).lastIndexOf('startxref');
  const absShift = sxPos + 5 - baseOffset;
  if (absShift > 0 && absShift < 900) {
    const absTable = decoder
      .decode(base.subarray(baseOffset))
      .replace(
        /^(\d{10}) (\d{5}) n /gm,
        (_, pos: string, gen: string) =>
          `${String(Number(pos) + absShift).padStart(10, '0')} ${gen} n `,
      )
      .replace(/startxref\s+\d+/, `startxref\n${baseOffset + absShift}`);
    const absBytes = new Uint8Array(absShift + baseOffset + encoder.encode(absTable).length);
    absBytes.set(new Uint8Array(absShift).fill(32), 0);
    absBytes.set(base.subarray(0, baseOffset), absShift);
    absBytes.set(encoder.encode(absTable), absShift + baseOffset);
    const absFile = memory(absBytes);
    const absSession = await TextSession.open(absFile.store, font);
    assert.equal(absSession.snapshot.fields[0]!.value, 'Initial');
    assert.equal(absFile.writes(), 0);
  }

  // An ambiguous preamble where both `baseOffset = 0` (300-pt page) and `baseOffset = header.offset`
  // (900-pt page) reach valid objects from the same table must reject cleanly.
  const ambigShift = 500;
  let ambigText = ' '.repeat(ambigShift) + '%PDF-1.4\n';
  const buildObjects = (pageWidth: number) => [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    `3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pageWidth} 400] /Contents 4 0 R >>\nendobj\n`,
    '4 0 obj\n<< /Length 0 >>\nstream\n\nendstream\nendobj\n',
  ];
  const absObjects = buildObjects(300);
  const absOffsets: number[] = [];
  for (const obj of absObjects) {
    absOffsets.push(ambigText.length);
    ambigText += obj;
  }
  const gap = ambigShift - (ambigText.length - absOffsets[0]!);
  assert(gap >= 0);
  ambigText += ' '.repeat(gap);
  const relObjects = buildObjects(900);
  for (let i = 0; i < relObjects.length; i++) {
    assert.equal(ambigText.length, absOffsets[i]! + ambigShift);
    ambigText += relObjects[i]!;
  }
  ambigText += ' '.repeat(ambigShift);
  const ambigXref = ambigText.length;
  const rows = absOffsets
    .map((offset) => `${String(offset).padStart(10, '0')} 00000 n `)
    .join('\n');
  ambigText +=
    `xref\n0 5\n0000000000 65535 f \n${rows}\n` +
    `trailer\n<< /Size 5 /Root 1 0 R >>\nstartxref\n${ambigXref - ambigShift}\n%%EOF\n`;
  const ambiguousFile = memory(encoder.encode(ambigText));
  await assert.rejects(TextSession.open(ambiguousFile.store, font), /cross-reference offset/);
  assert.equal(ambiguousFile.writes(), 0);
  assert.deepEqual(ambiguousFile.originals, []);

  // Hybrid ambiguous preamble with `/XRefStm` resolving cleanly at both bases must also reject.
  const makeXrefStreamObj = (num: number, streamPos: number) => {
    const entry = [1, (streamPos >> 8) & 0xff, streamPos & 0xff, 0, 0];
    return {
      head: `${num} 0 obj\n<< /Type /XRef /Size ${num + 1} /W [1 2 2] /Index [${num} 1] /Length 5 >>\nstream\n`,
      entry,
      foot: '\nendstream\nendobj\n',
    };
  };
  let hybridText = ' '.repeat(ambigShift) + '%PDF-1.4\n';
  const hybridAbsObjs = buildObjects(300);
  const hybridAbsOffs: number[] = [];
  for (const obj of hybridAbsObjs) {
    hybridAbsOffs.push(hybridText.length);
    hybridText += obj;
  }
  const absStmPos = hybridText.length;
  const stm1 = makeXrefStreamObj(5, absStmPos);
  const absStmLen = stm1.head.length + stm1.entry.length + stm1.foot.length;
  const hybridGap = ambigShift - (hybridText.length + absStmLen - hybridAbsOffs[0]!);
  assert(hybridGap >= 0);
  const hybridParts: Uint8Array[] = [
    encoder.encode(hybridText),
    encoder.encode(stm1.head),
    Uint8Array.from(stm1.entry),
    encoder.encode(stm1.foot),
    encoder.encode(' '.repeat(hybridGap)),
  ];
  const relStartLen = hybridParts.reduce((sum, part) => sum + part.length, 0);
  const hybridRelObjs = buildObjects(900);
  let relCursor = relStartLen;
  for (let i = 0; i < hybridRelObjs.length; i++) {
    assert.equal(relCursor, hybridAbsOffs[i]! + ambigShift);
    const encoded = encoder.encode(hybridRelObjs[i]!);
    hybridParts.push(encoded);
    relCursor += encoded.length;
  }
  const relStmPos = relCursor;
  assert.equal(relStmPos, absStmPos + ambigShift);
  const stm2 = makeXrefStreamObj(5, relStmPos);
  hybridParts.push(
    encoder.encode(stm2.head),
    Uint8Array.from(stm2.entry),
    encoder.encode(stm2.foot),
  );
  hybridParts.push(encoder.encode(' '.repeat(ambigShift)));
  const hybridXrefPos = hybridParts.reduce((sum, part) => sum + part.length, 0);
  const hybridRows = hybridAbsOffs
    .map((offset) => `${String(offset).padStart(10, '0')} 00000 n `)
    .join('\n');
  hybridParts.push(
    encoder.encode(
      `xref\n0 5\n0000000000 65535 f \n${hybridRows}\n` +
        `trailer\n<< /Size 6 /Root 1 0 R /XRefStm ${absStmPos} >>\nstartxref\n${hybridXrefPos - ambigShift}\n%%EOF\n`,
    ),
  );
  const hybridAmbigBytes = new Uint8Array(hybridParts.reduce((sum, part) => sum + part.length, 0));
  let hPos = 0;
  for (const part of hybridParts) {
    hybridAmbigBytes.set(part, hPos);
    hPos += part.length;
  }
  const hybridAmbigFile = memory(hybridAmbigBytes);
  await assert.rejects(TextSession.open(hybridAmbigFile.store, font), /cross-reference offset/);
  assert.equal(hybridAmbigFile.writes(), 0);
  assert.deepEqual(hybridAmbigFile.originals, []);

  // Leading name delimiters (`/`) and comment prefixes (`%`) before `xref` or `N G obj` reject.
  for (const [marker, expected] of [
    ['/xref', /cross-reference offset/],
    ['% xref', /cross-reference offset/],
  ] as const) {
    const markerBytes = append(base, `\n${marker}\nstartxref\n${base.length + 2}\n%%EOF\n`);
    await assert.rejects(loadPdfDocument(markerBytes), expected);
  }
  const delimObjOffset = base.length + 2;
  const slashObj = append(
    base,
    `\n/${contents.objectNumber} 0 obj\n<< /Length 0 >>\nstream\n\nendstream\nendobj\n` +
      `xref\n${contents.objectNumber} 1\n${String(delimObjOffset).padStart(10, '0')} 00000 n \n` +
      `trailer\n<< /Size ${size} /Root ${rootRef} /Prev ${baseOffset} >>\nstartxref\n${
        base.length +
        `\n/${contents.objectNumber} 0 obj\n<< /Length 0 >>\nstream\n\nendstream\nendobj\n`.length
      }\n%%EOF\n`,
  );
  await assert.rejects(loadPdfDocument(slashObj), /object index does not match/);
  const commentObj = append(
    base,
    `\n% ${contents.objectNumber} 0 obj\n<< /Length 0 >>\nstream\n\nendstream\nendobj\n` +
      `xref\n${contents.objectNumber} 1\n${String(delimObjOffset + 1).padStart(10, '0')} 00000 n \n` +
      `trailer\n<< /Size ${size} /Root ${rootRef} /Prev ${baseOffset} >>\nstartxref\n${
        base.length +
        `\n% ${contents.objectNumber} 0 obj\n<< /Length 0 >>\nstream\n\nendstream\nendobj\n`.length
      }\n%%EOF\n`,
  );
  await assert.rejects(loadPdfDocument(commentObj), /object index does not match/);

  // A malformed footer containing a non-PDF whitespace byte (`0xA0`) or trailing text after
  // `%%EOF` rejects instead of falling back to repair loading, while missing `%%EOF` repairs.
  const baseFooterPos = decoder.decode(base).lastIndexOf('startxref');
  const nbspPrefix = encoder.encode('startxref\n1\n');
  const nbspSuffix = encoder.encode('%%EOF\ntrailing\n');
  const nbspFooter = new Uint8Array(baseFooterPos + nbspPrefix.length + 1 + nbspSuffix.length);
  nbspFooter.set(base.subarray(0, baseFooterPos), 0);
  nbspFooter.set(nbspPrefix, baseFooterPos);
  nbspFooter[baseFooterPos + nbspPrefix.length] = 0xa0;
  nbspFooter.set(nbspSuffix, baseFooterPos + nbspPrefix.length + 1);
  const nbspFile = memory(nbspFooter);
  await assert.rejects(TextSession.open(nbspFile.store, font), /cross-reference offset/);
  assert.equal(nbspFile.writes(), 0);
  assert.deepEqual(nbspFile.originals, []);

  const validTrailingGarbage = append(base, 'trailing-non-whitespace\n');
  const trailingFile = memory(validTrailingGarbage);
  await assert.rejects(TextSession.open(trailingFile.store, font), /cross-reference offset/);
  assert.equal(trailingFile.writes(), 0);

  const strippedEof = append(base.subarray(0, baseFooterPos), 'startxref\n1\n');
  const repairSession = await TextSession.open(memory(strippedEof).store, font);
  assert.equal(repairSession.snapshot.fields[0]!.value, 'Initial');

  // Trailing text containing `startxref` after `%%EOF` must reject rather than trigger repair.
  const trailingStartxrefComment = append(base, '\n% trailing startxref text\n');
  await assert.rejects(
    TextSession.open(memory(trailingStartxrefComment).store, font),
    /cross-reference offset/,
  );

  // Commented-out `xref` or `N G obj` preceded by >4,096 spaces on the same `%` line still rejects.
  const longCommentXref = `%${' '.repeat(4100)}xref\n`;
  await assert.rejects(
    loadPdfDocument(append(base, `\n${longCommentXref}startxref\n${base.length + 4102}\n%%EOF\n`)),
    /cross-reference offset/,
  );
  const longCommentObj = `%${' '.repeat(4100)}${contents.objectNumber} 0 obj\n<< /Length 0 >>\nstream\n\nendstream\nendobj\n`;
  const longCommentObjTableOffset = base.length + 1 + longCommentObj.length;
  await assert.rejects(
    loadPdfDocument(
      append(
        base,
        `\n${longCommentObj}xref\n${contents.objectNumber} 1\n${String(base.length + 4102).padStart(10, '0')} 00000 n \ntrailer\n<< /Size ${size} /Root ${rootRef} /Prev ${baseOffset} >>\nstartxref\n${longCommentObjTableOffset}\n%%EOF\n`,
      ),
    ),
    /object index does not match/,
  );

  // A valid %PDF--relative hybrid preamble PDF where whitespace lets both `0` and `header.offset`
  // reach the same table and `/XRefStm`, while only `header.offset` resolves classic entries, opens cleanly.
  const hybridPrefix = `%${' '.repeat(12)}header\n`;
  const hPadLen = hybridPrefix.length;
  const hPad = encoder.encode(' '.repeat(hPadLen));
  const hBody = base.subarray(0, baseOffset);
  const hStmNum = size;
  const hStmRelOff = hBody.length + hPadLen;
  const hStmEntry = new Uint8Array(7);
  hStmEntry[0] = 1;
  new DataView(hStmEntry.buffer).setUint32(1, hStmRelOff);
  const hStmHead = encoder.encode(
    `${hStmNum} 0 obj\n<< /Type /XRef /Size ${hStmNum + 1} /W [1 4 2] /Index [${hStmNum} 1] /Length 7 >>\nstream\n`,
  );
  const hStmFoot = encoder.encode('\nendstream\nendobj\n');
  const hXrefRelOff =
    hBody.length + hPadLen + hStmHead.length + hStmEntry.length + hStmFoot.length + hPadLen;
  const hBaseTable = decoder
    .decode(base.subarray(baseOffset))
    .replace(/\/Size\s+\d+/, `/Size ${hStmNum + 1}`)
    .replace(/trailer\s*<</, `trailer\n<< /XRefStm ${hStmRelOff} `)
    .replace(/startxref\s+\d+/, `startxref\n${hXrefRelOff}`);
  const hParts = [
    encoder.encode(hybridPrefix),
    hBody,
    hPad,
    hStmHead,
    hStmEntry,
    hStmFoot,
    hPad,
    encoder.encode(hBaseTable),
  ];
  const validRelHybrid = new Uint8Array(hParts.reduce((s, p) => s + p.length, 0));
  let hRelCursor = 0;
  for (const part of hParts) {
    validRelHybrid.set(part, hRelCursor);
    hRelCursor += part.length;
  }
  const validRelHybridFile = memory(validRelHybrid);
  const validRelHybridSession = await TextSession.open(validRelHybridFile.store, font);
  assert.equal(validRelHybridSession.snapshot.pages.length, 1);
  assert.equal(validRelHybridSession.snapshot.fields[0]!.value, 'Initial');
  assert.equal(validRelHybridFile.writes(), 0);
  validRelHybridSession.setValue('Tolerant field', 'Saved hybrid preamble');
  await validRelHybridSession.save();
  assert.equal(
    (await TextSession.open(validRelHybridFile.store, font)).snapshot.fields[0]!.value,
    'Saved hybrid preamble',
  );

  // An incremental header-relative hybrid PDF where an obsolete 300-pt page appears physically
  // later while the declared hybrid index selects a 900-pt page keeps the 900-pt page.
  const incPrefix = '%rel-hybrid\n';
  let incText = '%PDF-1.4\n';
  const incOffsets: number[] = [];
  for (const obj of [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 900 400] /Contents 4 0 R >>\nendobj\n',
    '4 0 obj\n<< /Length 0 >>\nstream\n\nendstream\nendobj\n',
  ]) {
    incOffsets.push(incText.length);
    incText += obj;
  }
  // Physically later obsolete 300-pt copy of object 3 (not indexed by the active hybrid table).
  incText +=
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 400] /Contents 4 0 R >>\nendobj\n';
  const incStmPos = incText.length;
  const incStmEntry = [1, (incStmPos >> 8) & 0xff, incStmPos & 0xff, 0, 0];
  const incStm = makeXrefStreamObj(5, incStmPos);
  const incStmLen = incStm.head.length + incStmEntry.length + incStm.foot.length;
  const incXrefPos = incStmPos + incStmLen;
  const incRows = incOffsets
    .map((offset) => `${String(offset).padStart(10, '0')} 00000 n `)
    .join('\n');
  const incTail =
    `xref\n0 5\n0000000000 65535 f \n${incRows}\n` +
    `trailer\n<< /Size 6 /Root 1 0 R /XRefStm ${incStmPos} >>\nstartxref\n${incXrefPos}\n%%EOF\n`;
  const incHybridBytes = new Uint8Array(
    incPrefix.length + incText.length + incStmLen + incTail.length,
  );
  let incPos = 0;
  for (const part of [
    encoder.encode(incPrefix),
    encoder.encode(incText),
    encoder.encode(incStm.head),
    Uint8Array.from(incStmEntry),
    encoder.encode(incStm.foot),
    encoder.encode(incTail),
  ]) {
    incHybridBytes.set(part, incPos);
    incPos += part.length;
  }
  const incSession = await TextSession.open(memory(incHybridBytes).store, font);
  assert.equal(incSession.snapshot.pages[0]![2], 900);
  const incTask = getDocument({ data: incHybridBytes.slice(), standardFontDataUrl });
  try {
    const page1 = await (await incTask.promise).getPage(1);
    assert.equal(page1.getViewport({ scale: 1 }).width, 900);
  } finally {
    await incTask.destroy();
  }

  // A valid reachable page object preceded by 4,097 spaces on the same line (not a `%` comment)
  // loads, edits, saves, and passes PDF.js verification cleanly.
  const spacePageObj = `${' '.repeat(4097)}${contents.objectNumber} 0 obj\n<< /Length 0 >>\nstream\n\nendstream\nendobj\n`;
  const spaceObjOffset = base.length + 1 + 4097;
  const spaceXrefOffset = base.length + 1 + spacePageObj.length;
  const spacedValid = append(
    base,
    `\n${spacePageObj}xref\n${contents.objectNumber} 1\n${String(spaceObjOffset).padStart(10, '0')} 00000 n \ntrailer\n<< /Size ${size} /Root ${rootRef} /Prev ${baseOffset} >>\nstartxref\n${spaceXrefOffset}\n%%EOF\n`,
  );
  const spacedFile = memory(spacedValid);
  const spacedSession = await TextSession.open(spacedFile.store, font);
  assert.equal(spacedSession.snapshot.fields[0]!.value, 'Initial');
  spacedSession.setValue('Tolerant field', 'Saved indented object');
  await spacedSession.save();
  assert.equal(
    (await TextSession.open(spacedFile.store, font)).snapshot.fields[0]!.value,
    'Saved indented object',
  );

  // Commented `startxref` with a second `%%EOF` and long trailing comments (>2,048 bytes)
  // pushing a real footer out of the tail scan both reject instead of repairing.
  await assert.rejects(
    loadPdfDocument(append(base, `\n% startxref\n${baseOffset}\n%%EOF\n`)),
    /cross-reference offset/,
  );
  await assert.rejects(
    loadPdfDocument(append(base, `\n% ${'x'.repeat(2500)}\n`)),
    /cross-reference offset/,
  );

  // Long trailing comment (>2,048 bytes) followed by an extra bare `%%EOF` still rejects.
  await assert.rejects(
    loadPdfDocument(append(base, `\n% ${'x'.repeat(2500)}\n%%EOF\n`)),
    /cross-reference offset/,
  );

  const packXrefRow = (type: number, field1: number, field2: number): number[] => [
    type,
    (field1 >> 24) & 0xff,
    (field1 >> 16) & 0xff,
    (field1 >> 8) & 0xff,
    field1 & 0xff,
    (field2 >> 8) & 0xff,
    field2 & 0xff,
  ];
  const buildByteDoc = (parts: (string | Uint8Array)[]): Uint8Array => {
    const encoded = parts.map((p) => (typeof p === 'string' ? encoder.encode(p) : p));
    const total = encoded.reduce((sum, p) => sum + p.length, 0);
    const out = new Uint8Array(total);
    let pos = 0;
    for (const part of encoded) {
      out.set(part, pos);
      pos += part.length;
    }
    return out;
  };
  const xrefRow = (offset: number, generation = 0, state: 'n' | 'f' = 'n'): string =>
    `${String(offset).padStart(10, '0')} ${String(generation).padStart(5, '0')} ${state} `;

  // Mixed chain where an older classic `/Prev` section omits `/Size` must keep the active `/XRef` index.
  {
    const hdr = '%PDF-1.7\n';
    const o1 = '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n';
    const o2 = '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n';
    const o3Old = '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 900 900] >>\nendobj\n';
    const o1Off = hdr.length;
    const o2Off = o1Off + o1.length;
    const o3OldOff = o2Off + o2.length;
    const oldXrefOff = o3OldOff + o3Old.length;
    const oldSection =
      `xref\n0 4\n${xrefRow(0, 65535, 'f')}\n${xrefRow(o1Off)}\n${xrefRow(o2Off)}\n${xrefRow(o3OldOff)}\n` +
      'trailer\n<< /Root 1 0 R >>\n';
    const o3NewOff = oldXrefOff + oldSection.length;
    const o3New = '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 300] >>\nendobj\n';
    const o4Off = o3NewOff + o3New.length;
    const stmData = new Uint8Array([...packXrefRow(1, o3NewOff, 0), ...packXrefRow(1, o4Off, 0)]);
    const o4Head =
      `4 0 obj\n<< /Type /XRef /Size 5 /Root 1 0 R /Prev ${oldXrefOff} ` +
      `/W [1 4 2] /Index [3 2] /Length ${stmData.length} >>\nstream\n`;
    const o4Foot = `\nendstream\nendobj\nstartxref\n${o4Off}\n%%EOF\n`;
    const mixedBytes = buildByteDoc([
      hdr,
      o1,
      o2,
      o3Old,
      oldSection,
      o3New,
      o4Head,
      stmData,
      o4Foot,
    ]);
    const loadedMixed = await loadPdfDocument(mixedBytes);
    assert.equal(loadedMixed.getPage(0).getWidth(), 300);
    const pdfjsMixed = await getDocument({ data: mixedBytes, standardFontDataUrl }).promise;
    const pdfjsPage = await pdfjsMixed.getPage(1);
    assert.equal(pdfjsPage.view[2], 300);
    await pdfjsMixed.destroy();
  }

  // Hybrid precedence: an `f` entry in the current classic table must not be resurrected by `/XRefStm`.
  {
    const hdr = '%PDF-1.7\n';
    const o1 = '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n';
    const o2 = '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n';
    const o3 = '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] >>\nendobj\n';
    const o4 = '4 0 obj\n<< /Note (previous) >>\nendobj\n';
    const o1Off = hdr.length;
    const o2Off = o1Off + o1.length;
    const o3Off = o2Off + o2.length;
    const o4Off = o3Off + o3.length;
    const oldXrefOff = o4Off + o4.length;
    const oldXref =
      `xref\n0 5\n${xrefRow(0, 65535, 'f')}\n${xrefRow(o1Off)}\n${xrefRow(o2Off)}\n${xrefRow(o3Off)}\n${xrefRow(o4Off)}\n` +
      `trailer\n<< /Size 5 /Root 1 0 R >>\n`;
    const objStmBody = '4 0 << /Note (resurrected) >>';
    const o5Off = oldXrefOff + oldXref.length;
    const o5 = `5 0 obj\n<< /Type /ObjStm /N 1 /First 4 /Length ${objStmBody.length} >>\nstream\n${objStmBody}\nendstream\nendobj\n`;
    const o6Off = o5Off + o5.length;
    const stmData = new Uint8Array([
      ...packXrefRow(2, 5, 0),
      ...packXrefRow(1, o5Off, 0),
      ...packXrefRow(1, o6Off, 0),
    ]);
    const o6Head = `6 0 obj\n<< /Type /XRef /Size 7 /W [1 4 2] /Index [4 3] /Length ${stmData.length} >>\nstream\n`;
    const o6Foot = '\nendstream\nendobj\n';
    const curXrefOff = o6Off + o6Head.length + stmData.length + o6Foot.length;
    const curXref =
      `xref\n4 1\n${xrefRow(0, 1, 'f')}\n` +
      `trailer\n<< /Size 7 /Root 1 0 R /Prev ${oldXrefOff} /XRefStm ${o6Off} >>\nstartxref\n${curXrefOff}\n%%EOF\n`;
    const hybridFreedBytes = buildByteDoc([
      hdr,
      o1,
      o2,
      o3,
      o4,
      oldXref,
      o5,
      o6Head,
      stmData,
      o6Foot,
      curXref,
    ]);
    const hybridFreedDoc = await loadPdfDocument(hybridFreedBytes);
    assert.equal(
      [...hybridFreedDoc.context.enumerateIndirectObjects()].some(
        ([ref]) => ref.objectNumber === 4,
      ),
      false,
    );
  }

  // Type-2 compressed `/XRef` row pointing to the wrong slot index inside `/ObjStm` must reject.
  {
    const hdr = '%PDF-1.7\n';
    const o1 = '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n';
    const o2 = '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n';
    const o3Body = '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 500] >>';
    const o5Body = '<< /Note (other) >>';
    const stmHdr = `3 0 5 ${o3Body.length} `;
    const stmPayload = `${stmHdr}${o3Body}${o5Body}`;
    const o1Off = hdr.length;
    const o2Off = o1Off + o1.length;
    const o4Off = o2Off + o2.length;
    const o4 = `4 0 obj\n<< /Type /ObjStm /N 2 /First ${stmHdr.length} /Length ${stmPayload.length} >>\nstream\n${stmPayload}\nendstream\nendobj\n`;
    const o6Off = o4Off + o4.length;
    const stmData = new Uint8Array([
      ...packXrefRow(0, 0, 65535),
      ...packXrefRow(1, o1Off, 0),
      ...packXrefRow(1, o2Off, 0),
      ...packXrefRow(2, 4, 1),
      ...packXrefRow(1, o4Off, 0),
      ...packXrefRow(2, 4, 0),
      ...packXrefRow(1, o6Off, 0),
    ]);
    const o6Head = `6 0 obj\n<< /Type /XRef /Size 7 /Root 1 0 R /W [1 4 2] /Index [0 7] /Length ${stmData.length} >>\nstream\n`;
    const o6Foot = `\nendstream\nendobj\nstartxref\n${o6Off}\n%%EOF\n`;
    const wrongSlotBytes = buildByteDoc([hdr, o1, o2, o4, o6Head, stmData, o6Foot]);
    await assert.rejects(loadPdfDocument(wrongSlotBytes), /object index does not match/);
  }

  // Compressed `/XRef` stream with `/FlateDecode` + `/DecodeParms << /Predictor 12 /Columns 7 >>` loads, saves, and verifies with PDF.js.
  {
    const hdr = '%PDF-1.7\n';
    const o1 = '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n';
    const o2 = '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n';
    const o3 =
      '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R >>\nendobj\n';
    const o4 = '4 0 obj\n<< /Length 0 >>\nstream\n\nendstream\nendobj\n';
    const o1Off = hdr.length;
    const o2Off = o1Off + o1.length;
    const o3Off = o2Off + o2.length;
    const o4Off = o3Off + o3.length;
    const o5Off = o4Off + o4.length;
    const predRows = [
      packXrefRow(0, 0, 65535),
      packXrefRow(1, o1Off, 0),
      packXrefRow(1, o2Off, 0),
      packXrefRow(1, o3Off, 0),
      packXrefRow(1, o4Off, 0),
      packXrefRow(1, o5Off, 0),
    ];
    const rawLen = 7;
    const pngEncoded = new Uint8Array(predRows.length * (rawLen + 1));
    for (let r = 0; r < predRows.length; r++) {
      const outStart = r * (rawLen + 1);
      pngEncoded[outStart] = 2;
      for (let c = 0; c < rawLen; c++) {
        const prev = r > 0 ? predRows[r - 1]![c]! : 0;
        pngEncoded[outStart + 1 + c] = (predRows[r]![c]! - prev) & 0xff;
      }
    }
    const compressed = deflateSync(pngEncoded);
    const o5Head =
      `5 0 obj\n<< /Type /XRef /Size 6 /Root 1 0 R /W [1 4 2] /Filter /FlateDecode ` +
      `/DecodeParms << /Columns 7 /Predictor 12 >> /Length ${compressed.length} >>\nstream\n`;
    const o5Foot = `\nendstream\nendobj\nstartxref\n${o5Off}\n%%EOF\n`;
    const predBytes = buildByteDoc([hdr, o1, o2, o3, o4, o5Head, compressed, o5Foot]);
    const predFile = memory(predBytes);
    const predSession = await TextSession.open(predFile.store, font);
    const predBox = predSession.add(1, [40, 650, 180, 680], 12, true);
    predSession.setValue(predBox.name, 'Predicted');
    await predSession.save();
    const reopenedPred = await TextSession.open(predFile.store, font);
    assert.equal(reopenedPred.snapshot.fields[0]!.value, 'Predicted');
    const pdfjsPred = await getDocument({ data: predFile.bytes(), standardFontDataUrl }).promise;
    const pdfjsPredPage = await pdfjsPred.getPage(1);
    const annots = await pdfjsPredPage.getAnnotations();
    assert.equal(
      annots.some((annot) => annot.fieldValue === 'Predicted'),
      true,
    );
    await pdfjsPred.destroy();
  }

  // Same-line `%` inside a literal string `/Producer (100% ...)` before an indexed page opens cleanly.
  {
    const hdr = '%PDF-1.7\n';
    const prefix =
      '1 0 obj << /Type /Catalog /Pages 2 0 R /Producer (100% \\(\\) complete \\\\) >> endobj ' +
      '2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj ';
    const o3 = '3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 500 500] >> endobj\n';
    const o1Off = hdr.length;
    const o2Off = hdr.length + prefix.indexOf('2 0 obj');
    const o3Off = hdr.length + prefix.length;
    const xrefOff = o3Off + o3.length;
    const tail =
      `xref\n0 4\n${xrefRow(0, 65535, 'f')}\n${xrefRow(o1Off)}\n${xrefRow(o2Off)}\n${xrefRow(o3Off)}\n` +
      `trailer\n<< /Size 4 /Root 1 0 R >>\nstartxref\n${xrefOff}\n%%EOF\n`;
    const sameLineBytes = buildByteDoc([hdr, prefix, o3, tail]);
    const sameLineDoc = await loadPdfDocument(sameLineBytes);
    assert.equal(sameLineDoc.getPage(0).getWidth(), 500);
  }

  // Reused `/XRef` object number freed and reallocated as an annotation preserves the live annotation across saves.
  {
    const hdr = '%PDF-1.7\n';
    const o1 = '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n';
    const o2 = '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n';
    const o3 = '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] >>\nendobj\n';
    const o1Off = hdr.length;
    const o2Off = o1Off + o1.length;
    const o3Off = o2Off + o2.length;
    const rev1XrefOff = o3Off + o3.length;
    const rev1Rows = new Uint8Array([
      ...packXrefRow(0, 0, 65535),
      ...packXrefRow(1, o1Off, 0),
      ...packXrefRow(1, o2Off, 0),
      ...packXrefRow(1, o3Off, 0),
      ...packXrefRow(1, rev1XrefOff, 0),
    ]);
    const rev1Head =
      `4 0 obj\n<< /Type /XRef /Size 5 /Root 1 0 R /W [1 4 2] /Index [0 5] ` +
      `/Length ${rev1Rows.length} >>\nstream\n`;
    const rev1Foot = `\nendstream\nendobj\nstartxref\n${rev1XrefOff}\n%%EOF\n`;
    const rev2XrefOff = rev1XrefOff + rev1Head.length + rev1Rows.length + rev1Foot.length;
    const rev2Xref =
      `xref\n4 1\n${xrefRow(0, 1, 'f')}\n` +
      `trailer\n<< /Size 5 /Root 1 0 R /Prev ${rev1XrefOff} >>\nstartxref\n${rev2XrefOff}\n%%EOF\n`;
    const o3Rev3Off = rev2XrefOff + rev2Xref.length;
    const o3Rev3 =
      '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 600 800] /Annots [4 1 R] >>\nendobj\n';
    const o4Rev3Off = o3Rev3Off + o3Rev3.length;
    const o4Rev3 =
      '4 1 obj\n<< /Type /Annot /Subtype /Text /Rect [40 700 64 724] /Contents (Keep me) >>\nendobj\n';
    const rev3XrefOff = o4Rev3Off + o4Rev3.length;
    const rev3Rows = new Uint8Array([
      ...packXrefRow(1, o3Rev3Off, 0),
      ...packXrefRow(1, o4Rev3Off, 1),
      ...packXrefRow(1, rev3XrefOff, 0),
    ]);
    const rev3Head =
      `5 0 obj\n<< /Type /XRef /Size 6 /Root 1 0 R /Prev ${rev2XrefOff} ` +
      `/W [1 4 2] /Index [3 3] /Length ${rev3Rows.length} >>\nstream\n`;
    const rev3Foot = `\nendstream\nendobj\nstartxref\n${rev3XrefOff}\n%%EOF\n`;
    const reusedBytes = buildByteDoc([
      hdr,
      o1,
      o2,
      o3,
      rev1Head,
      rev1Rows,
      rev1Foot,
      rev2Xref,
      o3Rev3,
      o4Rev3,
      rev3Head,
      rev3Rows,
      rev3Foot,
    ]);
    const origDoc = await getDocument({ data: reusedBytes.slice(), standardFontDataUrl }).promise;
    const origAnnots = await (await origDoc.getPage(1)).getAnnotations();
    assert.equal(
      origAnnots.some((annot) => annot.contentsObj?.str === 'Keep me'),
      true,
    );
    await origDoc.destroy();

    const reusedFile = memory(reusedBytes);
    const session = await TextSession.open(reusedFile.store, font);
    const box = session.add(1, [40, 500, 180, 530], 12, true);
    session.setValue(box.name, 'New note');
    await session.save();
    const reopened = await TextSession.open(reusedFile.store, font);
    assert.equal(reopened.snapshot.fields[0]!.value, 'New note');
    const savedDoc = await getDocument({ data: reusedFile.bytes(), standardFontDataUrl }).promise;
    const savedAnnots = await (await savedDoc.getPage(1)).getAnnotations();
    assert.equal(
      savedAnnots.some((annot) => annot.contentsObj?.str === 'Keep me'),
      true,
    );
    assert.equal(
      savedAnnots.some((annot) => annot.fieldValue === 'New note'),
      true,
    );
    await savedDoc.destroy();
  }

  // Multiline literal string continuation masking `%` (even after an earlier binary stream with `(((`)
  // opens cleanly, while an actual comment containing `)` before the object still rejects.
  {
    const hdr = '%PDF-1.7\n';
    const o4 = '4 0 obj\n<< /Length 7 >>\nstream\n(((bad\n\nendstream\nendobj\n';
    const o1 = '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n';
    const o2 =
      '2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 /Extra (line 1\n% 100% complete) >> endobj ';
    const o3 =
      '3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 510 510] /Contents 4 0 R >> endobj\n';
    const o4Off = hdr.length;
    const o1Off = o4Off + o4.length;
    const o2Off = o1Off + o1.length;
    const o3Off = o2Off + o2.length;
    const xrefOff = o3Off + o3.length;
    const xrefTail =
      `xref\n0 5\n${xrefRow(0, 65535, 'f')}\n${xrefRow(o1Off)}\n${xrefRow(o2Off)}\n${xrefRow(o3Off)}\n${xrefRow(o4Off)}\n` +
      `trailer\n<< /Size 5 /Root 1 0 R >>\nstartxref\n${xrefOff}\n%%EOF\n`;
    const multilineBytes = buildByteDoc([hdr, o4, o1, o2, o3, xrefTail]);
    const loadedMultiline = await loadPdfDocument(multilineBytes);
    assert.equal(loadedMultiline.getPage(0).getWidth(), 510);
    const pdfjsMultiline = await getDocument({ data: multilineBytes, standardFontDataUrl }).promise;
    assert.equal((await pdfjsMultiline.getPage(1)).view[2], 510);
    await pdfjsMultiline.destroy();

    const o2Closed =
      '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 /Extra (ok) >>\nendobj\n% smiley :) ';
    const o3CommentedOff = o2Off + o2Closed.length;
    const commentedXrefOff = o3CommentedOff + o3.length;
    const commentedTail =
      `xref\n0 5\n${xrefRow(0, 65535, 'f')}\n${xrefRow(o1Off)}\n${xrefRow(o2Off)}\n${xrefRow(o3CommentedOff)}\n${xrefRow(o4Off)}\n` +
      `trailer\n<< /Size 5 /Root 1 0 R >>\nstartxref\n${commentedXrefOff}\n%%EOF\n`;
    const commentedBytes = buildByteDoc([hdr, o4, o1, o2Closed, o3, commentedTail]);
    await assert.rejects(loadPdfDocument(commentedBytes), /object index does not match/);
  }

  // Compressed `/ObjStm` rejects duplicate offsets and whitespace-only member slices.
  for (const badStm of [
    { hdr: '3 0 5 0 ', body: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 500] >>' },
    { hdr: '3 0 5 1 ', body: ' << /Type /Page /Parent 2 0 R /MediaBox [0 0 400 500] >>' },
  ]) {
    const hdr = '%PDF-1.7\n';
    const o1 = '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n';
    const o2 = '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n';
    const o1Off = hdr.length;
    const o2Off = o1Off + o1.length;
    const o4Off = o2Off + o2.length;
    const payload = `${badStm.hdr}${badStm.body}`;
    const o4 = `4 0 obj\n<< /Type /ObjStm /N 2 /First ${badStm.hdr.length} /Length ${payload.length} >>\nstream\n${payload}\nendstream\nendobj\n`;
    const o6Off = o4Off + o4.length;
    const stmData = new Uint8Array([
      ...packXrefRow(0, 0, 65535),
      ...packXrefRow(1, o1Off, 0),
      ...packXrefRow(1, o2Off, 0),
      ...packXrefRow(2, 4, 0),
      ...packXrefRow(1, o4Off, 0),
      ...packXrefRow(2, 4, 1),
      ...packXrefRow(1, o6Off, 0),
    ]);
    const o6Head =
      `6 0 obj\n<< /Type /XRef /Size 7 /Root 1 0 R /W [1 4 2] /Index [0 7] ` +
      `/Length ${stmData.length} >>\nstream\n`;
    const o6Foot = `\nendstream\nendobj\nstartxref\n${o6Off}\n%%EOF\n`;
    await assert.rejects(
      loadPdfDocument(buildByteDoc([hdr, o1, o2, o4, o6Head, stmData, o6Foot])),
      /object index does not match/,
    );
  }

  // Reachable `/ObjStm` resolves indirect `/Filter` and `/DecodeParms`, and `/XRef` supports 4-bit TIFF Predictor 2.
  {
    const hdr = '%PDF-1.7\n';
    const o1 = '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n';
    const o2 = '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n';
    const o10 = '10 0 obj\n/FlateDecode\nendobj\n';
    const o11 = '11 0 obj\n<< /Predictor 12 /Columns 5 >>\nendobj\n';
    const o3Body = '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 480 640] >>';
    const objHdr = '3 0 ';
    const rawObjStm = encoder.encode(`${objHdr}${o3Body}`);
    const padLen = (5 - (rawObjStm.length % 5)) % 5;
    const paddedObjStm = new Uint8Array(rawObjStm.length + padLen);
    paddedObjStm.set(rawObjStm);
    paddedObjStm.fill(32, rawObjStm.length);
    const pngObjStmRows = new Uint8Array((paddedObjStm.length / 5) * 6);
    for (let r = 0; r < paddedObjStm.length / 5; r++) {
      const inOff = r * 5;
      const outOff = r * 6;
      pngObjStmRows[outOff] = 2;
      for (let c = 0; c < 5; c++) {
        const prev = r > 0 ? paddedObjStm[inOff - 5 + c]! : 0;
        pngObjStmRows[outOff + 1 + c] = (paddedObjStm[inOff + c]! - prev) & 0xff;
      }
    }
    const compressedObjStm = deflateSync(pngObjStmRows);
    const o1Off = hdr.length;
    const o2Off = o1Off + o1.length;
    const o10Off = o2Off + o2.length;
    const o11Off = o10Off + o10.length;
    const o4Off = o11Off + o11.length;
    const o4Head =
      `4 0 obj\n<< /Type /ObjStm /N 1 /First ${objHdr.length} /Filter 10 0 R ` +
      `/DecodeParms 11 0 R /Length ${compressedObjStm.length} >>\nstream\n`;
    const o4Foot = '\nendstream\nendobj\n';
    const o5Off = o4Off + o4Head.length + compressedObjStm.length + o4Foot.length;
    const rows = new Map<number, number[]>([
      [0, packXrefRow(0, 0, 65535)],
      [1, packXrefRow(1, o1Off, 0)],
      [2, packXrefRow(1, o2Off, 0)],
      [3, packXrefRow(2, 4, 0)],
      [4, packXrefRow(1, o4Off, 0)],
      [5, packXrefRow(1, o5Off, 0)],
      [10, packXrefRow(1, o10Off, 0)],
      [11, packXrefRow(1, o11Off, 0)],
    ]);
    const tiffRows = [...rows.entries()].sort((a, b) => a[0] - b[0]);
    const tiffRaw = new Uint8Array(tiffRows.length * 7);
    for (let r = 0; r < tiffRows.length; r++) {
      const row = tiffRows[r]![1];
      let prevNibble = 0;
      for (let c = 0; c < 7; c++) {
        const byteVal = row[c]!;
        const hi = (byteVal >> 4) & 0xf;
        const lo = byteVal & 0xf;
        const diffHi = (hi - prevNibble) & 0xf;
        prevNibble = hi;
        const diffLo = (lo - prevNibble) & 0xf;
        prevNibble = lo;
        tiffRaw[r * 7 + c] = (diffHi << 4) | diffLo;
      }
    }
    const tiffCompressed = deflateSync(tiffRaw);
    const o5Head =
      `5 0 obj\n<< /Type /XRef /Size 12 /Root 1 0 R /W [1 4 2] /Index [0 6 10 2] ` +
      `/Filter /FlateDecode /DecodeParms << /Predictor 2 /Columns 14 /Colors 1 /BitsPerComponent 4 >> ` +
      `/Length ${tiffCompressed.length} >>\nstream\n`;
    const o5Foot = `\nendstream\nendobj\nstartxref\n${o5Off}\n%%EOF\n`;
    const indirectStmBytes = buildByteDoc([
      hdr,
      o1,
      o2,
      o10,
      o11,
      o4Head,
      compressedObjStm,
      o4Foot,
      o5Head,
      tiffCompressed,
      o5Foot,
    ]);
    const indirectStmDoc = await loadPdfDocument(indirectStmBytes);
    assert.equal(indirectStmDoc.getPage(0).getWidth(), 480);
    const pdfjsIndirect = await getDocument({ data: indirectStmBytes, standardFontDataUrl })
      .promise;
    assert.equal((await pdfjsIndirect.getPage(1)).view[2], 480);
    await pdfjsIndirect.destroy();
  }

  // Footers with >2 KiB whitespace between `startxref` and `%%EOF` accept valid pointers and reject
  // invalid pointers; many trailing bare `%%EOF` markers reject quickly; and footerless files with
  // literal-string `startxref`/`%%EOF` still reach repair.
  {
    const baseSxPos = decoder.decode(base).lastIndexOf('startxref');
    const wideGapValid = append(
      base.subarray(0, baseSxPos),
      `startxref\n${baseOffset}\n${' '.repeat(2500)}%%EOF\n`,
    );
    const wideGapSession = await TextSession.open(memory(wideGapValid).store, font);
    assert.equal(wideGapSession.snapshot.fields[0]!.value, 'Initial');
    const wideGapPdfjs = await getDocument({ data: wideGapValid.slice(), standardFontDataUrl })
      .promise;
    assert.equal(wideGapPdfjs.numPages, 1);
    await wideGapPdfjs.destroy();

    const wideGapInvalid = append(
      base.subarray(0, baseSxPos),
      `startxref\n9999999\n${' '.repeat(2500)}%%EOF\n`,
    );
    await assert.rejects(loadPdfDocument(wideGapInvalid), /cross-reference offset/);
    await assert.rejects(
      loadPdfDocument(append(base, `\n${'%%EOF\n'.repeat(2000)}`)),
      /cross-reference offset/,
    );

    const literalFooterless = encoder.encode(
      '%PDF-1.7\n' +
        '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n' +
        '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n' +
        '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 420 600] ' +
        '/Note (line 1\nstartxref\n100\n%%EOF\n) >>\nendobj\n' +
        'trailer\n<< /Size 4 /Root 1 0 R >>\n',
    );
    const repairedLiteralDoc = await loadPdfDocument(literalFooterless);
    assert.equal(repairedLiteralDoc.getPage(0).getWidth(), 420);
  }

  // Indirect `/Filter` and `/DecodeParms` for an earlier `/ObjStm` stored in a later `/ObjStm` resolve out of order.
  {
    const hdr = '%PDF-1.7\n';
    const o1 = '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n';
    const o2 = '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n';
    const o3Body = '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 490 650] >>';
    const o4Hdr = '3 0 ';
    const rawO4 = encoder.encode(`${o4Hdr}${o3Body}`);
    const pad4 = (5 - (rawO4.length % 5)) % 5;
    const paddedO4 = new Uint8Array(rawO4.length + pad4);
    paddedO4.set(rawO4);
    paddedO4.fill(32, rawO4.length);
    const pngO4 = new Uint8Array((paddedO4.length / 5) * 6);
    for (let r = 0; r < paddedO4.length / 5; r++) {
      const inOff = r * 5;
      const outOff = r * 6;
      pngO4[outOff] = 2;
      for (let c = 0; c < 5; c++) {
        const prev = r > 0 ? paddedO4[inOff - 5 + c]! : 0;
        pngO4[outOff + 1 + c] = (paddedO4[inOff + c]! - prev) & 0xff;
      }
    }
    const compO4 = deflateSync(pngO4);
    const o10Body = '/FlateDecode';
    const o11Body = '<< /Predictor 12 /Columns 5 >>';
    const o8Hdr = `10 0 11 ${o10Body.length} `;
    const compO8 = deflateSync(encoder.encode(`${o8Hdr}${o10Body}${o11Body}`));

    const o1Off = hdr.length;
    const o2Off = o1Off + o1.length;
    const o4Off = o2Off + o2.length;
    const o4Head =
      `4 0 obj\n<< /Type /ObjStm /N 1 /First ${o4Hdr.length} /Filter 10 0 R ` +
      `/DecodeParms 11 0 R /Length ${compO4.length} >>\nstream\n`;
    const o4Foot = '\nendstream\nendobj\n';
    const o8Off = o4Off + o4Head.length + compO4.length + o4Foot.length;
    const o8Head =
      `8 0 obj\n<< /Type /ObjStm /N 2 /First ${o8Hdr.length} /Filter /FlateDecode ` +
      `/Length ${compO8.length} >>\nstream\n`;
    const o8Foot = '\nendstream\nendobj\n';
    const o9Off = o8Off + o8Head.length + compO8.length + o8Foot.length;
    const stmData = new Uint8Array([
      ...packXrefRow(0, 0, 65535),
      ...packXrefRow(1, o1Off, 0),
      ...packXrefRow(1, o2Off, 0),
      ...packXrefRow(2, 4, 0),
      ...packXrefRow(1, o4Off, 0),
      ...packXrefRow(0, 0, 65535),
      ...packXrefRow(0, 0, 65535),
      ...packXrefRow(0, 0, 65535),
      ...packXrefRow(1, o8Off, 0),
      ...packXrefRow(1, o9Off, 0),
      ...packXrefRow(2, 8, 0),
      ...packXrefRow(2, 8, 1),
    ]);
    const o9Head =
      `9 0 obj\n<< /Type /XRef /Size 12 /Root 1 0 R /W [1 4 2] /Index [0 12] ` +
      `/Length ${stmData.length} >>\nstream\n`;
    const o9Foot = `\nendstream\nendobj\nstartxref\n${o9Off}\n%%EOF\n`;
    const orderedDepsBytes = buildByteDoc([
      hdr,
      o1,
      o2,
      o4Head,
      compO4,
      o4Foot,
      o8Head,
      compO8,
      o8Foot,
      o9Head,
      stmData,
      o9Foot,
    ]);
    const orderedDepsDoc = await loadPdfDocument(orderedDepsBytes);
    assert.equal(orderedDepsDoc.getPage(0).getWidth(), 490);
    const orderedDepsPdfjs = await getDocument({
      data: orderedDepsBytes.slice(),
      standardFontDataUrl,
    }).promise;
    assert.equal((await orderedDepsPdfjs.getPage(1)).view[2], 490);
    await orderedDepsPdfjs.destroy();
  }

  // Incremental PDFs with indirect `/Length` containing `endstream (`, whitespace before/after stream payload,
  // and a 2,500-byte footer gap preserve page content across saves; unverifiable `/Length` rejects before writing.
  {
    const hasRectBox = (ops: { argsArray: unknown[] }, target: [number, number, number, number]) =>
      ops.argsArray.some(
        (args) =>
          Array.isArray(args) &&
          args.some(
            (arg) =>
              arg !== null &&
              typeof arg === 'object' &&
              'length' in arg &&
              (arg as ArrayLike<number>).length === 4 &&
              (arg as ArrayLike<number>)[0] === target[0] &&
              (arg as ArrayLike<number>)[1] === target[1] &&
              (arg as ArrayLike<number>)[2] === target[2] &&
              (arg as ArrayLike<number>)[3] === target[3],
          ),
      );
    const hasRectOp = (ops: { argsArray: unknown[] }) => hasRectBox(ops, [50, 50, 170, 130]);
    const hasSecondRectOp = (ops: { argsArray: unknown[] }) => hasRectBox(ops, [200, 50, 280, 130]);
    const streamPayload = '% fake endstream (\n0 0 0 rg 50 50 120 80 re f\n';
    for (const { preDict, preStream, lead, trail } of [
      { preDict: '', preStream: '\n', lead: 'stream\n', trail: '\nendstream' },
      { preDict: '', preStream: '\n', lead: 'stream \n', trail: '\nendstream' },
      { preDict: '', preStream: '\n', lead: 'stream\n', trail: `\n${' '.repeat(64)}endstream` },
      { preDict: '', preStream: ' '.repeat(4097), lead: 'stream\n', trail: '\nendstream' },
      { preDict: ' '.repeat(4097), preStream: '\n', lead: 'stream\n', trail: '\nendstream' },
    ]) {
      const hdr = '%PDF-1.7\n';
      const o1 = '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n';
      const o2 = '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n';
      const o3Rev1 = '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 900 900] >>\nendobj\n';
      const o4 = `4 0 obj\n${preDict}<< /Length 5 0 R >>${preStream}${lead}${streamPayload}${trail}\nendobj\n`;
      const o5 = `5 0 obj\n${streamPayload.length}\nendobj\n`;
      const o1Off = hdr.length;
      const o2Off = o1Off + o1.length;
      const o3Rev1Off = o2Off + o2.length;
      const o4Off = o3Rev1Off + o3Rev1.length;
      const o5Off = o4Off + o4.length;
      const rev1XrefOff = o5Off + o5.length;
      const rev1Xref =
        `xref\n0 6\n${xrefRow(0, 65535, 'f')}\n${xrefRow(o1Off)}\n${xrefRow(o2Off)}\n${xrefRow(o3Rev1Off)}\n${xrefRow(o4Off)}\n${xrefRow(o5Off)}\n` +
        `trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${rev1XrefOff}\n%%EOF\n`;
      const o3Rev2Off = rev1XrefOff + rev1Xref.length;
      const o3Rev2 =
        '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 320 480] /Contents 4 0 R >>\nendobj\n';
      const rev2XrefOff = o3Rev2Off + o3Rev2.length;
      const rev2WideFooter =
        `xref\n3 1\n${xrefRow(o3Rev2Off)}\n` +
        `trailer\n<< /Size 6 /Root 1 0 R /Prev ${rev1XrefOff} >>\n` +
        `startxref\n${rev2XrefOff}\n${' '.repeat(2500)}%%EOF\n`;
      const incIndirectBytes = buildByteDoc([
        hdr,
        o1,
        o2,
        o3Rev1,
        o4,
        o5,
        rev1Xref,
        o3Rev2,
        rev2WideFooter,
      ]);
      const incIndirectDoc = await loadPdfDocument(incIndirectBytes);
      assert.equal(incIndirectDoc.getPage(0).getWidth(), 320);
      const incIndirectPdfjs = await getDocument({
        data: incIndirectBytes.slice(),
        standardFontDataUrl,
      }).promise;
      const incOrigPage = await incIndirectPdfjs.getPage(1);
      assert.equal(incOrigPage.view[2], 320);
      assert.equal(hasRectOp(await incOrigPage.getOperatorList()), true);
      await incIndirectPdfjs.destroy();

      const incFile = memory(incIndirectBytes);
      const incSession = await TextSession.open(incFile.store, font);
      const incBox = incSession.add(1, [20, 300, 160, 330], 12, true);
      incSession.setValue(incBox.name, 'Kept rect');
      await incSession.save();
      const incReopened = await TextSession.open(incFile.store, font);
      assert.equal(incReopened.snapshot.fields[0]!.value, 'Kept rect');
      const incSavedPdfjs = await getDocument({
        data: incFile.bytes().slice(),
        standardFontDataUrl,
      }).promise;
      const incSavedPage = await incSavedPdfjs.getPage(1);
      const incSavedAnnots = await incSavedPage.getAnnotations();
      assert.equal(
        incSavedAnnots.some((annot) => annot.fieldValue === 'Kept rect'),
        true,
      );
      assert.equal(hasRectOp(await incSavedPage.getOperatorList()), true);
      await incSavedPdfjs.destroy();

      await assert.rejects(
        loadPdfDocument(append(incIndirectBytes, 'trailing\n')),
        /cross-reference offset/,
      );
    }

    const badHdr = '%PDF-1.7\n';
    const b1 = '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n';
    const b2 = '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n';
    const b3 =
      '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 320 480] /Contents 4 0 R >>\nendobj\n';
    const b4 = `4 0 obj\n<< /Length 5 0 R >>\nstream\n${streamPayload}\nendstream\nendobj\n`;
    const b5 = '5 0 obj\n5\nendobj\n';
    const b1Off = badHdr.length;
    const b2Off = b1Off + b1.length;
    const b3Off = b2Off + b2.length;
    const b4Off = b3Off + b3.length;
    const b5Off = b4Off + b4.length;
    const badXrefOff = b5Off + b5.length;
    const badBytes = buildByteDoc([
      badHdr,
      b1,
      b2,
      b3,
      b4,
      b5,
      `xref\n0 6\n${xrefRow(0, 65535, 'f')}\n${xrefRow(b1Off)}\n${xrefRow(b2Off)}\n${xrefRow(b3Off)}\n${xrefRow(b4Off)}\n${xrefRow(b5Off)}\n` +
        `trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${badXrefOff}\n%%EOF\n`,
    ]);
    const badFile = memory(badBytes);
    await assert.rejects(TextSession.open(badFile.store, font), /Invalid PDF stream length/);
    assert.equal(badFile.writes(), 0);

    // Repair paths (missing trailer `/Size` and missing footer) must also preserve indirect-`/Length`
    // streams across saves and reject unverifiable lengths before writing.
    const fakeEndobjPayload =
      '0 0 0 rg 50 50 120 80 re f\n' +
      '/Tag << /Note (note\nendstream\nendobj\n' +
      '4 0 obj\n<< /Length 0 >>\nstream\n\nendstream\nendobj\n' +
      '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 999 999] >>\nendobj\n' +
      ') >> BDC EMC\n' +
      '200 50 80 80 re f\n';

    const verifyRepairIndirect = async (
      bytes: Uint8Array,
      label: string,
      verifyOrigWithPdfjs = true,
      expectSecondRect = false,
      expectedWidth = 320,
    ) => {
      if (verifyOrigWithPdfjs) {
        const origPdfjs = await getDocument({
          data: bytes.slice(),
          standardFontDataUrl,
        }).promise;
        const origPage = await origPdfjs.getPage(1);
        assert.equal(origPage.view[2], expectedWidth);
        const origOps = await origPage.getOperatorList();
        assert.equal(hasRectOp(origOps), true);
        if (expectSecondRect) {
          assert.equal(hasSecondRectOp(origOps), true);
        }
        await origPdfjs.destroy();
      }

      const file = memory(bytes);
      const session = await TextSession.open(file.store, font);
      const box = session.add(1, [20, 300, 160, 330], 12, true);
      session.setValue(box.name, label);
      await session.save();
      assert.equal(file.writes(), 1);

      const reopened = await TextSession.open(file.store, font);
      assert.equal(reopened.snapshot.fields[0]!.value, label);
      const savedPdfjs = await getDocument({
        data: file.bytes().slice(),
        standardFontDataUrl,
      }).promise;
      const savedPage = await savedPdfjs.getPage(1);
      assert.equal(savedPage.view[2], expectedWidth);
      const savedAnnots = await savedPage.getAnnotations();
      assert.equal(
        savedAnnots.some((annot) => annot.fieldValue === label),
        true,
      );
      const savedOps = await savedPage.getOperatorList();
      assert.equal(hasRectOp(savedOps), true);
      if (expectSecondRect) {
        assert.equal(hasSecondRectOp(savedOps), true);
      }
      await savedPdfjs.destroy();
    };

    {
      const hdr = '%PDF-1.7\n';
      const o1 = '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n';
      const o2 = '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n';
      const o3 =
        '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 320 480] /Contents 4 0 R >>\nendobj\n';
      const o4 = `4 0 obj\n<< /Length 5 0 R >>\nstream \n${streamPayload}\n${' '.repeat(65)}endstream\nendobj\n`;
      const o5 = `5 0 obj\n${streamPayload.length}\nendobj\n`;
      const o1Off = hdr.length;
      const o2Off = o1Off + o1.length;
      const o3Off = o2Off + o2.length;
      const o4Off = o3Off + o3.length;
      const o5Off = o4Off + o4.length;
      const xrefOff = o5Off + o5.length;
      const missingSizeIndirect = buildByteDoc([
        hdr,
        o1,
        o2,
        o3,
        o4,
        o5,
        `xref\n0 6\n${xrefRow(0, 65535, 'f')}\n${xrefRow(o1Off)}\n${xrefRow(o2Off)}\n${xrefRow(o3Off)}\n${xrefRow(o4Off)}\n${xrefRow(o5Off)}\n` +
          `trailer\n<< /Root 1 0 R >>\nstartxref\n${xrefOff}\n%%EOF\n`,
      ]);
      await verifyRepairIndirect(missingSizeIndirect, 'Kept rect missing Size');

      const missingSizeBad = buildByteDoc([
        badHdr,
        b1,
        b2,
        b3,
        b4,
        b5,
        `xref\n0 6\n${xrefRow(0, 65535, 'f')}\n${xrefRow(b1Off)}\n${xrefRow(b2Off)}\n${xrefRow(b3Off)}\n${xrefRow(b4Off)}\n${xrefRow(b5Off)}\n` +
          `trailer\n<< /Root 1 0 R >>\nstartxref\n${badXrefOff}\n%%EOF\n`,
      ]);
      const missingSizeBadFile = memory(missingSizeBad);
      await assert.rejects(
        TextSession.open(missingSizeBadFile.store, font),
        /Invalid PDF stream length/,
      );
      assert.equal(missingSizeBadFile.writes(), 0);
    }

    {
      const hdr = '%PDF-1.7\n';
      const o1 = '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n';
      const o2 = '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n';
      const o3 =
        '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 320 480] /Contents 4 0 R >>\nendobj\n';
      const o4 = `4 0 obj\n<< /Length 5 0 R >>\nstream \n${streamPayload}\n${' '.repeat(65)}endstream\nendobj\n`;
      const o5 = `5 0 obj\n${streamPayload.length}\nendobj\n`;
      const missingFooterWithTrailer = buildByteDoc([
        hdr,
        o1,
        o2,
        o3,
        o4,
        o5,
        'trailer\n<< /Size 6 /Root 1 0 R >>\n',
      ]);
      await verifyRepairIndirect(missingFooterWithTrailer, 'Kept rect missing footer');

      const missingFooterNoTrailer = buildByteDoc([hdr, o1, o2, o3, o4, o5]);
      await verifyRepairIndirect(missingFooterNoTrailer, 'Kept rect no trailer', false);

      const o4FakeEndobj = `4 0 obj\n<< /Length 5 0 R >>\nstream\n${fakeEndobjPayload}\nendstream\nendobj\n`;
      const o5FakeEndobj = `5 0 obj\n${fakeEndobjPayload.length}\nendobj\n`;
      const e1Off = hdr.length;
      const e2Off = e1Off + o1.length;
      const e3Off = e2Off + o2.length;
      const e4Off = e3Off + o3.length;
      const e5Off = e4Off + o4FakeEndobj.length;
      const eXrefOff = e5Off + o5FakeEndobj.length;
      const indexedSelfRedefine = buildByteDoc([
        hdr,
        o1,
        o2,
        o3,
        o4FakeEndobj,
        o5FakeEndobj,
        `xref\n0 6\n${xrefRow(0, 65535, 'f')}\n${xrefRow(e1Off)}\n${xrefRow(e2Off)}\n${xrefRow(e3Off)}\n${xrefRow(e4Off)}\n${xrefRow(e5Off)}\n` +
          `trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${eXrefOff}\n%%EOF\n`,
      ]);
      await verifyRepairIndirect(indexedSelfRedefine, 'Kept both rects indexed', true, true);

      const missingFooterFakeEndobj = buildByteDoc([
        hdr,
        o1,
        o2,
        o3,
        o4FakeEndobj,
        o5FakeEndobj,
        'trailer\n<< /Size 6 /Root 1 0 R >>\n',
      ]);
      await verifyRepairIndirect(
        missingFooterFakeEndobj,
        'Kept both rects fake endobj',
        false,
        true,
      );

      const missingFooterFakeEndobjNoTrailer = buildByteDoc([
        hdr,
        o1,
        o2,
        o3,
        o4FakeEndobj,
        o5FakeEndobj,
      ]);
      await verifyRepairIndirect(
        missingFooterFakeEndobjNoTrailer,
        'Kept both rects fake endobj no trailer',
        false,
        true,
      );

      // Short indirect `/Length` pointing directly at an embedded `endstream` (with or without
      // `endobj`) inside a marked-content string must fail verification rather than truncate.
      const shortPrefix = '0 0 0 rg 50 50 120 80 re f\n/Tag << /Note (x\n';
      for (const embeddedTrailer of [
        'endstream\n) >> BDC EMC\n200 50 80 80 re f\n',
        'endstream\nendobj\n) >> BDC EMC\n200 50 80 80 re f\n',
      ]) {
        const truncPayload = `${shortPrefix}${embeddedTrailer}`;
        const s4 = `4 0 obj\n<< /Length 5 0 R >>\nstream\n${truncPayload}\nendstream\nendobj\n`;
        const s5 = `5 0 obj\n${shortPrefix.length}\nendobj\n`;
        const s1Off = hdr.length;
        const s2Off = s1Off + o1.length;
        const s3Off = s2Off + o2.length;
        const s4Off = s3Off + o3.length;
        const s5Off = s4Off + s4.length;
        const sXrefOff = s5Off + s5.length;

        const shortMissingSize = buildByteDoc([
          hdr,
          o1,
          o2,
          o3,
          s4,
          s5,
          `xref\n0 6\n${xrefRow(0, 65535, 'f')}\n${xrefRow(s1Off)}\n${xrefRow(s2Off)}\n${xrefRow(s3Off)}\n${xrefRow(s4Off)}\n${xrefRow(s5Off)}\n` +
            `trailer\n<< /Root 1 0 R >>\nstartxref\n${sXrefOff}\n%%EOF\n`,
        ]);
        const shortMissingSizeFile = memory(shortMissingSize);
        await assert.rejects(
          TextSession.open(shortMissingSizeFile.store, font),
          /Invalid PDF stream length/,
        );
        assert.equal(shortMissingSizeFile.writes(), 0);

        const shortMissingFooter = buildByteDoc([
          hdr,
          o1,
          o2,
          o3,
          s4,
          s5,
          'trailer\n<< /Size 6 /Root 1 0 R >>\n',
        ]);
        const shortMissingFooterFile = memory(shortMissingFooter);
        await assert.rejects(
          TextSession.open(shortMissingFooterFile.store, font),
          /Invalid PDF stream length/,
        );
        assert.equal(shortMissingFooterFile.writes(), 0);
      }

      // Embedded `endstream\nendobj\n5 0 obj\n<short>\nendobj` inside a marked-content string must
      // not shadow a later real `5 0 obj` or `/ObjStm` length entry, even with unclosed `[` / `<<`
      // or `\(` inside the string; if no real `5 0 obj` follows, trailing bytes must reject.
      const embPrefix = '0 0 0 rg 50 50 120 80 re f\n/Tag << /Note (x\n';
      for (const { label, middle, tail } of [
        {
          label: 'Kept both rects unclosed array',
          middle: '9 0 obj\n[\n',
          tail: '',
        },
        {
          label: 'Kept both rects unclosed dict',
          middle: '9 0 obj\n<< /A <<\n',
          tail: '',
        },
        {
          label: 'Kept both rects escaped paren',
          middle: '\\(\\(\n',
          tail: '6 0 obj\n<< /Note (ok) >>\nendobj\n',
        },
      ]) {
        const embPayload =
          `${embPrefix}endstream\nendobj\n5 0 obj\n${embPrefix.length}\nendobj\n` +
          `${middle}) >> BDC EMC\n0 0 0 rg 200 50 80 80 re f\n`;
        const e4 = `4 0 obj\n<< /Length 5 0 R >>\nstream\n${embPayload}\nendstream\nendobj\n`;
        const e5 = `5 0 obj\n${embPayload.length}\nendobj\n`;
        const footerlessEmbeddedLen = buildByteDoc([
          hdr,
          o1,
          o2,
          o3,
          e4,
          e5,
          tail,
          'trailer\n<< /Size 10 /Root 1 0 R >>\n',
        ]);
        await verifyRepairIndirect(footerlessEmbeddedLen, label, true, true);
      }

      const onlyEmbeddedPayload =
        `${embPrefix}endstream\nendobj\n5 0 obj\n${embPrefix.length}\nendobj\n` +
        ') >> BDC EMC\n0 0 0 rg 200 50 80 80 re f\n';
      const onlyEmbeddedFile = memory(
        buildByteDoc([
          hdr,
          o1,
          o2,
          o3,
          `4 0 obj\n<< /Length 5 0 R >>\nstream\n${onlyEmbeddedPayload}\nendstream\nendobj\n`,
          'trailer\n<< /Size 6 /Root 1 0 R >>\n',
        ]),
      );
      await assert.rejects(
        TextSession.open(onlyEmbeddedFile.store, font),
        /Invalid PDF stream length/,
      );
      assert.equal(onlyEmbeddedFile.writes(), 0);

      // Footerless `/XRef` stream + earlier `/ObjStm` holding `5 0 = <fullLen>` while `4 0` embeds `5 0 obj <short>`.
      {
        const stmPayload =
          `${embPrefix}endstream\nendobj\n5 0 obj\n${embPrefix.length}\nendobj\n` +
          ') >> BDC EMC\n0 0 0 rg 200 50 80 80 re f\n';
        const stm5Hdr = '5 0 ';
        const stm5Body = `${stmPayload.length}`;
        const compStm8 = deflateSync(encoder.encode(`${stm5Hdr}${stm5Body}`));
        const o8Obj =
          `8 0 obj\n<< /Type /ObjStm /N 1 /First ${stm5Hdr.length} /Filter /FlateDecode ` +
          `/Length ${compStm8.length} >>\nstream\n`;
        const o8Foot = '\nendstream\nendobj\n';
        const stm4Obj = `4 0 obj\n<< /Length 5 0 R >>\nstream\n${stmPayload}\nendstream\nendobj\n`;
        const xo1Off = hdr.length;
        const xo2Off = xo1Off + o1.length;
        const xo3Off = xo2Off + o2.length;
        const xo8Off = xo3Off + o3.length;
        const xo4Off = xo8Off + o8Obj.length + compStm8.length + o8Foot.length;
        const xo9Off = xo4Off + stm4Obj.length;
        const xStmData = new Uint8Array([
          ...packXrefRow(0, 0, 65535),
          ...packXrefRow(1, xo1Off, 0),
          ...packXrefRow(1, xo2Off, 0),
          ...packXrefRow(1, xo3Off, 0),
          ...packXrefRow(1, xo4Off, 0),
          ...packXrefRow(2, 8, 0),
          ...packXrefRow(0, 0, 65535),
          ...packXrefRow(0, 0, 65535),
          ...packXrefRow(1, xo8Off, 0),
          ...packXrefRow(1, xo9Off, 0),
        ]);
        const o9Obj =
          `9 0 obj\n<< /Type /XRef /Size 10 /Root 1 0 R /W [1 4 2] /Index [0 10] ` +
          `/Length ${xStmData.length} >>\nstream\n`;
        const o9End = '\nendstream\nendobj\n';
        const footerlessObjStmLen = buildByteDoc([
          hdr,
          o1,
          o2,
          o3,
          o8Obj,
          compStm8,
          o8Foot,
          stm4Obj,
          o9Obj,
          xStmData,
          o9End,
        ]);
        await verifyRepairIndirect(
          footerlessObjStmLen,
          'Kept both rects objstm length',
          false,
          true,
        );
      }

      // Direct `/Length` and short `/Length` defined BEFORE the stream must still reject trailing
      // stream bytes (`maxStrayOffset >= streamEnd`), whereas a later outer `/Length` overrides it.
      {
        const beforeBody =
          `${embPrefix}endstream\nendobj\n6 0 obj\n<< /Note (x) >>\nendobj\n` +
          ') >> BDC EMC\n0 0 0 rg 200 50 80 80 re f\n';
        const directShortDoc = memory(
          buildByteDoc([
            hdr,
            o1,
            o2,
            o3,
            `4 0 obj\n<< /Length ${embPrefix.length} >>\nstream\n${beforeBody}\nendstream\nendobj\n`,
            'trailer\n<< /Size 8 /Root 1 0 R >>\n',
          ]),
        );
        await assert.rejects(
          TextSession.open(directShortDoc.store, font),
          /Invalid PDF stream length/,
        );
        assert.equal(directShortDoc.writes(), 0);

        const beforeShortLen = `5 0 obj\n${embPrefix.length}\nendobj\n`;
        const beforeStream = `4 0 obj\n<< /Length 5 0 R >>\nstream\n${beforeBody}\nendstream\nendobj\n`;
        const beforeShortDoc = memory(
          buildByteDoc([
            hdr,
            o1,
            o2,
            o3,
            beforeShortLen,
            beforeStream,
            'trailer\n<< /Size 8 /Root 1 0 R >>\n',
          ]),
        );
        await assert.rejects(
          TextSession.open(beforeShortDoc.store, font),
          /Invalid PDF stream length/,
        );
        assert.equal(beforeShortDoc.writes(), 0);

        const beforePlusLaterOuter = buildByteDoc([
          hdr,
          o1,
          o2,
          o3,
          beforeShortLen,
          beforeStream,
          `5 0 obj\n${beforeBody.length}\nendobj\n`,
          'trailer\n<< /Size 8 /Root 1 0 R >>\n',
        ]);
        await verifyRepairIndirect(
          beforePlusLaterOuter,
          'Kept both rects outer length after short',
          true,
          true,
        );
      }

      // Multi-page forward-`/Length` footerless document loads in a single linear repair pass.
      {
        const chunks: Uint8Array[] = [
          encoder.encode('%PDF-1.7\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n'),
        ];
        const kids: string[] = [];
        const pageChunks: string[] = [];
        const pageContent = '0 0 0 rg 50 50 120 80 re f\n';
        let nextNum = 3;
        for (let i = 0; i < 200; i++) {
          const pNum = nextNum++;
          const cNum = nextNum++;
          const lNum = nextNum++;
          kids.push(`${pNum} 0 R`);
          pageChunks.push(
            `${pNum} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 320 480] /Contents ${cNum} 0 R >>\nendobj\n` +
              `${cNum} 0 obj\n<< /Length ${lNum} 0 R >>\nstream\n${pageContent}\nendstream\nendobj\n` +
              `${lNum} 0 obj\n${pageContent.length}\nendobj\n`,
          );
        }
        chunks.push(
          encoder.encode(
            `2 0 obj\n<< /Type /Pages /Kids [${kids.join(' ')}] /Count 200 >>\nendobj\n`,
          ),
        );
        for (const text of pageChunks) {
          chunks.push(encoder.encode(text));
        }
        chunks.push(encoder.encode(`trailer\n<< /Size ${nextNum} /Root 1 0 R >>\n`));
        const multiForwardDoc = await loadPdfDocument(buildByteDoc(chunks));
        assert.equal(multiForwardDoc.getPageCount(), 200);
      }

      // Missing reachable objects, >64 unclosed objects, unclosed strings before later updates,
      // and non-stream bodies with trailing tokens up to `endstream` must fail closed or recover
      // the latest valid revision without silently reverting to stale content.
      {
        const cleanPayload = '0 0 0 rg 50 50 120 80 re f\n';
        const cleanStream = `4 0 obj\n<< /Length 5 0 R >>\nstream\n${cleanPayload}\nendstream\nendobj\n`;
        const cleanLen = `5 0 obj\n${cleanPayload.length}\nendobj\n`;

        const missingReachableDoc = memory(
          buildByteDoc([hdr, o1, o2, o3, 'trailer\n<< /Size 6 /Root 1 0 R >>\n']),
        );
        await assert.rejects(
          TextSession.open(missingReachableDoc.store, font),
          /missing object that is still in use/,
        );
        assert.equal(missingReachableDoc.writes(), 0);

        const rev1Empty = '4 0 obj\n<< /Length 0 >>\nstream\nendstream\nendobj\n';
        const unclosedHexTitle = '6 0 obj\n<< /Title <4142\nendobj\n';
        const unclosedTitle = '6 0 obj\n<< /Title (Report (draft) >>\nendobj\n';
        const rev2WithStrayClose = memory(
          buildByteDoc([
            hdr,
            o1,
            o2,
            o3,
            rev1Empty,
            unclosedHexTitle,
            cleanStream,
            cleanLen,
            '7 0 obj\n> >>\nendobj\n',
            'trailer\n<< /Size 8 /Root 1 0 R >>\n',
          ]),
        );
        await assert.rejects(TextSession.open(rev2WithStrayClose.store, font));
        assert.equal(rev2WithStrayClose.writes(), 0);

        const rev2ValidTail = buildByteDoc([
          hdr,
          o1,
          o2,
          o3,
          rev1Empty,
          unclosedTitle,
          cleanStream,
          cleanLen,
          '7 0 obj\n(ok)\nendobj\n',
          'trailer\n<< /Size 8 /Root 1 0 R >>\n',
        ]);
        await verifyRepairIndirect(rev2ValidTail, 'Kept rev2 rect after unclosed', true, false);

        const missingUpdatedRootDoc = memory(
          buildByteDoc([
            hdr,
            o1,
            o2,
            o3,
            cleanStream,
            cleanLen,
            'trailer\n<< /Size 6 /Root 1 0 R >>\n',
            'trailer\n<< /Size 10 /Root 9 0 R >>\n',
          ]),
        );
        await assert.rejects(
          TextSession.open(missingUpdatedRootDoc.store, font),
          /missing object that is still in use/,
        );
        assert.equal(missingUpdatedRootDoc.writes(), 0);

        const closedStringKeywordDoc = buildByteDoc([
          hdr,
          o1,
          o2,
          o3,
          cleanStream,
          cleanLen,
          '6 0 obj\n<< /Title (See endobj xref note) >>\nendobj\n',
          'trailer\n<< /Size 7 /Root 1 0 R /Info 6 0 R >>\n',
        ]);
        await verifyRepairIndirect(
          closedStringKeywordDoc,
          'Kept rect info endobj xref',
          true,
          false,
        );

        {
          const catHdr = '1 0 ';
          const catBody = '<< /Type /Catalog /Pages 2 0 R >>';
          const compCat8 = deflateSync(encoder.encode(`${catHdr}${catBody}`));
          const objStm8 =
            `8 0 obj\n<< /Type /ObjStm /N 1 /First ${catHdr.length} /Filter /FlateDecode ` +
            `/Length ${compCat8.length} >>\nstream\n`;
          const o3NoContents =
            '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 320 480] >>\nendobj\n';
          const cleanObjStmCatalog = buildByteDoc([
            hdr,
            o2,
            o3NoContents,
            objStm8,
            compCat8,
            '\nendstream\nendobj\n',
            'trailer\n<< /Size 9 /Root 1 0 R >>\n',
          ]);
          const loadedObjStmCatalog = await loadPdfDocument(cleanObjStmCatalog);
          assert.equal(loadedObjStmCatalog.getPageCount(), 1);

          const strayObjStmCatalog = memory(
            buildByteDoc([
              hdr,
              o2,
              o3NoContents,
              objStm8,
              compCat8,
              '\nendstream\nendobj\n',
              '9 0 obj\n(x)\n) >>\nendobj\n',
              'trailer\n<< /Size 10 /Root 1 0 R >>\n',
            ]),
          );
          await assert.rejects(
            TextSession.open(strayObjStmCatalog.store, font),
            /Invalid PDF stream length/,
          );
          assert.equal(strayObjStmCatalog.writes(), 0);
        }

        // Footerless index sections: direct-length `/XRef` streams keep boundary checks, later
        // free entries keep retired content absent, and unreadable newer indexes fail closed.
        {
          const baseParts = [hdr, o1, o2, o3, cleanStream, cleanLen];
          const baseOffsets: number[] = [];
          let cursor = 0;
          for (const part of baseParts) {
            baseOffsets.push(cursor);
            cursor += encoder.encode(part).length;
          }
          const xrefStmOffset = cursor;
          const xrefStmData = new Uint8Array([
            ...packXrefRow(0, 0, 65535),
            ...baseOffsets.slice(1).flatMap((offset) => packXrefRow(1, offset, 0)),
            ...packXrefRow(0, 0, 0),
            ...packXrefRow(0, 0, 0),
            ...packXrefRow(0, 0, 0),
            ...packXrefRow(1, xrefStmOffset, 0),
          ]);
          const directXRefStream = [
            `9 0 obj\n<< /Type /XRef /Size 10 /Root 1 0 R /W [1 4 2] /Index [0 10] ` +
              `/Length ${xrefStmData.length} >>\nstream\n`,
            xrefStmData,
            '\nendstream\nendobj\n',
          ];
          const cleanDirectXRef = await loadPdfDocument(
            buildByteDoc([...baseParts, ...directXRefStream]),
          );
          assert.equal(cleanDirectXRef.getPageCount(), 1);
          const strayDirectXRef = memory(
            buildByteDoc([...baseParts, ...directXRefStream, '10 0 obj\n(x)\n) >>\nendobj\n']),
          );
          await assert.rejects(
            TextSession.open(strayDirectXRef.store, font),
            /Invalid PDF stream length/,
          );
          assert.equal(strayDirectXRef.writes(), 0);

          const rev1Table =
            `xref\n0 6\n${xrefRow(0, 65535, 'f')}\n` +
            baseOffsets
              .slice(1)
              .map((offset) => xrefRow(offset))
              .join('\n') +
            `\ntrailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n+${cursor}\n%%EOF\n`;
          const stalePage = o3.replace('320 480', '900 480');
          const updateOffset = cursor + rev1Table.length + stalePage.length;
          // The newer table explicitly selects the earlier page body and retires its contents.
          const latestTable = (supplemental = '') =>
            `xref\n3 2\n${xrefRow(baseOffsets[3]!)}\n${xrefRow(0, 1, 'f')}\n` +
            `trailer\n<< /Size 7 /Root 1 0 R /Prev ${cursor}${supplemental} >>\n`;
          const hybridStream = (offset: number) => [
            '6 0 obj\n<< /Type /XRef /Size 7 /W [1 4 2] /Index [6 1] /Length 7 >>\nstream\n',
            new Uint8Array(packXrefRow(1, offset, 0)),
            '\nendstream\nendobj\n',
          ];
          const hybridBefore = hybridStream(updateOffset);
          const hybridBeforeLength = buildByteDoc(hybridBefore).length;
          const provisionalTable = latestTable(` /XRefStm ${updateOffset}`);
          const afterOffset = updateOffset + provisionalTable.length;
          const hybridAfterTable = latestTable(` /XRefStm ${afterOffset}`);
          assert.equal(hybridAfterTable.length, provisionalTable.length);
          for (const { sections, tableOffset } of [
            { sections: [latestTable()], tableOffset: updateOffset },
            {
              sections: [...hybridBefore, provisionalTable],
              tableOffset: updateOffset + hybridBeforeLength,
            },
            {
              sections: [hybridAfterTable, ' \n', ...hybridStream(afterOffset + 2)],
              tableOffset: updateOffset,
            },
          ]) {
            const parts = [...baseParts, rev1Table, stalePage, ...sections];
            const indexedRetired = buildByteDoc([...parts, `startxref\n${tableOffset}\n%%EOF\n`]);
            const indexedPdfjs = await getDocument({
              data: indexedRetired,
              standardFontDataUrl,
            }).promise;
            const indexedPage = await indexedPdfjs.getPage(1);
            assert.equal(indexedPage.view[2], 320);
            assert.equal(hasRectOp(await indexedPage.getOperatorList()), false);
            await indexedPdfjs.destroy();

            const retiredFile = memory(buildByteDoc(parts));
            const retiredSession = await TextSession.open(retiredFile.store, font);
            const retiredBox = retiredSession.add(1, [20, 300, 160, 330], 12, true);
            retiredSession.setValue(retiredBox.name, 'Retired stays absent');
            await retiredSession.save();
            assert.equal(retiredFile.writes(), 1);
            const retiredReopened = await TextSession.open(retiredFile.store, font);
            assert.equal(retiredReopened.snapshot.fields[0]!.value, 'Retired stays absent');
            const retiredSaved = await getDocument({
              data: retiredFile.bytes().slice(),
              standardFontDataUrl,
            }).promise;
            const retiredPage = await retiredSaved.getPage(1);
            assert.equal(retiredPage.view[2], 320);
            assert.equal(
              (await retiredPage.getAnnotations()).some(
                (annot) => annot.fieldValue === 'Retired stays absent',
              ),
              true,
            );
            assert.equal(hasRectOp(await retiredPage.getOperatorList()), false);
            await retiredSaved.destroy();
          }

          const duplicateRows = [...directXRefStream];
          duplicateRows[0] = (duplicateRows[0] as string).replace(
            '/Index [0 10]',
            '/Index [0 5 4 5]',
          );
          for (const { parts, pattern } of [
            {
              parts: [rev1Table, latestTable(' /XRefStm 1')],
              pattern: /Invalid PDF cross-reference offset/,
            },
            {
              parts: [rev1Table, latestTable().replace(`/Prev ${cursor}`, '/Prev 1')],
              pattern: /Invalid PDF previous cross-reference offset/,
            },
            {
              parts: [
                rev1Table,
                stalePage,
                hybridAfterTable.replace(
                  `/Prev ${cursor}`,
                  `/Prev ${String(1).padStart(String(cursor).length, '0')}`,
                ),
                ' \n',
                ...hybridStream(afterOffset + 2),
              ],
              pattern: /Invalid PDF previous cross-reference offset/,
            },
            { parts: duplicateRows, pattern: /Invalid PDF object index entry/ },
          ]) {
            const invalidIndex = memory(buildByteDoc([...baseParts, ...parts]));
            await assert.rejects(TextSession.open(invalidIndex.store, font), pattern);
            assert.equal(invalidIndex.writes(), 0);
          }

          for (const { update, pattern } of [
            { update: 'trailer\n<< /Size 10 /Root [ >>\n', pattern: /Invalid PDF trailer/ },
            {
              update:
                '9 0 obj\n<< /Type /XRef /Size 10 /Root 8 0 R /W [1 4 2] /Index [0 10] /Length 999 >>\n' +
                'stream\nshort\nendstream\nendobj\n',
              pattern: /Invalid PDF stream length/,
            },
            {
              update:
                '10 0 obj\n999\nendobj\n' +
                '9 0 obj\n<< /Type /XRef /Size 11 /Root 8 0 R /W [1 4 2] /Index [0 11] /Length 10 0 R >>\n' +
                'stream\nshort\nendstream\nendobj\n',
              pattern: /Invalid PDF stream length/,
            },
          ]) {
            const staleCatalogFile = memory(
              buildByteDoc([...baseParts, 'trailer\n<< /Size 6 /Root 1 0 R >>\n', update]),
            );
            await assert.rejects(TextSession.open(staleCatalogFile.store, font), pattern);
            assert.equal(staleCatalogFile.writes(), 0);
          }
        }

        const manyUnclosed = Array.from(
          { length: 65 },
          (_, index) => `${10 + index} 0 obj\n<<\nendobj\n`,
        ).join('');
        const unclosedCapDoc = memory(
          buildByteDoc([
            hdr,
            o1,
            o2,
            o3,
            manyUnclosed,
            cleanStream,
            cleanLen,
            'trailer\n<< /Size 80 /Root 1 0 R >>\n',
          ]),
        );
        await assert.rejects(TextSession.open(unclosedCapDoc.store, font), /Malformed PDF object/);
        assert.equal(unclosedCapDoc.writes(), 0);

        for (const valueToken of ['<< /Note (x) >>', '(x)', '[1]', '123']) {
          const trailingBody =
            `${embPrefix}endstream\nendobj\n` +
            `6 0 obj\n${valueToken}\n) >> BDC EMC\n0 0 0 rg 200 50 80 80 re f\n`;
          const remainderDoc = memory(
            buildByteDoc([
              hdr,
              o1,
              o2,
              o3,
              `5 0 obj\n${embPrefix.length}\nendobj\n`,
              `4 0 obj\n<< /Length 5 0 R >>\nstream\n${trailingBody}endstream\nendobj\n`,
              'trailer\n<< /Size 8 /Root 1 0 R >>\n',
            ]),
          );
          await assert.rejects(
            TextSession.open(remainderDoc.store, font),
            /Invalid PDF stream length/,
          );
          assert.equal(remainderDoc.writes(), 0);
        }
      }

      const missingFooterBadFile = memory(
        buildByteDoc([badHdr, b1, b2, b3, b4, b5, 'trailer\n<< /Size 6 /Root 1 0 R >>\n']),
      );
      await assert.rejects(
        TextSession.open(missingFooterBadFile.store, font),
        /Invalid PDF stream length/,
      );
      assert.equal(missingFooterBadFile.writes(), 0);

      const compressedPdf = await PDFDocument.create();
      const compPage = compressedPdf.addPage([320, 480]);
      compPage.node.set(
        PDFName.of('Contents'),
        compressedPdf.context.register(
          compressedPdf.context.flateStream('0 0 0 rg 50 50 120 80 re f\n'),
        ),
      );
      const compressedBytes = await compressedPdf.save({
        useObjectStreams: true,
        updateFieldAppearances: false,
      });
      const compText = decoder.decode(compressedBytes);
      const compSx = compText.lastIndexOf('startxref');
      assert(compSx > 0);
      await verifyRepairIndirect(
        compressedBytes.subarray(0, compSx),
        'Kept rect compressed repair',
        false,
      );
    }

    // Cross-reference streams with `/W` fields wider than 6 bytes (such as `[1 8 2]`) must load
    // small offsets cleanly while still rejecting integers that exceed `Number.MAX_SAFE_INTEGER`.
    {
      const packXrefRow8 = (type: number, f1: bigint, f2: number): number[] => {
        const row = new Uint8Array(11);
        const view = new DataView(row.buffer);
        row[0] = type;
        view.setBigUint64(1, f1);
        view.setUint16(9, f2);
        return [...row];
      };
      const hdr = '%PDF-1.7\n';
      const o1 = '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n';
      const o2 = '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n';
      const o3 = '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 360 520] >>\nendobj\n';
      const o1Off = hdr.length;
      const o2Off = o1Off + o1.length;
      const o3Off = o2Off + o2.length;
      const o4Off = o3Off + o3.length;
      const stmData = new Uint8Array([
        ...packXrefRow8(0, 0n, 65535),
        ...packXrefRow8(1, BigInt(o1Off), 0),
        ...packXrefRow8(1, BigInt(o2Off), 0),
        ...packXrefRow8(1, BigInt(o3Off), 0),
        ...packXrefRow8(1, BigInt(o4Off), 0),
      ]);
      const o4Head =
        `4 0 obj\n<< /Type /XRef /Size 5 /Root 1 0 R /W [1 8 2] /Index [0 5] ` +
        `/Length ${stmData.length} >>\nstream\n`;
      const o4Foot = `\nendstream\nendobj\nstartxref\n${o4Off}\n%%EOF\n`;
      const wideWBytes = buildByteDoc([hdr, o1, o2, o3, o4Head, stmData, o4Foot]);
      const wideWDoc = await loadPdfDocument(wideWBytes);
      assert.equal(wideWDoc.getPage(0).getWidth(), 360);

      const wideWPdfjsOrig = await getDocument({
        data: wideWBytes.slice(),
        standardFontDataUrl,
      }).promise;
      assert.equal((await wideWPdfjsOrig.getPage(1)).view[2], 360);
      await wideWPdfjsOrig.destroy();

      const wideFile = memory(wideWBytes);
      const wideSession = await TextSession.open(wideFile.store, font);
      const wideBox = wideSession.add(1, [20, 300, 180, 330], 12, true);
      wideSession.setValue(wideBox.name, 'Widened W');
      await wideSession.save();
      assert.equal(wideFile.writes(), 1);
      const wideReopened = await TextSession.open(wideFile.store, font);
      assert.equal(wideReopened.snapshot.fields[0]!.value, 'Widened W');
      const wideWPdfjsSaved = await getDocument({
        data: wideFile.bytes().slice(),
        standardFontDataUrl,
      }).promise;
      const wideSavedPage = await wideWPdfjsSaved.getPage(1);
      assert.equal(wideSavedPage.view[2], 360);
      assert.equal(
        (await wideSavedPage.getAnnotations()).some((annot) => annot.fieldValue === 'Widened W'),
        true,
      );
      await wideWPdfjsSaved.destroy();

      const overflowStmData = new Uint8Array([
        ...packXrefRow8(0, 0n, 65535),
        ...packXrefRow8(1, 0xffffffffffffffffn, 0),
        ...packXrefRow8(1, BigInt(o2Off), 0),
        ...packXrefRow8(1, BigInt(o3Off), 0),
        ...packXrefRow8(1, BigInt(o4Off), 0),
      ]);
      const overflowBytes = buildByteDoc([hdr, o1, o2, o3, o4Head, overflowStmData, o4Foot]);
      await assert.rejects(loadPdfDocument(overflowBytes), /Invalid PDF object index entry/);
    }
  }

  // Unused `/DecodeParms /Columns` reference under `/Predictor 1` must not prematurely decode another stream.
  {
    const hdr = '%PDF-1.7\n';
    const o1 = '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n';
    const o2 = '2 0 obj\n<< /Type /Pages /Kids [12 0 R] /Count 1 >>\nendobj\n';
    const o3Body = '/FlateDecode';
    const o4Hdr = '3 0 ';
    const compO4 = deflateSync(encoder.encode(`${o4Hdr}${o3Body}`));
    const o20Body = '5';
    const o12Body = '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 470 620] >>';
    const o8Hdr = `20 0 12 ${o20Body.length} `;
    const compO8 = deflateSync(encoder.encode(`${o8Hdr}${o20Body}${o12Body}`));

    const o1Off = hdr.length;
    const o2Off = o1Off + o1.length;
    const o4Off = o2Off + o2.length;
    const o4Head =
      `4 0 obj\n<< /Type /ObjStm /N 1 /First ${o4Hdr.length} /Filter /FlateDecode ` +
      `/DecodeParms << /Predictor 1 /Columns 20 0 R >> /Length ${compO4.length} >>\nstream\n`;
    const o4Foot = '\nendstream\nendobj\n';
    const o8Off = o4Off + o4Head.length + compO4.length + o4Foot.length;
    const o8Head =
      `8 0 obj\n<< /Type /ObjStm /N 2 /First ${o8Hdr.length} /Filter 3 0 R ` +
      `/Length ${compO8.length} >>\nstream\n`;
    const o8Foot = '\nendstream\nendobj\n';
    const o9Off = o8Off + o8Head.length + compO8.length + o8Foot.length;
    const stmData = new Uint8Array([
      ...packXrefRow(0, 0, 65535),
      ...packXrefRow(1, o1Off, 0),
      ...packXrefRow(1, o2Off, 0),
      ...packXrefRow(2, 4, 0),
      ...packXrefRow(1, o4Off, 0),
      ...packXrefRow(0, 0, 65535),
      ...packXrefRow(0, 0, 65535),
      ...packXrefRow(0, 0, 65535),
      ...packXrefRow(1, o8Off, 0),
      ...packXrefRow(1, o9Off, 0),
      ...packXrefRow(0, 0, 65535),
      ...packXrefRow(0, 0, 65535),
      ...packXrefRow(2, 8, 1),
      ...packXrefRow(0, 0, 65535),
      ...packXrefRow(0, 0, 65535),
      ...packXrefRow(0, 0, 65535),
      ...packXrefRow(0, 0, 65535),
      ...packXrefRow(0, 0, 65535),
      ...packXrefRow(0, 0, 65535),
      ...packXrefRow(0, 0, 65535),
      ...packXrefRow(2, 8, 0),
    ]);
    const o9Head =
      `9 0 obj\n<< /Type /XRef /Size 21 /Root 1 0 R /W [1 4 2] /Index [0 21] ` +
      `/Length ${stmData.length} >>\nstream\n`;
    const o9Foot = `\nendstream\nendobj\nstartxref\n${o9Off}\n%%EOF\n`;
    const unusedDepBytes = buildByteDoc([
      hdr,
      o1,
      o2,
      o4Head,
      compO4,
      o4Foot,
      o8Head,
      compO8,
      o8Foot,
      o9Head,
      stmData,
      o9Foot,
    ]);
    const unusedDepDoc = await loadPdfDocument(unusedDepBytes);
    assert.equal(unusedDepDoc.getPage(0).getWidth(), 470);
    const unusedDepPdfjs = await getDocument({
      data: unusedDepBytes.slice(),
      standardFontDataUrl,
    }).promise;
    assert.equal((await unusedDepPdfjs.getPage(1)).view[2], 470);
    await unusedDepPdfjs.destroy();
  }
});

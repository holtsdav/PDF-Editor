import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { setImmediate, setTimeout as pause } from 'node:timers/promises';
import { PDFDocument, PDFDict, PDFName, PDFString, degrees } from 'pdf-lib';
import { AnnotationMode, OPS, getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { TextSession } from '../src/pdf/text-session.ts';
import { readTextPdf } from '../src/pdf/text-engine.ts';
import type { PdfDraft, PdfStore } from '../src/pdf/text-session.ts';

const font = new Uint8Array(
  await readFile(new URL('../assets/fonts/NotoSans-Regular.ttf', import.meta.url)),
);
const standardFontDataUrl = new URL('../node_modules/pdfjs-dist/standard_fonts/', import.meta.url)
  .pathname;

async function fixture(): Promise<Uint8Array> {
  const pdf = await PDFDocument.create();
  pdf.setTitle('Preserve this metadata');
  const first = pdf.addPage();
  const second = pdf.addPage();
  first.drawText('Original page content', { x: 30, y: 750, size: 18 });
  first.node.addAnnot(
    pdf.context.register(
      pdf.context.obj({
        Type: 'Annot',
        Subtype: 'Link',
        Rect: [10, 10, 30, 30],
        A: { S: 'URI', URI: PDFString.of('https://example.com') },
      }),
    ),
  );
  const shared = pdf.getForm().createTextField('Name');
  shared.setText('Before');
  for (const page of [first, second]) {
    shared.addToPage(page, { x: 30, y: 500, width: 240, height: 24 });
  }
  const readonly = pdf.getForm().createTextField('Locked');
  readonly.setText('Keep');
  readonly.addToPage(first);
  readonly.enableReadOnly();
  const checkbox = pdf.getForm().createCheckBox('Checkbox');
  checkbox.addToPage(first);
  checkbox.check();
  return pdf.save();
}
function memory(bytes: Uint8Array) {
  let current: Uint8Array = bytes.slice();
  const backups: Uint8Array[] = [];
  let writes = 0;
  const store: PdfStore = {
    read: async () => current.slice(),
    write: async (bytes) => {
      current = bytes.slice();
      writes++;
    },
    backup: async (bytes) => {
      backups.push(bytes.slice());
      return 'backup.pdf';
    },
  };
  return {
    store,
    backups,
    bytes: () => current,
    replace: (bytes: Uint8Array) => {
      current = bytes;
    },
    writes: () => writes,
  };
}

test('fills all shared widgets, preserves unrelated content, and persists Unicode appearances', async () => {
  const seed = await fixture();
  const file = memory(seed);
  const session = await TextSession.open(file.store, font);
  session.setValue('Name', 'Grüße aus München – Ελληνικά');
  await session.save();
  assert.equal(session.status, 'saved');
  assert.equal(file.backups.length, 1);
  assert.deepEqual(file.backups[0], seed);
  const pdf = await PDFDocument.load(file.bytes());
  assert.equal(pdf.getTitle(), 'Preserve this metadata');
  assert.equal(pdf.getPageCount(), 2);
  assert.equal(pdf.getForm().getTextField('Locked').getText(), 'Keep');
  assert(pdf.getForm().getCheckBox('Checkbox').isChecked());
  const link = pdf
    .getPages()[0]!
    .node.Annots()!
    .asArray()
    .map((ref) => pdf.context.lookup(ref, PDFDict))
    .find((dict) => dict.get(PDFName.of('Subtype'))?.toString() === '/Link');
  assert.equal(
    link?.lookup(PDFName.of('A'), PDFDict).lookup(PDFName.of('URI'), PDFString).decodeText(),
    'https://example.com',
  );
  const task = getDocument({ data: file.bytes().slice(), standardFontDataUrl });
  try {
    const document = await task.promise;
    const text = await (await document.getPage(1)).getTextContent();
    assert(text.items.some((item) => 'str' in item && item.str === 'Original page content'));
    for (const number of [1, 2]) {
      const widgets = await (await document.getPage(number)).getAnnotations({ intent: 'display' });
      const field = widgets.find((widget) => widget.fieldName === 'Name');
      assert.equal(field?.fieldValue, 'Grüße aus München – Ελληνικά');
      assert.equal(field?.hasAppearance, true);
    }
  } finally {
    await task.destroy();
  }
});

test('new transparent text boxes keep stable IDs, stay editable, and do not accumulate on repeated saves', async () => {
  const file = memory(await fixture());
  const session = await TextSession.open(file.store, font);
  const box = session.add(2, [50, 350, 300, 400], 14, true);
  session.setValue(box.name, 'First answer\nSecond line');
  await session.save();
  const size = file.bytes().length;
  session.setValue(box.name, 'Updated answer\nSecond line');
  await session.save();
  const snapshot = await readTextPdf(file.bytes());
  const saved = snapshot.fields.filter((field) => field.owned);
  assert.equal(saved.length, 1);
  assert.equal(saved[0]?.name, box.name);
  assert.equal(saved[0]?.multiline, true);
  assert.equal(saved[0]?.value, 'Updated answer\nSecond line');
  assert(file.bytes().length < size + 3000);
  const pdf = await PDFDocument.load(file.bytes());
  assert.equal(
    pdf
      .getForm()
      .getTextField(box.name)
      .acroField.getWidgets()[0]
      ?.getAppearanceCharacteristics()
      ?.getBackgroundColor(),
    undefined,
  );
  const reopened = await TextSession.open(file.store, font);
  reopened.setValue(box.name, 'After reopening');
  await reopened.save();
  assert.equal(
    (await readTextPdf(file.bytes())).fields.find((field) => field.name === box.name)?.value,
    'After reopening',
  );
  reopened.delete(box.name);
  await reopened.save();
  assert(!(await readTextPdf(file.bytes())).fields.some((field) => field.name === box.name));
});

test('external edits prevent overwriting and keep pending text for recovery', async () => {
  const file = memory(await fixture());
  const session = await TextSession.open(file.store, font);
  session.setValue('Name', 'My pending answer');
  const other = await PDFDocument.load(file.bytes());
  other.setTitle('External modification');
  file.replace(await other.save());
  const changed = file.bytes().slice();
  await assert.rejects(session.save(), /changed outside/);
  assert.deepEqual(file.bytes(), changed);
  assert.equal(file.writes(), 0);
  assert.equal(session.status, 'conflict');
  assert.equal(
    session.snapshot.fields.find((field) => field.name === 'Name')?.value,
    'My pending answer',
  );
  await session.reload();
  assert.equal(session.status, 'saved');
  assert.equal(session.dirty, false);
});

test('ruled answers wrap at printed pitch and preserve one editable value through save, reopen and recovery', async () => {
  const file = memory(await fixture());
  const session = await TextSession.open(file.store, font);
  const box = session.add(1, [50, 350, 230, 416], 13, true, 0, { spacing: 24, rows: 3 });
  const value = 'A complete answer wraps naturally onto the next printed rule.';
  session.setValue(box.name, value);
  await session.save();
  const task = getDocument({ data: file.bytes().slice(), standardFontDataUrl });
  try {
    const operators = await (
      await (await task.promise).getPage(1)
    ).getOperatorList({ annotationMode: AnnotationMode.ENABLE });
    const baselines = operators.fnArray
      .flatMap((op, i) => (op === OPS.setTextMatrix ? [Number(operators.argsArray[i][0][5])] : []))
      .slice(-3);
    assert.equal(baselines.length, 3);
    assert(baselines.every((y) => y > 0 && y < 66));
    assert(Math.abs(baselines[0]! - baselines[1]! - 24) < 0.001);
    assert(Math.abs(baselines[1]! - baselines[2]! - 24) < 0.001);
  } finally {
    await task.destroy();
  }
  const reopened = await TextSession.open(file.store, font);
  const saved = reopened.snapshot.fields.find((f) => f.name === box.name)!;
  assert.equal(saved.value, value);
  assert.deepEqual(saved.ruled, { spacing: 24, rows: 3 });
  reopened.setValue(box.name, 'Edited again');
  await reopened.save();
  assert.equal(
    (await readTextPdf(file.bytes())).fields.filter((f) => f.name === box.name).length,
    1,
  );
  const draftBytes = file.bytes().slice();
  const recovered = await TextSession.open(
    {
      ...file.store,
      draft: {
        read: async () => ({ baselineHash: 'test', bytes: draftBytes }),
        write: async () => {},
        clear: async () => {},
      },
    },
    font,
  );
  assert.deepEqual(recovered.snapshot.fields.find((f) => f.name === box.name)?.ruled, {
    spacing: 24,
    rows: 3,
  });
});
test('ruled answers extend by complete rows and save every line with a stable ID and top anchor', async () => {
  const file = memory(await fixture());
  const session = await TextSession.open(file.store, font);
  const box = session.add(1, [50, 350, 230, 416], 13, true, 0, { spacing: 24, rows: 3 });
  session.setValue(box.name, 'First\nSecond\nThird');
  await session.save();
  const value = 'First\nSecond\nThird\nFourth\nFifth';
  session.setValue(box.name, value);
  assert.deepEqual(box.widgets[0]!.rect, [50, 302, 230, 416]);
  assert.deepEqual(box.ruled, { spacing: 24, rows: 5 });
  await session.save();
  assert.equal(session.status, 'saved');
  const task = getDocument({ data: file.bytes().slice(), standardFontDataUrl });
  try {
    const operators = await (
      await (await task.promise).getPage(1)
    ).getOperatorList({ annotationMode: AnnotationMode.ENABLE });
    const baselines = operators.fnArray
      .flatMap((op, i) => (op === OPS.setTextMatrix ? [Number(operators.argsArray[i][0][5])] : []))
      .slice(-5);
    assert.equal(baselines.length, 5);
    assert(baselines.every((y) => y > 0 && y < 114));
    for (let i = 1; i < baselines.length; i++) {
      assert(Math.abs(baselines[i - 1]! - baselines[i]! - 24) < 0.001);
    }
  } finally {
    await task.destroy();
  }
  const reopened = await TextSession.open(file.store, font);
  const saved = reopened.snapshot.fields.find((f) => f.name === box.name)!;
  assert.equal(saved.value, value);
  assert.deepEqual(saved.widgets[0]!.rect, box.widgets[0]!.rect);
  assert.deepEqual(saved.ruled, box.ruled);
  reopened.setValue(box.name, value + '\nSixth');
  await reopened.save();
  await reopened.save();
  const fields = (await readTextPdf(file.bytes())).fields.filter((f) => f.name === box.name);
  assert.equal(fields.length, 1);
  assert.equal(fields[0]!.value, value + '\nSixth');
  assert.equal(fields[0]!.ruled?.rows, 6);
});
test('wrapped pasted text grows in the model and a verified draft recovers its complete geometry', async () => {
  const file = memory(await fixture());
  let draft: { baselineHash: string; bytes: Uint8Array } | null = null;
  const store = {
    ...file.store,
    draft: {
      read: async () => draft,
      write: async (value: NonNullable<typeof draft>) => {
        draft = value;
      },
      clear: async () => {
        draft = null;
      },
    },
  };
  const session = await TextSession.open(store, font);
  const box = session.add(1, [50, 600, 230, 666], 13, true, 0, { spacing: 24, rows: 3 });
  const value =
    'Grüße aus München, this long answer continues onto extra rows without printed rules. '.repeat(
      3,
    );
  session.setValue(box.name, value);
  assert(box.ruled!.rows > 3);
  await session.checkpoint();
  assert.equal(file.writes(), 0);
  assert(session.drafted);
  const recovered = await TextSession.open(store, font);
  const field = recovered.snapshot.fields.find((f) => f.name === box.name)!;
  assert.equal(field.value, value);
  assert.deepEqual(field.ruled, box.ruled);
  assert.deepEqual(field.widgets[0]!.rect, box.widgets[0]!.rect);
  await recovered.save();
  assert.equal(
    (await readTextPdf(file.bytes())).fields.find((f) => f.name === box.name)?.value,
    value,
  );
});
test('larger fonts fit the first ruled row and page-edge answers retain their full editable value', async () => {
  const file = memory(await fixture());
  const session = await TextSession.open(file.store, font);
  const box = session.add(1, [50, 350, 230, 416], 13, true, 0, { spacing: 24, rows: 3 });
  session.setValue(box.name, 'One\nTwo\nThree');
  session.formatField(box.name, { fontSize: 20 });
  await session.save();
  assert.equal(box.widgets[0]!.rect[3], 416);
  assert(box.ruled!.spacing >= 25);
  assert(
    box.widgets[0]!.rect[3] -
      box.widgets[0]!.rect[1] -
      (box.ruled!.rows - 1) * box.ruled!.spacing >=
      26 - 0.001,
  );
  const edge = session.add(1, [50, 4, 230, 70], 13, true, 0, { spacing: 24, rows: 3 });
  const value = 'First\nSecond\nThird\nFourth';
  session.setValue(edge.name, value);
  await session.save();
  assert(edge.widgets[0]!.rect[1] >= 0);
  assert.equal(
    (await readTextPdf(file.bytes())).fields.find((f) => f.name === edge.name)?.value,
    value,
  );
  session.formatField(box.name, { fontSize: 60 });
  await session.save();
  assert.equal(box.ruled, undefined);
});
test('undo and redo restore grown row geometry together with the text after reopening', async () => {
  const file = memory(await fixture());
  const initial = await TextSession.open(file.store, font);
  const box = initial.add(1, [50, 350, 230, 416], 13, true, 0, { spacing: 24, rows: 3 });
  initial.setValue(box.name, 'First');
  await initial.save();
  const session = await TextSession.open(file.store, font);
  session.setValue(box.name, 'First\nSecond\nThird\nFourth');
  session.undoStroke();
  let restored = session.snapshot.fields.find((f) => f.name === box.name)!;
  assert.equal(restored.value, 'First');
  assert.deepEqual(restored.widgets[0]!.rect, [50, 350, 230, 416]);
  session.redoStroke();
  restored = session.snapshot.fields.find((f) => f.name === box.name)!;
  assert.equal(restored.ruled?.rows, 4);
  assert.deepEqual(restored.widgets[0]!.rect, [50, 326, 230, 416]);
  await session.save();
  assert.equal(
    (await readTextPdf(file.bytes())).fields.find((f) => f.name === box.name)?.value,
    restored.value,
  );
});
test('ruled layout follows moves and undo while deliberate resizing returns the field to ordinary wrapping', async () => {
  const file = memory(await fixture());
  const session = await TextSession.open(file.store, font);
  const box = session.add(1, [50, 350, 230, 416], 13, true, 0, { spacing: 24, rows: 3 });
  session.setValue(box.name, 'First\nSecond');
  session.moveObjects([{ kind: 'text', id: box.name }], [10, 20]);
  await session.save();
  assert.deepEqual(
    (await readTextPdf(file.bytes())).fields.find((f) => f.name === box.name)?.ruled,
    { spacing: 24, rows: 3 },
  );
  session.updateBox(box.name, [60, 370, 270, 436]);
  await session.save();
  assert.equal(
    (await readTextPdf(file.bytes())).fields.find((f) => f.name === box.name)?.ruled,
    undefined,
  );
  session.undoStroke();
  await session.save();
  assert.deepEqual(
    (await readTextPdf(file.bytes())).fields.find((f) => f.name === box.name)?.ruled,
    { spacing: 24, rows: 3 },
  );
  session.delete(box.name);
  await session.save();
  assert.equal(
    (await readTextPdf(file.bytes())).fields.some((f) => f.name === box.name),
    false,
  );
});

test('changes during a write are queued and the final value wins without parallel writes', async () => {
  const file = memory(await fixture());
  let concurrent = 0;
  let maximum = 0;
  let entered!: () => void;
  let release!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const barrier = new Promise<void>((resolve) => {
    release = resolve;
  });
  let first = true;
  const store: PdfStore = {
    ...file.store,
    write: async (bytes) => {
      maximum = Math.max(maximum, ++concurrent);
      if (first) {
        first = false;
        entered();
        await barrier;
      }
      await file.store.write(bytes);
      concurrent--;
    },
  };
  const session = await TextSession.open(store, font);
  session.setValue('Name', 'First');
  const a = session.save();
  await started;
  session.setValue('Name', 'Final');
  await session.checkExternal();
  const b = session.save();
  release();
  await Promise.all([a, b]);
  assert.equal(maximum, 1);
  assert.equal(session.status, 'saved');
  assert.equal(
    (await readTextPdf(file.bytes())).fields.find((field) => field.name === 'Name')?.value,
    'Final',
  );
});

test('automatic saves wait through blank placement, typing, and focus moving to another box', async () => {
  const seed = await fixture();
  const file = memory(seed);
  const session = await TextSession.open(file.store, font);
  const endPlacement = session.beginInteraction();
  const first = session.add(1, [50, 250, 290, 270], 14, false);
  const endFirstFocus = session.beginInteraction();
  endPlacement();
  const saving = session.saveWhenIdle();
  await setImmediate();
  assert.deepEqual(file.bytes(), seed);
  assert.equal(file.writes(), 0);
  session.setValue(first.name, 'First answer');
  // Blur and focus are consecutive synchronous browser events. A brief zero
  // count must not let the queued writer refresh the PDF between them.
  endFirstFocus();
  const endNextPlacement = session.beginInteraction();
  const second = session.add(1, [50, 200, 290, 220], 14, false);
  const endSecondFocus = session.beginInteraction();
  endNextPlacement();
  session.setValue(second.name, 'Second answer');
  await setImmediate();
  assert.equal(file.writes(), 0);
  endSecondFocus();
  endSecondFocus();
  await saving;
  assert.equal(file.writes(), 1);
  const owned = (await readTextPdf(file.bytes())).fields.filter((field) => field.owned);
  assert.deepEqual(
    owned.map((field) => field.value),
    ['First answer', 'Second answer'],
  );
  assert.equal(session.status, 'saved');
});

test('a tap during save preparation defers the write and saves the final answer once', async () => {
  const file = memory(await fixture());
  let prepared!: () => void;
  let continueBackup!: () => void;
  const preparation = new Promise<void>((resolve) => {
    prepared = resolve;
  });
  const barrier = new Promise<void>((resolve) => {
    continueBackup = resolve;
  });
  let first = true;
  const session = await TextSession.open(
    {
      ...file.store,
      backup: async (bytes) => {
        if (first) {
          first = false;
          prepared();
          await barrier;
        }
        return file.store.backup(bytes);
      },
    },
    font,
  );
  session.setValue('Name', 'Before the next tap');
  const saving = session.saveWhenIdle();
  await preparation;
  const endPlacement = session.beginInteraction();
  const box = session.add(2, [50, 350, 300, 375], 14, false);
  const endFocus = session.beginInteraction();
  endPlacement();
  session.setValue(box.name, 'Typed while preparation was pending');
  continueBackup();
  await setImmediate();
  assert.equal(file.writes(), 0);
  endFocus();
  await saving;
  assert.equal(file.writes(), 1);
  assert.equal(session.dirty, false);
  assert.equal(
    (await readTextPdf(file.bytes())).fields.find((field) => field.name === box.name)?.value,
    'Typed while preparation was pending',
  );
});

test(
  'a focused second view delays automatic saving but explicit Save flushes without deadlocking',
  { timeout: 5000 },
  async () => {
    const file = memory(await fixture());
    const session = await TextSession.open(file.store, font);
    const endFocus = session.beginInteraction();
    session.setValue('Name', 'Saved explicitly');
    const automatic = session.saveWhenIdle();
    await setImmediate();
    assert.equal(file.writes(), 0);
    await Promise.all([automatic, session.save()]);
    assert.equal(file.writes(), 1);
    assert.equal(session.status, 'saved');
    endFocus();
    assert.equal(
      (await readTextPdf(file.bytes())).fields.find((field) => field.name === 'Name')?.value,
      'Saved explicitly',
    );
  },
);

test('a new interaction during the final vault read also defers automatic replacement', async () => {
  const file = memory(await fixture());
  let reads = 0;
  let reading!: () => void;
  let continueRead!: () => void;
  const finalRead = new Promise<void>((resolve) => {
    reading = resolve;
  });
  const barrier = new Promise<void>((resolve) => {
    continueRead = resolve;
  });
  const session = await TextSession.open(
    {
      ...file.store,
      read: async () => {
        const bytes = await file.store.read();
        if (++reads === 3) {
          reading();
          await barrier;
        }
        return bytes;
      },
    },
    font,
  );
  session.setValue('Name', 'Initial');
  const saving = session.saveWhenIdle();
  await finalRead;
  const endFocus = session.beginInteraction();
  session.setValue('Name', 'Final after tap');
  continueRead();
  await setImmediate();
  assert.equal(file.writes(), 0);
  endFocus();
  await saving;
  assert.equal(file.writes(), 1);
  assert.equal(
    (await readTextPdf(file.bytes())).fields.find((field) => field.name === 'Name')?.value,
    'Final after tap',
  );
});

test(
  'discard/reload cancels a waiting automatic save without writing the discarded text',
  { timeout: 5000 },
  async () => {
    const seed = await fixture();
    const file = memory(seed);
    const session = await TextSession.open(file.store, font);
    const endFocus = session.beginInteraction();
    session.setValue('Name', 'Discard this');
    const automatic = session.saveWhenIdle();
    await setImmediate();
    await session.reload();
    await automatic;
    endFocus();
    assert.equal(file.writes(), 0);
    assert.deepEqual(file.bytes(), seed);
    assert.equal(session.snapshot.fields.find((field) => field.name === 'Name')?.value, 'Before');
  },
);

test('an external change while autosave waits is detected before the PDF is overwritten', async () => {
  const file = memory(await fixture());
  const session = await TextSession.open(file.store, font);
  const endFocus = session.beginInteraction();
  session.setValue('Name', 'Pending answer');
  const automatic = session.saveWhenIdle();
  const other = await PDFDocument.load(file.bytes());
  other.setTitle('Changed while focused');
  const external = await other.save();
  file.replace(external);
  endFocus();
  await assert.rejects(automatic, /changed outside/);
  assert.equal(file.writes(), 0);
  assert.deepEqual(file.bytes(), external);
  assert.equal(session.status, 'conflict');
});

test('backup failure leaves the source byte-for-byte unchanged and supports retry', async () => {
  const seed = await fixture();
  const file = memory(seed);
  let fail = true;
  const session = await TextSession.open(
    {
      ...file.store,
      backup: async (bytes) => {
        if (fail) {
          throw new Error('Disk full');
        }
        return file.store.backup(bytes);
      },
    },
    font,
  );
  session.setValue('Name', 'Pending');
  await assert.rejects(session.save(), /Disk full/);
  assert.deepEqual(file.bytes(), seed);
  assert.equal(file.writes(), 0);
  assert.equal(session.status, 'error');
  fail = false;
  await session.save();
  assert.equal(session.status, 'saved');
});

test('unsupported glyphs do not silently save missing-letter appearances', async () => {
  const seed = await fixture();
  const file = memory(seed);
  const session = await TextSession.open(file.store, font);
  session.setValue('Name', 'An emoji 😀');
  await assert.rejects(session.save(), /cannot render U\+1F600/);
  assert.deepEqual(file.bytes(), seed);
  assert.equal(session.dirty, true);
});

test('cropped rotated pages retain widget geometry and editable orientation', async () => {
  const pdf = await PDFDocument.create();
  const page = pdf.addPage([612, 792]);
  page.setCropBox(20, 20, 540, 720);
  page.setRotation(degrees(90));
  const file = memory(await pdf.save());
  const session = await TextSession.open(file.store, font);
  const box = session.add(1, [50, 200, 80, 440], 14, false, 90);
  session.setValue(box.name, 'Landscape answer');
  await session.save();
  const snapshot = await readTextPdf(file.bytes());
  assert.deepEqual(snapshot.pages[0], [20, 20, 560, 740]);
  assert.deepEqual(snapshot.fields[0]?.widgets[0], {
    page: 1,
    rect: [50, 200, 80, 440],
    rotation: 90,
  });
  const output = await PDFDocument.load(file.bytes());
  assert.equal(output.getPages()[0]?.getRotation().angle, 90);
});

test('rejects read-only fields and documents with XFA or signature dictionaries', async () => {
  const bytes = await fixture();
  const file = memory(bytes);
  const session = await TextSession.open(file.store, font);
  assert.throws(() => session.setValue('Locked', 'No'), /not editable/);
  const xfa = await PDFDocument.load(bytes);
  xfa.catalog.lookup(PDFName.of('AcroForm'), PDFDict).set(PDFName.of('XFA'), PDFString.of('data'));
  await assert.rejects(readTextPdf(await xfa.save()), /XFA/);
  const signed = await PDFDocument.load(bytes);
  signed.context.register(signed.context.obj({ FT: 'Sig', ByteRange: [0, 10, 20, 30] }));
  await assert.rejects(readTextPdf(await signed.save()), /signature/);
});

test('shared autosave defers during active gestures, yields to new edits, checkpoints long bursts, and honors explicit saves', async () => {
  const seed = await fixture();
  const file = memory(seed);
  let draft: PdfDraft | null = null;
  let draftWrites = 0;
  let continueBackup!: () => void;
  let backupEntered!: () => void;
  let blockBackup = false;
  const session = await TextSession.open(
    {
      ...file.store,
      backup: async (bytes) => {
        if (blockBackup) {
          blockBackup = false;
          backupEntered();
          await new Promise<void>((resolve) => {
            continueBackup = resolve;
          });
        }
        return file.store.backup(bytes);
      },
      draft: {
        read: async () => draft && structuredClone(draft),
        write: async (value) => {
          draft = structuredClone(value);
          draftWrites++;
        },
        clear: async () => {
          draft = null;
        },
      },
    },
    font,
  );
  const detach = session.attachAutosave();
  try {
    // 1. Active gestures defer autosave until release + quiet period.
    const endGesture = session.beginGesture();
    session.setValue('Name', 'During gesture');
    session.scheduleAutosave(25, 10_000);
    await pause(60);
    assert.equal(file.writes(), 0);
    endGesture();
    await pause(70);
    assert.equal(file.writes(), 1);
    assert.equal((await readTextPdf(file.bytes())).fields[0]!.value, 'During gesture');

    // 2. A new edit arriving while automatic save is preparing causes it to yield
    // without overwriting the PDF, then commits once editing pauses.
    const entered = new Promise<void>((resolve) => {
      backupEntered = resolve;
    });
    blockBackup = true;
    session.setValue('Name', 'First pass');
    session.scheduleAutosave(15, 10_000);
    await entered;
    const midGesture = session.beginGesture();
    session.setValue('Name', 'Typed mid-save');
    continueBackup();
    await pause(40);
    assert.equal(file.writes(), 1, 'yielding autosave must not write stale bytes');
    assert.equal(session.status, 'unsaved');
    midGesture();
    await pause(60);
    assert.equal(file.writes(), 2);
    assert.equal((await readTextPdf(file.bytes())).fields[0]!.value, 'Typed mid-save');

    // 3. Continuous editing past checkpointMs writes a recovery draft between gestures.
    session.setValue('Name', 'Long session edit');
    session.scheduleAutosave(40, 0);
    await pause(15);
    assert(draftWrites > 0);
    assert.equal(file.writes(), 2);
    assert.equal((await readTextPdf(draft!.bytes)).fields[0]!.value, 'Long session edit');

    // 4. Explicit save cancels pending autosave and commits immediately.
    session.setValue('Name', 'Explicit commit');
    session.scheduleAutosave(500, 10_000);
    await session.save();
    assert.equal(file.writes(), 3);
    assert.equal(draft, null);
    assert.equal(session.status, 'saved');
  } finally {
    detach();
  }
});

test('autosave handles edits during draft cleanup, concurrent checkpoints during source write, continuous bursts, and gestures during baseline hashing', async () => {
  const seed = await fixture();
  const file = memory(seed);
  let draft: PdfDraft | null = null;
  let draftWrites = 0;
  let blockClear = false;
  let clearEntered!: () => void;
  let continueClear!: () => void;
  let blockWrite = false;
  let writeEntered!: () => void;
  let continueWrite!: () => void;
  const session = await TextSession.open(
    {
      ...file.store,
      write: async (bytes) => {
        if (blockWrite) {
          blockWrite = false;
          writeEntered();
          await new Promise<void>((resolve) => {
            continueWrite = resolve;
          });
        }
        return file.store.write(bytes);
      },
      draft: {
        read: async () => draft && structuredClone(draft),
        write: async (value) => {
          draft = structuredClone(value);
          draftWrites++;
        },
        clear: async () => {
          if (blockClear) {
            blockClear = false;
            clearEntered();
            await new Promise<void>((resolve) => {
              continueClear = resolve;
            });
          }
          draft = null;
        },
      },
    },
    font,
  );
  const detach = session.attachAutosave();
  try {
    // 1. An edit made while draft.clear() is pending still triggers autosave.
    const inClear = new Promise<void>((resolve) => {
      clearEntered = resolve;
    });
    blockClear = true;
    session.setValue('Name', 'Before clear');
    session.scheduleAutosave(15, 10_000);
    await inClear;
    session.setValue('Name', 'During clear');
    session.scheduleAutosave(15, 10_000);
    continueClear();
    await pause(80);
    assert.equal((await readTextPdf(file.bytes())).fields[0]!.value, 'During clear');
    assert.equal(session.status, 'saved');

    // 2. A concurrent checkpoint created during store.write() is re-baselined
    // after the source write so reopening before the follow-up save never conflicts.
    const inWrite = new Promise<void>((resolve) => {
      writeEntered = resolve;
    });
    blockWrite = true;
    session.setValue('Name', 'Writing old');
    session.scheduleAutosave(120, 10_000);
    await inWrite;
    session.setValue('Name', 'Newer checkpointed');
    await session.checkpoint();
    const writesBeforeRebaseline = draftWrites;
    continueWrite();
    while (draftWrites === writesBeforeRebaseline) {
      await setImmediate();
    }
    const reopened = await TextSession.open(
      {
        ...file.store,
        draft: {
          read: async () => draft && structuredClone(draft),
          write: async (value) => {
            draft = structuredClone(value);
          },
          clear: async () => {
            draft = null;
          },
        },
      },
      font,
    );
    assert.equal(reopened.status, 'unsaved');
    assert.equal(reopened.dirty, true);
    assert.equal(reopened.snapshot.fields[0]!.value, 'Newer checkpointed');
    await pause(180);
    assert.equal((await readTextPdf(file.bytes())).fields[0]!.value, 'Newer checkpointed');
    assert.equal(draft, null);

    // 3. Continuous edits across async ticks during serialization still write a checkpoint.
    draftWrites = 0;
    const writesBeforeBurst = file.writes();
    session.setValue('Name', 'Burst 1');
    session.scheduleAutosave(120, 0);
    for (let step = 2; step <= 5; step++) {
      await setImmediate();
      session.setValue('Name', `Burst ${step}`);
      session.scheduleAutosave(120, 0);
    }
    await pause(40);
    assert(draftWrites > 0, 'continuous typing must not starve periodic checkpoints');
    assert.equal(file.writes(), writesBeforeBurst);
    const burstDraft = draft as PdfDraft | null;
    assert(burstDraft !== null);
    assert.match((await readTextPdf(burstDraft.bytes)).fields[0]!.value, /^Burst /);

    // 4. A gesture starting during async baseline hashing defers draft.write() until released
    // on both the periodic checkpoint path and the idle autosave journal path.
    await session.save();
    for (const [label, delayMs, checkpointMs, minWaitMs] of [
      ['Burst hash gesture', 60, 0, 35],
      ['Idle hash gesture', 15, 10_000, 55],
    ] as const) {
      draftWrites = 0;
      const writesBefore = file.writes();
      const subtle = globalThis.crypto.subtle;
      const originalDigest = subtle.digest.bind(subtle);
      let releaseDuringHash: (() => void) | undefined;
      subtle.digest = (async (...args: Parameters<typeof subtle.digest>) => {
        if (!releaseDuringHash) {
          releaseDuringHash = session.beginGesture();
        }
        return originalDigest(...args);
      }) as typeof subtle.digest;
      try {
        session.setValue('Name', label);
        session.scheduleAutosave(delayMs, checkpointMs);
        await pause(minWaitMs);
        assert(releaseDuringHash, `${label}: expected baseline hash to run`);
        assert.equal(
          draftWrites,
          0,
          `${label}: gesture begun during hash must prevent draft write`,
        );
        assert.equal(file.writes(), writesBefore);
      } finally {
        subtle.digest = originalDigest;
        releaseDuringHash?.();
      }
      await pause(160);
      assert.equal((await readTextPdf(file.bytes())).fields[0]!.value, label);
    }

    // 5. An edit made inside an active gesture while store.write() is running (without an
    // explicit checkpoint) skips redundant draft writes and avoids a false conflict on reopen.
    const gestureWriteBlocked = new Promise<void>((resolve) => {
      writeEntered = resolve;
    });
    blockWrite = true;
    session.setValue('Name', 'Committed before gesture');
    session.scheduleAutosave(15, 10_000);
    await gestureWriteBlocked;
    const writesAtGestureStart = draftWrites;
    const pdfWritesAtGestureStart = file.writes();
    const endPausedGesture = session.beginGesture();
    session.setValue('Name', 'Deferred during write');
    session.scheduleAutosave(15, 10_000);
    continueWrite();
    await pause(50);
    assert.equal(draftWrites, writesAtGestureStart);
    assert.equal(file.writes(), pdfWritesAtGestureStart + 1);
    const reopenedDuringGesture = await TextSession.open(
      {
        ...file.store,
        draft: {
          read: async () => draft && structuredClone(draft),
          write: async (value) => {
            draft = structuredClone(value);
          },
          clear: async () => {
            draft = null;
          },
        },
      },
      font,
    );
    assert.equal(reopenedDuringGesture.status, 'saved');
    assert.equal(reopenedDuringGesture.snapshot.fields[0]!.value, 'Committed before gesture');
    endPausedGesture();
    await pause(120);
    assert.equal((await readTextPdf(file.bytes())).fields[0]!.value, 'Deferred during write');
    assert.equal(draft, null);

    // 6. Explicit save re-baselines a verified pending checkpoint before attempting
    // to serialize a newer edit whose unsupported glyph throws.
    const badGlyphWriteBlocked = new Promise<void>((resolve) => {
      writeEntered = resolve;
    });
    blockWrite = true;
    session.setValue('Name', 'Explicit A');
    const explicitSave = session.save();
    await badGlyphWriteBlocked;
    session.setValue('Name', 'Checkpointed B');
    await session.checkpoint();
    session.setValue('Name', 'Invalid \u{1F600}');
    continueWrite();
    await assert.rejects(explicitSave, /cannot render U\+1F600/);
    const recoveredB = await TextSession.open(
      {
        ...file.store,
        draft: {
          read: async () => draft && structuredClone(draft),
          write: async (value) => {
            draft = structuredClone(value);
          },
          clear: async () => {
            draft = null;
          },
        },
      },
      font,
    );
    assert.equal(recoveredB.status, 'unsaved');
    assert.equal(recoveredB.snapshot.fields[0]!.value, 'Checkpointed B');

    // 7. A gesture begun during the post-write re-baseline hash(output) defers draft.write()
    // until gesture release, then immediately re-baselines cleanly before follow-up autosave.
    session.setValue('Name', 'Clean baseline');
    await session.save();
    const rebaselineBlocked = new Promise<void>((resolve) => {
      writeEntered = resolve;
    });
    blockWrite = true;
    session.setValue('Name', 'Auto A');
    session.scheduleAutosave(15, 10_000);
    await rebaselineBlocked;
    session.setValue('Name', 'Auto B');
    await session.checkpoint();
    const writesBeforeRebaselineGesture = draftWrites;
    const subtle = globalThis.crypto.subtle;
    const originalDigest = subtle.digest.bind(subtle);
    let releaseRebaselineGesture: (() => void) | undefined;
    let triggerGestureOnNextHash = false;
    subtle.digest = (async (...args: Parameters<typeof subtle.digest>) => {
      if (triggerGestureOnNextHash && !releaseRebaselineGesture) {
        triggerGestureOnNextHash = false;
        releaseRebaselineGesture = session.beginGesture();
      }
      return originalDigest(...args);
    }) as typeof subtle.digest;
    try {
      triggerGestureOnNextHash = true;
      continueWrite();
      await pause(50);
      assert(releaseRebaselineGesture, 'expected post-write re-baseline hash to run');
      assert.equal(draftWrites, writesBeforeRebaselineGesture);
    } finally {
      subtle.digest = originalDigest;
    }
    releaseRebaselineGesture!();
    while (draftWrites === writesBeforeRebaselineGesture) {
      await setImmediate();
    }
    const reopenedAfterGesture = await TextSession.open(
      {
        ...file.store,
        draft: {
          read: async () => draft && structuredClone(draft),
          write: async (value) => {
            draft = structuredClone(value);
          },
          clear: async () => {
            draft = null;
          },
        },
      },
      font,
    );
    assert.equal(reopenedAfterGesture.status, 'unsaved');
    assert.equal(reopenedAfterGesture.snapshot.fields[0]!.value, 'Auto B');
    await pause(120);
    assert.equal((await readTextPdf(file.bytes())).fields[0]!.value, 'Auto B');
    assert.equal(draft, null);

    // 8. When autosave defers re-baselining a checkpoint during an active gesture and a queued
    // explicit save throws on a newer invalid edit, reopening during the held gesture recovers
    // the checkpoint without conflict.
    const handoffBlocked = new Promise<void>((resolve) => {
      writeEntered = resolve;
    });
    blockWrite = true;
    session.setValue('Name', 'Handoff A');
    session.scheduleAutosave(15, 10_000);
    await handoffBlocked;
    session.setValue('Name', 'Handoff B');
    await session.checkpoint();
    const releaseHandoffGesture = session.beginGesture();
    try {
      session.setValue('Name', 'Invalid \u{1F600}');
      continueWrite();
      const queuedSave = session.save();
      await assert.rejects(queuedSave, /cannot render U\+1F600/);
      const recoveredDuringGesture = await TextSession.open(
        {
          ...file.store,
          draft: {
            read: async () => draft && structuredClone(draft),
            write: async (value) => {
              draft = structuredClone(value);
            },
            clear: async () => {
              draft = null;
            },
          },
        },
        font,
      );
      assert.equal(recoveredDuringGesture.status, 'unsaved');
      assert.equal(recoveredDuringGesture.snapshot.fields[0]!.value, 'Handoff B');
    } finally {
      releaseHandoffGesture();
    }
    session.setValue('Name', 'Clean finish');
    await session.save();
  } finally {
    detach();
  }
});

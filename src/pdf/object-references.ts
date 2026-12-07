import { PDFArray, PDFDict, PDFRef, PDFStream } from 'pdf-lib';
import type { PDFDocument, PDFObject, PDFPage } from 'pdf-lib';

/** Follow actual PDF references, including appearance-stream resources. */
export function referencedObjects(pdf: PDFDocument, roots: (PDFObject | undefined)[]): Set<PDFRef> {
  const refs = new Set<PDFRef>();
  const visited = new Set<PDFObject>();
  const pending = [...roots];
  while (pending.length) {
    const object = pending.pop();
    if (!object || visited.has(object)) {
      continue;
    }
    visited.add(object);
    if (object instanceof PDFRef) {
      refs.add(object);
      pending.push(pdf.context.lookup(object));
    } else if (object instanceof PDFStream) {
      pending.push(object.dict);
    } else if (object instanceof PDFDict) {
      for (const value of object.values()) {
        pending.push(value);
      }
    } else if (object instanceof PDFArray) {
      for (const value of object.asArray()) {
        pending.push(value);
      }
    }
  }
  return refs;
}

/** Only reclaim replaced appearances; preserve every still-referenced object. */
export function pruneReplacedObjects(pdf: PDFDocument, replaced: Set<PDFRef>): void {
  if (!replaced.size) {
    return;
  }
  const trailer = pdf.context.trailerInfo;
  const live = referencedObjects(pdf, [
    pdf.catalog,
    trailer.Root,
    trailer.Info,
    trailer.Encrypt,
    trailer.ID,
  ]);
  for (const ref of replaced) {
    if (!live.has(ref)) {
      pdf.context.delete(ref);
    }
  }
}

/**
 * Swap rewritten annotations into the page slots of the ones they replace, so saving an
 * edit keeps the stacking order. `written` is in stacking order: rewritten objects fill
 * their own slots unless their order changed (bring to front / send to back). Slots of
 * deleted annotations are removed and new annotations are appended.
 */
export function replaceAnnotations(
  touched: { page: PDFPage; dict: PDFDict; id: string }[],
  written: { page: PDFPage; ref: PDFRef; id: string }[],
): void {
  const pages = new Set(touched.map((entry) => entry.page));
  const placed = new Set<{ page: PDFPage; ref: PDFRef; id: string }>();
  for (const page of pages) {
    const annotations = page.node.Annots();
    if (!annotations) {
      continue;
    }
    const slots = new Map<string, number>();
    for (const entry of touched) {
      if (entry.page !== page) {
        continue;
      }
      for (let i = 0; i < annotations.size(); i++) {
        if (annotations.lookup(i) === entry.dict) {
          slots.set(entry.id, i);
          break;
        }
      }
    }
    const kept = written.filter((item) => item.page === page && slots.has(item.id));
    const keptSlots = kept.map((item) => slots.get(item.id)!).sort((a, b) => a - b);
    kept.forEach((item, index) => {
      annotations.set(keptSlots[index]!, item.ref);
      placed.add(item);
    });
    const used = new Set(keptSlots);
    const removed = [...slots.values()].filter((slot) => !used.has(slot)).sort((a, b) => b - a);
    for (const slot of removed) {
      annotations.remove(slot);
    }
  }
  for (const item of written) {
    if (!placed.has(item)) {
      item.page.node.addAnnot(item.ref);
    }
  }
}

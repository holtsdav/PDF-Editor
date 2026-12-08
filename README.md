# PDF Editor

Write, fill answers, highlight and draw on PDFs without leaving Obsidian. Edit in PDF tabs, notes and pop-out windows.

### Write and fill answers

<img src="assets/demos/text-and-answers.gif" alt="Add text and fill detected answer lines" width="480">

Click an editable form field to type, or add your own text box. Adjust font, size, color and alignment. Added text boxes also support letter and line spacing: drag a spacing value to adjust it, or click to type a number.

Use **Detect answer lines** to find places to type on worksheets. Longer answers can wrap across consecutive lines.

Fill checkboxes, radio buttons, dropdowns and list boxes in PDF forms. Text boxes support bulleted and numbered lists: **Ctrl/Cmd + Shift + 8** or **7**, and **Tab** / **Shift + Tab** to indent.

### Draw and highlight

<img src="assets/demos/ink-and-shapes.gif" alt="Draw, highlight and hold for shapes" width="480">

Draw with the pen or highlighter, then select a mark to move or resize it. Hold **Shift** while dragging a corner to keep its proportions. Press **Escape** to cancel a drag.

Select printed text to highlight, underline or strike it through, optionally with a comment. Press the button again to remove it. Add notes with the Note tool. The Shape tool draws rectangles, ellipses, lines and arrows. Paste a picture with **Ctrl/Cmd + V** or insert one from the toolbar. Highlights, notes, shapes and pictures are saved as standard PDF annotations that other PDF readers show, and highlights and notes made in other apps can be edited too.

**Show highlights and comments** opens a sidebar listing them by page. **Export highlights and comments to a note** writes them to a note with page links.

Every color palette includes a custom color picker, and line thickness and text size accept any value. Right-click an object, a group or an empty spot for cut, copy, paste, arrange, align, rotate, lock and color options. Tooltips show each tool's shortcut, and every tool is a command you can assign a hotkey.

Enable **Snap to text** in the highlighter options to follow printed text. When text is unavailable, highlighting falls back to freehand. Optional drawing assistance smooths strokes and snaps held lines and shapes.

### Edit inside your notes

<img src="assets/demos/embeds-and-popouts.gif" alt="Edit PDFs in notes and pop-out windows" width="480">

Work in Reading view, Live Preview or a separate PDF window. Scrolling continues into the surrounding note when you reach the PDF's edge.

PDFs open in Obsidian's own viewer by default, so viewer plugins such as PDF++ keep working. Switch editing on for a PDF with the pencil button in its tab header, the file menu or the command palette, or turn on **Open every PDF in PDF Editor** in the settings. Installs updated from earlier versions keep opening PDFs in the editor.

Select printed text to copy it. Zoom with the viewer controls or **Cmd/Ctrl + wheel**, and use **Fit width** to reset; pages stay centred while zooming. The left and right arrow keys turn whole pages. Undo and redo are shared across views of the same PDF.

## Get started

1. Download `main.js`, `manifest.json` and `styles.css` from the [latest release](https://github.com/holtsdav/PDF-Editor/releases/latest).
2. Put them in `<your vault>/.obsidian/plugins/pdf-editor/`.
3. Enable **PDF Editor** under **Settings → Community plugins**.

Requires **Obsidian 1.13.7+**, desktop only. Windows support is unverified.

**Beta:** Keep backups, edit each PDF in only one app or device at a time, and wait for **Saved** and sync before switching. Existing printed text cannot be rewritten. Encrypted PDFs, XFA forms and documents containing signature fields are not supported for editing.

[MIT license](LICENSE) · [Third-party credits and licenses](THIRD_PARTY_NOTICES.txt)

## Changelog

### 0.9.0

- Fill checkboxes, radio buttons, dropdowns and list boxes in PDF forms.
- Highlight, underline and strike through printed text, with comments; add notes; list and export highlights and comments to a note.
- Draw rectangles, ellipses, lines and arrows, and paste or insert pictures, all saved as standard PDF annotations.
- Bulleted and numbered lists in text boxes, a right-click menu, a reorganized toolbar, commands for every tool and custom colors and sizes everywhere.
- PDFs open in Obsidian's viewer by default (existing installs keep the editor); switch per PDF or in the settings.
- Form choices, markup, shapes, pictures, lists and the reworked menus build on contributions by Milan Daniel Larsen ([@milousparks](https://github.com/milousparks), #37–#40).

### 0.8.3

- Kept drawing, typing and autosave responsive on larger PDFs by deferring autosave during active pen strokes and IME composition, removing redundant save verification reads and speeding up recovery draft I/O.
- Improved compatibility with PDFs containing zero-offset index entries, hybrid or compressed cross-reference streams, indirect stream lengths, wide footer gaps and missing footers.
- Kept retired objects absent and rejected unverifiable stream lengths or malformed indexes before writing.

### 0.8.2

- Text alignment, letter spacing and line spacing with compact controls.
- Resizable drawings and optional highlighter snapping to text.
- Improved zoom, scrolling, printed-text selection and shared undo/redo.
- Better handling of large PDFs.
- Loading fixes for PDFs saved by Apple Preview and other editors, including incremental updates and empty object indexes.
- Optional Trash cleanup for imported originals, off by default.

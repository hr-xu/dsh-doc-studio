/**
 * Tiny zero-dependency PDF 1.4 generator for the offline Playground mock adapter.
 * Produces a valid, selectable Helvetica PDF rendering the `.tex` prose lines so
 * PDF.js TextLayer selection & mock SyncTeX work end-to-end without a real TeX host.
 */

function escapePdfString(text: string): string {
  // Keep printable ASCII so standard PDF Type1 Helvetica renders cleanly without custom font embedding
  const ascii = text
    .replace(/[^\x20-\x7E]/g, " ")
    .replace(/\\/g, "\\\\")
    .replace(/\(/g, "\\(")
    .replace(/\)/g, "\\)");
  return ascii;
}

/** Convert raw `.tex` source into clean readable lines for the offline mock PDF. */
function extractPreviewLines(tex: string): Array<{ text: string; heading: boolean; sourceLine: number }> {
  const out: Array<{ text: string; heading: boolean; sourceLine: number }> = [];
  const rawLines = tex.split("\n");
  for (let i = 0; i < rawLines.length; i++) {
    const raw = rawLines[i]!.replace(/(^|[^\\])%.*/, "$1").trim();
    if (!raw) continue;
    if (/^\\(?:documentclass|usepackage|begin\{document\}|end\{document\}|label|bibliographystyle|bibliography)/.test(raw)) continue;
    const sec = /^\\(?:sub)?section\*?\{([^}]+)\}/.exec(raw);
    if (sec?.[1]) {
      out.push({ text: sec[1].trim(), heading: true, sourceLine: i + 1 });
      continue;
    }
    const clean = raw
      .replace(/\\(?:textbf|textit|emph|textsc|texttt|cite|ref|eqref)\{([^}]*)\}/g, "$1")
      .replace(/\\(?:begin|end)\{[^}]*\}/g, "")
      .replace(/\s+/g, " ")
      .trim();
    if (!clean) continue;
    // Wrap at ~76 chars so each line stays comfortably inside Letter margins
    for (let pos = 0; pos < clean.length; pos += 76) {
      out.push({ text: clean.slice(pos, pos + 76), heading: false, sourceLine: i + 1 });
    }
  }
  if (out.length === 0) {
    out.push({ text: "Empty LaTeX document", heading: false, sourceLine: 1 });
  }
  return out.slice(0, 42);
}

export interface MockPdfOutput {
  bytes: Uint8Array;
  /** Map from 1-based source line -> normalized top-left PdfRect on page 1. */
  lineRects: Map<number, { x: number; y: number; w: number; h: number }>;
}

/** Generate a real single-page PDF 1.4 with selectable text + exact line geometry for mock SyncTeX. */
export function buildMockPdfFromTex(tex: string): MockPdfOutput {
  const pageW = 612;
  const pageH = 792;
  const marginX = 72;
  let cursorY = 720;
  const lines = extractPreviewLines(tex);
  const lineRects = new Map<number, { x: number; y: number; w: number; h: number }>();

  const streamOps: string[] = [];
  streamOps.push("BT");
  for (const item of lines) {
    const fontSize = item.heading ? 15 : 11;
    const leading = item.heading ? 24 : 16;
    if (item.heading && cursorY < 715) cursorY -= 8;
    if (cursorY < 60) break;
    const fontRef = item.heading ? "/F2" : "/F1";
    streamOps.push(`${fontRef} ${fontSize} Tf`);
    streamOps.push(`1 0 0 1 ${marginX} ${cursorY} Tm`);
    streamOps.push(`(${escapePdfString(item.text)}) Tj`);

    if (!lineRects.has(item.sourceLine)) {
      const topPt = pageH - cursorY - fontSize;
      lineRects.set(item.sourceLine, {
        x: marginX / pageW,
        y: Math.max(0, topPt / pageH),
        w: Math.min(0.76, Math.max(0.18, (item.text.length * fontSize * 0.52) / pageW)),
        h: (fontSize + 4) / pageH,
      });
    }
    cursorY -= leading;
  }
  streamOps.push("ET");
  const contentStream = streamOps.join("\n");

  const objects: string[] = [
    "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
    "2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n",
    `3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pageW} ${pageH}] /Resources << /Font << /F1 4 0 R /F2 5 0 R >> >> /Contents 6 0 R >>\nendobj\n`,
    "4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n",
    "5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>\nendobj\n",
    `6 0 obj\n<< /Length ${contentStream.length} >>\nstream\n${contentStream}\nendstream\nendobj\n`,
  ];

  const header = "%PDF-1.4\n";
  const offsets: number[] = [0];
  let body = header;
  for (const obj of objects) {
    offsets.push(body.length);
    body += obj;
  }
  const xrefOffset = body.length;
  body += `xref\n0 ${objects.length + 1}\n`;
  body += "0000000000 65535 f \n";
  for (let i = 1; i <= objects.length; i++) {
    body += `${String(offsets[i]!).padStart(10, "0")} 00000 n \n`;
  }
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;

  const bytes = new TextEncoder().encode(body);
  return { bytes, lineRects };
}

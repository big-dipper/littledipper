/**
 * A plain PDF of some text: how an emailed bill with no attachment is kept as a document (see emailIn.ts). Letter
 * size, Helvetica, wrapped lines, as many pages as it needs. No dependencies: a PDF this simple is a few objects.
 * Characters Helvetica's standard encoding can't show become "?".
 */
const W = 612, H = 792, M = 54, SIZE = 10.5, LEAD = 14, TITLE = 15;
const PER_LINE = 92; // characters per line at this size, near enough for wrapping
const ROWS = Math.floor((H - 2 * M - 30) / LEAD);

/** WinAnsi: what Helvetica can show without an embedded font. */
/** Close stand-ins for common characters Helvetica can't show. */
const SWAP: Record<string, string> = { '→': '->', '←': '<-', '↔': '<->', '⇒': '=>', '✓': 'v', '✔': 'v', '★': '*', '\u2009': ' ', '\u202f': ' ', '\u200b': '', '\u200c': '', '\u200d': '', '\ufeff': '', '≥': '>=', '≤': '<=' };
function ansi(input: string) {
  const s = [...input].map((ch) => SWAP[ch] ?? ch).join('');
  const map: Record<string, number> = { '€': 0x80, '‚': 0x82, '„': 0x84, '…': 0x85, '‘': 0x91, '’': 0x92, '“': 0x93, '”': 0x94, '•': 0x95, '–': 0x96, '—': 0x97, '™': 0x99 };
  const out: number[] = [];
  for (const ch of s) {
    const c = ch.codePointAt(0)!;
    if (map[ch]) out.push(map[ch]);
    else if (c >= 0x20 && c < 0x7f) out.push(c);
    else if (c >= 0xa0 && c <= 0xff) out.push(c);
    else if (ch === '\t') out.push(0x20);
    else out.push(0x3f);
  }
  return out;
}
const esc = (bytes: number[]) => bytes.map((b) => (b === 0x28 || b === 0x29 || b === 0x5c ? `\\${String.fromCharCode(b)}` : b < 0x20 || b > 0x7e ? `\\${b.toString(8).padStart(3, '0')}` : String.fromCharCode(b))).join('');

function wrap(text: string): string[] {
  const out: string[] = [];
  for (const raw of text.replace(/\r\n?/g, '\n').split('\n')) {
    let line = raw.replace(/\s+$/, '');
    if (!line) { out.push(''); continue; }
    while (line.length > PER_LINE) {
      const cut = line.lastIndexOf(' ', PER_LINE);
      const at = cut > PER_LINE / 2 ? cut : PER_LINE;
      out.push(line.slice(0, at));
      line = line.slice(at).replace(/^ /, '');
    }
    out.push(line);
  }
  // No more than two blank lines in a row (HTML emails turned to text have many).
  return out.filter((l, i, a) => l !== '' || a[i - 1] !== '' || a[i - 2] !== '');
}

export function textPdf(title: string, lines: string[] | string): Buffer {
  const body = wrap(Array.isArray(lines) ? lines.join('\n') : lines).slice(0, ROWS * 40); // at most 40 pages
  const pages: string[][] = [];
  for (let i = 0; i < Math.max(body.length, 1); i += ROWS) pages.push(body.slice(i, i + ROWS));

  const objs: string[] = [];
  const add = (s: string) => { objs.push(s); return objs.length; };
  const catalog = add(''); const tree = add(''); const font = add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const bold = add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>');
  const kids: number[] = [];
  pages.forEach((rows, n) => {
    let y = H - M;
    const ops: string[] = ['BT'];
    if (n === 0) { ops.push(`/F2 ${TITLE} Tf ${M} ${y - TITLE} Td (${esc(ansi(title.slice(0, 90)))}) Tj ET BT`); y -= TITLE + 16; }
    ops.push(`/F1 ${SIZE} Tf ${LEAD} TL ${M} ${y - SIZE} Td`);
    for (const r of rows) ops.push(`(${esc(ansi(r))}) Tj T*`);
    ops.push('ET', `BT /F1 8 Tf ${W - M - 40} ${M / 2} Td (${n + 1} / ${pages.length}) Tj ET`);
    const stream = ops.join('\n');
    const content = add(`<< /Length ${Buffer.byteLength(stream, 'latin1')} >>\nstream\n${stream}\nendstream`);
    kids.push(add(`<< /Type /Page /Parent ${tree} 0 R /MediaBox [0 0 ${W} ${H}] /Resources << /Font << /F1 ${font} 0 R /F2 ${bold} 0 R >> >> /Contents ${content} 0 R >>`));
  });
  objs[catalog - 1] = `<< /Type /Catalog /Pages ${tree} 0 R >>`;
  objs[tree - 1] = `<< /Type /Pages /Kids [${kids.map((k) => `${k} 0 R`).join(' ')}] /Count ${kids.length} >>`;

  let pdf = '%PDF-1.4\n';
  const offsets: number[] = [];
  objs.forEach((o, i) => { offsets.push(Buffer.byteLength(pdf, 'latin1')); pdf += `${i + 1} 0 obj\n${o}\nendobj\n`; });
  const xref = Buffer.byteLength(pdf, 'latin1');
  pdf += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
  pdf += `trailer\n<< /Size ${objs.length + 1} /Root ${catalog} 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf, 'latin1');
}

// Small PDF files written by hand: good ones, broken ones, and ones that try to use up the memory (CONTRACTS §26.8).
import { deflateSync } from 'node:zlib';

/** Object 1 is the catalog; the others follow. */
export function pdf(objects: string[], trailer = ''): string {
  const at: number[] = [];
  let out = '%PDF-1.7\n';
  objects.forEach((o, i) => { at.push(out.length); out += `${i + 1} 0 obj\n${o}\nendobj\n`; });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${at.map((a) => `${String(a).padStart(10, '0')} 00000 n \n`).join('')}`;
  return `${out}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R ${trailer} >>\nstartxref\n${xref}\n%%EOF`;
}
export const stream = (data: string, dict = '') => `<< /Length ${data.length} ${dict} >>\nstream\n${data}\nendstream`;
/** Compressed `times` times. */
export function packed(data: Buffer, dict = '', times = 1): string {
  let b = data;
  for (let i = 0; i < times; i++) b = deflateSync(b, { level: 9 });
  return stream(b.toString('latin1'), `/Filter [${'/FlateDecode '.repeat(times)}] ${dict}`);
}

const HELVETICA = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>';
export const TEXT = 'BT /F1 24 Tf 20 120 Td (Invoice 1042) Tj ET 1 0 0 rg 20 40 100 30 re f';
/** One page; `more`: objects 6, 7, … */
export function onePage(content: string, { box = '0 0 300 200', page = '', resources = '', font = HELVETICA, more = [], trailer = '' }: {
  box?: string; page?: string; resources?: string; font?: string; more?: string[]; trailer?: string;
} = {}): string {
  return pdf(['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    `<< /Type /Page /Parent 2 0 R /MediaBox [${box}] ${page} /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> ${resources} >> >>`,
    content, font, ...more], trailer);
}
/** The same small page `n` times. */
export const manyPages = (n: number): string => pdf(['<< /Type /Catalog /Pages 2 0 R >>', `<< /Type /Pages /Kids [${'3 0 R '.repeat(n)}] /Count ${n} >>`,
  '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>', stream(TEXT), HELVETICA]);

export const encrypted = onePage(stream(TEXT), {
  more: [`<< /Filter /Standard /V 2 /R 3 /Length 128 /P -44 /O <${'ab'.repeat(32)}> /U <${'cd'.repeat(32)}> >>`],
  trailer: `/Encrypt 6 0 R /ID [<${'01'.repeat(16)}> <${'01'.repeat(16)}>]`,
});
/** A font that relies on a character map the reader has to bring along. */
export const japanese = onePage(stream('BT /F1 24 Tf 20 120 Td <3042304430463048> Tj ET'), {
  font: '<< /Type /Font /Subtype /Type0 /BaseFont /HeiseiMin-W3 /Encoding /UniJIS-UCS2-H /DescendantFonts [6 0 R] >>',
  more: ['<< /Type /Font /Subtype /CIDFontType0 /BaseFont /HeiseiMin-W3 /CIDSystemInfo << /Registry (Adobe) /Ordering (Japan1) /Supplement 2 >> /FontDescriptor 7 0 R >>',
    '<< /Type /FontDescriptor /FontName /HeiseiMin-W3 /Flags 4 /FontBBox [0 0 1000 1000] /ItalicAngle 0 /Ascent 800 /Descent -200 /CapHeight 700 /StemV 80 >>'],
});
/** 3 KB that ask for 10^12 rectangles: each form draws the next one ten times. */
export const formsBomb = onePage(stream('/X0 Do'), {
  resources: '/XObject << /X0 6 0 R >>',
  more: Array.from({ length: 13 }, (_, i) => (i === 12
    ? stream('0 0 10 10 re f', '/Type /XObject /Subtype /Form /BBox [0 0 300 200]')
    : stream(`/X${i + 1} Do `.repeat(10), `/Type /XObject /Subtype /Form /BBox [0 0 300 200] /Resources << /XObject << /X${i + 1} ${i + 7} 0 R >> >>`))),
});
/** `n` gray pictures of `side`² pixels on one page, a few KB each; `mask`: the size of their masks. */
export function pictures(n: number, side: number, mask?: number): string {
  const picture = (px: number, dict = '') => packed(Buffer.alloc(Math.min(px * px, 1000)), `/Type /XObject /Subtype /Image /Width ${px} /Height ${px} /ColorSpace /DeviceGray /BitsPerComponent 8 ${dict}`, 2);
  return onePage(stream(Array.from({ length: n }, (_, i) => `q 100 0 0 100 ${i} 0 cm /I${i} Do Q`).join('\n')), {
    resources: `/XObject << ${Array.from({ length: n }, (_, i) => `/I${i} ${i + 6} 0 R`).join(' ')} >>`,
    more: [...Array.from({ length: n }, () => picture(side, mask ? `/SMask ${n + 6} 0 R` : '')), ...(mask ? [picture(mask)] : [])],
  });
}

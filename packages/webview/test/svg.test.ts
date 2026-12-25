// CONTRACTS §25.2 / REVIEW-17 #1: SVGs of a few hundred bytes that add up to millions of elements are never drawn.
import { describe, expect, it } from 'vitest';
import { checkSvg, checkSvgBytes, SVG_MAX_COPIES } from '../src/svg';
import { TIME_SCALE } from './time-scale';

const svg = (inner: string, open = '<svg xmlns="http://www.w3.org/2000/svg">') => `${open}${inner}</svg>`;
/** `levels` groups, each made of `fan` times the one before. */
const nest = (levels: number, fan: number, first: string, level: (i: number, fan: number) => string) =>
  first + Array.from({ length: levels }, (_, i) => level(i + 1, fan)).join('');
const useBomb = (levels: number, fan: number, ref = (i: number) => `href="#u${i}"`) =>
  svg(`<defs>${nest(levels, fan, '<rect id="u0"/>', (i) => `<g id="u${i}">${`<use ${ref(i - 1)}/>`.repeat(fan)}</g>`)}</defs><use ${ref(levels)}/>`);

const REPEATS = /repeats its own parts/;
const UNCHECKED = /can't be checked/;
const BROKEN = /damaged or not complete/;

describe('checkSvg', () => {
  it('lets ordinary files through, and counts what they repeat', () => {
    expect(checkSvg(svg('<rect width="9" height="9"/>'))).toEqual({ copies: 0 });
    // Icons and charts: a symbol used several times (matplotlib draws each letter that way).
    expect(checkSvg(svg(`<defs><g id="a"><path d="M0 0h9"/></g></defs>${'<use xlink:href="#a"/>'.repeat(300)}`))).toEqual({ copies: 600 });
    const real = `\ufeff<?xml version="1.0" encoding="utf-8"?>\n<!-- Generator: x <use> -->\n<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd">\n${
      svg(`<style type="text/css"><![CDATA[ .st0{fill:url(#g1);} .st1{clip-path:url(#c);} #x > .a{fill:#fff} @font-face{src:url(data:font/woff;base64,AA)} ]]></style>
        <linearGradient id="g1"><stop offset="0" stop-color="#fff"/><stop offset="1"/></linearGradient><clipPath id="c"><rect width='9' height='9'/></clipPath>
        <g class="st1"><path class="st0" d="M0 0L9 9z"/><text x="1">a &amp; b &#169; &gt; c</text><image href="data:image/png;base64,iVBORw0KGgo="/></g>
        <path id="p" d="M0 0"><animate attributeName="d" values="M0 0;M1 1"/><animate attributeName="fill" values="#fff;#000"/></path><a href="#p"><path d="M1 1"/></a>`)}\n`;
    expect(checkSvg(real)).toEqual({ copies: 2 });
  });

  it('refuses groups that repeat groups, however few elements it takes (REVIEW-17 #1)', () => {
    expect(checkSvg(useBomb(6, 10)).problem).toMatch(REPEATS);
    expect(checkSvg(useBomb(14, 3)).problem).toMatch(REPEATS); // 43 <use>, 4.8 million elements
    expect(checkSvg(useBomb(30, 2)).problem).toMatch(REPEATS);
    expect(checkSvg(useBomb(3, 10)).copies).toBeLessThan(SVG_MAX_COPIES);
  });

  it('finds the reference however it is written', () => {
    for (const ref of [
      (i: number) => `xlink:href="#u${i}"`, (i: number) => `href=' #u${i} '`, (i: number) => `href="&#35;u${i}"`, (i: number) => `href="&#x23;%75${i}"`,
      (i: number) => `href="#&#10;u&#9;${i}"`, (i: number) => `href="other.svg#u${i}"`,
    ]) expect(checkSvg(useBomb(6, 10, ref)).problem, ref(1)).toMatch(REPEATS);
    expect(checkSvg(useBomb(6, 10).replaceAll('<use', '<s:use')).problem).toMatch(REPEATS);
    // An id that can't be compared for sure.
    expect(checkSvg(useBomb(6, 6).replaceAll('id="u4"', 'id="u,4"').replaceAll('"#u4"', '"#u,4"')).problem).toMatch(UNCHECKED);
  });

  it('refuses the same with markers, masks, clip paths and patterns, as attributes, styles and style sheets', () => {
    const by: Record<string, (i: number, fan: number) => string> = {
      mask: (i, fan) => `<mask id="m${i}">${`<rect mask="url(#m${i - 1})"/>`.repeat(fan)}</mask>`,
      'clip-path': (i, fan) => `<clipPath id="m${i}">${`<rect style="clip-path: url('#m${i - 1}')"/>`.repeat(fan)}</clipPath>`,
      pattern: (i, fan) => `<pattern id="m${i}"><g fill="url(#m${i - 1})">${'<rect/>'.repeat(fan)}</g></pattern>`,
      marker: (i) => `<marker id="m${i}"><path marker-mid="url(#m${i - 1})" d="M0 0 L3 3 L1 2 L3 3 L1 2 L3 3"/></marker>`,
      'class': (i, fan) => `<style>.k${i}{mask:url(#m${i - 1})}</style><mask id="m${i}">${`<rect class="a k${i}"/>`.repeat(fan)}</mask>`,
      'any selector': (i, fan) => `<style>g > .k${i}{stroke:red;mask:url(#m${i - 1})</style><mask id="m${i}">${`<g><rect class="k${i}"/></g>`.repeat(fan)}</mask>`,
      'custom property': (i, fan) => `<mask id="m${i}"><g style="--m:url(#m${i - 1})">${'<rect style="mask:var(--m)"/>'.repeat(fan)}</g></mask>`,
      inherit: (i, fan) => `<mask id="m${i}"><g mask="url(#m${i - 1})">${'<rect mask="inherit"/>'.repeat(fan)}</g></mask>`,
    };
    for (const [name, level] of Object.entries(by)) {
      expect(checkSvg(svg(`${nest(8, 8, '<mask id="m0"><rect/></mask>', level)}<rect mask="url(#m8)"/>`)).problem, name).toMatch(REPEATS);
    }
    // What only looks like the end of a rule, or like a comment, hides nothing; nor does another way to write a word.
    const hidden: Record<string, (i: number, fan: number) => string> = {
      'a string with brackets': (i, fan) => `<style>.k${i}{content:"}.no{";mask:url(#m${i - 1})}</style><mask id="m${i}">${`<rect class="k${i}"/>`.repeat(fan)}</mask>`,
      'a comment with brackets': (i, fan) => `<style>.k${i}{/*}.no{*/mask:url(#m${i - 1})}</style><mask id="m${i}">${`<rect class="k${i}"/>`.repeat(fan)}</mask>`,
      'comment marks in strings': (i, fan) => `<style>.x{content:"/*"} .k${i}{mask:url(#m${i - 1})} .y{content:"*/"}</style><mask id="m${i}">${`<rect class="k${i}"/>`.repeat(fan)}</mask>`,
      'comment marks in a url': (i, fan) => `<style>.x{fill:url(a/*)} .k${i}{mask:url(#m${i - 1})} .y{fill:url(*/)}</style><mask id="m${i}">${`<rect class="k${i}"/>`.repeat(fan)}</mask>`,
      'an open comment in another sheet': (i, fan) => `<style>/*</style><style>.k${i}{mask:url(#m${i - 1})}</style><mask id="m${i}">${`<rect class="k${i}"/>`.repeat(fan)}</mask>`,
      'a sheet in pieces': (i, fan) => `<style>.k<![CDATA[${i}{mask:url(#]]>m${i - 1})}</style><mask id="m${i}">${`<rect class="k${i}"/>`.repeat(fan)}</mask>`,
      'a property behind a comment': (i, fan) => `<mask id="m${i}"><g style="fill:/*;mask:*/url(#p${i - 1})">${'<rect/>'.repeat(fan)}</g></mask><pattern id="p${i}"><use href="#m${i}"/></pattern>${i === 1 ? '<pattern id="p0"><rect/></pattern>' : ''}`,
      'inherit in character references': (i, fan) => `<mask id="m${i}"><g mask="url(#m${i - 1})">${'<rect mask="inher&#105;t"/>'.repeat(fan)}</g></mask>`,
      'a string over two lines': (i, fan) => `<mask id="m${i}"><g style="fill:'\n;mask:' url(#p${i - 1})">${'<rect/>'.repeat(fan)}</g></mask><pattern id="p${i}"><use href="#m${i}"/></pattern>${i === 1 ? '<pattern id="p0"><rect/></pattern>' : ''}`,
      'a link with a mask': (i, fan) => `<mask id="m${i}">${`<a mask="url(#m${i - 1})"><rect/></a>`.repeat(fan)}</mask>`,
    };
    for (const [name, level] of Object.entries(hidden)) {
      expect(checkSvg(svg(`${nest(8, 8, '<mask id="m0"><rect/></mask>', level)}<rect mask="url(#m8)"/>`)).problem, name).toMatch(REPEATS);
    }
    // One long path: the marker stands at each of its points.
    expect(checkSvg(svg(`<marker id="m"><rect/></marker><path d="M0 0${'h1'.repeat(30_000)}" marker-mid="url(#m)"/>`)).problem).toMatch(REPEATS);
  });

  it('refuses what it can\'t follow', () => {
    const nested = Buffer.from(useBomb(3, 10)).toString('base64');
    for (const [name, text] of Object.entries({
      entities: `<!DOCTYPE svg [<!ENTITY a "<use href='#b'/>">]>${svg('&a;')}`,
      'unknown entity': svg('<use href="&num;a"/>'),
      'an SVG inside': svg(`<image href="data:image/svg+xml;base64,${nested}"/>`),
      'an SVG inside, spelled oddly': svg(`<image href="DATA:image&#47;s&#10;vg+xml;base64,${nested}"/>`),
      'an SVG in CSS': svg(`<style>a{background:url("data:image/svg+xml;base64,${nested}")}</style>`),
      'CSS escapes': svg('<g id="a"/><rect style="mask:\\75rl(#a)"/>'), 'CSS escapes in a sheet': svg('<style>rect{mask:\\75rl(#a)}</style>'),
      'a damaged url': svg('<style>.x{fill:url(a")} .k{mask:url(#m)}</style>'),
      'elements in a sheet': svg('<style>.a{mask:url(#m<style/>1)}</style>'),
      'imported CSS': svg('<style>@import url(data:text/css,x);</style>'), 'linked CSS': `<?xml-stylesheet href="data:text/css,x"?>${svg('')}`,
      'XHTML link': svg('<foreignObject><link rel="stylesheet" href="data:text/css,x"/></foreignObject>'),
      'animated reference': svg('<g id="a"/><use href="#b"><set attributeName="href" to="#a"/></use>'),
      'animated class': svg('<rect><set attributeName="class" to="a"/></rect>'),
      'escape characters': svg('<\u001b(Buse/>'),
    })) expect(checkSvg(text).problem, name).toMatch(UNCHECKED);
    expect(checkSvgBytes(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(useBomb(6, 10), 'utf16le')])).problem).toMatch(UNCHECKED);
    expect(checkSvg(svg('<g id="a"><use href="#a"/></g>')).problem).toMatch(REPEATS);
    for (const text of ['', 'x', '<svg', '<svg>', '<svg><g></svg>', '<svg a=1/>', '<svg a="', '<svg/><svg/>', '</svg>', '<svg><!-- </svg>']) {
      expect(checkSvg(text).problem, text).toMatch(BROKEN);
    }
  });

  it('answers quickly whatever the text is', () => {
    const fill = (x: string, n = 1_000_000) => x.repeat(Math.floor(n / x.length));
    const started = performance.now();
    for (const text of [
      `<svg>${fill('<!--')}`, `<svg ${fill(' ')}`, `<svg ${fill('a')}`, `<svg a="${fill('&')}"/>`, `<svg a="${fill('#a')}"/>`, `<svg>${fill('<g>')}`,
      svg(`<style>${fill('a')}#(</style>`), svg(`<style>#(${fill('{')}</style>`), svg(`<style>#(${fill('/*')}</style>`),
      svg(`<style>${fill('a,', 500_000)}{fill:url(#a);${fill('x:#b;', 500_000)}}</style><g id="b"/>`),
      svg(`<style>*{${fill('x:(#b);', 500_000)}}</style><g id="b"/>${fill('<g/>', 500_000)}`),
      svg(fill('<g id="a" x="#a"/>')), svg(`<g id="u0"/>${Array.from({ length: 20_000 }, (_, i) => `<g id="u${i + 1}"><use href="#u${i}"/></g>`).join('')}`),
    ]) expect(() => checkSvg(text)).not.toThrow();
    expect(performance.now() - started).toBeLessThan(5000 * TIME_SCALE);
  });
});

// Inlines everything into one HTML file that works offline.
import { readFileSync as read, writeFileSync, readdirSync, mkdirSync } from 'node:fs';
import { deflateRawSync } from 'node:zlib';

const text = (p) => read(new URL(p, import.meta.url), 'utf8');
const script = (js) => js.replace(/<\/script/gi, '<\\/script').replace(/<!--/g, '<\\!--').replace(/\n?\/\/# sourceMappingURL=\S+/g, '');
const libs = ['@cantoo/pdf-lib/dist/pdf-lib.min.js', '@cantoo/fontkit/dist/fontkit.umd.min.js', 'fflate/umd/index.js',
  'jspdf/dist/jspdf.umd.min.js', 'svg2pdf.js/dist/svg2pdf.umd.min.js'];
const fonts = Object.fromEntries(readdirSync(new URL('fonts/', import.meta.url)).filter((f) => f.endsWith('.ttf'))
  .map((f) => [f.slice(0, -4), deflateRawSync(read(new URL('fonts/' + f, import.meta.url)), { level: 9 }).toString('base64')]));

const escape = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');
const packages = { 'pdf-lib': '@cantoo/pdf-lib', fontkit: '@cantoo/fontkit', fflate: 'fflate', jsPDF: 'jspdf', 'svg2pdf.js': 'svg2pdf.js' };
const licences = [
  ...Object.entries(packages).map(([name, p]) => {
    const file = readdirSync(new URL(`node_modules/${p}/`, import.meta.url)).find((f) => /^licen[cs]e/i.test(f));
    return [name, file ? text(`node_modules/${p}/${file}`) : text(`licences/${name}.txt`)];
  }),
  ...readdirSync(new URL('licences/', import.meta.url)).filter((f) => !(f.slice(0, -4) in packages)).map((f) => [f.slice(0, -4), text('licences/' + encodeURIComponent(f))]),
].map(([name, body]) => `<h3>${escape(name)}</h3><pre>${escape(body.trim())}</pre>`).join('\n');

const html = text('src/index.html')
  .replace('/*CSS*/', () => text('src/style.css'))
  .replace('<!--FORMAT-->', () => text('src/format.html'))
  .replace('<!--LICENCES-->', () => licences)
  .replace('<!--LIBS-->', () => libs.map((l) => `<script>${script(text('node_modules/' + l))}</script>`).join('\n'))
  .replace('/*FONTS*/', () => JSON.stringify(fonts))
  .replace('/*APP*/', () => script(['note', 'stroke', 'text', 'pdf', 'app'].map((f) => text(`src/${f}.js`)).join('\n')));
mkdirSync(new URL('dist/', import.meta.url), { recursive: true });
writeFileSync(new URL('dist/saber-to-pdf.html', import.meta.url), html);
console.log(`dist/saber-to-pdf.html ${(html.length / 1e6).toFixed(1)} MB`);

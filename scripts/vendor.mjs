// Only needed after changing a library version: copies libraries into public/vendor
// and rebuilds public/licences.html. Run: npm install && npm run vendor
import { copyFileSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';

const root = new URL('../', import.meta.url);
const path = (p) => new URL(p, root);
const text = (p) => readFileSync(path(p), 'utf8');

const libs = {
  'pdf-lib': ['@cantoo/pdf-lib', 'dist/pdf-lib.min.js'],
  fontkit: ['@cantoo/fontkit', 'dist/fontkit.umd.min.js'],
  fflate: ['fflate', 'umd/index.js'],
  jsPDF: ['jspdf', 'dist/jspdf.umd.min.js'],
  'svg2pdf.js': ['svg2pdf.js', 'dist/svg2pdf.umd.min.js'],
};
for (const [name, [pkg, file]] of Object.entries(libs)) {
  copyFileSync(path(`node_modules/${pkg}/${file}`), path(`public/vendor/${name.replace(/\.js$/, '')}.js`));
}

const escape = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');
const sections = [
  ...Object.entries(libs).map(([name, [pkg]]) => {
    const file = readdirSync(path(`node_modules/${pkg}/`)).find((f) => /^licen[cs]e/i.test(f));
    return [name, file ? text(`node_modules/${pkg}/${file}`) : text(`licences/${name}.txt`)];
  }),
  ...readdirSync(path('licences/')).filter((f) => !(f.slice(0, -4) in libs))
    .map((f) => [f.slice(0, -4), text(`licences/${encodeURIComponent(f)}`)]),
].map(([name, body]) => `<h3>${escape(name)}</h3>\n<pre>${escape(body.trim())}</pre>`).join('\n');

writeFileSync(path('public/licences.html'), `<!DOCTYPE html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Open-source licences</title>
<link rel="stylesheet" href="css/style.css">
<body>
<h1>Open-source licences</h1>
${sections}
</body>
</html>
`);

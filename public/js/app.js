// The page itself: choosing files, converting them one at a time, downloading.

const $ = (id) => document.getElementById(id);
const items = [];
let running = false;

for (const [family, file, weight] of [['Neucha', 'Neucha', 400], ['Atkinson', 'Atkinson', 400], ['Atkinson', 'AtkinsonSemiBold', 600]]) {
  const face = new FontFace(family, `url(fonts/${file}.ttf)`, { weight });
  face.load().then((f) => document.fonts.add(f)).catch(() => {});
}

// The scribble is drawn with the same stroke code the converter uses.
{
  const points = [];
  for (let i = 0; i <= 150; i++) {
    const t = i / 150, a = t * Math.PI * 9;
    points.push([12 + t * 330 + Math.sin(a) * 24, 46 - Math.cos(a) * (30 - t * 14) + t * 8, 0.45 + 0.4 * Math.sin(a + 1)]);
  }
  const ops = outlineToPath(strokeOutline({ points, size: 8, thinning: 0.6, smoothing: 0, streamline: 0.4, simulatePressure: false, taperStart: 30, taperEnd: 60, capStart: true, capEnd: true, complete: true }), true);
  $('ink').setAttribute('d', ops.split('\n').map((l) => { const p = l.split(' '), op = p.pop(); return (op === 'h' ? 'Z' : op.toUpperCase()) + p.join(' '); }).join(''));
}

const settings = () => ({ a4: $('size-a4').checked, paper: $('paper').checked, windows: $('text-windows').checked });
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const sizeText = (n) => (n < 1e6 ? `${Math.max(1, Math.round(n / 1e3))} KB` : `${(n / 1e6).toFixed(1)} MB`);
const fileName = (item) => item.name.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_') + '.pdf';

function render() {
  document.body.classList.toggle('has-files', items.length > 0);
  $('list').replaceChildren(...items.map((item) => {
    const li = document.createElement('li');
    const h = Object.assign(document.createElement('h2'), { textContent: item.name, title: item.name });
    const p = document.createElement('p');
    li.append(h);
    if (item.state === 'done') {
      li.append(Object.assign(document.createElement('a'), { href: item.url, download: fileName(item), textContent: 'Download PDF', ariaLabel: `Download ${fileName(item)}` }));
      p.textContent = [`${plural(item.pages, 'page')}, ${sizeText(item.bytes.length)}`, ...item.warnings].join('. ');
    } else if (item.state === 'error') { p.textContent = item.error; p.className = 'bad'; }
    else if (item.state === 'working') {
      li.append(Object.assign(document.createElement('progress'), { value: item.done ?? 0, max: item.total || 1, ariaLabel: `Converting ${item.name}` }));
      p.textContent = item.total ? `Page ${Math.min(item.done + 1, item.total)} of ${item.total}` : 'Reading';
    } else p.textContent = 'Waiting';
    li.append(p);
    return li;
  }));
  $('all').hidden = items.filter((i) => i.state === 'done').length < 2 || items.some((i) => i.state === 'working' || i.state === 'waiting');
}

async function run() {
  if (running) return;
  running = true;
  for (let item; (item = items.find((i) => i.state === 'waiting'));) {
    item.state = 'working'; item.total = 0; render();
    const mine = item.job = {};
    try {
      await fontsReady;
      const result = await noteToPdf({ main: item.main, assets: new Map(item.assets) }, {
        ...settings(), title: item.name, onProgress: (done, total) => { item.done = done; item.total = total; render(); },
      });
      if (item.job !== mine) continue; // options changed meanwhile
      Object.assign(item, result, { state: 'done', url: URL.createObjectURL(new Blob([result.bytes], { type: 'application/pdf' })) });
    } catch (e) {
      console.error(e);
      if (item.job === mine) Object.assign(item, { state: 'error', error: `This note couldn’t be converted: ${e.message}` });
    }
    render();
  }
  running = false;
}

async function addFiles(fileList) {
  const files = await Promise.all([...fileList].map(async (f) => ({ name: f.name, bytes: new Uint8Array(await f.arrayBuffer()) })));
  const { notes, rejected } = collectNotes(files);
  const taken = new Set(items.map((i) => i.name));
  for (const n of notes) {
    let name = n.name;
    for (let k = 2; taken.has(name); k++) name = `${n.name} (${k})`;
    taken.add(name);
    items.push({ ...n, name, state: 'waiting' });
  }
  for (const r of rejected) items.push({ name: r.name, state: 'error', error: r.error });
  render();
  run();
}

$('files').addEventListener('change', (e) => { addFiles(e.target.files); e.target.value = ''; });
$('options').addEventListener('submit', (e) => e.preventDefault());
$('options').addEventListener('change', () => {
  for (const item of items) {
    if (!item.main) continue;
    if (item.url) { URL.revokeObjectURL(item.url); item.url = null; }
    item.job = null; item.state = 'waiting';
  }
  render(); run();
});
$('download-all').addEventListener('click', () => {
  const files = Object.fromEntries(items.filter((i) => i.state === 'done').map((i) => [fileName(i), i.bytes]));
  const url = URL.createObjectURL(new Blob([fflate.zipSync(files, { level: 0 })], { type: 'application/zip' }));
  Object.assign(document.createElement('a'), { href: url, download: 'Saber notes.zip' }).click();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
});

// Text sits at slightly different heights in Saber for Windows; guess from this computer.
$(/win/i.test(navigator.userAgentData?.platform ?? navigator.platform) ? 'text-windows' : 'text-other').checked = true;

function showView() {
  const format = location.hash === '#format';
  $('convert').hidden = format; $('format').hidden = !format;
  for (const a of document.querySelectorAll('.views a')) a.toggleAttribute('aria-current', (a.hash === '#format') === format);
  document.title = format ? 'Inside a Saber file' : 'Saber to PDF';
  scrollTo(0, 0);
}
addEventListener('hashchange', showView);
showView();

// The "Inside a Saber file" page lives in its own file.
fetch('format.html')
  .then((r) => { if (!r.ok) throw new Error(r.status); return r.text(); })
  .then((html) => { $('format').outerHTML = html; showView(); })
  .catch((e) => { console.error(e); $('format').textContent = 'This page couldn’t be loaded.'; });

let depth = 0;
const over = (on) => document.body.classList.toggle('over', on);
addEventListener('dragenter', (e) => { e.preventDefault(); depth++; over(true); });
addEventListener('dragleave', () => { if (--depth <= 0) { depth = 0; over(false); } });
addEventListener('dragover', (e) => e.preventDefault());
addEventListener('drop', (e) => { e.preventDefault(); depth = 0; over(false); if (e.dataTransfer.files.length) addFiles(e.dataTransfer.files); });

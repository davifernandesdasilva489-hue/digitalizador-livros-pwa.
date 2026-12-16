import { chromium, firefox, webkit } from 'playwright';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const browserName = process.env.PLAYWRIGHT_BROWSER || 'firefox';
const browserTypes = { chromium, firefox, webkit };
const browserType = browserTypes[browserName];
if (!browserType) throw new Error('Navegador não suportado: ' + browserName);

const mime = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.txt': 'text/plain; charset=utf-8'
};
const server = createServer(async (req, res) => {
  try {
    const pathname = decodeURIComponent(new URL(req.url, 'http://127.0.0.1').pathname);
    const requested = pathname.endsWith('/') ? pathname + 'index.html' : pathname;
    const file = path.resolve(root, '.' + requested);
    if (!file.startsWith(root + path.sep)) throw new Error('Caminho inválido');
    const body = await readFile(file);
    res.writeHead(200, { 'content-type': mime[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-store' });
    res.end(body);
  } catch {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('Not found');
  }
});

let browser;
try {
  await new Promise(resolve => server.listen(4174, '127.0.0.1', resolve));
  browser = await browserType.launch({ headless: true });
  const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 390, height: 844 } });
  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', error => pageErrors.push(error.message));
  await page.goto('http://127.0.0.1:4174/', { waitUntil: 'networkidle' });
  if (await page.title() !== 'Digitalizador de Livros') throw new Error('Título da aplicação não foi carregado.');
  await page.waitForFunction(() => {
    const button = document.querySelector('#newProjectButton');
    return button && !button.disabled;
  }, null, { timeout: 15000 });
  await page.locator('#newProjectButton').click();
  await page.locator('#newProjectDialog').evaluate(el => { if (!el.open) el.showModal(); });
  await page.locator('#newTitleInput').fill('TESTE DE COMPATIBILIDADE');
  await page.locator('#newProjectForm button[type="submit"]').click();
  await page.waitForFunction(() => document.querySelector('#workspaceTitle')?.textContent === 'TESTE DE COMPATIBILIDADE', null, { timeout: 15000 });

  // Gera um PNG válido com o próprio motor gráfico do navegador.
  // Um PNG de 1x1 byte-baseado é pequeno, mas pode disparar diferenças
  // de persistência de Blob/File entre implementações WebKit.
  const pngDataUrl = await page.evaluate(async () => {
    const canvas = document.createElement('canvas');
    canvas.width = 320;
    canvas.height = 240;
    const context = canvas.getContext('2d');
    context.fillStyle = '#fff';
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.fillStyle = '#111';
    context.font = '24px sans-serif';
    context.fillText('Teste de armazenamento local', 12, 48);
    return canvas.toDataURL('image/png');
  });
  const png = Buffer.from(pngDataUrl.split(',')[1], 'base64');
  await page.evaluate(() => {
    const input = document.querySelector('#photoInput');
    window.__photoChangeSnapshot = null;
    input.addEventListener('change', () => {
      window.__photoChangeSnapshot = Array.from(input.files || []).map(file => ({
        name: file.name, type: file.type, size: file.size
      }));
    }, { once: true });
  });
  await page.locator('#photoInput').setInputFiles({
    name: 'pagina-1.png',
    mimeType: 'image/png',
    buffer: png
  });
  try {
    await page.locator('.page-item').waitFor({ state: 'visible', timeout: 15000 });
  } catch (error) {
    const diagnostic = await page.evaluate(errorMessages => ({
      toast: document.querySelector('#toast')?.textContent,
      pageCount: document.querySelectorAll('.page-item').length,
      editorVisible: !document.querySelector('#pageEditor')?.classList.contains('hidden'),
      dialogOpen: document.querySelector('#messageDialog')?.open,
      dialogTitle: document.querySelector('#messageTitle')?.textContent,
      dialogBody: document.querySelector('#messageBody')?.textContent,
      fileChangeSnapshot: window.__photoChangeSnapshot,
      pageErrors: errorMessages
    }), pageErrors);
    throw new Error('Importação de imagem não criou uma página: ' + JSON.stringify(diagnostic) + '; ' + error.message);
  }
  await page.waitForFunction(() => {
    const image = document.querySelector('#pagePreview');
    return image && image.complete && image.naturalWidth > 0;
  }, null, { timeout: 15000 });

  await page.reload({ waitUntil: 'networkidle' });
  await page.locator('.project-card').filter({ hasText: 'TESTE DE COMPATIBILIDADE' }).click();
  await page.locator('.page-item').waitFor({ state: 'visible', timeout: 15000 });
  const persisted = await page.evaluate(async () => {
    const request = indexedDB.open('digitalizador-livros-local', 5);
    const db = await new Promise((resolve, reject) => {
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const projects = await new Promise((resolve, reject) => {
      const query = db.transaction('projects').objectStore('projects').getAll();
      query.onsuccess = () => resolve(query.result);
      query.onerror = () => reject(query.error);
    });
    db.close();
    const project = projects.find(item => item.title === 'TESTE DE COMPATIBILIDADE');
    const page = project?.pages[0];
    return Boolean(project && (
      (page?.imageBuffer instanceof ArrayBuffer && page.imageBuffer.byteLength > 0) ||
      (page?.imageBlob instanceof Blob && page.imageBlob.size > 0)
    ));
  });
  if (!persisted) throw new Error('A página com imagem não persistiu no IndexedDB após recarregar.');
  if (pageErrors.length) throw new Error('Erros JavaScript: ' + pageErrors.join(' | '));
  console.log('PASS: ' + browserName + ' abriu o app, criou projeto, importou imagem e preservou o IndexedDB em viewport mobile.');
  await context.close();
} catch (error) {
  console.error('FALHA NO TESTE ' + browserName + ':', error);
  process.exitCode = 1;
} finally {
  if (browser) await browser.close();
  await new Promise(resolve => server.close(resolve));
}

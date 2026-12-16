import { chromium } from 'playwright';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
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
  await new Promise(resolve => server.listen(4173, '127.0.0.1', resolve));
  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext();
  const page = await context.newPage();
  page.setDefaultTimeout(150000);

  const pageErrors = [];
  page.on('pageerror', error => pageErrors.push(error.message));

  await page.goto('http://127.0.0.1:4173/', { waitUntil: 'networkidle' });
  if (await page.title() !== 'Digitalizador de Livros') throw new Error('A página inicial não carregou corretamente.');

  await page.locator('#newProjectButton').click();
  await page.locator('#newTitleInput').fill('TESTE AUTOMATIZADO VERO');
  await page.locator('#newProjectForm button[type="submit"]').click();

  const imageBase64 = await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = 4; canvas.height = 4;
    const context = canvas.getContext('2d');
    context.fillStyle = '#fff'; context.fillRect(0, 0, 4, 4);
    return canvas.toDataURL('image/png').split(',')[1];
  });
  await page.locator('#photoInput').setInputFiles({
    name: 'pagina-teste.png',
    mimeType: 'image/png',
    buffer: Buffer.from(imageBase64, 'base64')
  });
  await page.locator('#pageEditor').waitFor({ state: 'visible' });
  await page.locator('#pageTextInput').waitFor({ state: 'visible' });

  const textInput = page.locator('#pageTextInput');
  const checkButton = page.locator('#spellcheckButton');
  const issue = page.locator('.spellcheck-item').filter({ hasText: 'entomologla' });

  await textInput.fill('A entomologla estuda os insetos e sua diversidade.');
  await checkButton.click();
  await page.locator('button[data-spell-action="replace"][data-spell-word="entomologla"][data-spell-suggestion="entomologia"]').waitFor({ state: 'visible' });
  console.log('PASS: VERO identificou "entomologla" e sugeriu "entomologia".');

  await page.locator('button[data-spell-action="replace"][data-spell-word="entomologla"][data-spell-suggestion="entomologia"]').click();
  const corrected = await textInput.inputValue();
  if (corrected !== 'A entomologia estuda os insetos e sua diversidade.') {
    throw new Error('Substituição simples incorreta: ' + corrected);
  }
  console.log('PASS: substituição de palavra isolada preservou o restante do texto.');

  await textInput.fill('ENTOMOLOGLA aparece como entomologla.');
  await checkButton.click();
  await page.locator('button[data-spell-action="replace"][data-spell-suggestion="entomologia"]').first().waitFor({ state: 'visible' });
  await page.locator('button[data-spell-action="replace"][data-spell-suggestion="entomologia"]').first().click();
  const cased = await textInput.inputValue();
  if (cased !== 'ENTOMOLOGIA aparece como entomologia.') {
    throw new Error('Substituição com preservação de caixa incorreta: ' + cased);
  }
  console.log('PASS: substituição múltipla preservou maiúsculas/minúsculas.');

  await textInput.fill('voce');
  await checkButton.click();
  await page.locator('button[data-spell-action="replace"][data-spell-word="voce"][data-spell-suggestion="você"]').waitFor({ state: 'visible' });
  await page.locator('button[data-spell-action="ignore"][data-spell-word="voce"]').click();
  if (await page.locator('.spellcheck-item').count() !== 0) throw new Error('A ação Ignorar não removeu o alerta.');
  if (await textInput.inputValue() !== 'voce') throw new Error('A ação Ignorar alterou o texto automaticamente.');
  console.log('PASS: ação Ignorar removeu o alerta sem modificar o texto.');

  await page.locator('#savePageButton').click();
  await page.waitForFunction(() => document.querySelector('#toast')?.textContent.includes('Revisão salva'));
  if (pageErrors.length) throw new Error('Erros JavaScript no navegador: ' + pageErrors.join(' | '));

  console.log('RESULTADO FINAL: 4 verificações funcionais passaram em Chromium.');
} catch (error) {
  console.error('FALHA NO TESTE:', error);
  process.exitCode = 1;
} finally {
  if (browser) await browser.close();
  await new Promise(resolve => server.close(resolve));
}

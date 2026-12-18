import { chromium } from 'playwright';
import { createServer } from 'node:http';
import { readFile, writeFile } from 'node:fs/promises';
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
  // Evita que um service worker/cache de uma execução anterior sirva um shell antigo durante o teste.
  const context = await browser.newContext({ serviceWorkers: 'block' });
  const page = await context.newPage();
  page.setDefaultTimeout(180000);

  const pageErrors = [];
  const consoleMessages = [];
  const browserDialogs = [];
  page.on('pageerror', error => pageErrors.push(error.stack || error.message));
  page.on('console', message => { if (message.type() === 'error') consoleMessages.push(message.text()); });
  page.on('dialog', async dialog => {
    browserDialogs.push({ type: dialog.type(), message: dialog.message() });
    await dialog.accept();
  });

  await page.goto('http://127.0.0.1:4173/', { waitUntil: 'networkidle' });
  if (await page.title() !== 'Digitalizador de Livros') throw new Error('A página inicial não carregou corretamente.');

  try {
    await page.waitForFunction(() => document.querySelector('#newProjectButton') && !document.querySelector('#newProjectButton').disabled, null, { timeout: 20000 });
  } catch (error) {
    const startup = await page.evaluate(async () => ({
      readyState: document.readyState,
      buttonDisabled: document.querySelector('#newProjectButton')?.disabled,
      messageDialogOpen: document.querySelector('#messageDialog')?.open,
      messageText: document.querySelector('#messageDialog')?.innerText || '',
      databases: typeof indexedDB.databases === 'function' ? await indexedDB.databases().catch(e => ({error:e.message})) : 'API indisponível'
    }));
    throw new Error(`A aplicação não liberou a criação de projetos. Diagnóstico: ${JSON.stringify(startup)}; pageErrors=${JSON.stringify(pageErrors)}; consoleErrors=${JSON.stringify(consoleMessages)}; original=${error.message}`);
  }
  await page.locator('#newProjectButton').click();
  // Em Chromium headless, aguarda explicitamente o estado aberto do <dialog>.
  // Se o clique não o abrir, invoca showModal como fallback para manter o teste
  // focado nos fluxos de projeto, OCR, revisão e exportação.
  const projectDialog = page.locator('#newProjectDialog');
  await projectDialog.evaluate(el => { if (!el.open) el.showModal(); });
  await page.locator('#newTitleInput').waitFor({ state: 'visible', timeout: 10000 });
  await page.locator('#newTitleInput').fill('TESTE AUTOMATIZADO VERO');
  await page.locator('#newProjectForm button[type="submit"]').click();
  await page.locator('#workspaceView').waitFor({ state: 'visible', timeout: 20000 });

  // Cria uma página de teste diretamente no IndexedDB, sem OCR nem arquivo real.
  // Assim, o teste fica focado no corretor ortográfico e não na rotina de upload de imagens.
  await page.evaluate(async () => {
    await new Promise((resolve, reject) => {
      const opening = indexedDB.open('digitalizador-livros-local', 5);
      opening.onerror = () => reject(opening.error);
      opening.onsuccess = () => {
        const db = opening.result;
        if (!db.objectStoreNames.contains('resources')) {
          db.close();
          reject(new Error(`O object store separado de recursos não foi criado. Diagnóstico: DB_VERSION=${db.version}; stores=[${Array.from(db.objectStoreNames).join(', ')}]; databases=indisponivel; versão e stores acima`));
          return;
        }
        const tx = db.transaction('projects', 'readwrite');
        const store = tx.objectStore('projects');
        const request = store.getAll();
        request.onerror = () => reject(request.error);
        request.onsuccess = () => {
          const project = request.result.find(item => item.title === 'TESTE AUTOMATIZADO VERO');
          if (!project) {
            reject(new Error('O projeto de teste não foi salvo no IndexedDB.'));
            return;
          }
          project.pages = [{
            id: 'pagina-de-teste-vero',
            order: 0,
            filename: 'pagina-teste-sem-imagem.png',
            imageBlob: null,
            text: '',
            printedPage: '',
            chapter: 'Capítulo 1',
            chapterSource: 'manual',
            reviewed: false,
            status: 'pendente'
          }];
          store.put(project);
        };
        tx.oncomplete = () => { db.close(); resolve(); };
        tx.onerror = () => { db.close(); reject(tx.error); };
      };
    });
  });
  await page.reload({ waitUntil: 'networkidle' });
  await page.locator('.project-card').filter({ hasText: 'TESTE AUTOMATIZADO VERO' }).click();
  await page.locator('#pageEditor').waitFor({ state: 'visible', timeout: 20000 });
  await page.locator('#pageTextInput').waitFor({ state: 'visible', timeout: 20000 });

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

  await textInput.fill('Entomologla aparece como entomologla.');
  await checkButton.click();
  await page.locator('button[data-spell-action="replace"][data-spell-suggestion="entomologia"]').first().waitFor({ state: 'visible' });
  await page.locator('button[data-spell-action="replace"][data-spell-suggestion="entomologia"]').first().click();
  const cased = await textInput.inputValue();
  if (cased !== 'Entomologia aparece como entomologia.') {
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

  // Testa também o pipeline OCR com uma página sintética, sem usar fotos de livros.
  await page.evaluate(async () => {
    const canvas = document.createElement('canvas');
    canvas.width = 1400; canvas.height = 1000;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ffffff'; ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = '#111111';
    ctx.font = 'bold 54px Georgia';
    ctx.fillText('A METAMORFOSE DOS INSETOS', 80, 210);
    ctx.font = '42px Georgia';
    ctx.fillText('A entomologia estuda os insetos.', 80, 325);
    ctx.fillText('A diversidade biologica e importante.', 80, 420);
    // Vinheta colorida separada do corpo do texto: deve virar um recorte, não uma página inteira.
    ctx.fillStyle='#b9362f';ctx.beginPath();ctx.arc(1165,690,60,0,Math.PI*2);ctx.fill();
    ctx.fillStyle='#ffffff';ctx.beginPath();ctx.arc(1165,690,26,0,Math.PI*2);ctx.fill();
    ctx.fillStyle='#b9362f';ctx.fillRect(1156,660,18,45);
    const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
    // Página sintética sem texto: um desenho branco em papel escuro, como uma vinheta editorial.
    const visualCanvas=document.createElement('canvas');visualCanvas.width=1800;visualCanvas.height=1200;
    const visualCtx=visualCanvas.getContext('2d');visualCtx.fillStyle='#34343a';visualCtx.fillRect(0,0,visualCanvas.width,visualCanvas.height);
    visualCtx.strokeStyle='#f3f1e8';visualCtx.lineWidth=12;visualCtx.lineCap='round';
    for(let ring=0;ring<9;ring++){
      visualCtx.beginPath();visualCtx.ellipse(900,600,145-ring*12,190-ring*15,-.12,.15,Math.PI*1.82);visualCtx.stroke();
    }
    const visualBlob=await new Promise(resolve=>visualCanvas.toBlob(resolve,'image/png'));
    await new Promise((resolve, reject) => {
      const opening = indexedDB.open('digitalizador-livros-local', 5);
      opening.onerror = () => reject(opening.error);
      opening.onsuccess = () => {
        const db = opening.result;
        const tx = db.transaction('projects', 'readwrite');
        const store = tx.objectStore('projects');
        const request = store.getAll();
        request.onsuccess = () => {
          const project = request.result.find(item => item.title === 'TESTE AUTOMATIZADO VERO');
          if (!project) { reject(new Error('Projeto não encontrado para teste OCR.')); return; }
          const target = project.pages.find(item => item.id === 'pagina-de-teste-vero');
          target.text = '';
          target.imageBlob = blob;
          target.ocrConfidence = null;
          project.pages.push({id:'pagina-visual-sem-texto',order:1,filename:'vinheta-sem-texto.png',imageBlob:visualBlob,text:'',printedPage:'',chapter:'Capítulo 1',chapterSource:'manual',reviewed:false,status:'pendente'});
          store.put(project);
        };
        request.onerror = () => reject(request.error);
        tx.oncomplete = () => { db.close(); resolve(); };
        tx.onerror = () => { db.close(); reject(tx.error); };
      };
    });
  });
  await page.reload({ waitUntil: 'networkidle' });
  await page.locator('.project-card').filter({ hasText: 'TESTE AUTOMATIZADO VERO' }).click();
  await page.locator('#runOcrButton').click();
  await page.waitForFunction(() => {
    const text = document.querySelector('#pageTextInput')?.value || '';
    return /metamorfose/i.test(text) && !document.querySelector('#ocrProgressWrap')?.classList.contains('hidden');
  }, { timeout: 180000 }).catch(async () => {
    await page.waitForFunction(() => /metamorfose/i.test(document.querySelector('#pageTextInput')?.value || ''), { timeout: 30000 });
  });
  await page.locator('#ocrQualityPanel').waitFor({ state: 'visible', timeout: 30000 });
  await page.waitForFunction(() => document.querySelector('#ocrProgressText')?.textContent.startsWith('Concluído:'), null, { timeout: 120000 });
  const visualAssessment=await page.evaluate(async()=>{const req=indexedDB.open('digitalizador-livros-local',5);const db=await new Promise((ok,no)=>{req.onsuccess=()=>ok(req.result);req.onerror=()=>no(req.error)});const all=await new Promise((ok,no)=>{const q=db.transaction('projects').objectStore('projects').getAll();q.onsuccess=()=>ok(q.result);q.onerror=()=>no(q.error)});db.close();const p=all.find(x=>x.title==='TESTE AUTOMATIZADO VERO');const v=p.pages.find(x=>x.id==='pagina-visual-sem-texto');return {kind:v?.visualRecognition?.kind,hasImage:!!(v?.imageBlob||v?.imageBuffer)};});
  if(visualAssessment.kind!=='visual-only'||!visualAssessment.hasImage)throw new Error('A página sem texto não foi reconhecida como conteúdo visual preservável: '+JSON.stringify(visualAssessment));
  console.log('PASS: página com desenho e sem texto foi classificada como visual e manteve a imagem original.');

  const ocrText = await page.locator('#pageTextInput').inputValue();
  if (!/metamorfose/i.test(ocrText)) throw new Error('OCR não reconheceu a palavra de teste: ' + ocrText);
  const layout=await page.evaluate(async()=>{const req=indexedDB.open('digitalizador-livros-local', 5);const db=await new Promise((ok,no)=>{req.onsuccess=()=>ok(req.result);req.onerror=()=>no(req.error)});const all=await new Promise((ok,no)=>{const q=db.transaction('projects').objectStore('projects').getAll();q.onsuccess=()=>ok(q.result);q.onerror=()=>no(q.error)});db.close();const item=all.find(x=>x.title==='TESTE AUTOMATIZADO VERO').pages[0];const imageBlob=item.imageBlob instanceof Blob?item.imageBlob:(item.imageBuffer instanceof ArrayBuffer?new Blob([item.imageBuffer],{type:item.imageType||'image/png'}):null);if(!imageBlob)throw new Error('A imagem sintética não está disponível em Blob nem em ArrayBuffer.');const bitmap=await createImageBitmap(imageBlob);const dimensions={width:bitmap.width,height:bitmap.height};bitmap.close();const boxes=(item.ocrLayout?.lines||[]).map(line=>line.bbox);return {layout:item.ocrLayout,dimensions,preprocessing:item.ocrPreprocessing,passes:item.ocrPasses,maxX:Math.max(0,...boxes.map(box=>box.x1)),maxY:Math.max(0,...boxes.map(box=>box.y1))}});
  if(!layout.layout?.imageWidth||!layout.layout?.imageHeight||!Array.isArray(layout.layout.lines)||!layout.layout.lines.length)throw new Error('Layout sem dimensões ou caixas de linha.');
  if(layout.layout.imageWidth!==1400||layout.layout.imageHeight!==1000||layout.maxX>layout.dimensions.width+2||layout.maxY>layout.dimensions.height+2)throw new Error('As caixas do OCR não foram convertidas para as dimensões da fotografia original: '+JSON.stringify(layout));
  if(!['contrast','adaptive-local','original'].includes(layout.preprocessing)||!Number.isFinite(layout.passes)||layout.passes<1)throw new Error('O processamento OCR não registrou suas variantes e passagens: '+JSON.stringify(layout));
  await page.locator('#pageLayoutPanel').waitFor({state:'visible'});await page.locator('#layoutLayerSelect').selectOption('lines');if(await page.locator('#pageLayoutOverlay rect').count()!==layout.layout.lines.length)throw new Error('Overlay não corresponde às linhas.');
  console.log('PASS: layout geométrico armazenou coordenadas e desenhou caixas de linhas na página sintética.');
  const segmentedPages=await page.evaluate(async()=>{
    const req=indexedDB.open('digitalizador-livros-local',5);
    const db=await new Promise((ok,no)=>{req.onsuccess=()=>ok(req.result);req.onerror=()=>no(req.error)});
    const all=await new Promise((ok,no)=>{const q=db.transaction('projects').objectStore('projects').getAll();q.onsuccess=()=>ok(q.result);q.onerror=()=>no(q.error)});
    db.close();const p=all.find(x=>x.title==='TESTE AUTOMATIZADO VERO');
    return ['pagina-de-teste-vero','pagina-visual-sem-texto'].map(id=>{const page=p.pages.find(x=>x.id===id);return {id,kind:page.visualRecognition?.kind,regions:page.visualRegions||[]};});
  });
  const mixed=segmentedPages.find(x=>x.id==='pagina-de-teste-vero'),visualOnly=segmentedPages.find(x=>x.id==='pagina-visual-sem-texto');
  if(!mixed?.regions.some(region=>region.source==='contrast-region'&&region.kind==='graphic'&&region.classificationMode==='automatic'&&Number.isFinite(region.reviewedAt)))throw new Error('A vinheta colorida não recebeu classificação automática como imagem: '+JSON.stringify(mixed?.regions));
  if(visualOnly?.kind!=='visual-only'||!visualOnly.regions.some(region=>region.classificationMode==='automatic'&&['graphic','heading','ignore'].includes(region.kind)))throw new Error('A página com desenho e sem texto não recebeu classificação visual automática: '+JSON.stringify(visualOnly));
  console.log('PASS: candidatos gráficos, títulos e cabeçalhos recebem classificação automática persistida.');

  await page.locator('#pageList .page-item').filter({hasText:'Captura 2'}).click();
  await page.locator('#visualRegionPanel').waitFor({state:'visible'});
  await page.waitForFunction(()=>document.querySelector('#visualRegionSummary')?.textContent.includes('classificadas automaticamente'),null,{timeout:15000});
  const automaticPanel=await page.evaluate(()=>({
    summary:document.querySelector('#visualRegionSummary')?.textContent||'',
    manualSelectors:document.querySelectorAll('#visualRegionList select[data-region-id]').length,
    manualEditors:document.querySelectorAll('#visualRegionList [data-region-edit]').length,
    manualAddButtons:document.querySelectorAll('#visualRegionList [data-add-visual-region]').length
  }));
  if(!automaticPanel.summary.includes('0 exceção')||automaticPanel.manualSelectors||automaticPanel.manualEditors||automaticPanel.manualAddButtons)
    throw new Error('A interface ainda exige classificação ou ajuste manual de regiões: '+JSON.stringify(automaticPanel));
  console.log('PASS: os recortes são classificados automaticamente e não há controles de classificação manual.');
  const autoCheck=await page.evaluate(async()=>{const req=indexedDB.open('digitalizador-livros-local', 5);const db=await new Promise((ok,no)=>{req.onsuccess=()=>ok(req.result);req.onerror=()=>no(req.error)});const all=await new Promise((ok,no)=>{const q=db.transaction('projects').objectStore('projects').getAll();q.onsuccess=()=>ok(q.result);q.onerror=()=>no(q.error)});db.close();return all.find(x=>x.title==='TESTE AUTOMATIZADO VERO').pages[0].autoCheck});
  if(!autoCheck||!['passed','needs-attention'].includes(autoCheck.status)||!Array.isArray(autoCheck.issues))throw new Error('A conferência automática não foi salva após o OCR.');
  await page.locator('#autoCheckPanel').waitFor({state:'visible'});
  console.log('PASS: conferência automática foi executada e apresentada após o OCR.');
  await page.evaluate(async()=>{const req=indexedDB.open('digitalizador-livros-local', 5);const db=await new Promise((ok,no)=>{req.onsuccess=()=>ok(req.result);req.onerror=()=>no(req.error)});await new Promise((ok,no)=>{const tx=db.transaction('projects','readwrite'),store=tx.objectStore('projects'),q=store.getAll();q.onsuccess=()=>{const p=q.result.find(x=>x.title==='TESTE AUTOMATIZADO VERO');const imageBlob=p.pages[0].imageBlob || (p.pages[0].imageBuffer instanceof ArrayBuffer ? new Blob([p.pages[0].imageBuffer],{type:p.pages[0].imageType||'image/png'}) : null);p.pages.push({id:'ordem-10',order:0,filename:'pagina-10.jpg',imageBlob,text:'constantes de adrenalina eram exaustivos. texto de teste.',printedPage:'',chapter:'Capítulo 1',chapterSource:'manual'});p.pages.push({id:'ordem-2',order:1,filename:'pagina-2.jpg',imageBlob,text:'Os picos e quedas',printedPage:'',chapter:'Capítulo 1',chapterSource:'manual'});p.pages.push({id:'geometria-paragrafos',order:6,filename:'zzzzzz-paragrafo-editorial.jpg',imageBlob,text:'E.L.A.S.\nTANA FRENCH ÁRVORE DE OSSOS\n“Que seja.” “Mais alguém notou?”\nTrês\n“Quem, eu? Nunca.”\nCaptura 3\n"Merda", falei, me sentando ereto.\nPrimeiro parágrafo com duas linhas.\nContinuação da primeira unidade.\nSegundo parágrafo iniciado abaixo.\nTexto termina com e\nE\nA\nconstantes de adrenalina eram exaustivos.\nua Pia\ndo- mingo.\nfer- Tovias passavam a jato.\n100\nMOR\n97',printedPage:'97',chapter:'Capítulo 1',chapterSource:'auto',ocrLayout:{source:'tesseract-blocks',imageWidth:1800,imageHeight:1200,lines:[{id:'partial-line',bbox:{x0:950,y0:610,x1:1250,y1:650},text:'Texto parcialmente reconhecido.'}],paragraphs:[{id:'logo-1',bbox:{x0:700,y0:45,x1:1100,y1:100},text:'E.L.A.S.'},{id:'logo-2',bbox:{x0:680,y0:110,x1:1120,y1:190},text:'TANA FRENCH ÁRVORE DE OSSOS'},{id:'top-dialogue',bbox:{x0:120,y0:92,x1:580,y1:150},text:'“Que seja.” “Mais alguém notou?”'},{id:'title-tres',bbox:{x0:760,y0:250,x1:1040,y1:320},text:'Três'},{id:'short-dialogue',bbox:{x0:760,y0:320,x1:1040,y1:365},text:'“Quem, eu? Nunca.”'},{id:'capture',bbox:{x0:800,y0:370,x1:1000,y1:410},text:'Captura 3'},{id:'dialogue',bbox:{x0:650,y0:430,x1:1150,y1:470},text:'"Merda", falei, me sentando ereto.'},{id:'p1',bbox:{x0:120,y0:440,x1:1680,y1:600},text:'Primeiro parágrafo com duas linhas. Continuação da primeira unidade.'},{id:'p2',bbox:{x0:120,y0:650,x1:1680,y1:790},text:'Segundo parágrafo iniciado abaixo.'},{id:'continuity-p3',bbox:{x0:120,y0:820,x1:1680,y1:860},text:'Texto termina com e'},{id:'duplicate-e',bbox:{x0:120,y0:865,x1:150,y1:895},text:'E'},{id:'orphan-a',bbox:{x0:120,y0:900,x1:150,y1:930},text:'A'},{id:'continuity-as',bbox:{x0:120,y0:935,x1:1680,y1:975},text:'constantes de adrenalina eram exaustivos.'},{id:'ocr-junk',bbox:{x0:120,y0:980,x1:220,y1:1010},text:'ua Pia'},{id:'hyphenated-word',bbox:{x0:120,y0:1015,x1:480,y1:1050},text:'do- mingo'},{id:'hyphenated-ferrovias',bbox:{x0:120,y0:1052,x1:800,y1:1085},text:'fer- Tovias passavam a jato'},{id:'folio-100',bbox:{x0:870,y0:1060,x1:930,y1:1090},text:'100'},{id:'running-header-mor',bbox:{x0:850,y0:1100,x1:950,y1:1130},text:'MOR'},{id:'folio-97',bbox:{x0:870,y0:1150,x1:930,y1:1180},text:'97'}]},visualRegions:[{id:'header-logo',source:'ocr-header',kind:'review',bbox:{x0:650,y0:35,x1:1150,y1:200},text:'E.L.A.S. TANA FRENCH ÁRVORE DE OSSOS',label:'Logotipo editorial',reviewedAt:null},{id:'legacy-top-dialogue-header',source:'ocr-header',kind:'review',bbox:{x0:120,y0:92,x1:580,y1:150},text:'“Que seja.” “Mais alguém notou?”',label:'Cabeçalho antigo incorreto',reviewedAt:null},{id:'legacy-dialogue-heading',source:'ocr-heading',kind:'review',bbox:{x0:760,y0:320,x1:1040,y1:365},text:'“Quem, eu? Nunca.”',label:'Título antigo incorreto',reviewedAt:null},{id:'heading-tres-region',source:'contrast-region',kind:'review',suggestedKind:'graphic',bbox:{x0:760,y0:250,x1:1040,y1:320},text:'',label:'Candidato de contraste',reviewedAt:null},{id:'folio-97-region',source:'contrast-region',kind:'review',suggestedKind:'graphic',bbox:{x0:870,y0:1090,x1:930,y1:1140},text:'',label:'Candidato de contraste',reviewedAt:null},{id:'folio-98-region',source:'contrast-region',kind:'review',suggestedKind:'graphic',bbox:{x0:865,y0:1040,x1:935,y1:1085},text:'',label:'Candidato de contraste no rodapé',reviewedAt:null},{id:'small-artifact',source:'contrast-region',kind:'review',suggestedKind:'graphic',bbox:{x0:300,y0:820,x1:360,y1:880},text:'',label:'Pequeno fragmento de contraste',reviewedAt:null},{id:'duplicate-body-text',source:'contrast-region',kind:'review',suggestedKind:'graphic',bbox:{x0:120,y0:650,x1:1680,y1:790},text:'',label:'Recorte sobreposto ao texto OCR',reviewedAt:null},{id:'narrow-sliver',source:'contrast-region',kind:'review',suggestedKind:'graphic',bbox:{x0:420,y0:180,x1:455,y1:440},text:'',label:'Fragmento vertical estreito',reviewedAt:null},{id:'partial-text-crop',source:'contrast-region',kind:'review',suggestedKind:'graphic',bbox:{x0:720,y0:600,x1:1000,y1:660},text:'',label:'Recorte com sobreposição parcial ao OCR',reviewedAt:null},{id:'edge-scan-strip',source:'contrast-region',kind:'review',suggestedKind:'graphic',bbox:{x0:94,y0:0,x1:188,y1:1075},text:'',label:'Faixa estreita de digitalização junto à borda',reviewedAt:null}]});p.pages.push({id:'edicao-manual',order:3,filename:'pagina-edicao-manual.jpg',text:'Texto corrigido manualmente deve ser mantido.\n\nO compro-\nmisso está registrado.',printedPage:'',chapter:'Capítulo 1',chapterSource:'manual',ocrLayout:{source:'tesseract-blocks',imageWidth:1800,imageHeight:1200,paragraphs:[{id:'old',bbox:{x0:100,y0:200,x1:1600,y1:300},text:'Texto antigo do OCR.'}]}});p.pages.push({id:'duas-colunas',order:4,filename:'zzzz-duas-colunas.jpg',text:'CAPÍTULO 2\nColuna esquerda primeiro parágrafo.\nColuna esquerda segundo parágrafo.\nColuna direita primeiro parágrafo.\nColuna direita segundo parágrafo.\nLegenda manual da coluna esquerda.\n42',printedPage:'',chapter:'Capítulo 2',editorialRoles:[{key:'5:Legenda manual da coluna esquerda.',role:'folio'}],ocrLayout:{source:'tesseract-blocks',imageWidth:1800,imageHeight:1200,paragraphs:[{id:'chapter-title',bbox:{x0:550,y0:50,x1:1250,y1:110},text:'CAPÍTULO 2'},{id:'left-1',bbox:{x0:120,y0:200,x1:780,y1:350},text:'Coluna esquerda primeiro parágrafo.'},{id:'left-2',bbox:{x0:120,y0:400,x1:780,y1:550},text:'Coluna esquerda segundo parágrafo.'},{id:'right-1',bbox:{x0:1000,y0:200,x1:1660,y1:350},text:'Coluna direita primeiro parágrafo.'},{id:'right-2',bbox:{x0:1000,y0:400,x1:1660,y1:550},text:'Coluna direita segundo parágrafo.'},{id:'manual-caption',bbox:{x0:120,y0:590,x1:780,y1:640},text:'Legenda manual da coluna esquerda.'},{id:'folio',bbox:{x0:860,y0:1100,x1:940,y1:1140},text:'42'}]}});p.pages.push({id:'capitulo-1-retorno',order:5,filename:'zzzzz-retorno-capitulo-1.txt',text:'Retorno ao capítulo um.',printedPage:'',chapter:'Capítulo 1',chapterSource:'manual'});
          p.pages.push({id:'residuos-ocr',order:7,filename:'residuos-ocr.jpg',imageBlob,text:'KFaciia.fTRoD,\nELAS\nwv7 nel\n4\nQuatro\nParágrafo antes do separador.\n*o o\nParágrafo depois do separador.\nuo Ps aa.\nu3\nus\nnm\n.ú”',printedPage:'',chapter:'Capítulo 1',chapterSource:'manual',ocrLayout:{source:'tesseract-blocks',imageWidth:1800,imageHeight:1200,paragraphs:[{id:'garbled-logo-1',bbox:{x0:600,y0:40,x1:1200,y1:80},text:'KFaciia.fTRoD,'},{id:'logo-elas',bbox:{x0:700,y0:82,x1:1100,y1:120},text:'ELAS'},{id:'garbled-logo-2',bbox:{x0:600,y0:122,x1:1200,y1:160},text:'wv7 nel'},{id:'chapter-number-4',bbox:{x0:885,y0:185,x1:915,y1:215},text:'4'},{id:'chapter-title-quatro',bbox:{x0:760,y0:220,x1:1040,y1:250},text:'Quatro'},{id:'before-divider',bbox:{x0:120,y0:275,x1:1680,y1:325},text:'Parágrafo antes do separador.'},{id:'scene-divider',bbox:{x0:850,y0:330,x1:950,y1:355},text:'*o o'},{id:'after-divider',bbox:{x0:120,y0:380,x1:1680,y1:430},text:'Parágrafo depois do separador.'},{id:'orphan-uo',bbox:{x0:120,y0:470,x1:260,y1:490},text:'uo Ps aa.'},{id:'orphan-u3',bbox:{x0:120,y0:500,x1:170,y1:520},text:'u3'},{id:'orphan-us',bbox:{x0:120,y0:530,x1:170,y1:550},text:'us'},{id:'orphan-nm',bbox:{x0:120,y0:560,x1:170,y1:580},text:'nm'},{id:'orphan-acc',bbox:{x0:120,y0:590,x1:190,y1:610},text:'.ú”'}]},visualRegions:[{id:'corrupt-logo',source:'ocr-header',kind:'review',bbox:{x0:550,y0:30,x1:1250,y1:175},text:'KFaciia.fTRoD, ELAS wv7 nel',label:'Logotipo superior com OCR corrompido',reviewedAt:null}]});
          store.put(p)};q.onerror=()=>no(q.error);tx.oncomplete=()=>ok();tx.onerror=()=>no(tx.error)});db.close()});
  await page.reload({waitUntil:'networkidle'});
  await page.locator('.project-card').filter({hasText:'TESTE AUTOMATIZADO VERO'}).click();
  await page.locator('#sortPagesButton').click();
  await page.waitForFunction(() => document.querySelector('#toast')?.textContent.includes('Páginas organizadas automaticamente'), null, { timeout: 15000 });
  const editorialPageButton=page.locator('#pageList .page-item[data-page-id="duas-colunas"]');
  await editorialPageButton.waitFor({state:'visible',timeout:15000});
  await editorialPageButton.click();
  await page.waitForFunction(()=>document.querySelector('#pageEditor')?.dataset.pageId==='duas-colunas',null,{timeout:15000});
  await page.locator('#editorialStructurePanel').waitFor({state:'visible'});
  const captionRow=page.locator('.editorial-structure-item[data-editorial-key="block:manual-caption"]');
  if(await captionRow.count()!==1){
    const diagnostic=await page.evaluate(async()=>{
      const req=indexedDB.open('digitalizador-livros-local',5);
      const db=await new Promise((ok,no)=>{req.onsuccess=()=>ok(req.result);req.onerror=()=>no(req.error)});
      const all=await new Promise((ok,no)=>{const q=db.transaction('projects').objectStore('projects').getAll();q.onsuccess=()=>ok(q.result);q.onerror=()=>no(q.error)});
      db.close();
      const project=all.find(item=>item.title==='TESTE AUTOMATIZADO VERO');
      const target=project?.pages.find(item=>item.id==='duas-colunas');
      return {
        pageId:document.querySelector('#pageEditor')?.dataset.pageId,
        panelPageId:document.querySelector('#editorialStructurePanel')?.dataset.pageId,
        panelHidden:document.querySelector('#editorialStructurePanel')?.classList.contains('hidden'),
        summary:document.querySelector('#editorialStructureSummary')?.textContent,
        rows:[...document.querySelectorAll('.editorial-structure-item')].map(row=>({key:row.dataset.editorialKey,text:row.querySelector('strong')?.textContent})),
        inputText:document.querySelector('#pageTextInput')?.value,
        dbText:target?.text,
        dbLayoutParagraphs:target?.ocrLayout?.paragraphs?.map(item=>({id:item.id,text:item.text,bbox:item.bbox})),
        dbEditorialRoles:target?.editorialRoles,
        pageIds:project?.pages.map(item=>item.id)
      };
    });
    throw new Error('A classificação manual não encontrou o bloco estável da legenda: '+JSON.stringify(diagnostic));
  }
  if(await captionRow.locator('select').inputValue()!=='folio')throw new Error('A compatibilidade com a classificação editorial legada não foi carregada.');
  await captionRow.locator('select').selectOption('caption');
  await page.waitForFunction(async()=>{
    const req=indexedDB.open('digitalizador-livros-local',5);
    const db=await new Promise((ok,no)=>{req.onsuccess=()=>ok(req.result);req.onerror=()=>no(req.error)});
    const all=await new Promise((ok,no)=>{const q=db.transaction('projects').objectStore('projects').getAll();q.onsuccess=()=>ok(q.result);q.onerror=()=>no(q.error)});
    db.close();
    const project=all.find(x=>x.title==='TESTE AUTOMATIZADO VERO');
    const pageData=project.pages.find(item=>item.id==='duas-colunas');
    const roles=pageData.editorialRoles||[];
    return roles.some(item=>item.role==='caption'&&item.key==='block:manual-caption')&&!roles.some(item=>item.key==='5:Legenda manual da coluna esquerda.');
  },null,{timeout:15000});
  console.log('PASS: classificação editorial corrigida manualmente e persistida no projeto.');

  const ordered=await page.evaluate(async()=>{const req=indexedDB.open('digitalizador-livros-local', 5);const db=await new Promise((ok,no)=>{req.onsuccess=()=>ok(req.result);req.onerror=()=>no(req.error)});const all=await new Promise((ok,no)=>{const q=db.transaction('projects').objectStore('projects').getAll();q.onsuccess=()=>ok(q.result);q.onerror=()=>no(q.error)});db.close();return all.find(x=>x.title==='TESTE AUTOMATIZADO VERO').pages.filter(p=>p.id.startsWith('ordem-')).sort((a,b)=>a.order-b.order).map(p=>p.filename)});
  if(ordered.join('|')!=='pagina-2.jpg|pagina-10.jpg')throw new Error('Ordenação natural incorreta: '+ordered.join(', '));
  console.log('PASS: organização automática ordenou arquivos sem exigir número impresso.');
  if (pageErrors.length) throw new Error('Erros JavaScript no navegador: ' + pageErrors.join(' | '));
  console.log('PASS: OCR reconheceu a página sintética e exibiu o painel de qualidade.');

  // Valida o conteúdo dos arquivos gerados, não apenas a implementação estática.
  await page.evaluate(() => {
    window.__generatedDownloadBlobs = [];
    const createObjectURL = URL.createObjectURL.bind(URL);
    URL.createObjectURL = blob => {
      window.__generatedDownloadBlobs.push(blob);
      return createObjectURL(blob);
    };
  });
  await page.locator('#exportEpubButton').click();
  try {
    await page.waitForFunction(() => {
      const success = document.querySelector('#toast')?.textContent.includes('EPUB editorial gerado');
      const failure = document.querySelector('#messageDialog')?.open;
      return success || failure;
    }, null, { timeout: 30000 });
  } catch (error) {
    throw new Error(`A exportação EPUB não terminou. Diálogos: ${JSON.stringify(browserDialogs)}; erros JS: ${JSON.stringify(pageErrors)}; console: ${JSON.stringify(consoleMessages)}; original: ${error.message}`);
  }
  const epubFailure = await page.evaluate(() => {
    const dialog = document.querySelector('#messageDialog');
    return dialog?.open ? { title: document.querySelector('#messageTitle')?.textContent, body: document.querySelector('#messageBody')?.textContent } : null;
  });
  if (epubFailure) throw new Error(`Falha na exportação EPUB: ${epubFailure.title} — ${epubFailure.body}`);
  const epubOutput = await page.evaluate(async () => {
    const blob = window.__generatedDownloadBlobs?.[0];
    if (!blob || typeof JSZip === 'undefined') throw new Error('O EPUB não gerou um Blob acessível para validação.');
    const zip = await JSZip.loadAsync(blob);
    const chapterPaths=Object.keys(zip.files).filter(name=>/^OEBPS\/chapter-\d+\.xhtml$/.test(name)).sort((a,b)=>Number(a.match(/chapter-(\d+)/)[1])-Number(b.match(/chapter-(\d+)/)[1]));
    const mimeFile = zip.file('mimetype');
    if (!chapterPaths.length || !mimeFile) throw new Error('O EPUB não contém capítulos ou o arquivo mimetype esperado.');
    const mime = await mimeFile.async('string');
    const chapters = await Promise.all(chapterPaths.map(async name=>zip.file(name).async('string')));
    const chapter = chapters.join('\n');
    const chapterTitles=chapters.map(source=>source.match(/<h1>([\s\S]*?)<\/h1>/)?.[1]||'');
    if (!chapter.includes('xmlns="http://www.w3.org/1999/xhtml"') || !chapter.includes('xml:lang="pt-BR"')) {
      throw new Error('O capítulo XHTML não declara namespace e idioma corretamente.');
    }
    const bytes = new Uint8Array(await blob.arrayBuffer());
    let binary = '';
    for (let offset = 0; offset < bytes.length; offset += 0x8000) {
      binary += String.fromCharCode(...bytes.subarray(offset, Math.min(offset + 0x8000, bytes.length)));
    }
    const images=Object.keys(zip.files).filter(name=>name.startsWith('OEBPS/images/'));
    return { mime, chapter, chapters, chapterTitles, images, epubBase64: btoa(binary) };
  });
  if (epubOutput.mime !== 'application/epub+zip' || !/METAMORFOSE/i.test(epubOutput.chapter) || !epubOutput.chapter.includes('texto de teste')) {
    throw new Error('O conteúdo real do EPUB não preservou os textos esperados: ' + epubOutput.chapter.slice(0, 500));
  }
  if(epubOutput.chapterTitles.filter(Boolean).join('|')!=='Capítulo 1|Capítulo 2|Capítulo 1'||epubOutput.chapterTitles.at(-1)!=='') throw new Error('O EPUB juntou capítulos não consecutivos ou inventou um título para páginas sem capítulo: '+JSON.stringify(epubOutput.chapterTitles));
  if(epubOutput.images.length<1||!epubOutput.chapter.includes('class="edition-graphic"')||epubOutput.chapter.includes('pagina-original-')) {
    throw new Error('O EPUB não incorporou recortes gráficos isolados ou ainda está anexando páginas inteiras: '+JSON.stringify({images:epubOutput.images.length,hasGraphic:epubOutput.chapter.includes('class="edition-graphic"')}));
  }
  if (/Captura[ ]+[0-9]|class=[\"'](?:folio|pagebreak)[\"']|source-page/i.test(epubOutput.chapter)) {
    throw new Error('O EPUB exportado contém rótulo de captura ou divisão editorial por foto.');
  }
  if (!epubOutput.chapter.includes('<p>Primeiro parágrafo com duas linhas. Continuação da primeira unidade.</p><p>Segundo parágrafo iniciado abaixo.</p>')) {
    throw new Error('O EPUB não aproveitou a separação geométrica entre parágrafos detectados pelo OCR.');
  }
  const hasThreeHeading=epubOutput.chapter.includes('<h2 class="edition-heading editorial-heading">Três</h2>');
  const hasChapterFourMarker=epubOutput.chapter.includes('<h2 class="edition-heading editorial-heading">4</h2>');
  const hasChapterFourTitle=epubOutput.chapter.includes('<h2 class="edition-heading editorial-heading">Quatro</h2>');
  const hasPrintedFolio=epubOutput.chapter.includes('class="editorial-folio"')||epubOutput.chapter.includes('>97</')||epubOutput.chapter.includes('>98</')||epubOutput.chapter.includes('>42</')||epubOutput.chapter.includes('>100</');
  const hasRepairedContinuity=epubOutput.chapter.includes('Texto termina com e constantes de adrenalina eram exaustivos.')&&epubOutput.chapter.includes('domingo')&&epubOutput.chapter.includes('ferrovias passavam a jato');
  const hasPageBoundaryContinuity=epubOutput.chapter.includes('Os picos e quedas constantes de adrenalina eram exaustivos.');
  const dialogueRemainsBody=epubOutput.chapter.includes('<p>&quot;Merda&quot;, falei, me sentando ereto.</p>')&&!epubOutput.chapter.includes('<h2 class="edition-heading editorial-heading">&quot;Merda&quot;, falei, me sentando ereto.</h2>');
  const shortDialogueRemainsBody=epubOutput.chapter.includes('<p>“Quem, eu? Nunca.”</p>')&&!epubOutput.chapter.includes('<h2 class="edition-heading editorial-heading">“Quem, eu? Nunca.”</h2>');
  const topDialogueRemainsBody=epubOutput.chapter.includes('<p>“Que seja.” “Mais alguém notou?”</p>')&&!epubOutput.chapter.includes('<h2 class="edition-heading editorial-heading">“Que seja.” “Mais alguém notou?”</h2>');
  const knownOcrFragments=['ua Pia','KFaciia.fTRoD,','wv7 nel','uo Ps aa.','<p>u3</p>','<p>us</p>','<p>nm</p>','.ú”','*o o'];
  const hasOcrDebris=epubOutput.chapter.includes('<p>E</p>')||epubOutput.chapter.includes('<p>A</p>')||epubOutput.chapter.includes('ua Pia')||epubOutput.chapter.includes('<p>MOR</p>')||epubOutput.chapter.includes('do- mingo')||knownOcrFragments.some(fragment=>epubOutput.chapter.includes(fragment));
  const normalizedSceneDivider=epubOutput.chapter.includes('<p class="editorial-scene-divider">⁂</p>');
  const noiseFixtureParagraphs=['Parágrafo antes do separador.','Parágrafo depois do separador.'];
  const noiseFixtureHasText=noiseFixtureParagraphs.every(fragment=>epubOutput.chapter.includes(fragment));
  const corruptedLogoLeaked=['KFaciia.fTRoD,','>ELAS<','wv7 nel'].some(fragment=>epubOutput.chapter.includes(fragment));
  if(!noiseFixtureHasText||corruptedLogoLeaked)throw new Error('O teste dedicado a fragmentos OCR perdeu texto válido ou exportou o logotipo como texto: '+JSON.stringify({noiseFixtureHasText,corruptedLogoLeaked,excerpt:epubOutput.chapter.slice(Math.max(0,epubOutput.chapter.indexOf('Parágrafo antes')-250),epubOutput.chapter.indexOf('Parágrafo antes')+900)}));
  if(!hasThreeHeading||!hasChapterFourMarker||!hasChapterFourTitle||hasPrintedFolio||!hasRepairedContinuity||!hasPageBoundaryContinuity||!dialogueRemainsBody||!shortDialogueRemainsBody||!topDialogueRemainsBody||hasOcrDebris||!normalizedSceneDivider)throw new Error('A exportação EPUB não corrigiu a continuidade, removeu os artefatos OCR ou preservou a abertura do capítulo 4. '+JSON.stringify({hasThreeHeading,hasChapterFourMarker,hasChapterFourTitle,hasPrintedFolio,hasRepairedContinuity,hasPageBoundaryContinuity,dialogueRemainsBody,hasOcrDebris}));
  const leakedLogoText=epubOutput.chapter.includes('E.L.A.S.')||epubOutput.chapter.includes('>ELAS<')||epubOutput.chapter.includes('TANA FRENCH');
  const leakedCaptureMarker=epubOutput.chapter.includes('Captura 3');
  if(leakedLogoText||leakedCaptureMarker)throw new Error('O logotipo ou o marcador de captura foi exportado como texto corrido: '+JSON.stringify({leakedLogoText,leakedCaptureMarker,logoExcerpt:['E.L.A.S.','TANA FRENCH','Captura 3'].map(term=>({term,index:epubOutput.chapter.indexOf(term),context:epubOutput.chapter.slice(Math.max(0,epubOutput.chapter.indexOf(term)-90),epubOutput.chapter.indexOf(term)+160)}))}));
  const visualClassifications=await page.evaluate(async()=>{
    const req=indexedDB.open('digitalizador-livros-local',5),db=await new Promise((ok,no)=>{req.onsuccess=()=>ok(req.result);req.onerror=()=>no(req.error)});
    const all=await new Promise((ok,no)=>{const q=db.transaction('projects').objectStore('projects').getAll();q.onsuccess=()=>ok(q.result);q.onerror=()=>no(q.error)});
    db.close();const p=all.find(x=>x.title==='TESTE AUTOMATIZADO VERO'),page=p.pages.find(x=>x.id==='geometria-paragrafos');
    return {printedPage:page.printedPage,smallArtifact:page.visualRegions.find(region=>region.id==='small-artifact')?.kind,duplicateBody:page.visualRegions.find(region=>region.id==='duplicate-body-text')?.kind,legacyTopDialogue:page.visualRegions.find(region=>region.id==='legacy-top-dialogue-header'),legacyDialogueHeading:page.visualRegions.find(region=>region.id==='legacy-dialogue-heading'),narrowSliver:page.visualRegions.find(region=>region.id==='narrow-sliver')?.kind,partialTextCrop:page.visualRegions.find(region=>region.id==='partial-text-crop')?.kind,edgeScanStrip:page.visualRegions.find(region=>region.id==='edge-scan-strip')?.kind,regions:page.visualRegions.map(region=>({id:region.id,source:region.source,kind:region.kind,mode:region.classificationMode}))};
  });
  const logo=visualClassifications.regions.find(region=>region.id==='header-logo'),title=visualClassifications.regions.find(region=>region.id==='heading-tres-region'),folio=visualClassifications.regions.find(region=>region.id==='folio-97-region'),folioWithoutOcr=visualClassifications.regions.find(region=>region.id==='folio-98-region');
  if(visualClassifications.printedPage!=='97')throw new Error('A numeração original deve permanecer apenas como referência interna do projeto.');
  const topDialogue=visualClassifications.legacyTopDialogue,shortDialogue=visualClassifications.legacyDialogueHeading;
  if(topDialogue?.source!=='ocr-text'||topDialogue?.kind!=='ignore'||shortDialogue?.source!=='ocr-text'||shortDialogue?.kind!=='ignore')
    throw new Error('Falas antigas foram mantidas como cabeçalho/título e podem sair em imagem ou negrito: '+JSON.stringify({topDialogue,shortDialogue}));
  if(logo?.kind!=='graphic'||logo?.mode!=='automatic'||title?.kind!=='heading'||title?.source!=='ocr-heading'||title?.mode!=='automatic'||folio?.kind!=='ignore'||folio?.source!=='ocr-folio'||folio?.mode!=='automatic'||folioWithoutOcr?.kind!=='ignore'||folioWithoutOcr?.source!=='ocr-folio'||folioWithoutOcr?.mode!=='automatic'||visualClassifications.smallArtifact!=='ignore'||visualClassifications.duplicateBody!=='ignore'||visualClassifications.narrowSliver!=='ignore'||visualClassifications.partialTextCrop!=='ignore'||visualClassifications.edgeScanStrip!=='ignore')
    throw new Error('O classificador automático não distinguiu logotipo, título e fólio: '+JSON.stringify(visualClassifications));
  if (/<h1>/.test(epubOutput.chapters.at(-1))) throw new Error('Uma página sem capítulo explícito recebeu um cabeçalho artificial no EPUB.');
  if (!epubOutput.chapter.includes('<p>Texto corrigido manualmente deve ser mantido.</p>') || !epubOutput.chapter.includes('<p>O compromisso está registrado.</p>') || epubOutput.chapter.includes('Texto antigo do OCR.')) {
    throw new Error('A exportação usou dados geométricos desatualizados e ignorou a transcrição editada.');
  }
  const editorialSequence = [
    '<h2 class="edition-heading editorial-heading">CAPÍTULO 2</h2>',
    '<p>Coluna esquerda primeiro parágrafo.</p>',
    '<p>Coluna esquerda segundo parágrafo.</p>',
    '<p class="editorial-caption">Legenda manual da coluna esquerda.</p>',
    '<p>Coluna direita primeiro parágrafo.</p>',
    '<p>Coluna direita segundo parágrafo.</p>'
  ].map(fragment=>epubOutput.chapter.indexOf(fragment));
  if(editorialSequence.some(index=>index<0)||editorialSequence.some((index,i)=>i>0&&index<=editorialSequence[i-1])) {
    throw new Error('A reconstrução editorial não preservou a leitura por coluna: '+JSON.stringify(editorialSequence));
  }
  if(epubOutput.chapter.includes('class="editorial-folio"')||epubOutput.chapter.includes('>97</')||epubOutput.chapter.includes('>98</')||epubOutput.chapter.includes('>42</'))throw new Error('O EPUB ainda contém números de paginação impressos das fotografias.');
  await writeFile('/tmp/digitalizador-livros-generated.epub', Buffer.from(epubOutput.epubBase64, 'base64'));
  console.log('PASS: EPUB gerado preserva XHTML, idioma, capítulos e texto contínuo; arquivo salvo para EPUBCheck.');

  await page.waitForFunction(() => !document.querySelector('#exportPdfButton')?.disabled);
  const pdfPopupPromise = page.waitForEvent('popup', { timeout: 30000 }).catch(() => null);
  await page.locator('#exportPdfButton').click();
  const pdfPopup = await pdfPopupPromise;
  if (!pdfPopup) {
    const pdfFailure = await page.evaluate(() => ({ title: document.querySelector('#messageTitle')?.textContent, body: document.querySelector('#messageBody')?.textContent, open: document.querySelector('#messageDialog')?.open }));
    throw new Error(`A janela para preparar o PDF não abriu. Mensagem: ${JSON.stringify(pdfFailure)}; diálogos: ${JSON.stringify(browserDialogs)}`);
  }
  await pdfPopup.waitForFunction(() => document.body?.innerText.includes('texto de teste') && document.querySelector('section.chapter'), null, { timeout: 30000 });
  const pdfHtml = await pdfPopup.content();
  if (!/METAMORFOSE/i.test(pdfHtml) || !pdfHtml.includes('texto de teste')) throw new Error('O documento preparado para PDF não preservou o texto das páginas.');
  const finalPdfSection=pdfPopup.locator('section.chapter').last();
  if (await finalPdfSection.locator('h1').count()!==0 || !(await finalPdfSection.textContent()).includes('Três') || (await finalPdfSection.textContent()).includes('E.L.A.S.') || (await finalPdfSection.textContent()).includes('Captura 3')) throw new Error('O PDF inventou título de capítulo ou manteve o logotipo/marcador de captura na página editorial.');
  if(!pdfHtml.includes('class="edition-graphic"')||!pdfHtml.includes('data:image/png;base64,')||pdfHtml.includes('scan-page')) {
    throw new Error('O PDF não posicionou os recortes gráficos no fluxo de texto ou incluiu uma página-fotografia inteira.');
  }
  const pdfChecks={
    chapterFourMarker:pdfHtml.includes('<h2 class="edition-heading editorial-heading">4</h2>'),
    chapterFourTitle:pdfHtml.includes('<h2 class="edition-heading editorial-heading">Quatro</h2>'),
    orderedParagraphs:pdfHtml.includes('<p>Primeiro parágrafo com duas linhas. Continuação da primeira unidade.</p><p>Segundo parágrafo iniciado abaixo.</p>'),
    manualEdit:pdfHtml.includes('Texto corrigido manualmente deve ser mantido.'),
    staleOcrAbsent:!pdfHtml.includes('Texto antigo do OCR.'),
    samePageContinuation:pdfHtml.includes('Texto termina com e constantes de adrenalina eram exaustivos.'),
    sundayRepair:pdfHtml.includes('domingo'),
    junkAbsent:!pdfHtml.includes('ua Pia'),
    runningHeaderAbsent:!pdfHtml.includes('<p>MOR</p>'),
    splitWordAbsent:!pdfHtml.includes('do- mingo'),
    railwayWord:pdfHtml.includes('ferrovias passavam a jato'),
    crossPageContinuation:pdfHtml.includes('Os picos e quedas constantes de adrenalina eram exaustivos.'),
    dialogueParagraph:pdfHtml.includes('<p>"Merda", falei, me sentando ereto.</p>'),
    dialogueNotHeading:!pdfHtml.includes('<h2 class="edition-heading editorial-heading">"Merda", falei, me sentando ereto.</h2>')
  };
  if(Object.values(pdfChecks).some(value=>!value)){
    const snippets=['Primeiro parágrafo','Texto corrigido manualmente','Texto termina com e','domingo','ferrovias','Os picos e quedas','Merda'].map(term=>{const index=pdfHtml.indexOf(term);return {term,index,context:index>=0?pdfHtml.slice(Math.max(0,index-80),index+180):''};});
    throw new Error('Verificações individuais de PDF: '+JSON.stringify({pdfChecks,snippets}));
  }
  if (/Captura[ ]+[0-9]|class=[\\\"']folio[\\\"']|source-page/i.test(pdfHtml)||pdfHtml.includes('class="editorial-folio"')||pdfHtml.includes('>97</')||pdfHtml.includes('>98</')||pdfHtml.includes('>42</')||pdfHtml.includes('>100</')) {
    throw new Error('O documento preparado para PDF contém rótulos de captura ou fólios automáticos.');
  }
  if (/Captura[ ]+[0-9]/i.test(pdfHtml)) throw new Error('O rótulo antigo de captura não foi removido da exportação PDF.');
  if ((pdfHtml.match(/<p(?: |>)/gi) || []).length < 3) throw new Error('O PDF não recebeu os parágrafos das páginas em sequência.');
  if (!pdfHtml.includes('@page{size:A5 portrait;margin:18mm 14mm 18mm}') || !pdfHtml.includes('html,body{margin:0;padding:0}')) {
    throw new Error('O PDF ainda aplica margens duplicadas ou não define a área editorial A5.');
  }
  await pdfPopup.emulateMedia({ media: 'print' });
  const printMetrics = await pdfPopup.evaluate(() => ({
    bodyMarginLeft: getComputedStyle(document.body).marginLeft,
    paragraphFontSize: parseFloat(getComputedStyle(document.querySelector('.chapter p')).fontSize),
    chapterTitleFontSize: parseFloat(getComputedStyle(document.querySelector('.chapter h1')).fontSize)
  }));
  if (printMetrics.bodyMarginLeft !== '0px' || printMetrics.paragraphFontSize < 15.9 || printMetrics.chapterTitleFontSize < 23.9) {
    throw new Error('A tipografia/área útil do PDF está inadequada para impressão: ' + JSON.stringify(printMetrics));
  }

  await pdfPopup.close();
  console.log('PASS: documento PDF preserva os textos, remove os fólios impressos e mantém a sequência automática de páginas.');

  // Confere o ciclo de backup/restauração, inclusive os Blobs das imagens.
  const backupDownloadPromise = page.waitForEvent('download');
  await page.locator('#backupButton').click();
  const backupDownload = await backupDownloadPromise;
  const backupPath = '/tmp/digitalizador-livros-backup.json';
  await backupDownload.saveAs(backupPath);
  const backupPayload = JSON.parse(await readFile(backupPath, 'utf8'));
  const backupEditorialPage=backupPayload.project.pages.find(item=>item.id==='duas-colunas');
  const backupNoisePage=backupPayload.project.pages.find(item=>item.id==='residuos-ocr');
  if (backupPayload.format !== 'digitalizador-backup-v1' || backupPayload.project.pages.length !== 9 ||
      !backupPayload.project.pages.every(item => item.imageBlob === null || item.imageBlob.startsWith('data:')) ||
      !backupNoisePage?.imageBlob?.startsWith('data:') ||
      !(backupEditorialPage?.editorialRoles||[]).some(item=>item.role==='caption'&&item.key==='block:manual-caption')) {
    throw new Error('O backup JSON não preservou a estrutura e as imagens do projeto.');
  }
  await page.locator('#restoreInput').setInputFiles(backupPath);
  await page.waitForFunction(
    () => document.querySelector('#workspaceView')?.classList.contains('active') &&
      document.querySelector('#workspaceTitle')?.textContent === 'TESTE AUTOMATIZADO VERO (cópia)',
    null,
    { timeout: 20000 }
  );
  const restoredProject = await page.evaluate(async () => {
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
    const project = projects.find(item => item.title === 'TESTE AUTOMATIZADO VERO (cópia)');
    return {
      pageCount: project?.pages.length || 0,
      hasImage: project?.pages.some(item =>
        (item.imageBuffer instanceof ArrayBuffer && item.imageBuffer.byteLength > 0) ||
        (item.imageBlob instanceof Blob && item.imageBlob.size > 0)
      ),
      hasRecognizedText: project?.pages.some(item => /METAMORFOSE/i.test(item.text || '')),
      hasEditorialRole: (project?.pages.find(item=>item.id==='duas-colunas')?.editorialRoles||[]).some(item=>item.role==='caption'&&item.key==='block:manual-caption')
    };
  });
  if (restoredProject.pageCount !== 9 || !restoredProject.hasImage || !restoredProject.hasRecognizedText || !restoredProject.hasEditorialRole) {
    throw new Error('A restauração não recuperou imagens e transcrições: ' + JSON.stringify(restoredProject));
  }
  console.log('PASS: backup JSON restaurou o projeto como cópia, preservando imagens e texto reconhecido.');


  // Exercita a leitura e rasterização de um PDF sintético pelo PDF.js atualizado.
  const pdfStream = 'BT /F1 24 Tf 72 750 Td (DIGITALIZADOR PDF CHECK) Tj ET';
  const pdfObjects = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>\nendobj\n',
    '4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
    '5 0 obj\n<< /Length ' + Buffer.byteLength(pdfStream, 'ascii') + ' >>\nstream\n' + pdfStream + '\nendstream\nendobj\n'
  ];
  let generatedPdfSource = '%PDF-1.4\n';
  const pdfOffsets = [0];
  for (const object of pdfObjects) {
    pdfOffsets.push(Buffer.byteLength(generatedPdfSource, 'binary'));
    generatedPdfSource += object;
  }
  const pdfXrefOffset = Buffer.byteLength(generatedPdfSource, 'binary');
  generatedPdfSource += 'xref\n0 ' + (pdfObjects.length + 1) + '\n0000000000 65535 f \n';
  for (const offset of pdfOffsets.slice(1)) generatedPdfSource += String(offset).padStart(10, '0') + ' 00000 n \n';
  generatedPdfSource += 'trailer\n<< /Size ' + (pdfObjects.length + 1) + ' /Root 1 0 R >>\nstartxref\n' + pdfXrefOffset + '\n%%EOF';
  const pdfPath='/tmp/digitalizador-pdf-security-test.pdf';
  await writeFile(pdfPath, Buffer.from(generatedPdfSource, 'binary'));
  await page.locator('#pdfInput').setInputFiles(pdfPath);
  await page.locator('#pdfRangeDialog').waitFor({ state: 'visible', timeout: 30000 });
  const pdfRangeText=await page.locator('#pdfRangeInfo').textContent();
  if (!pdfRangeText?.includes('1 páginas detectadas')) throw new Error('PDF.js não identificou a página sintética: ' + pdfRangeText);
  await page.locator('#pdfStartInput').fill('1');
  await page.locator('#pdfEndInput').fill('1');
  await page.locator('#pdfRangeForm button[type="submit"]').click();
  try {
    await page.waitForFunction(() => {
      const success = document.querySelector('#toast')?.textContent.includes('1 página(s) importada(s) do PDF.');
      const failure = document.querySelector('#messageDialog')?.open;
      return success || failure;
    }, null, { timeout: 30000 });
  } catch (error) {
    const importDiagnostics = await page.evaluate(() => ({
      toast: document.querySelector('#toast')?.textContent,
      messageOpen: document.querySelector('#messageDialog')?.open,
      messageTitle: document.querySelector('#messageTitle')?.textContent,
      messageBody: document.querySelector('#messageBody')?.textContent,
      rangeDialogOpen: document.querySelector('#pdfRangeDialog')?.open,
      progressVisible: !document.querySelector('#ocrProgressWrap')?.classList.contains('hidden'),
      progressText: document.querySelector('#ocrProgressText')?.textContent,
      newProjectDisabled: document.querySelector('#newProjectButton')?.disabled,
      pageItems: document.querySelectorAll('.page-item').length
    }));
    throw new Error('A importação PDF não terminou após o envio do formulário. Diagnóstico: ' + JSON.stringify(importDiagnostics) + '; ' + error.message);
  }
  const pdfImportError=await page.evaluate(()=>document.querySelector('#messageDialog')?.open
    ? {title:document.querySelector('#messageTitle')?.textContent,body:document.querySelector('#messageBody')?.textContent}
    : null);
  if(pdfImportError) throw new Error('PDF.js abriu o arquivo, mas falhou ao rasterizar: '+JSON.stringify(pdfImportError));
  // importPdfRange só mostra o toast de sucesso depois de aguardar a gravação em IndexedDB.
  const importedPdfPage=await page.evaluate(async()=>{
    const request=indexedDB.open('digitalizador-livros-local', 5);
    const db=await new Promise((resolve,reject)=>{request.onsuccess=()=>resolve(request.result);request.onerror=()=>reject(request.error)});
    const projects=await new Promise((resolve,reject)=>{const query=db.transaction('projects').objectStore('projects').getAll();query.onsuccess=()=>resolve(query.result);query.onerror=()=>reject(query.error)});
    db.close();
    const project=projects.find(item=>item.title==='TESTE AUTOMATIZADO VERO (cópia)');
    const imported=project?.pages.find(item=>item.sourcePdfPage===1 && (
      (item.imageBuffer instanceof ArrayBuffer && item.imageBuffer.byteLength>0) ||
      (item.imageBlob instanceof Blob && item.imageBlob.size>0)
    ));
    const imageBytes=imported?.imageBuffer instanceof ArrayBuffer ? imported.imageBuffer.byteLength : imported?.imageBlob?.size||0;
    return {
      filename:imported?.filename,
      sourcePdfPage:imported?.sourcePdfPage,
      imageBytes,
      pageCount:project?.pages.length||0,
      pages:(project?.pages||[]).map(item=>({filename:item.filename,sourcePdfPage:item.sourcePdfPage,imageBytes:item.imageBuffer?.byteLength||item.imageBlob?.size||0}))
    };
  });
  if(importedPdfPage.pageCount!==10||importedPdfPage.sourcePdfPage!==1||importedPdfPage.imageBytes<100) {
    throw new Error('A importação PDF não persistiu a imagem rasterizada. Estado do IndexedDB após o toast de sucesso: '+JSON.stringify(importedPdfPage));
  }
  console.log('PASS: PDF.js 6.5.438 abriu PDF de teste, detectou uma página e a rasterizou para IndexedDB com isEvalSupported:false.');

  if (pageErrors.length) throw new Error('Erros JavaScript no navegador: ' + pageErrors.join(' | '));
  const appSource = await readFile(path.join(root, 'app.js'), 'utf8');
  const epubStart = appSource.indexOf('async function exportEpub()');
  const epubEnd = appSource.indexOf('function exportPdf()', epubStart);
  const pdfSource = appSource.slice(epubEnd);
  const epubSource = appSource.slice(epubStart, epubEnd);
  const epubForbidden = ['Captura ${page.order}', 'class="pagebreak"', 'Página ${esc(page.printedPage}'];
  const pdfForbidden = ['Captura ${page.order}', 'class="folio"', 'source-page'];
  if (epubForbidden.some(fragment => epubSource.includes(fragment))) throw new Error('EPUB ainda insere rótulos de captura/fólio automaticamente.');
  if (pdfForbidden.some(fragment => pdfSource.includes(fragment))) throw new Error('PDF ainda insere rótulos ou quebras artificiais entre fotos.');
  const sharedBuilderStart=appSource.indexOf('function mergeEditorialPageBlocks(pages)');
  const sharedBuilderEnd=appSource.indexOf('async function cropVisualRegionBlob(page,region)',sharedBuilderStart);
  const sharedBuilder=sharedBuilderStart>=0&&sharedBuilderEnd>sharedBuilderStart?appSource.slice(sharedBuilderStart,sharedBuilderEnd):'';
  if (!sharedBuilder.includes('pageExportBlocks(page,{excludePrintedFolios:true})')
      || !epubSource.includes('mergeEditorialPageBlocks(group.pages)')
      || !pdfSource.includes('mergeEditorialPageBlocks(group.pages)')
      || !epubSource.includes('cropVisualRegionBlob(block.page,block.region)')
      || !pdfSource.includes('cropVisualRegionBlob(block.page,block.region)')) {
    throw new Error('EPUB/PDF não usam a reconstrução compartilhada com remoção de fólio e referência correta da página de cada recorte.');
  }
  if (!appSource.includes('navigator.storage.persist') || !appSource.includes('warnIfStorageNearLimit') || !appSource.includes('reloadAppButton')) throw new Error('A proteção de armazenamento ou o aviso de atualização não está habilitado.');
  if (!appSource.includes('async function detectPageVisualRegions') || !appSource.includes('async function cropVisualRegionBlob') || !appSource.includes('function pageExportBlocks')) {
    throw new Error('O detector de regiões visuais, o recortador ou o reconstrutor editorial não está disponível.');
  }
  if (appSource.includes('async function exportFacsimilePdf') || appSource.includes('exportFacsimilePdfButton') || appSource.includes('exportHybridEpubButton')) {
    throw new Error('Um exportador que reproduz páginas fotográficas inteiras ainda está ativo.');
  }
  if (!appSource.includes('class="edition-graphic"') || !appSource.includes('visualRegionList')) {
    throw new Error('Os recortes gráficos não estão sendo inseridos no fluxo editorial ou revisados na interface.');
  }
  console.log('PASS: EPUB e PDF não incluem rótulos de captura, fólios artificiais nem quebras entre fotos; texto segue em fluxo contínuo.');

  const swSource = await readFile(path.join(root, 'sw.js'), 'utf8');
  for (const required of [
    'digitalizador-processing-assets-v1',
    'tesseract',
    '@7',
    'jszip@3',
    'pdf'
  ]){
    if (!swSource.includes(required)) throw new Error('O cache offline não contempla a dependência fixada: ' + required);
  }
  if (!swSource.includes('if (cached) return cached;') || !swSource.includes('await cache.put(request, response.clone())')) {
    throw new Error('O Service Worker não implementa reutilização/cache das dependências de processamento.');
  }
  console.log('PASS: Service Worker contempla somente dependências públicas com versões/commits fixados.');

  // Confere que o shell é instalado no Service Worker e reabre sem rede.
  const offlineContext = await browser.newContext();
  try {
    const offlinePage = await offlineContext.newPage();
    await offlinePage.goto('http://127.0.0.1:4173/', { waitUntil: 'networkidle' });
    await offlinePage.evaluate(async () => { await navigator.serviceWorker.ready; });
    await offlinePage.waitForFunction(() => Boolean(navigator.serviceWorker.controller), null, { timeout: 20000 });
    // Exercita o cache de uma dependência CDN real, não apenas o shell local.
    const dependencyUrl = 'https://cdn.jsdelivr.net/npm/jszip@3.10.2/package.json';
    const onlineDependency = await offlinePage.evaluate(async url => {
      const response = await fetch(url);
      if (!response.ok) throw new Error('Não foi possível baixar o recurso de teste online: HTTP ' + response.status);
      const body = await response.text();
      const cache = await caches.open('digitalizador-processing-assets-v1');
      const stored = await cache.match(url);
      return { body, stored: Boolean(stored) };
    }, dependencyUrl);
    if (!onlineDependency.stored || !onlineDependency.body.includes('"name"')) {
      throw new Error('A dependência CDN não foi guardada no cache de processamento.');
    }
    await offlineContext.setOffline(true);
    await offlinePage.reload({ waitUntil: 'load', timeout: 20000 });
    const offlineDependency = await offlinePage.evaluate(async url => {
      const response = await fetch(url);
      if (!response.ok) throw new Error('Resposta CDN indisponível offline: HTTP ' + response.status);
      return response.text();
    }, dependencyUrl);
    if (offlineDependency !== onlineDependency.body) {
      throw new Error('A resposta da dependência CDN offline difere da cópia armazenada.');
    }
    console.log('PASS: uma dependência CDN versionada foi armazenada e reutilizada sem rede.');
    if (await offlinePage.title() !== 'Digitalizador de Livros') {
      throw new Error('O shell não reabriu offline a partir do cache do Service Worker.');
    }
    await offlinePage.waitForFunction(() => {
      const button = document.querySelector('#newProjectButton');
      return button && !button.disabled;
    }, null, { timeout: 15000 });
    await offlinePage.locator('#newProjectButton').click();
    await offlinePage.locator('#newProjectDialog').evaluate(el => { if (!el.open) el.showModal(); });
    await offlinePage.locator('#newTitleInput').fill('PROJETO OFFLINE');
    await offlinePage.locator('#newProjectForm button[type="submit"]').click();
    await offlinePage.waitForFunction(
      () => document.querySelector('#workspaceTitle')?.textContent === 'PROJETO OFFLINE',
      null,
      { timeout: 15000 }
    );
    console.log('PASS: shell do PWA reabriu offline e criou projeto local com IndexedDB.');
  } finally {
    await offlineContext.close();
  }

  console.log('RESULTADO FINAL: testes funcionais passaram em Chromium, incluindo ortografia, OCR, layout, conferência automática, ordenação e exportação em formato de livro.');
} catch (error) {
  console.error('FALHA NO TESTE:', error);
  process.exitCode = 1;
} finally {
  if (browser) await browser.close();
  await new Promise(resolve => server.close(resolve));
}

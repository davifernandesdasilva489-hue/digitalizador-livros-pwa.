(() => {
  'use strict';

  const DB_NAME = 'digitalizador-livros-local';
  const DB_VERSION = 1;
  const STORE = 'projects';
  const $ = id => document.getElementById(id);
  const state = { db: null, projects: [], activeProject: null, selectedPageId: null, pendingPdf: null, installPrompt: null, worker: null, busy: false, libPromises: new Map(), thumbUrls: new Map() };

  function loadExternalScript(key, url, globalName) {
    if (window[globalName]) return Promise.resolve(window[globalName]);
    if (state.libPromises.has(key)) return state.libPromises.get(key);
    const promise = new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = url; script.async = true; script.crossOrigin = 'anonymous';
      script.onload = () => window[globalName] ? resolve(window[globalName]) : reject(new Error(`A biblioteca ${key} carregou sem disponibilizar o recurso esperado.`));
      script.onerror = () => reject(new Error(`Não foi possível carregar ${key}. Confira a conexão e tente novamente.`));
      document.head.appendChild(script);
    }).catch(error => { state.libPromises.delete(key); throw error; });
    state.libPromises.set(key, promise); return promise;
  }
  async function ensurePdfJs() {
    const lib = await loadExternalScript('PDF.js', 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.min.js', 'pdfjsLib');
    lib.GlobalWorkerOptions.workerSrc = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';
    return lib;
  }
  async function ensureTesseract() { return loadExternalScript('Tesseract.js', 'https://cdn.jsdelivr.net/npm/tesseract.js@5/dist/tesseract.min.js', 'Tesseract'); }
  async function ensureJSZip() { return loadExternalScript('JSZip', 'https://cdn.jsdelivr.net/npm/jszip@3.10.1/dist/jszip.min.js', 'JSZip'); }

  function makeId() { return (crypto.randomUUID ? crypto.randomUUID() : `id-${Date.now()}-${Math.random().toString(16).slice(2)}`); }
  function escapeHtml(value = '') { return String(value).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])); }
  function words(text = '') { return (text.match(/[\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)?/gu) || []).length; }
  function formatDate(value) { return new Intl.DateTimeFormat('pt-BR', {dateStyle:'medium'}).format(new Date(value)); }
  function openDb() {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, DB_VERSION);
      request.onupgradeneeded = () => { const db = request.result; if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE, {keyPath:'id'}); };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }
  function dbRequest(mode, operation) {
    return new Promise((resolve, reject) => {
      const tx = state.db.transaction(STORE, mode);
      const store = tx.objectStore(STORE);
      const req = operation(store);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  async function allProjects() { return (await dbRequest('readonly', store => store.getAll())).sort((a,b) => b.updatedAt - a.updatedAt); }
  async function saveProject(project = state.activeProject) {
    if (!project) return;
    project.updatedAt = Date.now();
    await dbRequest('readwrite', store => store.put(project));
    state.projects = await allProjects();
    renderHome();
    renderWorkspaceHeader();
  }
  function showToast(message) {
    const toast = $('toast'); toast.textContent = message; toast.classList.add('show');
    clearTimeout(showToast.timer); showToast.timer = setTimeout(() => toast.classList.remove('show'), 2800);
  }
  function showMessage(title, body) {
    $('messageTitle').textContent = title; $('messageBody').textContent = body;
    $('messageDialog').showModal();
  }
  function switchView(name) {
    $('homeView').classList.toggle('active', name === 'home');
    $('workspaceView').classList.toggle('active', name === 'workspace');
    window.scrollTo({top:0,behavior:'smooth'});
  }
  function renderHome() {
    const list = $('projectList'); list.replaceChildren();
    $('projectCount').textContent = `${state.projects.length} ${state.projects.length === 1 ? 'livro' : 'livros'}`;
    $('emptyState').classList.toggle('hidden', state.projects.length > 0);
    state.projects.forEach(project => {
      const card = document.createElement('button'); card.type = 'button'; card.className = 'project-card';
      const reviewed = project.pages.filter(p => p.reviewed).length;
      card.innerHTML = `<div class="project-card-top"><div class="project-cover">▤</div><span class="project-date">${formatDate(project.updatedAt)}</span></div><h3>${escapeHtml(project.title)}</h3><p>${escapeHtml(project.author || 'Autor não informado')}</p><div class="project-meta"><span>${project.pages.length} páginas</span><span>${reviewed} conferidas</span></div>`;
      card.addEventListener('click', () => openProject(project.id)); list.appendChild(card);
    });
  }
  function pageOrder(project) {
    return [...project.pages].sort((a,b) => (a.order ?? 0) - (b.order ?? 0));
  }
  function selectedPage() { return state.activeProject?.pages.find(p => p.id === state.selectedPageId) || null; }
  function updateProgress() {
    const pages = state.activeProject?.pages || []; const reviewed = pages.filter(p => p.reviewed).length;
    const percent = pages.length ? reviewed / pages.length * 100 : 0;
    $('reviewProgress').style.width = `${percent}%`;
    $('reviewProgressText').textContent = `${reviewed} de ${pages.length} páginas conferidas`;
  }
  function renderWorkspaceHeader() {
    const project = state.activeProject; if (!project) return;
    $('workspaceTitle').textContent = project.title;
    $('workspaceMeta').textContent = project.author ? `${project.author} · atualizado em ${formatDate(project.updatedAt)}` : `Atualizado em ${formatDate(project.updatedAt)}`;
    $('pageCount').textContent = project.pages.length;
    updateProgress();
  }
  function thumbUrl(page) {
    if (!page.imageBlob) return '';
    if (!state.thumbUrls.has(page.id)) state.thumbUrls.set(page.id, URL.createObjectURL(page.imageBlob));
    return state.thumbUrls.get(page.id);
  }
  function renderPageList() {
    const list = $('pageList'); list.replaceChildren();
    const pages = pageOrder(state.activeProject);
    if (!pages.length) { list.innerHTML = '<div class="sidebar-empty">Adicione fotos ou um PDF para começar.</div>'; return; }
    pages.forEach((page, index) => {
      const button = document.createElement('button'); button.type = 'button';
      button.className = `page-item ${page.id === state.selectedPageId ? 'active' : ''}`;
      const thumb = page.imageBlob ? `<img class="page-thumb" src="${thumbUrl(page)}" alt="">` : '<span class="page-mini-placeholder">▤</span>';
      button.innerHTML = `${thumb}<span class="page-item-copy"><strong>${escapeHtml(page.printedPage ? `Página ${page.printedPage}` : `Captura ${index + 1}`)}</strong><small>${escapeHtml(page.chapter || 'Sem capítulo')}</small></span><i class="page-dot ${page.reviewed ? 'reviewed' : ''}"></i>`;
      button.addEventListener('click', () => selectPage(page.id)); list.appendChild(button);
    });
  }
  function detectFlags(text) {
    const flags = [];
    if (/(?:^|\s)\|(?:\s|$)/m.test(text)) flags.push('Barra vertical isolada: confira se é artefato de OCR ou símbolo original.');
    if (/\ufffd|[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(text)) flags.push('Caractere inválido ou de substituição encontrado.');
    if (/(?:[\p{L}]{2,})-[ \t]*\n[ \t]*[\p{Ll}]{2,}/u.test(text)) flags.push('Possível palavra dividida no fim da linha: compare com a fotografia.');
    if (/(?:^|\s)[oO0][nN](?:\s|$)/m.test(text)) flags.push('Token curto suspeito (oN/0N): compare com a imagem.');
    if (/[\p{L}]{2,}\s{3,}[\p{L}]{2,}/u.test(text)) flags.push('Espaçamento incomum: confira o alinhamento e a leitura da linha.');
    return flags;
  }
  function renderEditor() {
    const page = selectedPage();
    $('noPageState').classList.toggle('hidden', !!page);
    $('pageEditor').classList.toggle('hidden', !page);
    if (!page) return;
    $('pageHeading').textContent = page.printedPage ? `Página ${page.printedPage}` : `Captura ${pageOrder(state.activeProject).findIndex(p => p.id === page.id) + 1}`;
    $('printedPageInput').value = page.printedPage || '';
    $('chapterInput').value = page.chapter || '';
    $('pageTextInput').value = page.text || '';
    $('wordCount').textContent = `${words(page.text || '')} palavras`;
    $('pageStatus').textContent = page.reviewed ? 'Conferida manualmente' : page.text ? 'Revisar' : 'Pendente';
    $('pageStatus').className = `status-badge ${page.reviewed ? 'status-reviewed' : page.text ? 'status-ocr' : 'status-pending'}`;
    const img = $('pagePreview');
    if (page.imageBlob) { if (img.dataset.objectUrl) URL.revokeObjectURL(img.dataset.objectUrl); const url = URL.createObjectURL(page.imageBlob); img.dataset.objectUrl = url; img.src = url; img.classList.add('visible'); $('imagePlaceholder').classList.add('hidden'); }
    else { img.classList.remove('visible'); $('imagePlaceholder').classList.remove('hidden'); }
    const flags = detectFlags(page.text || ''); const warning = $('pageWarnings');
    warning.classList.toggle('hidden', flags.length === 0);
    warning.innerHTML = flags.length ? `<strong>O que merece conferência:</strong><ul>${flags.map(f=>`<li>${escapeHtml(f)}</li>`).join('')}</ul>` : '';
  }
  async function selectPage(id) { state.selectedPageId = id; renderPageList(); renderEditor(); }
  async function openProject(id) {
    state.activeProject = await dbRequest('readonly', store => store.get(id));
    if (!state.activeProject) return showMessage('Projeto não encontrado','Este projeto pode ter sido removido do armazenamento local.');
    state.selectedPageId = pageOrder(state.activeProject)[0]?.id || null;
    renderWorkspaceHeader(); renderPageList(); renderEditor(); switchView('workspace');
  }
  async function createProject(title, author) {
    const project = {id:makeId(),title:title.trim(),author:author.trim(),createdAt:Date.now(),updatedAt:Date.now(),pages:[]};
    await dbRequest('readwrite', store => store.put(project)); state.projects = await allProjects(); renderHome(); await openProject(project.id);
  }
  function updateCurrentPageFromForm() {
    const page = selectedPage(); if (!page) return;
    page.printedPage = $('printedPageInput').value.trim(); page.chapter = $('chapterInput').value.trim() || 'Capítulo 1'; page.text = $('pageTextInput').value;
    page.reviewed = false; page.status = page.text.trim() ? 'revisar' : 'pendente';
  }
  async function saveCurrentPage() {
    if (!selectedPage()) return;
    updateCurrentPageFromForm(); await saveProject(); renderPageList(); renderEditor(); showToast('Revisão salva neste dispositivo.');
  }
  async function importPhotos(files) {
    if (!state.activeProject || !files.length) return;
    const accepted = [...files].filter(f => f.type.startsWith('image/')).sort((a,b)=>a.name.localeCompare(b.name,'pt-BR',{numeric:true}));
    if (!accepted.length) return showMessage('Nenhuma imagem encontrada','Escolha arquivos JPG, PNG, WebP ou outra imagem compatível com o navegador.');
    let order = Math.max(-1,...state.activeProject.pages.map(p=>p.order ?? -1)) + 1;
    accepted.forEach(file => state.activeProject.pages.push({id:makeId(),order:order++,filename:file.name,imageBlob:file,text:'',printedPage:'',chapter:'Capítulo 1',reviewed:false,status:'pendente'}));
    await saveProject(); state.selectedPageId = state.activeProject.pages.at(-accepted.length).id; renderPageList(); renderEditor(); showToast(`${accepted.length} foto(s) adicionada(s).`);
  }
  async function importPdfRange(file,start,end) {
    if (!state.activeProject) return;
    $('pdfRangeDialog').close(); setBusy(true);
    try {
      await ensurePdfJs();
      const buffer = await file.arrayBuffer(); const pdf = await pdfjsLib.getDocument({data:buffer}).promise;
      const from = Math.max(1,Math.min(start,pdf.numPages)); const to = Math.max(from,Math.min(end,pdf.numPages));
      let order = Math.max(-1,...state.activeProject.pages.map(p=>p.order ?? -1)) + 1;
      for (let n=from;n<=to;n++) {
        $('ocrProgressWrap').classList.remove('hidden'); $('ocrProgress').style.width = `${((n-from)/(to-from+1))*100}%`; $('ocrProgressText').textContent = `Preparando página ${n} de ${to} do PDF…`;
        const page = await pdf.getPage(n);
        const baseViewport = page.getViewport({scale:1});
        const renderScale = Math.min(2.0, 2400 / Math.max(baseViewport.width, baseViewport.height));
        const viewport = page.getViewport({scale:renderScale});
        const canvas = document.createElement('canvas'); const context = canvas.getContext('2d',{willReadFrequently:true});
        canvas.width = Math.ceil(viewport.width); canvas.height = Math.ceil(viewport.height);
        await page.render({canvasContext:context,viewport}).promise;
        const blob = await new Promise((resolve,reject)=>canvas.toBlob(b=>b?resolve(b):reject(new Error('Não foi possível converter a página do PDF.')),'image/jpeg',0.9));
        state.activeProject.pages.push({id:makeId(),order:order++,filename:`${file.name} · página ${n}`,imageBlob:blob,text:'',printedPage:'',chapter:'Capítulo 1',reviewed:false,status:'pendente',sourcePdfPage:n});
        page.cleanup(); canvas.width=1; canvas.height=1;
      }
      await saveProject(); state.selectedPageId = state.activeProject.pages.at(-1)?.id || null; renderPageList(); renderEditor(); showToast(`${to-from+1} página(s) importada(s) do PDF.`);
    } finally { setBusy(false); $('ocrProgressWrap').classList.add('hidden'); }
  }
  function setBusy(value) {
    state.busy=value;
    ['runOcrButton','sortPagesButton','exportEpubButton','exportPdfButton','newProjectButton'].forEach(id=>{const el=$(id);if(el)el.disabled=value;});
  }
  async function getOcrWorker() {
    if (state.worker) return state.worker;
    await ensureTesseract();
    state.worker = await Tesseract.createWorker('por', 1, {
      langPath: 'https://tessdata.projectnaptha.com/4.0.0',
      logger: message => {
        if (message.status === 'loading tesseract core') { $('ocrProgressText').textContent = 'Carregando mecanismo de OCR…'; }
        else if (message.status === 'loading language traineddata') { $('ocrProgressText').textContent = 'Baixando o idioma português para o OCR…'; }
      }
    });
    try {
      await state.worker.setParameters({
        tessedit_pageseg_mode: '4',
        preserve_interword_spaces: '1',
        user_defined_dpi: '300'
      });
    } catch (_) { /* Mantém os padrões se algum parâmetro não estiver disponível. */ }
    return state.worker;
  }

  // Prepara uma cópia temporária para OCR. A imagem original nunca é alterada:
  // ampliação moderada, escala de cinza, contraste leve e margem branca.
  async function prepareImageForOcr(blob) {
    const bitmap = await createImageBitmap(blob);
    const maxDimension = Math.max(bitmap.width, bitmap.height);
    const scale = Math.min(2.1, 2400 / maxDimension);
    const border = 24;
    const width = Math.max(1, Math.round(bitmap.width * scale));
    const height = Math.max(1, Math.round(bitmap.height * scale));
    const canvas = document.createElement('canvas');
    canvas.width = width + border * 2;
    canvas.height = height + border * 2;
    const context = canvas.getContext('2d', {willReadFrequently:true});
    context.fillStyle = '#fff';
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.imageSmoothingEnabled = true;
    context.imageSmoothingQuality = 'high';
    context.drawImage(bitmap, border, border, width, height);
    bitmap.close?.();
    const image = context.getImageData(0, 0, canvas.width, canvas.height);
    const data = image.data;
    const contrast = 1.12;
    for (let i = 0; i < data.length; i += 4) {
      const gray = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
      const adjusted = Math.max(0, Math.min(255, (gray - 128) * contrast + 128));
      data[i] = data[i + 1] = data[i + 2] = adjusted;
    }
    context.putImageData(image, 0, 0);
    return canvas;
  }
  async function runOcr() {
    const pending = pageOrder(state.activeProject).filter(p=>p.imageBlob && !p.text.trim());
    if (!pending.length) return showMessage('Nenhuma página pendente','Todas as páginas com imagem já têm uma transcrição. Você pode revisar ou corrigir o texto manualmente.');
    setBusy(true); $('ocrProgressWrap').classList.remove('hidden');
    let worker;
    try {
      worker = await getOcrWorker();
      for (let i=0;i<pending.length;i++) {
        const page = pending[i]; $('ocrProgress').style.width = `${(i/pending.length)*100}%`; $('ocrProgressText').textContent = `Reconhecendo ${i+1} de ${pending.length}: ${page.filename || 'página'}`;
        let ocrCanvas;
        try {
          ocrCanvas = await prepareImageForOcr(page.imageBlob);
          const result = await worker.recognize(ocrCanvas);
          page.text = (result.data.text || '').trim();
          page.status = page.text ? 'revisar' : 'vazio';
          page.reviewed = false;
          page.ocrConfidence = result.data.confidence ?? null;
          page.ocrProfile = 'pt-book-upscale-gray-contrast-v2';
        } finally {
          if (ocrCanvas) { ocrCanvas.width = 1; ocrCanvas.height = 1; }
        }
        await saveProject();
        if (i===0) { state.selectedPageId=page.id; renderPageList(); renderEditor(); }
      }
      $('ocrProgress').style.width='100%'; $('ocrProgressText').textContent=`Concluído: ${pending.length} página(s) reconhecida(s).`;
      renderPageList(); renderEditor(); showToast('OCR concluído. Revise as páginas antes de exportar.');
    } catch (error) {
      showMessage('Não foi possível concluir o OCR',`${error.message || error}\n\nAs páginas já processadas foram salvas. Você pode tentar novamente depois.`);
    } finally { setBusy(false); setTimeout(()=>$('ocrProgressWrap').classList.add('hidden'),2500); }
  }
  async function sortByPrintedPage() {
    const pages=state.activeProject.pages; const nums=pages.map(p=>String(p.printedPage||'').trim());
    if (pages.length<2 || nums.some(n=>!/^\d+$/.test(n)) || new Set(nums).size!==nums.length) {
      return showMessage('Não foi possível ordenar automaticamente','Preencha o fólio impresso de todas as páginas com números únicos. Se houver páginas romanas, sem número ou repetidas, confira a sequência manualmente.');
    }
    pages.sort((a,b)=>Number(a.printedPage)-Number(b.printedPage)); pages.forEach((p,i)=>p.order=i);
    await saveProject(); renderPageList(); showToast('Páginas ordenadas pelo fólio impresso.');
  }
  function pageAsParagraphs(text) {
    return String(text||'').trim().split(/\n\s*\n+/).map(p=>p.replace(/\s*\n\s*/g,' ').trim()).filter(Boolean);
  }
  function buildBookHtml(project) {
    const pages=pageOrder(project); const groups=[];
    pages.forEach(page=>{const chapter=(page.chapter||'Capítulo 1').trim();let group=groups.find(g=>g.title===chapter);if(!group){group={title:chapter,pages:[]};groups.push(group);}group.pages.push(page);});
    return {pages,groups};
  }
  async function exportEpub() {
    if (!state.activeProject?.pages.length) return showMessage('Livro sem páginas','Adicione e transcreva pelo menos uma página antes de exportar.');
    try { await ensureJSZip(); } catch (error) { return showMessage('Biblioteca EPUB indisponível',error.message||String(error)); }
    const empty=state.activeProject.pages.filter(p=>!p.text.trim()).length;
    if (empty && !confirm(`${empty} página(s) ainda não têm texto. O EPUB será gerado sem o conteúdo dessas páginas. Continuar?`)) return;
    setBusy(true);
    try {
      const zip=new JSZip(); zip.file('mimetype','application/epub+zip',{compression:'STORE'});
      zip.folder('META-INF').file('container.xml','<?xml version="1.0" encoding="UTF-8"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>');
      const {groups}=buildBookHtml(state.activeProject); const oebps=zip.folder('OEBPS');
      const esc=escapeHtml; const chapterLinks=[]; const manifest=[]; const spine=[];
      oebps.file('style.css','body{font-family:serif;line-height:1.55;margin:5%;}h1{break-before:page;}p{margin:0 0 .8em;text-indent:1.2em;text-align:start;} .pagebreak{display:block;margin:1.5em 0;color:#777;font-size:.8em;text-indent:0;}');
      manifest.push('<item id="style" href="style.css" media-type="text/css"/>');
      for(let i=0;i<groups.length;i++){
        const group=groups[i], filename=`chapter-${i+1}.xhtml`,id=`chapter${i+1}`;
        const content=group.pages.map(page=>{
          const folio=page.printedPage?`Página ${esc(page.printedPage)}`:`Captura ${page.order+1}`;
          const mark=`<span id="page-${page.order+1}" class="pagebreak" epub:type="pagebreak" title="${esc(page.printedPage||String(page.order+1))}">${folio}</span>`;
          const paras=pageAsParagraphs(page.text).map(p=>`<p>${esc(p)}</p>`).join('');
          return `${mark}${paras||'<p>[Página sem transcrição]</p>'}`;
        }).join('');
        const xhtml=`<?xml version="1.0" encoding="UTF-8"?><html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" lang="pt-BR"><head><title>${esc(group.title)}</title><link rel="stylesheet" type="text/css" href="style.css"/></head><body><h1>${esc(group.title)}</h1>${content}</body></html>`;
        oebps.file(filename,xhtml);manifest.push(`<item id="${id}" href="${filename}" media-type="application/xhtml+xml"/>`);spine.push(`<itemref idref="${id}"/>`);chapterLinks.push(`<li><a href="${filename}">${esc(group.title)}</a></li>`);
      }
      oebps.file('nav.xhtml',`<?xml version="1.0" encoding="UTF-8"?><html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" lang="pt-BR"><head><title>Navegação</title></head><body><nav epub:type="toc" id="toc"><h1>Sumário</h1><ol>${chapterLinks.join('')}</ol></nav></body></html>`);
      manifest.push('<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>');
      const identifier=`urn:uuid:${project.id}`; const opf=`<?xml version="1.0" encoding="UTF-8"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="book-id"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="book-id">${esc(identifier)}</dc:identifier><dc:title>${esc(project.title)}</dc:title><dc:language>pt-BR</dc:language>${project.author?`<dc:creator>${esc(project.author)}</dc:creator>`:''}<meta property="dcterms:modified">${new Date().toISOString().replace(/\.\d{3}Z$/,'Z')}</meta></metadata><manifest>${manifest.join('')}</manifest><spine>${spine.join('')}</spine></package>`;
      oebps.file('content.opf',opf);
      const blob=await zip.generateAsync({type:'blob',mimeType:'application/epub+zip',compression:'DEFLATE',compressionOptions:{level:6}});
      downloadBlob(blob,`${slug(project.title)}.epub`); showToast('EPUB gerado. Confira o arquivo em um leitor de EPUB.');
    } catch(error){showMessage('Falha ao gerar EPUB',error.message||String(error));} finally{setBusy(false);}
  }
  function downloadBlob(blob,filename){const url=URL.createObjectURL(blob);const a=document.createElement('a');a.href=url;a.download=filename;document.body.appendChild(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(url),2000);}
  function slug(text){return (text||'livro').normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/^-|-$/g,'')||'livro';}
  function exportPdf() {
    if(!state.activeProject?.pages.length)return showMessage('Livro sem páginas','Adicione páginas antes de preparar o PDF.');
    const {groups}=buildBookHtml(state.activeProject); const esc=escapeHtml;
    const body=groups.map(group=>`<section class="chapter"><h1>${esc(group.title)}</h1>${group.pages.map(page=>`<article class="source-page"><div class="folio">${page.printedPage?`Página ${esc(page.printedPage)}`:`Captura ${page.order+1}`}</div>${pageAsParagraphs(page.text).map(p=>`<p>${esc(p)}</p>`).join('')||'<p>[Página sem transcrição]</p>'}</article>`).join('')}</section>`).join('');
    const html=`<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><title>${esc(state.activeProject.title)}</title><style>body{font-family:Georgia,serif;color:#111;line-height:1.55;margin:18mm}h1{text-align:center;margin:0 0 24mm;font-size:22pt;break-before:page}.chapter:first-child h1{break-before:auto}.folio{font-size:9pt;color:#666;text-align:center;margin:0 0 12mm}.source-page{break-after:page;page-break-after:always}p{font-size:11pt;text-align:justify;text-indent:1.2cm;margin:0 0 .8em}@page{size:A5;margin:18mm}</style></head><body><header><h1>${esc(state.activeProject.title)}</h1>${state.activeProject.author?`<p style="text-align:center;text-indent:0">${esc(state.activeProject.author)}</p>`:''}</header>${body}<script>window.addEventListener('load',()=>setTimeout(()=>window.print(),600));</script></body></html>`;
    const printWindow=window.open('','_blank');
    if(!printWindow)return showMessage('Pop-up bloqueado','Permita a abertura da janela de impressão para salvar o PDF.');
    printWindow.document.open();printWindow.document.write(html);printWindow.document.close();
  }
  async function blobToDataUrl(blob){return new Promise((resolve,reject)=>{const reader=new FileReader();reader.onload=()=>resolve(reader.result);reader.onerror=()=>reject(reader.error);reader.readAsDataURL(blob);});}
  async function dataUrlToBlob(data){const response=await fetch(data);return response.blob();}
  async function exportBackup(){
    if(!state.activeProject)return;const project={...state.activeProject,pages:[]};
    for(const page of pageOrder(state.activeProject)){project.pages.push({...page,imageBlob:page.imageBlob?await blobToDataUrl(page.imageBlob):null});}
    const blob=new Blob([JSON.stringify({format:'digitalizador-backup-v1',project},null,2)],{type:'application/json'});
    downloadBlob(blob,`${slug(state.activeProject.title)}-backup.json`);showToast('Backup preparado. Guarde o arquivo em local seguro.');
  }
  async function restoreBackup(file){
    const payload=JSON.parse(await file.text());if(payload.format!=='digitalizador-backup-v1'||!payload.project?.pages)throw new Error('Este arquivo não parece ser um backup válido do Digitalizador.');
    const project={...payload.project,pages:[]};for(const page of payload.project.pages)project.pages.push({...page,imageBlob:page.imageBlob?await dataUrlToBlob(page.imageBlob):null});
    project.id=makeId();project.title=`${project.title} (cópia)`;project.updatedAt=Date.now();
    await dbRequest('readwrite',store=>store.put(project));state.projects=await allProjects();renderHome();await openProject(project.id);showToast('Backup restaurado como um novo projeto.');
  }
  async function deleteCurrentPage(){
    const page=selectedPage();if(!page||!confirm('Excluir esta página e sua imagem do armazenamento local?'))return;
    state.activeProject.pages=state.activeProject.pages.filter(p=>p.id!==page.id);const thumb=state.thumbUrls.get(page.id);if(thumb)URL.revokeObjectURL(thumb);state.thumbUrls.delete(page.id);state.selectedPageId=pageOrder(state.activeProject)[0]?.id||null;
    await saveProject();renderPageList();renderEditor();showToast('Página excluída.');
  }
  async function deleteCurrentProject(){
    if(!state.activeProject||!confirm(`Excluir o projeto “${state.activeProject.title}” e todas as páginas armazenadas neste aparelho? Esta ação não pode ser desfeita.`))return;
    await dbRequest('readwrite',store=>store.delete(state.activeProject.id));state.activeProject=null;state.projects=await allProjects();renderHome();switchView('home');showToast('Projeto excluído.');
  }

  function bindEvents(){
    $('newProjectButton').addEventListener('click',()=>{$('newProjectDialog').showModal();$('newTitleInput').focus();});
    $('emptyCreateButton').addEventListener('click',()=>{$('newProjectDialog').showModal();$('newTitleInput').focus();});
    $('cancelNewProject').addEventListener('click',()=>$('newProjectDialog').close());
    $('newProjectForm').addEventListener('submit',async event=>{event.preventDefault();const title=$('newTitleInput').value,author=$('newAuthorInput').value;$('newProjectDialog').close();$('newProjectForm').reset();await createProject(title,author);});
    $('backHomeButton').addEventListener('click',()=>switchView('home'));
    $('photoInput').addEventListener('change',async event=>{await importPhotos([...event.target.files]);event.target.value='';});
    $('pdfInput').addEventListener('change',async event=>{const file=event.target.files?.[0];event.target.value='';if(!file)return;try{await ensurePdfJs();const pdf=await pdfjsLib.getDocument({data:await file.arrayBuffer()}).promise;state.pendingPdf=file;$('pdfRangeInfo').textContent=`${file.name} · ${pdf.numPages} páginas detectadas.`;$('pdfStartInput').value=1;$('pdfEndInput').value=pdf.numPages;$('pdfEndInput').max=pdf.numPages;$('pdfRangeDialog').showModal();}catch(error){showMessage('Não foi possível abrir o PDF',error.message||String(error));}});
    $('cancelPdfImport').addEventListener('click',()=>$('pdfRangeDialog').close());
    $('pdfRangeForm').addEventListener('submit',async event=>{event.preventDefault();const start=Number($('pdfStartInput').value),end=Number($('pdfEndInput').value);if(!start||!end||end<start)return showMessage('Intervalo inválido','A página final deve ser igual ou maior que a inicial.');try{await importPdfRange(state.pendingPdf,start,end);state.pendingPdf=null;}catch(error){showMessage('Falha ao importar PDF',error.message||String(error));}});
    $('savePageButton').addEventListener('click',saveCurrentPage);
    $('markReviewedButton').addEventListener('click',async()=>{if(!selectedPage())return;updateCurrentPageFromForm();const page=selectedPage();page.reviewed=true;page.status='conferida';await saveProject();renderPageList();renderEditor();showToast('Página marcada como conferida manualmente.');});
    $('deletePageButton').addEventListener('click',deleteCurrentPage);
    $('pageTextInput').addEventListener('input',()=>{$('wordCount').textContent=`${words($('pageTextInput').value)} palavras`;});
    $('runOcrButton').addEventListener('click',runOcr);$('sortPagesButton').addEventListener('click',sortByPrintedPage);
    $('exportEpubButton').addEventListener('click',exportEpub);$('exportPdfButton').addEventListener('click',exportPdf);
    $('backupButton').addEventListener('click',exportBackup);$('restoreInput').addEventListener('change',async e=>{const file=e.target.files?.[0];e.target.value='';if(!file)return;try{await restoreBackup(file);}catch(error){showMessage('Falha ao restaurar backup',error.message||String(error));}});
    $('deleteProjectButton').addEventListener('click',deleteCurrentProject);
    $('closeMessageButton').addEventListener('click',()=>$('messageDialog').close());$('confirmMessageButton').addEventListener('click',()=>$('messageDialog').close());
    $('projectMenuButton').addEventListener('click',()=>showMessage('Opções do projeto','Você pode baixar um backup para transferir o livro a outro navegador ou excluir o projeto pelo botão no final da tela.'));
    window.addEventListener('beforeinstallprompt',event=>{event.preventDefault();state.installPrompt=event;$('installButton').classList.remove('hidden');});
    $('installButton').addEventListener('click',async()=>{if(!state.installPrompt){showMessage('Instalar no Android','No Chrome, abra o menu ⋮ e escolha “Instalar aplicativo” ou “Adicionar à tela inicial”.');return;}state.installPrompt.prompt();await state.installPrompt.userChoice;state.installPrompt=null;$('installButton').classList.add('hidden');});
    window.addEventListener('appinstalled',()=>showToast('Digitalizador instalado no aparelho.'));
  }

  async function init(){
    bindEvents();
    try {
      if (navigator.storage?.persist) {
        try { await navigator.storage.persist(); } catch (_) { /* A decisão é do navegador; o backup continua obrigatório. */ }
      }
      state.db=await openDb();state.projects=await allProjects();renderHome();
    }
    catch(error){showMessage('Armazenamento indisponível','Este navegador não liberou o armazenamento local. Abra o aplicativo no Chrome atualizado e tente novamente.');}
    if('serviceWorker' in navigator){navigator.serviceWorker.register('./sw.js').catch(()=>{});}
  }
  window.addEventListener('DOMContentLoaded',init);
})();

(() => {
  'use strict';

  const DB_NAME = 'digitalizador-livros-local';
  const DB_VERSION = 5;
  const STORE = 'projects';
  const RESOURCE_STORE = 'resources';
  const VERO_COMMIT = '5cf23af85b47be6e398add826da1a02175be4238';
  const VERO_BASE = 'https://cdn.jsdelivr.net/gh/LibreOffice/dictionaries@' + VERO_COMMIT + '/pt_BR';
  const $ = id => document.getElementById(id);
  const state = { db: null, projects: [], activeProject: null, selectedPageId: null, pendingPdf: null, pdfLibPromise: null, installPrompt: null, worker: null, busy: false, updateNoticeShown: false, libPromises: new Map(), thumbUrls: new Map(), spellDictionary: null, spellDictionaryPromise: null, spellIssues: [], visualPreviewUrls: new Map(), visualEditMode: null, visualDraft: null };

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
    if (state.pdfLibPromise) return state.pdfLibPromise;
    state.pdfLibPromise = import('https://cdnjs.cloudflare.com/ajax/libs/pdf.js/6.5.438/pdf.min.mjs')
      .then(lib => {
        lib.GlobalWorkerOptions.workerSrc = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/6.5.438/pdf.worker.min.mjs';
        return lib;
      })
      .catch(error => {
        state.pdfLibPromise = null;
        throw new Error('Não foi possível carregar o mecanismo PDF.js atualizado: ' + (error?.message || error));
      });
    return state.pdfLibPromise;
  }
  async function ensureTesseract() { return loadExternalScript('Tesseract.js', 'https://cdn.jsdelivr.net/npm/tesseract.js@7.0.0/dist/tesseract.min.js', 'Tesseract'); }
  async function ensureJSZip() { return loadExternalScript('JSZip', 'https://cdn.jsdelivr.net/npm/jszip@3.10.2/dist/jszip.min.js', 'JSZip'); }

  async function loadVeroAsset(filename) {
    const id = 'vero-' + VERO_COMMIT + '-' + filename;
    const cached = await resourceRequest('readonly', store => store.get(id));
    if (cached && cached.content) return cached.content;
    const urls = [VERO_BASE + '/' + filename, 'https://raw.githubusercontent.com/LibreOffice/dictionaries/' + VERO_COMMIT + '/pt_BR/' + filename];
    let lastError = null;
    for (const url of urls) {
      try {
        const response = await fetch(url, {mode:'cors', credentials:'omit'});
        if (!response.ok) throw new Error('Falha ao baixar ' + filename + ' (HTTP ' + response.status + ').');
        const content = await response.text();
        await resourceRequest('readwrite', store => store.put({id, content, source:url, savedAt:Date.now()}));
        return content;
      } catch (error) { lastError = error; }
    }
    throw lastError || new Error('Não foi possível carregar ' + filename + '.');
  }
  async function ensurePortugueseDictionary() {
    if (state.spellDictionary && state.spellDictionary.loaded) return state.spellDictionary;
    if (state.spellDictionaryPromise) return state.spellDictionaryPromise;
    state.spellDictionaryPromise = (async () => {
      if (typeof window.Typo !== 'function') throw new Error('O mecanismo de verificação ortográfica não foi carregado. Atualize o aplicativo e tente novamente.');
      const files = await Promise.all([loadVeroAsset('pt_BR.aff'), loadVeroAsset('pt_BR.dic')]);
      return new Promise((resolve, reject) => {
        new window.Typo('pt_BR', files[0], files[1], {
          asyncLoad: true,
          loadedCallback: dictionary => { state.spellDictionary = dictionary; resolve(dictionary); },
          errorCallback: reject
        });
      });
    })();
    try { return await state.spellDictionaryPromise; }
    catch (error) { state.spellDictionaryPromise = null; throw error; }
  }

  function makeId() { return (crypto.randomUUID ? crypto.randomUUID() : `id-${Date.now()}-${Math.random().toString(16).slice(2)}`); }
  function escapeHtml(value = '') { return String(value).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])); }
  function words(text = '') { return (text.match(/[\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)?/gu) || []).length; }
  function formatDate(value) { return new Intl.DateTimeFormat('pt-BR', {dateStyle:'medium'}).format(new Date(value)); }
  function openDb() {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open(DB_NAME, DB_VERSION);
      request.onupgradeneeded = () => { const db = request.result; if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE, {keyPath:'id'}); if (!db.objectStoreNames.contains(RESOURCE_STORE)) db.createObjectStore(RESOURCE_STORE, {keyPath:'id'}); };
      request.onsuccess = () => {
        const db = request.result;
        db.onversionchange = () => db.close();
        resolve(db);
      };
      request.onerror = () => reject(request.error);
    });
  }
  function dbRequest(mode, operation) {
    return new Promise((resolve, reject) => {
      const tx = state.db.transaction(STORE, mode);
      const req = operation(tx.objectStore(STORE));
      let result;
      req.onsuccess = () => { result = req.result; };
      req.onerror = () => reject(req.error || new Error('Falha ao acessar os projetos locais.'));
      tx.oncomplete = () => resolve(result);
      tx.onerror = () => reject(tx.error || req.error || new Error('Falha na transação de projetos.'));
      tx.onabort = () => reject(tx.error || req.error || new Error('A gravação do projeto foi interrompida.'));
    });
  }
  function resourceRequest(mode, operation) {
    return new Promise((resolve, reject) => {
      const tx = state.db.transaction(RESOURCE_STORE, mode);
      const req = operation(tx.objectStore(RESOURCE_STORE));
      let result;
      req.onsuccess = () => { result = req.result; };
      req.onerror = () => reject(req.error || new Error('Falha ao acessar os recursos locais.'));
      tx.oncomplete = () => resolve(result);
      tx.onerror = () => reject(tx.error || req.error || new Error('Falha na transação de recursos.'));
      tx.onabort = () => reject(tx.error || req.error || new Error('A gravação do recurso foi interrompida.'));
    });
  }
  async function warnIfStorageNearLimit() {
    if (!navigator.storage?.estimate) return;
    try {
      const estimate = await navigator.storage.estimate();
      if (!Number.isFinite(estimate.usage) || !Number.isFinite(estimate.quota) || estimate.quota <= 0) return;
      const ratio = estimate.usage / estimate.quota;
      if (ratio >= 0.85) {
        const percent = Math.round(ratio * 100);
        showMessage(
          'Armazenamento quase cheio',
          `O navegador estima que este aplicativo está usando cerca de ${percent}% do espaço disponível. Baixe um backup do projeto e guarde-o fora deste aparelho antes de continuar.`
        );
      }
    } catch (_) { /* A estimativa de armazenamento não está disponível neste navegador. */ }
  }
  function hydrateProjectFromStorage(record) {
    if (!record) return record;
    const pages = (record.pages || []).map(page => {
      if (page.imageBlob instanceof Blob || !(page.imageBuffer instanceof ArrayBuffer)) return page;
      const {imageBuffer, imageType, ...metadata} = page;
      return {...metadata, imageBlob:new Blob([imageBuffer], {type:imageType || 'application/octet-stream'})};
    });
    return {...record, pages};
  }
  async function projectForStorage(project) {
    const pages = [];
    for (const page of (project.pages || [])) {
      if (page.imageBlob instanceof Blob) {
        const {imageBlob, ...metadata} = page;
        pages.push({...metadata, imageBuffer:await imageBlob.arrayBuffer(), imageType:imageBlob.type || 'application/octet-stream'});
      } else if (Object.prototype.hasOwnProperty.call(page, 'imageBlob')) {
        const {imageBlob, ...metadata} = page;
        pages.push(metadata);
      } else {
        pages.push({...page});
      }
    }
    return {...project, pages};
  }
  async function allProjects() {
    const records = await dbRequest('readonly', store => store.getAll());
    // A home screen needs metadata only; avoid retaining every book image in memory.
    return records.map(project => ({
      ...project,
      pages:(project.pages || []).map(({imageBlob, imageBuffer, imageType, ...metadata}) => metadata)
    })).sort((a,b) => b.updatedAt - a.updatedAt);
  }
  async function saveProject(project = state.activeProject) {
    if (!project) return;
    project.updatedAt = Date.now();
    const record = await projectForStorage(project);
    await dbRequest('readwrite', store => store.put(record));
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
      const reviewed = project.pages.filter(p => p.autoCheck?.status).length;
      card.innerHTML = `<div class="project-card-top"><div class="project-cover">▤</div><span class="project-date">${formatDate(project.updatedAt)}</span></div><h3>${escapeHtml(project.title)}</h3><p>${escapeHtml(project.author || 'Autor não informado')}</p><div class="project-meta"><span>${project.pages.length} páginas</span><span>${reviewed} conferidas</span></div>`;
      card.addEventListener('click', () => openProject(project.id)); list.appendChild(card);
    });
  }
  function pageOrder(project) {
    return [...project.pages].sort((a,b) => (a.order ?? 0) - (b.order ?? 0));
  }
  function selectedPage() { return state.activeProject?.pages.find(p => p.id === state.selectedPageId) || null; }
  function updateProgress() {
    const pages=state.activeProject?.pages||[],checked=pages.filter(p=>p.autoCheck?.status).length;
    $('reviewProgress').style.width=`${pages.length?checked/pages.length*100:0}%`;
    $('reviewProgressText').textContent=`${checked} de ${pages.length} páginas analisadas automaticamente`;
  }
  function analyzePage(page) {
    const issues=[],text=String(page.text||'').trim();
    if(!page.imageBlob)issues.push('Imagem original ausente.');
    if(!text)issues.push('Nenhum texto reconhecido ou digitado.');
    if(Number.isFinite(page.ocrConfidence)&&page.ocrConfidence<70)issues.push('Confiança média do OCR abaixo de 70%.');
    if((page.ocrLowConfidenceWords||[]).length)issues.push(`${page.ocrLowConfidenceWords.length} palavra(s) com baixa confiança.`);
    detectFlags(text).forEach(flag=>issues.push(flag));
    page.autoCheck={status:issues.length?'needs-attention':'passed',issues,checkedAt:Date.now(),wordCount:words(text)};
    return page.autoCheck;
  }
  function analyzeProjectPages(project=state.activeProject){if(!project)return;project.pages.forEach(analyzePage);updateProgress();}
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
    state.spellIssues = [];
    $('spellcheckPanel').classList.add('hidden');
    $('spellcheckResults').replaceChildren();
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
    if (page.imageBlob) { if (img.dataset.objectUrl) URL.revokeObjectURL(img.dataset.objectUrl); const url = URL.createObjectURL(page.imageBlob); img.dataset.objectUrl = url; img.onload=()=>{renderPageLayout(page);renderVisualRegionPanel(page);}; img.src = url; img.classList.add('visible'); $('imagePlaceholder').classList.add('hidden'); }
    else { img.classList.remove('visible'); $('imagePlaceholder').classList.remove('hidden'); }
    renderPageLayout(page);
    renderVisualRegionPanel(page);
    const visualPanel=$('visualPreservationPanel');
    visualPanel.classList.toggle('hidden',!page.imageBlob);
    const visualStatus=$('visualPreservationStatus');
    if(page.visualRecognition?.kind==='visual-only'){
      visualStatus.textContent='O OCR não encontrou texto legível. A segmentação procura recortar apenas os desenhos e ornamentos para inseri-los no fluxo do livro; a fotografia inteira fica apenas como referência.';
    } else if(page.visualRecognition?.kind==='text-plus-original'){
      visualStatus.textContent='Texto reconhecido. A análise procura áreas não textuais e apresenta cabeçalhos para revisão, para que logotipos e vinhetas entrem como recortes independentes.';
    } else {
      visualStatus.textContent='A fotografia original fica guardada como fonte. Detecte as regiões após executar o OCR para separar texto e elementos gráficos.';
    }
    const qualityPanel = $('ocrQualityPanel');
    const qualityStatus = $('ocrQualityStatus');
    const lowWords = $('ocrLowConfidenceWords');
    const hasOcrQuality = Number.isFinite(page.ocrConfidence);
    qualityPanel.classList.toggle('hidden', !hasOcrQuality);
    lowWords.replaceChildren();
    if (hasOcrQuality) {
      const confidence = Math.round(page.ocrConfidence);
      const mode = page.ocrSegmentation === '6' ? 'bloco uniforme' : 'coluna de texto';
      qualityStatus.textContent = `Confiança média estimada: ${confidence}% · leitura por ${mode}.${page.ocrPasses > 1 ? ' Foram comparadas duas configurações de leitura.' : ''}`;
      (page.ocrLowConfidenceWords || []).forEach(item => {
        const li = document.createElement('li');
        li.textContent = `${item.text} (${Math.round(item.confidence)}%)`;
        lowWords.appendChild(li);
      });
      if (!(page.ocrLowConfidenceWords || []).length) {
        const li = document.createElement('li');
        li.textContent = 'Nenhuma palavra isolada com confiança baixa foi destacada. Ainda é necessário conferir a página na imagem.';
        lowWords.appendChild(li);
      }
    }
    const check=page.autoCheck||analyzePage(page); $('autoCheckPanel').classList.remove('hidden'); $('autoCheckStatus').textContent=check.status==='passed'?'Verificações automáticas sem alertas. Isso não comprova fidelidade da transcrição.':'Atenção: '+check.issues.length+' ponto(s) precisam ser avaliados.'; $('autoCheckIssues').replaceChildren(); check.issues.forEach(issue=>{const li=document.createElement('li');li.textContent=issue;$('autoCheckIssues').appendChild(li);});
    const flags = detectFlags(page.text || ''); const warning = $('pageWarnings');
    warning.classList.toggle('hidden', flags.length === 0);
    warning.innerHTML = flags.length ? `<strong>O que merece conferência:</strong><ul>${flags.map(f=>`<li>${escapeHtml(f)}</li>`).join('')}</ul>` : '';
  }
  async function selectPage(id) { state.selectedPageId = id; renderPageList(); renderEditor(); }
  $('layoutLayerSelect').addEventListener('change',()=>renderPageLayout(selectedPage()));
  $('visualRegionList').addEventListener('change',async event=>{
    const select=event.target.closest('select[data-region-id]');if(!select)return;
    const page=selectedPage(),region=(page?.visualRegions||[]).find(item=>item.id===select.dataset.regionId);if(!region)return;
    region.kind=select.value;await saveProject();renderVisualRegionPanel(page);renderPageLayout(page);
    showToast('Tratamento do elemento visual salvo neste dispositivo.');
  });
  $('visualRegionList').addEventListener('click',async event=>{
    const button=event.target.closest('button[data-visual-action]');if(!button)return;
    const page=selectedPage(),id=button.dataset.regionId,region=(page?.visualRegions||[]).find(item=>item.id===id);if(!page||!region)return;
    if(button.dataset.visualAction==='zoom'){
      const preview=state.visualPreviewUrls.get(visualPreviewKey(page,region));if(!preview)return;
      const b=preview.bbox,scale=Math.min(680/(b.x1-b.x0),560/(b.y1-b.y0)),zoom=$('visualCropZoomImage');
      zoom.style.width=Math.max(1,(b.x1-b.x0)*scale)+'px';zoom.style.height=Math.max(1,(b.y1-b.y0)*scale)+'px';
      zoom.style.backgroundImage='url("'+preview.url+'")';zoom.style.backgroundSize=(preview.imageWidth*scale)+'px '+(preview.imageHeight*scale)+'px';zoom.style.backgroundPosition=(-b.x0*scale)+'px '+(-b.y0*scale)+'px';
      $('visualCropZoomDialog').showModal();
    }else if(button.dataset.visualAction==='edit'){
      state.visualEditMode='edit';state.visualEditRegionId=id;renderPageLayout(page);showToast('Arraste o retângulo para mover ou os quatro pontos para ajustar as bordas. Toque em “Concluir ajuste” quando terminar.');
      $('finishVisualRegionButton').classList.remove('hidden');$('finishVisualRegionButton').textContent='Concluir ajuste';
    }else if(button.dataset.visualAction==='split'){
      const axis=prompt('Como dividir este recorte? Digite H para corte horizontal ou V para corte vertical.');if(!axis)return;
      const b=region.bbox,vertical=/^v/i.test(axis),horizontal=/^h/i.test(axis);if(!vertical&&!horizontal)return showMessage('Divisão não realizada','Digite H ou V.');
      const middle=vertical?(b.x0+b.x1)/2:(b.y0+b.y1)/2,first={...region,id:'manual-split-'+Date.now()+'-a',label:'Recorte dividido 1/2',bbox:vertical?{...b,x1:middle}:{...b,y1:middle}},second={...region,id:'manual-split-'+Date.now()+'-b',label:'Recorte dividido 2/2',bbox:vertical?{...b,x0:middle}:{...b,y0:middle}};
      page.visualRegions=page.visualRegions.filter(item=>item.id!==id).concat(first,second);await saveProject();renderVisualRegionPanel(page);renderPageLayout(page);showToast('Região dividida em dois recortes independentes; revise ambos.');
    }else if(button.dataset.visualAction==='remove'){
      if(!confirm('Remover este candidato visual do projeto?'))return;
      page.visualRegions=page.visualRegions.filter(item=>item.id!==id);await saveProject();renderVisualRegionPanel(page);renderPageLayout(page);showToast('Candidato removido.');
    }
  });
  $('addVisualRegionButton').addEventListener('click',()=>{
    const page=selectedPage();if(!page)return;state.visualEditMode='draw';state.visualEditRegionId=null;state.visualDraft=null;
    renderPageLayout(page);$('finishVisualRegionButton').classList.remove('hidden');$('finishVisualRegionButton').textContent='Cancelar desenho';
    showToast('Desenhe um retângulo sobre a imagem para criar um recorte manual.');
  });
  $('finishVisualRegionButton').addEventListener('click',async()=>{
    const page=selectedPage();if(!page)return;
    if(state.visualEditMode==='draw'){state.visualEditMode=null;state.visualDraft=null;renderPageLayout(page);$('finishVisualRegionButton').classList.add('hidden');}
    else await finishVisualRegionEdit(page);
  });
  $('closeVisualCropZoom').addEventListener('click',()=>$('visualCropZoomDialog').close());


  function renderSpellcheckPanel(message) {
    const panel = $('spellcheckPanel');
    panel.classList.remove('hidden');
    $('spellcheckStatus').textContent = message;
    const list = $('spellcheckResults');
    list.replaceChildren();
    state.spellIssues.forEach(issue => {
      const item = document.createElement('li');
      item.className = 'spellcheck-item';
      const copy = document.createElement('div');
      copy.className = 'spellcheck-word';
      const word = document.createElement('strong');
      word.textContent = issue.word;
      const count = document.createElement('small');
      count.textContent = issue.count + (issue.count === 1 ? ' ocorrência' : ' ocorrências');
      copy.append(word, count);
      const actions = document.createElement('div');
      actions.className = 'spellcheck-actions';
      issue.suggestions.forEach(suggestion => {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'spellcheck-suggestion';
        button.dataset.spellAction = 'replace';
        button.dataset.spellWord = issue.word;
        button.dataset.spellSuggestion = suggestion;
        button.textContent = suggestion;
        button.title = 'Substituir todas as ocorrências desta palavra nesta página';
        actions.appendChild(button);
      });
      const ignore = document.createElement('button');
      ignore.type = 'button';
      ignore.className = 'spellcheck-ignore';
      ignore.dataset.spellAction = 'ignore';
      ignore.dataset.spellWord = issue.word;
      ignore.textContent = 'Ignorar';
      actions.appendChild(ignore);
      item.append(copy, actions);
      list.appendChild(item);
    });
  }
  function applyWordCase(suggestion, original) {
    if (/^\p{Lu}+$/u.test(original)) return suggestion.toLocaleUpperCase('pt-BR');
    if (/^\p{Lu}/u.test(original)) {
      const chars = Array.from(suggestion);
      if (chars.length) chars[0] = chars[0].toLocaleUpperCase('pt-BR');
      return chars.join('');
    }
    return suggestion.toLocaleLowerCase('pt-BR');
  }
  function escapeRegexWord(word) {
    return word.replace(/([\\^$.*+?()[\]{}|])/g, '\\$1');
  }
  function replaceWholeWord(text, word, suggestion) {
    const escaped = escapeRegexWord(word);
    const pattern = new RegExp('(^|[^\\p{L}\\p{M}\\p{N}])(' + escaped + ')(?=$|[^\\p{L}\\p{M}\\p{N}])', 'giu');
    return text.replace(pattern, (full, before, original) => before + applyWordCase(suggestion, original));
  }
  async function runSpellingReview() {
    const page = selectedPage();
    if (!page) return;
    const pageId = page.id;
    updateCurrentPageFromForm();
    await saveProject();
    const text = $('pageTextInput').value;
    if (!text.trim()) return showMessage('Não há texto para revisar', 'Execute o OCR ou digite a transcrição desta página antes de verificar a ortografia.');
    const button = $('spellcheckButton');
    button.disabled = true;
    state.spellIssues = [];
    renderSpellcheckPanel('Carregando o dicionário VERO pt-BR. Na primeira utilização, é necessário estar conectado à internet; os arquivos ficam guardados neste aparelho para as próximas verificações.');
    try {
      const dictionary = await ensurePortugueseDictionary();
      if (!selectedPage() || selectedPage().id !== pageId) return;
      $('spellcheckStatus').textContent = 'Dicionário carregado. Analisando as palavras desta página…';
      const tokens = text.match(/[\p{L}\p{M}]+(?:[-'’][\p{L}\p{M}]+)*/gu) || [];
      const unique = new Map();
      tokens.forEach(token => {
        const key = token.toLocaleLowerCase('pt-BR');
        const current = unique.get(key);
        if (current) current.count++;
        else unique.set(key, {word:token, count:1});
      });
      const issues = [];
      for (const entry of unique.values()) {
        const normalized = entry.word.toLocaleLowerCase('pt-BR');
        if (Array.from(normalized).length < 3 || /^\p{Lu}+$/u.test(entry.word)) continue;
        if (dictionary.check(entry.word) || dictionary.check(normalized)) continue;
        issues.push({...entry, suggestions:dictionary.suggest(normalized).slice(0,3)});
        if (issues.length >= 50) break;
      }
      state.spellIssues = issues;
      if (!issues.length) {
        renderSpellcheckPanel('Nenhuma palavra suspeita foi encontrada pelo VERO nesta página. Isso não garante que o OCR esteja correto; compare a transcrição com a imagem.');
      } else {
        const suffix = issues.length >= 50 ? ' (lista limitada às primeiras 50 palavras)' : '';
        renderSpellcheckPanel(issues.length + ' palavra(s) não encontrada(s) no dicionário VERO' + suffix + '. Nomes próprios, termos técnicos, estrangeirismos e grafias antigas também podem aparecer aqui.');
      }
    } catch (error) {
      if (selectedPage() && selectedPage().id === pageId) renderSpellcheckPanel('Não foi possível carregar ou processar o dicionário: ' + (error.message || error));
    } finally {
      button.disabled = false;
    }
  }
  async function handleSpellcheckAction(event) {
    const button = event.target.closest('button[data-spell-action]');
    if (!button) return;
    const word = button.dataset.spellWord || '';
    if (button.dataset.spellAction === 'ignore') {
      state.spellIssues = state.spellIssues.filter(issue => issue.word.toLocaleLowerCase('pt-BR') !== word.toLocaleLowerCase('pt-BR'));
      renderSpellcheckPanel('Palavra ignorada nesta revisão. As demais sugestões continuam disponíveis.');
      return;
    }
    const suggestion = button.dataset.spellSuggestion || '';
    const input = $('pageTextInput');
    const updated = replaceWholeWord(input.value, word, suggestion);
    if (updated === input.value) return;
    input.value = updated;
    $('wordCount').textContent = words(updated) + ' palavras';
    const page = selectedPage();
    if (page) {
      page.text = updated;
      page.reviewed = false;
      page.status = 'revisar';
      await saveProject();
      renderPageList();
    }
    state.spellIssues = state.spellIssues.filter(issue => issue.word.toLocaleLowerCase('pt-BR') !== word.toLocaleLowerCase('pt-BR'));
    renderSpellcheckPanel('Substituição aplicada: “' + word + '” → “' + suggestion + '”. Confira o resultado na imagem original.');
  }
  async function openProject(id) {
    const storedProject = await dbRequest('readonly', store => store.get(id));
    state.activeProject = hydrateProjectFromStorage(storedProject);
    if (!state.activeProject) return showMessage('Projeto não encontrado','Este projeto pode ter sido removido do armazenamento local.');
    analyzeProjectPages();
    const record = await projectForStorage(state.activeProject);
    await dbRequest('readwrite',store=>store.put(record));
    state.selectedPageId = pageOrder(state.activeProject)[0]?.id || null;
    renderWorkspaceHeader(); renderPageList(); renderEditor(); switchView('workspace');
  }
  async function createProject(title, author) {
    const project = {id:makeId(),title:title.trim(),author:author.trim(),createdAt:Date.now(),updatedAt:Date.now(),pages:[]};
    const record = await projectForStorage(project); await dbRequest('readwrite', store => store.put(record)); state.projects = await allProjects(); renderHome(); await openProject(project.id);
  }
  function updateCurrentPageFromForm() {
    const page = selectedPage(); if (!page) return;
    page.printedPage = $('printedPageInput').value.trim(); page.chapter = $('chapterInput').value.trim() || 'Capítulo 1'; page.text = $('pageTextInput').value;
    page.reviewed = false; page.status = page.text.trim() ? 'revisar' : 'pendente'; analyzePage(page);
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
    accepted.forEach(file => {
      // File herda de Blob, mas alguns WebKit/Safari falham ao serializar o objeto
      // File diretamente no IndexedDB. Persiste um Blob simples com o mesmo MIME.
      const imageBlob = file.slice(0, file.size, file.type || 'application/octet-stream');
      state.activeProject.pages.push({id:makeId(),order:order++,filename:file.name,imageBlob,text:'',printedPage:'',chapter:'Capítulo 1',reviewed:false,status:'pendente'});
    });
    await saveProject(); state.selectedPageId = state.activeProject.pages.at(-accepted.length).id; renderPageList(); renderEditor(); showToast(`${accepted.length} foto(s) adicionada(s).`); await warnIfStorageNearLimit();
  }
  async function importPdfRange(file,start,end) {
    if (!state.activeProject) return;
    $('pdfRangeDialog').close(); setBusy(true);
    try {
      const pdfjs = await ensurePdfJs();
      const buffer = await file.arrayBuffer(); const pdf = await pdfjs.getDocument({data:buffer,isEvalSupported:false}).promise;
      const from = Math.max(1,Math.min(start,pdf.numPages)); const to = Math.max(from,Math.min(end,pdf.numPages));
      let order = Math.max(-1,...state.activeProject.pages.map(p=>p.order ?? -1)) + 1;
      for (let n=from;n<=to;n++) {
        $('ocrProgressWrap').classList.remove('hidden'); $('ocrProgress').style.width = `${((n-from)/(to-from+1))*100}%`; $('ocrProgressText').textContent = `Preparando página ${n} de ${to} do PDF…`;
        const page = await pdf.getPage(n); const viewport = page.getViewport({scale:1.45});
        const canvas = document.createElement('canvas'); const context = canvas.getContext('2d',{willReadFrequently:true});
        canvas.width = Math.ceil(viewport.width); canvas.height = Math.ceil(viewport.height);
        await page.render({canvasContext:context,viewport}).promise;
        const blob = await new Promise((resolve,reject)=>canvas.toBlob(b=>b?resolve(b):reject(new Error('Não foi possível converter a página do PDF.')),'image/jpeg',0.9));
        state.activeProject.pages.push({id:makeId(),order:order++,filename:`${file.name} · página ${n}`,imageBlob:blob,text:'',printedPage:'',chapter:'Capítulo 1',reviewed:false,status:'pendente',sourcePdfPage:n});
        page.cleanup(); canvas.width=1; canvas.height=1;
      }
      await saveProject(); state.selectedPageId = state.activeProject.pages.at(-1)?.id || null; renderPageList(); renderEditor(); showToast(`${to-from+1} página(s) importada(s) do PDF.`); await warnIfStorageNearLimit();
    } finally { setBusy(false); $('ocrProgressWrap').classList.add('hidden'); }
  }
  function setBusy(value) {
    state.busy=value;
    ['runOcrButton','sortPagesButton','exportEpubButton','exportPdfButton','detectVisualRegionsButton','detectAllVisualRegionsButton','newProjectButton'].forEach(id=>{const el=$(id);if(el)el.disabled=value;});
  }
  async function getOcrWorker() {
    if (state.worker) return state.worker;
    await ensureTesseract();
    state.worker = await Tesseract.createWorker('por', 1, {
      langPath: 'https://cdn.jsdelivr.net/npm/@tesseract.js-data/por@1.0.0/4.0.0_best_int',
      logger: message => {
        if (message.status === 'loading tesseract core') { $('ocrProgressText').textContent = 'Carregando mecanismo de OCR…'; }
        else if (message.status === 'loading language traineddata') { $('ocrProgressText').textContent = 'Baixando o idioma português para o OCR…'; }
      }
    });
    try { await state.worker.setParameters({tessedit_pageseg_mode:'4',preserve_interword_spaces:'1'}); } catch (_) { /* Padrão do mecanismo caso a opção varie entre versões. */ }
    return state.worker;
  }
  async function prepareImageForOcr(blob) {
    let bitmap;
    try {
      bitmap = await createImageBitmap(blob);
      const longest = Math.max(bitmap.width, bitmap.height);
      const scale = longest < 1500 ? Math.min(1.5, 1500 / longest) : longest > 3200 ? 3200 / longest : 1;
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(bitmap.width * scale));
      canvas.height = Math.max(1, Math.round(bitmap.height * scale));
      const context = canvas.getContext('2d', {willReadFrequently:true});
      context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      const image = context.getImageData(0, 0, canvas.width, canvas.height);
      const pixels = image.data;
      for (let i = 0; i < pixels.length; i += 4) {
        const gray = pixels[i] * 0.299 + pixels[i+1] * 0.587 + pixels[i+2] * 0.114;
        const enhanced = Math.max(0, Math.min(255, (gray - 128) * 1.12 + 128));
        pixels[i] = pixels[i+1] = pixels[i+2] = enhanced;
      }
      context.putImageData(image, 0, 0);
      return canvas;
    } finally {
      if (bitmap) bitmap.close();
    }
  }
  function normalizeOcrLayout(data, imageWidth, imageHeight) {
    const valid=box=>box&&[box.x0,box.y0,box.x1,box.y1].every(Number.isFinite)&&box.x1>box.x0&&box.y1>box.y0;
    const blocks=[],paragraphs=[],lines=[];
    (data.blocks||[]).forEach((block,bi)=>{if(valid(block.bbox))blocks.push({id:'b'+bi,bbox:block.bbox,text:String(block.text||'').slice(0,500),confidence:Number.isFinite(block.confidence)?block.confidence:null});
      (block.paragraphs||[]).forEach((p,pi)=>{if(valid(p.bbox))paragraphs.push({id:'b'+bi+'p'+pi,bbox:p.bbox,text:String(p.text||''),confidence:Number.isFinite(p.confidence)?p.confidence:null});
        (p.lines||[]).forEach((line,li)=>{if(valid(line.bbox))lines.push({id:'b'+bi+'p'+pi+'l'+li,bbox:line.bbox,text:String(line.text||'').slice(0,300),confidence:Number.isFinite(line.confidence)?line.confidence:null});});});});
    return {source:'tesseract-blocks',imageWidth:Number(imageWidth)||null,imageHeight:Number(imageHeight)||null,blocks,paragraphs,lines,analyzedAt:Date.now()};
  }
  function renderPageLayout(page) {
    const panel=$('pageLayoutPanel'),stage=$('pageImageStage'),overlay=$('pageLayoutOverlay'),layout=page&&page.ocrLayout;
    const img=$('pagePreview'),width=layout?.imageWidth||img.naturalWidth,height=layout?.imageHeight||img.naturalHeight;
    const hasLayout=!!(layout&&layout.imageWidth&&layout.imageHeight),hasVisuals=!!(page?.visualRegions?.length);
    panel.classList.toggle('hidden',!hasLayout);overlay.replaceChildren();
    if(!width||!height)return;
    const layer=state.visualEditMode?'visuals':hasLayout?($('layoutLayerSelect').value||'blocks'):'visuals';
    const items=layer==='visuals'?(page.visualRegions||[]):(layout?.[layer]||[]);
    const colors={blocks:'#62d9d0',paragraphs:'#9ea7ff',lines:'#f3c66e',visuals:'#ff9b70'},ns='http://www.w3.org/2000/svg';
    items.forEach((item,i)=>{
      const b=item.bbox;if(!b)return;
      const rect=document.createElementNS(ns,'rect');rect.setAttribute('x',b.x0);rect.setAttribute('y',b.y0);rect.setAttribute('width',b.x1-b.x0);rect.setAttribute('height',b.y1-b.y0);
      rect.setAttribute('fill',colors[layer]);rect.setAttribute('fill-opacity','.09');rect.setAttribute('stroke',colors[layer]);rect.setAttribute('stroke-width','3');rect.setAttribute('vector-effect','non-scaling-stroke');rect.dataset.layoutIndex=String(i+1);
      if(layer==='visuals'){rect.dataset.regionId=item.id;rect.classList.add('visual-region-outline');}
      overlay.appendChild(rect);
      if(layer==='visuals'&&state.visualEditMode==='edit'&&state.visualEditRegionId===item.id){
        [['nw',b.x0,b.y0],['ne',b.x1,b.y0],['sw',b.x0,b.y1],['se',b.x1,b.y1]].forEach(([corner,x,y])=>{const handle=document.createElementNS(ns,'circle');handle.setAttribute('cx',x);handle.setAttribute('cy',y);handle.setAttribute('r',Math.max(24,width*.06));handle.setAttribute('fill','#fff');handle.setAttribute('stroke','#ff9b70');handle.setAttribute('stroke-width','4');handle.dataset.regionHandle=corner;handle.dataset.regionId=item.id;overlay.appendChild(handle);});
      }
    });
    if(hasLayout)$('layoutSummary').textContent=layer==='visuals'?items.length+' região(ões) candidatas. Revise as sugestões antes de exportar.':layout.blocks.length+' região(ões), '+layout.paragraphs.length+' parágrafo(s) e '+layout.lines.length+' linha(s) retornados pelo OCR.';
    if(img.complete&&img.naturalWidth){const scale=Math.min(1,360/img.naturalHeight);stage.style.width=Math.round(img.naturalWidth*scale)+'px';stage.style.height=Math.round(img.naturalHeight*scale)+'px';overlay.setAttribute('viewBox','0 0 '+width+' '+height);overlay.setAttribute('preserveAspectRatio','none');}
    overlay.style.pointerEvents=state.visualEditMode?'auto':'none';overlay.style.touchAction=state.visualEditMode?'none':'auto';
    overlay.style.cursor=state.visualEditMode==='draw'?'crosshair':state.visualEditMode==='edit'?'move':'default';
  }
  function visualPoint(event){
    const svg=$('pageLayoutOverlay'),rect=svg.getBoundingClientRect(),view=svg.viewBox.baseVal;
    return {x:Math.max(0,Math.min(view.width,(event.clientX-rect.left)/rect.width*view.width)),y:Math.max(0,Math.min(view.height,(event.clientY-rect.top)/rect.height*view.height))};
  }
  async function finishVisualRegionEdit(page){
    const mode=state.visualEditMode;state.visualEditMode=null;state.visualEditRegionId=null;state.visualDraft=null;
    await saveProject();renderVisualRegionPanel(page);renderPageLayout(page);
    showToast(mode==='draw'?'Recorte manual salvo para revisão.':'Ajuste do recorte salvo.');
  }
  function bindVisualOverlay(){
    const overlay=$('pageLayoutOverlay');
    overlay.addEventListener('pointerdown',event=>{
      const page=selectedPage();if(!page||!state.visualEditMode)return;
      const point=visualPoint(event),target=event.target;
      if(state.visualEditMode==='draw'){state.visualDraft={x0:point.x,y0:point.y,x1:point.x,y1:point.y};}
      else if(state.visualEditMode==='edit'){
        const region=(page.visualRegions||[]).find(r=>r.id===state.visualEditRegionId);if(!region)return;
        const corner=target.dataset.regionHandle||'move';state.visualDraft={regionId:region.id,corner,start:point,original:{...region.bbox}};
      }
      try{overlay.setPointerCapture(event.pointerId);}catch(_){}event.preventDefault();
    });
    overlay.addEventListener('pointermove',event=>{
      if(!state.visualDraft)return;const point=visualPoint(event),page=selectedPage(),svg=$('pageLayoutOverlay');
      if(state.visualEditMode==='draw'){state.visualDraft.x1=point.x;state.visualDraft.y1=point.y;}
      else if(state.visualEditMode==='edit'){
        const d=state.visualDraft,region=(page?.visualRegions||[]).find(r=>r.id===d.regionId);if(!region)return;
        if(d.corner==='move'){const dx=point.x-d.start.x,dy=point.y-d.start.y,w=d.original.x1-d.original.x0,h=d.original.y1-d.original.y0;region.bbox={x0:Math.max(0,Math.min(svg.viewBox.baseVal.width-w,d.original.x0+dx)),y0:Math.max(0,Math.min(svg.viewBox.baseVal.height-h,d.original.y0+dy)),x1:0,y1:0};region.bbox.x1=region.bbox.x0+w;region.bbox.y1=region.bbox.y0+h;}
        else{const b={...d.original};if(d.corner.includes('w'))b.x0=Math.min(point.x,b.x1-12);if(d.corner.includes('e'))b.x1=Math.max(point.x,b.x0+12);if(d.corner.includes('n'))b.y0=Math.min(point.y,b.y1-12);if(d.corner.includes('s'))b.y1=Math.max(point.y,b.y0+12);region.bbox=b;}
      }
      renderPageLayout(page);
      if(state.visualEditMode==='draw'){const b=state.visualDraft,rect=document.createElementNS('http://www.w3.org/2000/svg','rect');rect.setAttribute('x',Math.min(b.x0,b.x1));rect.setAttribute('y',Math.min(b.y0,b.y1));rect.setAttribute('width',Math.abs(b.x1-b.x0));rect.setAttribute('height',Math.abs(b.y1-b.y0));rect.setAttribute('class','visual-draft-rect');$('pageLayoutOverlay').appendChild(rect);}
    });
    window.addEventListener('pointerup',async event=>{
      if(!state.visualDraft)return;const page=selectedPage(),draft=state.visualDraft;
      if(state.visualEditMode==='draw'){
        const x0=Math.min(draft.x0,draft.x1),y0=Math.min(draft.y0,draft.y1),x1=Math.max(draft.x0,draft.x1),y1=Math.max(draft.y0,draft.y1);
        const view=$('pageLayoutOverlay').viewBox.baseVal,minWidth=Math.max(24,view.width*.015),minHeight=Math.max(24,view.height*.015);if(x1-x0>=minWidth&&y1-y0>=minHeight){page.visualRegions=page.visualRegions||[];page.visualRegions.push({id:'manual-'+Date.now(),source:'manual',kind:'review',bbox:{x0,y0,x1,y1},text:'',label:'Recorte manual — revisar'});}
      }
      await finishVisualRegionEdit(page);event.preventDefault();
    });
    window.addEventListener('pointercancel',()=>{state.visualDraft=null;});
  }

  function validRegionBox(box,width,height){
    return !!(box&&[box.x0,box.y0,box.x1,box.y1].every(Number.isFinite)&&box.x1>box.x0&&box.y1>box.y0&&box.x0>=0&&box.y0>=0&&box.x1<=width+1&&box.y1<=height+1);
  }
  function boxOverlapRatio(a,b){
    const x0=Math.max(a.x0,b.x0),y0=Math.max(a.y0,b.y0),x1=Math.min(a.x1,b.x1),y1=Math.min(a.y1,b.y1);
    if(x1<=x0||y1<=y0)return 0;
    return ((x1-x0)*(y1-y0))/Math.max(1,(a.x1-a.x0)*(a.y1-a.y0));
  }
  function mergeNearbyBoxes(boxes,gap){
    const merged=[];
    boxes.forEach(source=>{
      let box={x0:source.x0,y0:source.y0,x1:source.x1,y1:source.y1,area:source.area||0};
      for(let i=0;i<merged.length;){
        const other=merged[i],dx=Math.max(0,other.x0-box.x1,box.x0-other.x1),dy=Math.max(0,other.y0-box.y1,box.y0-other.y1);
        if(dx<=gap&&dy<=gap){
          box={x0:Math.min(box.x0,other.x0),y0:Math.min(box.y0,other.y0),x1:Math.max(box.x1,other.x1),y1:Math.max(box.y1,other.y1),area:box.area+other.area};
          merged.splice(i,1);i=0;
        }else i++;
      }
      merged.push(box);
    });
    return merged;
  }

  async function detectPageVisualRegions(page){
    if(!page||!page.imageBlob)return [];
    let bitmap=null;
    try{
      bitmap=await createImageBitmap(page.imageBlob);
      const originalWidth=bitmap.width,originalHeight=bitmap.height;
      const scale=Math.min(1,1100/Math.max(originalWidth,originalHeight));
      const width=Math.max(1,Math.round(originalWidth*scale)),height=Math.max(1,Math.round(originalHeight*scale));
      const canvas=document.createElement('canvas');canvas.width=width;canvas.height=height;
      const context=canvas.getContext('2d',{willReadFrequently:true});
      context.drawImage(bitmap,0,0,width,height);
      const rgba=context.getImageData(0,0,width,height).data;
      const size=width*height,gray=new Uint8Array(size);
      for(let i=0,p=0;i<rgba.length;i+=4,p++)gray[p]=Math.round(rgba[i]*.299+rgba[i+1]*.587+rgba[i+2]*.114);

      // Integral image estimates local paper/background tone and compensates for camera shadows.
      const stride=width+1,integral=new Float32Array((width+1)*(height+1));
      for(let y=1;y<=height;y++){
        let row=0,src=(y-1)*width,dst=y*stride,above=(y-1)*stride;
        for(let x=1;x<=width;x++){row+=gray[src+x-1];integral[dst+x]=integral[above+x]+row;}
      }
      const textBoxes=((page.ocrLayout&&page.ocrLayout.lines&&page.ocrLayout.lines.length)?page.ocrLayout.lines:(page.ocrLayout&&page.ocrLayout.paragraphs||[])).filter(p=>p.bbox).map(p=>{
        const b=p.bbox,pad=Math.max(3,Math.min(7,(b.y1-b.y0)*.08));
        return {x0:Math.max(0,b.x0*scale-pad),y0:Math.max(0,b.y0*scale-pad),x1:Math.min(width,b.x1*scale+pad),y1:Math.min(height,b.y1*scale+pad)};
      });
      const excluded=new Uint8Array(size);
      textBoxes.forEach(b=>{
        const x0=Math.max(0,Math.floor(b.x0)),x1=Math.min(width-1,Math.ceil(b.x1));
        const y0=Math.max(0,Math.floor(b.y0)),y1=Math.min(height-1,Math.ceil(b.y1));
        for(let y=y0;y<=y1;y++)excluded.fill(1,y*width+x0,y*width+x1+1);
      });
      const radius=Math.max(8,Math.round(Math.min(width,height)*.012));
      const mask=new Uint8Array(size);
      for(let y=0;y<height;y++){
        const y0=Math.max(0,y-radius),y1=Math.min(height-1,y+radius),top=y0*stride,bottom=(y1+1)*stride;
        for(let x=0;x<width;x++){
          const p=y*width+x;if(excluded[p])continue;
          const x0=Math.max(0,x-radius),x1=Math.min(width-1,x+radius);
          const sum=integral[bottom+x1+1]-integral[top+x1+1]-integral[bottom+x0]+integral[top+x0];
          const mean=sum/((x1-x0+1)*(y1-y0+1));
          if(Math.abs(gray[p]-mean)>=40)mask[p]=1;
        }
      }
      // Small dilation reconnects strokes within an ornament without rebuilding entire page areas.
      const horizontal=new Uint8Array(size),dilated=new Uint8Array(size);
      for(let y=0;y<height;y++){
        const row=y*width;
        for(let x=0;x<width;x++){
          let value=0;
          for(let dx=-2;dx<=2&&!value;dx++){const xx=x+dx;if(xx>=0&&xx<width)value=mask[row+xx];}
          horizontal[row+x]=value;
        }
      }
      for(let y=0;y<height;y++){
        const row=y*width;
        for(let x=0;x<width;x++){
          let value=0;
          for(let dy=-2;dy<=2&&!value;dy++){const yy=y+dy;if(yy>=0&&yy<height)value=horizontal[yy*width+x];}
          dilated[row+x]=value;
        }
      }
      const visited=new Uint8Array(size),stack=new Int32Array(size),components=[];
      const minPixels=Math.max(28,Math.floor(size*.00012));
      for(let seed=0;seed<size;seed++){
        if(!dilated[seed]||visited[seed])continue;
        let top=0;stack[top++]=seed;visited[seed]=1;
        let count=0,minX=width,minY=height,maxX=0,maxY=0;
        while(top){
          const p=stack[--top],x=p%width,y=(p/width)|0;count++;
          if(x<minX)minX=x;if(x>maxX)maxX=x;if(y<minY)minY=y;if(y>maxY)maxY=y;
          for(let dy=-1;dy<=1;dy++){
            const yy=y+dy;if(yy<0||yy>=height)continue;
            for(let dx=-1;dx<=1;dx++){
              if(!dx&&!dy)continue;
              const xx=x+dx;if(xx<0||xx>=width)continue;
              const q=yy*width+xx;
              if(dilated[q]&&!visited[q]){visited[q]=1;stack[top++]=q;}
            }
          }
        }
        const bw=maxX-minX+1,bh=maxY-minY+1,boxArea=bw*bh;
        if(count>=minPixels&&bw>=18&&bh>=18&&boxArea>=size*.00045&&boxArea<=size*.28){
          components.push({x0:minX,y0:minY,x1:maxX+1,y1:maxY+1,area:count});
        }
      }
      const merged=mergeNearbyBoxes(components,Math.max(8,Math.round(Math.min(width,height)*.012)));
      const visualCandidates=merged.filter(b=>{
        const bw=b.x1-b.x0,bh=b.y1-b.y0;
        return bw>=22&&bh>=22&&(bw*bh)<=size*.3;
      }).sort((a,b)=>(b.area||0)-(a.area||0)).slice(0,24).map((b,index)=>{
        const padX=Math.max(7,(b.x1-b.x0)*.035),padY=Math.max(7,(b.y1-b.y0)*.035);
        const bbox={x0:Math.max(0,(b.x0-padX)/scale),y0:Math.max(0,(b.y0-padY)/scale),x1:Math.min(originalWidth,(b.x1+padX)/scale),y1:Math.min(originalHeight,(b.y1+padY)/scale)};
        return {id:'visual-'+Math.round(b.x0)+'-'+Math.round(b.y0)+'-'+index,source:'contrast-region',kind:'review',bbox,text:'',label:'Candidato gráfico — revisar'};
      });

      const paragraphs=(page.ocrLayout&&page.ocrLayout.paragraphs||[]).filter(p=>validRegionBox(p.bbox,originalWidth,originalHeight)&&String(p.text||'').trim());
      const headerParas=paragraphs.filter(p=>p.bbox.y0<originalHeight*.14&&String(p.text).trim().length<=180);
      const regions=visualCandidates.slice();
      if(headerParas.length){
        const bbox=headerParas.reduce((acc,p)=>({x0:Math.min(acc.x0,p.bbox.x0),y0:Math.min(acc.y0,p.bbox.y0),x1:Math.max(acc.x1,p.bbox.x1),y1:Math.max(acc.y1,p.bbox.y1)}),{x0:Infinity,y0:Infinity,x1:0,y1:0});
        const text=headerParas.map(p=>String(p.text||'').trim()).filter(Boolean).join(' ');
        if(bbox.y1-bbox.y0<originalHeight*.2&&text){const padX=Math.max(10,originalWidth*.018),padY=Math.max(8,originalHeight*.008);bbox.x0=Math.max(0,bbox.x0-padX);bbox.y0=Math.max(0,bbox.y0-padY);bbox.x1=Math.min(originalWidth,bbox.x1+padX);bbox.y1=Math.min(originalHeight,bbox.y1+padY);regions.push({id:'header-'+Math.round(bbox.x0)+'-'+Math.round(bbox.y0),source:'ocr-header',kind:'review',bbox:bbox,text:text,label:'Cabeçalho / possível logotipo — revisar'});}
      }
      paragraphs.filter(p=>{
        const text=String(p.text||'').trim(),box=p.bbox,center=(box.x0+box.x1)/2;
        const y=box.y0/originalHeight,wordCount=(text.match(/\S+/g)||[]).length;
        return y>=.14&&y<.42&&text.length<=75&&wordCount<=10&&(box.x1-box.x0)<originalWidth*.8&&Math.abs(center-originalWidth/2)<originalWidth*.28;
      }).forEach(p=>regions.push({id:'heading-'+p.id,source:'ocr-heading',kind:'review',bbox:{...p.bbox},text:String(p.text||'').trim(),label:'Possível título — revisar'}));
      const unique=[];
      regions.sort((a,b)=>a.bbox.y0-b.bbox.y0||a.bbox.x0-b.bbox.x0).forEach(region=>{
        const duplicate=unique.some(existing=>boxOverlapRatio(existing.bbox,region.bbox)>.72&&existing.source===region.source);
        if(!duplicate)unique.push(region);
      });
      return unique.slice(0,32);
    }catch(error){
      page.visualRegionError=String(error&&error.message||error).slice(0,180);
      return [];
    }finally{if(bitmap)bitmap.close();}
  }

  function clearVisualPreviewUrls(){state.visualPreviewUrls.clear();}
  function visualPreviewKey(page,region){return page.id+'::'+region.id;}
  function addVisualActionButton(container,label,action,regionId,secondary=false){
    const button=document.createElement('button');button.type='button';button.className='button '+(secondary?'button-outline':'button-secondary')+' button-small';button.textContent=label;button.dataset.visualAction=action;if(regionId)button.dataset.regionId=regionId;container.appendChild(button);return button;
  }
  function renderVisualRegionPanel(page){
    const panel=$('visualRegionPanel'),list=$('visualRegionList'),summary=$('visualRegionSummary'),button=$('detectVisualRegionsButton');
    if(!page||!page.imageBlob){panel.classList.add('hidden');return;}
    panel.classList.remove('hidden');list.replaceChildren();button.disabled=!!state.busy;
    clearVisualPreviewUrls();
    const regions=page.visualRegions||[],approved=regions.filter(r=>r.kind==='graphic').length,review=regions.filter(r=>r.kind==='review').length;
    summary.textContent=page.visualRegionAnalyzedAt
      ? regions.length+' região(ões) sugeridas · '+approved+' aprovadas como imagem · '+review+' aguardando revisão. Candidatos novos nunca entram automaticamente no livro.'
      : 'A segmentação ainda não foi executada nesta página. Execute o OCR e detecte os elementos visuais.';
    $('addVisualRegionButton').disabled=!!state.busy;
    $('finishVisualRegionButton').classList.toggle('hidden',!state.visualEditMode);$('finishVisualRegionButton').textContent=state.visualEditMode==='draw'?'Cancelar desenho':'Concluir ajuste';
    if(page.visualRegionError){const error=document.createElement('p');error.className='micro-note';error.textContent='A análise visual não terminou: '+page.visualRegionError;list.appendChild(error);}
    if(!regions.length){
      const empty=document.createElement('p');empty.className='visual-region-empty';
      empty.textContent=page.visualRegionAnalyzedAt?'Nenhum elemento gráfico isolado foi detectado fora das regiões de texto. Isso não significa que a página não tenha elementos visuais. Você pode adicionar um recorte manual.':'Use “Detectar elementos” para procurar ilustrações, logotipos, vinhetas e ornamentos.';
      list.appendChild(empty);return;
    }
    regions.forEach((region,index)=>{
      const row=document.createElement('article');row.className='visual-region-item';row.dataset.regionCard=region.id;
      const preview=document.createElement('div');preview.className='visual-region-preview';
      const image=document.createElement('img');image.alt='Prévia do recorte '+(index+1);image.loading='lazy';image.dataset.previewRegion=region.id;
      const placeholder=document.createElement('span');placeholder.textContent='Preparando prévia…';preview.append(image,placeholder);
      const copy=document.createElement('div');copy.className='visual-region-copy';
      const title=document.createElement('strong');title.textContent=region.label||('Região visual '+(index+1));
      const details=document.createElement('small');
      details.textContent=region.source==='ocr-header'?'Texto localizado no cabeçalho; pode ser logotipo ou composição tipográfica.':region.source==='ocr-heading'?'Texto curto centralizado na parte superior; provável título.':region.source==='manual'?'Recorte adicionado manualmente.':'Área de alto contraste fora das caixas de texto reconhecidas.';
      copy.append(title,details);
      const select=document.createElement('select');select.dataset.regionId=region.id;select.setAttribute('aria-label','Como tratar esta região visual');
      [['graphic','Aprovar como imagem'],['heading','Formatar como título'],['text','Manter como texto'],['review','Deixar para revisar'],['ignore','Ignorar região']].forEach(item=>{
        const option=document.createElement('option');option.value=item[0];option.textContent=item[1];option.selected=region.kind===item[0];option.disabled=item[0]==='heading'&&!String(region.text||'').trim();select.appendChild(option);
      });
      const actions=document.createElement('div');actions.className='visual-region-actions';
      addVisualActionButton(actions,'Ampliar','zoom',region.id,true);
      addVisualActionButton(actions,'Ajustar recorte','edit',region.id,true);
      addVisualActionButton(actions,'Dividir','split',region.id,true);
      addVisualActionButton(actions,'Remover','remove',region.id,true);
      const controls=document.createElement('div');controls.className='visual-region-controls';controls.append(select,actions);
      row.append(preview,copy,controls);list.appendChild(row);
      const source=$('pagePreview'),b=region.bbox,cw=b.x1-b.x0,ch=b.y1-b.y0;
      (async()=>{
        try{
          if(!source.complete||!source.naturalWidth)await source.decode();
          const url=source.dataset.objectUrl||source.src,iw=source.naturalWidth,ih=source.naturalHeight;
          if(!url||!iw||!ih||cw<=0||ch<=0)throw new Error('imagem original não carregada ou coordenadas inválidas');
          const scale=Math.min(100/cw,82/ch),drawWidth=iw*scale,drawHeight=ih*scale;
          if(!image.isConnected)return;
          image.src=url;image.style.position='absolute';image.style.maxWidth='none';image.style.maxHeight='none';image.style.width=drawWidth+'px';image.style.height=drawHeight+'px';image.style.left=(-b.x0*scale)+'px';image.style.top=(-b.y0*scale)+'px';image.style.objectFit='fill';
          state.visualPreviewUrls.set(visualPreviewKey(page,region),{url,imageWidth:iw,imageHeight:ih,bbox:{...b},scale});placeholder.remove();
        }catch(error){placeholder.textContent='Prévia indisponível: '+String(error?.message||error).slice(0,100);}
      })();
    });
    renderPageLayout(page);
  }

  async function analyzeSelectedPageVisuals(){
    const page=selectedPage();if(!page||!page.imageBlob)return;
    updateCurrentPageFromForm();setBusy(true);$('ocrProgressWrap').classList.remove('hidden');
    $('ocrProgressText').textContent='Detectando desenhos, logotipos e regiões não textuais…';
    try{
      page.visualRegions=await detectPageVisualRegions(page);page.visualRegionAnalyzedAt=Date.now();delete page.visualRegionError;
      await saveProject();renderPageList();renderEditor();
      showToast(page.visualRegions.length+' região(ões) detectada(s). Revise as sugestões antes de exportar.');
      if(!page.ocrLayout)showMessage('Reconhecimento de texto recomendado','Execute o OCR antes da segmentação para que as caixas de texto sejam retiradas da análise visual. Sem as caixas de texto, palavras e desenhos podem aparecer juntos como um único recorte.');
    }catch(error){showMessage('Falha na análise visual',error.message||String(error));}
    finally{setBusy(false);$('ocrProgressWrap').classList.add('hidden');renderVisualRegionPanel(page);}
  }

  async function analyzeAllProjectVisuals(){
    const pages=pageOrder(state.activeProject).filter(p=>p.imageBlob);
    if(!pages.length)return showMessage('Nenhuma página com imagem','Adicione as fotografias antes de detectar elementos.');
    const withoutOcr=pages.filter(p=>!p.ocrLayout).length;
    if(withoutOcr&&!confirm(withoutOcr+' página(s) ainda não têm geometria do OCR. O detector poderá confundir texto e elementos gráficos nessas páginas. Continuar mesmo assim?'))return;
    setBusy(true);$('ocrProgressWrap').classList.remove('hidden');let analyzed=0,totalRegions=0;
    try{
      for(let i=0;i<pages.length;i++){
        const page=pages[i];$('ocrProgress').style.width=Math.round(i/pages.length*100)+'%';
        $('ocrProgressText').textContent='Analisando elementos visuais: '+(i+1)+' de '+pages.length+'…';
        page.visualRegions=await detectPageVisualRegions(page);page.visualRegionAnalyzedAt=Date.now();delete page.visualRegionError;
        totalRegions+=page.visualRegions.length;analyzed++;await saveProject();
      }
      renderPageList();renderEditor();
      showMessage('Análise visual concluída',analyzed+' página(s) analisadas e '+totalRegions+' região(ões) candidata(s) encontradas. Revise cada região e escolha se ela deve virar imagem, título, texto ou ser ignorada.');
    }catch(error){showMessage('Análise visual interrompida',analyzed+' página(s) foram salvas. '+(error.message||error));}
    finally{setBusy(false);$('ocrProgressWrap').classList.add('hidden');}
  }

  function visualRegionSuppressesText(region){
    return region.source==='ocr-header'||region.source==='ocr-heading';
  }
  function pageExportBlocks(page){
    const paragraphs=pageExportParagraphs(page),layout=page&&page.ocrLayout&&page.ocrLayout.paragraphs||[];
    const detected=layout.filter(item=>validRegionBox(item.bbox,page.ocrLayout.imageWidth||Infinity,page.ocrLayout.imageHeight||Infinity));
    const useGeometry=detected.length===paragraphs.length&&comparableParagraphText(detected.map(item=>item.text).join(' '))===comparableParagraphText(paragraphs.join(' '));
    const height=page&&page.ocrLayout&&page.ocrLayout.imageHeight||Math.max(1,paragraphs.length);
    const blocks=paragraphs.map((text,index)=>({type:'text',text:text,bbox:useGeometry?detected[index].bbox:null,y:useGeometry?detected[index].bbox.y0:height*(index+.5)/Math.max(1,paragraphs.length)}));
    const regions=page.visualRegions||[];
    regions.forEach(region=>{
      if(region.kind==='graphic')blocks.push({type:'graphic',region:region,y:region.bbox.y0});
      else if(region.kind==='heading'&&region.text)blocks.push({type:'heading',text:region.text,region:region,y:region.bbox.y0});
    });
    const suppressors=regions.filter(region=>visualRegionSuppressesText(region)&&['graphic','heading','ignore'].includes(region.kind));
    const filtered=blocks.filter(block=>{
      if(block.type!=='text')return true;
      return !suppressors.some(region=>{
        if(block.bbox&&boxOverlapRatio(block.bbox,region.bbox)>.45)return true;
        const blockText=comparableParagraphText(block.text),regionText=comparableParagraphText(region.text||'');
        return !!(blockText&&regionText&&blockText===regionText);
      });
    });
    return filtered.sort((a,b)=>a.y-b.y||(a.type==='graphic'?-1:1));
  }

  async function cropVisualRegionBlob(page,region){
    if(!page||!page.imageBlob||!region||!region.bbox)throw new Error('A região selecionada não tem imagem ou coordenadas válidas.');
    const bitmap=await createImageBitmap(page.imageBlob);
    try{
      const b=region.bbox,x0=Math.max(0,Math.floor(b.x0)),y0=Math.max(0,Math.floor(b.y0));
      const x1=Math.min(bitmap.width,Math.ceil(b.x1)),y1=Math.min(bitmap.height,Math.ceil(b.y1)),sw=x1-x0,sh=y1-y0;
      if(sw<8||sh<8)throw new Error('A região visual selecionada é pequena demais para exportação.');
      const scale=Math.min(1,1800/Math.max(sw,sh));
      const canvas=document.createElement('canvas');canvas.width=Math.max(1,Math.round(sw*scale));canvas.height=Math.max(1,Math.round(sh*scale));
      canvas.getContext('2d').drawImage(bitmap,x0,y0,sw,sh,0,0,canvas.width,canvas.height);
      return await new Promise((resolve,reject)=>canvas.toBlob(blob=>blob?resolve(blob):reject(new Error('Não foi possível recortar o elemento visual.')),'image/png'));
    }finally{bitmap.close();}
  }

  function lowConfidenceWords(data) {
    // Tesseract.js 6+ retorna palavras dentro das linhas dos blocos, em vez
    // de preencher automaticamente data.words como nas versões anteriores.
    const words = Array.isArray(data.words)
      ? data.words
      : (data.blocks || []).flatMap(block =>
          (block.paragraphs || []).flatMap(paragraph =>
            (paragraph.lines || []).flatMap(line => line.words || [])
          )
        );
    return words
      .filter(word => word.text && /[\p{L}\p{N}]/u.test(word.text) && Number.isFinite(word.confidence) && word.confidence < 65)
      .sort((a,b) => a.confidence - b.confidence)
      .slice(0, 20)
      .map(word => ({text:String(word.text).slice(0,60), confidence:word.confidence}));
  }
  async function recognizeWithContext(worker, blob) {
    let input = blob;
    try { input = await prepareImageForOcr(blob); } catch (_) { /* Usa a imagem original se o pré-processamento não estiver disponível. */ }
    await worker.setParameters({tessedit_pageseg_mode:'4',preserve_interword_spaces:'1'});
    const first = await worker.recognize(input, {}, {blocks:true});
    let chosen = first;
    let passes = 1;
    if ((first.data.confidence ?? 0) < 75) {
      await worker.setParameters({tessedit_pageseg_mode:'6',preserve_interword_spaces:'1'});
      const second = await worker.recognize(input, {}, {blocks:true});
      passes = 2;
      if ((second.data.confidence ?? 0) > (first.data.confidence ?? 0)) chosen = second;
    }
    const segmentation = chosen === first ? '4' : '6';
    await worker.setParameters({tessedit_pageseg_mode:'4',preserve_interword_spaces:'1'});
    return {data:chosen.data, passes, segmentation};
  }
  async function runOcr() {
    const pending = pageOrder(state.activeProject).filter(p=>p.imageBlob && !p.text.trim());
    if (!pending.length) return showMessage('Nenhuma página pendente','Todas as páginas com imagem já têm uma transcrição. Você pode revisar ou corrigir o texto manualmente.');
    setBusy(true); $('ocrProgressWrap').classList.remove('hidden');
    let worker;
    try {
      worker = await getOcrWorker();
      for (let i=0;i<pending.length;i++) {
        const page = pending[i]; $('ocrProgress').style.width = `${(i/pending.length)*100}%`; $('ocrProgressText').textContent = `Preparando imagem e reconhecendo ${i+1} de ${pending.length}: ${page.filename || 'página'}`;
        const result = await recognizeWithContext(worker, page.imageBlob);
        page.text = (result.data.text || '').trim(); page.status = page.text ? 'revisar' : 'vazio'; page.reviewed = false;
        page.ocrConfidence = result.data.confidence ?? null;
        page.ocrPasses = result.passes;
        page.ocrSegmentation = result.segmentation;
        page.ocrLowConfidenceWords = lowConfidenceWords(result.data);
        const dimensions=await createImageBitmap(page.imageBlob).then(bitmap=>{const d={width:bitmap.width,height:bitmap.height};bitmap.close();return d;}).catch(()=>({width:null,height:null}));
        page.ocrLayout=normalizeOcrLayout(result.data,dimensions.width,dimensions.height);
        const hasReadableText=/[\p{L}\p{N}]{2,}/u.test(page.text);
        page.visualRecognition={version:2,kind:hasReadableText?'text-plus-original':'visual-only',method:'ocr-text-presence',originalImagePreserved:!!page.imageBlob,assessedAt:Date.now()};
        $('ocrProgressText').textContent='OCR concluído nesta página. Identificando elementos gráficos…';
        page.visualRegions=await detectPageVisualRegions(page);
        page.visualRegionAnalyzedAt=Date.now();
        analyzePage(page);
        await saveProject();
        if (i===0) { state.selectedPageId=page.id; renderPageList(); renderEditor(); }
      }
      analyzeProjectPages(); $('ocrProgress').style.width='100%'; $('ocrProgressText').textContent=`Concluído: ${pending.length} página(s) reconhecida(s) e analisada(s).`;
      renderPageList(); renderEditor(); showToast('OCR concluído. Confira os trechos sinalizados e compare a transcrição com a imagem.');
    } catch (error) {
      showMessage('Não foi possível concluir o OCR',`${error.message || error}\n\nAs páginas já processadas foram salvas. Você pode tentar novamente depois.`);
    } finally { setBusy(false); setTimeout(()=>$('ocrProgressWrap').classList.add('hidden'),2500); }
  }
  async function sortByPrintedPage() {
    const pages=state.activeProject.pages;
    if(pages.length<2)return showToast('Adicione pelo menos duas páginas para organizar.');
    pages.sort((a,b)=>String(a.filename||'').localeCompare(String(b.filename||''),'pt-BR',{numeric:true,sensitivity:'base'})||(a.sourcePdfPage||0)-(b.sourcePdfPage||0));
    pages.forEach((page,index)=>page.order=index);
    await saveProject();renderPageList();showToast('Páginas organizadas automaticamente pelo nome dos arquivos e pela sequência de origem do PDF.');
  }
    function pageAsParagraphs(text) {
    return String(text||'').trim().split(/\n\s*\n+/).map(p=>p.replace(/\s*\n\s*/g,' ').trim()).filter(Boolean);
  }
  function comparableParagraphText(text) {
    return String(text||'').normalize('NFC').replace(/\u00ad/g,'').replace(/\s+/gu,' ').trim();
  }
  function stripLeadingCaptureMarker(text) {
    // Remove apenas um rótulo isolado no início da transcrição; nunca altera o texto salvo.
    // Rótulos antigos da interface podem ter sido copiados para o OCR em versões anteriores.
    return String(text || '').replace(/^\uFEFF?\s*Captura\s+\d+\s*(?:\r?\n)+/iu, '');
  }
  function pageExportParagraphs(page) {
    const cleanText = stripLeadingCaptureMarker(page?.text);
    const fallback = pageAsParagraphs(cleanText);
    const layout = page?.ocrLayout;
    const detected = (layout?.paragraphs || [])
      .filter(item => item?.bbox && [item.bbox.x0,item.bbox.y0,item.bbox.x1,item.bbox.y1].every(Number.isFinite)
        && item.bbox.x1 > item.bbox.x0 && item.bbox.y1 > item.bbox.y0)
      .map(item => String(item.text || '').trim().replace(/\s*\n\s*/g,' '))
      .filter(Boolean);
    if (/^Captura\s+\d+$/iu.test(detected[0] || '')) detected.shift();
    if (!detected.length) return fallback;

    // Use geometry only while its OCR text still matches the editable transcript.
    // This prevents stale OCR boxes from overwriting corrections made by the reader.
    const transcript = comparableParagraphText(fallback.join(' '));
    const layoutText = comparableParagraphText(detected.join(' '));
    if (!transcript || transcript !== layoutText) return fallback;
    return detected;
  }
  function buildBookHtml(project) {
    const pages=pageOrder(project); const groups=[];
    pages.forEach(page=>{const chapter=(page.chapter||'Capítulo 1').trim();let group=groups.find(g=>g.title===chapter);if(!group){group={title:chapter,pages:[]};groups.push(group);}group.pages.push(page);});
    return {pages,groups};
  }
  async function exportEpub() {
    const project=state.activeProject;
    if(!project||!project.pages||!project.pages.length)return showMessage('Livro sem páginas','Adicione páginas antes de exportar.');
    try{await ensureJSZip();}catch(error){return showMessage('Biblioteca EPUB indisponível',error.message||String(error));}
    const pages=pageOrder(project);
    const graphicCount=pages.reduce((total,page)=>total+(page.visualRegions||[]).filter(region=>region.kind==='graphic').length,0);
    const reviewCount=pages.reduce((total,page)=>total+(page.visualRegions||[]).filter(region=>region.kind==='review').length,0);
    const emptyCount=pages.filter(page=>!pageExportBlocks(page).length).length;
    if(reviewCount&&!confirm(reviewCount+' região(ões) visual(is) aguardam sua decisão. Elas não serão recortadas enquanto estiverem como “Deixar para revisar”. Exportar mesmo assim?'))return;
    if(emptyCount&&!confirm(emptyCount+' página(s) não têm texto nem elemento gráfico aprovado e ficarão fora do EPUB. Continuar?'))return;
    setBusy(true);
    try{
      const zip=new JSZip();zip.file('mimetype','application/epub+zip',{compression:'STORE'});
      zip.folder('META-INF').file('container.xml','<?xml version="1.0" encoding="UTF-8"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>');
      const oebps=zip.folder('OEBPS'),images=oebps.folder('images');
      const esc=escapeHtml,chapterLinks=[],manifest=['<item id="style" href="style.css" media-type="text/css"/>'],spine=[];
      let imageIndex=0;
      oebps.file('style.css','body{font-family:serif;line-height:1.55;margin:5%;color:#111;}h1{break-before:page;text-align:center;margin:0 0 1.5em;}h2.edition-heading{font-size:1.3em;text-align:center;line-height:1.25;margin:1.6em 0 1em;break-after:avoid;}p{margin:0 0 .8em;text-indent:1.2em;text-align:justify;orphans:3;widows:3;}.edition-graphic{margin:1.1em auto;text-align:center;break-inside:avoid;}.edition-graphic img{display:block;max-width:78%;max-height:45vh;width:auto;height:auto;object-fit:contain;margin:0 auto;}');
      const built=buildBookHtml(project);
      for(let g=0;g<built.groups.length;g++){
        const group=built.groups[g],filename='chapter-'+(g+1)+'.xhtml',id='chapter'+(g+1),contentParts=[];
        for(let p=0;p<group.pages.length;p++){
          const page=group.pages[p],blocks=pageExportBlocks(page);
          for(let b=0;b<blocks.length;b++){
            const block=blocks[b];
            if(block.type==='text'){
              contentParts.push('<p>'+esc(block.text)+'</p>');
            }else if(block.type==='heading'){
              contentParts.push('<h2 class="edition-heading">'+esc(block.text)+'</h2>');
            }else if(block.type==='graphic'){
              const imageBlob=await cropVisualRegionBlob(page,block.region);
              const name='elemento-'+String(++imageIndex).padStart(4,'0')+'.png';
              const href='images/'+name,idImage='editionGraphic'+imageIndex;
              images.file(name,imageBlob);
              manifest.push('<item id="'+idImage+'" href="'+href+'" media-type="image/png"/>');
              const alt=esc(block.region.label||'Elemento gráfico da edição');
              contentParts.push('<figure class="edition-graphic"><img src="'+href+'" alt="'+alt+'"/></figure>');
            }
          }
        }
        const xhtml='<?xml version="1.0" encoding="UTF-8"?><html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" lang="pt-BR" xml:lang="pt-BR"><head><title>'+esc(group.title)+'</title><link rel="stylesheet" type="text/css" href="style.css"/></head><body><h1>'+esc(group.title)+'</h1>'+contentParts.join('')+'</body></html>';
        oebps.file(filename,xhtml);
        manifest.push('<item id="'+id+'" href="'+filename+'" media-type="application/xhtml+xml"/>');
        spine.push('<itemref idref="'+id+'"/>');chapterLinks.push('<li><a href="'+filename+'">'+esc(group.title)+'</a></li>');
      }
      oebps.file('nav.xhtml','<?xml version="1.0" encoding="UTF-8"?><html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" lang="pt-BR" xml:lang="pt-BR"><head><title>Navegação</title></head><body><nav epub:type="toc" id="toc"><h1>Sumário</h1><ol>'+chapterLinks.join('')+'</ol></nav></body></html>');
      manifest.push('<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>');
      const identifier='urn:uuid:'+project.id;
      const opf='<?xml version="1.0" encoding="UTF-8"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="book-id"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="book-id">'+esc(identifier)+'</dc:identifier><dc:title>'+esc(project.title)+'</dc:title><dc:language>pt-BR</dc:language>'+(project.author?'<dc:creator>'+esc(project.author)+'</dc:creator>':'')+'<meta property="dcterms:modified">'+new Date().toISOString().replace(/\.\d{3}Z$/,'Z')+'</meta></metadata><manifest>'+manifest.join('')+'</manifest><spine>'+spine.join('')+'</spine></package>';
      oebps.file('content.opf',opf);
      const blob=await zip.generateAsync({type:'blob',mimeType:'application/epub+zip',compression:'DEFLATE',compressionOptions:{level:6}});
      downloadBlob(blob,slug(project.title)+'.epub');
      showToast('EPUB editorial gerado com '+graphicCount+' elemento(s) gráfico(s) aprovado(s).');
    }catch(error){showMessage('Falha ao gerar EPUB',error.message||String(error));}
    finally{setBusy(false);}
  }
  function downloadBlob(blob,filename){const url=URL.createObjectURL(blob);const a=document.createElement('a');a.href=url;a.download=filename;document.body.appendChild(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(url),2000);}
  function slug(text){return (text||'livro').normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/^-|-$/g,'')||'livro';}
  async function exportPdf() {
    const project=state.activeProject;
    if(!project||!project.pages||!project.pages.length)return showMessage('Livro sem páginas','Adicione páginas antes de preparar o PDF.');
    const pages=pageOrder(project),reviewCount=pages.reduce((total,page)=>total+(page.visualRegions||[]).filter(region=>region.kind==='review').length,0);
    const emptyCount=pages.filter(page=>!pageExportBlocks(page).length).length;
    if(reviewCount&&!confirm(reviewCount+' região(ões) visual(is) aguardam sua decisão e não serão inseridas como imagem. Preparar o PDF mesmo assim?'))return;
    if(emptyCount&&!confirm(emptyCount+' página(s) não têm texto nem elemento gráfico aprovado e ficarão fora do PDF. Continuar?'))return;
    setBusy(true);
    try{
      const built=buildBookHtml(project),esc=escapeHtml,chapters=[];
      let graphicCount=0;
      for(let g=0;g<built.groups.length;g++){
        const group=built.groups[g],parts=[];
        for(let p=0;p<group.pages.length;p++){
          const page=group.pages[p],blocks=pageExportBlocks(page);
          for(let b=0;b<blocks.length;b++){
            const block=blocks[b];
            if(block.type==='text')parts.push('<p>'+esc(block.text)+'</p>');
            else if(block.type==='heading')parts.push('<h2 class="edition-heading">'+esc(block.text)+'</h2>');
            else if(block.type==='graphic'){
              const crop=await cropVisualRegionBlob(page,block.region),dataUrl=await blobToDataUrl(crop);
              parts.push('<figure class="edition-graphic"><img src="'+dataUrl+'" alt="'+esc(block.region.label||'Elemento gráfico da edição')+'"/></figure>');graphicCount++;
            }
          }
        }
        chapters.push('<section class="chapter"><h1>'+esc(group.title)+'</h1>'+parts.join('')+'</section>');
      }
      const html='<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>'+esc(project.title)+'</title><style>'+
        '@page{size:A5 portrait;margin:18mm 14mm 18mm}*{box-sizing:border-box}html,body{margin:0;padding:0}body{font-family:Georgia,"Times New Roman",serif;color:#111;font-size:12pt;line-height:1.55}'+
        '.book-cover{min-height:174mm;display:flex;flex-direction:column;justify-content:center;align-items:center;text-align:center;break-after:page;page-break-after:always;padding:0 4mm}.book-title{font-size:24pt;line-height:1.25;margin:0 0 12mm;font-weight:700}.book-author{font-size:12pt;margin:0;text-indent:0;text-align:center}'+
        '.chapter{break-before:auto;page-break-before:auto}.chapter+.chapter{break-before:page;page-break-before:always}.chapter h1{font-size:18pt;line-height:1.25;text-align:center;margin:0 0 10mm;break-after:avoid-page;page-break-after:avoid}'+
        'h2.edition-heading{font-size:15pt;text-align:center;line-height:1.25;margin:1.6em 0 1em;break-after:avoid}p{font-family:Georgia,"Times New Roman",serif;font-size:12pt;line-height:1.55;text-align:justify;text-indent:1.2cm;margin:0 0 .7em;orphans:3;widows:3;hyphens:auto}'+
        '.edition-graphic{margin:1.1em auto;text-align:center;break-inside:avoid;page-break-inside:avoid}.edition-graphic img{display:block;max-width:76%;max-height:85mm;width:auto;height:auto;object-fit:contain;margin:0 auto}'+
        '@media screen{body{max-width:180mm;margin:18px auto;padding:18px;background:#fff}.book-cover{min-height:220mm;border-bottom:1px solid #ddd}.chapter{margin:0 auto 18mm}}'+
        '</style></head><body><header class="book-cover"><h1 class="book-title">'+esc(project.title)+'</h1>'+(project.author?'<p class="book-author">'+esc(project.author)+'</p>':'')+'</header>'+chapters.join('')+'<script>window.addEventListener("load",()=>setTimeout(()=>window.print(),900));</script></body></html>';
      const printWindow=window.open('','_blank');
      if(!printWindow)return showMessage('Pop-up bloqueado','Permita a abertura da janela de impressão para salvar o PDF.');
      printWindow.document.open();printWindow.document.write(html);printWindow.document.close();
    }catch(error){showMessage('Falha ao preparar PDF',error.message||String(error));}
    finally{setBusy(false);}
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
    const record=await projectForStorage(project);await dbRequest('readwrite',store=>store.put(record));state.projects=await allProjects();renderHome();await openProject(project.id);showToast('Backup restaurado como um novo projeto.');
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
    $('pdfInput').addEventListener('change',async event=>{const file=event.target.files?.[0];event.target.value='';if(!file)return;try{const pdfjs=await ensurePdfJs();const pdf=await pdfjs.getDocument({data:await file.arrayBuffer(),isEvalSupported:false}).promise;state.pendingPdf=file;$('pdfRangeInfo').textContent=`${file.name} · ${pdf.numPages} páginas detectadas.`;$('pdfStartInput').value=1;$('pdfEndInput').value=pdf.numPages;$('pdfEndInput').max=pdf.numPages;$('pdfRangeDialog').showModal();}catch(error){showMessage('Não foi possível abrir o PDF',error.message||String(error));}});
    $('cancelPdfImport').addEventListener('click',()=>$('pdfRangeDialog').close());
    $('pdfRangeForm').addEventListener('submit',async event=>{event.preventDefault();const start=Number($('pdfStartInput').value),end=Number($('pdfEndInput').value);if(!start||!end||end<start)return showMessage('Intervalo inválido','A página final deve ser igual ou maior que a inicial.');try{await importPdfRange(state.pendingPdf,start,end);state.pendingPdf=null;}catch(error){showMessage('Falha ao importar PDF',error.message||String(error));}});
    $('savePageButton').addEventListener('click',saveCurrentPage);
    $('markReviewedButton').addEventListener('click',async()=>{if(!selectedPage())return;updateCurrentPageFromForm();const page=selectedPage();page.reviewed=true;page.status='conferida';await saveProject();renderPageList();renderEditor();showToast('Página marcada como conferida manualmente.');});
    $('deletePageButton').addEventListener('click',deleteCurrentPage);
    $('pageTextInput').addEventListener('input',()=>{$('wordCount').textContent=`${words($('pageTextInput').value)} palavras`;});
    $('spellcheckButton').addEventListener('click',runSpellingReview);
    $('spellcheckPanel').addEventListener('click',event=>{handleSpellcheckAction(event).catch(error=>showMessage('Não foi possível aplicar a sugestão',error.message||String(error)));});
    $('runOcrButton').addEventListener('click',runOcr);$('sortPagesButton').addEventListener('click',sortByPrintedPage);$('detectVisualRegionsButton').addEventListener('click',analyzeSelectedPageVisuals);$('detectAllVisualRegionsButton').addEventListener('click',analyzeAllProjectVisuals);
    $('exportEpubButton').addEventListener('click',exportEpub);$('exportPdfButton').addEventListener('click',exportPdf);
    $('backupButton').addEventListener('click',exportBackup);$('restoreInput').addEventListener('change',async e=>{const file=e.target.files?.[0];e.target.value='';if(!file)return;try{await restoreBackup(file);}catch(error){showMessage('Falha ao restaurar backup',error.message||String(error));}});
    $('deleteProjectButton').addEventListener('click',deleteCurrentProject);
    $('closeMessageButton').addEventListener('click',()=>$('messageDialog').close());$('confirmMessageButton').addEventListener('click',()=>$('messageDialog').close());
    $('projectMenuButton').addEventListener('click',()=>showMessage('Opções do projeto','Você pode baixar um backup para transferir o livro a outro navegador ou excluir o projeto pelo botão no final da tela.'));
    window.addEventListener('beforeinstallprompt',event=>{event.preventDefault();state.installPrompt=event;$('installButton').classList.remove('hidden');});
    $('installButton').addEventListener('click',async()=>{if(!state.installPrompt){showMessage('Instalar no Android','No Chrome, abra o menu ⋮ e escolha “Instalar aplicativo” ou “Adicionar à tela inicial”.');return;}state.installPrompt.prompt();await state.installPrompt.userChoice;state.installPrompt=null;$('installButton').classList.add('hidden');});
    $('reloadAppButton').addEventListener('click',()=>window.location.reload());
    window.addEventListener('appinstalled',()=>showToast('Digitalizador instalado no aparelho.'));
  }

  async function init(){
    bindEvents();bindVisualOverlay();
    try{state.db=await openDb();state.projects=await allProjects();renderHome();$('newProjectButton').disabled=false;$('emptyCreateButton').disabled=false;}
    catch(error){showMessage('Armazenamento indisponível','Este navegador não liberou o armazenamento local. Abra o aplicativo no Chrome atualizado e tente novamente.');}
    if (navigator.storage?.persist) navigator.storage.persist().catch(() => false);
    if ('serviceWorker' in navigator) {
      const alreadyControlled = Boolean(navigator.serviceWorker.controller);
      navigator.serviceWorker.addEventListener('controllerchange', () => {
        if (!alreadyControlled || state.updateNoticeShown) return;
        state.updateNoticeShown = true;
        $('reloadAppButton').classList.remove('hidden');
        showToast('Nova versão disponível. Toque em “Atualizar aplicativo” para recarregar.');
      });
      navigator.serviceWorker.register('./sw.js').catch(() => {});
    }
  }
  window.addEventListener('DOMContentLoaded',init);
})();

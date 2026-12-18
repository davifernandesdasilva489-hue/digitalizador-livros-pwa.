(() => {
  'use strict';

  const DB_NAME = 'digitalizador-livros-local';
  const DB_VERSION = 5;
  const STORE = 'projects';
  const RESOURCE_STORE = 'resources';
  const VERO_COMMIT = '5cf23af85b47be6e398add826da1a02175be4238';
  const VERO_BASE = 'https://cdn.jsdelivr.net/gh/LibreOffice/dictionaries@' + VERO_COMMIT + '/pt_BR';
  const $ = id => document.getElementById(id);
  const state = { db: null, projects: [], activeProject: null, selectedPageId: null, pendingPdf: null, pdfLibPromise: null, installPrompt: null, worker: null, busy: false, updateNoticeShown: false, libPromises: new Map(), thumbUrls: new Map(), spellDictionary: null, spellDictionaryPromise: null, spellIssues: [], visualEditor: null };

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
    const repairs=Array.isArray(page.ocrTextRepairs)?page.ocrTextRepairs:[];
    page.autoCheck={status:issues.length?'needs-attention':'passed',issues,repairs:repairs.slice(),checkedAt:Date.now(),wordCount:words(text)};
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
  function pageChapter(page) {
    const chapter=String(page?.chapter||'').trim();
    // Capítulo 1 era preenchido automaticamente nas versões anteriores.
    // Só o preserva como título quando o usuário o confirmou explicitamente.
    return chapter==='Capítulo 1'&&page?.chapterSource!=='manual'?'':chapter;
  }
  function renderPageList() {
    const list = $('pageList'); list.replaceChildren();
    const pages = pageOrder(state.activeProject);
    if (!pages.length) { list.innerHTML = '<div class="sidebar-empty">Adicione fotos ou um PDF para começar.</div>'; return; }
    pages.forEach((page, index) => {
      const button = document.createElement('button'); button.type = 'button';
      button.className = `page-item ${page.id === state.selectedPageId ? 'active' : ''}`;
      button.dataset.pageId = page.id;
      const thumb = page.imageBlob ? `<img class="page-thumb" src="${thumbUrl(page)}" alt="">` : '<span class="page-mini-placeholder">▤</span>';
      button.innerHTML = `${thumb}<span class="page-item-copy"><strong>${escapeHtml(page.printedPage ? `Página ${page.printedPage}` : `Captura ${index + 1}`)}</strong><small>${escapeHtml(pageChapter(page) || 'Sem capítulo')}</small></span><i class="page-dot ${page.reviewed ? 'reviewed' : ''}"></i>`;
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
    $('pageEditor').dataset.pageId = page?.id || '';
    $('noPageState').classList.toggle('hidden', !!page);
    $('pageEditor').classList.toggle('hidden', !page);
    if (!page) return;
    $('pageHeading').textContent = page.printedPage ? `Página ${page.printedPage}` : `Captura ${pageOrder(state.activeProject).findIndex(p => p.id === page.id) + 1}`;
    $('printedPageInput').value = page.printedPage || '';
    $('chapterInput').value = pageChapter(page);
    $('pageTextInput').value = page.text || '';
    $('wordCount').textContent = `${words(page.text || '')} palavras`;
    $('pageStatus').textContent = page.reviewed ? 'Conferida manualmente' : page.text ? 'Revisar' : 'Pendente';
    $('pageStatus').className = `status-badge ${page.reviewed ? 'status-reviewed' : page.text ? 'status-ocr' : 'status-pending'}`;
    const img = $('pagePreview');
    if (page.imageBlob) { if (img.dataset.objectUrl) URL.revokeObjectURL(img.dataset.objectUrl); const url = URL.createObjectURL(page.imageBlob); img.dataset.objectUrl = url; img.onload=()=>renderPageLayout(page); img.src = url; img.classList.add('visible'); $('imagePlaceholder').classList.add('hidden'); }
    else { img.classList.remove('visible'); $('imagePlaceholder').classList.remove('hidden'); }
    renderPageLayout(page);
    renderVisualRegionPanel(page);
    renderEditorialStructure(page);
    const visualPanel=$('visualPreservationPanel');
    visualPanel.classList.toggle('hidden',!page.imageBlob);
    const visualStatus=$('visualPreservationStatus');
    if(page.visualRecognition?.kind==='visual-only'){
      visualStatus.textContent='A página foi tratada automaticamente como conteúdo visual. Os recortes identificados entram no EPUB; a fotografia original permanece preservada no projeto.';
    } else if(page.visualRecognition?.kind==='text-plus-original'){
      visualStatus.textContent='Texto, títulos, cabeçalhos e elementos gráficos são classificados automaticamente. A fotografia original permanece preservada no projeto.';
    } else {
      visualStatus.textContent='A fotografia original fica preservada. Após o OCR, o aplicativo identifica automaticamente texto, títulos, números de página e elementos gráficos.';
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
      const preparation=page.ocrPreprocessing==='adaptive-local'?' · compensação de sombras aplicada':page.ocrPreprocessing==='contrast'?' · contraste aprimorado':'';
      qualityStatus.textContent = `Confiança média estimada: ${confidence}% · leitura por ${mode}.${preparation}${page.ocrPasses > 1 ? ' Foram comparadas '+page.ocrPasses+' leituras.' : ''}`;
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
    const check=page.autoCheck||analyzePage(page); $('autoCheckPanel').classList.remove('hidden'); $('autoCheckStatus').textContent=(check.status==='passed'?'Verificações automáticas concluídas.':'Atenção: '+check.issues.length+' sinal(is) de possível problema.')+((check.repairs||[]).length?' '+check.repairs.length+' hifenização(ões) recomposta(s) automaticamente.':''); $('autoCheckIssues').replaceChildren(); check.issues.forEach(issue=>{const li=document.createElement('li');li.textContent=issue;$('autoCheckIssues').appendChild(li);});
    const flags = detectFlags(page.text || ''); const warning = $('pageWarnings');
    warning.classList.toggle('hidden', flags.length === 0);
    warning.innerHTML = flags.length ? `<strong>O que merece conferência:</strong><ul>${flags.map(f=>`<li>${escapeHtml(f)}</li>`).join('')}</ul>` : '';
  }
  async function selectPage(id) { state.selectedPageId = id; renderPageList(); renderEditor(); }
  $('layoutLayerSelect').addEventListener('change',()=>renderPageLayout(selectedPage()));
    $('visualRegionEditorCanvas').addEventListener('pointerdown',onVisualEditorPointerDown);
  $('visualRegionEditorCanvas').addEventListener('pointermove',onVisualEditorPointerMove);
  $('visualRegionEditorCanvas').addEventListener('pointerup',onVisualEditorPointerUp);
  $('visualRegionEditorCanvas').addEventListener('pointercancel',onVisualEditorPointerUp);
  $('visualRegionEditorDialog').addEventListener('cancel',()=>{if(state.visualEditor?.bitmap)state.visualEditor.bitmap.close();state.visualEditor=null;});
  ['visualRegionX0','visualRegionY0','visualRegionX1','visualRegionY1'].forEach(id=>$(id).addEventListener('change',onVisualEditorCoordinateChange));
  $('saveVisualRegionButton').addEventListener('click',saveVisualRegionEditor);
  $('cancelVisualRegionEditorButton').addEventListener('click',closeVisualRegionEditor);
  $('splitVisualVerticalButton').addEventListener('click',()=>splitVisualRegion('vertical'));
  $('splitVisualHorizontalButton').addEventListener('click',()=>splitVisualRegion('horizontal'));
$('visualRegionList').addEventListener('click',event=>{
    if(event.target.closest('[data-add-visual-region]')){openVisualRegionEditor(selectedPage(),null).catch(error=>showMessage('Não foi possível abrir o editor',error.message||String(error)));return;}
    const button=event.target.closest('[data-region-edit]');if(!button)return;
    openVisualRegionEditor(selectedPage(),button.dataset.regionEdit).catch(error=>showMessage('Não foi possível abrir o recorte',error.message||String(error)));
  });
  $('visualRegionList').addEventListener('change',async event=>{
    const select=event.target.closest('select[data-region-id]');if(!select)return;
    const page=selectedPage(),region=(page?.visualRegions||[]).find(item=>item.id===select.dataset.regionId);if(!region)return;
    region.kind=select.value;if(select.value==='review')region.reviewedAt=null;else region.reviewedAt=Date.now();
    await saveProject();renderVisualRegionPanel(page);renderPageLayout(page);
    showToast(select.value==='review'?'Região marcada para revisão.':'Decisão do elemento visual salva.');
  });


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
    const textRepairs=await autoRepairProjectText(state.activeProject);
    autoClassifyProjectVisuals(state.activeProject);
    analyzeProjectPages();
    if(textRepairs)showToast(textRepairs+' página(s) tiveram palavras hifenizadas recompostas automaticamente.');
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
    page.printedPage = $('printedPageInput').value.trim(); page.chapter = $('chapterInput').value.trim(); page.chapterSource = page.chapter ? 'manual' : 'auto'; page.text = $('pageTextInput').value;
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
      state.activeProject.pages.push({id:makeId(),order:order++,filename:file.name,imageBlob,text:'',printedPage:'',chapter:'',chapterSource:'auto',reviewed:false,status:'pendente'});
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
        state.activeProject.pages.push({id:makeId(),order:order++,filename:`${file.name} · página ${n}`,imageBlob:blob,text:'',printedPage:'',chapter:'',chapterSource:'auto',reviewed:false,status:'pendente',sourcePdfPage:n});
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
      const gray = new Uint8Array(canvas.width * canvas.height);
      for (let i = 0, p = 0; i < pixels.length; i += 4, p++) {
        const value = Math.round(pixels[i] * 0.299 + pixels[i+1] * 0.587 + pixels[i+2] * 0.114);
        gray[p] = value;
        const enhanced = Math.max(0, Math.min(255, (value - 128) * 1.12 + 128));
        pixels[i] = pixels[i+1] = pixels[i+2] = enhanced;
      }
      context.putImageData(image, 0, 0);

      // A segunda imagem reduz sombras e variações locais de iluminação sem
      // modificar a fotografia original armazenada no projeto.
      const width=canvas.width,height=canvas.height,stride=width+1;
      const integral=new Uint32Array((width+1)*(height+1));
      for(let y=1;y<=height;y++){
        let row=0;const src=(y-1)*width,dst=y*stride,above=(y-1)*stride;
        for(let x=1;x<=width;x++){row+=gray[src+x-1];integral[dst+x]=integral[above+x]+row;}
      }
      const radius=Math.max(8,Math.round(Math.min(width,height)*.02)),offset=16;
      const adaptiveCanvas=document.createElement('canvas');
      adaptiveCanvas.width=width;adaptiveCanvas.height=height;
      const adaptiveContext=adaptiveCanvas.getContext('2d');
      const adaptive=adaptiveContext.createImageData(width,height),out=adaptive.data;
      for(let y=0;y<height;y++){
        const y0=Math.max(0,y-radius),y1=Math.min(height-1,y+radius),top=y0*stride,bottom=(y1+1)*stride;
        const row=y*width;
        for(let x=0;x<width;x++){
          const x0=Math.max(0,x-radius),x1=Math.min(width-1,x+radius);
          const sum=integral[bottom+x1+1]-integral[top+x1+1]-integral[bottom+x0]+integral[top+x0];
          const mean=sum/((x1-x0+1)*(y1-y0+1));
          const value=gray[row+x]>mean-offset?255:0,p=(row+x)*4;
          out[p]=out[p+1]=out[p+2]=value;out[p+3]=255;
        }
      }
      adaptiveContext.putImageData(adaptive,0,0);
      return {contrast:canvas,adaptive:adaptiveCanvas,scale};
    } finally {
      if (bitmap) bitmap.close();
    }
  }
  function normalizeOcrLayout(data, imageWidth, imageHeight, scale=1) {
    const valid=box=>box&&[box.x0,box.y0,box.x1,box.y1].every(Number.isFinite)&&box.x1>box.x0&&box.y1>box.y0;
    const factor=Number.isFinite(scale)&&scale>0?1/scale:1;
    const originalBox=box=>({x0:box.x0*factor,y0:box.y0*factor,x1:box.x1*factor,y1:box.y1*factor});
    const blocks=[],paragraphs=[],lines=[];
    (data.blocks||[]).forEach((block,bi)=>{if(valid(block.bbox))blocks.push({id:'b'+bi,bbox:originalBox(block.bbox),text:String(block.text||'').slice(0,500),confidence:Number.isFinite(block.confidence)?block.confidence:null});
      (block.paragraphs||[]).forEach((p,pi)=>{if(valid(p.bbox))paragraphs.push({id:'b'+bi+'p'+pi,bbox:originalBox(p.bbox),text:String(p.text||''),confidence:Number.isFinite(p.confidence)?p.confidence:null});
        (p.lines||[]).forEach((line,li)=>{if(valid(line.bbox))lines.push({id:'b'+bi+'p'+pi+'l'+li,bbox:originalBox(line.bbox),text:String(line.text||'').slice(0,300),confidence:Number.isFinite(line.confidence)?line.confidence:null});});});});
    return {source:'tesseract-blocks',imageWidth:Number(imageWidth)||null,imageHeight:Number(imageHeight)||null,blocks,paragraphs,lines,analyzedAt:Date.now()};
  }
  function renderPageLayout(page) {
    const panel=$('pageLayoutPanel'),stage=$('pageImageStage'),overlay=$('pageLayoutOverlay'),layout=page&&page.ocrLayout;
    const ok=!!(layout&&layout.imageWidth&&layout.imageHeight);
    panel.classList.toggle('hidden',!ok);overlay.replaceChildren();if(!ok)return;
    const layer=$('layoutLayerSelect').value||'blocks';
    const items=layer==='visuals'?(page.visualRegions||[]):layer==='editorial'?pageExportBlocks(page).filter(item=>item.bbox):(layout[layer]||[]);
    const colors={blocks:'#62d9d0',paragraphs:'#9ea7ff',lines:'#f3c66e',visuals:'#ff9b70',editorial:'#8bd6ad'},ns='http://www.w3.org/2000/svg';
    items.forEach((item,i)=>{
      const rect=document.createElementNS(ns,'rect'),b=item.bbox;
      rect.setAttribute('x',b.x0);rect.setAttribute('y',b.y0);rect.setAttribute('width',b.x1-b.x0);rect.setAttribute('height',b.y1-b.y0);
      rect.setAttribute('fill',colors[layer]);rect.setAttribute('fill-opacity','.09');rect.setAttribute('stroke',colors[layer]);
      rect.setAttribute('stroke-width','3');rect.setAttribute('vector-effect','non-scaling-stroke');rect.dataset.layoutIndex=String(i+1);
      if(layer==='visuals')rect.dataset.regionId=item.id;
      overlay.appendChild(rect);
    });
    const blockCount=Array.isArray(layout.blocks)?layout.blocks.length:0;
    const paragraphCount=Array.isArray(layout.paragraphs)?layout.paragraphs.length:0;
    const lineCount=Array.isArray(layout.lines)?layout.lines.length:0;
    $('layoutSummary').textContent=layer==='visuals'
      ? items.length+' região(ões) candidatas. Revise as sugestões antes de exportar.'
      : layer==='editorial'
        ? items.length+' bloco(s) no fluxo editorial. A ordem em duas colunas só é aplicada quando a geometria apresenta separação clara.'
        : blockCount+' região(ões), '+paragraphCount+' parágrafo(s) e '+lineCount+' linha(s) retornados pelo OCR.';
    const img=$('pagePreview');
    if(img.complete&&img.naturalWidth){
      const scale=Math.min(1,360/img.naturalHeight);
      stage.style.width=Math.round(img.naturalWidth*scale)+'px';stage.style.height=Math.round(img.naturalHeight*scale)+'px';
      overlay.setAttribute('viewBox','0 0 '+layout.imageWidth+' '+layout.imageHeight);overlay.setAttribute('preserveAspectRatio','none');
    }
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

  function isDialogicEditorialText(value){
    const text=String(value||'').trim();
    if(!text)return false;
    return /[“”"'‘’]/u.test(text)||/[?!…]/u.test(text)
      ||/\b(?:disse|falei|perguntou|respondeu|gritou|sussurrou|murmurou|comentou)\b/iu.test(text);
  }
  function isLikelyRunningHeaderText(value){
    const text=String(value||'').trim();
    if(!text||text.length>90||isDialogicEditorialText(text))return false;
    if(/^(?:cap[ií]tulo|parte|livro|se[cç][aã]o)\b/iu.test(text))return false;
    const letters=text.replace(/[^\p{L}]/gu,'');
    return !!letters&&letters===letters.toLocaleUpperCase('pt-BR')&&(text.match(/\S+/g)||[]).length<=8;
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
        return {id:'visual-'+Math.round(b.x0)+'-'+Math.round(b.y0)+'-'+index,source:'contrast-region',kind:'review',suggestedKind:'graphic',bbox,text:'',label:'Elemento gráfico sugerido — revisar',reviewedAt:null};
      });

      const paragraphs=(page.ocrLayout&&page.ocrLayout.paragraphs||[]).filter(p=>validRegionBox(p.bbox,originalWidth,originalHeight)&&String(p.text||'').trim());
      // Só texto claramente em caixa alta é tratado como cabeçalho/logotipo.
      // Frases e falas que começam no topo continuam no fluxo normal de leitura.
      const headerParas=paragraphs.filter(p=>p.bbox.y0<originalHeight*.14&&isLikelyRunningHeaderText(p.text));
      const regions=visualCandidates.slice();
      if(headerParas.length){
        const bbox=headerParas.reduce((acc,p)=>({x0:Math.min(acc.x0,p.bbox.x0),y0:Math.min(acc.y0,p.bbox.y0),x1:Math.max(acc.x1,p.bbox.x1),y1:Math.max(acc.y1,p.bbox.y1)}),{x0:Infinity,y0:Infinity,x1:0,y1:0});
        const text=headerParas.map(p=>String(p.text||'').trim()).filter(Boolean).join(' ');
        if(bbox.y1-bbox.y0<originalHeight*.2&&text){const padX=Math.max(10,originalWidth*.018),padY=Math.max(8,originalHeight*.008);bbox.x0=Math.max(0,bbox.x0-padX);bbox.y0=Math.max(0,bbox.y0-padY);bbox.x1=Math.min(originalWidth,bbox.x1+padX);bbox.y1=Math.min(originalHeight,bbox.y1+padY);regions.push({id:'header-'+Math.round(bbox.x0)+'-'+Math.round(bbox.y0),source:'ocr-header',kind:'review',bbox:bbox,text:text,label:'Cabeçalho / possível logotipo — revisar'});}
      }
      paragraphs.filter(p=>{
        const text=String(p.text||'').trim(),box=p.bbox,center=(box.x0+box.x1)/2;
        const y=box.y0/originalHeight,wordCount=(text.match(/\S+/g)||[]).length;
        return !isDialogicEditorialText(text)&&y>=.14&&y<.42&&text.length<=75&&wordCount<=10
          &&(box.x1-box.x0)<originalWidth*.8&&Math.abs(center-originalWidth/2)<originalWidth*.28;
      }).forEach(p=>regions.push({id:'heading-'+p.id,source:'ocr-heading',kind:'review',suggestedKind:'heading',bbox:{...p.bbox},text:String(p.text||'').trim(),label:'Possível título — revisar',reviewedAt:null}));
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

  function visualRegionNeedsReview(region){
    return region.kind==='review'&&region.classificationMode!=='automatic';
  }
  function visualRegionOcrMatches(page,region){
    const layout=page?.ocrLayout||{},items=[...(layout.paragraphs||[]),...(layout.lines||[])],box=region?.bbox;
    if(!box)return [];
    const areaA=Math.max(1,(box.x1-box.x0)*(box.y1-box.y0)),matches=[];
    items.forEach(item=>{
      const b=item?.bbox,text=String(item?.text||'').trim();
      if(!b||!text||!validRegionBox(b,layout.imageWidth||Infinity,layout.imageHeight||Infinity))return;
      const x0=Math.max(box.x0,b.x0),y0=Math.max(box.y0,b.y0),x1=Math.min(box.x1,b.x1),y1=Math.min(box.y1,b.y1);
      if(x1<=x0||y1<=y0)return;
      const overlap=(x1-x0)*(y1-y0),areaB=Math.max(1,(b.x1-b.x0)*(b.y1-b.y0));
      // Uma área gráfica pode conter apenas parte da caixa de uma linha OCR; ainda assim, não deve duplicar esse texto como imagem.
      if(overlap/Math.min(areaA,areaB)>=.10)matches.push({text,bbox:b,score:overlap/Math.min(areaA,areaB)});
    });
    const unique=new Map();
    matches.sort((a,b)=>b.score-a.score).forEach(item=>{
      const key=comparableParagraphText(item.text);
      if(key&&!unique.has(key))unique.set(key,item);
    });
    return [...unique.values()].sort((a,b)=>a.bbox.y0-b.bbox.y0||a.bbox.x0-b.bbox.x0);
  }
  function isPrintedFolioRegion(page,region){
    if(!page||!region||!region.bbox)return false;
    // Preserve an explicit manual decision to keep a graphic.
    if(region.classificationMode==='manual'&&region.reviewedAt&&region.kind==='graphic')return false;
    if(region.source==='ocr-folio')return true;
    const layout=page.ocrLayout||{},width=Number(layout.imageWidth)||1,height=Number(layout.imageHeight)||1,b=region.bbox;
    const bw=Math.max(0,Number(b.x1)-Number(b.x0)),bh=Math.max(0,Number(b.y1)-Number(b.y0));
    const center=(Number(b.x0)+Number(b.x1))/2;
    const y=Number(b.y0)/height,centered=Math.abs(center-width/2)<=width*.18;
    const compact=bw/width<=.16&&bh/height<=.075;
    const matches=visualRegionOcrMatches(page,region).map(item=>String(item.text||'').trim());
    const recognized=[region.text,...matches].map(value=>String(value||'').trim()).filter(Boolean);
    const numeric=recognized.some(value=>/^\d{1,4}$/u.test(value));
    if(numeric&&y>=.72&&centered)return true;
    // Contrast-only crops at the bottom centre are commonly printed folios.
    return region.source==='contrast-region'&&y>=.82&&centered&&compact;
  }
  function autoClassifyVisualSuggestions(page){
    let changed=false;
    const layout=page?.ocrLayout||{},height=Number(layout.imageHeight)||1,width=Number(layout.imageWidth)||1;
    (page?.visualRegions||[]).forEach(region=>{
      if(region.classificationMode==='manual'&&region.reviewedAt&&['graphic','heading','text','ignore'].includes(region.kind))return;
      const box=region.bbox||{},center=(Number(box.x0)+Number(box.x1))/2;
      const y=Number(box.y0)/height,regionWidth=(Number(box.x1)-Number(box.x0))/width;
      const matches=visualRegionOcrMatches(page,region),recognized=matches.map(item=>item.text).join(' ').trim();
      const classificationText=recognized||String(region.text||'').trim();
      const dialogicText=isDialogicEditorialText(classificationText);
      const runningHeaderText=isLikelyRunningHeaderText(classificationText);
      let nextSource=region.source,nextKind='graphic',nextLabel='Imagem incorporada automaticamente';
      if(isPrintedFolioRegion(page,region)){
        nextSource='ocr-folio';nextKind='ignore';nextLabel='Numeração impressa removida automaticamente';
        if(/^\d{1,4}$/u.test(recognized)){region.text=recognized;if(!page.printedPage)page.printedPage=recognized;}
      }else if(isInsignificantVisualFragment(page,region)){
        nextSource='contrast-artifact';nextKind='ignore';nextLabel='Fragmento visual residual descartado automaticamente';
      }else if((region.source==='ocr-header'&&!dialogicText)||(recognized&&y<.16&&runningHeaderText&&!dialogicText)){
        // A região já foi criada a partir das caixas superiores do OCR.
        // Não a rebaixa a texto só porque o logotipo contém letras decorativas ilegíveis.
        nextSource='ocr-header';nextKind='graphic';nextLabel='Logotipo / cabeçalho preservado como imagem';
        if(classificationText)region.text=classificationText;
      }else if((region.source==='ocr-heading'||(recognized&&y>=.14&&y<.5&&regionWidth<.82&&Math.abs(center-width/2)<width*.25&&recognized.length<=90))&&!dialogicText){
        nextSource='ocr-heading';nextKind='heading';nextLabel='Título identificado automaticamente';
        region.text=classificationText;
      }else if(recognized&&/^\d{1,4}$/u.test(recognized)&&y>=.78){
        nextSource='ocr-folio';nextKind='ignore';nextLabel='Número de página reconhecido automaticamente';
        region.text=recognized;
        if(!page.printedPage)page.printedPage=recognized;
      }else if(recognized||(classificationText&&(region.source==='ocr-heading'||region.source==='ocr-header'))){
        // Reclassifica regiões OCR antigas que capturaram falas ou frases comuns.
        // O texto volta ao fluxo normal e deixa de ser suprimido como imagem/título.
        nextSource='ocr-text';nextKind='ignore';nextLabel='Texto reconhecido — mantido no fluxo de leitura';
        region.text=classificationText;
      }else if(region.source==='ocr-folio'){
        nextKind='ignore';nextLabel='Número de página reconhecido automaticamente';
      }else if(region.source==='ocr-heading'||region.source==='ocr-header'){
        nextSource='ocr-text';nextKind='ignore';nextLabel='Região OCR mantida no fluxo de texto';
      }
      const shouldChange=region.kind!==nextKind||region.source!==nextSource||region.label!==nextLabel
        ||region.classificationMode!=='automatic'||!Number.isFinite(region.reviewedAt);
      region.kind=nextKind;region.source=nextSource;region.label=nextLabel;
      region.reviewedAt=region.reviewedAt||Date.now();
      region.classificationMode='automatic';region.autoClassifiedAt=region.autoClassifiedAt||Date.now();
      region.classificationReason=nextKind==='graphic'?'Recorte visual sem texto reconhecido na mesma área.':nextKind==='heading'?'Texto OCR curto em posição de título.':nextKind==='ignore'?'Conteúdo já representado no texto ou número de página; evita duplicação.':'';
      if(shouldChange)changed=true;
    });
    return changed;
  }
  function normalizeLegacyVisualReview(page){
    if(autoClassifyVisualSuggestions(page))
      saveProject().catch(error=>console.warn('Não foi possível salvar as classificações automáticas:',error));
  }
  function autoClassifyProjectVisuals(project){
    let changed=0;
    (project?.pages||[]).forEach(page=>{if(autoClassifyVisualSuggestions(page))changed++;});
    return changed;
  }
  async function renderVisualRegionPanel(page){
    const panel=$('visualRegionPanel'),list=$('visualRegionList'),summary=$('visualRegionSummary'),button=$('detectVisualRegionsButton');
    if(!page||!page.imageBlob){panel.classList.add('hidden');return;}
    panel.classList.remove('hidden');list.replaceChildren();button.disabled=!!state.busy;
    normalizeLegacyVisualReview(page);
    const regions=page.visualRegions||[],automatic=regions.filter(r=>r.classificationMode==='automatic').length,review=regions.filter(visualRegionNeedsReview).length;
    summary.textContent=page.visualRegionAnalyzedAt
      ?regions.length+' região(ões) detectadas · '+automatic+' classificadas automaticamente · '+review+' exceção(ões) que não puderam ser classificadas.'
      :'A classificação automática será executada após o OCR.';
    if(page.visualRegionError){const error=document.createElement('p');error.className='micro-note';error.textContent='A análise automática encontrou uma limitação: '+page.visualRegionError;list.appendChild(error);}
    if(!regions.length){
      const empty=document.createElement('p');empty.className='visual-region-empty';
      empty.textContent=page.visualRegionAnalyzedAt?'Nenhum elemento gráfico isolado foi encontrado. O texto reconhecido seguirá normalmente para o EPUB.':'Aguardando o reconhecimento automático da página.';
      list.appendChild(empty);return;
    }
    let bitmap=null;
    try{bitmap=await createImageBitmap(page.imageBlob);}catch(error){console.warn('Prévia dos recortes indisponível:',error);}
    if(selectedPage()?.id!==page.id){if(bitmap)bitmap.close();return;}
    regions.forEach((region,index)=>{
      const row=document.createElement('div');row.className='visual-region-item';row.dataset.regionId=region.id;
      const previewButton=document.createElement('div');previewButton.className='visual-region-preview';previewButton.setAttribute('role','img');previewButton.setAttribute('aria-label','Prévia do elemento classificado automaticamente '+(index+1));
      const thumb=document.createElement('canvas');thumb.width=168;thumb.height=112;thumb.className='visual-region-thumb';thumb.setAttribute('aria-label','Prévia ampliável do recorte '+(index+1));
      const thumbCtx=thumb.getContext('2d');thumbCtx.fillStyle='#172238';thumbCtx.fillRect(0,0,thumb.width,thumb.height);
      if(bitmap&&region.bbox){
        const b=region.bbox,bw=Math.max(1,b.x1-b.x0),bh=Math.max(1,b.y1-b.y0),scale=Math.min((thumb.width-12)/bw,(thumb.height-12)/bh);
        const dw=bw*scale,dh=bh*scale;
        thumbCtx.drawImage(bitmap,b.x0,b.y0,bw,bh,(thumb.width-dw)/2,(thumb.height-dh)/2,dw,dh);
      }
      previewButton.appendChild(thumb);
      const copy=document.createElement('div');copy.className='visual-region-copy';
      const title=document.createElement('strong');title.textContent=region.label||('Elemento '+(index+1));
      const details=document.createElement('small');
      details.textContent=region.kind==='graphic'?'Imagem recortada e incluída automaticamente na sequência do livro.':region.kind==='heading'?'Texto reconhecido e formatado automaticamente como título.':region.kind==='ignore'?'Não será duplicado como imagem; o texto ou número continua tratado pelo fluxo editorial.':'Conteúdo classificado automaticamente.';
      copy.append(title,details);row.append(previewButton,copy);list.appendChild(row);
    });
    if(bitmap)bitmap.close();
  }
  function drawVisualRegionEditor(){
    const editor=state.visualEditor;if(!editor?.bitmap)return;
    const canvas=$('visualRegionEditorCanvas'),ctx=canvas.getContext('2d'),bitmap=editor.bitmap;
    ctx.clearRect(0,0,canvas.width,canvas.height);ctx.drawImage(bitmap,0,0,canvas.width,canvas.height);canvas.dataset.regionBounds=editor.bbox?JSON.stringify(editor.bbox):'';
    if(editor.bbox){
      const sx=canvas.width/bitmap.width,sy=canvas.height/bitmap.height,b=editor.bbox;
      const x=b.x0*sx,y=b.y0*sy,w=(b.x1-b.x0)*sx,h=(b.y1-b.y0)*sy;
      ctx.fillStyle='rgba(53,200,215,.13)';ctx.fillRect(x,y,w,h);ctx.strokeStyle='#48dbe5';ctx.lineWidth=3;ctx.strokeRect(x,y,w,h);
      [[x,y],[x+w/2,y],[x+w,y],[x+w,y+h/2],[x+w,y+h],[x+w/2,y+h],[x,y+h],[x,y+h/2]].forEach(([hx,hy])=>{ctx.fillStyle='#fff';ctx.strokeStyle='#087f8d';ctx.lineWidth=2;ctx.beginPath();ctx.rect(hx-6,hy-6,12,12);ctx.fill();ctx.stroke();});
      ['visualRegionX0','visualRegionY0','visualRegionX1','visualRegionY1'].forEach((id,index)=>{if(document.activeElement!==$(id))$(id).value=Math.round([b.x0,b.y0,b.x1,b.y1][index]);});
      const crop=$('visualRegionCropCanvas'),cropCtx=crop.getContext('2d');cropCtx.fillStyle='#172238';cropCtx.fillRect(0,0,crop.width,crop.height);
      const bw=Math.max(1,b.x1-b.x0),bh=Math.max(1,b.y1-b.y0),scale=Math.min((crop.width-20)/bw,(crop.height-20)/bh),dw=bw*scale,dh=bh*scale;
      cropCtx.drawImage(bitmap,b.x0,b.y0,bw,bh,(crop.width-dw)/2,(crop.height-dh)/2,dw,dh);
      $('visualRegionCropStatus').textContent='Prévia ampliada · '+Math.round(bw)+' × '+Math.round(bh)+' px';
      $('saveVisualRegionButton').disabled=bw<12||bh<12;
    }else{
      const crop=$('visualRegionCropCanvas');crop.getContext('2d').clearRect(0,0,crop.width,crop.height);
      $('visualRegionCropStatus').textContent='Arraste sobre a imagem para desenhar o novo recorte.';
      $('saveVisualRegionButton').disabled=true;
      ['visualRegionX0','visualRegionY0','visualRegionX1','visualRegionY1'].forEach(id=>$(id).value='');
    }
  }
  async function openVisualRegionEditor(page,regionId){
    if(!page?.imageBlob)return showMessage('Imagem indisponível','Esta página não tem uma fotografia original para ajustar.');
    let bitmap;
    try{bitmap=await createImageBitmap(page.imageBlob);}catch(error){return showMessage('Não foi possível abrir a imagem',error.message||String(error));}
    const region=regionId?(page.visualRegions||[]).find(item=>item.id===regionId):null;
    if(regionId&&!region){bitmap.close();return showMessage('Região não encontrada','A região foi alterada. Atualize a lista e tente novamente.');}
    if(state.visualEditor?.bitmap)state.visualEditor.bitmap.close();
    const canvas=$('visualRegionEditorCanvas'),scale=Math.min(1,1100/Math.max(bitmap.width,bitmap.height));
    canvas.width=Math.max(1,Math.round(bitmap.width*scale));canvas.height=Math.max(1,Math.round(bitmap.height*scale));
    state.visualEditor={pageId:page.id,page,bitmap,regionId:region?.id||null,mode:region?'edit':'add',bbox:region?{...region.bbox}:null,drag:null};
    $('visualRegionEditorTitle').textContent=region?'Ampliar e ajustar recorte':'Adicionar elemento gráfico';
    $('visualRegionEditorHelp').textContent=region?'Arraste o interior para mover o recorte ou os pontos nas bordas para redimensioná-lo. A prévia ampliada mostra exatamente o que será recortado.':'Arraste sobre a fotografia para desenhar uma região em torno do elemento que faltou.';
    $('visualRegionSplitActions').classList.toggle('hidden',!region);
    $('visualRegionEditorDialog').showModal();drawVisualRegionEditor();
  }
  function visualEditorPoint(event){
    const canvas=$('visualRegionEditorCanvas'),rect=canvas.getBoundingClientRect(),bitmap=state.visualEditor.bitmap;
    return {x:(event.clientX-rect.left)*bitmap.width/rect.width,y:(event.clientY-rect.top)*bitmap.height/rect.height};
  }
  function visualEditorHandle(point,bbox){
    const canvas=$('visualRegionEditorCanvas'),rect=canvas.getBoundingClientRect(),bitmap=state.visualEditor.bitmap;
    const px=point.x*canvas.width/bitmap.width,py=point.y*canvas.height/bitmap.height,tol=Math.max(28,Math.min(55,canvas.width*.04));
    const x0=bbox.x0*canvas.width/bitmap.width,x1=bbox.x1*canvas.width/bitmap.width,y0=bbox.y0*canvas.height/bitmap.height,y1=bbox.y1*canvas.height/bitmap.height;
    const nearL=Math.abs(px-x0)<=tol,nearR=Math.abs(px-x1)<=tol,nearT=Math.abs(py-y0)<=tol,nearB=Math.abs(py-y1)<=tol;
    if(nearT&&nearL)return'nw';if(nearT&&nearR)return'ne';if(nearB&&nearL)return'sw';if(nearB&&nearR)return'se';
    if(nearT&&px>x0&&px<x1)return'n';if(nearB&&px>x0&&px<x1)return's';
    if(nearL&&py>y0&&py<y1)return'w';if(nearR&&py>y0&&py<y1)return'e';
    if(px>=x0&&px<=x1&&py>=y0&&py<=y1)return'move';return null;
  }
  function onVisualEditorPointerDown(event){
    const editor=state.visualEditor;if(!editor?.bitmap)return;const point=visualEditorPoint(event);
    if(editor.mode==='add'){editor.drag={mode:'create',start:point};editor.bbox={x0:point.x,y0:point.y,x1:point.x,y1:point.y};}
    else{const handle=visualEditorHandle(point,editor.bbox);$('visualRegionEditorCanvas').dataset.lastHandle=handle||'none';if(!handle)return;editor.drag={mode:handle,start:point,original:{...editor.bbox}};}
    $('visualRegionEditorCanvas').setPointerCapture(event.pointerId);event.preventDefault();drawVisualRegionEditor();
  }
  function onVisualEditorPointerMove(event){
    const editor=state.visualEditor;if(!editor?.drag)return;const point=visualEditorPoint(event),drag=editor.drag,w=editor.bitmap.width,h=editor.bitmap.height,min=10;
    if(drag.mode==='create')editor.bbox={x0:Math.max(0,Math.min(drag.start.x,point.x)),y0:Math.max(0,Math.min(drag.start.y,point.y)),x1:Math.min(w,Math.max(drag.start.x,point.x)),y1:Math.min(h,Math.max(drag.start.y,point.y))};
    else if(drag.mode==='move'){const dx=point.x-drag.start.x,dy=point.y-drag.start.y,b=drag.original,bw=b.x1-b.x0,bh=b.y1-b.y0,x0=Math.max(0,Math.min(w-bw,b.x0+dx)),y0=Math.max(0,Math.min(h-bh,b.y0+dy));editor.bbox={x0,y0,x1:x0+bw,y1:y0+bh};}
    else{
      const b={...drag.original};
      if(drag.mode.includes('w'))b.x0=Math.max(0,Math.min(b.x1-min,point.x));
      if(drag.mode.includes('e'))b.x1=Math.min(w,Math.max(b.x0+min,point.x));
      if(drag.mode.includes('n'))b.y0=Math.max(0,Math.min(b.y1-min,point.y));
      if(drag.mode.includes('s'))b.y1=Math.min(h,Math.max(b.y0+min,point.y));
      editor.bbox=b;
    }
    drawVisualRegionEditor();
  }
  function onVisualEditorPointerUp(){
    const editor=state.visualEditor;if(!editor?.drag)return;editor.drag=null;
    if(editor.mode==='add'&&editor.bbox&&(editor.bbox.x1-editor.bbox.x0<12||editor.bbox.y1-editor.bbox.y0<12))editor.bbox=null;
    drawVisualRegionEditor();
  }
  function onVisualEditorCoordinateChange(){
    const editor=state.visualEditor;if(!editor?.bitmap||!editor.bbox)return;
    const values=['visualRegionX0','visualRegionY0','visualRegionX1','visualRegionY1'].map(id=>Number($(id).value));
    if(values.some(value=>!Number.isFinite(value)))return;
    const [x0,y0,x1,y1]=values,w=editor.bitmap.width,h=editor.bitmap.height;
    if(x0<0||y0<0||x1>w||y1>h||x1-x0<12||y1-y0<12){showToast('Coordenadas inválidas: mantenha o recorte dentro da imagem e com pelo menos 12 px.');drawVisualRegionEditor();return;}
    editor.bbox={x0,y0,x1,y1};drawVisualRegionEditor();
  }
  function closeVisualRegionEditor(){
    const editor=state.visualEditor;if(editor?.bitmap)editor.bitmap.close();state.visualEditor=null;
    const dialog=$('visualRegionEditorDialog');if(dialog.open)dialog.close();
  }
  async function saveVisualRegionEditor(){
    const editor=state.visualEditor;if(!editor?.bbox)return;
    // editor.bbox is the source of truth: it is updated by drag gestures or by the numeric fields.
    // Never overwrite a drag result with values that may still be stale in an unfocused input.
    const b=editor.bbox,w=editor.bitmap.width,h=editor.bitmap.height;
    if(b.x0<0||b.y0<0||b.x1>w||b.y1>h||b.x1-b.x0<12||b.y1-b.y0<12)return showMessage('Recorte inválido','A região precisa ter pelo menos 12 × 12 pixels e permanecer dentro da fotografia.');
    const page=editor.page;
    if(editor.mode==='add'){
      page.visualRegions=page.visualRegions||[];page.visualRegions.push({id:'manual-'+makeId(),source:'manual',kind:'review',bbox:{...b},text:'',label:'Região adicionada manualmente — revisar',reviewedAt:null});
    }else{
      const region=(page.visualRegions||[]).find(item=>item.id===editor.regionId);
      if(!region)return showMessage('Região não encontrada','Atualize a lista e abra novamente o recorte.');
      region.bbox={...b};region.kind='review';region.reviewedAt=null;region.label=(region.label||'Elemento visual')+' — ajuste manual; revisar';
    }
    page.visualRegionAnalyzedAt=page.visualRegionAnalyzedAt||Date.now();
    await saveProject();closeVisualRegionEditor();renderVisualRegionPanel(page);renderPageLayout(page);showToast('Limites do recorte salvos. Classifique novamente antes de exportar.');
  }
  async function splitVisualRegion(axis){
    const editor=state.visualEditor;if(!editor?.regionId||!editor?.bbox)return;const page=editor.page,old=(page.visualRegions||[]).find(item=>item.id===editor.regionId),b=editor.bbox;
    if(!old)return;const width=b.x1-b.x0,height=b.y1-b.y0;
    if((axis==='vertical'?width:height)<32)return showMessage('Região pequena demais','Amplie o recorte antes de dividi-lo em duas partes.');
    let first,second;
    if(axis==='vertical'){const mid=b.x0+width/2;first={x0:b.x0,y0:b.y0,x1:mid,y1:b.y1};second={x0:mid,y0:b.y0,x1:b.x1,y1:b.y1};}
    else{const mid=b.y0+height/2;first={x0:b.x0,y0:b.y0,x1:b.x1,y1:mid};second={x0:b.x0,y0:mid,x1:b.x1,y1:b.y1};}
    const makePart=(bbox,index)=>({id:'split-'+makeId(),source:'manual-split',kind:'review',bbox,text:'',label:'Parte '+index+' da região dividida — revisar',parentRegionId:old.id,reviewedAt:null});
    const index=page.visualRegions.indexOf(old);page.visualRegions.splice(index,1,makePart(first,1),makePart(second,2));
    await saveProject();closeVisualRegionEditor();renderVisualRegionPanel(page);renderPageLayout(page);showToast('Região dividida em duas partes. Revise a classificação de cada uma.');
  }

  async function analyzeSelectedPageVisuals(){
    const page=selectedPage();if(!page||!page.imageBlob)return;
    updateCurrentPageFromForm();setBusy(true);$('ocrProgressWrap').classList.remove('hidden');
    $('ocrProgressText').textContent='Detectando desenhos, logotipos e regiões não textuais…';
    try{
      page.visualRegions=await detectPageVisualRegions(page);page.visualRegionAnalyzedAt=Date.now();delete page.visualRegionError;
      autoClassifyVisualSuggestions(page);
      await saveProject();renderPageList();renderEditor();
      showToast(page.visualRegions.length+' região(ões) identificadas e classificadas automaticamente.');
      if(!page.ocrLayout)showMessage('OCR recomendado','A página foi classificada automaticamente, mas o reconhecimento de texto permite distinguir melhor títulos, números e ilustrações.');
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
        autoClassifyVisualSuggestions(page);
        totalRegions+=page.visualRegions.length;analyzed++;await saveProject();
      }
      renderPageList();renderEditor();
      showMessage('Análise automática concluída',analyzed+' página(s) analisadas. '+totalRegions+' regiões foram classificadas automaticamente para entrar como imagem, título ou texto sem duplicação.');
    }catch(error){showMessage('Análise visual interrompida',analyzed+' página(s) foram salvas. '+(error.message||error));}
    finally{setBusy(false);$('ocrProgressWrap').classList.add('hidden');}
  }

  function visualRegionSuppressesText(region){
    return region.source==='ocr-header'||region.source==='ocr-heading';
  }

  const EDITORIAL_ROLE_LABELS = {
    body: 'Texto corrido',
    heading: 'Título / subtítulo',
    caption: 'Legenda',
    'running-header': 'Cabeçalho da página',
    folio: 'Número impresso',
    'scene-divider': 'Separador de cena'
  };
  function editorialRoleKey(text,index,sourceId) {
    // Use the OCR block identifier when geometry is still aligned with the editable transcript.
    // Legacy projects without source IDs keep the original key format for backwards compatibility.
    return sourceId ? 'block:'+String(sourceId) : String(index)+':'+comparableParagraphText(text);
  }
  function legacyEditorialRoleKey(text,index) {
    return String(index)+':'+comparableParagraphText(text);
  }
  function isOcrSceneDividerText(value){
    const text=String(value||'').trim().replace(/[.!?…]+$/u,'').replace(/\s+/gu,' ');
    return /^(?:\*\s*){2,}$|^(?:⁂|❦|❧|✦|✧|◆|◇|•|—|―|_){1,8}$/u.test(text)
      ||/^\*\s*[oO·•]\s+[oO·•]$/u.test(text);
  }
  function isChapterOpeningNumber(block,index,blocks,page){
    const text=String(block?.text||'').trim();
    if(!/^[1-9]\d?$/u.test(text))return false;
    const layout=page?.ocrLayout||{},width=Number(layout.imageWidth)||0,height=Number(layout.imageHeight)||0,b=block?.bbox;
    if(b&&width>0&&height>0){
      const center=(b.x0+b.x1)/2,boxWidth=b.x1-b.x0;
      const centered=Math.abs(center-width/2)<=width*.16;
      // Um algarismo isolado, centralizado no terço superior, é um marcador editorial provável.
      // Fólios continuam sendo decididos pela posição inferior da página.
      return b.y0/height>=.08&&b.y0/height<=.38&&boxWidth<=width*.18&&centered;
    }
    // Em projetos antigos sem geometria, só preserva o número inicial quando há título curto logo depois.
    const next=String(blocks?.[index+1]?.text||'').trim();
    const titleLike=next.length>0&&next.length<=60&&/^\p{Lu}/u.test(next)
      &&!/[.!?…,:;]/u.test(next)&&(next.match(/\S+/gu)||[]).length<=6;
    return index<=1&&titleLike;
  }
  function inferEditorialRole(block,page,typicalHeight,index=0,blocks=[]) {
    const text=String(block.text||'').trim(),box=block.bbox,layout=page&&page.ocrLayout;
    const width=Number(layout&&layout.imageWidth),height=Number(layout&&layout.imageHeight);
    if(isOcrSceneDividerText(text))return {role:'scene-divider',reason:'Separador editorial reconhecido, inclusive com ruído de OCR.'};
    if(isChapterOpeningNumber(block,index,blocks,page))return {role:'heading',reason:'Número isolado centralizado na região superior: provável abertura de capítulo.'};
    if(!text||!box||!width||!height)return {role:'body',reason:''};
    const boxWidth=box.x1-box.x0,boxHeight=box.y1-box.y0,center=(box.x0+box.x1)/2;
    const centered=Math.abs(center-width/2)<=width*.17;
    if(/^\d{1,4}$/u.test(text)&&box.y0>=height*.82&&boxWidth<=width*.16) {
      return {role:'folio',reason:'Número curto próximo ao rodapé.'};
    }
    const chapterHeading=/^(?:cap[ií]tulo|parte|livro|se[cç][aã]o)\b/iu.test(text);
    const numberedHeading=/^\d+(?:\.\d+)*[.)]?\s+\p{Lu}/u.test(text);
    const allCaps=text.length<=110&&/\p{L}/u.test(text)&&text===text.toLocaleUpperCase('pt-BR');
    const shortTitle=text.length<=110&&box.y0<=height*.42&&centered;
    const shortStandaloneTitle=text.length<=36&&(text.match(/\S+/g)||[]).length<=5&&box.y0>=height*.14&&box.y0<=height*.38&&boxWidth<=width*.55;
    const prominent=typicalHeight>0&&boxHeight>=typicalHeight*1.35&&boxWidth<=width*.72;
    const dialogueOrSentence=/[“”"‘’]|[,;!?…]|\b(?:disse|falei|perguntou|respondeu)\b/iu.test(text);
    if(!dialogueOrSentence&&shortTitle&&(chapterHeading||numberedHeading||allCaps||prominent||shortStandaloneTitle)) {
      return {role:'heading',reason:'Trecho curto, centralizado e em posição compatível com título.'};
    }
    if(!dialogueOrSentence&&box.y0<=height*.09&&text.length<=100&&boxWidth<=width*.72) {
      return {role:'running-header',reason:'Trecho curto junto ao cabeçalho da página.'};
    }
    const graphics=(page.visualRegions||[]).filter(region=>region.kind==='graphic'&&region.bbox);
    const nearGraphic=graphics.some(region=>{
      const gap=box.y0-region.bbox.y1;
      const regionCenter=(region.bbox.x0+region.bbox.x1)/2;
      const alignment=Math.abs(center-regionCenter);
      const horizontalOverlap=Math.max(0,Math.min(box.x1,region.bbox.x1)-Math.max(box.x0,region.bbox.x0));
      return gap>=0&&gap<=height*.075&&text.length<=180
        &&(horizontalOverlap/Math.max(1,boxWidth)>.25||alignment<=width*.12);
    });
    if(nearGraphic)return {role:'caption',reason:'Texto curto logo abaixo de uma imagem aprovada.'};
    return {role:'body',reason:''};
  }
  function editorialRoleInfo(block,page,typicalHeight,index=0,blocks=[]) {
    const key=block.roleKey||editorialRoleKey(block.text,block.index,block.sourceId);
    const legacyKey=legacyEditorialRoleKey(block.text,block.index);
    const roles=page.editorialRoles||[];
    const saved=roles.find(item=>item&&item.key===key&&Object.prototype.hasOwnProperty.call(EDITORIAL_ROLE_LABELS,item.role))
      ||roles.find(item=>item&&item.key===legacyKey&&Object.prototype.hasOwnProperty.call(EDITORIAL_ROLE_LABELS,item.role));
    if(saved)return {role:saved.role,source:'manual',reason:'Classificação definida manualmente.'};
    const inferred=inferEditorialRole(block,page,typicalHeight,index,blocks);
    return {role:inferred.role,source:'automatic',reason:inferred.reason};
  }
  function sortBlocksByVerticalPosition(items) {
    return items.slice().sort((a,b)=>(a.y||0)-(b.y||0)||(a.type==='graphic'?-1:1));
  }
  function orderEditorialBlocks(blocks,page) {
    const fallback=sortBlocksByVerticalPosition(blocks);
    const layout=page&&page.ocrLayout,width=Number(layout&&layout.imageWidth),height=Number(layout&&layout.imageHeight);
    if(!width||!height)return fallback;
    const body=blocks.filter(block=>block.type==='text'&&block.role==='body'&&block.bbox);
    if(body.length<4)return fallback;
    const centers=body.map(block=>(block.bbox.x0+block.bbox.x1)/2).sort((a,b)=>a-b);
    let largestGap=0,secondGap=0,split=0;
    for(let i=1;i<centers.length;i++){
      const gap=centers[i]-centers[i-1];
      if(gap>largestGap){secondGap=largestGap;largestGap=gap;split=(centers[i]+centers[i-1])/2;}
      else if(gap>secondGap)secondGap=gap;
    }
    if(largestGap<width*.18||secondGap>width*.12)return fallback;
    const left=body.filter(block=>(block.bbox.x0+block.bbox.x1)/2<split);
    const right=body.filter(block=>(block.bbox.x0+block.bbox.x1)/2>=split);
    if(left.length<2||right.length<2)return fallback;
    const leftRightEdge=Math.max(...left.map(block=>block.bbox.x1));
    const rightLeftEdge=Math.min(...right.map(block=>block.bbox.x0));
    if(rightLeftEdge-leftRightEdge<width*.055)return fallback;
    const leftTop=Math.min(...left.map(block=>block.bbox.y0)),rightTop=Math.min(...right.map(block=>block.bbox.y0));
    const leftBottom=Math.max(...left.map(block=>block.bbox.y1)),rightBottom=Math.max(...right.map(block=>block.bbox.y1));
    const overlap=Math.min(leftBottom,rightBottom)-Math.max(leftTop,rightTop);
    if(overlap<height*.2)return fallback;

    const bodySet=new Set(body),leftExtras=[],rightExtras=[],topExtras=[],bottomExtras=[];
    const firstColumnY=Math.min(leftTop,rightTop),lastColumnY=Math.max(leftBottom,rightBottom);
    for(const block of blocks){
      if(bodySet.has(block))continue;
      if(!block.bbox)return fallback;
      const boxWidth=block.bbox.x1-block.bbox.x0;
      const semanticSpan=block.type==='text'&&['heading','running-header','folio','scene-divider'].includes(block.role);
      if(semanticSpan||boxWidth>width*.68){
        if(block.bbox.y1<=firstColumnY+height*.05)topExtras.push(block);
        else if(block.bbox.y0>=lastColumnY-height*.05)bottomExtras.push(block);
        else return fallback;
      }else if((block.bbox.x0+block.bbox.x1)/2<split)leftExtras.push(block);
      else rightExtras.push(block);
    }
    const ordered=[
      ...sortBlocksByVerticalPosition(topExtras),
      ...sortBlocksByVerticalPosition(left.concat(leftExtras)),
      ...sortBlocksByVerticalPosition(right.concat(rightExtras)),
      ...sortBlocksByVerticalPosition(bottomExtras)
    ];
    ordered.layoutMode='two-columns';
    return ordered;
  }
  function renderEditorialStructure(page) {
    const panel=$('editorialStructurePanel'),list=$('editorialStructureList'),summary=$('editorialStructureSummary');
    if(!panel||!list||!summary)return;
    panel.dataset.pageId=page?.id||'';
    const blocks=pageExportBlocks(page).filter(block=>block.type==='text');
    panel.classList.toggle('hidden',!blocks.length);
    list.replaceChildren();
    if(!blocks.length){summary.textContent='Nenhum bloco de texto disponível.';return;}
    const automatic=blocks.filter(block=>block.roleSource==='automatic'&&block.role!=='body').length;
    summary.textContent=blocks.length+' bloco(s) de texto · '+automatic+' sugestão(ões) de estrutura.'
      +(pageExportBlocks(page).layoutMode==='two-columns'?' A leitura em duas colunas foi organizada da esquerda para a direita.':'');
    blocks.forEach(block=>{
      const row=document.createElement('div');row.className='editorial-structure-item';
      row.dataset.editorialText=block.text;
      row.dataset.editorialKey=block.roleKey;
      const copy=document.createElement('div');copy.className='editorial-structure-copy';
      const excerpt=document.createElement('strong');excerpt.textContent=block.text.length>150?block.text.slice(0,147)+'…':block.text;
      const note=document.createElement('small');
      note.textContent=block.roleSource==='manual'?'Classificação manual.':(block.role==='body'?'Texto corrido sem sugestão especial.':'Sugestão: '+EDITORIAL_ROLE_LABELS[block.role]+'. '+block.roleReason);
      copy.append(excerpt,note);
      const controls=document.createElement('div');controls.className='editorial-structure-controls';
      const label=document.createElement('label');label.textContent='Tipo editorial';
      const select=document.createElement('select');select.dataset.editorialKey=block.roleKey;select.dataset.editorialLegacyKey=legacyEditorialRoleKey(block.text,block.index);
      select.setAttribute('aria-label','Tipo editorial de '+block.text.slice(0,70));
      const automaticOption=document.createElement('option');automaticOption.value='auto';
      automaticOption.textContent='Automático — '+EDITORIAL_ROLE_LABELS[block.role];select.appendChild(automaticOption);
      Object.keys(EDITORIAL_ROLE_LABELS).forEach(role=>{
        const option=document.createElement('option');option.value=role;option.textContent=EDITORIAL_ROLE_LABELS[role];select.appendChild(option);
      });
      select.value=block.roleSource==='manual'?block.role:'auto';
      label.appendChild(select);controls.appendChild(label);row.append(copy,controls);list.appendChild(row);
    });
  }
  function renderEditorialTextBlock(block,escape) {
    const text=escape(block.text);
    if(block.role==='heading')return '<h2 class="edition-heading editorial-heading">'+text+'</h2>';
    if(block.role==='caption')return '<p class="editorial-caption">'+text+'</p>';
    if(block.role==='running-header')return '<p class="editorial-running-header">'+text+'</p>';
    if(block.role==='folio')return '<p class="editorial-folio">'+text+'</p>';
    if(block.role==='scene-divider')return '<p class="editorial-scene-divider">⁂</p>';
    return '<p>'+text+'</p>';
  }
  function editorialStyleCss() {
    return '.editorial-heading{break-after:avoid-page;page-break-after:avoid}.editorial-caption{font-size:.88em;font-style:italic;text-align:center;text-indent:0;margin:.35em auto 1em;max-width:85%}.editorial-running-header{font-size:.72em;text-align:center;text-indent:0;margin:0 0 .65em;color:#555}.editorial-folio{font-size:.78em;text-align:center;text-indent:0;margin:1.4em 0 0;color:#555}.editorial-scene-divider{text-align:center;text-indent:0;letter-spacing:.18em;margin:1.4em 0}';
  }

  function isPrintedFolioTextBlock(block,page,index=0,total=1,blocks=[]){
    const text=String(block?.text||'').trim();
    if(block?.role==='folio')return true;
    const printedPage=String(page?.printedPage||'').trim();
    if(printedPage&&text===printedPage)return true;
    if(!/^\d{1,4}$/u.test(text))return false;
    if(isChapterOpeningNumber(block,index,blocks,page))return false;
    const layout=page?.ocrLayout||{},width=Number(layout.imageWidth)||0,height=Number(layout.imageHeight)||0,b=block?.bbox;
    if(b&&width&&height){
      const center=(b.x0+b.x1)/2;
      // Com geometria disponível, só descarta números que realmente estão no rodapé.
      return b.y0/height>=.72&&(b.x1-b.x0)/width<=.2&&Math.abs(center-width/2)<=width*.22;
    }
    // Sem coordenadas, mantém a heurística antiga para fólios de projetos legados.
    return index<=1||index>=total-3;
  }
  function isRunningHeaderTextBlock(block,index,blocks,page){
    if(block?.role==='running-header')return true;
    if(['heading','caption','scene-divider'].includes(block?.role))return false;
    const text=String(block?.text||'').trim();
    if(!text||text.length>18||!/[\p{Lu}]/u.test(text)||text!==text.toLocaleUpperCase('pt-BR'))return false;
    const previous=String(blocks[index-1]?.text||'').trim(),next=String(blocks[index+1]?.text||'').trim();
    if(/^\d{1,4}$/u.test(previous)||/^\d{1,4}$/u.test(next))return true;
    const b=block?.bbox,layout=page?.ocrLayout||{},width=Number(layout.imageWidth)||0,height=Number(layout.imageHeight)||0;
    if(b&&width&&height&&(b.y0/height<.09||b.y0/height>.9))return true;
    return false;
  }
  function isLikelyOcrNoiseFragment(value,commonShortWords){
    const raw=String(value||'').trim();
    if(!raw||raw.length>24||isOcrSceneDividerText(raw))return false;
    // Algarismos isolados de 1 a 99 podem ser números de abertura de capítulo; a geometria decide depois se são fólios.
    if(/^[1-9]\d?$/u.test(raw))return false;
    const tokens=raw.toLocaleLowerCase('pt-BR').match(/[\p{L}\p{N}]+/gu)||[];
    if(!tokens.length)return raw.length<=3;
    // These exact short groups were observed as isolated OCR artefacts in the uploaded edition.
    const knownOcrNoiseTokens=new Set(['us','nm','uo','ps','aa']);
    if(tokens.every(token=>knownOcrNoiseTokens.has(token)))return true;
    const dictionary=state.spellDictionary;
    const known=token=>commonShortWords.has(token)||!!(dictionary?.loaded&&dictionary.check(token));
    const allUnknown=tokens.every(token=>!known(token));
    if(!allUnknown)return false;
    const compact=raw.replace(/[^\p{L}\p{N}]/gu,'');
    const hasDigit=/\p{N}/u.test(raw);
    const mixedCase=/\p{Ll}\p{Lu}/u.test(raw);
    const isolatedTinyWord=tokens.length===1&&tokens[0].length<=2&&compact.length<=3;
    const tinyTokenCluster=tokens.length>=2&&tokens.length<=4&&tokens.every(token=>token.length<=3);
    const isolatedUnknownGlyph=tokens.length===1&&tokens[0].length===1&&compact.length===1;
    return hasDigit||mixedCase||isolatedTinyWord||tinyTokenCluster||isolatedUnknownGlyph;
  }
  function cleanOcrExportParagraphs(paragraphs){
    const source=(paragraphs||[]).map(value=>String(value||'').trim()).filter(Boolean);
    const output=[];
    const commonShortWords=new Set(['a','e','o','as','os','um','uma','de','do','da','dos','das','em','na','no','nas','nos','eu','me','te','se','ao','aos','ou','ah','oi','sim','não','que','é','há','lá','já','cá','tá','tô','né','só','vê','vi','vá','dá','pô','tu','ui','eh','ei','aí','foi','vai','vem','era','pra']);
    for(let i=0;i<source.length;i++){
      const text=source[i];
      if(isOcrSceneDividerText(text)){
        output.push('⁂');
        continue;
      }
      if(isLikelyOcrNoiseFragment(text,commonShortWords))continue;
      if(/^[\p{L}]$/u.test(text)&&!/[.!?…“”"'‘’]/u.test(text)){
        const letter=text.toLocaleLowerCase('pt-BR'),previous=output[output.length-1]||'',next=source[i+1]||'';
        if(previous&&previous.trim().slice(-1).toLocaleLowerCase('pt-BR')===letter)continue;
        if(next&&/^\p{Ll}/u.test(next)){
          if(letter==='a'&&previous&&!/[.!?…]["'”’)\]]*$/u.test(previous))continue;
          source[i+1]=text+' '+next;
          continue;
        }
        if(!next||i===source.length-1)continue;
      }
      if(text.length<=12&&!/[.!?…,:;“”"'‘’()]/u.test(text)){
        const tokens=text.match(/[\p{L}]+/gu)||[];
        if(tokens.length===2&&tokens[0].length<=2&&/^\p{Lu}\p{Ll}+$/u.test(tokens[1])){
          const first=tokens[0].toLocaleLowerCase('pt-BR'),dictionary=state.spellDictionary;
          const unknown=!commonShortWords.has(first)&&(!dictionary?.loaded||!dictionary.check(first));
          if(unknown)continue;
        }
      }
      if(output.length&&text.length>8&&/^\p{Ll}/u.test(text)){
        const previous=output[output.length-1];
        if(previous.length>12&&!/[.!?…]["'”’)\]]*$/u.test(previous)){
          output[output.length-1]=previous.trimEnd()+' '+text.trimStart();
          continue;
        }
      }
      output.push(text);
    }
    return output;
  }
  function geometryComparableParagraphText(text){
    return String(text||'').normalize('NFC').toLocaleLowerCase('pt-BR')
      .replace(/\u00ad/gu,'')
      .replace(/[^\p{L}\p{N}]+/gu,' ')
      .replace(/\s+/gu,' ').trim();
  }
  function matchExportParagraphGeometry(paragraphs,page){
    const layout=page?.ocrLayout||{},items=(layout.paragraphs||[])
      .filter(item=>validRegionBox(item?.bbox,layout.imageWidth||Infinity,layout.imageHeight||Infinity)&&String(item.text||'').trim());
    const used=new Set();
    return paragraphs.map(text=>{
      const key=comparableParagraphText(text);
      const normalized=geometryComparableParagraphText(text);
      const index=items.findIndex((item,i)=>!used.has(i)&&geometryComparableParagraphText(item.text)===normalized);
      if(index<0)return null;
      used.add(index);
      return items[index];
    });
  }
  function isInsignificantVisualFragment(page,region){
    // Preserva a classificação de fragmento descartado em reanálises subsequentes.
    if(!page||!region?.bbox||!['contrast-region','contrast-artifact'].includes(region.source))return false;
    if(region.classificationMode==='manual'&&region.reviewedAt&&region.kind==='graphic')return false;
    const layout=page.ocrLayout||{},width=Number(layout.imageWidth)||0,height=Number(layout.imageHeight)||0,b=region.bbox;
    if(!(width>0&&height>0))return false;
    const bw=Math.max(0,b.x1-b.x0),bh=Math.max(0,b.y1-b.y0),areaRatio=(bw*bh)/(width*height);
    const widthRatio=bw/width,heightRatio=bh/height;
    const tiny=areaRatio<.004&&widthRatio<.12&&heightRatio<.14;
    // Resíduos estreitos e de área muito pequena não devem virar ilustrações isoladas.
    // O limite de área evita descartar desenhos finos, mas visualmente relevantes.
    const lineLike=Math.min(widthRatio,heightRatio)<.022&&Math.max(widthRatio,heightRatio)>.14&&areaRatio<.01;
    const touchesPageEdge=b.x0<width*.012||b.y0<height*.012||b.x1>width*.988||b.y1>height*.988;
    const edgeCrop=touchesPageEdge&&areaRatio<.018;
    // Faixas longas junto à borda são resíduos de lombada/captura, não ilustrações.
    // A regra é proporcional ao tamanho da página e deixa intactas as decisões manuais.
    const minorRatio=Math.min(widthRatio,heightRatio),aspectRatio=Math.max(widthRatio,heightRatio)/Math.max(.0001,minorRatio);
    const edgeScanStrip=touchesPageEdge&&minorRatio<.08&&aspectRatio>=8;
    return tiny||lineLike||edgeCrop||edgeScanStrip;
  }
  function isVisualRegionDuplicatingText(page,region,textBlocks){
    if(region?.source==='ocr-header'||region?.source==='ocr-heading')return false;
    if(region?.classificationMode==='manual'&&region.reviewedAt&&region.kind==='graphic')return false;
    if(visualRegionOcrMatches(page,region).some(item=>String(item.text||'').trim().length>=3))return true;
    const regionText=comparableParagraphText(region?.text||'');
    return textBlocks.some(block=>{
      if(block.type!=='text')return false;
      const blockText=comparableParagraphText(block.text);
      if(regionText&&blockText&&(blockText===regionText||blockText.includes(regionText)))return true;
      return !!(block.bbox&&region.bbox&&boxOverlapRatio(region.bbox,block.bbox)>.55);
    });
  }
  function visualBoxesDuplicate(a,b){
    if(!a||!b)return false;
    const x0=Math.max(a.x0,b.x0),y0=Math.max(a.y0,b.y0),x1=Math.min(a.x1,b.x1),y1=Math.min(a.y1,b.y1);
    if(x1<=x0||y1<=y0)return false;
    const intersection=(x1-x0)*(y1-y0),areaA=(a.x1-a.x0)*(a.y1-a.y0),areaB=(b.x1-b.x0)*(b.y1-b.y0);
    return intersection/Math.max(1,areaA+areaB-intersection)>.68;
  }
  function pageExportBlocks(page,options={}){
    const paragraphs=pageExportParagraphs(page),layout=page?.ocrLayout||{};
    const matched=matchExportParagraphGeometry(paragraphs,page);
    const height=Number(layout.imageHeight)||Math.max(1,paragraphs.length);
    const widths=matched.filter(Boolean).map(item=>item.bbox.y1-item.bbox.y0).sort((a,b)=>a-b);
    const typicalHeight=widths.length?widths[Math.floor(widths.length/2)]:0;
    const blocks=paragraphs.map((text,index)=>{
      const source=matched[index],bbox=source?.bbox||null;
      return {
        type:'text',text:text,index:index,sourceId:source?.id||null,
        roleKey:editorialRoleKey(text,index,source?.id||null),
        bbox:bbox,y:bbox?bbox.y0:height*(index+.5)/Math.max(1,paragraphs.length),
        isLast:index===paragraphs.length-1
      };
    });
    blocks.forEach((block,index)=>{
      const info=editorialRoleInfo(block,page,typicalHeight,index,blocks);
      block.role=info.role;block.roleSource=info.source;block.roleReason=info.reason;
    });
    // Header/folio furniture and printed page numbers do not belong to the book body.
    const bodyBlocks=blocks.filter((block,index)=>{
      if(isRunningHeaderTextBlock(block,index,blocks,page))return false;
      if(block.role==='running-header')return false;
      return !(options.excludePrintedFolios&&isPrintedFolioTextBlock(block,page,index,blocks.length,blocks));
    });
    const regions=page.visualRegions||[],acceptedGraphics=[];
    regions.forEach(region=>{
      if(isPrintedFolioRegion(page,region)){
        region.source='ocr-folio';region.kind='ignore';region.classificationMode='automatic';
        region.reviewedAt=region.reviewedAt||Date.now();
        region.label='Numeração impressa removida automaticamente';
        return;
      }
      if(region.kind==='graphic'){
        const manual=region.classificationMode==='manual'&&region.reviewedAt;
        if(!manual&&(isInsignificantVisualFragment(page,region)||isVisualRegionDuplicatingText(page,region,bodyBlocks)))return;
        if(acceptedGraphics.some(existing=>visualBoxesDuplicate(existing.bbox,region.bbox)))return;
        acceptedGraphics.push(region);
        bodyBlocks.push({type:'graphic',region:region,bbox:region.bbox,y:region.bbox.y0});
      }else if(region.kind==='heading'&&region.text){
        bodyBlocks.push({type:'heading',text:region.text,region:region,bbox:region.bbox,y:region.bbox.y0});
      }
    });
    const suppressors=regions.filter(region=>visualRegionSuppressesText(region)&&['graphic','heading','ignore'].includes(region.kind));
    const filtered=bodyBlocks.filter(block=>{
      if(block.type!=='text')return true;
      return !suppressors.some(region=>{
        if(block.bbox&&boxOverlapRatio(block.bbox,region.bbox)>.45)return true;
        const blockText=comparableParagraphText(block.text),regionText=comparableParagraphText(region.text||'');
        if(blockText&&regionText&&blockText===regionText)return true;
        // Geometry can be unavailable on the transcript block when OCR paragraphs
        // were merged/split differently. Match the underlying OCR paragraph/line
        // inside the accepted header/title region so the logo is not leaked as body text.
        if(blockText&&visualRegionSuppressesText(region)){
          const ocrItems=[...(page.ocrLayout?.paragraphs||[]),...(page.ocrLayout?.lines||[])];
          return ocrItems.some(item=>item?.bbox
            &&boxOverlapRatio(item.bbox,region.bbox)>.72
            &&comparableParagraphText(item.text)===blockText);
        }
        return false;
      });
    });
    return orderEditorialBlocks(filtered,page);
  }

  function mergeEditorialPageBlocks(pages){
    const output=[];
    (pages||[]).forEach(page=>{
      const blocks=pageExportBlocks(page,{excludePrintedFolios:true});
      blocks.forEach(block=>{block.page=page;});
      if(output.length&&blocks.length){
        const previous=output[output.length-1],next=blocks[0];
        if(previous.type==='text'&&next.type==='text'&&previous.role==='body'&&next.role==='body'){
          const left=String(previous.text||'').trimEnd(),right=String(next.text||'').trimStart();
          const sentenceFinished=/[.!?…]["'”’)\]]*$/u.test(left);
          const beginsLower=/^\p{Ll}/u.test(right);
          if(!sentenceFinished&&beginsLower&&left&&right){
            previous.text=left+' '+right;
            blocks.shift();
          }
        }
      }
      output.push(...blocks);
    });
    return output;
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

  function editDistanceAtMostOne(a,b){
    a=String(a||'').toLocaleLowerCase('pt-BR');b=String(b||'').toLocaleLowerCase('pt-BR');
    if(Math.abs(a.length-b.length)>1)return false;
    let i=0,j=0,differences=0;
    while(i<a.length&&j<b.length){
      if(a[i]===b[j]){i++;j++;continue;}
      if(++differences>1)return false;
      if(a.length>b.length)i++;
      else if(b.length>a.length)j++;
      else{i++;j++;}
    }
    return differences+(i<a.length||j<b.length?1:0)<=1;
  }
  async function autoRepairLineEndHyphenation(text){
    const source=String(text||''),pattern=/([\p{L}]{2,})-[ \t]*(?:\r?\n[ \t]*|[ \t]+)([\p{L}]{2,})/gu;
    if(!pattern.test(source))return {text:source,repairs:[]};
    let dictionary;
    try{dictionary=await ensurePortugueseDictionary();}catch(_){return {text:source,repairs:[]};}
    const repairs=[];
    const repaired=source.replace(pattern,(match,left,right)=>{
      const normalizedRight=right.charAt(0).toLocaleLowerCase('pt-BR')+right.slice(1);
      const joined=left+normalizedRight,hyphenated=left+'-'+right;
      let candidate=joined;
      if(!dictionary.check(candidate)&&typeof dictionary.suggest==='function'){
        const suggestions=dictionary.suggest(candidate)||[];
        const safeSuggestion=suggestions.find(value=>editDistanceAtMostOne(candidate,value)&&dictionary.check(value));
        if(safeSuggestion)candidate=safeSuggestion;
      }
      if(dictionary.check(candidate)&&!dictionary.check(hyphenated)){
        repairs.push({type:'line-end-hyphenation',from:match,to:candidate});
        return candidate;
      }
      return match;
    });
    return {text:repaired,repairs};
  }
  async function autoRepairProjectText(project){
    let changed=0;
    for(const page of project?.pages||[]){
      if(!/([\p{L}]{2,})-[ \t]*(?:\r?\n[ \t]*|[ \t]+)[\p{L}]{2,}/u.test(String(page.text||'')))continue;
      const result=await autoRepairLineEndHyphenation(page.text);
      if(result.repairs.length){
        page.ocrRawText=page.ocrRawText||page.text;
        page.text=result.text;
        page.ocrTextRepairs=[...(page.ocrTextRepairs||[]),...result.repairs];
        const repairParagraph=value=>result.repairs.reduce((current,item)=>current.split(item.from).join(item.to),String(value||''));
        if(page.ocrLayout?.paragraphs)page.ocrLayout.paragraphs.forEach(item=>{item.text=repairParagraph(item.text);});
        if(page.ocrLayout?.lines)page.ocrLayout.lines.forEach(item=>{item.text=repairParagraph(item.text);});
        analyzePage(page);changed++;
      }
    }
    return changed;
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
    let variants=null;
    try { variants=await prepareImageForOcr(blob); } catch (_) { /* Usa a fotografia original se o pré-processamento falhar. */ }
    const primary=variants?.contrast||blob;
    let selectedInput=primary,selectedMode=variants?'contrast':'original';
    await worker.setParameters({tessedit_pageseg_mode:'4',preserve_interword_spaces:'1'});
    const first=await worker.recognize(primary,{}, {blocks:true});
    let chosen=first,passes=1,selectedSegmentation='4';
    let chosenConfidence=Number(first.data.confidence)||0;
    let chosenWords=words(first.data.text||'');
    // Uma confiança alta não significa que todas as linhas foram lidas. Compara
    // uma segunda imagem com compensação local de sombra e prioriza cobertura
    // adicional quando a confiança permanece próxima da leitura original.
    if(variants?.adaptive&&chosenConfidence<98){
      const adaptive=await worker.recognize(variants.adaptive,{}, {blocks:true});
      passes++;
      const confidence=Number(adaptive.data.confidence)||0,wordCount=words(adaptive.data.text||'');
      const coverageGain=wordCount>=chosenWords+8&&confidence>=chosenConfidence-4&&confidence>=82;
      const qualityGain=confidence>=chosenConfidence+1.5&&wordCount>=Math.ceil(chosenWords*.92);
      if(coverageGain||qualityGain){
        chosen=adaptive;chosenConfidence=confidence;chosenWords=wordCount;
        selectedInput=variants.adaptive;selectedMode='adaptive-local';
      }
    }
    // Só tenta outro modo de segmentação quando ainda há sinais de perda ou
    // incerteza. O ganho de palavras precisa ser relevante para não preferir ruído.
    if(chosenConfidence<92){
      await worker.setParameters({tessedit_pageseg_mode:'6',preserve_interword_spaces:'1'});
      const second=await worker.recognize(selectedInput,{}, {blocks:true});
      passes++;
      const confidence=Number(second.data.confidence)||0,wordCount=words(second.data.text||'');
      const coverageGain=wordCount>=chosenWords+12&&wordCount>=Math.ceil(chosenWords*1.12)&&confidence>=chosenConfidence-5&&confidence>=78;
      const qualityGain=confidence>=chosenConfidence+2&&wordCount>=Math.ceil(chosenWords*.92);
      if(coverageGain||qualityGain){chosen=second;chosenConfidence=confidence;chosenWords=wordCount;selectedSegmentation='6';}
    }
    await worker.setParameters({tessedit_pageseg_mode:'4',preserve_interword_spaces:'1'});
    return {data:chosen.data,passes,segmentation:selectedSegmentation,preprocessing:selectedMode,scale:variants?.scale||1};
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
        const rawOcrText=(result.data.text||'').trim(),repairedText=await autoRepairLineEndHyphenation(rawOcrText);
        page.text=repairedText.text;page.ocrTextRepairs=[...(page.ocrTextRepairs||[]),...repairedText.repairs];
        if(repairedText.repairs.length)page.ocrRawText=rawOcrText;
        page.status = page.text ? 'revisar' : 'vazio'; page.reviewed = false;
        page.ocrConfidence = result.data.confidence ?? null;
        page.ocrPasses = result.passes;
        page.ocrSegmentation = result.segmentation;
        page.ocrPreprocessing = result.preprocessing || 'original';
        page.ocrLowConfidenceWords = lowConfidenceWords(result.data);
        const dimensions=await createImageBitmap(page.imageBlob).then(bitmap=>{const d={width:bitmap.width,height:bitmap.height};bitmap.close();return d;}).catch(()=>({width:null,height:null}));
        page.ocrLayout=normalizeOcrLayout(result.data,dimensions.width,dimensions.height,result.scale||1);
        const hasReadableText=/[\p{L}\p{N}]{2,}/u.test(page.text);
        page.visualRecognition={version:2,kind:hasReadableText?'text-plus-original':'visual-only',method:'ocr-text-presence',originalImagePreserved:!!page.imageBlob,assessedAt:Date.now()};
        $('ocrProgressText').textContent='OCR concluído nesta página. Identificando elementos gráficos…';
        page.visualRegions=await detectPageVisualRegions(page);
        page.visualRegionAnalyzedAt=Date.now();
        autoClassifyVisualSuggestions(page);
        analyzePage(page);
        await saveProject();
        if (i===0) { state.selectedPageId=page.id; renderPageList(); renderEditor(); }
      }
      analyzeProjectPages(); $('ocrProgress').style.width='100%'; $('ocrProgressText').textContent=`Concluído: ${pending.length} página(s) reconhecida(s) e analisada(s).`;
      renderPageList(); renderEditor();
      const repairedCount=pending.reduce((sum,page)=>sum+(page.ocrTextRepairs||[]).length,0);
      showToast('OCR concluído e elementos classificados automaticamente.'+(repairedCount?' '+repairedCount+' hifenização(ões) recomposta(s).':''));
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
    // Remove rótulos de captura isolados em qualquer linha; não altera a transcrição salva.
    return String(text || '').replace(/(^|\n)[ \t]*Captura\s+\d+[ \t]*(?:\n|$)/giu, '$1');
  }
  function pageExportParagraphs(page) {
    const cleanText=stripLeadingCaptureMarker(page?.text);
    const fallback=pageAsParagraphs(cleanText);
    const layout=page?.ocrLayout;
    const detected=(layout?.paragraphs||[])
      .filter(item=>item?.bbox&&[item.bbox.x0,item.bbox.y0,item.bbox.x1,item.bbox.y1].every(Number.isFinite)
        &&item.bbox.x1>item.bbox.x0&&item.bbox.y1>item.bbox.y0)
      .map(item=>String(item.text||'').trim().replace(/\s*\n\s*/g,' '))
      .filter(text=>text&&!/^Captura\s+\d+$/iu.test(text));
    if(!detected.length)return cleanOcrExportParagraphs(fallback);
    const transcript=geometryComparableParagraphText(fallback.join(' '));
    const layoutText=geometryComparableParagraphText(detected.join(' '));
    return cleanOcrExportParagraphs(transcript&&transcript===layoutText?detected:fallback);
  }
  function buildBookHtml(project) {
    const pages=pageOrder(project),groups=[];
    let currentGroup=null;
    pages.forEach(page=>{
      const chapter=pageChapter(page);
      // A chapter can reappear later in a book. Only merge consecutive pages so
      // exports never move a later section back to an earlier position.
      if(!currentGroup||currentGroup.title!==chapter){
        currentGroup={title:chapter,pages:[]};
        groups.push(currentGroup);
      }
      currentGroup.pages.push(page);
    });
    return {pages,groups};
  }
  async function exportEpub() {
    const project=state.activeProject;
    if(!project||!project.pages||!project.pages.length)return showMessage('Livro sem páginas','Adicione páginas antes de exportar.');
    try{await ensureJSZip();}catch(error){return showMessage('Biblioteca EPUB indisponível',error.message||String(error));}
    const repairedPages=await autoRepairProjectText(project);
    if(repairedPages)await saveProject();
    const pages=pageOrder(project);
    const autoClassifiedPages=autoClassifyProjectVisuals(project);
    if(autoClassifiedPages)await saveProject();
    const graphicCount=pages.reduce((total,page)=>total+(page.visualRegions||[]).filter(region=>region.kind==='graphic').length,0);
    const reviewCount=pages.reduce((total,page)=>total+(page.visualRegions||[]).filter(visualRegionNeedsReview).length,0);
    const emptyCount=pages.filter(page=>!pageExportBlocks(page,{excludePrintedFolios:true}).length).length;
    if(reviewCount)return showMessage('Revisão visual pendente',reviewCount+' região(ões) ainda aguardam uma decisão. Abra cada recorte, confira a prévia e escolha imagem, título, texto ou ignorar antes de exportar.');
    if(emptyCount&&!confirm(emptyCount+' página(s) não têm texto nem elemento gráfico aprovado e ficarão fora do EPUB. Continuar?'))return;
    setBusy(true);
    try{
      const zip=new JSZip();zip.file('mimetype','application/epub+zip',{compression:'STORE'});
      zip.folder('META-INF').file('container.xml','<?xml version="1.0" encoding="UTF-8"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>');
      const oebps=zip.folder('OEBPS'),images=oebps.folder('images');
      const esc=escapeHtml,chapterLinks=[],manifest=['<item id="style" href="style.css" media-type="text/css"/>'],spine=[];
      let imageIndex=0;
      oebps.file('style.css','body{font-family:serif;line-height:1.55;margin:5%;color:#111;}h1{break-before:page;text-align:center;margin:0 0 1.5em;}h2.edition-heading{font-size:1.3em;text-align:center;line-height:1.25;margin:1.6em 0 1em;break-after:avoid;}p{margin:0 0 .8em;text-indent:1.2em;text-align:justify;orphans:3;widows:3;}.edition-graphic{margin:1.1em auto;text-align:center;break-inside:avoid;}.edition-graphic img{display:block;max-width:78%;max-height:45vh;width:auto;height:auto;object-fit:contain;margin:0 auto;}'+editorialStyleCss());
      const built=buildBookHtml(project);
      for(let g=0;g<built.groups.length;g++){
        const group=built.groups[g],filename='chapter-'+(g+1)+'.xhtml',id='chapter'+(g+1),contentParts=[];
        const blocks=mergeEditorialPageBlocks(group.pages);
        for(let b=0;b<blocks.length;b++){
          const block=blocks[b];
          if(block.type==='text'){
            contentParts.push(renderEditorialTextBlock(block,esc));
          }else if(block.type==='heading'){
            contentParts.push('<h2 class="edition-heading editorial-heading">'+esc(block.text)+'</h2>');
          }else if(block.type==='graphic'){
            const imageBlob=await cropVisualRegionBlob(block.page,block.region);
            const name='elemento-'+String(++imageIndex).padStart(4,'0')+'.png';
            const href='images/'+name,idImage='editionGraphic'+imageIndex;
            images.file(name,imageBlob);
            manifest.push('<item id="'+idImage+'" href="'+href+'" media-type="image/png"/>');
            const alt=esc(block.region.label||'Elemento gráfico da edição');
            contentParts.push('<figure class="edition-graphic"><img src="'+href+'" alt="'+alt+'"/></figure>');
          }
        }
        const chapterHeading=group.title?'<h1>'+esc(group.title)+'</h1>':'';
        const xhtml='<?xml version="1.0" encoding="UTF-8"?><html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" lang="pt-BR" xml:lang="pt-BR"><head><title>'+esc(group.title||project.title)+'</title><link rel="stylesheet" type="text/css" href="style.css"/></head><body>'+chapterHeading+contentParts.join('')+'</body></html>';
        oebps.file(filename,xhtml);
        manifest.push('<item id="'+id+'" href="'+filename+'" media-type="application/xhtml+xml"/>');
        spine.push('<itemref idref="'+id+'"/>');chapterLinks.push('<li><a href="'+filename+'">'+esc(group.title||'Conteúdo')+'</a></li>');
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
    const repairedPages=await autoRepairProjectText(project);if(repairedPages)await saveProject();
    const pages=pageOrder(project);const autoClassifiedPages=autoClassifyProjectVisuals(project);if(autoClassifiedPages)await saveProject();const reviewCount=pages.reduce((total,page)=>total+(page.visualRegions||[]).filter(visualRegionNeedsReview).length,0);
    const emptyCount=pages.filter(page=>!pageExportBlocks(page,{excludePrintedFolios:true}).length).length;
    if(reviewCount)return showMessage('Revisão visual pendente',reviewCount+' região(ões) ainda aguardam uma decisão. Confira os recortes e classifique cada região antes de preparar o PDF.');
    if(emptyCount&&!confirm(emptyCount+' página(s) não têm texto nem elemento gráfico aprovado e ficarão fora do PDF. Continuar?'))return;
    setBusy(true);
    try{
      const built=buildBookHtml(project),esc=escapeHtml,chapters=[];
      let graphicCount=0;
      for(let g=0;g<built.groups.length;g++){
        const group=built.groups[g],parts=[],blocks=mergeEditorialPageBlocks(group.pages);
        for(let b=0;b<blocks.length;b++){
          const block=blocks[b];
          if(block.type==='text')parts.push(renderEditorialTextBlock(block,esc));
          else if(block.type==='heading')parts.push('<h2 class="edition-heading editorial-heading">'+esc(block.text)+'</h2>');
          else if(block.type==='graphic'){
            const crop=await cropVisualRegionBlob(block.page,block.region),dataUrl=await blobToDataUrl(crop);
            parts.push('<figure class="edition-graphic"><img src="'+dataUrl+'" alt="'+esc(block.region.label||'Elemento gráfico da edição')+'"/></figure>');graphicCount++;
          }
        }
        const chapterHeading=group.title?'<h1>'+esc(group.title)+'</h1>':'';
        chapters.push('<section class="chapter">'+chapterHeading+parts.join('')+'</section>');
      }
      const html='<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>'+esc(project.title)+'</title><style>'+
        '@page{size:A5 portrait;margin:18mm 14mm 18mm}*{box-sizing:border-box}html,body{margin:0;padding:0}body{font-family:Georgia,"Times New Roman",serif;color:#111;font-size:12pt;line-height:1.55}'+
        '.book-cover{min-height:174mm;display:flex;flex-direction:column;justify-content:center;align-items:center;text-align:center;break-after:page;page-break-after:always;padding:0 4mm}.book-title{font-size:24pt;line-height:1.25;margin:0 0 12mm;font-weight:700}.book-author{font-size:12pt;margin:0;text-indent:0;text-align:center}'+
        '.chapter{break-before:auto;page-break-before:auto}.chapter+.chapter{break-before:page;page-break-before:always}.chapter h1{font-size:18pt;line-height:1.25;text-align:center;margin:0 0 10mm;break-after:avoid-page;page-break-after:avoid}'+
        'h2.edition-heading{font-size:15pt;text-align:center;line-height:1.25;margin:1.6em 0 1em;break-after:avoid}p{font-family:Georgia,"Times New Roman",serif;font-size:12pt;line-height:1.55;text-align:justify;text-indent:1.2cm;margin:0 0 .7em;orphans:3;widows:3;hyphens:auto}'+
        '.edition-graphic{margin:1.1em auto;text-align:center;break-inside:avoid;page-break-inside:avoid}.edition-graphic img{display:block;max-width:76%;max-height:85mm;width:auto;height:auto;object-fit:contain;margin:0 auto}'+
        editorialStyleCss()+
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
    $('editorialStructureList').addEventListener('change',async event=>{
      const select=event.target.closest('select[data-editorial-key]'),page=selectedPage();
      if(!select||!page)return;
      page.editorialRoles=page.editorialRoles||[];
      page.editorialRoles=page.editorialRoles.filter(item=>item.key!==select.dataset.editorialKey&&item.key!==select.dataset.editorialLegacyKey);
      if(select.value!=='auto')page.editorialRoles.push({key:select.dataset.editorialKey,role:select.value});
      await saveProject();renderEditorialStructure(page);
      showToast('Estrutura editorial salva. O texto original foi mantido.');
    });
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
    bindEvents();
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

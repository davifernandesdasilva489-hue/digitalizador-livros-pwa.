(() => {
  'use strict';

  const DB_NAME = 'digitalizador-livros-local';
  const DB_VERSION = 5;
  const STORE = 'projects';
  const RESOURCE_STORE = 'resources';
  const VERO_COMMIT = '5cf23af85b47be6e398add826da1a02175be4238';
  const VERO_BASE = 'https://cdn.jsdelivr.net/gh/LibreOffice/dictionaries@' + VERO_COMMIT + '/pt_BR';
  const $ = id => document.getElementById(id);
  const state = { db: null, projects: [], activeProject: null, selectedPageId: null, pendingPdf: null, pdfLibPromise: null, installPrompt: null, worker: null, busy: false, updateNoticeShown: false, libPromises: new Map(), thumbUrls: new Map(), spellDictionary: null, spellDictionaryPromise: null, spellIssues: [] };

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
    if (page.imageBlob) { if (img.dataset.objectUrl) URL.revokeObjectURL(img.dataset.objectUrl); const url = URL.createObjectURL(page.imageBlob); img.dataset.objectUrl = url; img.onload=()=>renderPageLayout(page); img.src = url; img.classList.add('visible'); $('imagePlaceholder').classList.add('hidden'); }
    else { img.classList.remove('visible'); $('imagePlaceholder').classList.remove('hidden'); }
    renderPageLayout(page);
    const visualPanel=$('visualPreservationPanel');
    visualPanel.classList.toggle('hidden',!page.imageBlob);
    const visualStatus=$('visualPreservationStatus');
    visualStatus.textContent=page.visualAnalysis
      ?'A imagem original está preservada. As regiões candidatas são recortes sugeridos pelo contraste e precisam ser revisadas antes da exportação.'
      :'A imagem original está preservada. Execute a análise de elementos gráficos para localizar possíveis ilustrações, logotipos, vinhetas e ornamentos.';
    renderVisualRegionPanel(page).catch(error=>console.warn('Não foi possível mostrar os recortes visuais:',error));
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
    ['runOcrButton','sortPagesButton','analyseVisualsButton','detectVisualRegionsButton','exportEpubButton','exportPdfButton','newProjectButton'].forEach(id=>{const el=$(id);if(el)el.disabled=value;});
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
    (data.blocks||[]).forEach((block,bi)=>{if(valid(block.bbox))blocks.push({id:`b${bi}`,bbox:block.bbox,text:String(block.text||'').slice(0,500)});
      (block.paragraphs||[]).forEach((p,pi)=>{if(valid(p.bbox))paragraphs.push({id:`b${bi}p${pi}`,bbox:p.bbox,text:String(p.text||'')});
        (p.lines||[]).forEach((line,li)=>{if(valid(line.bbox))lines.push({id:`b${bi}p${pi}l${li}`,bbox:line.bbox,text:String(line.text||'').slice(0,300),confidence:Number.isFinite(line.confidence)?line.confidence:null});});});});
    return {source:'tesseract-blocks',imageWidth:Number(imageWidth)||null,imageHeight:Number(imageHeight)||null,blocks,paragraphs,lines,analyzedAt:Date.now()};
  }
  async function detectEditorialVisualRegions(page) {
    if(!page?.imageBlob)throw new Error('A imagem original desta página não está disponível.');
    const bitmap=await createImageBitmap(page.imageBlob);
    try{
      const originalWidth=bitmap.width,originalHeight=bitmap.height;
      const scale=Math.min(1,1000/Math.max(originalWidth,originalHeight));
      const width=Math.max(1,Math.round(originalWidth*scale)),height=Math.max(1,Math.round(originalHeight*scale));
      const canvas=document.createElement('canvas');canvas.width=width;canvas.height=height;
      const context=canvas.getContext('2d',{willReadFrequently:true});
      context.drawImage(bitmap,0,0,width,height);
      const pixels=context.getImageData(0,0,width,height).data;
      const stride=width+1,total=(width+1)*(height+1);
      const gray=new Uint8Array(width*height),integral=new Float64Array(total);
      for(let y=0;y<height;y++){
        let rowSum=0;
        for(let x=0;x<width;x++){
          const p=(y*width+x)*4,g=Math.round((pixels[p]*299+pixels[p+1]*587+pixels[p+2]*114)/1000);
          gray[y*width+x]=g;rowSum+=g;
          integral[(y+1)*stride+x+1]=integral[y*stride+x+1]+rowSum;
        }
      }
      const textLines=(page.ocrLayout?.lines||[]).filter(line=>Number.isFinite(line.confidence)&&line.confidence>=68);
      const textMasks=textLines.map(line=>{
        const b=line.bbox,sx=width/originalWidth,sy=height/originalHeight;
        const lineHeight=Math.max(4,(b.y1-b.y0)*sy);
        return {
          x0:Math.max(0,Math.floor(b.x0*sx-lineHeight*.55)),
          y0:Math.max(0,Math.floor(b.y0*sy-lineHeight*.25)),
          x1:Math.min(width,Math.ceil(b.x1*sx+lineHeight*.55)),
          y1:Math.min(height,Math.ceil(b.y1*sy+lineHeight*.25))
        };
      });
      const mask=new Uint8Array(width*height),radius=Math.max(5,Math.round(Math.min(width,height)*.012)),threshold=29;
      for(let y=0;y<height;y++)for(let x=0;x<width;x++){
        const index=y*width+x;
        let excluded=false;
        for(const b of textMasks)if(x>=b.x0&&x<=b.x1&&y>=b.y0&&y<=b.y1){excluded=true;break;}
        if(excluded)continue;
        const x0=Math.max(0,x-radius),x1=Math.min(width,x+radius+1),y0=Math.max(0,y-radius),y1=Math.min(height,y+radius+1);
        const sum=integral[y1*stride+x1]-integral[y0*stride+x1]-integral[y1*stride+x0]+integral[y0*stride+x0];
        const mean=sum/((x1-x0)*(y1-y0));
        if(Math.abs(gray[index]-mean)>=threshold)mask[index]=1;
      }
      const dilated=new Uint8Array(mask.length);
      for(let y=1;y<height-1;y++)for(let x=1;x<width-1;x++){
        const i=y*width+x;
        if(mask[i]||mask[i-1]||mask[i+1]||mask[i-width]||mask[i+width]||mask[i-width-1]||mask[i-width+1]||mask[i+width-1]||mask[i+width+1])dilated[i]=1;
      }
      const visited=new Uint8Array(dilated.length),queue=new Int32Array(dilated.length);
      const components=[],minPixels=Math.max(24,Math.round(width*height*.000025));
      for(let start=0;start<dilated.length;start++){
        if(!dilated[start]||visited[start])continue;
        let head=0,tail=0,minX=width,minY=height,maxX=0,maxY=0,area=0;
        queue[tail++]=start;visited[start]=1;
        while(head<tail){
          const index=queue[head++],x=index%width,y=Math.floor(index/width);
          minX=Math.min(minX,x);minY=Math.min(minY,y);maxX=Math.max(maxX,x);maxY=Math.max(maxY,y);area++;
          for(let dy=-1;dy<=1;dy++)for(let dx=-1;dx<=1;dx++){
            if(!dx&&!dy)continue;const nx=x+dx,ny=y+dy;
            if(nx<0||ny<0||nx>=width||ny>=height)continue;
            const ni=ny*width+nx;if(dilated[ni]&&!visited[ni]){visited[ni]=1;queue[tail++]=ni;}
          }
        }
        const boxWidth=maxX-minX+1,boxHeight=maxY-minY+1,boxArea=boxWidth*boxHeight;
        if(area>=minPixels&&boxWidth>=Math.max(10,width*.012)&&boxHeight>=Math.max(10,height*.012)&&boxArea>=width*height*.00045){
          components.push({x0:minX,y0:minY,x1:maxX+1,y1:maxY+1,area});
        }
      }
      const boxes=components.sort((a,b)=>(b.x1-b.x0)*(b.y1-b.y0)-(a.x1-a.x0)*(a.y1-a.y0)).slice(0,30);
      const candidates=boxes.filter(b=>{
        const bw=b.x1-b.x0,bh=b.y1-b.y0;
        if(b.x0<width*.012||b.y0<height*.008||b.x1>width*.988||b.y1>height*.992)return false;
        const overlap=textMasks.reduce((sum,t)=>{
          const ix=Math.max(0,Math.min(b.x1,t.x1)-Math.max(b.x0,t.x0));
          const iy=Math.max(0,Math.min(b.y1,t.y1)-Math.max(b.y0,t.y0));
          return sum+ix*iy;
        },0);
        return overlap/(bw*bh)<.22;
      }).slice(0,12);
      const regions=candidates.map((b,index)=>{
        const padX=Math.max(5,(b.x1-b.x0)*.07),padY=Math.max(5,(b.y1-b.y0)*.07);
        const x0=Math.max(0,(b.x0-padX)/scale),y0=Math.max(0,(b.y0-padY)/scale);
        const x1=Math.min(originalWidth,(b.x1+padX)/scale),y1=Math.min(originalHeight,(b.y1+padY)/scale);
        const aspect=(x1-x0)/(y1-y0),normalizedY=y0/originalHeight;
        let suggestedType='ilustração';
        if(normalizedY<.3&&aspect>.75)suggestedType='logotipo ou título gráfico';
        else if((x1-x0)*(y1-y0)<originalWidth*originalHeight*.025)suggestedType='vinheta ou ornamento';
        return {id:'visual-'+Date.now()+'-'+index,bbox:{x0,y0,x1,y1},type:suggestedType,include:true,reviewed:false,method:'contraste-adaptativo-fora-do-texto'};
      });
      return {regions,imageWidth:originalWidth,imageHeight:originalHeight,detectedAt:Date.now(),method:'adaptive-contrast-v1',candidateCount:regions.length};
    }finally{bitmap.close();}
  }
  async function detectSelectedVisualRegions() {
    const page=selectedPage();if(!page?.imageBlob)return showToast('Selecione uma página com imagem.');
    const button=$('detectVisualRegionsButton');button.disabled=true;button.textContent='Analisando…';
    try{
      const result=await detectEditorialVisualRegions(page);
      page.visualRegions=result.regions;page.visualAnalysis={method:result.method,detectedAt:result.detectedAt,candidateCount:result.candidateCount};
      await saveProject();renderPageLayout(page);await renderVisualRegionPanel(page);
      showToast(result.regions.length+' região(ões) visual(is) sugerida(s). Revise os recortes.');
    }catch(error){showMessage('Falha na análise visual',error.message||String(error));}
    finally{button.disabled=false;button.textContent='Analisar esta página';}
  }
  async function analyzeAllVisualPages() {
    const project=state.activeProject;if(!project)return;
    const pages=pageOrder(project).filter(page=>page.imageBlob);
    if(!pages.length)return showMessage('Nenhuma imagem disponível','Importe fotografias ou páginas de PDF antes de analisar os elementos gráficos.');
    setBusy(true);$('visualProgressWrap').classList.remove('hidden');
    try{
      for(let i=0;i<pages.length;i++){
        $('visualProgress').style.width=String(Math.round(i/pages.length*100))+'%';
        $('visualProgressText').textContent='Analisando elementos gráficos '+(i+1)+' de '+pages.length+'…';
        const result=await detectEditorialVisualRegions(pages[i]);
        pages[i].visualRegions=result.regions;pages[i].visualAnalysis={method:result.method,detectedAt:result.detectedAt,candidateCount:result.candidateCount};
        await saveProject();
        if(pages[i].id===state.selectedPageId)await renderVisualRegionPanel(pages[i]);
      }
      $('visualProgress').style.width='100%';$('visualProgressText').textContent='Concluído: '+pages.length+' página(s) analisada(s).';
      showToast('Sugestões de elementos gráficos geradas. Revise as regiões antes de exportar.');
    }catch(error){showMessage('Falha na análise visual',error.message||String(error));}
    finally{setBusy(false);}
  }
  async function renderVisualRegionPanel(page) {
    const panel=$('visualRegionPanel'),list=$('visualRegionList'),summary=$('visualRegionSummary');
    panel.classList.toggle('hidden',!page?.imageBlob);list.replaceChildren();
    if(!page?.imageBlob)return;
    const regions=page.visualRegions||[];
    if(!page.visualAnalysis){
      summary.textContent='A análise visual ainda não foi executada nesta página. Ela procura áreas de contraste que não correspondem às linhas de texto reconhecidas.';
      return;
    }
    const included=regions.filter(region=>region.include!==false).length;
    summary.textContent=regions.length
      ?regions.length+' região(ões) candidata(s) detectada(s); '+included+' marcada(s) para entrar no EPUB/PDF. Confira cada recorte.'
      :'Nenhuma região visual candidata foi encontrada. Isso não significa que a página não tenha elementos gráficos; você pode revisar a imagem original.';
    if(!regions.length)return;
    const bitmap=await createImageBitmap(page.imageBlob).catch(()=>null);
    for(const region of regions){
      const row=document.createElement('div');row.className='visual-region-row';
      const canvas=document.createElement('canvas');canvas.width=120;canvas.height=88;canvas.className='visual-region-thumb';
      if(bitmap){
        const b=region.bbox,ctx=canvas.getContext('2d');
        ctx.fillStyle='#20283a';ctx.fillRect(0,0,canvas.width,canvas.height);
        ctx.drawImage(bitmap,b.x0,b.y0,b.x1-b.x0,b.y1-b.y0,0,0,canvas.width,canvas.height);
      }
      const details=document.createElement('div');details.className='visual-region-details';
      const top=document.createElement('div');top.className='visual-region-top';
      const title=document.createElement('strong');title.textContent=region.type||'Elemento visual';
      const stateLabel=document.createElement('small');stateLabel.textContent=region.reviewed?'Conferido':'Sugestão automática';
      top.append(title,stateLabel);
      const coords=document.createElement('small');coords.textContent='Região '+Math.round(region.bbox.x0)+', '+Math.round(region.bbox.y0)+' · '+Math.round(region.bbox.x1-region.bbox.x0)+' × '+Math.round(region.bbox.y1-region.bbox.y0)+' px';
      const controls=document.createElement('div');controls.className='visual-region-controls';
      const keepLabel=document.createElement('label');keepLabel.className='visual-region-keep';
      const keep=document.createElement('input');keep.type='checkbox';keep.checked=region.include!==false;
      keep.addEventListener('change',async()=>{region.include=keep.checked;region.reviewed=true;await saveProject();renderVisualRegionPanel(page);});
      keepLabel.append(keep,document.createTextNode('Incluir no livro'));
      const select=document.createElement('select');
      ['ilustração','logotipo ou título gráfico','vinheta ou ornamento','outro elemento visual'].forEach(value=>{const option=document.createElement('option');option.value=value;option.textContent=value;select.appendChild(option);});
      if(![...select.options].some(option=>option.value===region.type)){const option=document.createElement('option');option.value=region.type;option.textContent=region.type;select.insertBefore(option,select.firstChild);}
      select.value=region.type||'outro elemento visual';
      select.addEventListener('change',async()=>{region.type=select.value;region.reviewed=true;await saveProject();renderVisualRegionPanel(page);});
      controls.append(keepLabel,select);
      details.append(top,coords,controls);row.append(canvas,details);list.appendChild(row);
    }
    if(bitmap)bitmap.close();
  }
  function renderPageLayout(page) {
    const panel=$('pageLayoutPanel'),stage=$('pageImageStage'),overlay=$('pageLayoutOverlay'),layout=page?.ocrLayout;
    const ok=!!(layout?.imageWidth&&layout?.imageHeight);panel.classList.toggle('hidden',!ok);overlay.replaceChildren();if(!ok)return;
    const layer=$('layoutLayerSelect').value||'blocks',items=layer==='visual'?(page.visualRegions||[]):(layout[layer]||[]),colors={blocks:'#62d9d0',paragraphs:'#9ea7ff',lines:'#f3c66e',visual:'#f39a55'},ns='http://www.w3.org/2000/svg';
    items.forEach((item,i)=>{const r=document.createElementNS(ns,'rect'),b=item.bbox;r.setAttribute('x',b.x0);r.setAttribute('y',b.y0);r.setAttribute('width',b.x1-b.x0);r.setAttribute('height',b.y1-b.y0);r.setAttribute('fill',colors[layer]);r.setAttribute('fill-opacity','.08');r.setAttribute('stroke',colors[layer]);r.setAttribute('stroke-width','3');r.setAttribute('vector-effect','non-scaling-stroke');r.dataset.layoutIndex=String(i+1);overlay.appendChild(r);});
    $('layoutSummary').textContent=layer==='visual'?`${items.length} região(ões) candidata(s) de elementos gráficos. Revise os recortes abaixo antes de exportar.`:`${layout.blocks.length} região(ões), ${layout.paragraphs.length} parágrafo(s) e ${layout.lines.length} linha(s) retornados pelo OCR.`;
    const img=$('pagePreview');if(img.complete&&img.naturalWidth){const scale=Math.min(1,360/img.naturalHeight);stage.style.width=`${Math.round(img.naturalWidth*scale)}px`;stage.style.height=`${Math.round(img.naturalHeight*scale)}px`;overlay.setAttribute('viewBox',`0 0 ${layout.imageWidth} ${layout.imageHeight}`);overlay.setAttribute('preserveAspectRatio','none');}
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
        page.visualRecognition={version:1,kind:hasReadableText?'text-plus-original':'visual-only',method:'ocr-text-presence',originalImagePreserved:!!page.imageBlob,assessedAt:Date.now()};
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
    const bookProject = state.activeProject;
    if (!bookProject?.pages?.length) return showMessage('Livro sem páginas','Adicione e transcreva pelo menos uma página antes de exportar.');
    try { await ensureJSZip(); } catch (error) { return showMessage('Biblioteca EPUB indisponível',error.message||String(error)); }
    const empty=bookProject.pages.filter(p=>!p.text.trim()).length;
    if (empty && !confirm(`${empty} página(s) ainda não têm texto. O EPUB será gerado sem o conteúdo dessas páginas. Continuar?`)) return;
    setBusy(true);
    try {
      const zip=new JSZip(); zip.file('mimetype','application/epub+zip',{compression:'STORE'});
      zip.folder('META-INF').file('container.xml','<?xml version="1.0" encoding="UTF-8"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>');
      const {groups}=buildBookHtml(bookProject); const oebps=zip.folder('OEBPS');
      const esc=escapeHtml; const chapterLinks=[]; const manifest=[]; const spine=[];
      oebps.file('style.css','body{font-family:serif;line-height:1.55;margin:5%;}h1{break-before:page;}p{margin:0 0 .8em;text-indent:1.2em;text-align:justify;}');
      manifest.push('<item id="style" href="style.css" media-type="text/css"/>');
      for(let i=0;i<groups.length;i++){
        const group=groups[i], filename=`chapter-${i+1}.xhtml`,id=`chapter${i+1}`;
        // As fotos são fontes da transcrição, não elementos editoriais do livro:
        // não inserir rótulos "Captura", fólios automáticos nem quebras entre fotos.
        const content=group.pages.flatMap(page=>pageExportParagraphs(page)).map(p=>`<p>${esc(p)}</p>`).join('');
        const xhtml=`<?xml version="1.0" encoding="UTF-8"?><html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" lang="pt-BR" xml:lang="pt-BR"><head><title>${esc(group.title)}</title><link rel="stylesheet" type="text/css" href="style.css"/></head><body><h1>${esc(group.title)}</h1>${content}</body></html>`;
        oebps.file(filename,xhtml);manifest.push(`<item id="${id}" href="${filename}" media-type="application/xhtml+xml"/>`);spine.push(`<itemref idref="${id}"/>`);chapterLinks.push(`<li><a href="${filename}">${esc(group.title)}</a></li>`);
      }
      oebps.file('nav.xhtml',`<?xml version="1.0" encoding="UTF-8"?><html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" lang="pt-BR" xml:lang="pt-BR"><head><title>Navegação</title></head><body><nav epub:type="toc" id="toc"><h1>Sumário</h1><ol>${chapterLinks.join('')}</ol></nav></body></html>`);
      manifest.push('<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>');
      const identifier=`urn:uuid:${bookProject.id}`; const opf=`<?xml version="1.0" encoding="UTF-8"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="book-id"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="book-id">${esc(identifier)}</dc:identifier><dc:title>${esc(bookProject.title)}</dc:title><dc:language>pt-BR</dc:language>${bookProject.author?`<dc:creator>${esc(bookProject.author)}</dc:creator>`:''}<meta property="dcterms:modified">${new Date().toISOString().replace(/\.\d{3}Z$/,'Z')}</meta></metadata><manifest>${manifest.join('')}</manifest><spine>${spine.join('')}</spine></package>`;
      oebps.file('content.opf',opf);
      const blob=await zip.generateAsync({type:'blob',mimeType:'application/epub+zip',compression:'DEFLATE',compressionOptions:{level:6}});
      downloadBlob(blob,`${slug(bookProject.title)}.epub`); showToast('EPUB gerado. Confira o arquivo em um leitor de EPUB.');
    } catch(error){showMessage('Falha ao gerar EPUB',error.message||String(error));} finally{setBusy(false);}
  }
  async function exportHybridEpub() {
    const project=state.activeProject;
    if(!project?.pages?.length)return showMessage('Livro sem páginas','Adicione páginas antes de exportar.');
    try{await ensureJSZip();}catch(error){return showMessage('Biblioteca EPUB indisponível',error.message||String(error));}
    const pages=pageOrder(project),scanned=pages.filter(page=>page.imageBlob);
    if(!scanned.length)return showMessage('Imagens originais ausentes','Este projeto não contém fotografias originais para preservar.');
    if(!confirm('O EPUB híbrido vai incluir '+scanned.length+' imagem(ns) original(is), preservando ilustrações, logotipos, vinhetas, ornamentos e a composição das páginas. O arquivo ficará maior. Continuar?'))return;
    setBusy(true);
    try{
      const zip=new JSZip();zip.file('mimetype','application/epub+zip',{compression:'STORE'});
      zip.folder('META-INF').file('container.xml','<?xml version="1.0" encoding="UTF-8"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>');
      const oebps=zip.folder('OEBPS'),images=oebps.folder('images'),esc=escapeHtml;
      const manifest=['<item id="style" href="style.css" media-type="text/css"/>'],spine=[],chapterLinks=[];
      const assetByPage=new Map(),pageHtmlById=new Map();
      let assetIndex=0;
      for(let i=0;i<pages.length;i++){
        const page=pages[i];if(!page.imageBlob)continue;
        let blob=page.imageBlob;
        let mime=(blob.type||'').toLowerCase();
        if(!['image/jpeg','image/png'].includes(mime)){
          const bitmap=await createImageBitmap(blob);
          const canvas=document.createElement('canvas');canvas.width=bitmap.width;canvas.height=bitmap.height;
          canvas.getContext('2d').drawImage(bitmap,0,0);bitmap.close();
          blob=await new Promise((resolve,reject)=>canvas.toBlob(value=>value?resolve(value):reject(new Error('Não foi possível preparar uma imagem original para o EPUB.')),'image/png'));
          canvas.width=1;canvas.height=1;mime='image/png';
        }
        const ext=mime==='image/png'?'png':'jpg';
        const href='images/pagina-original-'+String(i+1).padStart(3,'0')+'.'+ext;
        const dataUrl=await blobToDataUrl(blob);
        images.file(href.split('/').pop(),dataUrl.slice(dataUrl.indexOf(',')+1),{base64:true});
        const id='originalPage'+(++assetIndex);
        manifest.push('<item id="'+id+'" href="'+href+'" media-type="'+mime+'"/>');
        const viewerHref='pagina-original-'+String(i+1).padStart(3,'0')+'.xhtml';
        const viewerId='originalPageViewer'+assetIndex;
        const pageNumber=page.printedPage||String(i+1);
        const viewerXhtml='<?xml version="1.0" encoding="UTF-8"?><html xmlns="http://www.w3.org/1999/xhtml" lang="pt-BR" xml:lang="pt-BR"><head><title>Página original '+escapeHtml(pageNumber)+'</title><link rel="stylesheet" type="text/css" href="style.css"/></head><body><figure class="visual-page"><img src="'+href+'" alt="Digitalização original da página '+escapeHtml(pageNumber)+', preservada integralmente."/><figcaption>Página original da edição.</figcaption></figure></body></html>';
        oebps.file(viewerHref,viewerXhtml);
        manifest.push('<item id="'+viewerId+'" href="'+viewerHref+'" media-type="application/xhtml+xml"/>');
        // XHTML aberto por link interno precisa constar na spine; linear=no mantém fora da leitura sequencial.
        spine.push('<itemref idref="'+viewerId+'" linear="no"/>');
        assetByPage.set(page.id,{href,viewerHref,viewerId,id,index:i+1});
      }
      oebps.file('style.css','body{font-family:serif;line-height:1.55;margin:5%;}h1{break-before:page;}p{margin:0 0 .8em;text-indent:1.2em;text-align:justify;}.source-page-link{text-indent:0;text-align:right;font-size:.82em;margin:.8em 0 1.2em;}.visual-page{margin:1em 0;text-align:center;break-inside:avoid;}.visual-page img{display:block;max-width:100%;max-height:92vh;height:auto;margin:0 auto;}.visual-page figcaption{font-size:.8em;text-align:center;margin:.5em 0;}');
      for(let i=0;i<pages.length;i++){
        const page=pages[i],asset=assetByPage.get(page.id),paragraphs=pageExportParagraphs(page);
        const textHtml=paragraphs.map(p=>'<p>'+esc(p)+'</p>').join('');
        let pageHtml=textHtml;
        if(asset){
          const number=page.printedPage||String(i+1);
          const alt='Digitalização original da página '+number+'. A imagem preserva os elementos gráficos e a diagramação da edição.';
          if(!paragraphs.length){
            pageHtml='<figure class="visual-page"><img src="'+asset.href+'" alt="'+esc(alt)+'"/><figcaption>Página original preservada integralmente. Não houve texto legível reconhecido pelo OCR.</figcaption></figure><p class="source-page-link"><a href="'+asset.viewerHref+'">Abrir página original em tamanho integral</a></p>';
          }else{
            pageHtml+='<p class="source-page-link"><a href="'+asset.viewerHref+'">Abrir imagem original da página '+esc(number)+'</a></p>';
          }
        }
        if(!pageHtml)pageHtml='<p>Não foi possível reconhecer texto nem localizar uma imagem original nesta página.</p>';
        pageHtmlById.set(page.id,'<section class="source-page" id="source-'+(i+1)+'">'+pageHtml+'</section>');
      }
      const groups=buildBookHtml(project).groups;
      for(let i=0;i<groups.length;i++){
        const group=groups[i],filename='chapter-'+(i+1)+'.xhtml',id='chapter'+(i+1);
        const contentHtml=group.pages.map(page=>pageHtmlById.get(page.id)||'').join('');
        const xhtml='<?xml version="1.0" encoding="UTF-8"?><html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" lang="pt-BR" xml:lang="pt-BR"><head><title>'+esc(group.title)+'</title><link rel="stylesheet" type="text/css" href="style.css"/></head><body><h1>'+esc(group.title)+'</h1>'+contentHtml+'</body></html>';
        oebps.file(filename,xhtml);manifest.push('<item id="'+id+'" href="'+filename+'" media-type="application/xhtml+xml"/>');spine.push('<itemref idref="'+id+'"/>');chapterLinks.push('<li><a href="'+filename+'">'+esc(group.title)+'</a></li>');
      }
      oebps.file('nav.xhtml','<?xml version="1.0" encoding="UTF-8"?><html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" lang="pt-BR" xml:lang="pt-BR"><head><title>Navegação</title></head><body><nav epub:type="toc" id="toc"><h1>Sumário</h1><ol>'+chapterLinks.join('')+'</ol></nav></body></html>');
      manifest.push('<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>');
      const identifier='urn:uuid:'+project.id;
      const opf='<?xml version="1.0" encoding="UTF-8"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="book-id"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="book-id">'+esc(identifier)+'</dc:identifier><dc:title>'+esc(project.title)+'</dc:title><dc:language>pt-BR</dc:language>'+(project.author?'<dc:creator>'+esc(project.author)+'</dc:creator>':'')+'<meta property="dcterms:modified">'+new Date().toISOString().replace(/\.\d{3}Z$/,'Z')+'</meta></metadata><manifest>'+manifest.join('')+'</manifest><spine>'+spine.join('')+'</spine></package>';
      oebps.file('content.opf',opf);
      const output=await zip.generateAsync({type:'blob',mimeType:'application/epub+zip',compression:'DEFLATE',compressionOptions:{level:6}});
      downloadBlob(output,slug(project.title)+'-hibrido.epub');showToast('EPUB híbrido gerado com transcrições e páginas originais preservadas.');
    }catch(error){showMessage('Falha ao gerar EPUB híbrido',error.message||String(error));}
    finally{setBusy(false);}
  }

  async function exportFacsimilePdf() {
    const project=state.activeProject;
    if(!project?.pages?.length)return showMessage('Livro sem páginas','Adicione páginas antes de preparar o PDF.');
    const pages=pageOrder(project).filter(page=>page.imageBlob);
    if(!pages.length)return showMessage('Imagens originais ausentes','Este projeto não contém fotografias para reproduzir.');
    if(!confirm('O PDF fac-símile vai reproduzir '+pages.length+' página(s) como foram fotografadas, preservando desenhos, logotipos, vinhetas, ornamentos e diagramação. Páginas sem imagem serão ignoradas. Continuar?'))return;
    setBusy(true);
    try{
      const items=[];
      for(let i=0;i<pages.length;i++){
        const page=pages[i],dataUrl=await blobToDataUrl(page.imageBlob);
        const number=page.printedPage||String(i+1);
        items.push('<section class="scan-page" aria-label="Página original '+escapeHtml(number)+'"><img src="'+dataUrl+'" alt="Digitalização original da página '+escapeHtml(number)+'. '+escapeHtml(String(page.text||'').slice(0,400))+'"/></section>');
      }
      const html='<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>'+escapeHtml(project.title)+' — fac-símile</title><style>'+
        '@page{size:A5 portrait;margin:0}*{box-sizing:border-box}html,body{margin:0;padding:0;background:#fff}'+
        '.scan-page{width:148mm;height:210mm;margin:0;padding:4mm;display:flex;align-items:center;justify-content:center;overflow:hidden;break-after:page;page-break-after:always;background:#fff}'+
        '.scan-page:last-child{break-after:auto;page-break-after:auto}.scan-page img{display:block;max-width:100%;max-height:100%;width:auto;height:auto;object-fit:contain;object-position:center}'+
        '@media screen{body{background:#e8e8e8}.scan-page{margin:10px auto;box-shadow:0 2px 9px rgba(0,0,0,.18)}}'+
        '</style></head><body>'+items.join('')+'<script>window.addEventListener("load",async()=>{await Promise.all([...document.images].map(img=>img.decode().catch(()=>{})));setTimeout(()=>window.print(),500);});</script></body></html>';
      const printWindow=window.open('','_blank');
      if(!printWindow)return showMessage('Pop-up bloqueado','Permita a abertura da janela de impressão para salvar o PDF fac-símile.');
      printWindow.document.open();printWindow.document.write(html);printWindow.document.close();
    }catch(error){showMessage('Falha ao preparar PDF fac-símile',error.message||String(error));}
    finally{setBusy(false);}
  }

  function downloadBlob(blob,filename){const url=URL.createObjectURL(blob);const a=document.createElement('a');a.href=url;a.download=filename;document.body.appendChild(a);a.click();a.remove();setTimeout(()=>URL.revokeObjectURL(url),2000);}
  function slug(text){return (text||'livro').normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/^-|-$/g,'')||'livro';}
  function exportPdf() {
    const bookProject = state.activeProject;
    if(!bookProject?.pages?.length)return showMessage('Livro sem páginas','Adicione páginas antes de preparar o PDF.');
    const {groups}=buildBookHtml(bookProject);
    const esc=escapeHtml;
    const chapters=groups.map(group=>`<section class="chapter"><h1>${esc(group.title)}</h1>${group.pages.flatMap(page=>pageExportParagraphs(page)).map(p=>`<p>${esc(p)}</p>`).join('')}</section>`).join('');
    const html=`<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(bookProject.title)}</title><style>
      @page{size:A5 portrait;margin:18mm 14mm 18mm}
      *{box-sizing:border-box}
      html,body{margin:0;padding:0}
      body{font-family:Georgia,"Times New Roman",serif;color:#111;font-size:12pt;line-height:1.55}
      .book-cover{min-height:174mm;display:flex;flex-direction:column;justify-content:center;align-items:center;text-align:center;break-after:page;page-break-after:always;padding:0 4mm}
      .book-title{font-size:24pt;line-height:1.25;margin:0 0 12mm;font-weight:700}
      .book-author{font-size:12pt;margin:0;text-indent:0;text-align:center}
      .chapter{break-before:auto;page-break-before:auto}
      .chapter+.chapter{break-before:page;page-break-before:always}
      .chapter h1{font-size:18pt;line-height:1.25;text-align:center;margin:0 0 10mm;break-after:avoid-page;page-break-after:avoid}
      p{font-family:Georgia,"Times New Roman",serif;font-size:12pt;line-height:1.55;text-align:justify;text-indent:1.2cm;margin:0 0 .7em;orphans:3;widows:3;hyphens:auto}
      @media screen{body{max-width:180mm;margin:18px auto;padding:18px;background:#fff}.book-cover{min-height:220mm;border-bottom:1px solid #ddd}.chapter{margin:0 auto 18mm}}
    </style></head><body><header class="book-cover"><h1 class="book-title">${esc(bookProject.title)}</h1>${bookProject.author?`<p class="book-author">${esc(bookProject.author)}</p>`:''}</header>${chapters}<script>window.addEventListener('load',()=>setTimeout(()=>window.print(),900));</script></body></html>`;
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
    $('runOcrButton').addEventListener('click',runOcr);$('sortPagesButton').addEventListener('click',sortByPrintedPage);
    $('exportEpubButton').addEventListener('click',exportEpub);$('exportPdfButton').addEventListener('click',exportPdf);$('analyseVisualsButton').addEventListener('click',analyzeAllVisualPages);$('detectVisualRegionsButton').addEventListener('click',detectSelectedVisualRegions);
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

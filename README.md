# Digitalizador de Livros — PWA de teste 0.2.0 (candidata)

Aplicativo web instalável para Android, com interface em português e visual escuro. Esta versão inicial oferece criação de projetos, importação de fotos, conversão de páginas de PDF em imagens, OCR em português no navegador, edição por página, organização por capítulo, exportação EPUB, impressão em PDF e backup local.

## Importante: o que esta versão é

- É uma **PWA**, não um APK nativo da Play Store.
- Não exige assinatura do Emergent nem hospedagem de backend.
- Os projetos e imagens ficam no IndexedDB do navegador deste aparelho.
- Não há cadastro, sincronização na nuvem, notificações push ou painel administrativo nesta versão. Esses recursos exigem uma camada de servidor/autenticação e não devem ser simulados com um cadastro falso.
- O OCR usa Tesseract.js no próprio navegador. Na candidata 0.2.0, a imagem é preparada temporariamente com ampliação moderada, escala de cinza, contraste leve e margem branca; a imagem original permanece intacta. A importação de PDF também usa renderização de maior resolução, limitada a 2400 px no maior lado. No primeiro uso, é necessário estar conectado à internet para carregar a biblioteca, o motor WebAssembly e os dados do idioma português. O primeiro processamento pode demorar e consumir memória/bateria, especialmente com PDFs longos.
- PDF.js e JSZip também são carregados de CDNs públicas. A interface básica é armazenada em cache pelo service worker, mas o primeiro uso das bibliotecas de processamento requer rede.
- A transcrição não é aprovada automaticamente. Compare cada página com a fotografia original; alertas são apenas sinais de revisão.
- Não suba fotos de livros, PDFs, transcrições ou backups para o repositório público. Publique somente os arquivos do aplicativo.

## Como testar sem publicar

Para instalar como PWA, o site precisa estar servido por HTTPS (ou localhost). Abrir `index.html` diretamente pelo gerenciador de arquivos não permite testar corretamente o service worker nem a instalação.

## Publicar grátis no GitHub Pages

O GitHub Pages pode hospedar arquivos estáticos (HTML, CSS e JavaScript). Em contas GitHub Free, a fonte do Pages precisa estar em um repositório público; o próprio site também fica público. Não coloque dados pessoais, documentos ou livros no repositório.

1. Entre em https://github.com e crie um repositório chamado `digitalizador-livros-pwa`.
2. Selecione **Public** e crie o repositório.
3. Na página do repositório, use **Add file → Upload files**.
4. Extraia este ZIP no celular ou computador e envie o conteúdo da pasta `digitalizador-pwa` para a raiz do repositório. O `index.html` deve ficar diretamente na raiz, não dentro de uma segunda pasta.
5. Clique em **Commit changes**.
6. Abra **Settings → Pages**.
7. Em **Build and deployment**, escolha **Deploy from a branch**; selecione `main` e `/ (root)` e salve.
8. Aguarde o GitHub Pages publicar e abra o endereço indicado em Settings → Pages.
9. No Android, abra o endereço no Chrome, entre no menu ⋮ e escolha **Instalar aplicativo** ou **Adicionar à tela inicial**.

Documentação oficial: https://docs.github.com/en/pages/getting-started-with-github-pages/creating-a-github-pages-site

## Alterações candidatas 0.2.0

- Preparação temporária das imagens para OCR: ampliação até 2,1× (limite de 2400 px), escala de cinza, contraste moderado e margem branca.
- Solicitação de armazenamento persistente ao navegador para reduzir o risco de remoção automática dos dados locais. Isso não substitui backups regulares nem impede o usuário de apagar os dados.
- Sinalização de 300 DPI ao Tesseract e manutenção do modo de segmentação de coluna única variável (`PSM 4`), adequado como hipótese inicial para páginas de prosa em coluna.
- Importação de PDF com renderização maior, limitada a 2400 px no maior lado.
- As imagens originais armazenadas não são modificadas. O novo OCR só é executado em páginas sem texto, para evitar sobrescrever transcrições existentes.
- Esta é uma candidata de teste, não uma melhoria de precisão já comprovada. A comparação deve ser feita com as mesmas páginas e revisão humana.

## Primeiro teste recomendado

1. Crie um projeto de teste.
2. Importe 2 ou 3 fotos nítidas de páginas, ou um PDF curto.
3. Execute o OCR.
4. Abra cada página, confira o texto com a imagem e edite o que for necessário.
5. Preencha o fólio impresso e o nome do capítulo. Para testar capítulos diferentes, use títulos como `Três` e `Quatro`.
6. Teste **Ordenar por fólio** quando todas as páginas tiverem números únicos.
7. Gere um EPUB e use **Salvar PDF** para abrir a janela de impressão e escolher **Salvar como PDF**.
8. Baixe também um backup JSON e guarde fora do navegador.

## Limitações conhecidas

- A ordenação automática funciona apenas quando todas as páginas têm fólio numérico e único.
- A divisão em capítulos é definida pelo campo de capítulo de cada página; ainda não há detector automático de abertura de capítulo.
- A exportação PDF usa a função de impressão do navegador; selecione “Salvar como PDF” na caixa de impressão do Android/Chrome.
- O EPUB gerado tem texto refluível e navegação básica por capítulo, mas ainda não passou pelo EPUBCheck nesta versão.
- Não há armazenamento remoto. Se limpar os dados do navegador ou perder o aparelho sem backup, os projetos locais podem ser perdidos.

## Componentes de terceiros

- Tesseract.js 5 (OCR): https://github.com/naptha/tesseract.js — Apache-2.0
- PDF.js 3.11.174: https://github.com/mozilla/pdf.js — Apache-2.0
- JSZip 3.10.1: https://github.com/Stuk/jszip — MIT

As bibliotecas são carregadas por CDN e não são copiadas para este pacote.

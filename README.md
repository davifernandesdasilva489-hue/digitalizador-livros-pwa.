# Digitalizador de Livros — beta 0.4.25
## Preservação de números de abertura de capítulo — beta 0.4.25
- Mantém algarismos isolados de 1 a 99 para que não sejam descartados como fragmentos de OCR.
- Identifica números centralizados na região superior como possíveis marcadores de abertura de capítulo, sem confundi-los com fólios no rodapé.
- Quando há geometria do OCR, remove números impressos somente quando a posição corresponde ao rodapé; projetos antigos sem coordenadas mantêm a heurística anterior.
- Inclui regressões no Chromium para confirmar a presença do marcador “4” e do título “Quatro” nas saídas EPUB e PDF.

# Digitalizador de Livros — beta 0.4.24
## Fragmentos de OCR e separadores editoriais — beta 0.4.24
- Remove resíduos curtos de OCR, incluindo letras/símbolos espúrios, sequências alfanuméricas e grupos de tokens sem correspondência no dicionário pt-BR.
- Preserva palavras curtas comuns e normaliza separadores de cena reconhecidos como `*o o` para um ornamento tipográfico.
- Mantém logotipos já classificados como cabeçalho na camada gráfica mesmo quando o OCR produz letras decorativas ilegíveis.
- Amplia a regressão automatizada para resíduos encontrados no PDF real.

# Digitalizador de Livros — beta 0.4.23
## Falas no topo e diálogos não são cabeçalhos — beta 0.4.23
- Evita converter parágrafos curtos no topo da página em logotipos/cabeçalhos gráficos, exigindo texto claramente em caixa alta.
- Evita classificar falas centralizadas como títulos e reclassifica regiões antigas de diálogo para o fluxo de texto.
- Inclui regressões para falas no topo, diálogos curtos centralizados e preservação de logotipo/título real.

# Digitalizador de Livros — beta 0.4.22
## Faixas de digitalização nas bordas — beta 0.4.22
- Descarta faixas muito alongadas e estreitas que encostam na borda da fotografia, evitando que lombadas e resíduos de captura sejam exportados como ilustrações.
- Mantém a proteção de classificações manuais e inclui um caso de regressão proporcional ao recorte observado em uma página real do projeto.

# Digitalizador de Livros — beta 0.4.21
## Recortes visuais parciais e fragmentos estreitos — beta 0.4.21
- Reconhece recortes que cobrem apenas parte de uma linha OCR, evitando que fragmentos de texto sejam exportados como ilustrações duplicadas.
- Descarta resíduos de contraste muito estreitos e de área muito pequena, sem aplicar esse filtro a decisões manuais de preservação de imagens.
- Testes E2E incluem um recorte vertical estreito e outro com sobreposição parcial ao texto reconhecido, nas rotinas compartilhadas de exportação EPUB/PDF.

## Continuidade textual e limpeza de artefatos OCR — beta 0.4.20
- Recompõe palavras quebradas por hífen no fim de linha ou na separação da fotografia, usando o dicionário VERO pt-BR e sugestões limitadas a uma única substituição de caractere.
- Reúne blocos que continuam uma frase na fotografia seguinte quando a página anterior termina sem pontuação e o próximo bloco começa em minúscula.
- Remove letras isoladas, fragmentos OCR curtos, cabeçalhos correntes e fólios impressos do conteúdo exportado, sem alterar a imagem original.
- Evita exportar recortes gráficos pequenos ou sobrepostos ao texto OCR como figuras duplicadas; preserva decisões manuais de manter uma imagem e não filtra recortes quando faltam dimensões confiáveis da página.
- Impede que falas curtas com aspas e pontuação sejam classificadas automaticamente como títulos.
- Testes E2E cobrem artefatos isolados, cabeçalho/fólios, hifenização corrigida, continuidade entre páginas e diálogo preservado como parágrafo, em EPUB e PDF.

## Numeração impressa removida — beta 0.4.19
- Números de página das fotografias são removidos da exportação EPUB e PDF, quer apareçam como texto OCR, quer sejam encontrados como recortes pequenos no centro do rodapé.
- A referência à página original continua disponível nos metadados internos e no painel do projeto, mas não é impressa no conteúdo exportado.
- A exportação mantém títulos e elementos gráficos não relacionados com fólio.
- Testes E2E verificam que os números impressos 97, 98 e 42 não aparecem no EPUB nem no HTML de impressão PDF.


## Classificação visual automática — beta 0.4.19
- Regiões detectadas por contraste são classificadas automaticamente como elementos gráficos quando correspondem ao tipo sugerido pelo detector.
- Títulos curtos identificados pela geometria são classificados como títulos editoriais.
- Cabeçalhos/logotipos identificados no topo são ignorados no texto corrido, preservando a fotografia original.
- As decisões automáticas são registradas no projeto e exibidas no painel; regiões desenhadas/divididas manualmente continuam exigindo decisão explícita.
- A exportação EPUB/PDF aplica as sugestões pendentes reconhecidas antes de validar se ainda há regiões que exigem revisão manual.


Aplicativo web instalável para Android, com interface em português e visual escuro. Esta versão inicial oferece criação de projetos, importação de fotos, conversão de páginas de PDF em imagens, OCR em português no navegador com pré-processamento leve da imagem, comparação adaptativa de segmentação e sinalização de palavras com baixa confiança, análise geométrica de regiões/parágrafos/linhas com coordenadas, edição por página, organização por capítulo, exportação EPUB, impressão em PDF, backup local e revisão ortográfica opcional com o VERO pt-BR.

## Importante: o que esta versão é

- É uma **PWA**, não um APK nativo da Play Store.
- Não exige assinatura do Emergent nem hospedagem de backend.
- Os projetos e imagens ficam no IndexedDB do navegador deste aparelho. Os bytes das imagens são persistidos como `ArrayBuffer` para compatibilidade entre motores de navegador e convertidos em `Blob` ao abrir o projeto. As bibliotecas de processamento e os dados de idioma são baixados de CDNs públicas; fotos, PDFs e transcrições não são enviados a esses serviços.
- Não há cadastro, sincronização na nuvem, notificações push ou painel administrativo nesta versão. Esses recursos exigem uma camada de servidor/autenticação e não devem ser simulados com um cadastro falso.
- O OCR usa Tesseract.js 7.0.0 no próprio navegador. No primeiro uso, é necessário estar conectado à internet para carregar a biblioteca, o motor WebAssembly e o pacote de dados português `@tesseract.js-data/por` (4.0.0_best_int). O host antigo `tessdata.projectnaptha.com` foi descontinuado pelo projeto e não é mais utilizado. O primeiro processamento pode demorar e consumir memória/bateria, especialmente com PDFs longos.
- A revisão ortográfica é opcional e usa o VERO pt-BR no formato Hunspell, com o motor JavaScript Typo.js. Na primeira verificação, o aplicativo baixa cerca de 5,3 MB dos arquivos de idioma e os guarda no IndexedDB deste aparelho. Depois de baixados, esses arquivos podem ser reutilizados sem conexão. As sugestões nunca são aplicadas automaticamente; nomes próprios, termos técnicos, palavras estrangeiras e grafias antigas podem ser sinalizados.
- PDF.js 6.5.438 e JSZip 3.10.2 também são carregados de CDNs públicas. A importação de PDF desativa explicitamente a avaliação de código do PDF.js (`isEvalSupported:false`) para reduzir risco de execução de JavaScript embutido em arquivos maliciosos. Desde a beta 0.4.10, o service worker armazena em um cache separado as dependências públicas com URLs e versões fixadas (Tesseract.js e núcleo/WASM, PDF.js e JSZip). Depois que cada recurso é baixado com sucesso, novas utilizações podem reaproveitar a cópia sem rede. O primeiro download ainda exige internet; disponibilidade offline depende de os recursos já terem sido carregados e de o navegador manter o cache.
- Antes do OCR, o aplicativo gera uma cópia temporária em escala de cinza com contraste moderadamente ajustado; a fotografia original não é alterada. O OCR tenta primeiro o modo de coluna e, quando a confiança média fica abaixo de 75%, compara uma segunda leitura no modo de bloco uniforme. A leitura com maior confiança é mantida. Até 20 palavras com confiança inferior a 65% são sinalizadas para conferência. Essas porcentagens são estimativas do Tesseract, não garantias de acerto.
- A conferência automática analisa a presença de imagem e texto, confiança do OCR e padrões suspeitos. Ela não comprova fidelidade da transcrição: compare cada página com a fotografia antes de registrar a revisão visual.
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

## Reconstrução da estrutura editorial — versão 0.4.17

### Ajustes de reconstrução editorial — beta 0.4.17
- Páginas novas/importadas não recebem um capítulo presumido; capítulos são registrados quando informados pelo usuário.
- Títulos curtos e centralizados, como títulos de uma palavra, podem ser sugeridos como títulos editoriais.
- A sugestão de título por altura é mais conservadora e não deve promover parágrafos largos de duas linhas a cabeçalhos.
- Marcadores isolados de captura são removidos da exportação sem criar uma quebra de parágrafo adicional.
- Regiões OCR de cabeçalho/logo marcadas como ignorar são excluídas do corpo exportado; a transcrição original permanece disponível para revisão.
- Teste de regressão sintético cobre uma página de livro com logotipo, título centralizado, texto corrido e fólio.


- A análise geométrica pode sugerir a função de blocos de texto: título/subtítulo, legenda, cabeçalho, número impresso ou separador de cena.
- As sugestões aparecem em um painel por bloco e podem ser corrigidas manualmente. A classificação é armazenada como metadado do projeto; não reescreve nem elimina a transcrição.
- A exportação EPUB/PDF aplica estilos sem alterar o conteúdo textual original.
- Em páginas com duas colunas, a sequência esquerda→direita só é adotada quando a geometria indica dois grupos claramente separados. Se a separação é ambígua ou sugere mais colunas, o aplicativo mantém a ordem vertical anterior.
- O fluxo de exportação continua exigindo revisão dos recortes gráficos. A classificação de blocos de texto não substitui a comparação com a fotografia.
- A detecção ainda é heurística: capitulares, tabelas, notas laterais, caixas, colunas irregulares e relações complexas entre imagem e legenda podem exigir correção manual. A versão não afirma reconstruir automaticamente toda a diagramação original.

## Segmentação e composição de elementos visuais — versão 0.4.13

- Mantém a fotografia original apenas como fonte de referência no projeto; os exportadores editoriais não inserem a página inteira.
- Depois do OCR, estima o fundo local, mascara as caixas de parágrafos reconhecidos e procura componentes de alto contraste que podem corresponder a vinhetas, ilustrações, ornamentos ou logotipos.
- Cabeçalhos OCR curtos e títulos centralizados são apresentados como candidatos editoriais para revisão.
- Cada região candidata pode ser incorporada como recorte de imagem, formatada como título, mantida como texto, deixada para revisão ou ignorada.
- EPUB e PDF colocam os recortes aprovados no fluxo de leitura, em ordem vertical aproximada, sem anexar a fotografia completa.
- Projetos antigos podem usar o botão “Detectar elementos gráficos em todas” para gerar regiões a partir das fotos já armazenadas.
- A segmentação é heurística e conservadora. Fotografias com perspectiva, sombras, páginas coloridas, ilustrações muito próximas do texto e ornamentos complexos ainda exigem conferência humana.

## Preservação de elementos visuais da edição — versão 0.4.12

- O OCR continua responsável pela camada de texto; a fotografia original permanece guardada separadamente no IndexedDB.
- Depois do OCR, a página recebe uma classificação conservadora: texto com imagem original disponível, ou página visual sem texto legível encontrado. Isso não é uma classificação semântica de ilustrações.
- **EPUB híbrido:** inclui o texto refluível e incorpora as imagens originais. Páginas sem texto reconhecido mostram a imagem integral; páginas com texto têm um link para abrir a digitalização original.
- **PDF fac-símile:** reproduz uma imagem original por página, preservando logotipos, vinhetas, ilustrações, ornamentos, números e composição visual.
- O EPUB híbrido pode ficar significativamente maior porque inclui as fotografias de todas as páginas.
- Os exportadores refluíveis de EPUB e PDF continuam disponíveis e não foram alterados.

**Limitação conhecida:** nesta versão preservamos a página original integralmente; ainda não recortamos e classificamos automaticamente cada vinheta, logotipo ou ilustração como um objeto independente. Essa etapa exigirá segmentação visual e revisão das regiões detectadas, sem substituir ou alterar a imagem original.

## Correção da diagramação PDF — versão 0.4.11

- Remove a margem duplicada na impressão móvel: a área de impressão já é definida por `@page`, portanto o corpo do documento não recebe uma segunda margem.
- Mantém tamanho editorial A5, com margens laterais menores, tipografia de 12 pt e títulos de capítulo proporcionais.
- A folha de rosto e os capítulos têm regras de quebra de página próprias; os parágrafos mantêm controle de linhas órfãs/viúvas e justificação.
- O PDF não adiciona rótulos como “Captura 1”. Se esse texto aparecer após atualizar a aplicação, verifique se está presente na transcrição da própria página antes de removê-lo.
- O teste automatizado agora verifica a área útil, as margens de impressão e os tamanhos tipográficos do documento preparado para PDF.

## Cache das dependências de processamento — versão 0.4.10

- O shell do aplicativo e as dependências públicas com URLs versionadas usam caches separados. Atualizar o shell não remove o cache das bibliotecas/modelos.
- Recursos executáveis de processamento são armazenados após uma resposta HTTP bem-sucedida. Os dados de idioma do Tesseract e o dicionário VERO permanecem em seus armazenamentos IndexedDB, evitando duplicação no Cache API. Falha de quota não interrompe o uso online, mas pode impedir reutilização offline.
- Isso melhora o uso após a primeira carga, mas não promete OCR/PDF offline em um dispositivo novo nem após limpeza dos dados do navegador.

## Melhorias de exportação — versão 0.4.9

- EPUB e PDF aproveitam a divisão de parágrafos retornada pela estrutura geométrica do Tesseract quando o texto dessas regiões ainda corresponde à transcrição editável.
- Se a pessoa corrigir a transcrição, ou se o texto geométrico estiver incompleto/desatualizado, a exportação usa o texto editado e o método anterior de separação como fallback. Isso evita que os dados antigos do OCR sobrescrevam correções manuais.
- O teste funcional cria uma página sintética com duas unidades de parágrafo separadas apenas por uma linha simples e verifica que EPUB e PDF preservam a separação. Também verifica que o texto editado prevalece sobre caixas de OCR desatualizadas.

## Melhorias do OCR, layout e exportação — versão 0.4.7

- Pré-processamento temporário em escala de cinza, ajuste moderado de contraste e redimensionamento limitado.
- Comparação adaptativa entre dois modos de segmentação do Tesseract quando a primeira leitura apresenta confiança média baixa.
- Painel por página com confiança média, modo escolhido e palavras de baixa confiança.
- Nenhuma palavra é corrigida automaticamente; compare sempre com a fotografia.
- A saída de blocos do Tesseract é organizada em regiões, parágrafos e linhas com caixas delimitadoras na escala original da imagem. O painel permite alternar a camada exibida.
- A análise é geométrica e limitada aos elementos de texto retornados pelo OCR; não reconhece nem classifica imagens, títulos, legendas, colunas editoriais ou ornamentos.

## Primeiro teste recomendado

1. Crie um projeto de teste.
2. Importe 2 ou 3 fotos nítidas de páginas, ou um PDF curto.
3. Execute o OCR.
4. Abra cada página, confira o texto com a imagem e edite o que for necessário.
5. Informe o número impresso da página apenas se quiser guardar esse metadado; ele não é obrigatório para organizar.
6. Use **Organizar automaticamente** para ordenar pelos nomes dos arquivos e pela sequência de origem do PDF.
7. Gere um EPUB e use **Salvar PDF** para abrir a janela de impressão e escolher **Salvar como PDF**.
8. Baixe também um backup JSON e guarde fora do navegador.

## Limitações conhecidas

- A organização automática usa nomes de arquivos em ordem natural e a sequência de origem do PDF. O número impresso da página é opcional e serve como metadado editorial, não é exigido para ordenar.
- A divisão de páginas entre capítulos continua definida pelo campo de capítulo de cada página. A identificação de um número/título na exportação preserva a estrutura editorial, mas não atribui automaticamente as páginas ao capítulo correspondente.
- A exportação PDF usa a função de impressão do navegador; selecione “Salvar como PDF” na caixa de impressão do Android/Chrome.
- A exportação EPUB/PDF reúne os parágrafos das fotografias em fluxo contínuo por capítulo, sem inserir rótulos automáticos como “Captura 1” nem quebras artificiais entre fotos. A diagramação final depende do leitor EPUB ou das configurações de impressão.
- O aplicativo informa quando uma nova versão do shell foi ativada e oferece um botão para recarregar. O cache do shell é versionado; dependências carregadas de CDNs continuam sujeitas à disponibilidade da rede.
- O CI testa a abertura offline do shell no Chromium e a inicialização/persistência básica em Firefox e WebKit (motores de navegador; não equivalem a testes completos em iOS/Android físicos).
- O CI valida um EPUB sintético gerado pela própria aplicação usando o EPUBCheck oficial. Isso verifica a estrutura do arquivo de teste, mas não substitui a inspeção de livros reais exportados pelo usuário em diferentes leitores.
- O aplicativo solicita ao navegador armazenamento persistente quando a API está disponível e avisa quando a estimativa de quota se aproxima de 85%. A decisão de conceder persistência pertence ao navegador. Se limpar os dados do navegador ou perder o aparelho sem backup externo, os projetos locais podem ser perdidos.

## Componentes de terceiros

- Tesseract.js 7.0.0 (OCR): https://github.com/naptha/tesseract.js — Apache-2.0
- PDF.js 6.5.438: https://github.com/mozilla/pdf.js — Apache-2.0
- JSZip 3.10.2: https://github.com/Stuk/jszip — MIT
- Typo.js: https://github.com/cfinke/Typo.js — BSD 3-Clause (código local em `vendor/typo/`)
- VERO pt-BR: https://github.com/LibreOffice/dictionaries/tree/master/pt_BR — LGPLv3/MPL, arquivos baixados sob demanda de um commit fixado e armazenados no IndexedDB; consulte `THIRD-PARTY-NOTICES.md`.

Tesseract.js, PDF.js e JSZip continuam carregados por CDN. O mecanismo Typo.js está incluído localmente. Os arquivos do dicionário VERO são baixados sob demanda e guardados no aparelho. Não copie fotos, PDFs, backups ou transcrições de livros para o repositório público.

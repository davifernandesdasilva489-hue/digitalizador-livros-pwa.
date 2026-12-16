# Avisos de terceiros

## Typo.js

- Projeto: https://github.com/cfinke/Typo.js
- Arquivo incorporado: `vendor/typo/typo.js`
- Versão de origem fixada no commit: `fd971e5d133778bbd8f88323d82948d7cc95e61d` (16 nov. 2026)
- Licença: BSD 3-Clause. O texto integral está em `vendor/typo/LICENSE.txt`.
- Uso: motor JavaScript de verificação ortográfica compatível com dicionários no formato Hunspell.

## VERO — português brasileiro

- Projeto: https://github.com/LibreOffice/dictionaries/tree/master/pt_BR
- Arquivos carregados sob demanda: `pt_BR.aff` e `pt_BR.dic`
- Commit de origem fixado: `5cf23af85b47be6e398add826da1a02175be4238` (12 nov. 2021; commit identificado como última alteração desses arquivos)
- Autoria indicada pelo projeto: Raimundo Moura e colaboradores.
- Licenciamento informado no arquivo `README_pt_BR.txt` do projeto: GNU Lesser General Public License versão 3 (LGPLv3) e Mozilla Public License (MPL). Consulte o texto de origem para os créditos e termos completos.
- Os arquivos do dicionário não são copiados para este repositório: são baixados do commit fixado do projeto LibreOffice e armazenados no IndexedDB do navegador para reutilização local.

Os arquivos externos são usados sem modificação. O Digitalizador apresenta sugestões de ortografia; não substitui automaticamente o texto reconhecido.


## Tesseract.js

- Projeto: https://github.com/naptha/tesseract.js
- Versão usada: 7.0.0
- Licença: Apache-2.0
- Carregamento: bundle minificado via jsDelivr, com versão fixada no URL.
- Uso: reconhecimento óptico de caracteres no navegador, com processamento executado em WebAssembly/Web Worker.

## Dados de idioma português para Tesseract.js

- Pacote: \`@tesseract.js-data/por\`
- Versão usada: 1.0.0, diretório \`4.0.0_best_int\`
- Licença declarada no npm: MIT
- Carregamento: arquivos de idioma servidos sob demanda pelo jsDelivr, com pacote e versão fixados no URL.
- O projeto \`naptha/tessdata\` informa que o antigo host \`tessdata.projectnaptha.com\` está descontinuado e não deve ser usado em novas implementações.

## PDF.js

- Projeto: https://github.com/mozilla/pdf.js
- Versão usada: 6.5.438
- Licença: Apache-2.0
- Carregamento: distribuição ESM `pdf.min.mjs` e worker correspondente via cdnjs; a versão está fixada no URL.
- Segurança: a aplicação define `isEvalSupported:false` ao abrir documentos, desativando a avaliação dinâmica de código do PDF.

## JSZip

- Projeto: https://github.com/Stuk/jszip
- Versão usada: 3.10.2
- Licença: MIT
- Carregamento: bundle minificado via jsDelivr, com versão fixada no URL.

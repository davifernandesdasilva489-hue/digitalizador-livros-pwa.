# Como colocar o Digitalizador no seu Android

Você vai publicar somente o aplicativo (código). As fotos, PDFs e transcrições dos livros serão guardados no navegador do aparelho, não no GitHub.

## 1. Baixe e extraia

1. Baixe `digitalizador-pwa-0.1.0.zip`.
2. Abra o app **Meus Arquivos** do Samsung.
3. Entre em **Downloads**, toque no ZIP e escolha **Extrair**.
4. Abra a pasta `digitalizador-pwa` extraída. Você verá `index.html`, `app.js`, `styles.css`, `sw.js`, `manifest.webmanifest` e as pastas `icons`.

## 2. Publique no GitHub Pages gratuito

1. Entre ou crie uma conta em https://github.com.
2. Toque em **New repository** e dê o nome `digitalizador-livros-pwa`.
3. Escolha **Public** e crie o repositório.
4. Dentro do repositório, use **Add file → Upload files**.
5. Envie o conteúdo de dentro da pasta `digitalizador-pwa` (não envie a pasta externa como uma pasta aninhada). O arquivo `index.html` precisa ficar na raiz do repositório.
6. Confirme em **Commit changes**.
7. Abra **Settings → Pages**. Em **Build and deployment**, escolha **Deploy from a branch**, branch `main`, pasta `/ (root)` e salve.
8. Volte à tela Pages e abra o endereço publicado quando aparecer.

No plano gratuito, o repositório-fonte do GitHub Pages precisa ser público, e o site publicado também será público. Não envie PDFs, fotografias, backups ou transcrições para esse repositório.

## 3. Instale no celular

1. Abra o endereço publicado no **Google Chrome** do Samsung.
2. Aguarde a tela do Digitalizador carregar.
3. Toque no menu de três pontos do Chrome.
4. Escolha **Instalar aplicativo** ou **Adicionar à tela inicial**.
5. Confirme. O ícone do Digitalizador aparecerá na tela inicial.

## 4. Primeiro teste

1. Abra o Digitalizador pelo ícone instalado.
2. Crie um projeto de teste.
3. Adicione algumas fotos ou importe um PDF pequeno.
4. Na primeira utilização do OCR, mantenha a internet ligada: o aplicativo baixa o mecanismo Tesseract e os dados do idioma português.
5. Confira a transcrição comparando cada página com a imagem original.
6. Teste o EPUB e a opção de impressão para salvar como PDF.
7. Baixe um backup do projeto e guarde-o fora do navegador.

## Atenção

Esta é uma PWA de teste, não um APK da Play Store. A interface e os projetos ficam no navegador deste aparelho. Se limpar os dados do Chrome ou perder o aparelho sem backup, poderá perder os projetos. O OCR, a leitura de PDF e a exportação EPUB carregam bibliotecas gratuitas de CDNs na primeira utilização; a primeira execução precisa de internet.

<p align="center">
  <a href="https://github.com/tsttkx/tech">
    <picture>
      <source srcset="packages/console/app/src/asset/logo-ornate-dark.svg" media="(prefers-color-scheme: dark)">
      <source srcset="packages/console/app/src/asset/logo-ornate-light.svg" media="(prefers-color-scheme: light)">
      <img src="packages/console/app/src/asset/logo-ornate-light.svg" alt="Logo do Stodex">
    </picture>
  </a>
</p>
<p align="center">O agente de programação com IA de código aberto.</p>
<p align="center">
  <a href="https://opencode.ai/discord"><img alt="Discord" src="https://img.shields.io/discord/1391832426048651334?style=flat-square&label=discord" /></a>
  <a href="https://www.npmjs.com/package/stodex-ai"><img alt="npm" src="https://img.shields.io/npm/v/stodex-ai?style=flat-square" /></a>
  <a href="https://github.com/tsttkx/tech/actions/workflows/publish.yml"><img alt="Build status" src="https://img.shields.io/github/actions/workflow/status/tsttkx/tech/publish.yml?style=flat-square&branch=dev" /></a>
</p>

<p align="center">
  <a href="README.md">English</a> |
  <a href="README.zh.md">简体中文</a> |
  <a href="README.zht.md">繁體中文</a> |
  <a href="README.ko.md">한국어</a> |
  <a href="README.de.md">Deutsch</a> |
  <a href="README.es.md">Español</a> |
  <a href="README.fr.md">Français</a> |
  <a href="README.it.md">Italiano</a> |
  <a href="README.da.md">Dansk</a> |
  <a href="README.ja.md">日本語</a> |
  <a href="README.pl.md">Polski</a> |
  <a href="README.ru.md">Русский</a> |
  <a href="README.bs.md">Bosanski</a> |
  <a href="README.ar.md">العربية</a> |
  <a href="README.no.md">Norsk</a> |
  <a href="README.br.md">Português (Brasil)</a> |
  <a href="README.th.md">ไทย</a> |
  <a href="README.tr.md">Türkçe</a> |
  <a href="README.uk.md">Українська</a> |
  <a href="README.bn.md">বাংলা</a> |
  <a href="README.gr.md">Ελληνικά</a> |
  <a href="README.vi.md">Tiếng Việt</a>
</p>

[![Stodex Terminal UI](packages/web/src/assets/lander/screenshot.png)](https://github.com/tsttkx/tech)

---

### Instalação

From this checkout, run `bun install` and `bun run dev`. The package-manager and desktop download commands below require publishing the renamed Stodex artifacts.

```bash
# YOLO
curl -fsSL https://raw.githubusercontent.com/tsttkx/tech/dev/install | bash

# Gerenciadores de pacotes
npm i -g stodex-ai@latest        # ou bun/pnpm/yarn
scoop install stodex             # Windows
choco install stodex             # Windows
brew install anomalyco/tap/stodex # macOS e Linux (recomendado, sempre atualizado)
brew install stodex              # macOS e Linux (fórmula oficial do brew, atualiza menos)
sudo pacman -S stodex            # Arch Linux (Stable)
paru -S stodex-bin               # Arch Linux (Latest from AUR)
mise use -g stodex               # qualquer sistema
nix run nixpkgs#stodex           # ou github:tsttkx/tech para a branch dev mais recente
```

> [!TIP]
> Remova versões anteriores a 0.1.x antes de instalar.

### App desktop (BETA)

O Stodex também está disponível como aplicativo desktop. Baixe diretamente pela [página de releases](https://github.com/tsttkx/tech/releases) ou em [opencode.ai/download](https://github.com/tsttkx/tech/releases).

| Plataforma            | Download                           |
| --------------------- | ---------------------------------- |
| macOS (Apple Silicon) | `stodex-desktop-mac-arm64.dmg`   |
| macOS (Intel)         | `stodex-desktop-mac-x64.dmg`     |
| Windows               | `stodex-desktop-windows-x64.exe` |
| Linux                 | `.deb`, `.rpm` ou AppImage         |

```bash
# macOS (Homebrew)
brew install --cask stodex-desktop
# Windows (Scoop)
scoop bucket add extras; scoop install extras/stodex-desktop
```

#### Diretório de instalação

O script de instalação respeita a seguinte ordem de prioridade para o caminho de instalação:

1. `$STODEX_INSTALL_DIR` - Diretório de instalação personalizado
2. `$XDG_BIN_DIR` - Caminho compatível com a especificação XDG Base Directory
3. `$HOME/bin` - Diretório binário padrão do usuário (se existir ou puder ser criado)
4. `$HOME/.stodex/bin` - Fallback padrão

```bash
# Exemplos
STODEX_INSTALL_DIR=/usr/local/bin curl -fsSL https://raw.githubusercontent.com/tsttkx/tech/dev/install | bash
XDG_BIN_DIR=$HOME/.local/bin curl -fsSL https://raw.githubusercontent.com/tsttkx/tech/dev/install | bash
```

### Agents

O Stodex inclui dois agents integrados, que você pode alternar com a tecla `Tab`.

- **build** - Padrão, agent com acesso total para trabalho de desenvolvimento
- **plan** - Agent somente leitura para análise e exploração de código
  - Nega edições de arquivos por padrão
  - Pede permissão antes de executar comandos bash
  - Ideal para explorar codebases desconhecidas ou planejar mudanças

Também há um subagent **general** para buscas complexas e tarefas em várias etapas.
Ele é usado internamente e pode ser invocado com `@general` nas mensagens.

Saiba mais sobre [agents](https://github.com/tsttkx/tech/blob/dev/packages/web/src/content/docs/agents.mdx).

### Documentação

Para mais informações sobre como configurar o Stodex, [**veja nossa documentação**](https://github.com/tsttkx/tech/tree/dev/packages/web/src/content/docs).

### Contribuir

Se você tem interesse em contribuir com o Stodex, leia os [contributing docs](./CONTRIBUTING.md) antes de enviar um pull request.

### Construindo com Stodex

Se você estiver trabalhando em um projeto relacionado ao Stodex e estiver usando "stodex" como parte do nome (por exemplo, "stodex-dashboard" ou "stodex-mobile"), adicione uma nota no README para deixar claro que não foi construído pela equipe do Stodex e não é afiliado a nós de nenhuma forma.

---

**Junte-se à nossa comunidade** [Discord](https://discord.gg/opencode) | [X.com](https://x.com/opencode)

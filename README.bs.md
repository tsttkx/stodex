<p align="center">
  <a href="https://github.com/tsttkx/tech">
    <picture>
      <source srcset="packages/console/app/src/asset/logo-ornate-dark.svg" media="(prefers-color-scheme: dark)">
      <source srcset="packages/console/app/src/asset/logo-ornate-light.svg" media="(prefers-color-scheme: light)">
      <img src="packages/console/app/src/asset/logo-ornate-light.svg" alt="Stodex logo">
    </picture>
  </a>
</p>
<p align="center">Stodex je open source AI agent za programiranje.</p>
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

### Instalacija

From this checkout, run `bun install` and `bun run dev`. The package-manager and desktop download commands below require publishing the renamed Stodex artifacts.

```bash
# YOLO
curl -fsSL https://raw.githubusercontent.com/tsttkx/tech/dev/install | bash

# Package manageri
npm i -g stodex-ai@latest        # ili bun/pnpm/yarn
scoop install stodex             # Windows
choco install stodex             # Windows
brew install anomalyco/tap/stodex # macOS i Linux (preporučeno, uvijek ažurno)
brew install stodex              # macOS i Linux (zvanična brew formula, rjeđe se ažurira)
sudo pacman -S stodex            # Arch Linux (Stable)
paru -S stodex-bin               # Arch Linux (Latest from AUR)
mise use -g stodex               # Bilo koji OS
nix run nixpkgs#stodex           # ili github:tsttkx/tech za najnoviji dev branch
```

> [!TIP]
> Ukloni verzije starije od 0.1.x prije instalacije.

### Desktop aplikacija (BETA)

Stodex je dostupan i kao desktop aplikacija. Preuzmi je direktno sa [stranice izdanja](https://github.com/tsttkx/tech/releases) ili sa [opencode.ai/download](https://github.com/tsttkx/tech/releases).

| Platforma             | Preuzimanje                        |
| --------------------- | ---------------------------------- |
| macOS (Apple Silicon) | `stodex-desktop-mac-arm64.dmg`   |
| macOS (Intel)         | `stodex-desktop-mac-x64.dmg`     |
| Windows               | `stodex-desktop-windows-x64.exe` |
| Linux                 | `.deb`, `.rpm`, ili AppImage       |

```bash
# macOS (Homebrew)
brew install --cask stodex-desktop
# Windows (Scoop)
scoop bucket add extras; scoop install extras/stodex-desktop
```

#### Instalacijski direktorij

Instalacijska skripta koristi sljedeći redoslijed prioriteta za putanju instalacije:

1. `$STODEX_INSTALL_DIR` - Prilagođeni instalacijski direktorij
2. `$XDG_BIN_DIR` - Putanja usklađena sa XDG Base Directory specifikacijom
3. `$HOME/bin` - Standardni korisnički bin direktorij (ako postoji ili se može kreirati)
4. `$HOME/.stodex/bin` - Podrazumijevana rezervna lokacija

```bash
# Primjeri
STODEX_INSTALL_DIR=/usr/local/bin curl -fsSL https://raw.githubusercontent.com/tsttkx/tech/dev/install | bash
XDG_BIN_DIR=$HOME/.local/bin curl -fsSL https://raw.githubusercontent.com/tsttkx/tech/dev/install | bash
```

### Agenti

Stodex uključuje dva ugrađena agenta između kojih možeš prebacivati tasterom `Tab`.

- **build** - Podrazumijevani agent sa punim pristupom za razvoj
- **plan** - Agent samo za čitanje za analizu i istraživanje koda
  - Podrazumijevano zabranjuje izmjene datoteka
  - Traži dozvolu prije pokretanja bash komandi
  - Idealan za istraživanje nepoznatih codebase-ova ili planiranje izmjena

Uključen je i **general** pod-agent za složene pretrage i višekoračne zadatke.
Koristi se interno i može se pozvati pomoću `@general` u porukama.

Saznaj više o [agentima](https://github.com/tsttkx/tech/blob/dev/packages/web/src/content/docs/agents.mdx).

### Dokumentacija

Za više informacija o konfiguraciji Stodex-a, [**pogledaj dokumentaciju**](https://github.com/tsttkx/tech/tree/dev/packages/web/src/content/docs).

### Doprinosi

Ako želiš doprinositi Stodex-u, pročitaj [upute za doprinošenje](./CONTRIBUTING.md) prije slanja pull requesta.

### Gradnja na Stodex-u

Ako radiš na projektu koji je povezan s Stodex-om i koristi "stodex" kao dio naziva, npr. "stodex-dashboard" ili "stodex-mobile", dodaj napomenu u svoj README da projekat nije napravio Stodex tim i da nije povezan s nama.

---

**Pridruži se našoj zajednici** [Discord](https://discord.gg/opencode) | [X.com](https://x.com/opencode)

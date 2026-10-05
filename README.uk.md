<p align="center">
  <a href="https://github.com/tsttkx/tech">
    <picture>
      <source srcset="packages/console/app/src/asset/logo-ornate-dark.svg" media="(prefers-color-scheme: dark)">
      <source srcset="packages/console/app/src/asset/logo-ornate-light.svg" media="(prefers-color-scheme: light)">
      <img src="packages/console/app/src/asset/logo-ornate-light.svg" alt="Stodex logo">
    </picture>
  </a>
</p>
<p align="center">AI-агент для програмування з відкритим кодом.</p>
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

### Встановлення

From this checkout, run `bun install` and `bun run dev`. The package-manager and desktop download commands below require publishing the renamed Stodex artifacts.

```bash
# YOLO
curl -fsSL https://raw.githubusercontent.com/tsttkx/tech/dev/install | bash

# Менеджери пакетів
npm i -g stodex-ai@latest        # або bun/pnpm/yarn
scoop install stodex             # Windows
choco install stodex             # Windows
brew install anomalyco/tap/stodex # macOS і Linux (рекомендовано, завжди актуально)
brew install stodex              # macOS і Linux (офіційна формула Homebrew, оновлюється рідше)
sudo pacman -S stodex            # Arch Linux (Stable)
paru -S stodex-bin               # Arch Linux (Latest from AUR)
mise use -g stodex               # Будь-яка ОС
nix run nixpkgs#stodex           # або github:tsttkx/tech для найновішої dev-гілки
```

> [!TIP]
> Перед встановленням видаліть версії старші за 0.1.x.

### Десктопний застосунок (BETA)

Stodex також доступний як десктопний застосунок. Завантажуйте напряму зі [сторінки релізів](https://github.com/tsttkx/tech/releases) або [opencode.ai/download](https://github.com/tsttkx/tech/releases).

| Платформа             | Завантаження                       |
| --------------------- | ---------------------------------- |
| macOS (Apple Silicon) | `stodex-desktop-mac-arm64.dmg`   |
| macOS (Intel)         | `stodex-desktop-mac-x64.dmg`     |
| Windows               | `stodex-desktop-windows-x64.exe` |
| Linux                 | `.deb`, `.rpm` або AppImage        |

```bash
# macOS (Homebrew)
brew install --cask stodex-desktop
# Windows (Scoop)
scoop bucket add extras; scoop install extras/stodex-desktop
```

#### Каталог встановлення

Скрипт встановлення дотримується такого порядку пріоритету для шляху встановлення:

1. `$STODEX_INSTALL_DIR` - Користувацький каталог встановлення
2. `$XDG_BIN_DIR` - Шлях, сумісний зі специфікацією XDG Base Directory
3. `$HOME/bin` - Стандартний каталог користувацьких бінарників (якщо існує або його можна створити)
4. `$HOME/.stodex/bin` - Резервний варіант за замовчуванням

```bash
# Приклади
STODEX_INSTALL_DIR=/usr/local/bin curl -fsSL https://raw.githubusercontent.com/tsttkx/tech/dev/install | bash
XDG_BIN_DIR=$HOME/.local/bin curl -fsSL https://raw.githubusercontent.com/tsttkx/tech/dev/install | bash
```

### Агенти

Stodex містить два вбудовані агенти, між якими можна перемикатися клавішею `Tab`.

- **build** - Агент за замовчуванням із повним доступом для завдань розробки
- **plan** - Агент лише для читання для аналізу та дослідження коду
  - За замовчуванням забороняє редагування файлів
  - Запитує дозвіл перед запуском bash-команд
  - Ідеально підходить для дослідження незнайомих кодових баз або планування змін

Також доступний допоміжний агент **general** для складного пошуку та багатокрокових завдань.
Він використовується всередині системи й може бути викликаний у повідомленнях через `@general`.

Дізнайтеся більше про [agents](https://github.com/tsttkx/tech/blob/dev/packages/web/src/content/docs/agents.mdx).

### Документація

Щоб дізнатися більше про налаштування Stodex, [**перейдіть до нашої документації**](https://github.com/tsttkx/tech/tree/dev/packages/web/src/content/docs).

### Внесок

Якщо ви хочете зробити внесок в Stodex, будь ласка, прочитайте нашу [документацію для контриб'юторів](./CONTRIBUTING.md) перед надсиланням pull request.

### Проєкти на базі Stodex

Якщо ви працюєте над проєктом, пов'язаним з Stodex, і використовуєте "stodex" у назві, наприклад "stodex-dashboard" або "stodex-mobile", додайте примітку до свого README.
Уточніть, що цей проєкт не створений командою Stodex і жодним чином не афілійований із нами.

---

**Приєднуйтеся до нашої спільноти** [Discord](https://discord.gg/opencode) | [X.com](https://x.com/opencode)

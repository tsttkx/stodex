# Desktop icons

The desktop uses the same outlined **S** as the Web client:
`packages/app/public/favicon-v3.svg`.

Run `bun scripts/copy-icons.ts` from `packages/desktop` (also runs in `prebuild`).
It renders `resources/icons/icon.png` at 1024 px and `dock.png` at 512 px.
electron-builder converts the PNG into the platform's ICO or ICNS during packaging.

The historical channel folders are not used by the build. All channels use the S.

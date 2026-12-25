# Slate

A whiteboard app for the Mac. Draw, write, and add tables, sticky notes and pictures on a board that never ends.

![Slate](docs/screenshot.png)

## Install

Needs macOS 11 or later. Download `Slate.dmg` from [Releases](../../releases), drag Slate into Applications, then run this once in Terminal:

```bash
xattr -dr com.apple.quarantine /Applications/Slate.app
```

To check a download: `gh attestation verify Slate.dmg --repo minhhoang2007/slate`

## Build

With Xcode or the Command Line Tools:

```bash
./build.sh
```

Google Drive sign-in needs a client ID, see [docs/google-setup.md](docs/google-setup.md).

## License

MIT

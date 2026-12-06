# Notes for coding assistants

## If you were asked to install or set up Bridge

Install the desktop app. Don't build from source unless the person wants to contribute to Bridge. Bridge needs a Mac with Apple silicon.

```sh
curl -fL -o /tmp/Bridge.dmg https://github.com/jviani5/bridge/releases/latest/download/Bridge.dmg
hdiutil attach -nobrowse -quiet /tmp/Bridge.dmg
cp -R /Volumes/Bridge/Bridge.app /Applications/
hdiutil detach -quiet /Volumes/Bridge
open /Applications/Bridge.app
```

Bridge isn't notarized by Apple yet, so macOS blocks the first open. Tell the person to open **System Settings → Privacy & Security** and click **Open Anyway**. Only if they ask you to, run `xattr -dr com.apple.quarantine /Applications/Bridge.app` instead, and say that it skips macOS's check for this app.

Then tell them what Bridge's start screen will ask for, so nothing is a surprise:

- **Git**, if it's missing: Bridge offers Apple's free command line tools. Xcode isn't needed.
- **An AI coding tool** signed in once: Claude Code, Codex, Antigravity CLI, Cursor or GitHub Copilot CLI.
- **Ollama** (optional, free) for the local AI that writes the overview and answers questions. Bridge links to the download and fetches its two models with progress shown.
- **GitHub CLI** (optional) for automatic backups. Bridge's "Not on GitHub" button walks through signing in and connecting a repository.

## If you were asked to work on Bridge itself

The app is Tauri 2 with React and TypeScript; the Rust side is in `src-tauri/src`. You need Node.js 22.12 or newer and a stable Rust toolchain.

```sh
npm ci
npm run tauri -- dev
```

Check your work with `npm run build` and `cargo test --manifest-path src-tauri/Cargo.toml`. Use fictional data in tests and examples.

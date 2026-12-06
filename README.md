<div align="center">

<img src="src-tauri/icons/icon.png" width="88" alt="">

# Bridge

**Your AI coding project, organized and remembered. Bring back any exact version.**

<a href="https://github.com/jviani5/bridge/releases/latest/download/Bridge.dmg"><img src="https://img.shields.io/badge/Download%20for%20Mac-Apple%20silicon-111111?style=for-the-badge&logo=apple&logoColor=white" alt="Download Bridge for Mac" height="44"></a>

<sub>Free and open source · macOS on Apple silicon · Works with Claude Code, Codex, Antigravity CLI, Cursor and GitHub Copilot CLI · <a href="https://github.com/jviani5/bridge/issues/new?template=feedback.yml">Send feedback</a></sub>

<br><br>

<img src="docs/demo.gif" width="860" alt="Prompts filed into Design and Pages on their own, a question answered from the full history, and two files brought back from before a change">

</div>

## Why Bridge

**It organizes the project for you.** In Claude Code or Codex, a project is a pile of chats. Bridge splits it into parts, like *Design* or *Pages*, and files every prompt into the right one as you type. You just prompt.

**It never compacts.** Other tools summarize old conversation to save room, and details get lost or made up. Bridge keeps every prompt, reply and change in full, and answers "what did we try?" from that record, with sources. A local AI does it on your Mac, at no cost.

**It brings back exact versions.** "Bring back the pages from before we changed the intro" restores just those two files, exactly as they were, and leaves later work alone. It works from any point in the project's history, not only the current session, and it's a new step you can undo.

| | Bridge | Claude Code or Codex alone |
| --- | --- | --- |
| Project structure | Parts, filed automatically | A list of chats |
| Old context | Kept in full, searchable | Compacted into summaries |
| Going back | Exact files from any point in the project | Rewind within a session, or Git by hand |

## Install

1. **[Download Bridge.dmg](https://github.com/jviani5/bridge/releases/latest/download/Bridge.dmg)** and drag Bridge into Applications.
2. Open it. The first time, macOS can't check it yet: go to **System Settings → Privacy & Security** and click **Open Anyway**.
3. Follow the setup. Bridge walks you through **Ollama** (the free local AI) and **GitHub** (backups). Try the sample project, or start your own.

You'll need one AI coding tool signed in: [Claude Code](https://github.com/anthropics/claude-code), [Codex](https://github.com/openai/codex), [Antigravity CLI](https://antigravity.google), [Cursor](https://cursor.com) or [GitHub Copilot CLI](https://docs.github.com/en/copilot/how-tos/copilot-cli/set-up-copilot-cli/install-copilot-cli). No Xcode needed.

<details>
<summary>More screenshots</summary>

| | |
| --- | --- |
| <img src="docs/screenshots/overview.png" alt="Project overview"> | <img src="docs/screenshots/components.png" alt="A prompt filed into the Pages component"> |
| <img src="docs/screenshots/ask.png" alt="An answer from the project's history, with sources"> | <img src="docs/screenshots/bring-back.png" alt="Two files brought back from before a change"> |

</details>

<details>
<summary>Where your work goes</summary>

- **Code:** every request is one commit, named after what you asked, in your project folder's `main`, and on GitHub when it's connected.
- **Memory:** Markdown and JSON in the project's `memory/` folder, on your Mac.
- **AI usage:** the local AI (Ollama) runs on your Mac and quits with Bridge. Prompts go to the AI tool you pick.
- **Permissions:** when an AI is refused a command, Bridge shows it and lets you allow it once or for the project.
- **Secrets:** kept in `.bridge/secrets.env`, which is never committed.

</details>

<details>
<summary>Build from source</summary>

You need Node.js 22.12 or newer and a stable Rust toolchain.

```sh
git clone https://github.com/jviani5/bridge.git && cd bridge
npm ci
npm run tauri -- dev
```

Checks: `npm run build` and `cargo test --manifest-path src-tauri/Cargo.toml`.

</details>

---

Bridge is open source under the [MIT License](LICENSE). Issues and pull requests are welcome.

**Tried Bridge?** [Share feedback or report a bug →](https://github.com/jviani5/bridge/issues/new?template=feedback.yml)

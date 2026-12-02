<div align="center">

<img src="src-tauri/icons/icon.png" width="88" alt="">

# Bridge

**Bridge gives your Claude Code and Codex projects a memory: every attempt, decision and file change is saved, searchable, and one click away from coming back.**

<a href="https://github.com/jviani5/bridge/releases/latest/download/Bridge.dmg"><img src="https://img.shields.io/badge/Download%20for%20Mac-Apple%20silicon-111111?style=for-the-badge&logo=apple&logoColor=white" alt="Download Bridge for Mac" height="44"></a>

<sub>Free · macOS on Apple silicon · <a href="#install-in-under-two-minutes">Install in under two minutes</a> · <a href="https://github.com/jviani5/bridge/issues/new?template=feedback.yml">Send feedback</a></sub>

<br><br>

<img src="docs/demo.gif" width="860" alt="Asking Bridge what was tried, opening the component it belongs to, and bringing back an earlier version">

</div>

## What it does

Long AI projects lose their memory. Each Claude Code or Codex session starts fresh, the reasoning behind a change lives in a chat you can't find, and going back to something that worked means digging through Git. Bridge sits next to the tools you already use and keeps all of it:

- **An overview that stays current.** What the project is, what it does now and what's still open, rewritten by a local AI as work lands.
- **Your project split into components.** Every prompt and every change is sorted into the part it's about, automatically.
- **Ask the project.** "Did we try a lighter schedule?" is answered from your own history, with links to the original work. It runs on your Mac and costs nothing, and the overview suggests questions worth asking.
- **Bring anything back.** "Bring back the planner from before we added days left" restores just those files, as a new step you can undo.
- **Backed up without thinking about it.** Every change goes to GitHub and into `main`. Secrets stay in one file that's never pushed.
- **Works with work done elsewhere.** Use Claude Code or Codex in a terminal as usual; when you come back, Bridge offers to take it in.
- **Charts and live previews in the chat.** Ask for a chart of your results or to see a page, and it shows up in the conversation, ready to save as a finding.
- **You stay in charge of what the AI may run.** When Claude, Codex, Gemini or Cursor is refused a command, Bridge shows exactly what and lets you allow it once or for the project.

## Screenshots

| | |
| --- | --- |
| <img src="docs/screenshots/overview.png" alt="Project overview with components in the sidebar"> | <img src="docs/screenshots/component.png" alt="A component's conversation, with the change saved to main on GitHub"> |
| **Overview.** What the project is and what's still open, with links into each component. | **Components.** Each part of the project has its own conversation and history. |
| <img src="docs/screenshots/ask.png" alt="An answer from the project's memory, with citations"> | <img src="docs/screenshots/bring-back.png" alt="Bringing back a file from before a change"> |
| **Ask the project.** Answered locally from what you've done, with sources. | **Bring it back.** Pick an earlier version and restore only what it changed. |

## How it compares

| | Bridge | Claude Code or Codex on their own | Notes in `CLAUDE.md` or `AGENTS.md` | Git and GitHub alone |
| --- | :---: | :---: | :---: | :---: |
| Remembers every attempt and why it was made | ✓ | One session at a time | Only what you write down | Code only, not the reasoning |
| Answers “did we try …?” with sources | ✓ | — | — | — |
| Brings back earlier work in plain words | ✓ | — | — | By commit, by hand |
| Sorts work into the parts of the project | ✓ | — | By hand | — |
| Backs up every change automatically | ✓ | — | — | When you commit and push |
| Works across Claude Code, Codex and Gemini | ✓ | One tool each | ✓ | ✓ |
| Memory search runs on your Mac, free | ✓ | — | — | — |

Bridge doesn't replace your AI tool: it runs Claude Code, Codex or Gemini CLI for you, or picks up the work you did in them directly.

## Install in under two minutes

1. **[Download Bridge.dmg](https://github.com/jviani5/bridge/releases/latest/download/Bridge.dmg)**, open it, and drag **Bridge** into **Applications**.
2. **Open Bridge.** It isn't notarized by Apple yet, so the first time macOS says it can't check it. Open **System Settings → Privacy & Security** and click **Open Anyway**. You only do this once.
3. **Follow the setup.** On first launch Bridge shows how to connect **Ollama** (the free local AI) and **GitHub** (backups), step by step, and offers **Install Git** if it's missing (Apple's free command line tools; no Xcode). You can start with a made-up sample project, **Personal Website**, a small real website to try charts and previews on; start your own instead and it goes away.

You need an AI coding tool signed in once: [Claude Code](https://github.com/anthropics/claude-code), [Codex](https://github.com/openai/codex) or [Gemini CLI](https://geminicli.com/docs/get-started/installation/).

Optional:
- **[Ollama](https://ollama.com/download)** for the free local AI that writes the overview, sorts work and answers questions. Bridge walks you through it and downloads its two small models, with progress shown.
- **[GitHub CLI](https://cli.github.com)** for automatic backups. Click **Not on GitHub** in Bridge to sign in and create or connect a repository.

Asking Claude Code or Codex to install it for you? Point it at this repository: [AGENTS.md](AGENTS.md) tells it to install the app, not build from source.

<details>
<summary>Prefer Terminal for step 2?</summary>

```sh
xattr -dr com.apple.quarantine /Applications/Bridge.app
```

</details>

## How projects are organized

Bridge splits each project into **components**: the parts it's built from, such as *Exams data*, *Review days* and *Light day cap* in a study planner. The local AI finds them from the project's history and writes a one-line description of each. The sidebar is just the **Overview** plus these components.

Your work is **sorted into components automatically**:

- **As you prompt.** Each prompt is filed into the component it's about, and Bridge opens that component. Prompting from a component's page keeps the work there.
- **For everything saved.** Chats, versions, findings and notes are filed by meaning within seconds of being saved.
- **Stable over time.** Components keep their names as the project grows; a new one is added only when work clearly fits none of them. You can move anything by hand, and it stays there.

Components are views, not copies: all prompts share one line of code, so the parts never drift apart. Work that fits no component appears under **General**.

## Where your work goes

- **Code:** every change a chat makes is committed, backed up to GitHub, and put into `main`. Your project folder follows when it has nothing uncommitted. Bridge asks first for repositories with deploy workflows, for projects marked code-only (`git config bridge.codeOnly true`), and when changes conflict.
- **Secrets:** each project gets `.bridge/secrets.env`, which Git ignores. Bridge tells Claude Code, Codex and Gemini (through `AGENTS.md`) to keep keys and tokens there. Secrets pasted into a prompt are hidden before a conversation is saved.
- **Memory:** the project's `memory/` folder holds Markdown and JSON for kept chats, findings, the overview, components and open questions, on your Mac.
- **AI usage:** the local AI (Ollama) runs on your Mac. **Prompt AI** uses the CLI you choose, which sends the prompt and selected context to that provider.
- **Permissions:** each AI runs with a short list of what it may do. Anything else it's refused shows above the message box: allow it once, or always for that project. Risky commands (like `rm` or `curl`) are only ever allowed exactly, once.
- **GitHub:** Bridge connects a project only to a new repository, an empty one, or one that already holds that project. It won't mix two projects.

## Build from source

For contributors. You need Git, Node.js 22.12 or newer, and a stable Rust toolchain.

```sh
git clone https://github.com/jviani5/bridge.git
cd bridge
npm ci
npm run tauri -- dev
```

To build the app: `npm run app`. To run the checks:

```sh
npm run build
cargo test --manifest-path src-tauri/Cargo.toml
```

---

**Tried Bridge?** [Share feedback, report a bug, or suggest a feature →](https://github.com/jviani5/bridge/issues/new?template=feedback.yml)

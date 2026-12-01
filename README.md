# Bridge

Bridge is a local-first macOS workspace for long-running projects with Claude Code, Codex, Gemini CLI, and Cursor’s CLI. It remembers what changed, what you already tried, and the evidence behind a decision. Ask a question about the project, follow the citation to the original work, and carry the relevant context into your next prompt.

> **Tried Bridge?** [Share feedback, report a bug, or suggest a feature →](https://github.com/jviani5/bridge/issues/new?template=feedback.yml)

## Where it helps

| Use case | Example |
| --- | --- |
| Resume a project after time away | Open the overview: what the project is, what changed since your last visit, and which questions are still open. |
| Avoid repeating an experiment | Ask “What did we try for the light-day cap?” and get the attempts in order, answered from saved memory on your Mac, with citations. While you write a prompt, **Tried before** shows earlier work like it. |
| Work on one part of a larger project | Your project is split into components, and every prompt is sorted into the one it’s about. See [How projects are organized](#how-projects-are-organized). |
| Bring back something you tried | Type “bring back what we tried about …”. Bridge finds it and restores only the files that work changed, as a new step, so later work elsewhere stays. |
| Switch between AIs | Pick any model your Claude Code or Codex CLI offers; the list updates itself when they add models. |
| Compare iterations | Ask for a chart; it shows in the chat and is saved with the project. |

## How projects are organized

Bridge splits each project into **components**: the parts it’s built from, such as *Exams data*, *Review days* and *Light day cap* in a study planner. The local AI finds them from the project’s history and writes a one-line description of each. The sidebar is just the **Overview** plus these components.

Your work is **sorted into components automatically**:

- **As you prompt.** Each prompt is filed into the component it’s about, and Bridge opens that component. Prompting from a component’s page keeps the work there. A prompt about something else starts its own part of the chat in the right place.
- **For everything saved.** Chats, versions, findings and notes are filed by meaning within seconds of being saved, so a component page shows everything done on that part, newest last, with the conversation for that part only.
- **Stable over time.** Components keep their names as the project grows; a new one is added only when work clearly fits none of them. You can move anything to another component by hand, and it stays there.

Components are views, not copies: all prompts share one line of code, so the parts never drift apart. Work that fits no component appears under **General**.

## Build and run on macOS

Prerequisites are Git, Node.js 22.12 or newer, a stable Rust toolchain with Cargo, and the Xcode Command Line Tools. Install the Command Line Tools with `xcode-select --install` if needed.

```sh
git clone https://github.com/jviani5/bridge.git
cd bridge
npm ci
npm run tauri -- dev
```

To build a standalone app:

```sh
npm run app
open src-tauri/target/release/bundle/macos/Bridge.app
```

The default macOS build is signed for local use and may ask for access to the folders you choose. Install and sign in to the CLI you want to use separately. For Gemini, install [Gemini CLI](https://geminicli.com/docs/get-started/installation/), open `gemini` in Terminal to sign in, and select **Gemini · Auto** in Bridge. Gemini runs with its sandbox and auto-edit mode. Shell operations that need approval may be unavailable in a non-interactive run. Bridge uses those CLIs for **Prompt AI**. For local search ranking, summaries, and routing, install Ollama and start it, then use Bridge’s local AI setup or pull the default models:

```sh
ollama pull qwen3:4b
ollama pull nomic-embed-text
```

## First project

1. Start a project or import a local project folder from the start screen. Check which files are in the folder before importing. If there is no Git history yet, Bridge can create a local starting commit.
2. Type in the box at the bottom. Questions about the project go to **Ask project** and are answered from saved memory and the project’s small text files, on your Mac with no AI usage; **Ask … instead** sends one on to your AI. Requests for work go to **Prompt AI** and are sorted into the component they’re about.
3. Each change says where it’s saved: this Mac, backed up to GitHub, or the main version. **Back up to GitHub** and **Make it the main version** appear when you point at it.
4. Use the overview’s open questions to pick the next test, and “bring back …” to return to something you tried.

## What Bridge stores

The workspace’s `memory/` folder contains Markdown and JSON for kept chats, findings, the project overview, components, and open or reviewed questions. Git holds code revisions. Saved visuals use separate local storage. Routine exchanges can stay temporary.

Local model features use Ollama on this Mac: labels, summaries, the overview, sorting work into components, and answers from memory. Quick steps never wait on a long local job; they fall back to keywords after a few seconds, and the sidebar shows when the local AI is busy. The full overview is rewritten only after enough new work, or when you ask. What the local AI works out (similarity vectors, answers) is cached, so Bridge gets faster as you use it. **Prompt AI** uses your chosen CLI, which sends the prompt and selected context to that provider. GitHub collaboration for the memory files is planned. This repository is a source checkout and contains no example market snapshots or private project history.

## Checks

```sh
npm run build
cargo test --manifest-path src-tauri/Cargo.toml
```

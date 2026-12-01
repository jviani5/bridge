# Bridge

Bridge is a local-first macOS workspace for long-running projects with Claude Code, Codex, Gemini CLI, and Cursor’s CLI. It remembers what changed, what you already tried, and the evidence behind a decision. Ask a question about the project, follow the citation to the original work, and carry the relevant context into your next prompt.

> **Tried Bridge?** [Share feedback, report a bug, or suggest a feature →](https://github.com/jviani5/bridge/issues/new?template=feedback.yml)

## Where it helps

| Use case | Example |
| --- | --- |
| Resume a project after time away | Open the overview to see what changed and which questions are still open. |
| Avoid repeating an experiment | Ask “Did we already try a volume filter?” and open the finding behind the answer. |
| Develop one part of a larger project | Use a component chat such as **Study schedule**. Bridge can route a draft there when it clearly matches related work. |
| Switch between AIs | Continue with a different model while keeping the same saved project context. |
| Compare iterations | Ask for a chart using locally available project data, review it in chat, and save it as evidence. |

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
2. Use **Prompt AI** to work on the project. Use **Ask project** to answer from saved memory. Open a component in the sidebar to browse its conversation and older related work.
3. Save a useful reply, result, or chart as a finding. Use the overview’s open questions to turn saved evidence into the next test.
4. Review changes before using an explicit publication action in an eligible GitHub-connected project.

## What Bridge stores

The workspace’s `memory/` folder contains Markdown and JSON for kept chats, findings, the project overview, components, and open or reviewed questions. Git holds code revisions. Saved visuals use separate local storage. Routine exchanges can stay temporary.

Local model features use Ollama on this Mac. **Prompt AI** uses your chosen CLI, which sends the prompt and selected context to that provider. GitHub collaboration for the memory files is planned. This repository is a source checkout and contains no example market snapshots or private project history.

## Checks

```sh
npm run build
cargo test --manifest-path src-tauri/Cargo.toml
```

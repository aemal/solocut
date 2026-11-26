# SoloCut

**A multi-camera video editor that cuts with AI.**

Film yourself with two or three cameras (phones work). Drop the clips in a folder. SoloCut syncs every angle on your clap, lets you switch cameras with one key, and can pick your best take of every sentence with AI. Then it renders the final video from your 4K originals, with captions if you want them.

I built SoloCut for my own videos, because editing three angles by hand took me hours. Now it takes minutes.

![SoloCut editor](docs/screenshots/editor.webp)

> **Want to build tools like this with AI?** I'm Aemal Sayer. I teach founders, executives and teams to build real products with AI agents, hands-on. I have trained more than 10,000 people in AI in person.
>
> - **[AI workshops](https://aemalsayer.com/workshops)**: build your AI-native company in one weekend, in Berlin or online.
> - **[Free live masterclasses](https://aemalsayer.com/events/upcoming)**: AI employees, agent harnesses, your first app with Claude Code.
> - **[Scholarships](https://aemalsayer.com/scholarships)**: can't afford a seat? Apply.
> - Say hi on **[LinkedIn](https://linkedin.com/in/aemal)**. If SoloCut saves you time, a star on this repo helps me.

## What it looks like

| | |
|---|---|
| ![Cut list](docs/screenshots/cut-list.webp) **Your cut.** Every take you marked, with scene, length and angles. Tick, reorder, trim and play only the cut. | ![AI cut](docs/screenshots/ai-cut.webp) **AI cut.** AI picks the best takes and adds B-rolls. Then refine the cut by chatting with it. |

## Run

SoloCut runs on a Mac. Built with Electron, Next.js and HeroUI.

```bash
npm install
npm run dev     # Next dev server + Electron with hot reload
npm start       # static build, then Electron
```

Requires `ffmpeg` and `ffprobe` (Homebrew: `brew install ffmpeg`). The AI cut also uses `whisper-cpp` (`brew install whisper-cpp`).

Not into terminals? Open the Claude desktop app, go to the Code tab, choose any folder and say: *"Install SoloCut from https://github.com/aemal/solocut-app for me, with ffmpeg and whisper-cpp, and start it. Explain each step."*

On launch it opens the last folder you used. **Open folder** picks another one. A footage folder looks like:

```
<footage>/raw/camera1/*.MOV
<footage>/raw/camera2/*.MOV
<footage>/raw/camera3/*.MOV
```

Clap once at the start of every take, where all cameras can hear it.

## How it works

1. **Scenes.** Clips from different cameras that started recording within 90 s of each other are grouped into one scene.
2. **Clap sync.** On first open, each scene is aligned to the reference camera (camera 1). The app finds the loudest transient (the clap), cross-correlates the onset envelopes, then refines the match to the sample. You can nudge any camera by ±1 frame or re-detect.
3. **Proxies.** 540p H.264 proxies are written to `<footage>/.solocut/proxies` so three angles play smoothly. The final render always uses the original 4K files.
4. **Voice track.** Pick which camera's audio you hear and render. It is set per version and defaults to camera 1.
5. **Angles.** Click a camera tile (or press 1/2/3) at any time, playing or paused. Each click adds a switch at the playhead to the version's angle track, and the main viewer follows that track on playback.
6. **Cuts.** Press `I` and `O` to mark a segment. Mark every take of a sentence, then untick the ones you don't want, reorder them, or trim by dragging their edges on the timeline (or with `[` and `]`).
7. **Play the cut** (`P`). Plays only the ticked segments, in order and across scenes, with your angle switches applied.
8. **Versions.** Each version has its own cut list, angle track and voice choice. **Duplicate** a version to try another take.
9. **Render.** ffmpeg renders each segment from the originals: the video comes from the angle cameras and the audio continuously from the voice camera, with 15 ms fades at each join. It then concatenates the segments into `<footage>/exports/<version>-<quality>-<timestamp>.mp4`. Next to the video it writes an `.edit.json` holding the exact edit list used.

Everything is saved automatically to `<footage>/solocut-project.json`.

## AI cut

The **AI cut** tab next to the cut list builds a version for you:

1. **Transcribe locally.** whisper.cpp (`brew install whisper-cpp`) transcribes the voice camera of every scene with the `large-v3-turbo-q5_0` model (downloaded once to `~/Library/Application Support/SoloCut/models`). DTW token timing places each word, and each word is then tightened to the voiced audio so pauses show up. Runs with `-mc 0` so retakes are not skipped or looped. Transcripts are cached in `<footage>/.solocut/transcripts/` and show as captions on the viewer.
2. **OpenAI key.** Checked against OpenAI, then stored in the macOS Keychain (service `SoloCut`, account `openai-api-key`). Only the main process reads it.
3. **Pick the best takes.** The transcript, split into utterances at pauses with whisper confidence, goes to the chosen OpenAI model (default `gpt-5`). It rebuilds the script, picks the best take of every line by language alone, and gives the first and last words of each take, so restarts inside an utterance are trimmed. Self-talk and other speakers are left out. Long pauses inside a take are cut.

The result is a new version, "AI cut N", with a reason for every pick. Its cameras are random: Camera 1 carries the cut and the other cameras cut in for a few seconds in shuffled order, wherever they have footage. **Shuffle** re-rolls the cameras of any version. Everything stays editable by hand.

**Refine with AI.** Under the steps, a chat for the active version: each message sends the transcript, the current cut (with your manual edits) and the conversation, and the AI returns the revised cut and a short reply. Undo restores the previous cut.

**Burned-in captions.** The render panel's *Burn in captions* toggle puts the transcript on the export, timed to the words. Every export with a transcript also gets an `.srt` next to it.

## B-rolls

Ask for B-rolls in the same chat ("add a B-roll of my product screenshots when I talk about the app", "make the second one punchier", "remove the last B-roll"). The AI writes each one as a [HyperFrames](https://hyperframes.heygen.com) composition (HTML + GSAP, pinned `hyperframes@0.8.217`) in a clean brand style, using images from a library folder: by default your Pictures folder (change it in the B-rolls panel).

- Two kinds. **In scene** (the default): graphics live in the shot. Elements marked `data-layer="behind"` (big words, framed photos on the wall) sit behind the speaker and `data-layer="front"` ones (lower thirds, callouts) in front. On export SoloCut cuts the speaker out with an Apple Vision person matte (`electron/personmatte.swift`, compiled on first use with `xcrun swiftc`) and stacks: cut, behind layer, speaker, front layer, captions. The AI gets the speaker's position and how bright the wall is behind them, measured per scene. The main camera holds while an in-scene B-roll plays. **Full frame**: a card that covers the shot. The live preview shows in-scene graphics flat; *Preview depth* renders just that moment with the cut-out.
- A B-roll starts where a phrase is spoken, so it moves with its take when the cut is reordered; one whose take leaves the cut is shown as *Not in the cut*.
- The viewer previews it live over the video; the cut ruler marks it in orange.
- On export each B-roll is rendered to MP4 by HyperFrames (needs Node 22+ and Chrome; telemetry is switched off) and laid over the cut full frame with a short fade. Captions go on top.
- Compositions live in `<footage>/.solocut/brolls/<id>/`.

For tests, `SOLOCUT_AI_PLAN=plan.json` replaces the OpenAI call with a prepared answer. Tests that need a key must also set `SOLOCUT_KEYCHAIN_SERVICE` (e.g. `SoloCut-test`) so they never overwrite the real one.

## Keys

| Key | Action |
| --- | --- |
| Space | Play / pause |
| 1-9 | Switch to that camera (recorded at the playhead) |
| I / O | Mark in / out (creates a segment) |
| P | Play the cut / exit cut preview |
| [ / ] | Set the selected segment's in / out to the playhead |
| ← / → | Step one frame (Shift: 1 s) |
| J / L | Jump back / forward 5 s |
| ⌫ | Delete the selected segment |
| Esc | Clear the in point / exit cut preview |

## Smoke test

```bash
npm run build && npm run smoke -- /tmp/solocut-shots
```

---

Made by [Aemal Sayer](https://aemalsayer.com). I run hands-on [AI workshops](https://aemalsayer.com/workshops) and [free masterclasses](https://aemalsayer.com/events/upcoming) for founders, executives and teams. Come build with me.

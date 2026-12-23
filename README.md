# opencode-desktop-tps

A small [OpenCode Desktop](https://opencode.ai/docs/) GUI plugin that shows a
live tokens-per-second badge in the session header, so you can see how fast a
model is actually generating.

The pill shows a **live** estimate while the model streams and the **exact**
provider-reported speed once each step finishes. Hover it for the live or
average speed and the peak speed.

```
● 42.7 tok/s        while streaming
● 31.2 tok/s avg    after the step ends
```

The dot is green at >= 40 tok/s, amber at >= 15, red below that, and grey once
the step has finished. In a narrow window the pill collapses to just the number.

## Requirements

- OpenCode Desktop with GUI plugin support (plugin contract `1.22` or newer).
  GUI plugins are experimental and may change between releases.
- No build step and no Node.js install are needed to use the plugin.
- Node.js 20+ only if you want to run the type checker yourself.

The legacy Electron bundle (`v0.1.0`) is no longer loaded by current OpenCode
Desktop releases. Use this version on the Rust-based desktop app.

## Install

1. Clone the repository somewhere permanent:

   ```bash
   git clone https://github.com/xTombstoneActual/opencode-desktop-tps.git ~/opencode-desktop-tps
   ```

2. Add the directory to your **global** config, `~/.config/opencode/opencode.jsonc`
   (`%USERPROFILE%\.config\opencode\opencode.jsonc` on Windows):

   ```jsonc
   {
     "$schema": "https://opencode.ai/config.json",
     "plugins": ["/home/you/opencode-desktop-tps"]
   }
   ```

   On Windows use forward slashes:

   ```jsonc
   "plugins": ["C:/Users/you/opencode-desktop-tps"]
   ```

3. The package's `./gui-experimental` export points at `gui/plugin.toml`, so
   OpenCode Desktop loads the plugin folder directly. The first time it runs
   (and again after you edit its files) the app asks to enable it, listing
   where it came from and the capabilities it requests (this plugin requests
   none). After that, manage it under **Settings > Extensions > Plugins**,
   where there is an on/off switch and a **Reload** button.

## How it measures

- **Live:** UTF-8 bytes of `session.text.delta` + `session.reasoning.delta`,
  divided by ~4 bytes per token, summed over the last 3 seconds. If deltas stop
  arriving the estimate decays to zero within the window.
- **Exact:** on `session.step.ended`, the provider's
  `tokens.output + tokens.reasoning`, divided by the time from
  `session.step.first-token` to `session.step.streamed` (when the provider
  stream ends, before the step's tools run). Both ends are stamped as the
  events arrive. If the provider count is missing, the live estimate is used.

Events come from every connected server through
`Server.OnEvent(..., { server: "*" })`, so the badge follows server restarts and
sessions on added servers without polling. The badge is drawn with declarative
`ui.*` nodes in the `session.header` slot and rebuilt only when its figures or
the interface language change.

## Develop

```bash
npm install
npm run typecheck
```

There is no build step: the app strips types, lowers JSX and loads the `gui/`
folder directly. Save a file to hot-reload in a development build (or start
with `--plugin-hot`), or press **Reload** in settings.

The layout follows the OpenCode GUI plugin docs:

- `gui/plugin.toml` - manifest (id, version, contract `1.22`)
- `gui/init.js` - window half: event subscriptions and the header badge
- `gui/tps-tracker.js` - rolling-window tracker
- `gui/locales/en.json` - translated labels
- `gui/tsconfig.json` - editor and CI types for the plugin folder

`package.json` maps `./gui-experimental` to `gui/plugin.toml` and publishes the
`gui/` folder.

## Limitations

- Live speed is an estimate, not a count: ~4 bytes per token is close for English
  and code, slightly optimistic for CJK text.
- Exact speed counts `output + reasoning`. Providers report those separately, and
  some include reasoning in `output`, so the figure can differ slightly from
  another client's.
- Per-session statistics live in memory for the window session and reset when
  the app or plugin restarts.
- The badge appears once tokens start flowing; a step that is still waiting for
  its first token shows nothing (or the previous step's average if there was
  one).

## How this was built

Built with AI assistance: an AI coding agent wrote most of the code, with a
human directing the design, testing it against real sessions and reviewing the
changes before publishing. Treat it accordingly - the measurements are simple
and the source is small enough to read end to end in a few minutes.

## License

[MIT](LICENSE)

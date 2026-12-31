# EZQ architecture

EZQ creates named PipeWire sinks. Each sink has its own parametric EQ and plays to one hardware output.

    app -> [EZQ sink] -> ezq_eq LADSPA plugin (filter-chain) -> hardware output

## Rules

- Plain ES modules. No framework, bundler or npm runtime dependency. Electron comes from nixpkgs through `flake.nix`.
- Sinks outlive the window. Each is a `pipewire -c <conf>` process in the systemd user template `ezq-sink@<id>.service`, enabled so it returns at login.
- PipeWire's builtin biquads clear their history on every change, which clicks. `native/ezq_eq.c` smooths parameters and keeps history.
- Playback never moves to another output on its own. A missing output means status `waiting`.
- The system default output changes only when the user asks.

- Units and confs hold no Nix store path. The plugin is copied to `$XDG_DATA_HOME/ezq`, and the unit runs the system's `pipewire`, so a garbage collection cannot break a sink.
- EasyEffects takes over streams of class `Stream/Output/Audio`. EZQ playback has the class `Stream/Output/Audio/Internal`, which EasyEffects ignores and WirePlumber links.
- The app runs while a window is open or an agent is connected. Without both it ends, and the sinks keep playing.
- Every change goes through `Actions`, whoever asks for it, so the action log has all of them.
- The EQ in the main process is the truth, and it has one undo history per sink for the window and all agents.
- A new name or target restarts the sink process. Streams that the user pinned to the sink are pinned again.

## Layout

| Path | Owner | Content |
|---|---|---|
| `native/ezq_eq.c` | engine | LADSPA stereo EQ, 10 bands |
| `src/shared/eq.js` | engine | limits, defaults, `sanitizeEq`, filter response math matching the plugin |
| `src/shared/presets.js` | engine | built-in presets |
| `src/shared/history.js` | engine | undo steps, and which edits form one |
| `src/main/*` | engine | Electron main, preload, store, PipeWire, spectrum |
| `src/main/actions.js`, `log.js` | agents | the one way to change something, and the log of it |
| `src/main/view.js` | agents | what the window shows |
| `src/main/mcp.js` | agents | the MCP protocol on a Unix socket |
| `src/main/tools.js`, `schema.js` | agents | the tools and the check of their arguments |
| `src/main/bridge.js` | agents | the command `ezq-mcp` |
| `src/renderer/*` | UI | window content; `mock.js` stands in for `window.ezq` in a browser |
| `test/*` | both | `node --test` |
| `flake.nix`, `package.json` | engine | package, desktop entry, dev shell |

## Data

    Band   { id: string, type: 'peak'|'lowshelf'|'highshelf'|'lowpass'|'highpass'|'notch',
             freq: 20..20000 Hz, gain: -24..24 dB, q: 0.1..18, channel: 'both'|'left'|'right', on: boolean }
    Eq     { preamp: -24..12 dB, bypass: boolean, bands: Band[] }   // at most 10 bands
    Sink   { id: string, name: string, color: '#rrggbb', target: string, targetLabel: string,
             enabled: boolean, preset: string|null, eq: Eq,
             status: 'running'|'waiting'|'off'|'error', error: string|null,    // from here on runtime only
             seq: number,                      // of the last window edit that the engine has
             rev: number,                      // counts EQ changes by others than the window
             canUndo: boolean, canRedo: boolean }
    Output { name: string, label: string, kind: 'bluetooth'|'usb'|'hdmi'|'analog' }  // hardware sinks only
    Preset { name: string, builtin: boolean, eq: Eq }               // applying a preset copies preamp and bands
    State  { sinks: Sink[], presets: Preset[], outputs: Output[],
             defaultSinkId: string|null, easyEffects: boolean,
             defaultOutput: string|null,      // real output that is, or was, the system default
             problem: string|null }           // a failed start or save, as text for the user
    Action { n: number, time: string, source: 'window'|'system'|'agent:<name>', action: string,
             sink?: { id, name }, details: object, error?: string }

`src/shared/eq.js` exports `LIMITS`, `BAND_TYPES`, `newBand(partial)`, `flatEq()`, `sanitizeEq(eq)`,
`bandResponse(band, freqs, rate = 48000)` and `eqResponse(eq, freqs, channel, rate = 48000)` (dB arrays; channel is 'left'|'right'; includes preamp; bypass gives 0). `bandResponse` ignores `on` and `channel`.

## `window.ezq` (preload)

    getState(): Promise<State>
    onState(cb): unsubscribe            // full State after any change. After setEq from this window only when canUndo or canRedo changed
    createSink({ name, target }): Promise<Sink>
    updateSink(id, { name?, target?, enabled?, color? }): Promise<void>
    deleteSink(id): Promise<void>
    setEq(id, eq, preset, { key, seq, rev }): void  // called freely while dragging; main coalesces and always applies the last value
                                          // key: edits with the same key form one undo step; null stands alone
                                          // seq: Sink.seq + 1, so the window can tell an old State from a new one
                                          // rev: Sink.rev of the EQ that was edited, so main can merge
    undo(id), redo(id): Promise<void>     // the new EQ arrives as State; rejected when there is no step
    setDefault(id | null): Promise<void>  // null restores the previous choice, or no choice
    savePreset(name, eq): Promise<void>   // overwrites a user preset; built-in names are refused
    deletePreset(name): Promise<void>
    setAnalyzer(ids: string[]): void      // sinks to capture; [] stops
    onSpectrum(cb): unsubscribe           // { id, db: number[] } ~30/s, 192 log-spaced points 20 Hz..20 kHz, dBFS, before EQ
    viewChanged({ sinkId, bandId, range, hidden: ids }, call): void  // after every change of the view. call: the number
                                          // of the onSetView that this answers, null when no hand was in it, else undefined
    onSetView(cb): unsubscribe            // cb({ sinkId?, bandId?, range?, hidden? }, call): an agent changes the view
    onNotice(cb): unsubscribe             // cb(text): something that the user did could not be kept

Rejected promises carry a message the UI can show as is.

## Two editors of one sink

The window applies its own edits at once and counts them in `seq`. The engine stores the last `seq` it got and sends it back in State. A State with a lower `seq` than the window's is older than the window's last edit, so the window keeps its EQ. Any other State wins, with the edits of agents in it.

The window sends whole EQs, and many per second in a drag, so its edits often cross an agent's on the way. `rev` counts the changes by others. When an edit comes with an old `rev`, the engine finds out what the window changed since then and applies only that (`src/main/merge.js`), then sends State. Both edits stay and both sides end equal. When both change the same value, the last one counts. When both add a band and only one slot is free, the band of the window is dropped. The user gets a notice, and the log an entry with an error.

An agent edit ends the undo step of a drag. The drag goes on as a second step and a second log entry.

## Agents

    MCP client <-stdio-> ezq-mcp <-$XDG_RUNTIME_DIR/ezq/mcp.sock-> app

- `ezq-mcp` copies bytes. When no app listens, it starts `ezq --background`, which opens no window, and waits for the socket. The directory of the socket has mode 0700. There is no TCP port.
- The server speaks MCP 2026-07-28, where each request stands alone, and the versions from 2024-11-05 to 2025-11-25, which start with `initialize`.
- A tool that fails gives `isError: true` with the message of the engine. Wrong arguments are refused with the reason, never adjusted.
- To add an action to the window, add it to `Actions` and `tools.js` too. `test/tools.test.js` fails otherwise.
- `ActionLog` keeps the last 1000 actions in `$XDG_STATE_HOME/ezq/actions.json`. A drag is one entry. When it changes after someone could have read it, it gets a new number, so numbers can have gaps. The log reserves numbers in its file before it uses them, so a crash never makes a number come twice.
- `get_actions` says `actions_lost` when entries after `since` can be gone, because more than 1000 followed or the app crashed. It says `truncated` when the answer reached 1 MB and has fewer entries than asked.
- `system` entries are changes that EZQ sees and nobody asked it for: the status of a sink, and the system output. What an action causes, such as the system output that moves when its sink is turned off, is in the details of the action.
- A menu or dialog must keep the id of the sink it was opened for. An agent can select another sink while it is open.

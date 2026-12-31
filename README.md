# EZQ

EZQ makes named audio sinks for PipeWire. Each sink has its own parametric EQ and plays to one output that you choose.
Send an app to a sink with your usual volume control, or make the sink the system default.

- 10 bands per sink: peak, low and high shelf, low-pass, high-pass, notch. Each band can act on both channels, left, or right.
- Changes apply while audio plays, without clicks.
- Sinks run as systemd user services. They keep playing when the window is closed, and return at login.
- When an output disappears, its sink waits. It never moves to another output.

## Run

    nix run .

To install it, add `packages.<system>.ezq` of this flake to your system or Home Manager packages.

Changing a sink's name or output restarts that sink. Its audio can reach the default output for a moment while it restarts.

If EasyEffects runs too, it still processes apps that play to the system default. Set such an app to an EZQ sink directly to skip EasyEffects.

## Agents

EZQ has an MCP server. An agent can do everything that the window offers: create and change sinks, edit EQs, use presets, undo, measure the spectrum and control the window. It can also read a log of every action by you, by agents and by the system, and follow it live.

Add `ezq-mcp` to an MCP client as a stdio server. In Claude Code:

    claude mcp add ezq -- nix run /path/to/ezq#ezq-mcp

If EZQ is installed, the command is `ezq-mcp`. It starts EZQ without a window when it does not run. You and the agent can edit the same sink at the same time, and share one undo history. Closing the window leaves EZQ running until the last agent disconnects.

Any program that runs as your user can use the server. No other user and no network can reach it.

## Develop

    nix develop
    npm start
    npm test
    npm run --silent mcp   # ezq-mcp of this checkout

The audio tests start their own PipeWire in a temporary directory. They do not touch your session.
`docs/architecture.md` describes the parts.

## Files

| Path | Content |
|---|---|
| `~/.config/ezq/state.json` | sinks and presets |
| `~/.config/ezq/sinks/<id>.conf` | PipeWire configuration of one sink |
| `~/.config/systemd/user/ezq-sink@.service` | the service template |
| `~/.local/share/ezq/ezq_eq.so` | copy of the EQ plugin |
| `~/.cache/ezq` | window cache |
| `~/.local/state/ezq/actions.json` | the last 1000 actions |
| `$XDG_RUNTIME_DIR/ezq/mcp.sock` | socket for agents, while EZQ runs |

## Uninstall

Delete your sinks in the app, or stop their services:

    for f in ~/.config/ezq/sinks/*.conf; do
      systemctl --user disable --now "ezq-sink@$(basename "$f" .conf).service"
    done

Then remove the files and the package:

    rm -r ~/.config/ezq ~/.local/share/ezq ~/.local/state/ezq ~/.cache/ezq ~/.config/systemd/user/ezq-sink@.service
    systemctl --user daemon-reload

# t3-display Hyprland plugin

Gives agents their own headless monitors inside the user's Hyprland session and drives the windows on them without touching the user's cursor or keyboard focus.

Every command refuses outputs that aren't named `T3-<id>`, so an agent can never act on the user's own screens.

## Build and load

The plugin only loads into the exact Hyprland it was built against. On NixOS, `<nixpkgs>` must be the channel your Hyprland comes from.

```sh
nix-build native/hyprland-display
hyprctl plugin load "$(readlink -f result)/lib/t3-display.so"
```

A crash inside a plugin takes down the whole Hyprland session. Run the end-to-end test (below) before loading a change into a session you are working in.

## Commands

All commands are dispatchers: `hyprctl dispatch t3display:<command> <args>`. Coordinates are logical pixels relative to the display's top-left corner.

| Command  | Arguments                                   | Effect                                                                    |
| -------- | ------------------------------------------- | ------------------------------------------------------------------------- |
| `create` | `T3-<id>,WxH[@HZ][,SCALE]`                  | Adds a headless output on its own workspace, far from the user's screens  |
| `resize` | `T3-<id>,WxH[@HZ][,SCALE]`                  | Changes its mode                                                          |
| `remove` | `T3-<id>`                                   | Removes it; fails while windows are open, then restores the user's cursor |
| `claim`  | `T3-<id>,PID`                               | Windows of PID and its descendants open on the display                    |
| `click`  | `T3-<id>,x,y[,left\|right\|middle[,count]]` | Clicks the window under the point; it becomes the keyboard target         |
| `scroll` | `T3-<id>,x,y,clicks`                        | Wheel clicks; positive scrolls down                                       |
| `drag`   | `T3-<id>,x1,y1,x2,y2`                       | Left-button drag inside the window under the start point                  |
| `type`   | `T3-<id>,text`                              | Types into the last clicked window, else the newest one                   |
| `key`    | `T3-<id>,MODS,KEY`                          | One key with modifiers, e.g. `T3-a1,CTRL SHIFT,t` or `T3-a1,,Return`      |

Start agent apps held (e.g. blocked on a pipe), `claim` their PID, then let them run: their windows, including later dialogs and popups, open on the display without taking focus. A start time recorded with the claim stops a recycled PID from inheriting it. `T3_DISPLAY=T3-<id>` in the environment is a fallback for apps that keep `/proc/<pid>/environ` intact; Chromium does not.

## What it changes in Hyprland

- **Seat focus is leased.** After an injection the target surface keeps the seat's pointer and keyboard focus, because apps open menus and run shortcuts asynchronously. A click also hands the window keyboard focus, like a real click. The user's next real input returns focus before it is delivered.
- **Typing waits for focus to settle.** Apps such as Chromium drop keys that arrive in the same instant as keyboard focus, so keys for a window that doesn't hold focus yet are sent 150 ms after it gets it.
- **No popup grabs for agent apps.** An xdg_popup grab would route the user's keyboard into the agent's menu, so menus from apps on a display get none.
- **Agent windows stay activated**, since some apps refuse menus in inactive windows.
- **Rules survive reloads.** The display's monitor and workspace rules are re-added after `hyprctl reload` and dropped on `remove`.

## Testing

`test/run.sh` builds the plugin and a throwaway headless NixOS VM (KVM, no window) that runs its own Hyprland from your Nix store, then drives the whole lifecycle in it: create, claimed and env-routed apps, pointer and keyboard input, a menu open while the "user" types, resize, `hyprctl reload`, and remove. Each step checks that the stand-in user window kept focus and the cursor never moved. Set `T3_DISPLAY_VM_KEEP=1` to leave the VM running for debugging.

For quick input experiments in a nested Hyprland instead: headless outputs can fail to allocate buffers there (seen on NVIDIA), so set `T3_DISPLAY_TEST_OUTPUT=WAYLAND-1` in the nested compositor's environment to let the input commands target its window output instead. Never set it in a real session.

# Agent display

An agent display is a screen of the agent's own: a virtual monitor in your Hyprland session where an agent in a thread can open apps, click, scroll, drag, type, and take screenshots. You watch it live in T3 Code. Your cursor, keyboard focus, and screens stay yours: the agent's windows and dialogs open only on its display, and its menus can't take your typing.

It works when the T3 Code server runs inside a Hyprland session (the desktop app, or `t3` started from a terminal in that session) and the t3-display Hyprland plugin is loaded. Elsewhere the agent tools stay hidden, and the Agent display tab says what's missing.

## Set it up

1. Install `grim`, which captures the display.
2. Build the plugin from a T3 Code checkout and load it. It has to be built for the exact Hyprland you run; on NixOS, build it with the same channel your system uses.

   ```sh
   nix-build native/hyprland-display
   hyprctl plugin load "$(readlink -f result)/lib/t3-display.so"
   ```

   To load it at every login, add `plugin = /path/to/t3-display.so` to your Hyprland config. A crashing plugin ends your Hyprland session, so reload your config or log out to recover if something goes wrong.

## Use it

Ask an agent to do something that needs a GUI app, such as "open chromium on your display and check the sign-in page" or "use GIMP on your display to crop this image". The agent opens its display (1280×800 unless it picks a size), starts the app, and works through screenshots and input.

- The **Agent display** tab opens in the right panel when the agent opens a display. You can also open it from **Open a surface** (`A`) or the command palette (**Open agent display**).
- **Thread details** shows a thumbnail while the thread has a display. Click it to watch.
- The view is watch-only. **Close display** closes the agent's apps and removes the display.
- Archiving or deleting the thread closes its display too, and so does stopping the T3 Code server.

Browsers that an agent starts on its display get a profile of their own, so they never share your sessions, cookies, or open windows.

## Good to know

- While the agent acts, the app you're in can briefly look unfocused. Your next key press or mouse movement gives it back before the input arrives, so nothing you type is lost.
- Copy and paste inside the agent's apps uses the same clipboard as yours.
- Notifications from the agent's apps appear in your notification area.

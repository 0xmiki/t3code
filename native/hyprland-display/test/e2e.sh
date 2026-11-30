#!/usr/bin/env bash
# Runs inside the test VM (see run.sh). Usage: e2e.sh /nix/store/...-t3-display/lib/t3-display.so
# Kitty on Virtual-1 stands in for the user: it holds Hyprland's focus and the cursor rests at
# 300,300 the whole time. Every step checks that neither moved.
set -uo pipefail

PLUGIN=$1
PAGE=/tmp/shared/page.html
D=T3-e2e-1
H="hyprctl -i 0"
export XDG_RUNTIME_DIR=/run/user/$(id -u) WAYLAND_DISPLAY=wayland-1

failures=0
section() { echo "== $1"; }
# check DESCRIPTION COMMAND... — passes when the command succeeds.
check() {
  local description=$1
  shift
  if "$@"; then
    echo "  ok    $description"
  else
    echo "  FAIL  $description"
    failures=$((failures + 1))
  fi
}
# Retries a command for up to ~10 s.
eventually() {
  for _ in $(seq 1 40); do
    "$@" && return 0
    sleep 0.25
  done
  return 1
}
equals() {
  [ "$1" = "$2" ] && return 0
  echo "        expected '$2', got '$1'"
  return 1
}

dispatch() { $H dispatch "$1"; }
accepted() { equals "$(dispatch "$1")" ok; }
refused() { [ "$(dispatch "$1")" != ok ]; }
focused() { $H activewindow -j | jq -r .class; }
cursor() { $H cursorpos | tr -d ' '; }
workspaces() { $H workspaces -j | jq -c '[.[] | select(.name | startswith("T3-") | not) | {(.name): .monitor}] | add'; }
monitor() { $H monitors -j | jq -c --arg d "$D" '.[] | select(.name == $d)'; }
monitor_mode() { monitor | jq -r '"\(.width)x\(.height) \(.activeWorkspace.name)"'; }
monitor_x() { monitor | jq -r '.x // empty'; }
on_display() { $H clients -j | jq --arg d "$D" '[.[] | select(.workspace.name == $d)] | length'; }
all_visible() { [ "$($H clients -j | jq --arg d "$D" '[.[] | select(.workspace.name == $d and .visible != true)] | length')" = 0 ]; }
window_on_display() { $H clients -j | jq -e --arg d "$D" --arg t "$1" '.[] | select(.title == $t and .workspace.name == $d)' > /dev/null; }
page() { $H clients -j | jq -r '[.[] | select(.title | startswith("t3d "))][0].title[4:] // "{}"'; }
page_has() { equals "$(page | jq -c "$1")" "$2"; }
display_gone() { [ -z "$(monitor)" ]; }
user_untouched() { check "user focus and cursor unchanged" equals "$(focused) $(cursor)" "kitty 300,300"; }

# Starts a command held on a pipe, claims its PID for the display, then lets it run, so the
# first window can't race the claim. This is how the T3 server launches agent apps.
launch_claimed() {
  local fifo
  fifo=$(mktemp -u)
  mkfifo "$fifo"
  setsid sh -c 'read _ < "$0"; exec "$@"' "$fifo" "$@" > /dev/null 2>&1 &
  check "claim the app's PID" accepted "t3display:claim $D,$!"
  echo go > "$fifo"
  rm -f "$fifo"
}

section "setup"
for _ in $(seq 1 120); do # Hyprland may still be starting
  [ "$(focused 2> /dev/null)" = kitty ] && break
  sleep 0.5
done
check "plugin loads" equals "$($H plugin load "$PLUGIN")" ok
dispatch "focuswindow class:kitty" > /dev/null
dispatch "movecursor 300 300" > /dev/null
BEFORE=$(workspaces)
user_untouched

section "create"
check "create $D" accepted "t3display:create $D,1280x800"
mode_is() { equals "$(monitor_mode)" "$1"; }
check "display is 1280x800 on its own workspace" eventually mode_is "1280x800 $D"
check "display is out of the pointer's reach" test "$(monitor_x)" -ge 10000
check "user's workspaces unchanged" equals "$(workspaces)" "$BEFORE"
check "a reused name is refused" refused "t3display:create $D,1280x800"
check "names must start with T3-" refused "t3display:create agent,1280x800"
check "input to the user's monitor is refused" refused "t3display:click Virtual-1,10,10"
user_untouched

section "apps open on the display"
launch_claimed chromium --user-data-dir=/tmp/e2e-chromium --ozone-platform=wayland --no-first-run \
  --no-default-browser-check --app="file://$PAGE"
page_loaded() { [ "$(page)" != "{}" ]; }
eventually page_loaded
sleep 1
check "Chromium opens on the display" equals "$(on_display)" 1
check "windows on the display are drawn (not stuck mid-fade)" eventually all_visible
user_untouched

section "pointer input (Chromium)"
for command in "click $D,120,65" "click $D,120,65,left,2" "click $D,120,65,right" "scroll $D,190,240,3" "drag $D,48,341,290,341"; do
  check "$command" accepted "t3display:$command"
  sleep 0.3 # an agent waits for each tool result
done
sleep 1
check "clicks, double click, right click" page_has "[.clicks, .dbl, .right]" "[3,1,1]"
check "scroll and drag" page_has "[.scroll > 0, .range > 50]" "[true,true]"
user_untouched

# Chromium 149 takes no typed text in this VM even from a real virtual keyboard (wtype), so
# typing is checked in a GTK entry; it prints what was typed when Return is pressed.
section "keyboard input (GTK)"
launch_claimed sh -c "GSK_RENDERER=cairo zenity --entry --title=e2e-entry > /tmp/entry.out"
check "the entry dialog opens on the display" eventually window_on_display e2e-entry
sleep 1
read -r EX EY EW < <($H clients -j | jq -r '.[] | select(.title == "e2e-entry") | "\(.at[0]) \(.at[1]) \(.size[0])"')
check "click the dialog" accepted "t3display:click $D,$((EX - $(monitor_x) + EW / 2)),$((EY + 20))"
sleep 0.3
check "type into it" accepted "t3display:type $D,Hello, VM 123"
sleep 0.3
wtype -k Shift_L # the user touches their keyboard, which takes focus back
check "type again after the user took focus back" accepted "t3display:type $D, again"
sleep 0.3
check "press Return" accepted "t3display:key $D,,Return"
entry_done() { [ "$(cat /tmp/entry.out 2> /dev/null)" = "Hello, VM 123 again" ]; }
check "every typed character arrived" eventually entry_done
user_untouched

section "windows the agent's app opens later"
dispatch "t3display:click $D,120,470" > /dev/null
two_windows() { [ "$(on_display)" = 2 ]; } # Chromium plus its new window; the entry dialog is gone
check "window.open lands on the display" eventually two_windows
check "every window on the display is drawn" eventually all_visible
user_untouched

section "apps opened while the user has a fullscreen window"
dispatch "fullscreen 0" > /dev/null # the user's focused window goes fullscreen
launch_claimed kitty --title e2e-behind-fullscreen
check "the app opens on the display" eventually window_on_display e2e-behind-fullscreen
sleep 1
check "and is drawn, not hidden as if behind the user's fullscreen window" eventually all_visible
dispatch "fullscreen 0" > /dev/null
user_untouched

section "menus and the user's keyboard"
dispatch "exec env T3_DISPLAY=$D GSK_RENDERER=cairo zenity --forms --title=e2e-menu --add-combo=Pick --combo-values='alpha|bravo|charlie' > /tmp/zenity.out" > /dev/null
check "a GTK dialog with only T3_DISPLAY set opens on the display" eventually window_on_display e2e-menu
sleep 1
read -r ZX ZY < <($H clients -j | jq -r '.[] | select(.title == "e2e-menu") | "\(.at[0]) \(.at[1])"')
X=$((ZX - $(monitor_x)))
Y=$ZY
dispatch "t3display:click $D,$((X + 174)),$((Y + 132))" > /dev/null
sleep 1
wtype "typed by the user"$'\n'
sleep 1
check "the user's typing reaches their window while the agent's menu is open" \
  equals "$(cat /tmp/user-typed 2> /dev/null)" "typed by the user"
dispatch "t3display:click $D,$((X + 120)),$((Y + 255))" > /dev/null
grim -o "$D" /tmp/shared/menu-picked.png
dispatch "t3display:click $D,$((X + 216)),$((Y + 202))" > /dev/null # OK
sleep 1
grim -o "$D" /tmp/shared/menu-confirmed.png
picked() { [ "$(cat /tmp/zenity.out 2> /dev/null)" = charlie ]; }
check "the agent picks an option in its menu" eventually picked
user_untouched

section "plugin reload"
check "the plugin unloads with a display open" equals "$($H plugin unload "$PLUGIN")" ok
check "and loads again, taking the display back over" equals "$($H plugin load "$PLUGIN")" ok
user_untouched

section "resize and reload"
check "resize to 1600x900" accepted "t3display:resize $D,1600x900"
sleep 1
check "display is 1600x900" eventually mode_is "1600x900 $D"
X_BEFORE=$(monitor_x)
$H reload > /dev/null
sleep 1.5
check "size survives hyprctl reload" equals "$(monitor_mode)" "1600x900 $D"
check "position survives hyprctl reload" equals "$(monitor_x)" "$X_BEFORE"
user_untouched

section "remove"
check "remove is refused while windows are open" refused "t3display:remove $D"
no_windows() { [ "$(on_display)" = 0 ]; }
# Like the T3 server: a polite close first, then a forced one for apps that ignore it (kitty).
for verb in closewindow killwindow; do
  for address in $($H clients -j | jq -r --arg d "$D" '.[] | select(.workspace.name == $d) | .address'); do
    dispatch "$verb address:$address" > /dev/null
  done
  eventually no_windows && break
done
check "the display's windows close" eventually no_windows
check "remove succeeds" accepted "t3display:remove $D"
check "the display is gone" eventually display_gone
check "user's workspaces are as they started" equals "$(workspaces)" "$BEFORE"
user_untouched
check "plugin unloads" equals "$($H plugin unload "$PLUGIN")" ok

echo
if [ "$failures" -gt 0 ]; then
  echo "$failures check(s) failed"
  exit 1
fi
echo "all checks passed"

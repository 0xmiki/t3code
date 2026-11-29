// Input for windows on agent displays, delivered straight to their surfaces through the seat.
// The user's cursor never moves and Hyprland's focused window never changes.
#include "Display.hpp"

#include <hyprland/src/desktop/state/FocusState.hpp>
#include <hyprland/src/desktop/view/Popup.hpp>
#include <hyprland/src/desktop/view/Window.hpp>
#include <hyprland/src/devices/IKeyboard.hpp>
#include <hyprland/src/event/EventBus.hpp>
#include <hyprland/src/helpers/Monitor.hpp>
#include <hyprland/src/helpers/time/Time.hpp>
#include <hyprland/src/managers/SeatManager.hpp>
#include <hyprland/src/managers/eventLoop/EventLoopManager.hpp>
#include <hyprland/src/managers/eventLoop/EventLoopTimer.hpp>
#include <hyprland/src/managers/input/InputManager.hpp>
#include <hyprland/src/plugins/HookSystem.hpp>
#include <hyprland/src/protocols/XDGShell.hpp>
#include <hyprland/src/protocols/core/Compositor.hpp>

#include <linux/input-event-codes.h>
#include <xkbcommon/xkbcommon.h>

using namespace T3Display;

namespace {
    std::vector<CHyprSignalListener> g_listeners;
    CFunctionHook*                   g_grabHook = nullptr;

    // After an injection the agent's surface keeps the seat's focus, because apps finish menus
    // and shortcuts asynchronously. The user's next real input takes it back before delivery.
    bool         g_pointerLease  = false;
    bool         g_keyboardLease = false;
    PHLWINDOWREF g_keyboardTarget;

    void endLease() {
        if (g_keyboardLease) {
            g_keyboardLease = false;
            g_keyboardTarget.reset();
            g_pSeatManager->setKeyboardFocus(Desktop::focusState()->surface());
            g_pSeatManager->sendKeyboardMods(g_pInputManager->getModsFromAllKBs(), 0, 0, 0);
        }
        if (g_pointerLease) {
            g_pointerLease = false;
            g_pInputManager->simulateMouseMovement();
        }
    }

    uint32_t nowMs() {
        return Time::millis(Time::steadyNow());
    }

    struct STarget {
        PHLWINDOW              window;
        SP<CWLSurfaceResource> surface;
        Vector2D               local;
    };

    // The window and surface (popup, subsurface or main) under a point on a display.
    std::optional<STarget> targetAt(const PHLMONITOR& monitor, const Vector2D& global) {
        if (g_pCompositor->getMonitorFromVector(global) != monitor)
            return std::nullopt;
        const auto window =
            g_pCompositor->vectorToWindowUnified(global, Desktop::View::RESERVED_EXTENTS | Desktop::View::INPUT_EXTENTS | Desktop::View::ALLOW_FLOATING);
        if (!window || window->m_monitor != monitor)
            return std::nullopt;
        if (window->m_isX11)
            return STarget{window, window->wlSurface()->resource(), global - window->m_realPosition->goal()};
        Vector2D   local;
        const auto surface = g_pCompositor->vectorWindowToSurface(global, window, local);
        if (!surface)
            return std::nullopt;
        return STarget{window, surface, local};
    }

    // Display-local logical coordinates to a global point, if inside the display.
    std::optional<Vector2D> parsePoint(const PHLMONITOR& monitor, const std::string& x, const std::string& y) {
        try {
            const Vector2D local{std::stod(x), std::stod(y)};
            if (local.x < 0 || local.y < 0 || local.x >= monitor->m_size.x || local.y >= monitor->m_size.y)
                return std::nullopt;
            return monitor->m_position + local;
        } catch (...) { return std::nullopt; }
    }

    struct SPointerCommand {
        PHLMONITOR monitor;
        STarget    target;
    };

    std::variant<SPointerCommand, SDispatchResult> pointerCommand(const std::vector<std::string>& parts) {
        const auto monitor = displayMonitor(parts[0]);
        if (!monitor)
            return fail("no such display");
        const auto point = parsePoint(monitor, parts[1], parts[2]);
        if (!point)
            return fail("point is outside the display");
        const auto target = targetAt(monitor, *point);
        if (!target)
            return fail("no window at that point");
        return SPointerCommand{monitor, *target};
    }

    template <typename F>
    void withPointerAt(const STarget& target, F send) {
        activate(target.window);
        g_pSeatManager->setPointerFocus(target.surface, target.local);
        send(nowMs());
        g_pointerLease = true;
    }

    struct SKeyStroke {
        xkb_keycode_t keycode;
        bool          shift;
    };

    // A key and shift level in the active layout that produces the keysym.
    std::optional<SKeyStroke> strokeFor(xkb_keymap* keymap, xkb_keysym_t keysym) {
        const auto min = xkb_keymap_min_keycode(keymap), max = xkb_keymap_max_keycode(keymap);
        for (int level = 0; level < 2; level++) {
            for (xkb_keycode_t keycode = min; keycode <= max; keycode++) {
                const xkb_keysym_t* syms  = nullptr;
                const int           count = xkb_keymap_key_get_syms_by_level(keymap, keycode, 0, level, &syms);
                for (int i = 0; i < count; i++) {
                    if (syms[i] == keysym)
                        return SKeyStroke{keycode, level == 1};
                }
            }
        }
        return std::nullopt;
    }

    // Gives the window the seat's keyboard focus, like a click on it would.
    void focusKeyboard(const PHLWINDOW& window) {
        activate(window);
        g_pSeatManager->setKeyboardFocus(window->wlSurface()->resource());
        g_keyboardLease  = true;
        g_keyboardTarget = window;
    }

    bool holdsKeyboard(const PHLWINDOW& window) {
        return g_keyboardLease && g_keyboardTarget.lock() == window;
    }

    void deliverStrokes(const PHLWINDOW& window, const std::vector<SKeyStroke>& strokes, uint32_t extraMods) {
        const auto keyboard = g_pSeatManager->m_keyboard.lock();
        if (!keyboard || !window->m_isMapped)
            return;
        if (!holdsKeyboard(window))
            focusKeyboard(window);
        const auto shiftIndex = xkb_keymap_mod_get_index(keyboard->m_xkbKeymap, XKB_MOD_NAME_SHIFT);
        const auto shiftMask  = shiftIndex == XKB_MOD_INVALID ? 0u : (1u << shiftIndex);
        auto       time       = nowMs();
        for (const auto& stroke : strokes) {
            g_pSeatManager->sendKeyboardMods(extraMods | (stroke.shift ? shiftMask : 0), 0, 0, 0);
            g_pSeatManager->sendKeyboardKey(time, stroke.keycode - 8, WL_KEYBOARD_KEY_STATE_PRESSED);
            g_pSeatManager->sendKeyboardKey(time + 1, stroke.keycode - 8, WL_KEYBOARD_KEY_STATE_RELEASED);
            time += 2;
        }
        g_pSeatManager->sendKeyboardMods(0, 0, 0, 0);
    }

    struct SPendingStrokes {
        PHLWINDOWREF            window;
        std::vector<SKeyStroke> strokes;
        uint32_t                extraMods = 0;
    };
    std::vector<SPendingStrokes> g_pending;
    SP<CEventLoopTimer>          g_pendingTimer;

    // Apps such as Chromium drop keys that arrive in the same instant as keyboard focus, so a
    // window that doesn't hold focus yet gets it now and its keys a moment later.
    constexpr auto FOCUS_SETTLE = std::chrono::milliseconds(150);

    SDispatchResult sendStrokes(const PHLWINDOW& window, const std::vector<SKeyStroke>& strokes, uint32_t extraMods) {
        if (!g_pSeatManager->m_keyboard.lock())
            return fail("no keyboard");
        if (holdsKeyboard(window) && g_pending.empty()) {
            deliverStrokes(window, strokes, extraMods);
            return {};
        }
        if (!holdsKeyboard(window))
            focusKeyboard(window);
        g_pending.push_back({window, strokes, extraMods});
        if (!g_pendingTimer) {
            g_pendingTimer = makeShared<CEventLoopTimer>(
                FOCUS_SETTLE,
                [](SP<CEventLoopTimer> self, void*) {
                    auto batches = std::move(g_pending);
                    g_pending.clear();
                    g_pEventLoopManager->removeTimer(self);
                    g_pendingTimer.reset();
                    for (const auto& batch : batches) {
                        if (const auto target = batch.window.lock())
                            deliverStrokes(target, batch.strokes, batch.extraMods);
                    }
                },
                nullptr);
            g_pEventLoopManager->addTimer(g_pendingTimer);
        }
        return {};
    }

    uint32_t decodeUtf8(const std::string& text, size_t& i) {
        const unsigned char lead  = text[i];
        const int           extra = lead < 0x80 ? 0 : (lead >> 5) == 0x6 ? 1 : (lead >> 4) == 0xE ? 2 : 3;
        uint32_t            cp    = extra == 0 ? lead : lead & (0x3F >> extra);
        for (int k = 1; k <= extra && i + k < text.size(); k++)
            cp = (cp << 6) | (text[i + k] & 0x3F);
        i += extra + 1;
        return cp;
    }

    // xdg_popup grabs take the whole seat's keyboard and pointer. A menu opened by an app on an
    // agent display must not take the user's typing, so it gets no grab.
    using FnAddOrStartGrab = void (*)(void*, SP<CXDGPopupResource>);
    void hkAddOrStartGrab(void* thisptr, SP<CXDGPopupResource> popup) {
        const auto xdg     = popup ? popup->m_surface.lock() : nullptr;
        const auto surface = xdg ? xdg->m_surface.lock() : nullptr;
        if (surface) {
            for (const auto& window : g_pCompositor->m_windows) {
                if (window->m_isMapped && window->wlSurface() && window->wlSurface()->resource() &&
                    window->wlSurface()->resource()->client() == surface->client() && onDisplay(window))
                    return;
            }
        }
        ((FnAddOrStartGrab)g_grabHook->m_original)(thisptr, popup);
    }
}

// t3display:click T3-<id>,x,y[,left|right|middle[,count]]
SDispatchResult T3Display::click(std::string args) {
    const auto parts = splitArgs(args, 5);
    if (parts.size() < 3)
        return fail("expected NAME,x,y[,button[,count]]");
    auto command = pointerCommand(parts);
    if (auto* error = std::get_if<SDispatchResult>(&command))
        return *error;
    const auto& [monitor, target] = std::get<SPointerCommand>(command);
    const auto  name              = parts.size() > 3 ? parts[3] : "left";
    const auto  button            = name == "right" ? BTN_RIGHT : name == "middle" ? BTN_MIDDLE : BTN_LEFT;
    const int   count             = parts.size() > 4 ? std::clamp(std::atoi(parts[4].c_str()), 1, 3) : 1;
    setKeyboardWindow(monitor->m_name, target.window);
    if (!holdsKeyboard(target.window))
        focusKeyboard(target.window);
    withPointerAt(target, [&](uint32_t time) {
        g_pSeatManager->sendPointerMotion(time, target.local);
        g_pSeatManager->sendPointerFrame();
        for (int i = 0; i < count; i++) {
            g_pSeatManager->sendPointerButton(time, button, WL_POINTER_BUTTON_STATE_PRESSED);
            g_pSeatManager->sendPointerFrame();
            g_pSeatManager->sendPointerButton(time, button, WL_POINTER_BUTTON_STATE_RELEASED);
            g_pSeatManager->sendPointerFrame();
        }
    });
    return {};
}

// t3display:scroll T3-<id>,x,y,clicks (positive scrolls down)
SDispatchResult T3Display::scroll(std::string args) {
    const auto parts = splitArgs(args, 4);
    if (parts.size() != 4)
        return fail("expected NAME,x,y,clicks");
    auto command = pointerCommand(parts);
    if (auto* error = std::get_if<SDispatchResult>(&command))
        return *error;
    const auto& target = std::get<SPointerCommand>(command).target;
    const int   clicks = std::clamp(std::atoi(parts[3].c_str()), -50, 50);
    const int   sign   = clicks > 0 ? 1 : -1;
    withPointerAt(target, [&](uint32_t time) {
        g_pSeatManager->sendPointerMotion(time, target.local);
        g_pSeatManager->sendPointerFrame();
        for (int i = 0; i < std::abs(clicks); i++) {
            g_pSeatManager->sendPointerAxis(time, WL_POINTER_AXIS_VERTICAL_SCROLL, 15.0 * sign, sign, 120 * sign, WL_POINTER_AXIS_SOURCE_WHEEL,
                                            WL_POINTER_AXIS_RELATIVE_DIRECTION_IDENTICAL);
            g_pSeatManager->sendPointerFrame();
        }
    });
    return {};
}

// t3display:drag T3-<id>,x1,y1,x2,y2 — inside the surface under the start point.
SDispatchResult T3Display::drag(std::string args) {
    const auto parts = splitArgs(args, 5);
    if (parts.size() != 5)
        return fail("expected NAME,x1,y1,x2,y2");
    auto command = pointerCommand(parts);
    if (auto* error = std::get_if<SDispatchResult>(&command))
        return *error;
    const auto& [monitor, target] = std::get<SPointerCommand>(command);
    const auto to                 = parsePoint(monitor, parts[3], parts[4]);
    if (!to)
        return fail("end point is outside the display");
    const auto delta = *to - (monitor->m_position + Vector2D{std::stod(parts[1]), std::stod(parts[2])});
    withPointerAt(target, [&](uint32_t time) {
        g_pSeatManager->sendPointerMotion(time, target.local);
        g_pSeatManager->sendPointerFrame();
        g_pSeatManager->sendPointerButton(time, BTN_LEFT, WL_POINTER_BUTTON_STATE_PRESSED);
        g_pSeatManager->sendPointerFrame();
        constexpr int STEPS = 20;
        for (int i = 1; i <= STEPS; i++) {
            time += 8;
            g_pSeatManager->sendPointerMotion(time, target.local + delta * (double(i) / STEPS));
            g_pSeatManager->sendPointerFrame();
        }
        g_pSeatManager->sendPointerButton(time, BTN_LEFT, WL_POINTER_BUTTON_STATE_RELEASED);
        g_pSeatManager->sendPointerFrame();
    });
    return {};
}

// t3display:type T3-<id>,text — to the window the agent last clicked on the display.
SDispatchResult T3Display::type(std::string args) {
    const auto parts = splitArgs(args, 2);
    if (parts.size() != 2)
        return fail("expected NAME,text");
    const auto monitor = displayMonitor(parts[0]);
    if (!monitor)
        return fail("no such display");
    const auto window   = keyboardWindow(monitor);
    const auto keyboard = g_pSeatManager->m_keyboard.lock();
    if (!window)
        return fail("no window on the display");
    if (!keyboard)
        return fail("no keyboard");
    std::vector<SKeyStroke> strokes;
    const auto&             text = parts[1];
    for (size_t i = 0; i < text.size();) {
        const auto cp     = decodeUtf8(text, i);
        const auto keysym = cp == '\n' ? XKB_KEY_Return : cp == '\t' ? XKB_KEY_Tab : xkb_utf32_to_keysym(cp);
        const auto stroke = strokeFor(keyboard->m_xkbKeymap, keysym);
        if (!stroke)
            return fail(std::format("U+{:04X} is not on the keyboard layout", cp));
        strokes.push_back(*stroke);
    }
    return sendStrokes(window, strokes, 0);
}

// t3display:key T3-<id>,MODS,KEY — e.g. "T3-a1,CTRL SHIFT,t" or "T3-a1,,Return".
SDispatchResult T3Display::key(std::string args) {
    const auto parts = splitArgs(args, 3);
    if (parts.size() != 3)
        return fail("expected NAME,MODS,KEY");
    const auto monitor = displayMonitor(parts[0]);
    if (!monitor)
        return fail("no such display");
    const auto window   = keyboardWindow(monitor);
    const auto keyboard = g_pSeatManager->m_keyboard.lock();
    if (!window)
        return fail("no window on the display");
    if (!keyboard)
        return fail("no keyboard");
    const auto keysym = xkb_keysym_from_name(parts[2].c_str(), XKB_KEYSYM_CASE_INSENSITIVE);
    if (keysym == XKB_KEY_NoSymbol)
        return fail("unknown key");
    const auto stroke = strokeFor(keyboard->m_xkbKeymap, keysym);
    if (!stroke)
        return fail("key is not on the keyboard layout");
    uint32_t mods = 0;
    for (const auto& [modName, xkbName] :
         std::vector<std::pair<std::string, const char*>>{{"SHIFT", XKB_MOD_NAME_SHIFT}, {"CTRL", XKB_MOD_NAME_CTRL}, {"ALT", XKB_MOD_NAME_ALT}, {"SUPER", XKB_MOD_NAME_LOGO}}) {
        if (parts[1].find(modName) == std::string::npos)
            continue;
        const auto index = xkb_keymap_mod_get_index(keyboard->m_xkbKeymap, xkbName);
        if (index != XKB_MOD_INVALID)
            mods |= 1u << index;
    }
    return sendStrokes(window, {*stroke}, mods);
}

void T3Display::initInput() {
    auto& input = Event::bus()->m_events.input;
    g_listeners.push_back(input.mouse.move.listen([](Vector2D, Event::SCallbackInfo&) { endLease(); }));
    g_listeners.push_back(input.mouse.button.listen([](IPointer::SButtonEvent, Event::SCallbackInfo&) { endLease(); }));
    g_listeners.push_back(input.mouse.axis.listen([](IPointer::SAxisEvent, Event::SCallbackInfo&) { endLease(); }));
    g_listeners.push_back(input.keyboard.key.listen([](IKeyboard::SKeyEvent, Event::SCallbackInfo&) { endLease(); }));

    for (const auto& match : HyprlandAPI::findFunctionsByName(handle, "addOrStartGrab")) {
        if (match.demangled.contains("CXDGShellProtocol::addOrStartGrab")) {
            g_grabHook = HyprlandAPI::createFunctionHook(handle, match.address, (void*)&hkAddOrStartGrab);
            break;
        }
    }
    if (!g_grabHook || !g_grabHook->hook())
        throw std::runtime_error("[t3-display] could not hook xdg popup grabs");
}

void T3Display::exitInput() {
    // A timer firing after unload would call into unmapped code.
    if (g_pendingTimer)
        g_pEventLoopManager->removeTimer(g_pendingTimer);
    g_pendingTimer.reset();
    g_pending.clear();
    endLease();
    g_listeners.clear();
}

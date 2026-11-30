// Display lifecycle: create, resize and remove T3-* headless outputs, keep their rules alive
// across config reloads, and keep the user's session exactly as it was around them.
#include "Display.hpp"

#include <hyprland/src/config/shared/monitor/MonitorRuleManager.hpp>
#include <hyprland/src/config/shared/workspace/WorkspaceRuleManager.hpp>
#include <hyprland/src/desktop/Workspace.hpp>
#include <hyprland/src/desktop/view/Window.hpp>
#include <hyprland/src/event/EventBus.hpp>
#include <hyprland/src/helpers/MiscFunctions.hpp>
#include <hyprland/src/helpers/Monitor.hpp>
#include <hyprland/src/layout/target/Target.hpp>
#include <hyprland/src/managers/input/InputManager.hpp>
#include <hyprland/src/protocols/XDGShell.hpp>

#include <aquamarine/backend/Backend.hpp>

#include <cmath>
#include <fstream>
#include <sstream>
#include <map>

using namespace T3Display;

namespace {
    // Displays sit to the right of every real screen with a gap wider than any display, so the
    // user's pointer can never slide onto one and two displays never touch.
    constexpr double GAP = 10000;

    struct SDisplay {
        Config::CMonitorRule rule;
        // Workspace -> monitor before creation, to undo anything the new output pulls over.
        std::map<WORKSPACEID, std::string> userWorkspaces;
    };

    std::map<std::string, SDisplay>     g_displays;
    std::map<std::string, PHLWINDOWREF> g_keyboardWindows;
    struct SClaim {
        std::string display;
        uint64_t    startTime = 0;
    };
    std::map<int64_t, SClaim> g_claims;

    // Start time from /proc/<pid>/stat, so a recycled PID never inherits a claim.
    uint64_t processStartTime(int64_t pid) {
        std::ifstream stat(std::format("/proc/{}/stat", pid));
        std::string   line;
        if (!std::getline(stat, line) || line.rfind(')') == std::string::npos)
            return 0;
        std::istringstream fields(line.substr(line.rfind(')') + 2));
        std::string        field;
        for (int i = 3; i <= 22 && fields >> field; i++) {
            if (i == 22)
                return std::stoull(field);
        }
        return 0;
    }
    std::vector<CHyprSignalListener> g_listeners;
    std::optional<Vector2D>          g_cursorToRestore;

    struct SMode {
        Vector2D size;
        float    refresh = 60;
        float    scale   = 1;
    };

    // "WxH[@HZ]" plus an optional scale.
    std::optional<SMode> parseMode(const std::string& mode, const std::string& scale) {
        int   width = 0, height = 0;
        float refresh = 60;
        if (std::sscanf(mode.c_str(), "%dx%d@%f", &width, &height, &refresh) < 2)
            return std::nullopt;
        SMode out{{double(width), double(height)}, refresh, 1};
        if (!scale.empty()) {
            try {
                out.scale = std::stof(scale);
            } catch (...) { return std::nullopt; }
        }
        if (width < 320 || height < 240 || width > 7680 || height > 4320 || refresh < 1 || refresh > 240 || out.scale < 1 || out.scale > 3)
            return std::nullopt;
        return out;
    }

    Config::CWorkspaceRule workspaceRule(const std::string& name) {
        Config::CWorkspaceRule rule;
        const auto             id = getWorkspaceIDNameFromString("name:" + name);
        rule.m_workspaceString    = "name:" + name;
        rule.m_workspaceName      = id.name;
        rule.m_workspaceId        = id.isAutoIDd ? WORKSPACE_INVALID : id.id;
        rule.m_monitor            = name;
        rule.m_isDefault          = true;
        rule.m_gapsIn             = Config::CCssGapData(0);
        rule.m_gapsOut            = Config::CCssGapData(0);
        rule.m_noBorder           = true;
        rule.m_noRounding         = true;
        rule.m_noShadow           = true;
        rule.m_decorate           = false;
        return rule;
    }

    // The rule managers can only add or clear, so drop ours by rebuilding the list without it.
    void dropWorkspaceRule(const std::string& name) {
        std::vector<Config::CWorkspaceRule> kept;
        for (const auto& rule : Config::workspaceRuleMgr()->getAllWorkspaceRules()) {
            if (rule.m_workspaceString != "name:" + name)
                kept.push_back(rule);
        }
        Config::workspaceRuleMgr()->clear();
        for (auto& rule : kept)
            Config::workspaceRuleMgr()->add(std::move(rule));
    }

    void applyRules(const std::string& name, const SDisplay& display) {
        auto monitorRule = display.rule;
        Config::workspaceRuleMgr()->replaceOrAdd(workspaceRule(name));
        Config::monitorRuleMgr()->add(std::move(monitorRule));
    }

    std::map<WORKSPACEID, std::string> workspaceMonitors() {
        std::map<WORKSPACEID, std::string> out;
        for (const auto& ws : g_pCompositor->getWorkspaces()) {
            const auto workspace = ws.lock();
            if (workspace && workspace->m_monitor && !isDisplayName(workspace->m_monitor->m_name))
                out[workspace->m_id] = workspace->m_monitor->m_name;
        }
        return out;
    }

    // A new output can claim workspaces Hyprland remembers for its name. Send any back.
    void restoreUserWorkspaces(const SDisplay& display, const PHLMONITOR& monitor) {
        for (const auto& [id, monitorName] : display.userWorkspaces) {
            const auto workspace = g_pCompositor->getWorkspaceByID(id);
            const auto home      = g_pCompositor->getMonitorFromName(monitorName);
            if (workspace && home && workspace->m_monitor == monitor)
                g_pCompositor->moveWorkspaceToMonitor(workspace, home);
        }
    }

    // Processes claimed for a display, and everything they spawn, open their windows there.
    // Environment alone isn't enough: Chromium overwrites /proc/<pid>/environ.
    PHLMONITOR targetDisplayFor(const PHLWINDOW& window) {
        int64_t pid = window->getPID();
        for (int depth = 0; pid > 1 && depth < 32; depth++) {
            if (const auto it = g_claims.find(pid); it != g_claims.end() && it->second.startTime == processStartTime(pid))
                return displayMonitor(it->second.display);
            pid = getPPIDof(pid);
        }
        const auto env = window->getEnv();
        const auto it  = env.find("T3_DISPLAY");
        return it == env.end() ? nullptr : displayMonitor(it->second);
    }

    void centerOn(const PHLWINDOW& window, const PHLMONITOR& monitor) {
        if (!window->m_isFloating || !window->m_target)
            return;
        auto       box     = window->m_target->position();
        const auto display = CBox{monitor->m_position, monitor->m_size};
        if (!box.intersection(display).empty())
            return;
        box.x = monitor->m_position.x + std::max(0.0, (monitor->m_size.x - box.w) / 2);
        box.y = monitor->m_position.y + std::max(0.0, (monitor->m_size.y - box.h) / 2);
        window->m_target->setPositionGlobal(box);
    }
}

void T3Display::activate(const PHLWINDOW& window) {
    if (!window || window->m_isX11)
        return;
    const auto xdg      = window->m_xdgSurface.lock();
    const auto toplevel = xdg ? xdg->m_toplevel.lock() : nullptr;
    if (toplevel)
        toplevel->setActive(true);
}

void T3Display::setKeyboardWindow(const std::string& display, const PHLWINDOW& window) {
    g_keyboardWindows[display] = window;
}

// The window the agent last clicked on this display, else the newest window on it.
PHLWINDOW T3Display::keyboardWindow(const PHLMONITOR& monitor) {
    if (const auto it = g_keyboardWindows.find(monitor->m_name); it != g_keyboardWindows.end()) {
        const auto window = it->second.lock();
        if (window && window->m_isMapped && window->m_monitor == monitor)
            return window;
    }
    PHLWINDOW newest;
    for (const auto& window : g_pCompositor->m_windows) {
        if (window->m_isMapped && window->m_monitor == monitor && window->m_workspace == monitor->m_activeWorkspace)
            newest = window;
    }
    return newest;
}

// t3display:create T3-<id>,WxH[@HZ][,SCALE]
SDispatchResult T3Display::create(std::string args) {
    const auto parts = splitArgs(args, 3);
    if (parts.size() < 2)
        return fail("expected NAME,WxH[@HZ][,SCALE]");
    const auto& name = parts[0];
    if (!isDisplayName(name))
        return fail("display names look like T3-<id>");
    if (g_displays.contains(name) || g_pCompositor->getMonitorFromName(name))
        return fail("a display with that name already exists; use a fresh name");
    const auto mode = parseMode(parts[1], parts.size() > 2 ? parts[2] : "");
    if (!mode)
        return fail("mode must be WxH[@HZ] between 320x240 and 7680x4320, scale 1-3");

    double right = 0;
    for (const auto& monitor : g_pCompositor->m_realMonitors)
        right = std::max(right, monitor->m_position.x + monitor->m_size.x);
    for (const auto& [_, display] : g_displays)
        right = std::max(right, display.rule.m_offset.x + display.rule.m_resolution.x);

    SDisplay display;
    display.rule.m_name        = name;
    display.rule.m_resolution  = mode->size;
    display.rule.m_refreshRate = mode->refresh;
    display.rule.m_scale       = mode->scale;
    display.rule.m_offset      = Vector2D{std::ceil(right + GAP), 0.0};
    display.userWorkspaces     = workspaceMonitors();

    // Rules first: the output must come up on its own workspace, never one of the user's.
    applyRules(name, display);
    g_displays[name] = display;

    for (const auto& impl : g_pCompositor->m_aqBackend->getImplementations()) {
        if (impl->type() == Aquamarine::AQ_BACKEND_HEADLESS && impl->createOutput(name))
            return {};
    }
    g_displays.erase(name);
    dropWorkspaceRule(name);
    std::erase_if(Config::monitorRuleMgr()->allMut(), [&](const auto& rule) { return rule.m_name == name; });
    return fail("Hyprland's headless backend did not create the output");
}

// t3display:resize T3-<id>,WxH[@HZ][,SCALE]
SDispatchResult T3Display::resize(std::string args) {
    const auto parts = splitArgs(args, 3);
    if (parts.size() < 2)
        return fail("expected NAME,WxH[@HZ][,SCALE]");
    const auto it = g_displays.find(parts[0]);
    if (it == g_displays.end())
        return fail("no such display");
    const auto mode = parseMode(parts[1], parts.size() > 2 ? parts[2] : "");
    if (!mode)
        return fail("mode must be WxH[@HZ] between 320x240 and 7680x4320, scale 1-3");
    it->second.rule.m_resolution  = mode->size;
    it->second.rule.m_refreshRate = mode->refresh;
    it->second.rule.m_scale       = mode->scale;
    auto rule                     = it->second.rule;
    Config::monitorRuleMgr()->add(std::move(rule));
    // Rules apply on the next frame, and an idle headless output may not draw one.
    if (const auto monitor = g_pCompositor->getMonitorFromName(parts[0]))
        g_pCompositor->scheduleFrameForMonitor(monitor);
    return {};
}

// t3display:claim T3-<id>,PID — windows of PID and its descendants open on the display.
SDispatchResult T3Display::claim(std::string args) {
    const auto parts = splitArgs(args, 2);
    if (parts.size() != 2 || !g_displays.contains(parts[0]))
        return fail("expected an existing display and a PID");
    int64_t pid = 0;
    try {
        pid = std::stoll(parts[1]);
    } catch (...) { return fail("PID must be a number"); }
    if (pid <= 1)
        return fail("PID must be a number");
    const auto startTime = processStartTime(pid);
    if (startTime == 0)
        return fail("no such process");
    std::erase_if(g_claims, [](const auto& claim) { return claim.second.startTime != processStartTime(claim.first); });
    g_claims[pid] = {parts[0], startTime};
    return {};
}

// t3display:remove T3-<id>. Close the display's windows first: Hyprland moves whatever is left
// on a removed output onto the user's screen.
SDispatchResult T3Display::remove(std::string args) {
    const auto& name = args;
    if (!isDisplayName(name))
        return fail("display names look like T3-<id>");
    const auto monitor = g_pCompositor->getMonitorFromName(name);
    if (monitor) {
        size_t open = 0;
        for (const auto& window : g_pCompositor->m_windows) {
            if (window->m_isMapped && window->m_monitor == monitor)
                open++;
        }
        if (open > 0)
            return fail(std::format("{} window(s) are still open on the display", open));
    }
    if (!monitor && !g_displays.contains(name))
        return fail("no such display");

    g_displays.erase(name);
    g_keyboardWindows.erase(name);
    std::erase_if(g_claims, [&](const auto& claim) { return claim.second.display == name; });
    dropWorkspaceRule(name);
    std::erase_if(Config::monitorRuleMgr()->allMut(), [&](const auto& rule) { return rule.m_name == name; });
    if (!monitor || !monitor->m_createdByUser)
        return {};

    // Removing an output warps the cursor to the middle of the remaining screen; put it back.
    g_cursorToRestore = g_pInputManager->getMouseCoordsInternal();
    monitor->m_output->destroy();
    return {};
}

void T3Display::initDisplays() {
    auto& bus = Event::bus()->m_events;

    // Reloading the plugin keeps the displays that exist; take them back over as they are.
    for (const auto& monitor : g_pCompositor->m_realMonitors) {
        if (!monitor->m_createdByUser || !isDisplayName(monitor->m_name))
            continue;
        SDisplay display;
        display.rule.m_name        = monitor->m_name;
        display.rule.m_resolution  = monitor->m_pixelSize;
        display.rule.m_refreshRate = monitor->m_refreshRate;
        display.rule.m_scale       = monitor->m_scale;
        display.rule.m_offset      = monitor->m_position;
        g_displays[monitor->m_name] = display;
        applyRules(monitor->m_name, display);
    }

    g_listeners.push_back(bus.monitor.added.listen([](PHLMONITOR monitor) {
        const auto it = g_displays.find(monitor->m_name);
        if (it != g_displays.end())
            restoreUserWorkspaces(it->second, monitor);
    }));

    g_listeners.push_back(bus.monitor.removed.listen([](PHLMONITOR monitor) {
        if (!isDisplayName(monitor->m_name) || !g_cursorToRestore)
            return;
        g_pCompositor->warpCursorTo(*g_cursorToRestore, true);
        g_cursorToRestore.reset();
    }));

    // A reload clears every rule and re-reads the user's config; bring ours back before the
    // scheduled monitor reload, or the display falls back to the catch-all monitor rule.
    g_listeners.push_back(bus.config.reloaded.listen([] {
        for (const auto& [name, display] : g_displays)
            applyRules(name, display);
        for (const auto& monitor : g_pCompositor->m_monitors)
            g_pCompositor->scheduleFrameForMonitor(monitor);
    }));

    // Windows from processes launched with T3_DISPLAY=<name> (including later dialogs) open on
    // that display, before the layout places them or focus moves.
    g_listeners.push_back(bus.window.openEarly.listen([](PHLWINDOW window) {
        if (onDisplay(window))
            return;
        const auto monitor = targetDisplayFor(window);
        if (!monitor || !monitor->m_activeWorkspace)
            return;
        window->m_monitor        = monitor;
        window->m_workspace      = monitor->m_activeWorkspace;
        window->m_noInitialFocus = true;
    }));

    g_listeners.push_back(bus.window.open.listen([](PHLWINDOW window) {
        if (!onDisplay(window))
            return;
        centerOn(window, window->m_monitor.lock());
        activate(window);
    }));

    // Agent displays skip animations: a fade an idle headless output never finishes leaves a
    // window mapped but drawn at alpha 0, and screenshots would catch frames mid-fade.
    g_listeners.push_back(bus.render.pre.listen([](PHLMONITOR monitor) {
        if (displayMonitor(monitor->m_name))
            settle(monitor);
    }));
}

void T3Display::settle(const PHLMONITOR& monitor) {
    const auto workspace = monitor->m_activeWorkspace;
    if (!workspace)
        return;
    if (workspace->m_alpha->isBeingAnimated() || workspace->m_alpha->value() != 1.F)
        workspace->m_alpha->setValueAndWarp(1.F);
    if (workspace->m_renderOffset->isBeingAnimated() || workspace->m_renderOffset->value() != Vector2D{})
        workspace->m_renderOffset->setValueAndWarp(Vector2D{});
    for (const auto& window : g_pCompositor->m_windows) {
        if (!window->m_isMapped || window->m_fadingOut || window->m_workspace != workspace)
            continue;
        window->m_alpha.forEach([](auto, auto& alpha) {
            if (alpha->isBeingAnimated())
                alpha->warp();
        });
        // Mapping hides a new window behind a fullscreen window on the workspace it first
        // picked, the user's, even after the plugin moved it here; recompute it for this one.
        auto&      fullscreenAlpha = window->alpha(Desktop::View::WINDOW_ALPHA_FULLSCREEN);
        const auto shown           = window->isBlockedByFullscreen() ? 0.F : 1.F;
        if (fullscreenAlpha->value() != shown || fullscreenAlpha->goal() != shown) {
            fullscreenAlpha->setValueAndWarp(shown);
            window->updateFullscreenInputState();
        }
        if (window->m_realPosition->isBeingAnimated())
            window->m_realPosition->warp();
        if (window->m_realSize->isBeingAnimated())
            window->m_realSize->warp();
    }
}

void T3Display::exitDisplays() {
    g_listeners.clear();
}

#pragma once

#include <hyprland/src/Compositor.hpp>
#include <hyprland/src/plugins/PluginAPI.hpp>

#include <optional>
#include <string>
#include <vector>

// Agent displays are headless outputs named T3-<id>. Every command refuses any other output,
// so an agent can never act on the user's own screens.
inline constexpr std::string_view DISPLAY_PREFIX = "T3-";

namespace T3Display {
    inline HANDLE handle = nullptr;

    std::vector<std::string> splitArgs(const std::string& args, size_t maxParts);
    SDispatchResult          fail(const std::string& error);
    bool                     isDisplayName(const std::string& name);
    PHLMONITOR               displayMonitor(const std::string& name);
    bool                     onDisplay(const PHLWINDOW& window);

    // Displays.cpp
    void            initDisplays();
    // Finishes any animation on the display at once.
    void            settle(const PHLMONITOR& monitor);
    void            exitDisplays();
    SDispatchResult create(std::string args);
    SDispatchResult resize(std::string args);
    SDispatchResult remove(std::string args);
    SDispatchResult claim(std::string args);
    void            activate(const PHLWINDOW& window);
    void            setKeyboardWindow(const std::string& display, const PHLWINDOW& window);
    PHLWINDOW       keyboardWindow(const PHLMONITOR& monitor);

    // Input.cpp
    void            initInput();
    void            exitInput();
    SDispatchResult click(std::string args);
    SDispatchResult scroll(std::string args);
    SDispatchResult drag(std::string args);
    SDispatchResult type(std::string args);
    SDispatchResult key(std::string args);
}

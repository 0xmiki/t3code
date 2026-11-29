#include "Display.hpp"

#include <hyprland/src/helpers/Monitor.hpp>

#include <regex>

APICALL EXPORT std::string PLUGIN_API_VERSION() {
    return HYPRLAND_API_VERSION;
}

std::vector<std::string> T3Display::splitArgs(const std::string& args, size_t maxParts) {
    std::vector<std::string> out;
    size_t                   start = 0;
    while (out.size() + 1 < maxParts) {
        const auto comma = args.find(',', start);
        if (comma == std::string::npos)
            break;
        out.push_back(args.substr(start, comma - start));
        start = comma + 1;
    }
    out.push_back(args.substr(start));
    return out;
}

SDispatchResult T3Display::fail(const std::string& error) {
    return {.success = false, .error = error};
}

bool T3Display::isDisplayName(const std::string& name) {
    static const std::regex PATTERN{"^T3-[A-Za-z0-9_-]{1,48}$"};
    return std::regex_match(name, PATTERN);
}

// Test hook: lets the input commands target one named output of a nested Hyprland, which can't
// host headless outputs on every GPU. Never set in a real session.
static const std::string TEST_OUTPUT = getenv("T3_DISPLAY_TEST_OUTPUT") ? getenv("T3_DISPLAY_TEST_OUTPUT") : "";

PHLMONITOR T3Display::displayMonitor(const std::string& name) {
    if (!isDisplayName(name) && (TEST_OUTPUT.empty() || name != TEST_OUTPUT))
        return nullptr;
    const auto monitor = g_pCompositor->getMonitorFromName(name);
    return monitor && (monitor->m_createdByUser || name == TEST_OUTPUT) ? monitor : nullptr;
}

bool T3Display::onDisplay(const PHLWINDOW& window) {
    const auto monitor = window ? window->m_monitor.lock() : nullptr;
    return monitor && displayMonitor(monitor->m_name);
}

APICALL EXPORT PLUGIN_DESCRIPTION_INFO PLUGIN_INIT(HANDLE handle) {
    T3Display::handle = handle;
    if (std::string{__hyprland_api_get_hash()} != std::string{__hyprland_api_get_client_hash()})
        throw std::runtime_error("[t3-display] built for a different Hyprland version");

    T3Display::initDisplays();
    T3Display::initInput();

    const std::vector<std::pair<std::string, std::function<SDispatchResult(std::string)>>> dispatchers = {
        {"t3display:create", T3Display::create}, {"t3display:resize", T3Display::resize}, {"t3display:remove", T3Display::remove},
        {"t3display:claim", T3Display::claim},
        {"t3display:click", T3Display::click},   {"t3display:scroll", T3Display::scroll}, {"t3display:drag", T3Display::drag},
        {"t3display:type", T3Display::type},     {"t3display:key", T3Display::key},
    };
    for (const auto& [name, fn] : dispatchers)
        HyprlandAPI::addDispatcherV2(handle, name, fn);

    return {"t3-display", "Agent displays for T3 Code: headless monitors driven without the user's cursor or focus", "T3 Code", "0.1.0"};
}

APICALL EXPORT void PLUGIN_EXIT() {
    T3Display::exitInput();
    T3Display::exitDisplays();
}

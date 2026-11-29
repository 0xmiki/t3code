# Builds against the Hyprland in <nixpkgs>; a plugin only loads into the exact Hyprland it was
# built for. Build: nix-build native/hyprland-display
{
  pkgs ? import <nixpkgs> { },
}:
pkgs.hyprlandPlugins.mkHyprlandPlugin {
  pluginName = "t3-display";
  version = "0.1.0";
  src = ./src;
  dontUseCmakeConfigure = true;
  dontUseMesonConfigure = true;
  buildPhase = ''
    $CXX -shared -fPIC -std=c++26 -O2 -Wall *.cpp -o t3-display.so \
      $(pkg-config --cflags pixman-1 libdrm hyprland aquamarine hyprutils hyprlang hyprgraphics xkbcommon)
  '';
  installPhase = ''
    install -Dm755 t3-display.so $out/lib/t3-display.so
  '';
  meta.description = "Headless agent displays for T3 Code, driven without the user's cursor or focus";
}

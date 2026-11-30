# Headless VM for the t3-display end-to-end test: its own Hyprland, never the host's.
# The VM shares the host's /nix/store, so it runs the same Hyprland the plugin was built for.
{ pkgs, ... }:
let
  hyprlandConf = pkgs.writeText "hyprland.conf" ''
    monitor = Virtual-1, 1280x800, 0x0, 1
    monitor = , preferred, auto, 1
    # Animations on, like most desktops: the plugin must keep agent displays from stalling mid-fade.
    animations {
        enabled = true
    }
    misc {
        disable_hyprland_logo = true
        disable_splash_rendering = true
    }
    ecosystem {
        no_update_news = true
        no_donation_nag = true
    }
    # Stands in for the user's focused window; what the "user" types lands in /tmp/user-typed.
    exec-once = kitty sh -c 'cat > /tmp/user-typed'
  '';
in
{
  boot.kernelPackages = pkgs.linuxPackages_6_6;
  networking.hostName = "t3-display-vm";
  system.stateVersion = "26.05";
  documentation.enable = false;

  virtualisation.vmVariant.virtualisation = {
    memorySize = 4096;
    cores = 4;
    # No window on the host; virtio-vga still gives Hyprland a DRM card.
    graphics = false;
    qemu.options = [ "-device virtio-vga" ];
  };

  users.users.t = {
    isNormalUser = true;
    extraGroups = [ "video" "input" "wheel" ];
    openssh.authorizedKeys.keyFiles = [ ./.vm/id.pub ];
  };
  security.sudo.wheelNeedsPassword = false;
  services.getty.autologinUser = "t";
  services.openssh = {
    enable = true;
    settings.PasswordAuthentication = false;
  };

  hardware.graphics.enable = true;
  programs.hyprland.enable = true;
  environment.systemPackages = with pkgs; [ chromium kitty wtype grim zenity jq ];
  environment.sessionVariables.LIBGL_ALWAYS_SOFTWARE = "1";
  environment.loginShellInit = ''
    if [ "$(tty)" = /dev/tty1 ]; then
      exec ${pkgs.hyprland}/bin/Hyprland --config ${hyprlandConf} > /tmp/hypr.log 2>&1
    fi
  '';
}

import { describe, expect, it } from "vitest";

import {
  initialLauncherNavigation,
  reduceLauncherNavigation,
  type LauncherNavigationState,
} from "./launcher-navigation";

describe("launcher navigation", () => {
  const initialNavigation: LauncherNavigationState = {
    activePage: "readiness",
    expandedPluginId: null,
    focusPluginId: null,
  };

  it("opens the matching plugin from a readiness gate", () => {
    expect(reduceLauncherNavigation(initialNavigation, {
      type: "readiness_plugin_requested",
      pluginId: "skyrim-platform",
    })).toEqual({
      activePage: "plugins",
      expandedPluginId: "skyrim-platform",
      focusPluginId: "skyrim-platform",
    });
  });

  it("cycles tabs with directional and boundary keys", () => {
    expect(reduceLauncherNavigation(initialNavigation, {
      type: "tab_key_pressed",
      key: "ArrowLeft",
    }).activePage).toBe("plugins");
    expect(reduceLauncherNavigation(initialNavigation, {
      type: "tab_key_pressed",
      key: "ArrowRight",
    }).activePage).toBe("plugins");
    expect(reduceLauncherNavigation({ ...initialNavigation, activePage: "plugins" }, {
      type: "tab_key_pressed",
      key: "ArrowRight",
    }).activePage).toBe("readiness");
    expect(reduceLauncherNavigation({ ...initialNavigation, activePage: "plugins" }, {
      type: "tab_key_pressed",
      key: "Home",
    }).activePage).toBe("readiness");
    expect(reduceLauncherNavigation(initialNavigation, {
      type: "tab_key_pressed",
      key: "End",
    }).activePage).toBe("plugins");
  });

  it("toggles a plugin detail while keeping navigation ephemeral", () => {
    const expanded = reduceLauncherNavigation({
      ...initialLauncherNavigation,
      activePage: "plugins",
    }, {
      type: "plugin_toggled",
      pluginId: "skse",
    });

    expect(expanded).toEqual({
      activePage: "plugins",
      expandedPluginId: "skse",
      focusPluginId: null,
    });
    expect(reduceLauncherNavigation(expanded, {
      type: "plugin_toggled",
      pluginId: "skse",
    }).expandedPluginId).toBeNull();
  });

  it("consumes the requested plugin focus without changing the expanded row", () => {
    expect(reduceLauncherNavigation({
      activePage: "plugins",
      expandedPluginId: "skyrim-platform",
      focusPluginId: "skyrim-platform",
    }, {
      type: "plugin_focus_consumed",
    })).toEqual({
      activePage: "plugins",
      expandedPluginId: "skyrim-platform",
      focusPluginId: null,
    });
  });
});

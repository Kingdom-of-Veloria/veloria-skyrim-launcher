import type { ReadinessGateView } from "./local-view-model";

export interface LauncherNavigationState {
  readonly activePage: "readiness" | "patches" | "plugins";
  readonly expandedPluginId: ReadinessGateView["id"] | null;
  readonly focusPluginId: ReadinessGateView["id"] | null;
}

export type LauncherNavigationEvent =
  | { readonly type: "page_selected"; readonly page: LauncherNavigationState["activePage"] }
  | { readonly type: "tab_key_pressed"; readonly key: "ArrowLeft" | "ArrowRight" | "Home" | "End" }
  | { readonly type: "plugin_toggled"; readonly pluginId: ReadinessGateView["id"] }
  | { readonly type: "readiness_plugin_requested"; readonly pluginId: ReadinessGateView["id"] }
  | { readonly type: "plugin_focus_consumed" };

export const initialLauncherNavigation: LauncherNavigationState = {
  activePage: "readiness",
  expandedPluginId: null,
  focusPluginId: null,
};

export function reduceLauncherNavigation(
  state: LauncherNavigationState,
  event: LauncherNavigationEvent,
): LauncherNavigationState {
  if (event.type === "readiness_plugin_requested") {
    return {
      activePage: "plugins",
      expandedPluginId: event.pluginId,
      focusPluginId: event.pluginId,
    };
  }
  if (event.type === "plugin_toggled") {
    return {
      activePage: "plugins",
      expandedPluginId: state.expandedPluginId === event.pluginId ? null : event.pluginId,
      focusPluginId: null,
    };
  }
  if (event.type === "plugin_focus_consumed") return { ...state, focusPluginId: null };
  if (event.type === "page_selected") return { ...state, activePage: event.page, focusPluginId: null };
  return {
    ...state,
    activePage: pageForTabKey(state.activePage, event.key),
    focusPluginId: null,
  };
}

function pageForTabKey(
  activePage: LauncherNavigationState["activePage"],
  key: Extract<LauncherNavigationEvent, { readonly type: "tab_key_pressed" }>["key"],
): LauncherNavigationState["activePage"] {
  if (key === "Home") return "readiness";
  if (key === "End") return "plugins";
  const pages: LauncherNavigationState["activePage"][] = ["readiness", "patches", "plugins"];
  const index = pages.indexOf(activePage);
  const offset = key === "ArrowRight" ? 1 : -1;
  return pages[(index + offset + pages.length) % pages.length]!;
}

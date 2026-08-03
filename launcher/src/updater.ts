import { check, type DownloadEvent } from "@tauri-apps/plugin-updater";
import { relaunch } from "@tauri-apps/plugin-process";

import type { UpdateAdapter, UpdateGateState } from "./types";

export interface UpdateHandle {
  version: string;
  downloadAndInstall(onEvent: (event: DownloadEvent) => void): Promise<void>;
}

export interface UpdateDependencies {
  check(): Promise<UpdateHandle | null>;
  relaunch(): Promise<void>;
}

const blockedMessage = "Update check failed — Retry";

export function createTauriUpdateAdapter(): UpdateAdapter {
  return createUpdateAdapter({
    check: () => check({ timeout: 10_000 }),
    relaunch,
  });
}

export function createUpdateAdapter(dependencies: UpdateDependencies): UpdateAdapter {
  return {
    async run(onState: (state: UpdateGateState) => void): Promise<"current" | "relaunching"> {
      try {
        onState({ kind: "checking" });
        const update = await dependencies.check();
        if (!update) {
          onState({ kind: "current" });
          return "current";
        }

        let downloaded = 0;
        let total: number | null = null;
        let installing = false;
        const emitInstalling = () => {
          if (!installing) {
            installing = true;
            onState({ kind: "installing", version: update.version });
          }
        };

        await update.downloadAndInstall((event) => {
          if (event.event === "Started") {
            downloaded = 0;
            total = event.data.contentLength ?? null;
            onState({ kind: "downloading", version: update.version, downloaded, total });
          } else if (event.event === "Progress") {
            downloaded += event.data.chunkLength;
            onState({ kind: "downloading", version: update.version, downloaded, total });
          } else {
            emitInstalling();
          }
        });

        emitInstalling();
        onState({ kind: "relaunching", version: update.version });
        await dependencies.relaunch();
        return "relaunching";
      } catch {
        try {
          onState({ kind: "blocked", message: blockedMessage });
        } catch {
          // A failing observer must not replace the standardized gate error.
        }
        throw new Error("update gate blocked");
      }
    },
  };
}

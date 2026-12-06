import { useEffect, useRef } from "react";
import { listen } from "@tauri-apps/api/event";
import { isTauriRuntime } from "../services/tauriBridge";
import type {
  DockMode,
  MasterVolumePayload,
  MediaUpdatePayload,
} from "../types/dashboard";

interface UseTauriEventsOptions {
  onDockModeChange?: (mode: DockMode) => void;
  onTargetMonitorChange?: (monitorId: string) => void;
  onOpenSettings?: () => void;
  onMediaUpdate?: (media: MediaUpdatePayload) => void;
  onMasterVolumeChange?: (volume: MasterVolumePayload) => void;
}

/**
 * Subscribes to Rust backend push events (dock-mode sync, monitor reset, tray actions, SMTC media, and volume updates).
 */
export function useTauriEvents({
  onDockModeChange,
  onTargetMonitorChange,
  onOpenSettings,
  onMediaUpdate,
  onMasterVolumeChange,
}: UseTauriEventsOptions): void {
  const dockModeCbRef = useRef(onDockModeChange);
  const targetMonitorCbRef = useRef(onTargetMonitorChange);
  const openSettingsCbRef = useRef(onOpenSettings);
  const mediaUpdateCbRef = useRef(onMediaUpdate);
  const masterVolumeCbRef = useRef(onMasterVolumeChange);

  useEffect(() => {
    dockModeCbRef.current = onDockModeChange;
  }, [onDockModeChange]);

  useEffect(() => {
    targetMonitorCbRef.current = onTargetMonitorChange;
  }, [onTargetMonitorChange]);

  useEffect(() => {
    openSettingsCbRef.current = onOpenSettings;
  }, [onOpenSettings]);

  useEffect(() => {
    mediaUpdateCbRef.current = onMediaUpdate;
  }, [onMediaUpdate]);

  useEffect(() => {
    masterVolumeCbRef.current = onMasterVolumeChange;
  }, [onMasterVolumeChange]);

  const listenDockMode = Boolean(onDockModeChange);
  const listenTargetMonitor = Boolean(onTargetMonitorChange);
  const listenOpenSettings = Boolean(onOpenSettings);
  const listenMediaUpdate = Boolean(onMediaUpdate);
  const listenMasterVolume = Boolean(onMasterVolumeChange);

  useEffect(() => {
    if (!isTauriRuntime()) {
      return;
    }

    let cancelled = false;
    const unlisteners: Array<() => void> = [];
    const registrations: Array<Promise<() => void>> = [];

    if (listenDockMode) {
      registrations.push(
        listen<DockMode>("dock-mode-changed", (event) => {
          dockModeCbRef.current?.(event.payload);
        }),
      );
    }

    if (listenTargetMonitor) {
      registrations.push(
        listen<string>("target-monitor-changed", (event) => {
          targetMonitorCbRef.current?.(event.payload);
        }),
      );
    }

    if (listenOpenSettings) {
      registrations.push(
        listen("tray-open-settings", () => {
          openSettingsCbRef.current?.();
        }),
      );
    }

    if (listenMediaUpdate) {
      registrations.push(
        listen<MediaUpdatePayload>("media-update", (event) => {
          mediaUpdateCbRef.current?.(event.payload);
        }),
      );
    }

    if (listenMasterVolume) {
      registrations.push(
        listen<MasterVolumePayload>("master-volume-changed", (event) => {
          masterVolumeCbRef.current?.(event.payload);
        }),
      );
    }

    if (registrations.length === 0) {
      return;
    }

    void Promise.all(registrations).then((fns) => {
      if (cancelled) {
        fns.forEach((fn) => fn());
        return;
      }
      unlisteners.push(...fns);
    });

    return () => {
      cancelled = true;
      unlisteners.forEach((fn) => fn());
    };
  }, [
    listenDockMode,
    listenTargetMonitor,
    listenOpenSettings,
    listenMediaUpdate,
    listenMasterVolume,
  ]);
}

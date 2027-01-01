import GLib from "gi://GLib?version=2.0";
import app from "ags/gtk4/app";
import {
  handleUtilityRequest,
  visibleUtilityComponent,
} from "./utility-manager";
import {
  createComponentHostRequestHandler,
  type ComponentRequestHandler,
} from "./component-host-router";
import { startupTiming } from "./startup-timing";

// The AGS app import initializes GTK before the component modules evaluate.
startupTiming?.mark("gtk-and-host-imports");

export interface ComponentModule {
  init: () => void;
  handleRequest: ComponentRequestHandler;
  instanceName: string;
  show?: () => void;
}

interface ComponentHostOptions {
  instanceName: string;
  components: Array<() => ComponentModule>;
  taskbarVisibilityComponents: string[];
  css?: string;
  onReady?: (failures: number) => void;
  onInitialized?: (name: string, elapsedUs: number) => void;
}

export function startComponentHost({
  instanceName,
  components: componentFactories,
  taskbarVisibilityComponents,
  css,
  onReady,
  onInitialized,
}: ComponentHostOptions): void {
  const components = new Map<string, ComponentRequestHandler>();
  const handleRequest = createComponentHostRequestHandler({
    instanceName,
    componentHandlers: components,
    taskbarVisibilityComponents,
    handleUtilityRequest,
    visibleUtilityComponent,
  });

  startupTiming?.mark("host-setup");
  // AGS normally applies this synchronously in app.start, before running GTK.
  if (startupTiming && css) {
    app.apply_css(css, false);
    startupTiming.mark("css");
  }
  app.start({
    css: startupTiming ? undefined : css,
    main() {
      startupTiming?.mark("app-start-to-main");
      console.log(`[${instanceName}] Initializing components...`);
      let failures = 0;
      for (const componentFactory of componentFactories) {
        try {
          const started = onInitialized ? GLib.get_monotonic_time() : 0;
          const component = componentFactory();
          component.init();
          components.set(component.instanceName, component.handleRequest);
          onInitialized?.(component.instanceName, GLib.get_monotonic_time() - started);
          console.log(`[${instanceName}] ${component.instanceName} initialized`);
        } catch (error) {
          failures++;
          console.error(`[${instanceName}] Failed to initialize component:`, error);
        }
      }
      try {
        onReady?.(failures);
      } catch (error) {
        console.error(`[${instanceName}] Ready observer failed:`, error);
      }
      return null;
    },
    instanceName,
    requestHandler: handleRequest,
  });
}

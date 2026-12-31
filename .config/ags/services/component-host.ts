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

  app.start({
    css,
    main() {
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

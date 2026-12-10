import app from "ags/gtk4/app";
import "./styles.case";
import "./confirm-dialog.case";
import "./start-menu.case";
import "./audio-mixer.case";
import "./calendar.case";
import "./keyboard-switcher.case";
import "./volume-indicator.case";
import "./force-quit.case";
import "./about-this-pc.case";
import "./window-switcher.case";
import "./window-switcher-preview-cache.case";
import "@/services/__tests__/waybar-control.case";
import { runSuite } from "./harness";

app.register(null);
await runSuite();

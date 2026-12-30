import { exec, spawn } from "node:child_process";
import { once } from "node:events";
import { promisify } from "node:util";
import {
	closeMainWindow,
	getPreferenceValues,
	showToast,
	Toast,
} from "@vicinae/api";
import { detectFileManager, expandPath, isDirectory } from "./filesystem";

const execAsync = promisify(exec);

interface Preferences {
	fileManager: string;
}

/**
 * Opens a directory in the default file manager
 */
export async function openDirectory(path: string): Promise<void> {
	try {
		const expandedPath = expandPath(path);

		// Get file manager from preferences
		const preferences = getPreferenceValues<Preferences>();
		const preferredFileManager = preferences.fileManager || "auto";

		let fileManager: string | null;

		if (preferredFileManager === "auto") {
			// Auto-detect file manager (with caching)
			fileManager = await detectFileManager();
			if (!fileManager) {
				await showToast({
					style: Toast.Style.Failure,
					title: "No file manager found",
					message: "Please install nautilus, dolphin, thunar, nemo, or pcmanfm",
				});
				return;
			}
		} else {
			// Use preference directly (no detection needed - fastest!)
			fileManager = preferredFileManager;
		}

		const args =
			fileManager === "nemo"
				? ["--existing-window", expandedPath]
				: [expandedPath];

		// Inherited extension pipes can close and cause SIGPIPE in apps launched by Nemo.
		const child = spawn(fileManager, args, { detached: true, stdio: "ignore" });
		await once(child, "spawn");
		child.unref();
		await closeMainWindow();
	} catch (error) {
		await showToast({
			style: Toast.Style.Failure,
			title: "Failed to open directory",
			message: error instanceof Error ? error.message : "Unknown error",
		});
	}
}

/**
 * Opens a directory in the terminal
 */
export async function openInTerminal(path: string): Promise<void> {
	const toast = await showToast({
		style: Toast.Style.Animated,
		title: "Opening terminal...",
	});

	try {
		const expandedPath = expandPath(path);

		// Check if directory exists
		const exists = await isDirectory(expandedPath);
		if (!exists) {
			toast.style = Toast.Style.Failure;
			toast.title = "Directory not found";
			toast.message = expandedPath;
			return;
		}

		// Try common terminal emulators
		const terminals = [
			{ cmd: "foot", args: "-D" },
			{ cmd: "kitty", args: "--directory" },
			{ cmd: "alacritty", args: "--working-directory" },
			{ cmd: "wezterm", args: "start --cwd" },
			{ cmd: "gnome-terminal", args: "--working-directory" },
			{ cmd: "konsole", args: "--workdir" },
		];

		for (const terminal of terminals) {
			try {
				await execAsync(`${terminal.cmd} ${terminal.args} "${expandedPath}"`);

				toast.style = Toast.Style.Success;
				toast.title = "Terminal opened";

				await closeMainWindow();
				return;
			} catch {}
		}

		toast.style = Toast.Style.Failure;
		toast.title = "No terminal emulator found";
		toast.message = "Please install foot, kitty, alacritty, or gnome-terminal";
	} catch (error) {
		toast.style = Toast.Style.Failure;
		toast.title = "Failed to open terminal";
		toast.message = error instanceof Error ? error.message : "Unknown error";
	}
}

import { restore } from "./utils/wallpaper-session.ts";

restore(process.argv.includes("--restart")).catch((error: unknown) => {
	console.error(error instanceof Error ? error.message : error);
	process.exitCode = 1;
});

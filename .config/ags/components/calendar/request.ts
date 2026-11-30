import { P } from "ts-pattern";
import { createPreparationRequestPattern } from "@/services/preparation-intent";
import { taskbarPlacementPattern } from "@/services/taskbar-placement";

export const calendarPreparationSource = "waybar:clock" as const;
export type CalendarPreparationSource = typeof calendarPreparationSource;

export const calendarRequestPattern = P.union(
	{ action: "show", placement: P.optional(taskbarPlacementPattern) },
	{ action: "hide" },
	{ action: "toggle", placement: P.optional(taskbarPlacementPattern) },
	{ action: "is-visible" },
	{ action: "next-month" },
	{ action: "prev-month" },
	{ action: "today" },
	{ action: "select-date", date: P.optional(P.string) },
	createPreparationRequestPattern(calendarPreparationSource),
);

export type CalendarRequest = P.infer<typeof calendarRequestPattern>;

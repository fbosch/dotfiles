import app from "ags/gtk4/app";
import type {
	CalendarBackend,
	CalendarBackendOptions,
} from "@/components/calendar/calendar-backend";
import { CalendarController } from "@/components/calendar/controller";
import { CalendarView } from "@/components/calendar/calendar-view";
import { initialCalendarModel } from "@/components/calendar/model";
import { createRequestHandler } from "@/components/calendar/request-handler";
import { assert, test } from "./harness";

function request(
	handler: (argv: string[], respond: (value: string) => void) => void,
	argv: string[],
): string {
	let response = "";
	handler(argv, (value) => {
		response = value;
	});
	return response;
}

test("Calendar Widget handles its complete request lifecycle", () => {
	let created = false;
	let visible = false;
	let refreshes = 0;
	const backend: CalendarBackend = {
		init() {},
		refresh() {
			refreshes += 1;
			return false;
		},
		stop() {},
		cooldown() {},
	};
	const controller = new CalendarController({
		createBackend: (_options: CalendarBackendOptions) => backend,
		createView: () =>
			({
				get isCreated() {
					return created;
				},
				create() {
					created = true;
				},
				show() {
					created = true;
					visible = true;
				},
				hide() {
					visible = false;
				},
				dispose() {
					created = false;
				},
				render() {},
				updateSelection() {},
			}) as unknown as CalendarView,
		signalWaybar() {},
	});
	const handle = createRequestHandler(controller);
	controller.init();
	try {
		assert(request(handle, []) === "ready", "empty request was not ready");
		assert(
			request(handle, ["not-json"]) === "error: invalid JSON",
			"invalid JSON was accepted",
		);
		assert(
			request(handle, [JSON.stringify({ action: "missing" })]) ===
				"unknown action",
			"unknown action was accepted",
		);
		assert(
			request(handle, [JSON.stringify({ action: "is-visible" })]) ===
				"false",
			"calendar started visible",
		);
		assert(
			request(handle, [
				JSON.stringify({
					action: "prepare",
					source: "waybar:clock",
					sequence: 1,
				}),
			]) === "preparing",
			"prepare request failed",
		);
		assert(
			request(handle, [
				JSON.stringify({
					action: "release",
					source: "waybar:clock",
					sequence: 2,
				}),
			]) === "released",
			"release request failed",
		);
		refreshes = 0;
		assert(
			request(handle, [JSON.stringify({ action: "show" })]) === "shown",
			"show request failed",
		);
		assert(visible, "show did not update the view");
		for (const action of ["next-month", "prev-month", "today"])
			assert(
				request(handle, [JSON.stringify({ action })]) === "ok",
				`${action} request failed`,
			);
		assert(
			request(handle, [
				JSON.stringify({ action: "select-date", date: "2026-05-14" }),
			]) === "ok",
			"select-date request failed",
		);
		assert(refreshes === 5, "navigation did not refresh the backend");
		assert(
			request(handle, [JSON.stringify({ action: "toggle" })]) === "hidden",
			"toggle request failed",
		);
		assert(
			request(handle, [JSON.stringify({ action: "hide" })]) === "hidden",
			"hide request failed",
		);
	} finally {
		controller.teardown();
	}
});

test("Calendar Widget only reserves space and signals Waybar for Waybar opens", () => {
	const signals: string[] = [];
	const controller = new CalendarController({
		createBackend: () => ({
			init() {},
			refresh: () => false,
			stop() {},
			cooldown() {},
		}),
		signalWaybar: () => signals.push("show"),
	});
	const handle = createRequestHandler(controller);
	const bottomMargin = () =>
		app.get_window("calendar-widget")?.get_child()?.get_margin_bottom();

	controller.init();
	try {
		assert(request(handle, ['{"action":"show"}']) === "shown", "direct open failed");
		assert(bottomMargin() === 4, "direct open reserved Waybar clearance");
		assert(signals.length === 0, "direct open revealed Waybar");
		request(handle, ['{"action":"hide"}']);

		assert(
			request(handle, ['{"action":"toggle","placement":"waybar"}']) === "shown",
			"Waybar open failed",
		);
		assert(bottomMargin() === 53, "Waybar open lost its clearance");
		assert(signals.join(",") === "show", "Waybar open did not signal Waybar");
	} finally {
		controller.teardown();
	}
});

test("Calendar Widget view creates, renders, updates, and disposes", () => {
	const model = initialCalendarModel(new Date(2026, 4, 14));
	let visible = false;
	const view = new CalendarView({
		readModel: () => model,
		isVisible: () => visible,
		onHide() {
			visible = false;
		},
		onPreviousMonth() {},
		onNextMonth() {},
		onToday() {},
		onSelectDate(date) {
			model.selectedDate = date;
		},
		onClearSelection() {
			model.selectedDate = null;
		},
		onOpenDate() {},
	});
	view.create();
	assert(view.isCreated, "calendar view was not created");
	view.render(model);
	view.updateSelection(new Date(2026, 4, 20));
	visible = true;
	view.show("screen-edge");
	view.hide();
	view.dispose();
	assert(view.isCreated === false, "calendar view was not disposed");
});

test("Calendar Widget prepares its current grid without presenting the view", () => {
	let backendOptions: CalendarBackendOptions | null = null;
	let refreshes = 0;
	let stops = 0;
	let shows = 0;
	const backend: CalendarBackend = {
		init() {},
		refresh() {
			refreshes += 1;
			return false;
		},
		stop() {
			stops += 1;
		},
		cooldown() {},
	};
	const controller = new CalendarController({
		createBackend: (options) => {
			backendOptions = options;
			return backend;
		},
		createView: () =>
			({
				get isCreated() {
					return false;
				},
				show() {
					shows += 1;
				},
				hide() {},
				dispose() {},
				render() {},
				updateSelection() {},
			}) as unknown as CalendarView,
		signalWaybar() {},
	});

	controller.init();
	controller.prepare("waybar:clock");
	controller.prepare("waybar:clock");
	assert(shows === 0, "preparation presented the calendar");
	assert(refreshes === 1, "preparation did not refresh exactly once");
	assert(
		backendOptions?.isActive() === true,
		"backend was not active during preparation",
	);
	backendOptions?.onRefreshComplete();
	assert(stops === 1, "completed preparation did not stop calendar watches");
	assert(
		backendOptions?.isActive() === false,
		"backend remained active after preparation completed",
	);
	controller.release("waybar:clock");
	assert(stops === 1, "release repeated completed preparation cleanup");
	controller.teardown();
});

test("Calendar Widget activation consumes preparation without requiring release", () => {
	let backendOptions: CalendarBackendOptions | null = null;
	let refreshes = 0;
	let stops = 0;
	const backend: CalendarBackend = {
		init() {},
		refresh() {
			refreshes += 1;
			return false;
		},
		stop() {
			stops += 1;
		},
		cooldown() {},
	};
	const controller = new CalendarController({
		createBackend: (options) => {
			backendOptions = options;
			return backend;
		},
		createView: () =>
			({
				get isCreated() {
					return true;
				},
				show() {},
				hide() {},
				dispose() {},
				render() {},
				updateSelection() {},
			}) as unknown as CalendarView,
		signalWaybar() {},
	});

	controller.init();
	controller.prepare("waybar:clock", 10);
	controller.show();
	controller.prepare("waybar:clock", 11);
	backendOptions?.onRefreshComplete();
	controller.hide();
	assert(refreshes === 2, "visible preparation repeated the calendar refresh");
	assert(stops === 1, "activation left stale EDS watches active after hide");
	controller.teardown();
});

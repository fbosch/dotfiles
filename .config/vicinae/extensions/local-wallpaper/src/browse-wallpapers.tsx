import {
	Action,
	ActionPanel,
	Alert,
	Application,
	confirmAlert,
	Grid,
	getPreferenceValues,
	Icon,
	Keyboard,
	showToast,
	Toast,
} from "@vicinae/api";
import { useEffect, useState } from "react";
import type {
	FillMode,
	LocalWallpaper,
	Monitor,
	Preferences,
	SortOption,
} from "./types";
import {
	expandPath,
	formatFileSize,
	moveFileToTrash,
	scanWallpapers,
	watchWallpapersDirectory,
} from "./utils/filesystem";
import {
	applyWallpaperCollection,
	getCurrentWallpaperAssignments,
	setSpanningWallpaper,
	setWallpaper,
} from "./utils/hyprpaper";
import {
	getConnectedMonitors,
	formatMonitorName,
} from "./utils/monitors";
import {
	deleteCollection,
	listCollections,
	listFavorites,
	saveCollection,
	toggleFavorite,
} from "./utils/wallpaper-state";

export default function BrowseWallpapers() {
	const SORT_OPTIONS: SortOption[] = [
		"name",
		"modified-desc",
		"modified-asc",
		"size-desc",
		"size-asc",
	];

	const isSortOption = (value: string): value is SortOption => {
		return SORT_OPTIONS.includes(value as SortOption);
	};

	const preferences = getPreferenceValues<Preferences>();
	const [wallpapers, setWallpapers] = useState<LocalWallpaper[]>([]);
	const [monitors, setMonitors] = useState<Monitor[]>([]);
	const [isLoading, setIsLoading] = useState(true);
	const [searchText, setSearchText] = useState("");
	const [favoritePaths, setFavoritePaths] = useState<Set<string>>(new Set());
	const [collections, setCollections] = useState(listCollections());
	const defaultMonitorName =
		monitors.find((monitor) => monitor.focused)?.name ?? monitors[0]?.name;

	const refreshSavedState = () => {
		setFavoritePaths(new Set(listFavorites()));
		setCollections(listCollections());
	};

	// Load wallpapers and monitors on mount
	useEffect(() => {
		refreshSavedState();
		loadWallpapers();
		loadMonitors();
	}, []);

	useEffect(() => {
		let stopWatching: (() => void) | undefined;

		const startWatching = async () => {
			try {
				stopWatching = await watchWallpapersDirectory(
					preferences.wallpapersDirectory,
					() => {
						void loadWallpapers();
					},
				);
			} catch {
				// Directory may not exist yet.
			}
		};

		void startWatching();

		return () => {
			if (stopWatching !== undefined) {
				stopWatching();
			}
		};
	}, [preferences.wallpapersDirectory]);

	const loadMonitors = async () => {
		try {
			const connectedMonitors = await getConnectedMonitors();
			setMonitors(connectedMonitors);
		} catch {
			// Continue without monitor info
			setMonitors([]);
		}
	};

	const loadWallpapers = async () => {
		setIsLoading(true);
		try {
			const extensions = preferences.fileExtensions
				.split(",")
				.map((ext) => ext.trim().toLowerCase());

			const scanned = await scanWallpapers(
				preferences.wallpapersDirectory,
				extensions,
				preferences.sortBy,
			);

			setWallpapers(scanned);
		} catch (error) {
			await showToast({
				style: Toast.Style.Failure,
				title: "Failed to load wallpapers",
				message: error instanceof Error ? error.message : "Unknown error",
			});
			setWallpapers([]);
		} finally {
			setIsLoading(false);
		}
	};

	const handleSetWallpaper = async (
		wallpaper: LocalWallpaper,
		monitor?: string,
		fillMode: FillMode = "cover",
	) => {
		await setWallpaper(
			wallpaper.absolutePath,
			preferences.hyprpaperConfigPath,
			preferences.renderer,
			monitor,
			fillMode,
		);
	};

	const handleSetSpanningWallpaper = async (wallpaper: LocalWallpaper) => {
		await setSpanningWallpaper(
			wallpaper.absolutePath,
			preferences.hyprpaperConfigPath,
			preferences.renderer,
		);
	};

	const handleToggleFavorite = async (wallpaper: LocalWallpaper) => {
		const isFavorite = toggleFavorite(wallpaper.absolutePath);
		refreshSavedState();

		await showToast({
			style: Toast.Style.Success,
			title: isFavorite ? "Added to favorites" : "Removed from favorites",
			message: wallpaper.path,
		});
	};

	const handleSaveCurrentLayout = async () => {
		try {
			const assignments = await getCurrentWallpaperAssignments(
				preferences.hyprpaperConfigPath,
			);
			if (assignments.size === 0) {
				await showToast({
					style: Toast.Style.Failure,
					title: "No active wallpaper layout",
					message: "Apply a wallpaper first",
				});
				return;
			}

			const snapshotName = `Snapshot ${new Date().toLocaleString()}`;
			saveCollection(snapshotName, assignments);
			refreshSavedState();

			await showToast({
				style: Toast.Style.Success,
				title: "Collection saved",
				message: snapshotName,
			});
		} catch (error) {
			await showToast({
				style: Toast.Style.Failure,
				title: "Failed to save collection",
				message: error instanceof Error ? error.message : "Unknown error",
			});
		}
	};

	const handleApplyCollection = async (collectionId: string) => {
		const collection = collections.find((item) => item.id === collectionId);
		if (collection === undefined) {
			return;
		}

		try {
			await applyWallpaperCollection(
				preferences.hyprpaperConfigPath,
				preferences.renderer,
				collection.entries,
			);

			await showToast({
				style: Toast.Style.Success,
				title: "Collection applied",
				message: collection.name,
			});
		} catch (error) {
			await showToast({
				style: Toast.Style.Failure,
				title: "Failed to apply collection",
				message: error instanceof Error ? error.message : "Unknown error",
			});
		}
	};

	const handleDeleteCollection = async (collectionId: string) => {
		const collection = collections.find((item) => item.id === collectionId);
		if (collection === undefined) {
			return;
		}

		const confirmed = await confirmAlert({
			title: "Delete Collection",
			message: `Delete collection "${collection.name}"?`,
			primaryAction: {
				title: "Delete",
				style: Alert.ActionStyle.Destructive,
			},
		});

		if (confirmed === false) {
			return;
		}

		deleteCollection(collectionId);
		refreshSavedState();
		await showToast({
			style: Toast.Style.Success,
			title: "Collection deleted",
			message: collection.name,
		});
	};

	const handleOpenInViewer = async (wallpaper: LocalWallpaper) => {
		try {
			await Application.open(wallpaper.absolutePath);
		} catch (error) {
			await showToast({
				style: Toast.Style.Failure,
				title: "Failed to open image",
				message: error instanceof Error ? error.message : "Unknown error",
			});
		}
	};

	const handleRotateWallpaper = async (
		wallpaper: LocalWallpaper,
		degrees: 90 | 180 | 270,
	) => {
		try {
			const { execFile } = await import("node:child_process");
			const { promisify } = await import("node:util");
			const execFileAsync = promisify(execFile);

			await showToast({
				style: Toast.Style.Animated,
				title: "Rotating wallpaper...",
			});

			// Use ImageMagick to rotate the image in place
			await execFileAsync("magick", [
				wallpaper.absolutePath,
				"-rotate",
				String(degrees),
				wallpaper.absolutePath,
			]);

			await showToast({
				style: Toast.Style.Success,
				title: "Wallpaper rotated",
				message: `Rotated ${degrees}° clockwise`,
			});

			// Reload wallpapers to update preview
			await loadWallpapers();
		} catch (error) {
			await showToast({
				style: Toast.Style.Failure,
				title: "Failed to rotate wallpaper",
				message: error instanceof Error ? error.message : "Unknown error",
			});
		}
	};

	const handleDuplicateWallpaper = async (wallpaper: LocalWallpaper) => {
		try {
			const fs = await import("node:fs/promises");
			const path = await import("node:path");

			await showToast({
				style: Toast.Style.Animated,
				title: "Duplicating wallpaper...",
			});

			// Generate new filename with _copy suffix
			const ext = path.extname(wallpaper.path);
			const nameWithoutExt = path.basename(wallpaper.path, ext);
			let copyNumber = 1;
			let newPath: string;
			let newAbsolutePath: string;

			// Find unique filename
			do {
				const suffix = copyNumber === 1 ? "_copy" : `_copy${copyNumber}`;
				newPath = `${nameWithoutExt}${suffix}${ext}`;
				newAbsolutePath = path.join(
					path.dirname(wallpaper.absolutePath),
					newPath,
				);
				copyNumber++;
			} while (
				await fs
					.access(newAbsolutePath)
					.then(() => true)
					.catch(() => false)
			);

			// Copy the file
			await fs.copyFile(wallpaper.absolutePath, newAbsolutePath);

			await showToast({
				style: Toast.Style.Success,
				title: "Wallpaper duplicated",
				message: newPath,
			});

			// Reload wallpapers list
			await loadWallpapers();
		} catch (error) {
			await showToast({
				style: Toast.Style.Failure,
				title: "Failed to duplicate wallpaper",
				message: error instanceof Error ? error.message : "Unknown error",
			});
		}
	};

	const handleMoveWallpaperToTrash = async (wallpaper: LocalWallpaper) => {
		const confirmed = await confirmAlert({
			title: "Move Wallpaper to Trash",
			message: `Move "${wallpaper.path}" to trash?`,
			primaryAction: {
				title: "Move to Trash",
			},
		});

		if (confirmed === false) {
			return;
		}

		try {
			await moveFileToTrash(wallpaper.absolutePath);

			await showToast({
				style: Toast.Style.Success,
				title: "Moved to trash",
				message: wallpaper.path,
			});

			await loadWallpapers();
		} catch (error) {
			await showToast({
				style: Toast.Style.Failure,
				title: "Failed to move wallpaper to trash",
				message: error instanceof Error ? error.message : "Unknown error",
			});
		}
	};

	const handleDeleteWallpaperPermanently = async (wallpaper: LocalWallpaper) => {
		const confirmed = await confirmAlert({
			title: "Delete Wallpaper Permanently",
			message: `Delete "${wallpaper.path}" permanently? This cannot be undone.`,
			primaryAction: {
				title: "Delete Permanently",
				style: Alert.ActionStyle.Destructive,
			},
		});

		if (confirmed === false) {
			return;
		}

		try {
			const fs = await import("node:fs/promises");
			await fs.unlink(wallpaper.absolutePath);

			await showToast({
				style: Toast.Style.Success,
				title: "Wallpaper deleted permanently",
				message: wallpaper.path,
			});

			await loadWallpapers();
		} catch (error) {
			await showToast({
				style: Toast.Style.Failure,
				title: "Failed to delete wallpaper",
				message: error instanceof Error ? error.message : "Unknown error",
			});
		}
	};

	// Filter wallpapers based on search text
	const filteredWallpapers = wallpapers
		.filter((wallpaper) =>
			wallpaper.name.toLowerCase().includes(searchText.toLowerCase()),
		)
		.sort((first, second) => {
			const firstFavorite = favoritePaths.has(first.absolutePath);
			const secondFavorite = favoritePaths.has(second.absolutePath);

			if (firstFavorite === secondFavorite) {
				return first.name.localeCompare(second.name);
			}

			return firstFavorite ? -1 : 1;
		});

	return (
		<Grid
			columns={3}
			fit={Grid.Fit.Fill}
			aspectRatio="16/9"
			isLoading={isLoading}
			searchBarPlaceholder="Search wallpapers..."
			onSearchTextChange={setSearchText}
			searchBarAccessory={
				<Grid.Dropdown
					tooltip="Sort By"
					storeValue
					onChange={async (newValue) => {
						if (isSortOption(newValue) === false) {
							await showToast({
								style: Toast.Style.Failure,
								title: "Invalid sort option",
								message: newValue,
							});
							return;
						}

						setIsLoading(true);
						try {
							const extensions = preferences.fileExtensions
								.split(",")
								.map((ext) => ext.trim().toLowerCase());

							const scanned = await scanWallpapers(
								preferences.wallpapersDirectory,
								extensions,
								newValue,
							);

							setWallpapers(scanned);
						} catch (error) {
							await showToast({
								style: Toast.Style.Failure,
								title: "Failed to reload wallpapers",
								message:
									error instanceof Error ? error.message : "Unknown error",
							});
						} finally {
							setIsLoading(false);
						}
					}}
					defaultValue={preferences.sortBy}
				>
					<Grid.Dropdown.Item title="Name (A-Z)" value="name" />
					<Grid.Dropdown.Item
						title="Date Modified (Newest)"
						value="modified-desc"
					/>
					<Grid.Dropdown.Item
						title="Date Modified (Oldest)"
						value="modified-asc"
					/>
					<Grid.Dropdown.Item title="Size (Largest)" value="size-desc" />
					<Grid.Dropdown.Item title="Size (Smallest)" value="size-asc" />
				</Grid.Dropdown>
			}
		>
			<Grid.Section
				title="Wallpapers"
				subtitle={`${filteredWallpapers.length} wallpaper${filteredWallpapers.length !== 1 ? "s" : ""} · ${expandPath(preferences.wallpapersDirectory)}`}
			>
				{filteredWallpapers.map((wallpaper, index) => (
					<Grid.Item
						key={wallpaper.id}
						id={`wallpaper-${index}`}
						content={`file://${wallpaper.absolutePath}`}
						title={`${favoritePaths.has(wallpaper.absolutePath) ? "★ " : ""}${wallpaper.name}`}
						subtitle={`${formatFileSize(wallpaper.size)} · ${wallpaper.extension.toUpperCase()}`}
						actions={
							<ActionPanel>
								<Action
									title={
										defaultMonitorName
											? `Set as Wallpaper (${defaultMonitorName})`
											: "Set as Wallpaper"
									}
									icon={Icon.Desktop}
									onAction={() =>
										handleSetWallpaper(wallpaper, defaultMonitorName, "cover")
									}
									shortcut={{ modifiers: ["cmd"], key: "s" }}
								/>
								{monitors.length > 1 ? (
									<Action
										title="Span All Monitors"
										icon={Icon.ArrowsExpand}
										onAction={() => handleSetSpanningWallpaper(wallpaper)}
									/>
								) : null}
								{monitors.length > 1 ? (
									<ActionPanel.Submenu
										title="Set as Wallpaper Options"
										icon={Icon.Desktop}
									>
										<ActionPanel.Submenu
											title="All Monitors"
											icon={Icon.Monitor}
										>
											<Action
												title="Cover (default)"
												onAction={() =>
													handleSetWallpaper(wallpaper, undefined, "cover")
												}
											/>
											<Action
												title="Contain"
												onAction={() =>
													handleSetWallpaper(wallpaper, undefined, "contain")
												}
											/>
											<Action
												title="Tile"
												onAction={() =>
													handleSetWallpaper(wallpaper, undefined, "tile")
												}
											/>
											<Action
												title="Fill"
												onAction={() =>
													handleSetWallpaper(wallpaper, undefined, "fill")
												}
											/>
										</ActionPanel.Submenu>
										<ActionPanel.Section title="Individual Monitors">
											{monitors.map((monitor) => (
												<ActionPanel.Submenu
													key={monitor.name}
													title={formatMonitorName(monitor)}
													icon={Icon.Monitor}
												>
													<Action
														title="Cover (default)"
														onAction={() =>
															handleSetWallpaper(
																wallpaper,
																monitor.name,
																"cover",
															)
														}
													/>
													<Action
														title="Contain"
														onAction={() =>
															handleSetWallpaper(
																wallpaper,
																monitor.name,
																"contain",
															)
														}
													/>
													<Action
														title="Tile"
														onAction={() =>
															handleSetWallpaper(wallpaper, monitor.name, "tile")
														}
													/>
													<Action
														title="Fill"
														onAction={() =>
															handleSetWallpaper(wallpaper, monitor.name, "fill")
														}
													/>
												</ActionPanel.Submenu>
											))}
										</ActionPanel.Section>
									</ActionPanel.Submenu>
								) : (
									<ActionPanel.Submenu
										title="Set as Wallpaper Options"
										icon={Icon.Desktop}
									>
										<Action
											title="Cover (default)"
											onAction={() =>
												handleSetWallpaper(wallpaper, defaultMonitorName, "cover")
											}
										/>
										<Action
											title="Contain"
											onAction={() =>
												handleSetWallpaper(wallpaper, defaultMonitorName, "contain")
											}
										/>
										<Action
											title="Tile"
											onAction={() =>
												handleSetWallpaper(wallpaper, defaultMonitorName, "tile")
											}
										/>
										<Action
											title="Fill"
											onAction={() =>
												handleSetWallpaper(wallpaper, defaultMonitorName, "fill")
											}
										/>
									</ActionPanel.Submenu>
								)}
								<Action
									title={
										favoritePaths.has(wallpaper.absolutePath)
											? "Remove Favorite"
											: "Add to Favorites"
									}
									icon={
										Icon.Star
									}
									onAction={() => handleToggleFavorite(wallpaper)}
									shortcut={Keyboard.Shortcut.Common.Pin}
								/>
								<Action
									title="Open in Image Viewer"
									icon={Icon.Eye}
									onAction={() => handleOpenInViewer(wallpaper)}
									shortcut={{ modifiers: ["cmd"], key: "o" }}
								/>
								<ActionPanel.Section title="Image Operations">
									<ActionPanel.Submenu
										title="Rotate Wallpaper"
										icon={Icon.RotateClockwise}
									>
										<Action
											title="Rotate 90° Clockwise"
											onAction={() => handleRotateWallpaper(wallpaper, 90)}
										/>
										<Action
											title="Rotate 180°"
											onAction={() => handleRotateWallpaper(wallpaper, 180)}
										/>
										<Action
											title="Rotate 270° Clockwise (90° CCW)"
											onAction={() => handleRotateWallpaper(wallpaper, 270)}
										/>
									</ActionPanel.Submenu>
									<Action
										title="Duplicate Wallpaper"
										icon={Icon.Duplicate}
										onAction={() => handleDuplicateWallpaper(wallpaper)}
										shortcut={{ modifiers: ["cmd"], key: "d" }}
									/>
								</ActionPanel.Section>
								<ActionPanel.Section>
									<Action.CopyToClipboard
										title="Copy File Path"
										content={wallpaper.absolutePath}
									/>
									<Action
										title="Refresh Wallpapers"
										icon={Icon.ArrowClockwise}
										onAction={loadWallpapers}
										shortcut={{ modifiers: ["cmd"], key: "r" }}
									/>
								</ActionPanel.Section>
								<ActionPanel.Section>
									<Action
										title="Save Current Layout Snapshot"
										icon={Icon.Bookmark}
										onAction={handleSaveCurrentLayout}
									/>
									{collections.length > 0 ? (
										<ActionPanel.Submenu
											title="Apply Collection"
											icon={Icon.List}
										>
											{collections.map((collection) => (
												<Action
													key={collection.id}
													title={collection.name}
													onAction={() => handleApplyCollection(collection.id)}
												/>
											))}
										</ActionPanel.Submenu>
									) : null}
									{collections.length > 0 ? (
										<ActionPanel.Submenu
											title="Delete Collection"
											icon={Icon.Trash}
										>
											{collections.map((collection) => (
												<Action
													key={`delete-${collection.id}`}
													title={collection.name}
													style={Action.Style.Destructive}
													onAction={() => handleDeleteCollection(collection.id)}
												/>
											))}
										</ActionPanel.Submenu>
									) : null}
								</ActionPanel.Section>
								<ActionPanel.Section>
									<Action
										title="Move Wallpaper to Trash"
										icon={Icon.Trash}
										style={Action.Style.Destructive}
										onAction={() => handleMoveWallpaperToTrash(wallpaper)}
										shortcut={{ modifiers: ["ctrl"], key: "x" }}
									/>
									<Action
										title="Delete Wallpaper Permanently"
										icon={Icon.Trash}
										style={Action.Style.Destructive}
										onAction={() => handleDeleteWallpaperPermanently(wallpaper)}
									/>
								</ActionPanel.Section>
							</ActionPanel>
						}
					/>
				))}
			</Grid.Section>
		</Grid>
	);
}

import { P } from "ts-pattern";

export const taskbarPlacementPattern = P.union("waybar", "screen-edge");
export type TaskbarPlacement = P.infer<typeof taskbarPlacementPattern>;

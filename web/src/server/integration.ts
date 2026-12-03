import { imageIndex } from "../../../core/images";
import type { AtlasRound, Camera, Workspace } from "../../../core/schema";
import { applyCommand } from "../../../core/commands";
import { captureFrame, createCapture } from "../../../core/captures";
import { availableSlug, frameSlugs } from "../../../core/frame-work";
import type { WorkspaceStore } from "./store";

type Placement = {
  camera: Camera;
  parentId?: string | null;
  beforeId?: string | null;
};

export function integrateFrames(
  state: Workspace,
  assetIds: string[],
  placement?: Placement,
  jobId?: string,
  label?: { name: string; slug: string },
) {
  if (jobId && state.resultApplications[jobId]?.includes("frames")) return [];
  const existing = imageIndex(state).capturesByAsset;
  const usedSlugs = label
    ? new Set(frameSlugs(state.nodes).values())
    : undefined;
  const origin = placement
    ? state.assets[assetIds[0]]?.camera?.extrinsics.position
    : undefined;
  const added = [...new Set(assetIds)].flatMap((assetId) => {
    if (existing.has(assetId)) return [];
    const asset = state.assets[assetId];
    if (!asset?.camera || asset.missing || asset.trashedAt)
      throw new Error("Reconstruct these frames before integrating them");
    const id = `node_${asset.id}`;
    if (state.nodes[id]) return [];
    const capture = createCapture(
      asset,
      id,
      placement?.camera,
      undefined,
      origin,
    );
    if (label && usedSlugs) {
      const frame = capture[0];
      frame.frameSlug = usedSlugs.has(label.slug)
        ? availableSlug(label.slug, usedSlugs)
        : label.slug;
      frame.name = label.name || frame.frameSlug;
      usedSlugs.add(frame.frameSlug);
    }
    return capture;
  });
  if (!added.length) return [];
  applyCommand(state, {
    type: "edit.batch",
    commands: [
      { type: "nodes.put", nodes: added },
      ...(placement?.parentId !== undefined || placement?.beforeId !== undefined
        ? [
            {
              type: "nodes.move" as const,
              ids: added
                .filter((node) => node.parentId === null)
                .map((node) => node.id),
              parentId: placement.parentId ?? null,
              beforeId: placement.beforeId,
            },
          ]
        : []),
    ],
  });
  if (jobId) (state.resultApplications[jobId] ??= []).push("frames");
  return added.map((node) => node.id);
}

export function integrateAssets(
  store: WorkspaceStore,
  assetIds: string[],
  signal?: AbortSignal,
  placement?: Placement,
  jobId?: string,
) {
  return store.updateScene((state) => {
    signal?.throwIfAborted();
    return integrateFrames(state, assetIds, placement, jobId);
  });
}

export function keepAtlasView(
  state: Workspace,
  round: AtlasRound,
  jobId: string,
  assetId: string,
) {
  const nodeIds = integrateFrames(state, [assetId], undefined, jobId, {
    name: round.caption.slice(0, 80),
    slug: round.frameSlug,
  });
  const frameId = nodeIds[0];
  if (!frameId) throw new Error("The Atlas view cannot be placed");
  captureFrame(state, frameId);
  state.atlasRound!.decision = { kind: "keep", jobId, frameId };
  return nodeIds;
}

export function saveAtlasRoundCaption(
  state: Workspace,
  round: AtlasRound,
  enhanced?: string,
) {
  const settings = state.settings;
  if (
    round.decision?.kind === "keep" &&
    round.updateCaption &&
    settings.prompt !== round.caption
  ) {
    settings.prompt = round.caption;
    settings.enhancedCaption = null;
    settings.captionEpoch = (settings.captionEpoch ?? 0) + 1;
  }
  if (
    enhanced &&
    (round.updateCaption ||
      (settings.prompt === round.caption &&
        (settings.captionEpoch ?? 0) === round.placement?.captionEpoch))
  )
    settings.enhancedCaption = {
      prompt: round.caption,
      text: enhanced,
      ...(round.inputCaptionHashes && {
        inputCaptionHashes: round.inputCaptionHashes,
      }),
    };
}

import { setRenderNodes } from "../../../core/reference-comparison";
import { currentCamera } from "../../../core/generation";
import { loadImage } from "@napi-rs/canvas";
import { frozenContext, inputNodes } from "./job-inputs";
import { captureRoot, sceneCamera } from "../../../core/captures";

import { captureEnvironment } from "./probe";
import { RenderWorker } from "./render-worker";
import { observeRegion, fitObject, composeMask } from "./observations";
import {
  checkPreconditions,
  type CommandContext,
} from "../../../core/command-context";
import { jobNames } from "../../../core/activity";
import { previewItems } from "../../../core/previews";
import { renderContactSheet } from "./previews";
import { imageModels } from "../../../core/models";
import {
  applyJobResult,
  claimResultTargets,
  resultTargets,
} from "../../../core/result-targets";
import { imageIndex } from "../../../core/images";
import { keyframeIndices } from "../../../core/frames";
import { captureFrame } from "../../../core/captures";
import { applyNanoResult, nanoGeometry } from "./image-results";
import { reconstructFrames } from "./reconstruction";
import { sceneChange } from "./activity-scene";
import {
  integrateFrames,
  keepAtlasView,
  saveAtlasRoundCaption,
} from "./integration";
import { extractVideoFrames } from "./video";
import type { z } from "zod";
import { applyCommand } from "../../../core/commands";
import {
  atlasContext,
  createCapture,
  isGeneratedGuide,
  posedImageAsset,
  referenceCaptionJobId,
  spatialContextFrames,
} from "../../../core/captures";
import { identity, type Camera } from "../../../core/schema";
import {
  ApiError,
  type AtlasGenerateRequest,
  type AtlasGenerateResponse,
  type Images2PosedRGBDRequest,
  type Images2PosedRGBDPerImageResult,
  type Images2PosedRGBDResponse,
  type PosedImages2SplatsRequest,
  type PosedImages2SplatsResponse,
} from "@worldlabsai/client";
import { randomUUID } from "node:crypto";
import {
  cameraFromWorld,
  cameraMatrix,
  cameraNodeData,
  atlasCamera,
  matrixTransform,
  worldMatrix,
  samplePath,
  spansBaseline,
} from "../../../core/cameras";
import {
  jobInputSchema,
  type Asset,
  type Command,
  type PlacementMode,
  type SceneNode,
  type Job,
  type JobInput,
  type JobSummary,
} from "../../../core/schema";
import { renderImageDraft, preserveUnchangedPixels } from "./image-edit";
import {
  buildWorldLabsRequest,
  buildAtlasComposition,
  downloadTaskAsset,
  falClient,
  falOutputs,
  resolveFalInput,
  saveFrame,
  worldLabs,
} from "./providers";
import type { WorkspaceStore } from "./store";
import { encodeVideo, ffmpegPath } from "./video";
import { atlasCaptionsEnabled } from "./environment";
import type { FieldPatch } from "../../../core/workspace-delta";
import { sessionFormat } from "../../../core/formats";

export class JobRunner {
  private active = new Map<string, AbortController>();
  private stopped = false;
  private running = new Set<Promise<void>>();
  private renderer: RenderWorker;
  private unsubscribe: () => void;
  private captionScan?: Promise<void>;
  private captionScanNeeded = false;

  constructor(private store: WorkspaceStore) {
    this.renderer = new RenderWorker(store);
    this.unsubscribe = store.subscribe((event, data) => {
      if (event !== "change") return;
      const { patches } = data as { patches: FieldPatch[] };
      if (
        patches.some(({ field, value }) =>
          field === "nodes"
            ? !value ||
              ["capture", "camera", "image", "points"].includes(
                (value as SceneNode).kind,
              )
            : field === "assets" &&
              (value as Asset | undefined)?.kind === "image",
        )
      )
        this.refreshReferenceCaptions();
    });
  }

  refreshReferenceCaptions() {
    if (this.stopped || !atlasCaptionsEnabled()) return;
    this.captionScanNeeded = true;
    if (this.captionScan) return;
    this.captionScan = Promise.resolve()
      .then(async () => {
        while (this.captionScanNeeded && !this.stopped) {
          this.captionScanNeeded = false;
          const snapshot = this.store.current;
          for (const node of Object.values(snapshot.nodes)) {
            if (this.stopped) return;
            if (node.kind !== "capture") continue;
            const asset = posedImageAsset(snapshot, node.id);
            if (!asset?.contentHash) continue;
            const id = referenceCaptionJobId(asset.contentHash);
            if (this.store.current.jobs[id]) continue;
            try {
              await this.store.withLiveAssets(() =>
                this.submit({ kind: "atlasCaption", assetId: asset.id }, id),
              );
            } catch (error) {
              console.error("Could not queue Atlas image caption", error);
            }
          }
        }
      })
      .finally(() => {
        this.captionScan = undefined;
      });
  }
  async init() {
    if (
      Object.values(this.store.current.jobs).some((j) => j.status === "running")
    )
      await this.store.update((state) => {
        for (const job of Object.values(state.jobs)) {
          if (job.status !== "running") continue;
          if (
            ["fal", "nano", "image"].includes(job.input.kind) &&
            !job.remoteId &&
            job.submittedAt
          ) {
            job.status = "failed";
            job.error =
              "FAL submission was interrupted before its request ID was saved. Check your FAL history before retrying.";
          } else {
            job.status = "queued";
            job.message = "Resuming after restart";
          }
        }
      });
    this.pump();
    this.refreshReferenceCaptions();
  }
  async submit(
    input: z.input<typeof jobInputSchema>,
    id = `job_${randomUUID()}`,
    parentJob?: Job,
    context: CommandContext = {},
    roundRequest?: {
      jobId?: string;
      caption: string;
      frameSlug: string;
      requestText?: string;
      updateCaption: boolean;
    },
  ) {
    if (this.store.current.jobs[id]) return id;
    const requireCaptions = atlasCaptionsEnabled();
    if (
      requireCaptions &&
      ["atlas", "video", "splats"].includes(input.kind) &&
      "nodeIds" in input &&
      input.nodeIds?.length === 0
    )
      throw new Error(
        "Wait for a posed Frame and its Atlas image caption before generating.",
      );
    const parsed = jobInputSchema.parse(input);
    if (parsed.kind === "image") falClient();
    if (
      [
        "pose",
        "reconstruct",
        "atlas",
        "atlasCompose",
        "atlasCaption",
        "splats",
        "video",
        "image",
      ].includes(parsed.kind)
    )
      worldLabs();
    if (roundRequest && parsed.kind !== "atlas")
      throw new Error("View rounds require Atlas");
    let snapshot = {
      ...this.store.current,
      settings: structuredClone(this.store.current.settings),
    };
    if (parsed.kind === "render" && parsed.setOnly) {
      if (!parsed.lightingViewId)
        throw new Error("Set rendering requires a reference Frame or camera");
      snapshot = {
        ...snapshot,
        nodes: setRenderNodes(snapshot, parsed.lightingViewId, parsed.nodeIds),
      };
    }
    if (parsed.kind === "probe" && snapshot.settings.lighting) {
      // A previous panorama is not an input to re-baking the scene.
      snapshot.settings.lighting.environmentAssetId = null;
    }
    const sheetItems =
      parsed.kind === "contactSheet"
        ? previewItems(snapshot, parsed)
        : undefined;
    if (parsed.kind === "inspect")
      for (const id of parsed.nodeIds ?? []) {
        if (!snapshot.nodes[id]) throw new Error(`Node does not exist: ${id}`);
      }
    let cameras: Camera[] | undefined,
      frameIndices: number[] | undefined,
      sourceFrameAssetIds: string[] | undefined;
    const source =
      parsed.kind === "video" && parsed.sourceJobId
        ? snapshot.jobs[parsed.sourceJobId] &&
          (await this.store.loadJob(parsed.sourceJobId))
        : undefined;
    if (parsed.kind === "video" && parsed.sourceJobId && !source)
      throw new Error("Keyframe generation does not exist");
    if (source) {
      if (
        source.status !== "succeeded" ||
        source.input.kind !== "video" ||
        source.input.mode !== "keyframes" ||
        !source.cameras ||
        !source.contextSnapshot
      )
        throw new Error("Choose a completed keyframe generation");
      if (
        parsed.kind === "video" &&
        (parsed.fps !== source.input.fps ||
          parsed.targetFrameCount !== source.input.targetFrameCount)
      )
        throw new Error(
          "Dense generation must use the keyframes saved target frame count and FPS",
        );
      snapshot = { ...snapshot, ...structuredClone(source.contextSnapshot) };
    }
    if (
      (parsed.kind === "pose" || parsed.kind === "reconstruct") &&
      parsed.assetIds.some(
        (id) =>
          snapshot.assets[id]?.kind !== "image" || snapshot.assets[id].missing,
      )
    )
      throw new Error("Choose available image assets to pose");
    if (parsed.kind === "atlas" || parsed.kind === "video") {
      const context = source
        ? parsed.nodeIds.flatMap((id) => {
            const frame = captureFrame(snapshot, id);
            return frame ? [frame] : [];
          })
        : atlasContext(
            snapshot,
            parsed.nodeIds,
            parsed.kind === "video" ? parsed.pathId : parsed.contextPathId,
            requireCaptions,
          );
      if (source) {
        const current = this.store.current;
        const versions = imageIndex(current);
        sourceFrameAssetIds = (source.frameAssetIds ?? []).map(
          (id) => current.imageVersions[versions.roots.get(id)!] ?? id,
        );
        for (const assetId of sourceFrameAssetIds) {
          const asset = current.assets[assetId];
          if (!asset?.depthAssetId || !asset.camera || asset.missing)
            throw new Error(
              "Keyframes need reconstructed depth before dense generation",
            );
          for (const id of [
            asset.id,
            asset.depthAssetId,
            asset.confidenceAssetId,
            asset.maskAssetId,
          ].filter((id): id is string => !!id))
            snapshot.assets[id] = current.assets[id];
          const id = `keyframe_${asset.id}`;
          for (const node of createCapture(asset, id))
            snapshot.nodes[node.id] = node;
          context.push(captureFrame(snapshot, id)!);
        }
      }
      if (!context.length)
        throw new Error(
          "Atlas context needs visible posed captures with aligned cameras and depth",
        );
      const participating = new Set(context.map((frame) => frame.node.id));
      parsed.nodeIds = spatialContextFrames(snapshot)
        .filter((node) => participating.has(node.id))
        .map((node) => node.id);
      if (
        parsed.kind === "atlas" &&
        parsed.returnDepth &&
        !spansBaseline([
          ...context.map((frame) => frame.camera),
          ...parsed.cameras,
        ])
      )
        throw new Error(
          "Atlas depth needs translation between cameras. Move away from the context camera with WASD; a pure rotation has no depth scale.",
        );
    }
    if (parsed.kind === "splats") {
      const context = atlasContext(
        snapshot,
        parsed.nodeIds,
        undefined,
        requireCaptions,
      );
      const limit = parsed.refine ? 512 : 32;
      if (context.length < 2 || context.length > limit)
        throw new Error(
          `${parsed.refine ? "Refined" : "Draft"} splats need 2 to ${limit} visible posed captures with aligned cameras and depth; found ${context.length}`,
        );
      const participating = new Set(context.map((frame) => frame.node.id));
      parsed.nodeIds = spatialContextFrames(snapshot)
        .filter((node) => participating.has(node.id))
        .map((node) => node.id);
    }
    if (parsed.kind === "video") {
      if (!ffmpegPath())
        throw new Error("Install FFmpeg before rendering video");
      const node = snapshot.nodes[parsed.pathId];
      if (!node) throw new Error("Camera path does not exist");
      cameras =
        source?.cameras ??
        samplePath(node, snapshot.nodes, parsed.targetFrameCount);
      frameIndices =
        parsed.mode === "keyframes"
          ? keyframeIndices(cameras.length, parsed.keyframeCount)
          : cameras
              .map((_, index) => index)
              .filter((index) => !source?.frameIndices?.includes(index));
      if (!frameIndices.length)
        throw new Error(
          "Every frame is already a keyframe; use the saved keyframe outputs",
        );
      if (
        parsed.returnDepth &&
        !spansBaseline([
          ...parsed.nodeIds.map((id) => captureFrame(snapshot, id)!.camera),
          ...frameIndices.map((index) => cameras![index]),
        ])
      )
        throw new Error("Video depth reconstruction needs translated cameras");
    }
    if (
      (parsed.kind === "atlas" || parsed.kind === "video") &&
      parsed.nodeIds.length +
        (parsed.kind === "atlas"
          ? parsed.cameras.length
          : frameIndices!.length) >
        128
    )
      throw new Error(
        "Atlas accepts at most 128 context and target views per request. Reduce the target frame count or context size.",
      );
    if (parsed.kind === "nano") {
      if (
        snapshot.assets[parsed.sourceAssetId]?.kind !== "image" ||
        snapshot.assets[parsed.sourceAssetId].missing
      )
        throw new Error("Choose an available source image");
      if (parsed.targetNodeIds) {
        const roots = imageIndex(snapshot).roots;
        parsed.targetNodeIds = [
          ...new Set(
            parsed.targetNodeIds.map((id) => {
              const root = captureRoot(snapshot, id);
              if (
                !root ||
                roots.get(root.assetId!) !== roots.get(parsed.sourceAssetId)
              )
                throw new Error(
                  "Target capture belongs to a different source image history",
                );
              return root.id;
            }),
          ),
        ];
      }
      if (parsed.unchangedMaskAssetId) {
        const source = await loadImage(
          (await this.store.assetFile(parsed.sourceAssetId)).file,
        );
        const mask = await loadImage(
          (await this.store.assetFile(parsed.unchangedMaskAssetId)).file,
        );
        if (source.width !== mask.width || source.height !== mask.height)
          throw new Error("Unchanged mask must match source dimensions");
      }
      parsed.draft ??= snapshot.imageDrafts[parsed.sourceAssetId] ?? {
        strokes: [],
        layers: [],
      };
      for (const id of [
        ...parsed.referenceAssetIds,
        ...parsed.draft.layers.map((layer) => layer.assetId),
      ])
        if (
          snapshot.assets[id]?.kind !== "image" ||
          snapshot.assets[id].missing
        )
          throw new Error("References and layers must be available images");
    }
    if (
      parsed.kind === "reconstruct" &&
      !parsed.assetIds.length &&
      !parsed.videoAssetId
    )
      throw new Error("Choose images or video to reconstruct");
    const index = imageIndex(snapshot);
    const sourceIds =
      parsed.kind === "nano" && parsed.applyToScene
        ? [parsed.sourceAssetId]
        : parsed.kind === "reconstruct" && !parsed.placement
          ? parsed.assetIds
          : [];
    const targetIds =
      parsed.kind === "nano" && parsed.targetNodeIds
        ? parsed.targetNodeIds
        : [
            ...new Set(
              sourceIds.flatMap(
                (assetId) =>
                  index.capturesByRoot.get(index.roots.get(assetId)!) ?? [],
              ),
            ),
          ];
    const nodes = inputNodes(snapshot, parsed, targetIds);
    const environment = ["render", "probe", "fit"].includes(parsed.kind)
      ? snapshot.settings.lighting?.environmentAssetId
      : undefined;
    const pin = () =>
      this.store.pinAssets(snapshot, [
        parsed,
        sheetItems,
        sourceFrameAssetIds,
        environment,
        ...Object.values(nodes).map((n) => [
          n.assetId,
          n.geometryAssetId,
          n.procedural,
        ]),
      ]);
    const pinnedAssets = source
      ? await this.store.withJobAssets(source, pin)
      : await pin();
    if (parsed.kind === "atlasCaption") {
      const hash = pinnedAssets[parsed.assetId]?.hash;
      if (
        !atlasCaptionsEnabled() ||
        !hash ||
        id !== referenceCaptionJobId(hash)
      )
        throw new Error(
          "Atlas image captions require a configured beta and a pinned image version",
        );
    }
    const jobIds: [string, string] | [string] = roundRequest?.jobId
      ? [id, roundRequest.jobId]
      : [id];
    const inputCaptionHashes =
      roundRequest && parsed.kind === "atlas" && atlasCaptionsEnabled()
        ? [
            ...new Set(
              parsed.nodeIds
                .filter(
                  (nodeId) =>
                    !isGeneratedGuide(snapshot, snapshot.nodes[nodeId]),
                )
                .flatMap((nodeId) => {
                  const asset = captureFrame(snapshot, nodeId).asset;
                  return pinnedAssets[asset.id]?.hash ?? [];
                }),
            ),
          ].sort()
        : undefined;
    const compositionJobId =
      roundRequest &&
      (roundRequest.updateCaption ||
        snapshot.settings.enhancedCaption?.prompt !== roundRequest.caption ||
        (inputCaptionHashes !== undefined &&
          JSON.stringify(inputCaptionHashes) !==
            JSON.stringify(
              snapshot.settings.enhancedCaption?.inputCaptionHashes,
            )))
        ? `${id}-compose`
        : undefined;
    const submittedIds = compositionJobId
      ? [compositionJobId, ...jobIds]
      : jobIds;
    await this.store.updateSceneAndJobs(submittedIds, (state) => {
      checkPreconditions(state, context);
      if (state.jobs[id]) return;
      if (
        parsed.kind === "atlas" &&
        state.settings.atlasResetEpoch !== snapshot.settings.atlasResetEpoch
      )
        throw new Error(
          "Atlas context was restarted. Submit a new view from the current inputs.",
        );
      if (
        roundRequest &&
        state.atlasRound &&
        !state.atlasRound.decision &&
        (state.atlasRound.jobIds.length === 2 ||
          state.atlasRound.jobIds.some((jobId) =>
            ["queued", "running"].includes(state.jobs[jobId]?.status),
          ))
      )
        throw new Error(
          state.atlasRound.jobIds.length === 2
            ? "Choose or discard the open Atlas comparison before generating another view"
            : "Wait for the active Atlas view before generating another",
        );
      if (parentJob && state.jobs[parentJob.id]?.status === "cancelled")
        throw new Error("Parent generation was cancelled");
      if (parsed.kind === "pose" || parsed.kind === "image") {
        parsed.placement ??= snapshot.settings.viewportCamera;
        if (parentJob) {
          parsed.nodeIds = (parentJob.applyTargets ?? []).map(
            (target) => target.nodeId,
          );
        } else {
          const sources =
            parsed.kind === "pose"
              ? parsed.assetIds.map((assetId) => state.assets[assetId])
              : [{ name: parsed.prompt.slice(0, 80) }];
          parsed.nodeIds = sources.map(() => `node_${randomUUID()}`);
          applyCommand(state, {
            type: "nodes.put",
            nodes: sources.flatMap((asset, index) =>
              createCapture(
                asset,
                parsed.nodeIds![index],
                parsed.placement,
                id,
              ),
            ),
          });
          if (context.interactive)
            applyCommand(state, { type: "selection.set", ids: parsed.nodeIds });
        }
      }
      if (
        context.interactive &&
        !roundRequest &&
        ["atlas", "video", "reconstruct"].includes(parsed.kind)
      )
        state.settings.atlasPanel.jobId = id;
      const job: Job = {
        interactive: parentJob?.interactive ?? context.interactive ?? false,
        snapshotRevision: snapshot.revision,
        pinnedAssets,
        actorId: parentJob?.actorId ?? context.actorId,
        requestId: parentJob?.requestId ?? context.requestId,
        id,
        input: parsed,
        previewItems: sheetItems,
        cameras,
        frameIndices,
        applyTargets:
          parentJob?.applyTargets ??
          (parsed.kind === "nano" && !parsed.applyToScene
            ? []
            : resultTargets(
                state,
                parsed.kind === "pose" || parsed.kind === "image"
                  ? parsed.nodeIds!.map((id) => state.nodes[id])
                  : targetIds.map((id) => snapshot.nodes[id]),
              )),
        applyRoots:
          parsed.kind === "pose" ||
          (parsed.kind === "nano" && parsed.targetNodeIds)
            ? []
            : sourceIds.map((assetId) => index.roots.get(assetId)!),
        appliedTargets: [],
        resultOwnerId: parentJob?.resultOwnerId ?? parentJob?.id ?? id,
        sourceFrameAssetIds,
        contextSnapshot: frozenContext(snapshot, nodes, pinnedAssets),
        activityCamera:
          parsed.kind === "render"
            ? cameraFromWorld(
                parsed.camera.intrinsics,
                cameraMatrix(parsed.camera),
              ).extrinsics
            : parsed.kind === "observe" || parsed.kind === "probe"
              ? sceneCamera(snapshot, parsed.nodeId)?.extrinsics
              : undefined,
        status: "queued",
        createdAt: Date.now(),
        updatedAt: Date.now(),
        message: ["capture", "inspect"].includes(parsed.kind)
          ? "Waiting for an open viewport"
          : "Queued",
        outputAssetIds: [],
      };
      state.jobs[id] = job;
      if (roundRequest && parsed.kind === "atlas") {
        const second = roundRequest.jobId;
        job.choiceRoundId = id;
        job.compositionJobId = compositionJobId;
        if (compositionJobId) {
          const assetIds = [
            ...new Set(
              parsed.nodeIds.map(
                (nodeId) => captureFrame(snapshot, nodeId).asset.id,
              ),
            ),
          ].slice(0, 32);
          const rgbPins = Object.fromEntries(
            assetIds.map((assetId) => [assetId, pinnedAssets[assetId]]),
          );
          const compositionJob: Job = {
            id: compositionJobId,
            input: {
              kind: "atlasCompose",
              assetIds,
              prompt: roundRequest.caption,
            },
            pinnedAssets: rgbPins,
            contextSnapshot: frozenContext(snapshot, {}, rgbPins),
            actorId: job.actorId,
            requestId: job.requestId,
            status: "queued",
            createdAt: job.createdAt,
            updatedAt: job.updatedAt,
            message: "Queued",
            outputAssetIds: [],
            applyRoots: [],
            appliedTargets: [],
          };
          state.jobs[compositionJobId] = compositionJob;
        }
        if (second) {
          const alternate: Job = {
            ...job,
            id: second,
            resultOwnerId: second,
            input: { ...parsed, seed: parsed.seed + 1 },
          };
          state.jobs[second] = alternate;
        }
        const previousCameraId = state.atlasRound?.placement?.nodeId;
        const previous = previousCameraId
          ? state.nodes[previousCameraId]
          : undefined;
        const placementCamera =
          previous?.kind === "camera" ? previous : undefined;
        const nodeId = placementCamera?.id ?? `node_${randomUUID()}`;
        const target = atlasCamera(parsed.cameras[0], sessionFormat(snapshot));
        const contextIds = new Set(parsed.nodeIds);
        const origin =
          spatialContextFrames(snapshot).find(({ id }) => contextIds.has(id))
            ?.id ?? parsed.nodeIds[0];
        const from = sceneCamera(snapshot, origin) ?? currentCamera(snapshot);
        const cameraData = cameraNodeData(target);
        if (placementCamera?.parentId)
          cameraData.transform = matrixTransform(
            worldMatrix(state.nodes[placementCamera.parentId], state.nodes)
              .invert()
              .multiply(cameraMatrix(target)),
          );
        applyCommand(
          state,
          {
            type: "nodes.put",
            nodes: [
              placementCamera
                ? { ...placementCamera, ...cameraData }
                : {
                    id: nodeId,
                    kind: "camera",
                    name: "Atlas placement",
                    parentId: null,
                    visible: true,
                    ...cameraData,
                  },
            ],
          },
          { preserveSelection: true },
        );
        state.atlasRound = {
          id,
          caption: roundRequest.caption,
          frameSlug: roundRequest.frameSlug,
          requestText: roundRequest.requestText,
          updateCaption: roundRequest.updateCaption,
          inputCaptionHashes,
          jobIds,
          placement: {
            nodeId,
            from,
            target,
            captionEpoch: snapshot.settings.captionEpoch ?? 0,
          },
        };
        state.settings.atlasDraft = null;
      }
      if (!parentJob) claimResultTargets(state, job);
    });
    for (const jobId of submittedIds)
      this.reportJob(this.store.current.jobs[jobId], "summary");
    this.pump();
    return id;
  }
  async place(
    assetIds: string[],
    camera?: Camera,
    destination?: { parentId?: string | null; beforeId?: string | null },
    mode: PlacementMode = "individual",
    context: CommandContext = {},
  ) {
    const snapshot = this.store.current;
    if (destination?.parentId && !snapshot.nodes[destination.parentId])
      throw new Error("Placement parent does not exist");
    const placed: string[] = [];
    const assets = [...new Set(assetIds)].map((id) => snapshot.assets[id]);
    if (
      assets.some(
        (asset) =>
          !asset ||
          asset.missing ||
          !["image", "splat", "mesh", "video"].includes(asset.kind),
      )
    )
      throw new Error("Choose available images, meshes, splats, or videos");
    for (const asset of assets) {
      if (
        asset.jobId &&
        snapshot.jobs[asset.jobId]?.choiceRoundId &&
        !snapshot.resultApplications[asset.jobId]?.includes("frames")
      )
        throw new Error(
          "Keep this Atlas view from its comparison in the editor",
        );
    }
    const placement = camera ?? currentCamera(snapshot);
    const jobIds: string[] = [];
    const reconstruct = mode === "reconstruct";
    const images = assets.filter((asset) => asset.kind === "image");
    if (reconstruct) {
      if (images.length < 2)
        throw new Error("Choose at least two images to reconstruct together");
      jobIds.push(
        await this.submit(
          {
            kind: "reconstruct",
            assetIds: images.map((asset) => asset.id),
            integrate: true,
            placement,
            ...destination,
          },
          undefined,
          undefined,
          context,
        ),
      );
    }
    const ready: SceneNode[] = [];
    const needsMove: string[] = [];
    for (const asset of assets) {
      if (reconstruct && asset.kind === "image") continue;
      if (asset.kind === "image" && !(asset.camera && asset.depthAssetId)) {
        const jobId = await this.submit(
          {
            kind: "pose",
            assetIds: [asset.id],
            canonicalize: false,
            placement,
          },
          undefined,
          undefined,
          context,
        );
        jobIds.push(jobId);
        const input = this.store.current.jobs[jobId].input;
        if (input.kind === "pose") {
          placed.push(...input.nodeIds!);
          needsMove.push(...input.nodeIds!);
        }
        continue;
      }
      const id = `node_${randomUUID()}`;
      placed.push(id);
      if (asset.kind === "image") {
        ready.push(...createCapture(asset, id, placement));
        needsMove.push(id);
      } else {
        // A new object belongs to its destination immediately. Its local pose
        // stays correct if someone moves the Frame while the asset is prepared.
        ready.push({
          id,
          name: asset.name,
          kind: asset.kind as "splat" | "mesh" | "video",
          assetId: asset.id,
          parentId: destination?.parentId ?? null,
          visible: true,
          transform: identity(),
        });
      }
    }
    const edits: Extract<Command, { type: "edit.batch" }>["commands"] = [];
    if (ready.length) edits.push({ type: "nodes.put", nodes: ready });
    const reorder = destination?.beforeId ? placed : needsMove;
    if (
      reorder.length &&
      (destination?.parentId !== undefined || destination?.beforeId)
    ) {
      edits.push({
        type: "nodes.move",
        ids: reorder,
        parentId: destination?.parentId ?? null,
        beforeId: destination?.beforeId,
      });
    }
    const editId = edits.length
      ? await this.store.updateScene((state) => {
          checkPreconditions(state, context);
          const previousEdit = state.undo.at(-1)?.id;
          applyCommand(
            state,
            { type: "edit.batch", commands: edits },
            { preserveSelection: !context.interactive },
          );
          const edit = state.undo.at(-1);
          if (context.interactive && placed.length)
            applyCommand(state, { type: "selection.set", ids: placed });
          return edit?.id === previousEdit ? undefined : edit?.id;
        })
      : undefined;
    return { jobIds, nodeIds: placed, editId };
  }
  private pump() {
    if (this.stopped) return;
    const jobs = this.store.current.jobs;
    const renders = (kind: JobInput["kind"]) =>
      ["render", "fit", "probe"].includes(kind);
    for (const job of Object.values(jobs)) {
      if (job.status !== "queued") continue;
      const composition = job.compositionJobId
        ? jobs[job.compositionJobId]
        : undefined;
      if (composition?.status === "queued" || composition?.status === "running")
        continue;
      if (
        (job.input.kind === "atlasCompose" ||
          job.input.kind === "atlasCaption") &&
        [...this.active.keys()].some(
          (id) => jobs[id].input.kind === job.input.kind,
        )
      )
        continue;
      const rendering = renders(job.input.kind);
      const activeInSlot = [...this.active.keys()].filter(
        (id) => renders(jobs[id].input.kind) === rendering,
      );
      if (activeInSlot.length >= (rendering ? 1 : 3)) continue;
      if (
        job.status !== "queued" ||
        ["capture", "inspect"].includes(job.input.kind) ||
        this.active.has(job.id)
      )
        continue;
      const controller = new AbortController();
      this.active.set(job.id, controller);
      const task = this.store
        .loadJob(job.id)
        .then((full) =>
          this.store.withJobAssets(full, () =>
            this.run(full, controller.signal),
          ),
        )
        .catch((error) =>
          this.patch(job.id, {
            status: "failed",
            error: String(error),
            message: "Could not load job",
          }).catch((e) => console.error("Could not save job status", e)),
        )
        .finally(() => {
          this.active.delete(job.id);
          this.running.delete(task);
          this.pump();
        });
      this.running.add(task);
    }
  }
  private async patch(
    id: string,
    patch: Partial<Job>,
    addedNodes: string[] = [],
  ) {
    const previous = this.store.current.jobs[id];
    await this.store.updateJob(id, (job) => {
      if (job.status === "cancelled") return;
      Object.assign(job, patch, { updatedAt: Date.now() });
    });
    const job = this.store.current.jobs[id];
    if (patch.status || (patch.message && patch.message !== previous?.message))
      this.reportJob(job, patch.status ? "summary" : "trace", addedNodes);
  }
  private reportJob(
    job: JobSummary,
    detail: "summary" | "trace",
    addedNodes: string[] = [],
  ) {
    this.store.recordActivity({
      actorId: job.actorId ?? "System",
      requestId: job.requestId,
      jobId: job.id,
      operation: job.input.kind,
      name: jobNames[job.input.kind],
      sceneChange:
        job.status === "succeeded"
          ? sceneChange(
              [...job.appliedTargets, ...addedNodes],
              this.store.current.nodes,
            )
          : undefined,
      phase: job.status,
      severity:
        job.status === "failed"
          ? "error"
          : job.applicationError
            ? "warning"
            : "info",
      detail,
      message: job.error ?? job.message,
      assetIds: [...new Set([...job.outputAssetIds])],
      nodeIds: [
        ...new Set([
          ...addedNodes,
          ...(job.applyTargets?.map((t) => t.nodeId) ?? []),
          ...("nodeIds" in job.input ? (job.input.nodeIds ?? []) : []),
          ...("nodeId" in job.input ? [job.input.nodeId] : []),
        ]),
      ],
      camera: job.activityCamera,
      model:
        "model" in job.input
          ? job.input.model
          : job.input.kind === "nano"
            ? job.input.settings.model
            : undefined,
    });
  }
  private async run(job: Job, signal: AbortSignal) {
    const id = job.id;
    try {
      await this.patch(id, { status: "running", message: "Preparing inputs" });

      signal.throwIfAborted();
      const assets: Asset[] = [];
      const addedNodes: string[] = [];
      let enhancedViewCaption: string | undefined;
      let referenceCaption: string | undefined;
      if (job.input.kind === "atlasCaption") {
        const pin = job.pinnedAssets?.[job.input.assetId];
        if (!pin) throw new Error("Atlas caption reference was not pinned");
        referenceCaption = await this.store.readReferenceCaption(pin.hash);
        if (!referenceCaption) {
          if (!atlasCaptionsEnabled())
            throw new Error(
              "Configure an Atlas beta base URL and API key to caption images",
            );
          await this.composeAtlasPrompt(job, signal);
          referenceCaption = await this.store.readReferenceCaption(pin.hash);
          if (!referenceCaption)
            throw new Error("Atlas did not return an image caption");
        }
      } else if (job.input.kind === "atlasCompose") {
        enhancedViewCaption = await this.composeAtlasPrompt(job, signal);
      } else if (job.input.kind === "render")
        assets.push(...(await this.renderer.render(job, signal)));
      if (job.input.kind === "probe")
        assets.push(
          await captureEnvironment(this.store, this.renderer, job, signal),
        );
      if (job.input.kind === "mask")
        assets.push(...(await composeMask(this.store, job, signal)));
      if (job.input.kind === "observe")
        assets.push(...(await observeRegion(this.store, job, signal)));
      if (job.input.kind === "fit")
        assets.push(
          ...(await fitObject(this.store, this.renderer, job, signal)),
        );
      if (job.input.kind === "contactSheet")
        assets.push(...(await renderContactSheet(this.store, job, signal)));
      if (
        job.input.kind === "reconstruct" &&
        job.input.videoAssetId &&
        job.contextSnapshot
      ) {
        job.input.assetIds = job.extractedFrameIds ?? job.input.assetIds;
        const assets = this.store.current.assets;
        for (const id of job.input.assetIds)
          job.contextSnapshot.assets[id] = assets[id];
      }
      if (
        job.input.kind === "reconstruct" &&
        job.input.videoAssetId &&
        !job.input.assetIds.length
      ) {
        const frames = await extractVideoFrames(
          this.store,
          job.input.videoAssetId,
          job.input.fps,
          job.input.maxFrames,
          id,
          signal,
        );
        job.input.assetIds = frames.map((asset) => asset.id);
        if (job.contextSnapshot)
          for (const asset of frames)
            job.contextSnapshot.assets[asset.id] = asset;
        await this.patch(id, {
          extractedFrameIds: job.input.assetIds,
        });
      }
      if (
        job.input.kind === "fal" ||
        job.input.kind === "nano" ||
        job.input.kind === "image"
      ) {
        const model =
          job.input.kind === "nano"
            ? job.input.settings.model
            : job.input.model;
        const fal = falClient();
        if (!job.remoteId) {
          let input: Record<string, unknown>;
          if (job.input.kind === "nano") {
            const edit = job.input;
            const draft = edit.draft ?? { strokes: [], layers: [] };
            const composite = await renderImageDraft(
              this.store,
              edit.sourceAssetId,
              draft,
              signal,
            );
            const url = await fal.storage.upload(
              new File([composite], "edit.png", { type: "image/png" }),
            );
            const references = (await resolveFalInput(
              this.store,
              edit.referenceAssetIds.map((id) => ({ $asset: id })),
              signal,
            )) as string[];
            const prompt =
              edit.prompt +
              (draft.strokes.some((stroke) => !stroke.erase)
                ? "\nDrawn marks are edit instructions. Remove the annotation marks from the final image."
                : "");
            input = {
              prompt,
              image_urls: [url, ...references],
              resolution: edit.settings.resolution,
              aspect_ratio: edit.settings.aspectRatio,
              num_images: edit.settings.numImages,
              output_format: "png",
              ...(edit.settings.seed !== undefined
                ? { seed: edit.settings.seed }
                : {}),
            };
          } else if (job.input.kind === "image") {
            input = {
              ...imageModels[job.input.model].defaults,
              prompt: job.input.prompt,
              image_size: { width: 1280, height: 720 },
              ...(job.input.seed !== undefined ? { seed: job.input.seed } : {}),
            };
          } else
            input = (await resolveFalInput(
              this.store,
              job.input.input,
              signal,
            )) as Record<string, unknown>;
          await this.patch(id, {
            request: input,
            submittedAt: Date.now(),
            message: "Submitting to FAL",
          });
          const request = await fal.queue.submit(model, {
            input,
            abortSignal: signal,
          });
          await this.patch(id, { remoteId: request.request_id });
          job.remoteId = request.request_id;
        }
        if (
          job.input.kind !== "fal" &&
          job.input.kind !== "nano" &&
          job.input.kind !== "image"
        )
          throw new Error("FAL job input changed");
        for (;;) {
          signal.throwIfAborted();
          const status = await fal.queue.status(model, {
            requestId: job.remoteId!,
            logs: true,
            abortSignal: signal,
          });
          if (status.status === "COMPLETED") break;
          await this.patch(id, {
            message:
              status.status === "IN_QUEUE"
                ? `FAL queue position ${status.queue_position}`
                : "FAL is generating",
          });
          await new Promise<void>((resolve, reject) => {
            const abort = () => {
              clearTimeout(timer);
              reject(signal.reason);
            };
            const timer = setTimeout(() => {
              signal.removeEventListener("abort", abort);
              resolve();
            }, 2000);
            signal.addEventListener("abort", abort, { once: true });
          });
        }
        const result = await fal.queue.result(model, {
          requestId: job.remoteId!,
          abortSignal: signal,
        });
        const outputs = falOutputs(result.data);
        for (let i = 0; i < outputs.length; i++) {
          signal.throwIfAborted();
          const { url, paths } = outputs[i];
          const name = new URL(url).pathname.split("/").pop() || `output-${i}`;
          const existing = Object.values(this.store.current.assets).find(
            (a) => a.jobId === id && a.path.endsWith(`${id}-${i}-${name}`),
          );
          let downloaded: Blob | undefined;
          if (!existing) {
            downloaded = await downloadTaskAsset({ url }, signal);
            if (
              job.input.kind === "nano" &&
              job.input.unchangedMaskAssetId &&
              (downloaded.type.startsWith("image/") ||
                /\.(png|jpe?g|webp)$/i.test(name))
            ) {
              const raw = await this.store.importFile(
                downloaded,
                `${id}-${i}-raw-${name}`,
                {
                  jobId: id,
                  role: "raw-result",
                  sourceAssetIds: Object.keys(job.pinnedAssets ?? {}),
                },
              );
              downloaded = await preserveUnchangedPixels(
                this.store,
                job.input.sourceAssetId,
                job.input.unchangedMaskAssetId,
                downloaded,
                signal,
              );
            }
          }
          assets.push(
            existing ??
              (await this.store.importFile(downloaded!, `${id}-${i}-${name}`, {
                providerOutputPaths: paths,
                jobId: id,
                sourceAssetIds: Object.keys(job.pinnedAssets ?? {}),
                ...(job.input.kind === "nano"
                  ? {
                      name: `Nano Banana ${i + 1}`,
                      parentAssetId: job.input.sourceAssetId,
                      referenceAssetIds: job.input.referenceAssetIds,
                      ...nanoGeometry(
                        { ...this.store.current, ...job.contextSnapshot },
                        job,
                      ),
                    }
                  : {}),
              })),
          );
        }
        if (job.input.kind === "image") {
          const asset = assets.find((asset) => asset.kind === "image");
          if (!asset) throw new Error("Image generation returned no image");
          signal.throwIfAborted();
          await this.store.updateSceneAndJob(id, (state) => {
            signal.throwIfAborted();
            applyJobResult(state, job, (targets) => {
              const nodes = targets.flatMap((target) =>
                [target.nodeId, target.imageId, target.pointsId].map((id) => ({
                  ...state.nodes[id],
                  assetId: asset.id,
                })),
              );
              return nodes.length ? [{ type: "nodes.put", nodes }] : [];
            });
          });
          const current = this.store.current.jobs[id];
          if (current.appliedTargets.length) {
            const childJobId = await this.submit(
              {
                kind: "pose",
                assetIds: [asset.id],
                canonicalize: false,
                placement: job.input.placement,
              },
              `${id}-pose`,
              job,
            );
            await this.patch(id, { childJobId });
          }
        }
        if (job.input.kind === "nano" && assets[0]) {
          const reconstruct = await applyNanoResult(
            this.store,
            job,
            assets[0],
            signal,
          );
          if (reconstruct) {
            const childJobId = await this.submit(
              {
                kind: "reconstruct",
                unchangedMaskAssetId: job.input.unchangedMaskAssetId,
                assetIds: [assets[0].id],
                integrate: false,
              },
              `${id}-reconstruct`,
              job,
            );
            await this.patch(id, { childJobId });
          }
        }
        const manifest = await this.store.importFile(
          new Blob([JSON.stringify(result.data, null, 2)], {
            type: "application/json",
          }),
          `${id}-result.json`,
          {
            jobId: id,
            role: "raw-result",
            sourceAssetIds: Object.keys(job.pinnedAssets ?? {}),
          },
        );
        assets.push(manifest);
      } else if (
        job.input.kind === "pose" ||
        job.input.kind === "atlas" ||
        job.input.kind === "video" ||
        job.input.kind === "reconstruct" ||
        job.input.kind === "splats"
      ) {
        const client = worldLabs();
        if (job.compositionJobId) {
          const composed = this.store.current.jobs[job.compositionJobId];
          if (composed?.status !== "succeeded" || !composed.enhancedViewCaption)
            throw new Error(
              composed?.error ?? "Atlas prompt composition did not finish",
            );
          enhancedViewCaption = composed.enhancedViewCaption;
        }
        let operation;
        if (job.remoteId)
          operation = await client.operations.get(job.remoteId, { signal });
        else {
          const request =
            job.request ??
            (await buildWorldLabsRequest(
              this.store,
              job,
              job.contextSnapshot
                ? { ...this.store.current, ...job.contextSnapshot }
                : this.store.current,
              signal,
            ));
          if (job.input.kind === "atlas" && enhancedViewCaption) {
            Object.assign(request, {
              prompt: enhancedViewCaption,
              enhancePrompt: false,
            });
          }
          job.request = request;
          await this.patch(id, {
            request,
            message: "Submitting to World Labs",
          });
          const options = { idempotencyKey: id, signal };
          operation =
            job.input.kind === "pose" || job.input.kind === "reconstruct"
              ? await client.tasks.images2PosedRGBD(
                  request as Images2PosedRGBDRequest,
                  options,
                )
              : job.input.kind === "splats"
                ? await client.tasks.posedImages2Splats(
                    request as PosedImages2SplatsRequest,
                    options,
                  )
                : await client.tasks.atlasGenerate(
                    request as AtlasGenerateRequest,
                    options,
                  );
          await this.patch(id, { remoteId: operation.id });
        }
        await this.patch(id, {
          message:
            job.input.kind === "splats"
              ? `World Labs is reconstructing splats (${job.input.refine ? "15 to 25 minutes" : "a few minutes"})`
              : "World Labs is generating",
        });
        const completed = await client.operations.wait(operation, {
          signal,
          pollIntervalMs: job.input.kind === "splats" ? 10000 : 2000,
          retryNetworkErrors: true,
        });
        if (completed.error)
          throw new Error(completed.error.message ?? "World Labs task failed");
        if (!completed.response)
          throw new Error("World Labs returned no result");
        if (job.input.kind === "atlas" || job.input.kind === "video") {
          const response = completed.response as AtlasGenerateResponse;
          const request = job.request as AtlasGenerateRequest | undefined;
          const prompt = job.input.prompt;
          const enhanced = request?.enhancePrompt
            ? response.promptUsed?.trim()
            : undefined;
          if (job.choiceRoundId) enhancedViewCaption ??= enhanced;
          else if (enhanced) {
            await this.store.updateScene((state) => {
              if (state.jobs[id].status === "cancelled") return;
              if (
                state.settings.prompt !== prompt ||
                (state.settings.captionEpoch ?? 0) !==
                  (job.contextSnapshot?.settings.captionEpoch ?? 0)
              )
                return;
              // Keep the first caption for this description until it is explicitly cleared.
              state.settings.enhancedCaption ??= { prompt, text: enhanced };
            });
          }
        }
        if (job.input.kind === "splats") {
          const result = await this.saveSplats(
            job,
            completed.response as PosedImages2SplatsResponse,
            signal,
          );
          assets.push(result.asset);
          addedNodes.push(...result.nodeIds);
        } else {
          const frames =
            job.input.kind === "pose" || job.input.kind === "reconstruct"
              ? (completed.response as Images2PosedRGBDResponse).frames
              : (completed.response as AtlasGenerateResponse).frames;
          if (!frames?.length) throw new Error("World Labs returned no frames");
          const expected =
            job.input.kind === "pose" || job.input.kind === "reconstruct"
              ? job.input.assetIds.length
              : (job.request as AtlasGenerateRequest).targetCameras.length;
          if (frames.length !== expected)
            throw new Error(
              `World Labs returned ${frames.length} of ${expected} frames`,
            );
          if (
            (job.input.kind === "pose" || job.choiceRoundId) &&
            frames.some((frame) => !frame.depth)
          )
            throw new Error("World Labs returned an image without posed depth");
          if (job.input.kind === "pose" && frames.length > 1) {
            job.poseOrigin = frames[0].camera.extrinsics.position;
            await this.patch(id, { poseOrigin: job.poseOrigin });
          }
          if (job.input.kind === "reconstruct") {
            const result = await reconstructFrames(
              this.store,
              job,
              frames as Images2PosedRGBDPerImageResult[],
              signal,
            );
            assets.push(...result.assets);
            addedNodes.push(...result.nodeIds);
          } else
            for (let i = 0; i < frames.length; i++) {
              signal.throwIfAborted();
              await this.patch(id, {
                message: `Saving frame ${i + 1} of ${frames.length}`,
              });
              assets.push(
                await saveFrame(this.store, job, frames[i], i, signal),
              );
            }
          if (
            job.input.kind === "atlas" &&
            (!job.choiceRoundId ||
              this.store.current.atlasRound?.jobIds.length === 1)
          )
            addedNodes.push(
              ...(await this.store.updateScene((state) => {
                signal.throwIfAborted();
                if (
                  state.settings.atlasResetEpoch !==
                  job.contextSnapshot?.settings.atlasResetEpoch
                )
                  return [];
                if (job.choiceRoundId) {
                  const round = state.atlasRound;
                  if (
                    round?.id !== job.choiceRoundId ||
                    round.jobIds.length !== 1 ||
                    round.decision
                  )
                    return [];
                  const nodeIds = keepAtlasView(
                    state,
                    round,
                    job.id,
                    assets[0].id,
                  );
                  saveAtlasRoundCaption(
                    state,
                    state.atlasRound!,
                    enhancedViewCaption,
                  );
                  Object.assign(state.undo.at(-1)!, {
                    actorId: job.actorId,
                    requestId: job.requestId,
                  });
                  return nodeIds;
                }
                return integrateFrames(
                  state,
                  assets.map((asset) => asset.id),
                  undefined,
                  job.id,
                );
              })),
            );
          if (job.input.kind === "video") {
            if (job.input.sourceJobId) {
              const byIndex = new Map(
                assets.map((asset) => [asset.frameIndex!, asset]),
              );
              for (const id of job.sourceFrameAssetIds ?? []) {
                const asset = job.contextSnapshot!.assets[id];
                byIndex.set(asset.frameIndex!, asset);
              }
              assets.splice(
                0,
                assets.length,
                ...[...byIndex.entries()]
                  .sort((a, b) => a[0] - b[0])
                  .map(([, asset]) => asset),
              );
            }
            await this.patch(id, {
              frameAssetIds: assets.map((asset) => asset.id),
            });
            await this.patch(id, { message: "Encoding video" });
            assets.push(
              await encodeVideo(
                this.store,
                assets,
                job.input.mode === "keyframes"
                  ? (assets.length * job.input.fps) / job.input.targetFrameCount
                  : job.input.fps,
                id,
                signal,
              ),
            );
          }
        }
      }
      signal.throwIfAborted();
      await this.patch(
        id,
        {
          status: "succeeded",
          ...(enhancedViewCaption && { enhancedViewCaption }),
          ...(referenceCaption && { referenceCaption }),
          outputAssetIds: assets.map((a) => a.id),
          frameAssetIds: assets
            .filter((a) => a.kind === "image")
            .map((a) => a.id),
          message: referenceCaption
            ? "Image caption cached"
            : this.store.current.jobs[id].applicationError
              ? `Saved ${assets.length} outputs; scene application failed: ${this.store.current.jobs[id].applicationError}`
              : `Saved ${assets.length} outputs`,
          error: undefined,
        },
        addedNodes,
      );
    } catch (error) {
      if (!this.stopped && this.store.current.jobs[id]?.status !== "cancelled")
        await this.patch(id, {
          status: "failed",
          error: error instanceof Error ? error.message : String(error),
          message: "Generation failed",
        });
    }
  }
  /** Import the reconstructed SPZ once and add it at the root; its splats share the context cameras' world frame. */
  private async saveSplats(
    job: Job,
    response: PosedImages2SplatsResponse,
    signal: AbortSignal,
  ) {
    const name = `${job.id}-splats.spz`;
    const existing = Object.values(this.store.current.assets).find(
      (asset) => asset.jobId === job.id && asset.path.endsWith(name),
    );
    if (
      existing &&
      this.store.current.resultApplications[job.id]?.includes("splat")
    )
      return { asset: existing, nodeIds: [] as string[] };
    const levels = Object.entries(response.refinedSplats ?? {}).sort(
      (a, b) => Number(b[0]) - Number(a[0]),
    );
    const splat = levels[0]?.[1] ?? response.draftSplat;
    if (!splat) throw new Error("World Labs returned no splats");
    await this.patch(job.id, { message: "Downloading splats" });
    const asset =
      existing ??
      (await this.store.importFile(
        await downloadTaskAsset(splat, signal),
        name,
        {
          jobId: job.id,
          name: `${job.input.kind === "splats" && job.input.refine ? "Refined" : "Draft"} splats`,
        },
      ));
    const nodeId = `node_${randomUUID()}`;
    await this.store.updateScene((state) => {
      applyCommand(state, {
        type: "nodes.put",
        nodes: [
          {
            id: nodeId,
            name: asset.name,
            kind: "splat",
            assetId: asset.id,
            jobId: job.id,
            parentId: null,
            visible: true,
            transform: identity(),
          },
        ],
      });
      (state.resultApplications[job.id] ??= []).push("splat");
      if (job.interactive)
        applyCommand(state, { type: "selection.set", ids: [nodeId] });
    });
    return { asset, nodeIds: [nodeId] };
  }
  async cancel(id: string) {
    const job = this.store.current.jobs[id];
    if (!job || !["queued", "running"].includes(job.status))
      throw new Error("Job is not active");
    await this.store.updateJob(id, (current) => {
      Object.assign(current, {
        status: "cancelled",
        updatedAt: Date.now(),
        message:
          "Stopped locally; the provider may still finish and bill this request",
      });
    });
    this.reportJob(this.store.current.jobs[id], "summary");
    this.active.get(id)?.abort(new Error("Cancelled"));
    const childId =
      job.childJobId ??
      `${id}-${job.input.kind === "image" ? "pose" : "reconstruct"}`;
    const child = this.store.current.jobs[childId];
    if (child && ["queued", "running"].includes(child.status))
      await this.cancel(childId);
    if (
      (job.input.kind === "fal" ||
        job.input.kind === "nano" ||
        job.input.kind === "image") &&
      job.remoteId
    )
      await falClient().queue.cancel(
        job.input.kind === "nano" ? job.input.settings.model : job.input.model,
        { requestId: job.remoteId },
      );
  }
  async retry(id: string) {
    const job = this.store.current.jobs[id];
    if (!job || !["failed", "cancelled"].includes(job.status))
      throw new Error("Only failed or cancelled jobs can be retried");
    const composition = job.compositionJobId
      ? this.store.current.jobs[job.compositionJobId]
      : undefined;
    if (composition?.status === "failed" || composition?.status === "cancelled")
      await this.retry(composition.id);
    if (
      (job.input.kind === "fal" ||
        job.input.kind === "nano" ||
        job.input.kind === "image") &&
      job.submittedAt &&
      !job.remoteId
    )
      throw new Error(
        "FAL may have accepted the earlier submission. Check FAL history, then explicitly submit a new job if needed.",
      );
    // Retain the request and operation ID; recovery must not submit a second paid job.
    await this.store.updateJob(id, (current) => {
      Object.assign(current, {
        status: "queued",
        error: undefined,
        updatedAt: Date.now(),
        message: "Resuming request",
      });
    });
    this.reportJob(this.store.current.jobs[id], "summary");
    this.pump();
    return id;
  }
  async close() {
    this.stopped = true;
    this.unsubscribe();
    await this.captionScan;
    for (const controller of this.active.values())
      controller.abort(new Error("Server is stopping"));
    await Promise.allSettled([...this.running]);
    await this.renderer.close();
  }

  private async composeAtlasPrompt(job: Job, signal: AbortSignal) {
    const client = worldLabs();
    const saved = job.request as
      Awaited<ReturnType<typeof buildAtlasComposition>> | undefined;
    if (
      saved &&
      (!Array.isArray(saved.body?.frames) ||
        !Array.isArray(saved.frameHashes) ||
        saved.body.frames.length !== saved.frameHashes.length)
    )
      throw new Error(
        "This Atlas prompt was queued with an obsolete schema. Submit a new round.",
      );
    const request =
      saved ?? (await buildAtlasComposition(this.store, job, client, signal));
    await this.patch(job.id, {
      request,
      message:
        job.input.kind === "atlasCaption"
          ? "Captioning image"
          : "Composing Atlas prompt",
    });
    try {
      const operation = job.remoteId
        ? await client.operations.get(job.remoteId, { signal })
        : await client.tasks.atlasComposePrompt(request.body, {
            idempotencyKey: job.id,
            signal,
          });
      if (!job.remoteId) await this.patch(job.id, { remoteId: operation.id });
      const completed = await client.operations.wait(operation, {
        signal,
        retryNetworkErrors: true,
      });
      if (completed.error)
        throw new Error(
          completed.error.message ?? "Atlas prompt composition failed",
        );
      const prompt = completed.response?.enhancedPrompt;
      const frames = completed.response?.frames;
      if (
        typeof prompt !== "string" ||
        !prompt.trim() ||
        !Array.isArray(frames) ||
        frames.length !== request.frameHashes.length ||
        frames.some((frame, i) => {
          const caption = frame?.caption;
          const input = request.body.frames[i];
          return (
            typeof caption !== "string" ||
            !caption.trim() ||
            caption.length > 4500 ||
            ("caption" in input && caption !== input.caption)
          );
        })
      )
        throw new Error(
          "Atlas returned an incomplete or misordered prompt composition",
        );
      await Promise.all(
        request.frameHashes.flatMap((hash, i) =>
          "imageAsset" in request.body.frames[i]
            ? [this.store.saveReferenceCaption(hash, frames[i].caption)]
            : [],
        ),
      );
      return prompt;
    } catch (error) {
      if (error instanceof ApiError && error.response.status === 404)
        throw new Error(
          "Atlas prompt composition is unavailable at the configured API URL",
        );
      throw error;
    }
  }
}

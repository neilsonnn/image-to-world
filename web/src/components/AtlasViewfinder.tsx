import { Aperture, Flag, TextAa, VideoCamera, X } from "@phosphor-icons/react";
import { Button, TextField } from "@radix-ui/themes";
import { useState } from "react";
import { atlasContextNodes, isGeneratedGuide } from "../../../core/captures";
import { atlasPairCaption } from "../../../core/generation";
import { availableSlug, frameSlugs } from "../../../core/frame-work";
import {
  useClientState,
  useImageToWorldClient,
  useWorkspaceData,
} from "../lib/client";
import { Hint, ToolbarIconButton, ToolbarPopover } from "./ui";

export function AtlasViewfinder({
  frameSlug,
  moving,
  placing,
  onMove,
  onConfirm,
  onCancel,
}: {
  frameSlug?: string;
  moving: boolean;
  placing: boolean;
  onMove: () => void;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const { command, getWorkspace, safeCommand, setError } =
    useImageToWorldClient();
  const workspace = useWorkspaceData(
    ["atlasRound", "nodes", "assets", "jobs"],
    ["atlas", "atlasDraft", "enhancedCaption", "prompt"],
  );
  const canCheckpoint = Object.values(workspace.nodes).some(
    (node) => node.kind === "capture" && isGeneratedGuide(workspace, node),
  );
  const requireCaptions = useClientState(
    (state) => state.status?.atlasCaptionsRequired ?? false,
  );
  const hasContext =
    atlasContextNodes(workspace, undefined, null, requireCaptions).length > 0;
  const round = workspace.atlasRound;
  const openRound =
    round &&
    !round.decision &&
    (round.jobIds.length === 2 ||
      round.jobIds.some((id) =>
        ["queued", "running"].includes(workspace.jobs[id]?.status),
      ))
      ? round
      : null;
  const draft = workspace.settings.atlasDraft;
  const compositionId =
    openRound && workspace.jobs[openRound.jobIds[0]]?.compositionJobId;
  const composition = compositionId ? workspace.jobs[compositionId] : undefined;
  const cached =
    composition?.enhancedViewCaption ??
    workspace.settings.enhancedCaption?.text;
  const rendering = openRound?.jobIds.some(
    (id) => workspace.jobs[id]?.status === "running",
  );
  const [draftText, setDraftText] = useState<string>();
  const [submitting, setSubmitting] = useState(false);
  const prompt = openRound?.caption ?? draftText ?? atlasPairCaption(workspace);
  const captionReady = composition
    ? composition.status === "succeeded"
    : workspace.settings.enhancedCaption?.prompt === prompt;
  const generationReady = openRound?.jobIds.every(
    (id) => workspace.jobs[id]?.status === "succeeded",
  );
  const report = (error: unknown) =>
    setError(error instanceof Error ? error.message : String(error));

  const savePrompt = async () => {
    if (draftText === undefined) return;
    const current = getWorkspace();
    const text = draftText.trim();
    try {
      if (text !== atlasPairCaption(current))
        await command({
          type: "workspace.update",
          settings: { atlasDraft: { prompt: text } },
        });
      setDraftText(undefined);
    } catch (error) {
      report(error);
    }
  };

  const generate = async () => {
    const current = getWorkspace();
    const target = current.settings.atlasDraft?.camera;
    if (!target) return;
    setSubmitting(true);
    try {
      await command({
        type: "generation.submit",
        request: {
          kind: "view.pair",
          frameSlug: availableSlug(
            `${frameSlug ?? "Atlas"} view`,
            new Set(frameSlugs(current.nodes).values()),
          ),
          ...(draftText !== undefined &&
          draftText.trim() !== atlasPairCaption(current)
            ? { prompt: draftText.trim() }
            : {}),
        },
      });
      setDraftText(undefined);
    } catch (error) {
      report(error);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className="atlas-viewfinder floating-toolbar"
      role="toolbar"
      aria-label="Atlas viewfinder"
    >
      <Hint label="Move">
        <Button
          size="1"
          variant={moving ? "solid" : "surface"}
          color="gray"
          aria-keyshortcuts={moving ? "Enter" : undefined}
          onClick={moving ? onConfirm : onMove}
          disabled={Boolean(openRound)}
        >
          <VideoCamera
            className="atlas-stage-icon"
            data-progress={
              moving || placing
                ? "active"
                : draft?.camera || openRound
                  ? "done"
                  : "idle"
            }
            aria-hidden="true"
          />
          <span>{moving ? "Confirm" : "Move"}</span>
        </Button>
      </Hint>
      {moving && (
        <ToolbarIconButton label="Cancel" onClick={onCancel}>
          <X />
        </ToolbarIconButton>
      )}
      <TextField.Root
        size="1"
        className="atlas-viewfinder-prompt"
        aria-label="Atlas prompt"
        placeholder="Describe the next view"
        value={prompt}
        readOnly={Boolean(openRound)}
        onChange={(event) => setDraftText(event.target.value)}
        onBlur={() => void savePrompt()}
        onKeyDown={(event) => {
          if (event.key === "Enter") event.currentTarget.blur();
        }}
      />
      <ToolbarPopover
        label="Compose"
        icon={
          <TextAa
            className="atlas-stage-icon"
            data-progress={
              composition?.status === "running"
                ? "active"
                : captionReady
                  ? "done"
                  : "idle"
            }
            aria-hidden="true"
          />
        }
        width={360}
        side="top"
      >
        {cached ? (
          <pre className="atlas-enhanced-prompt">{cached}</pre>
        ) : (
          <p>No composed prompt yet.</p>
        )}
      </ToolbarPopover>
      <ToolbarIconButton
        label="Generate"
        disabled={
          !draft?.camera ||
          !hasContext ||
          moving ||
          Boolean(openRound) ||
          submitting
        }
        onClick={() => void generate()}
      >
        <Aperture
          className="atlas-stage-icon"
          data-progress={
            rendering || submitting
              ? "active"
              : generationReady
                ? "done"
                : "idle"
          }
          aria-hidden="true"
        />
      </ToolbarIconButton>
      <Hint label="Keep all current Frames as inputs">
        <Button
          size="1"
          variant="surface"
          color="gray"
          disabled={!canCheckpoint}
          onClick={() => void safeCommand({ type: "context.checkpoint" })}
        >
          <Flag />
          Checkpoint
        </Button>
      </Hint>
    </div>
  );
}

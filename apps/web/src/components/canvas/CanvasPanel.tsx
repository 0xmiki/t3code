import { useAtomValue } from "@effect/atom-react";
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { CanvasId, CanvasSummary, EnvironmentId, ProjectId } from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { Check, ChevronDown, Ellipsis, Plus } from "lucide-react";
import { useState } from "react";

import { requestConfirmDialog } from "~/confirmDialog";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "~/components/ui/menu";
import { toastManager } from "~/components/ui/toast";
import { appAtomRegistry } from "~/rpc/atomRegistry";

import { CanvasEditorView } from "./CanvasEditorView";
import { canvasCommands, canvasList } from "./canvasState";

const selectedKey = (environmentId: EnvironmentId, projectId: ProjectId) =>
  `t3code:canvas-selected:v1:${environmentId}:${projectId}`;

function readSelected(environmentId: EnvironmentId, projectId: ProjectId): CanvasId | null {
  try {
    return localStorage.getItem(selectedKey(environmentId, projectId)) as CanvasId | null;
  } catch {
    return null;
  }
}

function writeSelected(environmentId: EnvironmentId, projectId: ProjectId, id: CanvasId) {
  try {
    localStorage.setItem(selectedKey(environmentId, projectId), id);
  } catch {
    // The choice is a convenience; the first canvas opens without it.
  }
}

/** The Canvas surface: a project's canvases, one open in the editor. */
export default function CanvasPanel(props: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
}) {
  const gt = useGT();
  const { environmentId, projectId } = props;
  const list = useAtomValue(canvasList({ environmentId, input: { projectId } }));
  const [selected, setSelected] = useState(() => readSelected(environmentId, projectId));
  const [renaming, setRenaming] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const canvases: ReadonlyArray<CanvasSummary> = list._tag === "Success" ? list.value.canvases : [];
  const current = canvases.find((canvas) => canvas.id === selected) ?? canvases[0] ?? null;

  const select = (id: CanvasId) => {
    setSelected(id);
    writeSelected(environmentId, projectId, id);
  };

  const fail = (
    title: string,
    result: { readonly cause: Parameters<typeof squashAtomCommandFailure>[0]["cause"] },
  ) => {
    const error = squashAtomCommandFailure(result);
    toastManager.add({
      type: "error",
      title,
      description: error instanceof Error ? error.message : null,
    });
  };

  const create = async () => {
    setBusy(true);
    const result = await runAtomCommand(
      appAtomRegistry,
      canvasCommands.create,
      {
        environmentId,
        input: { projectId, name: gt("Canvas {count}", { count: canvases.length + 1 }) },
      },
      { reportFailure: false },
    );
    setBusy(false);
    if (result._tag === "Failure") return fail(gt("Could not create a canvas."), result);
    select(result.value.id);
  };

  const rename = async (canvas: CanvasSummary, name: string) => {
    setRenaming(null);
    const trimmed = name.trim();
    if (trimmed === "" || trimmed === canvas.name) return;
    const result = await runAtomCommand(
      appAtomRegistry,
      canvasCommands.rename,
      { environmentId, input: { projectId, canvasId: canvas.id, name: trimmed } },
      { reportFailure: false },
    );
    if (result._tag === "Failure") fail(gt("Could not rename the canvas."), result);
  };

  const remove = async (canvas: CanvasSummary) => {
    const confirmed =
      (await requestConfirmDialog(
        gt("Delete the canvas “{name}”?\nIt moves to the server's canvas trash folder.", {
          name: canvas.name,
        }),
        { variant: "destructive" },
      )) ?? true;
    if (!confirmed) return;
    const result = await runAtomCommand(
      appAtomRegistry,
      canvasCommands.delete,
      { environmentId, input: { projectId, canvasId: canvas.id } },
      { reportFailure: false },
    );
    if (result._tag === "Failure") fail(gt("Could not delete the canvas."), result);
  };

  if (list._tag === "Failure") {
    return (
      <div className="flex h-full items-center justify-center p-6 text-center text-muted-foreground text-sm">
        <T>Canvases are unavailable. Update this environment's T3 Code server to use them.</T>
      </div>
    );
  }

  if (current === null) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center">
        <p className="text-muted-foreground text-sm">
          {list._tag === "Initial" ? (
            <T>Loading canvases…</T>
          ) : (
            <T>Sketch ideas here, and ask agents to draw, read, and edit canvases with you.</T>
          )}
        </p>
        {list._tag === "Success" ? (
          <Button disabled={busy} onClick={() => void create()}>
            <Plus />
            <T>New canvas</T>
          </Button>
        ) : null}
      </div>
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex h-9 shrink-0 items-center gap-1 border-b px-2">
        {renaming === current.id ? (
          <Input
            size="compact"
            className="max-w-64"
            aria-label={gt("Canvas name")}
            defaultValue={current.name}
            ref={(element) => element?.select()}
            onBlur={(event) => void rename(current, event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") event.currentTarget.blur();
              if (event.key === "Escape") setRenaming(null);
            }}
          />
        ) : (
          <Menu>
            <MenuTrigger
              render={<Button variant="ghost" size="compact" aria-label={gt("Switch canvas")} />}
            >
              <span className="max-w-56 truncate">{current.name}</span>
              <ChevronDown />
            </MenuTrigger>
            <MenuPopup align="start" side="bottom" sideOffset={4}>
              {canvases.map((canvas) => (
                <MenuItem key={canvas.id} onClick={() => select(canvas.id)}>
                  {canvas.id === current.id ? <Check /> : <span className="size-4" />}
                  <span className="min-w-0 truncate">{canvas.name}</span>
                </MenuItem>
              ))}
              <MenuSeparator />
              <MenuItem disabled={busy} onClick={() => void create()}>
                <Plus />
                <T>New canvas</T>
              </MenuItem>
            </MenuPopup>
          </Menu>
        )}
        <div className="flex-1" />
        <Menu>
          <MenuTrigger
            render={
              <Button variant="ghost-muted" size="icon-xs" aria-label={gt("Canvas actions")} />
            }
          >
            <Ellipsis />
          </MenuTrigger>
          <MenuPopup align="end" side="bottom" sideOffset={4}>
            <MenuItem onClick={() => setRenaming(current.id)}>
              <T>Rename</T>
            </MenuItem>
            <MenuItem onClick={() => void remove(current)}>
              <T>Delete</T>
            </MenuItem>
          </MenuPopup>
        </Menu>
      </div>
      <div className="relative min-h-0 flex-1">
        <CanvasEditorView
          key={`${environmentId}:${projectId}:${current.id}`}
          environmentId={environmentId}
          projectId={projectId}
          canvasId={current.id}
        />
      </div>
    </div>
  );
}

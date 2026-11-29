import type { CanvasEditor, EditorSnapshot } from "@t3tools/canvas/editor";
import { CANVAS_ICONS } from "@t3tools/canvas/icons";
import type { CanvasColor, CanvasNode, CanvasNodePatch } from "@t3tools/contracts";
import { msg, T, useGT, useMessages } from "gt-react";
import type { ReactNode } from "react";

import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { Switch } from "~/components/ui/switch";
import { Textarea } from "~/components/ui/textarea";
import { Toggle, ToggleGroup } from "~/components/ui/toggle-group";

const SOFT_SHADOW = [
  { x: 0, y: 1, blur: 3, color: "rgba(15,23,42,0.08)" },
  { x: 0, y: 8, blur: 24, color: "rgba(15,23,42,0.06)" },
] as const;

const COLOR = /^(?:ink|transparent|#[0-9a-fA-F]{3,8}|(?:rgba?|hsla?)\([0-9a-z.,%\s/+-]{1,60}\))$/;

const SIZING = [
  { value: "fixed", label: msg("Fixed", { $context: "canvas size mode" }) },
  { value: "hug", label: msg("Hug", { $context: "canvas size mode: fit content" }) },
  { value: "fill", label: msg("Fill", { $context: "canvas size mode: stretch to parent" }) },
] as const;
const LAYOUTS = [
  { value: "none", label: msg("Free", { $context: "canvas layout: no auto layout" }) },
  { value: "row", label: msg("Row", { $context: "canvas layout direction" }) },
  { value: "column", label: msg("Column", { $context: "canvas layout direction" }) },
] as const;
const ALIGNS = [
  { value: "start", label: msg("Start", { $context: "canvas alignment" }) },
  { value: "center", label: msg("Center", { $context: "canvas alignment" }) },
  { value: "end", label: msg("End", { $context: "canvas alignment" }) },
  { value: "stretch", label: msg("Stretch", { $context: "canvas alignment" }) },
] as const;
const JUSTIFIES = [
  { value: "start", label: msg("Start", { $context: "canvas alignment" }) },
  { value: "center", label: msg("Center", { $context: "canvas alignment" }) },
  { value: "end", label: msg("End", { $context: "canvas alignment" }) },
  {
    value: "space-between",
    label: msg("Between", { $context: "canvas alignment: space between" }),
  },
] as const;
const TEXT_ALIGNS = [
  { value: "left", label: msg("Left", { $context: "text alignment" }) },
  { value: "center", label: msg("Center", { $context: "text alignment" }) },
  { value: "right", label: msg("Right", { $context: "text alignment" }) },
] as const;
const WEIGHTS = [
  { value: "400", label: msg("Regular", { $context: "font weight" }) },
  { value: "500", label: msg("Medium", { $context: "font weight" }) },
  { value: "600", label: msg("Semibold", { $context: "font weight" }) },
  { value: "700", label: msg("Bold", { $context: "font weight" }) },
] as const;
const FITS = [
  { value: "cover", label: msg("Cover", { $context: "image fit" }) },
  { value: "contain", label: msg("Contain", { $context: "image fit" }) },
  { value: "fill", label: msg("Stretch", { $context: "image fit" }) },
] as const;
const DASHES = [
  { value: "solid", label: msg("Solid", { $context: "line style" }) },
  { value: "dashed", label: msg("Dashed", { $context: "line style" }) },
  { value: "dotted", label: msg("Dotted", { $context: "line style" }) },
] as const;

function Row(props: { readonly label: ReactNode; readonly children: ReactNode }) {
  return (
    <div className="flex min-w-0 items-center gap-2">
      <span className="w-16 shrink-0 text-muted-foreground text-xs">{props.label}</span>
      <div className="flex min-w-0 flex-1 items-center gap-1">{props.children}</div>
    </div>
  );
}

function Section(props: { readonly title: ReactNode; readonly children: ReactNode }) {
  return (
    <div className="flex flex-col gap-1.5 border-b px-3 py-2.5 last:border-b-0">
      <div className="font-medium text-xs">{props.title}</div>
      {props.children}
    </div>
  );
}

/** Commits on Enter or blur; `key` resets it when the value changes elsewhere. */
function NumberField(props: {
  readonly label: string;
  readonly value: number | undefined;
  readonly onCommit: (value: number) => void;
  readonly min?: number;
}) {
  const commit = (raw: string) => {
    const value = Number(raw);
    if (raw.trim() === "" || !Number.isFinite(value)) return;
    if (value !== props.value)
      props.onCommit(Math.max(props.min ?? -1e6, Math.round(value * 100) / 100));
  };
  return (
    <Input
      key={String(props.value)}
      size="compact"
      aria-label={props.label}
      inputMode="decimal"
      defaultValue={props.value === undefined ? "" : String(props.value)}
      onBlur={(event) => commit(event.currentTarget.value)}
      onKeyDown={(event) => {
        if (event.key === "Enter") commit(event.currentTarget.value);
      }}
    />
  );
}

function ColorField(props: {
  readonly label: string;
  readonly value: CanvasColor | null | undefined;
  readonly onCommit: (value: CanvasColor) => void;
}) {
  const gt = useGT();
  const hex = props.value && /^#[0-9a-fA-F]{6}$/.test(props.value) ? props.value : "#000000";
  const commit = (raw: string) => {
    const value = raw.trim();
    if (COLOR.test(value) && value !== props.value) props.onCommit(value);
  };
  return (
    <>
      <input
        type="color"
        aria-label={props.label}
        value={hex}
        className="size-7 shrink-0 cursor-pointer rounded-md border bg-transparent p-0.5"
        onChange={(event) => commit(event.target.value)}
      />
      <Input
        key={String(props.value)}
        size="compact"
        aria-label={props.label}
        defaultValue={props.value ?? ""}
        placeholder={gt("None", { $context: "no color" })}
        onBlur={(event) => commit(event.currentTarget.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter") commit(event.currentTarget.value);
        }}
      />
    </>
  );
}

function Choice<const Value extends string>(props: {
  readonly label: string;
  readonly options: ReadonlyArray<{
    readonly value: Value;
    readonly label: Parameters<ReturnType<typeof useMessages>>[0];
  }>;
  readonly value: Value;
  readonly onChange: (value: Value) => void;
}) {
  const messages = useMessages();
  return (
    <ToggleGroup
      aria-label={props.label}
      className="w-full *:flex-1"
      value={[props.value]}
      onValueChange={(next) => {
        const value = props.options.find((option) => option.value === next[0])?.value;
        if (value !== undefined && value !== props.value) props.onChange(value);
      }}
    >
      {props.options.map((option) => (
        <Toggle key={option.value} value={option.value}>
          {messages(option.label)}
        </Toggle>
      ))}
    </ToggleGroup>
  );
}

function FrameProperties(props: {
  readonly node: Extract<CanvasNode, { type: "frame" }>;
  readonly set: (patch: CanvasNodePatch) => void;
}) {
  const gt = useGT();
  const { node, set } = props;
  const layout = node.layout ?? "none";
  const padding = typeof node.padding === "number" ? node.padding : (node.padding?.[0] ?? 0);
  return (
    <>
      <Section title={<T>Size</T>}>
        <Row label={gt("Width")}>
          <NumberField
            label={gt("Width")}
            value={node.width}
            min={0}
            onCommit={(width) => set({ width, widthMode: "fixed" })}
          />
        </Row>
        <Choice
          label={gt("Width sizing")}
          options={SIZING}
          value={node.widthMode ?? "fixed"}
          onChange={(widthMode) => set({ widthMode })}
        />
        <Row label={gt("Height")}>
          <NumberField
            label={gt("Height")}
            value={node.height}
            min={0}
            onCommit={(height) => set({ height, heightMode: "fixed" })}
          />
        </Row>
        <Choice
          label={gt("Height sizing")}
          options={SIZING}
          value={node.heightMode ?? "fixed"}
          onChange={(heightMode) => set({ heightMode })}
        />
      </Section>
      <Section title={<T>Auto layout</T>}>
        <Choice
          label={gt("Layout")}
          options={LAYOUTS}
          value={layout}
          onChange={(next) => set({ layout: next })}
        />
        {layout === "none" ? null : (
          <>
            <Row label={gt("Gap")}>
              <NumberField
                label={gt("Gap")}
                value={node.gap ?? 0}
                min={0}
                onCommit={(gap) => set({ gap })}
              />
            </Row>
            <Row label={gt("Padding")}>
              <NumberField
                label={gt("Padding")}
                value={padding}
                min={0}
                onCommit={(value) => set({ padding: value })}
              />
            </Row>
            <Choice
              label={gt("Align")}
              options={ALIGNS}
              value={node.align === "baseline" ? "start" : (node.align ?? "start")}
              onChange={(align) => set({ align })}
            />
            <Choice
              label={gt("Justify")}
              options={JUSTIFIES}
              value={node.justify === "space-around" ? "space-between" : (node.justify ?? "start")}
              onChange={(justify) => set({ justify })}
            />
            <Row label={gt("Wrap")}>
              <Switch
                size="sm"
                checked={node.wrap ?? false}
                onCheckedChange={(wrap) => set({ wrap })}
              />
            </Row>
          </>
        )}
      </Section>
      <Section title={<T>Style</T>}>
        <Row label={gt("Fill")}>
          {typeof node.fill === "object" && node.fill !== null ? (
            <span className="text-muted-foreground text-xs">
              <T>Gradient</T>
            </span>
          ) : (
            <ColorField label={gt("Fill")} value={node.fill} onCommit={(fill) => set({ fill })} />
          )}
          {node.fill ? (
            <Button variant="ghost-muted" size="compact" onClick={() => set({ fill: null })}>
              <T>None</T>
            </Button>
          ) : null}
        </Row>
        <Row label={gt("Border")}>
          <ColorField
            label={gt("Border color")}
            value={node.border?.color}
            onCommit={(color) => set({ border: { width: node.border?.width ?? 1, color } })}
          />
        </Row>
        <Row label={gt("Border width")}>
          <NumberField
            label={gt("Border width")}
            value={node.border?.width ?? 0}
            min={0}
            onCommit={(width) =>
              set({
                border: width === 0 ? null : { color: node.border?.color ?? "#cbd5e1", width },
              })
            }
          />
        </Row>
        <Row label={gt("Radius")}>
          <NumberField
            label={gt("Radius")}
            value={typeof node.radius === "number" ? node.radius : (node.radius?.[0] ?? 0)}
            min={0}
            onCommit={(radius) => set({ radius })}
          />
        </Row>
        <Row label={gt("Shadow")}>
          <Switch
            size="sm"
            checked={(node.shadows?.length ?? 0) > 0}
            onCheckedChange={(on) => set({ shadows: on ? [...SOFT_SHADOW] : [] })}
          />
        </Row>
        <Row label={gt("Clip")}>
          <Switch size="sm" checked={node.clip ?? true} onCheckedChange={(clip) => set({ clip })} />
        </Row>
      </Section>
    </>
  );
}

function TextProperties(props: {
  readonly node: Extract<CanvasNode, { type: "text" }>;
  readonly set: (patch: CanvasNodePatch) => void;
}) {
  const gt = useGT();
  const { node, set } = props;
  return (
    <Section title={<T>Text</T>}>
      <Textarea
        key={node.text}
        size="sm"
        aria-label={gt("Text")}
        defaultValue={node.text}
        onBlur={(event) => {
          if (event.currentTarget.value !== node.text) set({ text: event.currentTarget.value });
        }}
      />
      <Row label={gt("Size")}>
        <NumberField
          label={gt("Font size")}
          value={node.fontSize ?? 16}
          min={4}
          onCommit={(fontSize) => set({ fontSize })}
        />
      </Row>
      <Choice
        label={gt("Font weight")}
        options={WEIGHTS}
        value={String(node.fontWeight ?? 400) as "400" | "500" | "600" | "700"}
        onChange={(weight) => set({ fontWeight: Number(weight) })}
      />
      <Row label={gt("Line height")}>
        <NumberField
          label={gt("Line height")}
          value={node.lineHeight ?? 1.4}
          min={0.5}
          onCommit={(lineHeight) => set({ lineHeight })}
        />
      </Row>
      <Row label={gt("Color")}>
        <ColorField
          label={gt("Text color")}
          value={node.color ?? "ink"}
          onCommit={(color) => set({ color })}
        />
      </Row>
      <Choice
        label={gt("Text alignment")}
        options={TEXT_ALIGNS}
        value={node.textAlign === "justify" ? "left" : (node.textAlign ?? "left")}
        onChange={(textAlign) => set({ textAlign })}
      />
      <Choice
        label={gt("Width sizing")}
        options={SIZING}
        value={node.widthMode ?? "hug"}
        onChange={(widthMode) => set({ widthMode })}
      />
    </Section>
  );
}

function LeafProperties(props: {
  readonly node: CanvasNode;
  readonly set: (patch: CanvasNodePatch) => void;
}) {
  const gt = useGT();
  const { node, set } = props;
  switch (node.type) {
    case "image":
      return (
        <Section title={<T>Image</T>}>
          <Choice
            label={gt("Image fit")}
            options={FITS}
            value={node.fit ?? "cover"}
            onChange={(fit) => set({ fit })}
          />
          <Row label={gt("Radius")}>
            <NumberField
              label={gt("Radius")}
              value={typeof node.radius === "number" ? node.radius : 0}
              min={0}
              onCommit={(radius) => set({ radius })}
            />
          </Row>
        </Section>
      );
    case "icon":
      return (
        <Section title={<T>Icon</T>}>
          <Row label={gt("Name")}>
            <Input
              key={node.icon}
              size="compact"
              aria-label={gt("Icon name")}
              defaultValue={node.icon}
              list="t3-canvas-icon-names"
              onBlur={(event) => {
                const icon = event.currentTarget.value.trim();
                if (icon !== node.icon && icon in CANVAS_ICONS) set({ icon });
              }}
            />
            <datalist id="t3-canvas-icon-names">
              {Object.keys(CANVAS_ICONS).map((name) => (
                <option key={name} value={name} />
              ))}
            </datalist>
          </Row>
          <Row label={gt("Size")}>
            <NumberField
              label={gt("Icon size")}
              value={node.size ?? 24}
              min={4}
              onCommit={(size) => set({ size })}
            />
          </Row>
          <Row label={gt("Color")}>
            <ColorField
              label={gt("Icon color")}
              value={node.color ?? "ink"}
              onCommit={(color) => set({ color })}
            />
          </Row>
        </Section>
      );
    case "rect":
    case "ellipse":
    case "line":
    case "draw":
      return (
        <Section title={<T>Shape</T>}>
          <Row label={gt("Stroke")}>
            <ColorField
              label={gt("Stroke color")}
              value={node.stroke ?? "ink"}
              onCommit={(stroke) => set({ stroke })}
            />
          </Row>
          <Row label={gt("Fill")}>
            <ColorField
              label={gt("Fill")}
              value={node.fill ?? null}
              onCommit={(fill) => set({ fill })}
            />
            {node.fill ? (
              <Button variant="ghost-muted" size="compact" onClick={() => set({ fill: null })}>
                <T>None</T>
              </Button>
            ) : null}
          </Row>
          <Row label={gt("Width")}>
            <NumberField
              label={gt("Stroke width")}
              value={node.strokeWidth ?? 2}
              min={0}
              onCommit={(strokeWidth) => set({ strokeWidth })}
            />
          </Row>
          <Choice
            label={gt("Line style")}
            options={DASHES}
            value={node.dash ?? "solid"}
            onChange={(dash) => set({ dash })}
          />
        </Section>
      );
    default:
      return null;
  }
}

/** Layout and style for the selected node; every change is one undo step. */
export function CanvasProperties(props: {
  readonly editor: CanvasEditor;
  readonly snapshot: EditorSnapshot;
}) {
  const gt = useGT();
  const { editor, snapshot } = props;
  const [only] = snapshot.selection;
  if (snapshot.selection.size !== 1 || only === undefined) {
    return snapshot.selection.size > 1 ? (
      <Section title={gt("{count} selected", { count: snapshot.selection.size })}>
        <Button variant="outline" size="compact" onClick={() => editor.wrapSelection("auto")}>
          <T>Wrap in auto layout</T>
        </Button>
        <Button variant="outline" size="compact" onClick={() => editor.wrapSelection("none")}>
          <T>Wrap in frame</T>
        </Button>
      </Section>
    ) : (
      <div className="px-3 py-2.5 text-muted-foreground text-xs">
        <T>Select something to edit its layout and style.</T>
      </div>
    );
  }
  const entry = snapshot.index.get(only);
  if (!entry) return null;
  const { node, parent } = entry;
  const set = (patch: CanvasNodePatch) => editor.apply([{ op: "update", id: node.id, set: patch }]);
  const flowing = parent !== null && (parent.layout ?? "none") !== "none" && node.absolute !== true;
  return (
    <>
      <Section title={<T>Layer</T>}>
        <Row label={gt("Name")}>
          <Input
            key={node.name ?? ""}
            size="compact"
            aria-label={gt("Layer name")}
            defaultValue={node.name ?? ""}
            placeholder={node.type}
            onBlur={(event) => {
              const name = event.currentTarget.value.trim();
              if (name !== (node.name ?? "")) set({ name });
            }}
          />
        </Row>
        {flowing ? (
          <Row label={gt("Absolute")}>
            <Switch size="sm" checked={false} onCheckedChange={(absolute) => set({ absolute })} />
          </Row>
        ) : (
          <Row label={gt("Position")}>
            <NumberField label={gt("X position")} value={node.x} onCommit={(x) => set({ x })} />
            <NumberField label={gt("Y position")} value={node.y} onCommit={(y) => set({ y })} />
          </Row>
        )}
        <Row label={gt("Opacity")}>
          <NumberField
            label={gt("Opacity")}
            value={Math.round((node.opacity ?? 1) * 100)}
            min={0}
            onCommit={(value) => set({ opacity: Math.min(1, value / 100) })}
          />
        </Row>
      </Section>
      {node.type === "frame" ? (
        <FrameProperties node={node} set={set} />
      ) : node.type === "text" ? (
        <TextProperties node={node} set={set} />
      ) : (
        <LeafProperties node={node} set={set} />
      )}
    </>
  );
}

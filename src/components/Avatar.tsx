// Bot avatar — the Ember mascot (EmberAvatar.tsx), wrapped
// in the app's Avatar API so no call site changes: per-bot
// color becomes a body gradient, the app's one-shot motion beats borrow the
// face/state for a moment, and the eyes follow the pointer. The previous
// hand-built Ember body + face engine (ember-engine/face/driver) is gone;
// EmberAvatar owns morphing, blinking, drift, body motion and effects.
import { DesktopImg } from "./DesktopImg";
import {
  forwardRef,
  memo,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import { liveEventsOpened } from "@/lib/live-events";
import { EMBER_COLORS, type EmberColor, type EmberMotion, type EmberState } from "@/lib/mascot";
import {
  EmberAvatar as EmberMascot,
  DEFAULT_SILHOUETTE,
  type EmberAvatarHandle as EmberMascotHandle,
  type EmberSilhouette,
} from "./EmberAvatar";
import { avatarFraming, botAvatarProfile, type BotAvatarCrop } from "../../shared/bot-avatar";
import { MASCOT_BODIES, MASCOT_BODY_NAMES, botMascotBody, type MascotBodyId } from "../../shared/mascot-bodies";
import { MASCOT_PROP_MIN_PX, botMascotProp, type MascotPropId } from "../../shared/mascot-props";

/**
 * The pack's baked-in silhouette was exported with the body fill hardcoded
 * to black instead of the {{GRADIENT}} placeholder the component
 * substitutes, which painted every bot the same. Restore the slot so the
 * per-bot gradient actually lands on the body.
 */
const GRADIENT_SILHOUETTE: EmberSilhouette = {
  ...DEFAULT_SILHOUETTE,
  body: DEFAULT_SILHOUETTE.body.replace(/fill="#000000"/g, 'fill="{{GRADIENT}}"'),
};

/**
 * The silhouette a body id wears. Unknown, missing or corrupt ids fall back to
 * the Ember flame, so a stale profile can never render an empty mascot.
 */
export function mascotSilhouette(body: unknown): EmberSilhouette {
  const id = botMascotBody(body);
  if (id === "ember") return GRADIENT_SILHOUETTE;
  const { name: _name, id: _id, ...shape } = MASCOT_BODIES[id];
  return { ...shape, name: MASCOT_BODY_NAMES[id] };
}

export const EYE_SCALE = 1.12;
export const MOUTH_WEIGHT = 11;

/**
 * How far the pointer may pull the eyes. Facing forward the full range is
 * safe; with the expressions' authored gaze they already start off-centre.
 */
const POINTER_GAZE = { forward: 1, authored: 0.25 };

/**
 * What a one-shot motion does while it plays: EmberAvatar animates the body
 * per state, so borrowing the state for a beat moves body and face together.
 */
interface MotionFaces
  extends Partial<
    Record<Exclude<EmberMotion, "none">, { state?: EmberState; blink?: boolean; spin?: number }>
  > {}

const MOTION_FACE: MotionFaces = {
  arrive: { state: "spawning", spin: 900 },
  switch: { state: "waking", spin: 620 },
  customize: { state: "proud", blink: true },
  alert: { state: "alerting" },
  thinking: { state: "thinking" },
  working: { state: "working" },
  launch: { state: "loading" },
  success: { state: "happy", blink: true },
  celebrate: { state: "celebrate", spin: 700 },
  blink: { blink: true },
  surprise: { state: "surprised", blink: true },
  failure: { state: "sad" },
};

/** How long a one-shot motion holds its state before the bot's own returns. */
const MOTION_FACE_MS = 1400;

/** Channel-wise mix of a hex color toward another, t in 0..1. */
function mix(hex: string, toward: string, t: number): string {
  const a = Number.parseInt(hex.slice(1), 16);
  const b = Number.parseInt(toward.slice(1), 16);
  const channel = (shift: number) => {
    const va = (a >> shift) & 0xff;
    const vb = (b >> shift) & 0xff;
    return Math.round(va + (vb - va) * t);
  };
  return `#${[channel(16), channel(8), channel(0)]
    .map((part) => part.toString(16).padStart(2, "0"))
    .join("")}`;
}

/**
 * Bot color -> the mascot's three-stop body gradient (highlight, base,
 * shadow), with the same light/dark spread as the pack's default green
 * ["#9FE6B5", "#3FAE6E", "#1C7A4C"].
 */
const gradientFor = (color: EmberColor): [string, string, string] => {
  const fill = EMBER_COLORS[color] ?? EMBER_COLORS.orange;
  return [mix(fill, "#ffffff", 0.55), fill, mix(fill, "#000000", 0.42)];
};

export type EmberAvatarHandle = EmberMascotHandle;

export type EmberAvatarProps = {
  color: EmberColor;
  /** Mascot body id (shared/mascot-bodies.ts). Absent or unknown means the Ember flame. */
  body?: MascotBodyId | string | null;
  /** H63: the prop the mascot wears. Unknown ids draw no prop; below MASCOT_PROP_MIN_PX it is not drawn. */
  prop?: MascotPropId | string | null;
  /** Named behaviour — drives the expression pool, its cadence and blinking. */
  state?: EmberState;
  /** Pin one of the 25 faces and stop the state's own drift. */
  expression?: number;
  size?: number;
  label?: string;
  motion?: EmberMotion;
  motionKey?: number;
  /** Head turn in degrees. */
  turn?: number;
  gaze?: { x?: number; y?: number };
  spring?: number;
  eyeScale?: number;
  showMouth?: boolean;
  mouthStroke?: number;
  /**
   * Face the viewer at turn 0, cancelling each expression's authored gaze
   * direction. Off restores the engine's own drawn-in directions.
   */
  forward?: boolean;
  /** How much each expression glances around. Overrides `forward`'s 0-or-1. */
  lookAround?: number;
  /** Let the eyes follow the pointer across this avatar. */
  trackPointer?: boolean;
  /** Run the animation. Off renders the state's resting face. */
  animated?: boolean;
  /** Off holds the mascot from blinking by itself (the logo's Ember blinks only when told to). Default on, as every avatar was. */
  autoBlink?: boolean;
  /** How strongly the body itself moves, 0 to 1. 0 holds it perfectly still (the welcome: Ember stands, blinks once). */
  bodyMotion?: number;
};

function EmberAvatarComponent(
  {
    color,
    body,
    prop,
    state = "idle",
    expression,
    size = 44,
    label,
    motion = "none",
    motionKey = 0,
    turn,
    gaze,
    spring,
    eyeScale,
    showMouth,
    mouthStroke,
    forward = true,
    lookAround,
    trackPointer = true,
    animated = true,
    autoBlink = true,
    bodyMotion,
  }: EmberAvatarProps,
  ref: React.Ref<EmberAvatarHandle>,
) {
  const inner = useRef<EmberMascotHandle>(null);
  const silhouette = useMemo(() => mascotSilhouette(body), [body]);
  useImperativeHandle(ref, () => ({
    blink: () => inner.current?.blink(),
    spin: (durationMs?: number) => inner.current?.spin(durationMs),
    setExpression: (index: number) => inner.current?.setExpression(index),
  }));

  // A one-shot motion borrows the state for a moment, then hands it back.
  const [motionState, setMotionState] = useState<EmberState | null>(null);
  useEffect(() => {
    if (motion === "none" || !animated) return;
    const beat = MOTION_FACE[motion];
    if (!beat) return;
    if (beat.blink) inner.current?.blink();
    if (beat.spin) inner.current?.spin(beat.spin);
    if (!beat.state) return;
    setMotionState(beat.state);
    const timer = setTimeout(() => setMotionState(null), MOTION_FACE_MS);
    return () => clearTimeout(timer);
  }, [motion, motionKey, animated]);

  // Pointer-follow gaze, composed with any gaze the caller pins.
  const [pointer, setPointer] = useState({ x: 0, y: 0 });
  const range = forward ? POINTER_GAZE.forward : POINTER_GAZE.authored;
  const onPointerMove = (event: ReactPointerEvent<HTMLSpanElement>) => {
    if (!trackPointer || !animated) return;
    const rect = event.currentTarget.getBoundingClientRect();
    setPointer({
      x: Math.max(-1, Math.min(1, ((event.clientX - rect.left) / rect.width) * 2 - 1)) * range,
      y: Math.max(-1, Math.min(1, ((event.clientY - rect.top) / rect.height) * 2 - 1)) * range,
    });
  };
  const onPointerLeave = () => setPointer({ x: 0, y: 0 });

  return (
    <span
      className="inline-flex shrink-0"
      onPointerMove={trackPointer && animated ? onPointerMove : undefined}
      onPointerLeave={trackPointer && animated ? onPointerLeave : undefined}
    >
      {/* The drawing is rebuilt while it animates. A press on a path that is
          replaced before release gets no click, so presses land on the
          wrapper (which still tracks the pointer) or the button around it. */}
      <EmberMascot
        ref={inner}
        className="pointer-events-none"
        state={motionState ?? state}
        expression={expression}
        size={size}
        shape={silhouette}
        prop={size >= MASCOT_PROP_MIN_PX ? botMascotProp(prop) : null}
        gradient={gradientFor(color)}
        title={label ?? null}
        lookAround={lookAround ?? (forward ? 0 : 1)}
        gaze={{ x: (gaze?.x ?? 0) + pointer.x, y: (gaze?.y ?? 0) + pointer.y }}
        turn={turn}
        spring={spring}
        eyeScale={eyeScale}
        showMouth={showMouth}
        mouthStroke={mouthStroke}
        paused={!animated}
        autoBlink={autoBlink}
        motion={bodyMotion}
      />
    </span>
  );
}

export const EmberAvatar = memo(forwardRef(EmberAvatarComponent));

export type BotAvatarProps = Omit<EmberAvatarProps, "color"> & {
  bot: {
    name?: string;
    color: EmberColor;
    avatarUrl?: string | null;
    avatarCrop?: BotAvatarCrop;
    avatarZoom?: number;
    avatarFocusX?: number;
    avatarFocusY?: number;
    mascotBody?: MascotBodyId | null;
    mascotProp?: MascotPropId | string | null;
  };
  /** How the call screen shows an image it has looked at (CallAvatar.tsx):
   *  a sprite with transparency is shown whole, uncropped and on no tile,
   *  and pixel art keeps its pixels crisp. Lists and cards never set it. */
  presentation?: { silhouette?: boolean; pixelArt?: boolean } | null;
  /** Raster from the gated float bridge, where the normal attachment URL cannot load. */
  photoDataUrl?: string;
};

const BOT_AVATAR_RADIUS = { mascot: "0", circle: "50%", rounded: "22%", square: "0" } satisfies Record<BotAvatarCrop, string>;
/** How much of a shaped tile the mascot fills, leaving room for the corners. */
const MASCOT_IN_TILE = 0.78;
/** Inset, so the edge never changes the avatar's footprint. */
const MASCOT_TILE_EDGE = "shadow-[inset_0_0_0_1px_var(--color-hairline)]";

export function BotAvatar({ bot, size = 44, label, presentation, photoDataUrl, ...mascotProps }: BotAvatarProps) {
  const profile = botAvatarProfile(bot);
  if (typeof photoDataUrl === "string" && /^data:image\/(?:png|jpeg|gif|webp);base64,[A-Za-z0-9+/]+={0,2}$/.test(photoDataUrl)) {
    return <BotAvatarPhoto key={photoDataUrl} src={photoDataUrl} bot={bot} size={size} radius="50%" label={label}
      fallback={<EmberAvatar {...mascotProps} color={bot.color} body={bot.mascotBody} prop={bot.mascotProp} size={size} label={label ?? bot.name} />} />;
  }
  const radius = BOT_AVATAR_RADIUS[profile.avatarCrop];

  if (profile.avatarCrop === "mascot" || !profile.avatarUrl) {
    const mascot = (
      <EmberAvatar
        {...mascotProps}
        color={bot.color}
        body={bot.mascotBody}
        prop={bot.mascotProp}
        size={profile.avatarCrop === "mascot" ? size : Math.round(size * MASCOT_IN_TILE)}
        label={label ?? bot.name}
      />
    );
    if (profile.avatarCrop === "mascot") return mascot;
    // A shape chosen without an image still has to show: the mascot sits in a
    // tile cut to that shape, the same frame an uploaded image would get.
    // The fill alone is invisible wherever it lands on the raised tone (the
    // profile card in light, a selected sidebar row in both skins), so the
    // tile also carries an inset hairline that draws the shape without
    // growing the box.
    return (
      <span
        data-avatar-shape={profile.avatarCrop}
        className={`inline-flex shrink-0 items-center justify-center overflow-hidden bg-raised ${MASCOT_TILE_EDGE}`}
        style={{ width: size, height: size, borderRadius: radius }}
      >
        {mascot}
      </span>
    );
  }

  return <BotAvatarPhoto key={profile.avatarUrl} src={profile.avatarUrl} bot={bot} size={size} radius={radius} label={label} presentation={presentation} />;
}

const FIRST_AVATAR_RETRY_MS = 250;
const LAST_AVATAR_RETRY_MS = 32_000;

function BotAvatarPhoto({ bot, src, size, radius, label, presentation, fallback }: Pick<BotAvatarProps, "bot" | "label" | "presentation"> & {
  src: string;
  size: number;
  radius: string;
  fallback?: ReactNode;
}) {
  const [status, setStatus] = useState<"loading" | "loaded" | "failed">("loading");
  const nextDelay = useRef(FIRST_AVATAR_RETRY_MS);
  useEffect(() => {
    if (status !== "failed" || fallback) return;
    const delay = nextDelay.current;
    const retry = () => setStatus("loading");
    const timer = delay <= LAST_AVATAR_RETRY_MS ? setTimeout(() => {
      nextDelay.current = delay * 2;
      retry();
    }, delay) : undefined;
    // A missing attachment eventually goes quiet until the connection comes back.
    const wake = () => {
      clearTimeout(timer);
      nextDelay.current = FIRST_AVATAR_RETRY_MS;
      retry();
    };
    liveEventsOpened.addEventListener("open", wake);
    window.addEventListener("online", wake);
    return () => {
      clearTimeout(timer);
      liveEventsOpened.removeEventListener("open", wake);
      window.removeEventListener("online", wake);
    };
  }, [status, fallback]);

  const visible = status === "loaded";
  const initials = bot.name?.trim().split(/\s+/, 2).map(word => [...word][0]?.toUpperCase()).join("") || "?";
  const framing = presentation?.silhouette ? null : avatarFraming(bot);
  const image = status !== "failed" && (
    <DesktopImg
      src={src}
      alt=""
      retryTicket={false}
      width={size}
      height={size}
      draggable={false}
      onError={() => setStatus("failed")}
      onLoad={() => {
        nextDelay.current = FIRST_AVATAR_RETRY_MS;
        setStatus("loaded");
      }}
      data-avatar-silhouette={presentation?.silhouette ? "true" : undefined}
      className={presentation?.silhouette ? "block shrink-0 object-contain" : "block shrink-0 bg-raised object-cover"}
      style={{
        width: size,
        height: size,
        display: visible ? undefined : "none",
        borderRadius: presentation?.silhouette || framing?.transform ? 0 : radius,
        imageRendering: presentation?.pixelArt ? "pixelated" : undefined,
        objectPosition: framing?.objectPosition,
        transform: framing?.transform,
        transformOrigin: framing?.transformOrigin,
      }}
    />
  );
  const content = (
    <>
      {!visible && (fallback ?? <InitialsAvatar initials={initials} size={size} style={{
        borderRadius: radius,
        backgroundColor: mix(EMBER_COLORS[bot.color] ?? EMBER_COLORS.orange, "#ffffff", 0.35),
        color: "#111",
      }} />)}
      {image && (framing?.transform ? (
        <span data-avatar-zoomed="" className="block shrink-0 overflow-hidden bg-raised"
          style={{ display: visible ? undefined : "none", width: size, height: size, borderRadius: radius }}>
          {image}
        </span>
      ) : image)}
    </>
  );
  return label ? <span role="img" aria-label={label} className="inline-flex shrink-0">{content}</span> : content;
}

export function InitialsAvatar({ initials, size = 32, style }: {
  initials: string;
  size?: number;
  style?: CSSProperties;
}) {
  return (
    <span
      aria-hidden="true"
      className="flex shrink-0 items-center justify-center overflow-hidden rounded-full bg-raised text-ink-secondary font-medium"
      style={{ width: size, height: size, fontSize: size * 0.38, ...style }}
    >
      {initials}
    </span>
  );
}

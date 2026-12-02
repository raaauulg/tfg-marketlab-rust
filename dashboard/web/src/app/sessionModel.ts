// The model of the market of the session on screen, and the words that name it (protocol draft 7). The reference
// model (C99H1, version 1.0, validated against the real market) keeps the words it always had («v1.0»); any other
// model is named by its own short name, with «experimental» when it is one, so that a session of a model that has
// not been validated never passes for version 1.0. What a session says of itself wins: `hello.session.experimental`
// and the `model` and `experimental` of its `verify` event; then the `models` of `/api/meta`. Every one of those
// fields may be absent (`false`, and the reference model, by default).
//
// The labels of the presets and of the default name of a session («<preset> · seed N») come from the dictionary
// when it knows the preset, and are written in the language of the page; a name given by hand is shown as it is.

import { useEffect } from "react";
import { DEFAULT_MODEL, modelsOf, type ServerMeta } from "../core/api";
import type { EventMessage, HelloMessage } from "../core/protocol";
import { DICTIONARIES, useI18n, type MessageKey, type Translate } from "../i18n";
import { useLab } from "../screens/lab/labState";
import { useApp } from "./appState";

export interface SessionModel {
  /** Id of the model (`hello.session.spec.model`, the reference model when absent). */
  id: string;
  /** Whether it is the reference model, version 1.0. */
  reference: boolean;
  /** Whether it is an experimental model, not validated against the real market. */
  experimental: boolean;
}

/** The model of a session from its `hello`, its `verify` event and the models the server offers. */
export function sessionModelOf(hello: HelloMessage | null, verify: EventMessage | null, meta: ServerMeta | null): SessionModel {
  const spec = hello?.session.spec.model;
  const verified = typeof verify?.model === "string" ? verify.model : undefined;
  const id = typeof spec === "string" && spec !== "" ? spec : (verified ?? DEFAULT_MODEL);
  const listed = (meta?.models ?? []).find((model) => model?.id === id);
  const experimental =
    (hello?.session as { experimental?: unknown } | undefined)?.experimental === true ||
    (verify?.experimental === true && (verified ?? DEFAULT_MODEL) === id) ||
    listed?.experimental === true;
  return { id, reference: id === DEFAULT_MODEL, experimental };
}

/** Short name of a model («v1.0», «v1.1»): the dictionary's (`model.short.<id>`), else the server's label, else its id. */
export function modelShort(id: string, meta: ServerMeta | null, t: Translate): string {
  const key = `model.short.${id}`;
  if (key in DICTIONARIES.es) return t(key as MessageKey);
  return modelsOf(meta).find((candidate) => candidate.id === id)?.label ?? id;
}

/** What the simulator's server writes in `hello.server`: its name and version («marketlab-dash 0.1.0»). */
const SIMULATOR_SERVER = /^marketlab-dash \d/;

/**
 * Whether the session on screen is one of the simulator: a live session of the server or a recording of one (the
 * recording keeps the server's `hello`) whose first feed is simulated. The synthetic source of the page, the
 * stand-in of the server used by the tests, a converted span of the real market and hand-made fixtures are not.
 */
export function simulatorSession(hello: HelloMessage | null): boolean {
  if (!hello || typeof hello.server !== "string" || !SIMULATOR_SERVER.test(hello.server)) return false;
  return hello.session.feeds[0]?.source === "sim" && hello.session.spec.preset !== "real";
}

/**
 * The name of the model a session without desk, injections or changes is identical to («v1.0», «v1.1»), or `null`
 * when the page cannot say it is identical to any: a source that is not the simulator, or a model without a
 * readable name (neither the dictionary nor the server's label knows it; its id is never written).
 */
export function identicalTo(hello: HelloMessage | null, model: SessionModel, meta: ServerMeta | null, t: Translate): string | null {
  if (!simulatorSession(hello)) return null;
  const key = `model.short.${model.id}`;
  if (key in DICTIONARIES.es) return t(key as MessageKey);
  const label = modelsOf(meta).find((candidate) => candidate.id === model.id)?.label;
  return typeof label === "string" && label !== "" && label !== model.id ? label : null;
}

/**
 * What the desk says of a session without seats: identical to its model (`identical`, from `identicalTo`) when
 * nothing changed it, no longer identical when something did; and, when the page cannot name a model, what the
 * session is without any claim of identity.
 */
export function pureStatus(identical: string | null, altered: boolean, t: Translate): string {
  if (identical === null) return t(altered ? "agents.desk.statusPureAlteredOther" : "agents.desk.statusPureOther");
  return t(altered ? "agents.desk.statusPureAltered" : "agents.desk.statusPure", { model: identical });
}

/** The short name with «experimental» when the model is one («v1.1 experimental»). */
export function modelTag(model: SessionModel, meta: ServerMeta | null, t: Translate): string {
  const short = modelShort(model.id, meta, t);
  return model.experimental ? t("model.tag.experimental", { model: short }) : short;
}

/**
 * The model of the session on screen. A live session of a model other than the reference asks the server for its
 * models once (the same `/api/meta` the Laboratorio reads), to know whether it is experimental; a recording, which
 * may be played without a server, says so itself (`hello.session.experimental`, its `verify` event).
 */
export function useSessionModel(): SessionModel & { short: string; tag: string; identical: string | null } {
  const t = useI18n((state) => state.t);
  const hello = useApp((state) => state.hello);
  const verify = useApp((state) => state.verify);
  const live = useApp((state) => state.kind === "live");
  const meta = useLab((state) => state.meta);
  const model = sessionModelOf(hello, verify, meta);
  useEffect(() => {
    if (!model.reference && live) void useLab.getState().loadMeta();
  }, [model.reference, live]);
  return { ...model, short: modelShort(model.id, meta, t), tag: modelTag(model, meta, t), identical: identicalTo(hello, model, meta, t) };
}

/** Label of a preset: the dictionary's (`preset.<id>`), else the server's, else its id. */
export function presetLabel(id: string, label: string | undefined, t: Translate): string {
  const key = `preset.${id}`;
  if (key in DICTIONARIES.es) return t(key as MessageKey);
  return label ?? id;
}

/**
 * The window of a session as the page names it: the label of a preset the dictionary knows that runs on the
 * synthetic perpetual («Perpetuo sintético»), else the label the server gave the window (a date and an hour).
 */
export function windowText(hello: HelloMessage | null, t: Translate): string {
  if (!hello) return "";
  const label = hello.session.feeds[0]?.window.label ?? hello.session.spec.window ?? "";
  return hello.session.spec.window === "synthetic" ? t("window.synthetic") : label;
}

/**
 * The name of a session in the language of the page. The server names a session «<label of its preset> · seed N»
 * unless it was given a name: that default name is written again with the dictionary's label of the preset and
 * «semilla N»; any other name is shown as it is.
 */
export function sessionName(hello: HelloMessage | null, t: Translate): string | undefined {
  if (!hello) return undefined;
  const { name, spec } = hello.session;
  const window = hello.session.feeds[0]?.window.label;
  const seed = spec.seed;
  if (window !== undefined && Number.isFinite(seed) && name === `${window} · seed ${seed}`) {
    return `${presetLabel(spec.preset, window, t)} · ${t("source.seed", { seed })}`;
  }
  return name;
}

/**
 * The same for a session of the server not on view (`GET /api/sessions`, protocol §5): the default name the server
 * gave it («<label of its preset> · seed N») is written again in the language of the page, a name given by hand
 * is shown as it is.
 */
export function sessionInfoName(info: { name?: unknown; preset?: unknown; seed?: unknown }, t: Translate): string | undefined {
  const name = typeof info.name === "string" ? info.name : undefined;
  const seed = info.seed;
  if (name === undefined || typeof info.preset !== "string" || typeof seed !== "number" || !Number.isFinite(seed)) return name;
  const suffix = ` · seed ${seed}`;
  if (!name.endsWith(suffix) || name.length === suffix.length) return name;
  return `${presetLabel(info.preset, name.slice(0, -suffix.length), t)} · ${t("source.seed", { seed })}`;
}

// The models of the market a server offers (`/api/meta` `models`, protocol draft 7), as the Laboratorio names
// them: by the dictionary when it knows the model (`model.<id>`), else by the label of the server.

import { DEFAULT_MODEL, modelsOf, type ServerMeta } from "../../core/api";
import { DICTIONARIES, type MessageKey, type Translate } from "../../i18n";

/** Name of a model on screen. */
export function modelName(id: string, meta: ServerMeta | null, t: Translate): string {
  const key = `model.${id}`;
  if (key in DICTIONARIES.es) return t(key as MessageKey);
  const model = modelsOf(meta).find((candidate) => candidate.id === id);
  const label = model?.label ?? id;
  return model?.experimental ? t("model.experimental", { label }) : label;
}

/**
 * What the «Preajuste» chip of the parameters shows: the reference model keeps its words («v1.0», «v1.0 con
 * cambios»); a model the dictionary knows has short words of its own (`model.chip.<id>`, the chip shares its row
 * with a button); another model is named, with «con cambios» when the list changes it.
 */
export function presetChip(model: string | undefined, changes: number, meta: ServerMeta | null, t: Translate): string {
  if (!model || model === DEFAULT_MODEL) return changes > 0 ? t("lab.params.presetChanged") : t("lab.params.presetBase");
  const chip = changes > 0 ? `model.chip.${model}.changed` : `model.chip.${model}`;
  if (chip in DICTIONARIES.es) return t(chip as MessageKey);
  const name = modelName(model, meta, t);
  return changes > 0 ? t("model.changed", { label: name }) : name;
}

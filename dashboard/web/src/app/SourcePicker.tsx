// The minimal source picker: the synthetic market (by seed), a recording (by URL or from a file) or a live
// session of the server (by id). The same choices can be made in the address (see `sources.ts`).

import { Popover } from "radix-ui";
import { useEffect, useRef, useState, type ReactElement } from "react";
import { api, type PresetInfo } from "../core/api";
import { useI18n } from "../i18n";
import { compareSessionLabel } from "../screens/compare/present";
import { Button, ChevronIcon, Select, TextField, readTheme } from "../ui";
import { useApp } from "./appState";
import { presetLabel, sessionName } from "./sessionModel";
import { createSource, rememberChoice, type SourceChoice } from "./sources";

export function SourcePicker(): ReactElement {
  const { t } = useI18n();
  const hello = useApp((state) => state.hello);
  const kind = useApp((state) => state.kind);
  const [open, setOpen] = useState(false);
  const [seed, setSeed] = useState(String(hello?.session.spec.seed ?? 1));
  const [url, setUrl] = useState("");
  const [sessionId, setSessionId] = useState("");
  const fileRef = useRef<HTMLInputElement>(null);
  // New session on the server: its presets are asked for each time the picker opens.
  const [presets, setPresets] = useState<PresetInfo[] | null>(null);
  const [noServer, setNoServer] = useState(false);
  // `serve --offline` answers `/api/meta` with `offline: true`: it makes no sessions.
  const [offline, setOffline] = useState(false);
  const [preset, setPreset] = useState("");
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  useEffect(() => {
    if (!open) return;
    let alive = true;
    setCreateError(null);
    void api.meta().then((result) => {
      if (!alive) return;
      if (!result.ok) {
        setNoServer(true);
        setPresets(null);
        return;
      }
      setNoServer(false);
      setOffline(result.data.offline === true);
      const list = result.data.presets ?? [];
      setPresets(list);
      setPreset((current) => current || (list.find((candidate) => candidate.default && candidate.available !== false) ?? list.find((candidate) => candidate.available !== false))?.id || "");
    });
    return () => {
      alive = false;
    };
  }, [open]);

  const createSession = async (): Promise<void> => {
    if (!preset) return;
    setCreating(true);
    setCreateError(null);
    const result = await api.createSession({ preset, speed: 1 });
    setCreating(false);
    if (!result.ok) {
      setCreateError(t("source.newSession.error", { reason: result.error }));
      return;
    }
    await choose({ kind: "live", sessionId: result.data.id });
  };
  const availablePresets = (presets ?? []).filter((candidate) => candidate.available !== false);

  const choose = async (choice: SourceChoice): Promise<void> => {
    setOpen(false);
    rememberChoice(choice);
    useApp.getState().start(await createSource(choice));
  };

  const kindKey = kind === "live" ? "source.live" : kind === "recording" ? "source.recording" : "source.synthetic";
  const feed = hello?.session.feeds[0];
  const seedValue = hello?.session.spec.seed;
  // A comparison is labelled from its window, span and seed in the language of the page (its name has no words);
  // the default name of any other session, from the label of its preset and its seed.
  const label = kind === "synthetic" && seedValue !== undefined ? t("source.seed", { seed: seedValue }) : (compareSessionLabel(hello, t) ?? sessionName(hello, t));
  const summary = [feed?.symbol, t(kindKey), label]
    .filter((part) => part)
    .join(" · ");
  const seedNumber = Math.max(0, Math.floor(Number(seed)));

  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger asChild>
        <button type="button" className="ml-bar-select" aria-label={t("source.pickerHelp")} title={t("source.pickerHelp")} data-testid="source-picker">
          <span className="ml-muted" data-collapse="6">
            {t("source.picker")}
          </span>
          <span className="ml-bar-select__value ml-strong">{summary}</span>
          <ChevronIcon size={10} className="ml-muted" />
        </button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content className="ml-popover ml-picker" side="bottom" align="start" sideOffset={readTheme().space2} collisionPadding={readTheme().space4}>
          <p className="ml-popover__heading">{t("source.pick.synthetic")}</p>
          <div className="ml-picker__row">
            <TextField label={t("source.seedLabel")} value={seed} onChange={setSeed} width="sm" type="number" onSubmit={() => void choose({ kind: "synthetic", seed: seedNumber, quantumMs: 100, speed: 1, prefillSeconds: 0, startPaused: false })} testId="picker-seed" />
            <Button size="bar" label={t("source.open")} onClick={() => void choose({ kind: "synthetic", seed: seedNumber, quantumMs: 100, speed: 1, prefillSeconds: 0, startPaused: false })}>
              {t("source.open")}
            </Button>
          </div>
          <p className="ml-popover__heading">{t("source.pick.recording")}</p>
          <div className="ml-picker__row">
            <TextField label={t("source.url")} placeholder={t("source.url")} value={url} onChange={setUrl} width="lg" type="url" onSubmit={() => url && void choose({ kind: "recording", url, speed: 1, startPaused: false })} testId="picker-url" />
            <Button size="bar" label={t("source.open")} disabled={!url} onClick={() => void choose({ kind: "recording", url, speed: 1, startPaused: false })}>
              {t("source.open")}
            </Button>
          </div>
          <div className="ml-picker__row">
            <Button size="bar" label={t("source.file")} onClick={() => fileRef.current?.click()}>
              {t("source.file")}
            </Button>
            <input
              ref={fileRef}
              type="file"
              accept=".mlrec"
              hidden
              onChange={(event) => {
                const file = event.target.files?.[0];
                if (file) void choose({ kind: "recording", file, speed: 1, startPaused: false });
                event.target.value = "";
              }}
            />
          </div>
          <p className="ml-popover__heading">{t("source.newSession.heading")}</p>
          {noServer ? (
            <p className="ml-picker__note" data-testid="picker-no-server">
              {t("source.newSession.noServer")}
            </p>
          ) : offline ? (
            <p className="ml-picker__note" data-testid="picker-offline">
              {t("deploy.disabled.offline")}
            </p>
          ) : (
            <div className="ml-picker__row">
              {availablePresets.length > 0 && (
                <Select<string>
                  label={t("source.newSession.preset")}
                  prefix={t("source.newSession.preset")}
                  value={preset}
                  options={availablePresets.map((candidate) => ({ value: candidate.id, label: presetLabel(candidate.id, candidate.label, t) }))}
                  onChange={setPreset}
                  size="bar"
                  testId="picker-preset"
                />
              )}
              <Button size="bar" variant="primary" label={t("source.newSession.create")} disabled={!preset || creating} onClick={() => void createSession()} testId="picker-new-session">
                {creating ? t("source.newSession.creating") : t("source.newSession.create")}
              </Button>
            </div>
          )}
          {createError && (
            <p className="ml-picker__note ml-picker__note--error" role="alert" data-testid="picker-new-session-error">
              {createError}
            </p>
          )}
          <p className="ml-popover__heading">{t("source.pick.live")}</p>
          <div className="ml-picker__row">
            <TextField label={t("source.sessionId")} placeholder={t("source.sessionId")} value={sessionId} onChange={setSessionId} width="md" onSubmit={() => sessionId && void choose({ kind: "live", sessionId })} testId="picker-session" />
            <Button size="bar" label={t("source.connect")} disabled={!sessionId} onClick={() => void choose({ kind: "live", sessionId })}>
              {t("source.connect")}
            </Button>
          </div>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}

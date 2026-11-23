// A panel that throws while rendering takes only itself down: the rest of the workspace keeps running and
// the panel says what happened in its own space.

import { Component, type ErrorInfo, type ReactNode } from "react";
import { translate, useI18n } from "../i18n";

interface Props {
  panelId: string;
  children: ReactNode;
}

interface State {
  error: Error | null;
}

export class PanelBoundary extends Component<Props, State> {
  override state: State = { error: null };

  static getDerivedStateFromError(error: unknown): State {
    return { error: error instanceof Error ? error : new Error(String(error)) };
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error(`panel "${this.props.panelId}" failed`, error, info.componentStack);
  }

  override render(): ReactNode {
    const { error } = this.state;
    if (!error) return this.props.children;
    const lang = useI18n.getState().lang;
    return (
      <div className="ml-panel ml-panel--failed" data-testid={`panel-${this.props.panelId}`}>
        <p className="ml-panel__message" data-multiline="">
          {translate(lang, "panel.failed", { error: error.message })}
        </p>
      </div>
    );
  }
}

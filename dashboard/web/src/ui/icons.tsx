// Icons of the interface, on the 16 × 16 grid of the token sheet: round strokes in the current colour (the
// typeface has no arrows, triangles or filled circles, so every such glyph is an icon). The size comes from the
// `size` prop (12 px by default, the size of the panel controls).

import type { ReactElement } from "react";

export interface IconProps {
  size?: number;
  className?: string;
}

function strokeIcon(d: string, width = 1.6) {
  return function StrokeIcon({ size = 12, className }: IconProps): ReactElement {
    return (
      <svg
        viewBox="0 0 16 16"
        width={size}
        height={size}
        fill="none"
        stroke="currentColor"
        strokeWidth={width}
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
        focusable="false"
        className={className ? `ml-icon ${className}` : "ml-icon"}
      >
        <path d={d} />
      </svg>
    );
  };
}

function solidIcon(d: string) {
  return function SolidIcon({ size = 12, className }: IconProps): ReactElement {
    return (
      <svg
        viewBox="0 0 16 16"
        width={size}
        height={size}
        fill="currentColor"
        aria-hidden="true"
        focusable="false"
        className={className ? `ml-icon ${className}` : "ml-icon"}
      >
        <path d={d} />
      </svg>
    );
  };
}

export const PlayIcon = solidIcon("M5 3l8.5 5L5 13z");
export const PauseIcon = strokeIcon("M5.2 3.5v9M10.8 3.5v9", 2.4);
export function StepIcon({ size = 12, className }: IconProps): ReactElement {
  return (
    <svg viewBox="0 0 16 16" width={size} height={size} aria-hidden="true" focusable="false" className={className ? `ml-icon ${className}` : "ml-icon"}>
      <path d="M3.5 3.4l6.2 4.6-6.2 4.6z" fill="currentColor" stroke="currentColor" strokeWidth={1.4} strokeLinejoin="round" />
      <path d="M12.4 3.5v9" fill="none" stroke="currentColor" strokeWidth={2.2} strokeLinecap="round" />
    </svg>
  );
}
export const ChevronIcon = strokeIcon("M4 6l4 4 4-4", 2);
export const ChevronUpIcon = strokeIcon("M4 10l4-4 4 4", 2);
export const ChevronLeftIcon = strokeIcon("M10 4L6 8l4 4", 2);
export const ChevronRightIcon = strokeIcon("M6 4l4 4-4 4", 2);
export const PlusIcon = strokeIcon("M8 3.5v9M3.5 8h9");
export const MinusIcon = strokeIcon("M3.5 8h9");
export const TargetIcon = strokeIcon("M12.5 8a4.5 4.5 0 1 1-9 0a4.5 4.5 0 1 1 9 0ZM8 1.5v3M8 11.5v3M1.5 8h3M11.5 8h3");
export const PopOutIcon = strokeIcon("M9 3h4v4M13 3 8 8M11 9.5V13H3V5h3.5");
export const DockBackIcon = strokeIcon("M8 8 13 3M8 4.5V8h3.5M11 9.5V13H3V5h3.5");
export const CloseIcon = strokeIcon("M4 4l8 8M12 4l-8 8", 1.8);
export const CopyIcon = strokeIcon("M5.5 5.5h7v7h-7zM3.5 10.5v-7h7", 1.5);
export const BellIcon = strokeIcon("M4 11V7.5a4 4 0 0 1 8 0V11l1.2 1.5H2.8L4 11ZM6.5 14a1.6 1.6 0 0 0 3 0", 1.5);
export const MuteIcon = strokeIcon("M4 11V7.5a4 4 0 0 1 8 0V11l1.2 1.5H2.8L4 11ZM2.5 2.5l11 11", 1.5);
export const BookIcon = strokeIcon("M3 3.2h4a1.5 1.5 0 0 1 1 .5 1.5 1.5 0 0 1 1-.5h4v9H9a1.5 1.5 0 0 0-1 .5 1.5 1.5 0 0 0-1-.5H3zM8 3.7v9", 1.4);
export const PinIcon = strokeIcon("M6 2.5h4l-.6 4 2 2.2H4.6l2-2.2zM8 8.7v4.8", 1.5);
export const RewindIcon = strokeIcon("M3 8a5 5 0 1 0 1.6-3.7M3 3v3h3");
export const SearchIcon = strokeIcon("M11.5 7a4.5 4.5 0 1 1-9 0a4.5 4.5 0 1 1 9 0ZM10.3 10.3l3.2 3.2");
export const LayoutIcon = strokeIcon("M2.5 3h11v10h-11zM6.5 3v10M6.5 8h7", 1.4);
export const ResizeIcon = strokeIcon("M13 7v6H7M13 13 9 9", 1.4);
/** An injection: a flag on its pole. */
export const FlagIcon = strokeIcon("M4 14V2.5M4 3h7.5L9.7 5.6l1.8 2.6H4");
/** The shapes of the states (token sheet): each state has its own shape, so colour never carries it alone. */
export const GoodIcon = strokeIcon("M14.2 8a6.2 6.2 0 1 1-12.4 0a6.2 6.2 0 1 1 12.4 0ZM5.2 8.2l1.9 1.9 3.7-4", 1.8);
export const WarningIcon = strokeIcon("M8 2.6l6 10.6H2zM8 6.6v3M8 11.4v.2", 1.7);
export const SeriousIcon = strokeIcon("M8 1.8 14.2 8 8 14.2 1.8 8zM8 5.4v3.2M8 10.8v.2", 1.7);
export const CriticalIcon = strokeIcon("M5.5 2h5L14 5.5v5L10.5 14h-5L2 10.5v-5zM8 5v3.6M8 11v.2", 1.7);
export const InfoIcon = strokeIcon("M14.2 8a6.2 6.2 0 1 1-12.4 0a6.2 6.2 0 1 1 12.4 0ZM8 7.2v4M8 4.8v.2", 1.5);
/** The library of sessions: a clock (not verified yet, recording), a download, an upload, a disk and a bin. */
export const ClockIcon = strokeIcon("M14.2 8a6.2 6.2 0 1 1-12.4 0a6.2 6.2 0 1 1 12.4 0ZM8 4.6V8l2.3 1.6", 1.5);
export const DownloadIcon = strokeIcon("M8 2.5v8M4.8 7.4 8 10.6l3.2-3.2M3 13.2h10", 1.5);
export const UploadIcon = strokeIcon("M8 10.6v-8M4.8 5.7 8 2.5l3.2 3.2M3 13.2h10", 1.5);
export const SaveIcon = strokeIcon("M3 2.8h8.2L13.2 4.8v8.4H3zM5.4 2.8v3.4h4.8V2.8M5.2 13.2V9.4h5.6v3.8", 1.4);
export const TrashIcon = strokeIcon("M2.8 4.2h10.4M6.2 4.2V2.8h3.6v1.4M4.2 4.2l.7 9h6.2l.7-9M6.7 6.6v4.4M9.3 6.6v4.4", 1.4);
export const EditIcon = strokeIcon("M10.6 2.9l2.5 2.5-7.4 7.4-3.1.6.6-3.1zM9.3 4.2l2.5 2.5", 1.4);

/** A buy (up) and a sell (down) on the tape. */
export const UpIcon = solidIcon("M8 4l4.5 7h-9z");
export const DownIcon = solidIcon("M8 12 3.5 5h9z");

/** Six dots: the handle that moves a floating window. */
export function GripIcon({ className }: IconProps): ReactElement {
  return (
    <svg viewBox="0 0 10 14" width={10} height={14} fill="currentColor" aria-hidden="true" focusable="false" className={className ? `ml-icon ${className}` : "ml-icon"}>
      {[3, 7, 11].map((y) => [2.5, 7.5].map((x) => <circle key={`${x}-${y}`} cx={x} cy={y} r={1.1} />))}
    </svg>
  );
}

/** The mark of the application: three bars, the middle one in the accent. */
export function BrandMark(): ReactElement {
  return (
    <svg viewBox="0 0 18 18" width={18} height={18} aria-hidden="true" focusable="false" className="ml-brand-mark">
      <rect x="2" y="3" width="9" height="2.6" rx="1" className="ml-brand-mark__side" />
      <rect x="2" y="7.7" width="14" height="2.6" rx="1" className="ml-brand-mark__mid" />
      <rect x="7" y="12.4" width="9" height="2.6" rx="1" className="ml-brand-mark__side" />
    </svg>
  );
}

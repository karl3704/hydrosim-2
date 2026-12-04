import { type ReactNode } from 'react';
import { type EditorToolId } from './editor/editorTypes';

interface IconProps {
  readonly size?: number;
  readonly className?: string;
}

function SvgIcon({ size = 15, className, children }: IconProps & { readonly children: ReactNode }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.65}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
    >
      {children}
    </svg>
  );
}

export function BrandWaveIcon(props: IconProps) {
  return (
    <SvgIcon size={props.size ?? 18} className={props.className}>
      <path d="M1.5 6.5c1.8-1.8 3.2-1.8 5 0s3.2 1.8 5 0c1-1 2-1.4 3-1.2" />
      <path d="M1.5 10.5c1.8-1.8 3.2-1.8 5 0s3.2 1.8 5 0c1-1 2-1.4 3-1.2" />
    </SvgIcon>
  );
}

export function SidebarIcon(props: IconProps) {
  return (
    <SvgIcon {...props}>
      <rect x="2" y="2.5" width="12" height="11" rx="1.8" />
      <line x1="6.2" y1="2.5" x2="6.2" y2="13.5" />
    </SvgIcon>
  );
}

export function PlayIcon(props: IconProps) {
  return (
    <SvgIcon {...props}>
      <polygon points="4.5,3 12.8,8 4.5,13" fill="currentColor" stroke="none" />
    </SvgIcon>
  );
}

export function PauseIcon(props: IconProps) {
  return (
    <SvgIcon {...props}>
      <rect x="3.8" y="3" width="3" height="10" rx="0.7" fill="currentColor" stroke="none" />
      <rect x="9.2" y="3" width="3" height="10" rx="0.7" fill="currentColor" stroke="none" />
    </SvgIcon>
  );
}

export function StepIcon(props: IconProps) {
  return (
    <SvgIcon {...props}>
      <polygon points="3.5,3.5 9.8,8 3.5,12.5" fill="currentColor" stroke="none" />
      <line x1="12" y1="3.5" x2="12" y2="12.5" />
    </SvgIcon>
  );
}

export function ResetIcon(props: IconProps) {
  return (
    <SvgIcon {...props}>
      <path d="M3.2 7.5A4.8 4.8 0 1 1 4.8 11.4" />
      <polyline points="2.5,4.2 3.2,7.5 6.5,6.8" />
    </SvgIcon>
  );
}

export function CenterViewIcon(props: IconProps) {
  return (
    <SvgIcon {...props}>
      <circle cx="8" cy="8" r="2.2" />
      <line x1="8" y1="1.8" x2="8" y2="4.2" />
      <line x1="8" y1="11.8" x2="8" y2="14.2" />
      <line x1="1.8" y1="8" x2="4.2" y2="8" />
      <line x1="11.8" y1="8" x2="14.2" y2="8" />
    </SvgIcon>
  );
}

export function ChevronIcon({ open, ...props }: IconProps & { readonly open: boolean }) {
  return (
    <SvgIcon {...props}>
      {open ? <polyline points="4,10 8,6 12,10" /> : <polyline points="4,6 8,10 12,6" />}
    </SvgIcon>
  );
}

export function ChartIcon(props: IconProps) {
  return (
    <SvgIcon {...props}>
      <polyline points="2.5,12.5 2.5,3.5" />
      <polyline points="2.5,12.5 13.5,12.5" />
      <polyline points="4.5,10 7.2,6.2 9.8,8.5 13,4.2" />
    </SvgIcon>
  );
}

export function SlidersIcon(props: IconProps) {
  return (
    <SvgIcon {...props}>
      <line x1="2.5" y1="4.5" x2="13.5" y2="4.5" />
      <circle cx="5.5" cy="4.5" r="1.4" fill="currentColor" />
      <line x1="2.5" y1="8" x2="13.5" y2="8" />
      <circle cx="10.5" cy="8" r="1.4" fill="currentColor" />
      <line x1="2.5" y1="11.5" x2="13.5" y2="11.5" />
      <circle cx="6.8" cy="11.5" r="1.4" fill="currentColor" />
    </SvgIcon>
  );
}

export function TutorialIcon(props: IconProps) {
  return (
    <SvgIcon {...props}>
      <path d="M2.5 3.5h4.2a2.3 2.3 0 0 1 2.3 2.3v7.2a1.7 1.7 0 0 0-1.7-1.7H2.5z" />
      <path d="M13.5 3.5H9.3A2.3 2.3 0 0 0 7 5.8v7.2a1.7 1.7 0 0 1 1.7-1.7h4.8z" />
    </SvgIcon>
  );
}

export function ToolIcon({ tool, size = 14 }: { readonly tool: EditorToolId; readonly size?: number }) {
  switch (tool) {
    case 'navigate':
      return (
        <SvgIcon size={size}>
          <path d="M8 2v12M2 8h12M8 2l-2 2M8 2l2 2M8 14l-2-2M8 14l2-2M2 8l2-2M2 8l2 2M14 8l-2-2M14 8l-2 2" />
        </SvgIcon>
      );
    case 'raise_lower':
      return (
        <SvgIcon size={size}>
          <path d="M2 12.5l4-6 3 4 2-2.5 3 4.5" />
          <path d="M11 3v4M9.2 4.8L11 3l1.8 1.8" />
        </SvgIcon>
      );
    case 'smooth':
      return (
        <SvgIcon size={size}>
          <path d="M2 11c2.5 0 3.2-5 6-5s3.5 5 6 5" />
        </SvgIcon>
      );
    case 'carve_river':
      return (
        <SvgIcon size={size}>
          <path d="M3 2.5c2 2.2 2 3.8 0 5.5s-2 3.3 0 5.5" />
          <path d="M8.5 2.5c2 2.2 2 3.8 0 5.5s-2 3.3 0 5.5" />
          <path d="M13 4.5v7M11.5 10l1.5 1.5 1.5-1.5" />
        </SvgIcon>
      );
    case 'paint_soil':
      return (
        <SvgIcon size={size}>
          <rect x="2.2" y="2.8" width="11.6" height="10.4" rx="1.4" />
          <line x1="2.2" y1="6.4" x2="13.8" y2="6.4" />
          <line x1="2.2" y1="9.8" x2="13.8" y2="9.8" />
        </SvgIcon>
      );
    case 'paint_landuse':
      return (
        <SvgIcon size={size}>
          <path d="M8 2.2L4.2 8.2h7.6L8 2.2z" />
          <path d="M8 6.2L3.5 11.5h9L8 6.2z" />
          <line x1="8" y1="11.5" x2="8" y2="14" />
        </SvgIcon>
      );
    case 'place_source':
      return (
        <SvgIcon size={size}>
          <line x1="2.5" y1="2.5" x2="2.5" y2="13.5" />
          <path d="M5 8h8M10.2 5.2L13 8l-2.8 2.8" />
        </SvgIcon>
      );
    case 'place_gauge':
      return (
        <SvgIcon size={size}>
          <circle cx="3.8" cy="11.5" r="1.6" />
          <circle cx="12.2" cy="4.5" r="1.6" />
          <line x1="5.2" y1="10.3" x2="10.8" y2="5.7" strokeDasharray="2 2" />
        </SvgIcon>
      );
    case 'draw_barrier':
      return (
        <SvgIcon size={size}>
          <path d="M2 12.5h12L11.5 6.5h-7L2 12.5z" />
          <line x1="4.5" y1="6.5" x2="11.5" y2="6.5" />
        </SvgIcon>
      );
    case 'place_building':
      return (
        <SvgIcon size={size}>
          <path d="M2.5 7.5L8 3l5.5 4.5" />
          <path d="M4 6.8V13h8V6.8" />
          <rect x="6.7" y="9.5" width="2.6" height="3.5" />
        </SvgIcon>
      );
    case 'place_defence':
      return (
        <SvgIcon size={size}>
          <path d="M8 2.2l5 2v3.6c0 3.1-2.1 5.3-5 6.2-2.9-.9-5-3.1-5-6.2V4.2l5-2z" />
          <path d="M5.8 8.2l1.6 1.6 3-3.2" />
        </SvgIcon>
      );
  }
}

export function HelpIcon(props: IconProps) {
  return (
    <SvgIcon {...props}>
      <circle cx="8" cy="8" r="6" />
      <path d="M6.2 6.3a1.9 1.9 0 0 1 3.6.7c0 1.2-1.8 1.4-1.8 2.5M8 11.4v.1" />
    </SvgIcon>
  );
}

export function MapPinIcon(props: IconProps) {
  return (
    <SvgIcon {...props}>
      <path d="M2.5 4.2 6 2.8l4 1.4 3.5-1.4v9l-3.5 1.4-4-1.4-3.5 1.4zM6 2.8v9M10 4.2v9" />
    </SvgIcon>
  );
}

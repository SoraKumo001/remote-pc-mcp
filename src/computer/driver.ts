export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface MonitorInfo {
  index: number;
  deviceName: string;
  primary: boolean;
  bounds: Rect;
  workArea: Rect;
  dpiScale: number;
}

export interface ScreenInfo {
  virtualBounds: Rect;
  monitors: MonitorInfo[];
  cursor: { x: number; y: number };
}

export interface CaptureOptions {
  monitorIndex?: number;
  region?: Rect;
  maxWidth: number;
  format: "jpeg" | "png";
  jpegQuality: number;
}

export interface CaptureResult {
  mimeType: "image/jpeg" | "image/png";
  dataBase64: string;
  originalBounds: Rect;
  imageWidth: number;
  imageHeight: number;
  monitorIndex: number | null;
  dpiScale: number;
}

export type MouseButton = "left" | "right" | "middle";

export interface MouseClickOptions {
  x: number;
  y: number;
  button: MouseButton;
  clicks: number;
}

export interface MouseDragOptions {
  fromX: number;
  fromY: number;
  toX: number;
  toY: number;
  button: MouseButton;
  steps?: number;
}

export interface MouseScrollOptions {
  x?: number;
  y?: number;
  deltaX: number;
  deltaY: number;
}

export interface WindowInfo {
  hwnd: string;
  title: string;
  className: string;
  processId: number;
  bounds: Rect;
  minimized: boolean;
  active: boolean;
}

export interface ComputerDriver {
  readonly name: string;
  init?(): Promise<void>;
  dispose?(): Promise<void>;
  getScreenInfo(): Promise<ScreenInfo>;
  captureScreen(opts: CaptureOptions): Promise<CaptureResult>;
  moveMouse(x: number, y: number): Promise<void>;
  clickMouse(opts: MouseClickOptions): Promise<void>;
  dragMouse(opts: MouseDragOptions): Promise<void>;
  scrollMouse(opts: MouseScrollOptions): Promise<void>;
  typeText(text: string): Promise<void>;
  pressHotkey(keys: string[]): Promise<void>;
  listWindows(): Promise<WindowInfo[]>;
  focusWindow(target: { hwnd?: string; titleContains?: string }): Promise<WindowInfo>;
  readClipboard(): Promise<string>;
  writeClipboard(text: string): Promise<void>;
}

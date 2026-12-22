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

export interface CaptureMark {
  id: number;
  type: string;
  name: string;
  automationId: string;
  bounds: Rect;
  center: { x: number; y: number };
}

export interface CaptureOptions {
  hwnd?: string;
  activeWindowOnly?: boolean;
  monitorIndex?: number;
  region?: Rect;
  maxWidth: number;
  format: "jpeg" | "png";
  jpegQuality: number;
  overlayMarks?: boolean;
  focusDocument?: boolean;
  maxMarks?: number;
}

export interface CaptureResult {
  mimeType: "image/jpeg" | "image/png";
  dataBase64: string;
  originalBounds: Rect;
  imageWidth: number;
  imageHeight: number;
  monitorIndex: number | null;
  dpiScale: number;
  marks?: CaptureMark[];
}

export interface ClipboardImageResult {
  hasImage: boolean;
  mimeType?: "image/png";
  dataBase64?: string;
  width?: number;
  height?: number;
}

export type MouseButton = "left" | "right" | "middle";
export type ModifierKey = "ctrl" | "alt" | "shift" | "win";

export interface MouseClickOptions {
  x: number;
  y: number;
  button: MouseButton;
  clicks: number;
  modifiers?: ModifierKey[];
}

export interface MouseDragOptions {
  fromX: number;
  fromY: number;
  toX: number;
  toY: number;
  button: MouseButton;
  steps?: number;
  modifiers?: ModifierKey[];
}

export interface MouseScrollOptions {
  x?: number;
  y?: number;
  deltaX: number;
  deltaY: number;
  modifiers?: ModifierKey[];
}

export interface ScreenGridOptions {
  hwnd?: string;
  activeWindowOnly?: boolean;
  monitorIndex?: number;
  region?: Rect;
  gridWidth?: number;
  gridHeight?: number;
}

export interface ScreenGridResult {
  width: number;
  height: number;
  pixelsBase64: string;
  originalBounds: Rect;
}

export interface ProcessImageFileOptions {
  filePath: string;
  region?: Rect;
  maxWidth?: number;
  format?: "original" | "png" | "jpeg";
  jpegQuality?: number;
}

export interface ProcessImageFileResult {
  mimeType: "image/png" | "image/jpeg";
  dataBase64: string;
  originalWidth: number;
  originalHeight: number;
  imageWidth: number;
  imageHeight: number;
  cropBounds: Rect;
  sizeBytes: number;
}

export interface WindowInfo {
  hwnd: string;
  title: string;
  className: string;
  processId: number;
  processName?: string;
  bounds: Rect;
  minimized: boolean;
  active: boolean;
}

export interface UiElementInfo {
  id: number;
  depth: number;
  type: string;
  name: string;
  automationId: string;
  enabled: boolean;
  offscreen: boolean;
  bounds?: Rect;
  center?: { x: number; y: number };
  value?: string;
  method?: string;
}

export interface UiTreeOptions {
  hwnd?: string;
  focusDocument?: boolean;
  maxElements?: number;
  maxDepth?: number;
  includeOffscreen?: boolean;
  interactiveOnly?: boolean;
  nameContains?: string;
  controlType?: string;
}

export interface UiTreeResult {
  windowTitle: string;
  hwnd: string;
  focusedOnDocument?: boolean;
  count: number;
  truncated: boolean;
  elements: UiElementInfo[];
}

export interface ScreenOcrOptions {
  hwnd?: string;
  activeWindowOnly?: boolean;
  monitorIndex?: number;
  region?: Rect;
  language?: string;
  maxLines?: number;
  maxWidth?: number;
  textContains?: string;
}

export interface ScreenOcrLine {
  text: string;
  bounds: Rect;
  center: { x: number; y: number };
}

export interface ScreenOcrResult {
  target: string;
  language: string;
  originalBounds: Rect;
  count: number;
  truncated: boolean;
  lines: ScreenOcrLine[];
}

export interface UiClickOptions {
  hwnd?: string;
  focusDocument?: boolean;
  nameContains?: string;
  automationId?: string;
  controlType?: string;
  index?: number;
  method?: "auto" | "invoke" | "mouse";
}

export interface UiSetValueOptions {
  hwnd?: string;
  focusDocument?: boolean;
  nameContains?: string;
  automationId?: string;
  controlType?: string;
  index?: number;
  value: string;
}

export type WindowManageAction =
  | "maximize"
  | "minimize"
  | "restore"
  | "move"
  | "resize"
  | "close";

export interface WindowManageOptions {
  hwnd?: string;
  titleContains?: string;
  action: WindowManageAction;
  x?: number;
  y?: number;
  width?: number;
  height?: number;
}

export interface WindowManageResult extends WindowInfo {
  action: WindowManageAction;
  closed?: boolean;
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
  manageWindow(opts: WindowManageOptions): Promise<WindowManageResult>;
  readClipboard(): Promise<string>;
  readClipboardImage?(maxWidth?: number): Promise<ClipboardImageResult>;
  readClipboardFiles?(): Promise<string[]>;
  writeClipboard(text: string): Promise<void>;
  writeClipboardImage?(opts: { dataBase64?: string; filePath?: string }): Promise<{ width: number; height: number }>;
  getUiTree(opts: UiTreeOptions): Promise<UiTreeResult>;
  clickUiElement(opts: UiClickOptions): Promise<UiElementInfo>;
  setUiValue(opts: UiSetValueOptions): Promise<UiElementInfo>;
  ocrScreen(opts: ScreenOcrOptions): Promise<ScreenOcrResult>;
  sampleScreenGrid?(opts: ScreenGridOptions): Promise<ScreenGridResult>;
  processImageFile?(opts: ProcessImageFileOptions): Promise<ProcessImageFileResult>;
  launchApp?(command: string, args: string[]): Promise<{ pid?: number }>;
  openUrl?(url: string): Promise<void>;
}

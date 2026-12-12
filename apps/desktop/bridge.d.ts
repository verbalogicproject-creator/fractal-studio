type DesktopResult = Readonly<{ completed: boolean }>;
type DesktopFileAction = "new" | "open" | "save" | "saveAs" | "export" | "recent";
interface FractalDesktop {
  openProject(): Promise<DesktopResult>;
  saveProject(): Promise<DesktopResult>;
  exportWav(range?: { start: number; end: number }): Promise<DesktopResult>;
  relinkWav(): Promise<DesktopResult>;
  openRecent(index: number): Promise<DesktopResult>;
  loadWorkspace(): Promise<unknown>;
  saveWorkspace(layout: unknown): Promise<void>;
  onFileAction(listener: (action: DesktopFileAction, index?: number) => void): () => void;
}
interface Window {
  fractalDesktop?: FractalDesktop;
}

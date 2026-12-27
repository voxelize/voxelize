import type { RenderTarget } from "three/webgpu";

/**
 * What a pass keeps as large as the target it draws for: a copy of its
 * depth, a layer over it. A frame with a second view (a mirror, a screen)
 * draws into two targets in turn, and one item for both was made anew for
 * each of them, every frame. An item goes with its target, which says so
 * when it is disposed and when it takes another size. `null` is the canvas.
 */
export class PerTarget<T> {
  private readonly kept = new Map<RenderTarget | null, T>();

  constructor(private readonly release: (item: T) => void) {}

  get(target: RenderTarget | null): T | undefined {
    return this.kept.get(target);
  }

  /** Keeps `item` for `target`, instead of what it had. Returns it. */
  set(target: RenderTarget | null, item: T): T {
    this.forget(target);
    this.kept.set(target, item);
    target?.addEventListener("dispose", this.onDispose);
    return item;
  }

  dispose() {
    for (const target of [...this.kept.keys()]) this.forget(target);
  }

  private readonly onDispose = (event: { target: unknown }) =>
    this.forget(event.target as RenderTarget);

  private forget(target: RenderTarget | null) {
    const item = this.kept.get(target);
    if (item === undefined) return;
    this.kept.delete(target);
    target?.removeEventListener("dispose", this.onDispose);
    this.release(item);
  }
}

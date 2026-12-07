/**
 * Animation frames are read FRAME_CHUNK bands at a time. Autark reads every band a source exposes for each tile, so
 * exposing all of a scenario's frames would hold about 12 MB per tile; within a chunk, the next frame is only a new
 * color style (`setRasterColorStyle`), and a new layer loads once per chunk.
 */
export const FRAME_CHUNK = 6;

/** The bands of the chunk holding `frame` (of `count` frames), and the frame's place in it. */
export function frameChunk(frame: number, count: number): { bands: number[]; index: number } {
  const start = frame - (frame % FRAME_CHUNK);
  const bands = Array.from({ length: Math.min(FRAME_CHUNK, count - start) }, (_, i) => start + i);
  return { bands, index: frame - start };
}
